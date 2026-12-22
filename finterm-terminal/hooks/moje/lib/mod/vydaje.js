// Výdaje (část private): vlastní účty, pohyby z výpisů, kategorie, limity, měsíční přehled a hlídač zdražení.
// Import: CSV (13 bank podle otisku hlavičky), ABO/GPC, camt.053, MONETA XML, XLSX, neznámé CSV přes přiřazení sloupců,
// PDF jen přes AI počítač jako návrh s kontrolou součtu. Do části ops jde jen monthSummary (součty) a nic jiného.
import { HttpError, LockedError, cleanText, localDay, newId, sha256hex } from '../util.js';
import { validate } from '../schema.js';
import { MAX_FILE, parseFile, parseWithMapping, checkStatement } from '../bank/parse.js';
import { ImportError, account as normAccount, accountHint, accountKey, cents as toCents, centsOfNumber, fmtMoney, fromCents, isoDate, kindOf, statement, symbol, txn } from '../bank/text.js';
import { AI_CATEGORIES, CATEGORIES, CATEGORY, cleanMerchant } from '../bank/categorize.js';
import { c, dayOf, detectRecurring, mergeRanges, monthEnd, monthOf, monthSummary, prevMonths, proposePairs, yearSummary } from '../bank/analyze.js';
import { fingerprint } from '../bank/csv.js';
import { createRates } from '../bank/cnb.js';
import * as S from './vydaje/schemas.js';
import { addCoverage, balanceError, categorizeAll, classify, describeStatement, mergeStatements, monthsBetween, newAccount, periodOf, sameAccount, subtractRanges, toRecord } from './vydaje/importer.js';

const PREVIEW_TTL = 30 * 60_000;
const MAX_PREVIEWS = 6;
const SETTINGS = { monthBy: 'provedeno', notifyRecurring: true, aiCategorize: true };
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_STATEMENTS = 100;

/** Součty z analýzy (haléře) → částky v Kč se dvěma desetinnými místy, jak je API vrací všude. */
const kc = fromCents;
function czkMonth(s) {
  return {
    ...s, income: kc(s.income), expenses: kc(s.expenses), left: kc(s.left), transfers: kc(s.transfers), savings: kc(s.savings),
    categories: s.categories.map(x => ({ ...x, spent: kc(x.spent), median: kc(x.median), diff: kc(x.diff) })),
    topMerchants: s.topMerchants.map(x => ({ ...x, amount: kc(x.amount) })), extraordinary: s.extraordinary.map(x => ({ ...x, amount: kc(x.amount) })),
    forecast: s.forecast && { ...s.forecast, spent: kc(s.forecast.spent), recurring: kc(s.forecast.recurring), variable: kc(s.forecast.variable), total: kc(s.forecast.total) },
    limits: s.limits.map(x => ({ ...x, limit: kc(x.limit), spent: kc(x.spent) })), largeTransfers: s.largeTransfers.map(x => ({ ...x, amount: kc(x.amount) })),
  };
}

function check(schema, value) {
  const { ok, errors } = validate(schema, value ?? {});
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
  return value ?? {};
}

// pole návrhu AI (cesta v ai.unsure) → údaj, který uživatel kontroluje
const AI_FIELDS = { date: 'booked', booked: 'booked', amount: 'amount', counterName: 'counterName', vs: 'vs' };

const importHttp = e => (e instanceof ImportError ? new HttpError(422, e.message, { code: e.code }) : e);

function fileName(header) {
  if (!header) return 'vypis';
  let name;
  try { name = decodeURIComponent(header); } catch { return 'vypis'; }
  return cleanText(name.normalize('NFC').split(/[/\\]/).pop()).replace(/[\p{C}]/gu, '').trim().slice(0, 200) || 'vypis';
}

export default {
  name: 'vydaje',
  init(ctx) {
    ctx.collection('accounts', { comp: 'private', schema: S.ACCOUNT });
    ctx.collection('txns', { comp: 'private', schema: S.TXN, index: { key: true, accountId: true, importId: true } });
    ctx.collection('catRules', { comp: 'private', schema: S.RULE });
    ctx.collection('budgets', { comp: 'private', schema: S.BUDGET });
    ctx.collection('imports', { comp: 'private', schema: S.IMPORT });
    ctx.collection('csvProfiles', { comp: 'private', schema: S.PROFILE });
    ctx.collection('recurring', { comp: 'private', schema: S.RECURRING });
    ctx.collection('monthSummary', { comp: 'ops', schema: S.MONTH_SUMMARY });
    ctx.settings.extend('vydaje', {
      type: 'object',
      properties: { monthBy: { type: 'string', enum: ['provedeno', 'zauctovano'] }, notifyRecurring: { type: 'boolean' }, aiCategorize: { type: 'boolean' } },
    }, SETTINGS);

    const col = name => ctx.col(name);
    const today = () => localDay(ctx.clock());
    const opts = () => ({ ...SETTINGS, ...(ctx.settings.peek()?.vydaje ?? {}) });
    const aiOn = () => { try { return !!ctx.api.ai?.enabled?.(); } catch { return false; } };
    const rates = createRates(ctx.fetch);
    const previews = new Map();
    const asked = new Set();
    let queue = Promise.resolve();
    const serial = fn => { const run = queue.then(fn); queue = run.then(() => {}, () => {}); return run; };
    const later = (name, fn) => { Promise.resolve().then(fn).catch(e => { if (!(e instanceof LockedError)) ctx.log(`vydaje: ${name} ${e?.code ?? e?.name}`); }); };

    ctx.on('close:private', () => { previews.clear(); asked.clear(); });

    /* ---------- náhled importu v paměti ---------- */

    function keep(p) {
      for (const [k, v] of previews) if (ctx.clock() - v.at > PREVIEW_TTL) previews.delete(k);
      while (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value);
      previews.set(p.id, p);
    }
    function preview(id) {
      const p = previews.get(id);
      if (!p || ctx.clock() - p.at > PREVIEW_TTL) throw new HttpError(404, 'Náhled importu už vypršel. Nahrajte soubor znovu.', { code: 'PREVIEW_GONE' });
      return p;
    }
    const formatOf = () => {
      const map = new Map(col('imports').list().map(i => [i.id, i.format]));
      return id => map.get(id) ?? null;
    };

    function respond(p, assign) {
      const base = { id: p.id, fileName: p.name, type: p.parsed.type };
      if (p.parsed.type === 'pdf') return { ...base, ai: aiOn(), documents: typeof ctx.api.dokumenty?.add === 'function' && typeof ctx.api.ai?.readDocument === 'function' };
      if (p.parsed.type === 'mapping') {
        const { header, sample, suggestion, delimiter, encoding } = p.parsed;
        return { ...base, header, sample, suggestion, delimiter, encoding };
      }
      const accounts = col('accounts').list();
      const byIndex = new Map((assign?.statements ?? defaultAssign(p)?.statements ?? []).map(a => [a.index, a]));
      const fo = formatOf();
      const txns = col('txns');
      const statements = p.parsed.statements.map((st, i) => {
        const d = describeStatement(st, i, { assignment: byIndex.get(i), accounts, txnsCol: txns, formatOf: fo, accountTxns: id => txns.by('accountId', id) });
        const acc = accounts.find(a => a.id === d.suggestedAccountId);
        d.continuity = continuity(acc, st);
        return d;
      });
      const before = col('imports').list(i => i.sha256 === p.sha256 && i.state === 'hotovo').sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
      return {
        ...base, format: p.parsed.format, bank: p.parsed.bank, encoding: p.parsed.encoding, statements,
        accounts: accounts.map(a => ({ id: a.id, name: a.name, number: a.number, currency: a.currency, own: a.own })),
        sameFile: before ? { at: before.createdAt } : null,
      };
    }

    /** Uložený profil neznámého CSV si pamatuje účet, do kterého se naposledy importovalo. */
    function defaultAssign(p) {
      const prof = p.profileId ? col('csvProfiles').get(p.profileId) : null;
      return prof?.accountId && col('accounts').get(prof.accountId) ? { statements: [{ index: 0, accountId: prof.accountId }] } : null;
    }

    /** Navazuje výpis na minulý? Konec minulého = začátek nového, jinak „chybí období“. */
    function continuity(acc, st) {
      const last = acc?.lastBalance, from = st.period?.from;
      if (!last || !from || st.opening === null || st.opening === undefined || from <= last.date) return null;
      const gapFrom = localDayPlus(last.date, 1);
      if (from > gapFrom) return { ok: false, text: `Chybí období od ${czDate(gapFrom)} do ${czDate(localDayPlus(from, -1))}: mezi minulým a tímto výpisem nic nahrané není.` };
      if (c(last.amount) !== st.opening) return { ok: false, text: `Počáteční zůstatek ${fmtMoney(st.opening, st.currency)} nenavazuje na konečný zůstatek minulého výpisu ${fmtMoney(c(last.amount), st.currency)}.` };
      return { ok: true, text: 'Výpis navazuje na minulý.' };
    }

    /* ---------- uložení ---------- */

    /**
     * Pokrytí a poslední zůstatek účtů po vrácení importu: z importů, které zůstaly. Novější import, který část pohybů
     * vzal jako „už nahrané“ (nebo možné duplicity), mohl spoléhat na pohyby vráceného; jeho období se proto o období
     * vráceného zkrátí (ty pohyby jsou pryč). Import bez takových pohybů pokrývá své období dál.
     */
    async function recomputeCoverage(removed) {
      const rest = col('imports').list(i => i.state === 'hotovo');
      for (const id of new Set((removed.statements ?? []).map(st => st.accountId))) {
        if (!col('accounts').get(id)) continue;
        const cut = (removed.statements ?? []).filter(st => st.accountId === id && st.from && st.to).map(st => ({ from: st.from, to: st.to }));
        const parts = [], balances = [];
        for (const imp of rest) {
          for (const st of imp.statements ?? []) {
            if (st.accountId !== id || !st.from || !st.to) continue;
            const range = [{ from: st.from, to: st.to }];
            const leaned = (imp.known ?? 0) + (imp.possibleDup ?? 0) > 0 && (imp.createdAt ?? '') >= (removed.createdAt ?? '');
            parts.push(...(leaned ? subtractRanges(range, cut) : range));
            if (st.closing !== null && st.closing !== undefined) balances.push(st);
          }
        }
        const coverage = mergeRanges(parts).slice(-400);
        const last = balances.filter(st => coverage.some(r => r.from <= st.to && st.to <= r.to)).sort((a, b) => (a.to < b.to ? 1 : a.to > b.to ? -1 : 0))[0];
        await col('accounts').patch(id, { coverage, lastBalance: last ? { date: last.to, amount: last.closing } : null });
      }
    }

    async function commit(parsed, assign, meta) {
      const accounts = col('accounts').list();
      const byIndex = new Map((assign.statements ?? []).map(a => [a.index, a]));
      const plan = [], created = [];
      parsed.statements.forEach((st, i) => {
        const a = byIndex.get(i) ?? {};
        if (a.include === false) return;
        if (st.check?.balance === false) throw balanceError(st, fmtMoney);
        let acc = a.accountId ? accounts.find(x => x.id === a.accountId) ?? created.find(x => x.id === a.accountId) : null;
        if (a.accountId && !acc) throw new HttpError(404, 'Vybraný účet neexistuje.', { code: 'NOT_FOUND', field: 'accountId' });
        if (!acc && st.account) {
          const fits = x => (sameAccount(x.number, st.account) || sameAccount(x.iban, st.account))
            && (st.currencyFromAccount ? x.currency === (a.account?.currency ?? x.currency) : x.currency === st.currency);
          // výpisy téhož účtu v jednom souboru patří do jednoho účtu, i když náhled u každého nabídl „Nový účet“
          acc = created.find(fits) ?? (a.account ? null : accounts.find(fits)) ?? null;
        }
        if (!acc) {
          acc = newAccount(st, a.account);
          created.push(acc);
        }
        const currency = st.currencyFromAccount ? acc.currency : st.currency ?? acc.currency;
        if (!st.currencyFromAccount && st.currency && acc.currency !== st.currency) throw new HttpError(422, `Výpis je v měně ${st.currency}, ale účet „${acc.name}“ je vedený v ${acc.currency}. Vyberte jiný účet nebo založte nový.`, { code: 'CURRENCY', field: 'accountId' });
        plan.push({ st, acc, currency, period: periodOf(st, a), create: created.includes(acc) });
      });
      if (!plan.length) throw new HttpError(422, 'Vyberte aspoň jeden výpis k uložení.', { code: 'EMPTY' });

      const importId = newId(), records = [], fo = formatOf(), txns = col('txns'), planned = new Set();
      let known = 0, dups = 0, skipped = 0;
      for (const x of plan) {
        const cls = classify(txns, x.acc.id, x.currency, x.st.format, x.st.txns, { existing: x.create ? [] : txns.by('accountId', x.acc.id), formatOf: fo });
        known += cls.known.length;
        skipped += x.st.skipped.length;
        dups += cls.dup.length;
        const dupSet = new Set(cls.dup.map(d => d.i));
        const take = new Set([...cls.fresh, ...(assign.possibleDup === 'add' ? dupSet : [])]);
        x.st.txns.forEach((t, i) => {
          if (!take.has(i)) return;
          // stejný pohyb ve dvou výpisech téhož souboru se uloží jednou
          if (planned.has(cls.keys[i].key)) { known++; return; }
          planned.add(cls.keys[i].key);
          const rec = toRecord(x.st.currencyFromAccount ? { ...t, currency: x.currency } : t, { accountId: x.acc.id, currency: x.currency, importId, key: cls.keys[i].key, n: cls.keys[i].n });
          rec.possibleDup = dupSet.has(i);
          records.push(rec);
        });
      }
      const allAccounts = [...accounts, ...created];
      const touched = new Set(records.map(r => r.accountId));
      categorizeAll(records, { accounts: allAccounts, rules: col('catRules').list(), existing: txns.list(r => touched.has(r.accountId)) });

      const importRec = {
        id: importId, format: parsed.format, bank: parsed.bank ?? plan[0].st.bank ?? null, encoding: parsed.encoding ?? null, fileName: meta.name, sha256: meta.sha256, state: 'hotovo',
        statements: plan.map(x => ({ accountId: x.acc.id, currency: x.currency, from: x.period?.from ?? null, to: x.period?.to ?? null, opening: fromCents(x.st.opening ?? null), closing: fromCents(x.st.closing ?? null), count: x.st.txns.length })),
        added: records.length, known, skipped, possibleDup: assign.possibleDup === 'add' ? 0 : dups, docId: meta.docId ?? null, error: null, proposal: null,
      };
      // Nic napůl: všechno se nejdřív zkontroluje, a když zápis přesto selže, založené účty a import se odeberou.
      for (const [schema, rec] of [...created.map(x => [S.ACCOUNT, x]), [S.IMPORT, importRec], ...records.map(r => [S.TXN, r])]) {
        const { id: _id, ...fields } = rec;
        const { ok, errors } = validate(schema, fields);
        if (!ok) throw new HttpError(422, `Výpis nejde uložit: ${errors[0].message} Nic se neuložilo.`, { code: 'INVALID' });
      }
      const written = [];
      try {
        for (const acc of created) { await col('accounts').put(acc); written.push(['accounts', acc.id]); }
        await col('imports').put(importRec);
        written.push(['imports', importId]);
        if (records.length) await txns.putMany(records);
      } catch (e) {
        for (const [name, id] of written.reverse()) await col(name).del(id).catch(() => {});
        throw e;
      }
      for (const x of plan) {
        const cur = col('accounts').get(x.acc.id);
        const patch = { coverage: addCoverage(cur.coverage, x.period) };
        if (Number.isInteger(x.st.closing) && x.period && (!cur.lastBalance || cur.lastBalance.date <= x.period.to)) patch.lastBalance = { date: x.period.to, amount: fromCents(x.st.closing) };
        if (!cur.number && x.st.account && !/^[A-Z]{2}\d{2}/.test(x.st.account)) patch.number = x.st.account;
        await col('accounts').patch(x.acc.id, patch);
      }
      const months = [...new Set(records.map(r => monthOf(dayOf(r, opts().monthBy))))];
      // pokrytí výpisem mění úplnost měsíce i bez nových pohybů
      const touchedMonths = [...new Set([...months, ...plan.flatMap(x => monthsBetween(x.period?.from, x.period?.to))])];
      // nový vlastní účet mění dřívější pohyby na převody
      if (created.length && accounts.length) await recategorize();
      afterChange(touchedMonths, { notify: true, ai: true, rates: records.some(r => r.czk === null) });
      ctx.emit('vydaje:import', { importId, months }).catch?.(() => {});
      const used = [...new Map(plan.map(x => [x.acc.id, { id: x.acc.id, name: x.acc.name, created: x.create }])).values()];
      return { importId, added: records.length, known, possibleDup: assign.possibleDup === 'add' ? 0 : dups, skipped, accounts: used, months };
    }

    /** Práce po změně pohybů: kurzy, AI kategorie, hlídač zdražení a součty do ops. */
    function afterChange(months = [], { notify = false, ai = false, rates: wantRates = false } = {}) {
      later('po-importu', async () => {
        if (wantRates) await fillRates();
        await refreshRecurring({ notify });
        await writeSummaries([...new Set([...months, today().slice(0, 7)])]);
        if (ai) await aiCategorize();
      });
    }

    /* ---------- kurzy ČNB ---------- */

    // Stahování kurzu trvá; zapisují se proto jen pole kurzu (patchMany), ne celý pohyb ze snímku, a jen u pohybu ve stejné
    // verzi (rev) jako při výpočtu. Změna kategorie, poznámky nebo vyloučení, kterou uživatel mezitím uložil, tak zůstane;
    // takový pohyb se dopočte příště. Všechny kurzy jedním zápisem.
    async function fillRates() {
      const txns = col('txns');
      const missing = txns.list(t => t.czk === null && t.currency !== 'CZK' && !t.excluded, { fields: ['id', 'booked', 'currency'] });
      const days = [...new Set(missing.map(t => t.booked))].sort().slice(-60);
      const found = new Map(); // "den|měna" → kurz
      outer: for (const d of days) {
        for (const t of missing.filter(x => x.booked === d)) {
          const k = `${d}|${t.currency}`;
          if (found.has(k)) continue;
          let fx;
          try { fx = await rates.getRate(d, t.currency); } catch { break outer; } // bez spojení zapíše, co už má
          found.set(k, fx ?? null);
        }
      }
      const batch = [];
      for (const t of missing) {
        const fx = found.get(`${t.booked}|${t.currency}`);
        const cur = fx && txns.get(t.id, { clone: false });
        if (!cur || cur.czk !== null) continue;
        batch.push({ id: t.id, rev: cur.rev, fields: { czk: fromCents(Math.round(c(cur.amount) * fx.rate)), rate: Math.round(fx.rate * 1e6) / 1e6, rateSource: 'cnb', rateDate: fx.date } });
      }
      if (!batch.length) return 0;
      return (await txns.patchMany(batch)).applied.length;
    }

    /* ---------- AI: jen názvy obchodníků ---------- */

    // Modul ai bere klíč jako ID pohybu nebo přesný název obchodníka a výsledek zapíše sám (by:'ai', jen u nezařazených).
    async function aiCategorize() {
      if (!opts().aiCategorize || !aiOn() || typeof ctx.api.ai?.categorize !== 'function') return 0;
      const pending = col('txns').list(t => t.by === null && t.category === 'ostatni' && (t.kind === 'karta' || t.kind === 'karta-vratka') && t.merchant && t.merchant.length <= 200);
      const list = [];
      for (const t of pending) {
        if (asked.has(t.merchant) || list.some(i => i.key === t.merchant)) continue;
        list.push({ key: t.merchant, merchant: cleanText(t.merchant).slice(0, 120) });
        if (list.length >= 200) break;
      }
      if (!list.length) return 0;
      for (const i of list) asked.add(i.key);
      let res;
      try { res = await ctx.api.ai.categorize(list); } catch { return 0; }
      return applyAi(res);
    }

    async function applyAi(res) {
      const arr = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
      const found = new Map(arr.filter(x => x && typeof x.key === 'string' && AI_CATEGORIES.includes(x.category)).map(x => [x.key, x.category]));
      if (!found.size) return 0;
      const txns = col('txns');
      // jen pole kategorie a jen u nezměněného pohybu (rev): ruční zařazení mezitím má přednost; vše jedním zápisem
      const batch = txns.list(x => x.by === null && x.category === 'ostatni' && x.merchant && found.has(x.merchant), { fields: ['id', 'rev', 'merchant'] })
        .map(t => ({ id: t.id, rev: t.rev, fields: { category: found.get(t.merchant), by: 'ai', unsure: true } }));
      if (!batch.length) return 0;
      return (await txns.patchMany(batch)).applied.length;
    }

    /* ---------- přepočet kategorií ---------- */

    async function recategorize() {
      const txns = col('txns'), all = txns.list();
      const work = all.filter(t => t.by !== 'uzivatel').map(t => ({ ...t }));
      categorizeAll(work, { accounts: col('accounts').list(), rules: col('catRules').list(), existing: all });
      const byId = new Map(all.map(t => [t.id, t]));
      const changed = work.filter(w => {
        const old = byId.get(w.id);
        if (old.by === 'ai' && w.by === null) return false; // návrh AI zůstává, dokud ho nepřebije pravidlo
        return old.category !== w.category || old.by !== w.by || !!old.unsure !== !!w.unsure;
      });
      // jen pole kategorie a jen u nezměněného pohybu (rev); pohyb, který mezitím změnil uživatel, se přeskočí (conflicts).
      // Celý přepočet jedním zápisem: pravidlo pro obchodníka s tisíci platbami nečeká na tisíce zápisů.
      const out = changed.length
        ? await txns.patchMany(changed.map(w => ({ id: w.id, rev: byId.get(w.id).rev, fields: { category: w.category, by: w.by, ruleId: w.ruleId ?? null, unsure: !!w.unsure } })))
        : { applied: [] };
      const done = new Set(out.applied);
      const applied = changed.filter(w => done.has(w.id));
      if (applied.length) afterChange([...new Set(applied.map(t => monthOf(dayOf(t, opts().monthBy))))]);
      return applied.length;
    }

    /* ---------- hlídač zdražení ---------- */

    const recurringId = key => `r${sha256hex(key).slice(0, 31)}`;
    const SAME = ['name', 'category', 'period', 'lastDate', 'nextDate', 'lastAmount', 'prevAmount', 'state', 'cycles', 'rise', 'drop', 'monthly', 'riseTxnId'];

    /** Poslední den pokrytý výpisy u každého účtu (podle něj se pozná skončená platba). */
    const coverageEnds = () => new Map(col('accounts').list().map(a => [a.id, (a.coverage ?? []).reduce((m, r) => (r.to > m ? r.to : m), '')]));

    /** Opakované platby teď (s pokrytím výpisy) a s volbou uživatele „nehlídat“ z uložených záznamů. */
    function recurringNow(txns) {
      const stored = new Map(col('recurring').list().map(r => [r.key, r]));
      return detectRecurring(txns, { today: today(), coverageEnd: coverageEnds() }).map(f => ({ ...f, ignored: !!stored.get(f.key)?.ignored }));
    }

    /** Souhrn „předplatná a zálohy měsíčně“: aktivní a hlídané (stejně na stránce Měsíc i Předplatná). */
    const recurringMonthly = () => fromCents(col('recurring').list(r => r.state === 'aktivni' && !r.ignored).reduce((a, r) => a + c(r.monthly), 0));

    /** Čeká položka hlídače na „Beru na vědomí“? Stejně jako v Dnes. */
    const needsAck = r => !r.ignored && r.state !== 'neaktivni'
      && (riseOpen(r) || (r.seen !== r.lastTxnId && ((r.isNew && r.state === 'aktivni') || (r.state === 'skoncilo' && r.seen !== `konec:${r.lastTxnId}`))));
    /** Zdražení, které uživatel ještě nevzal na vědomí; trvá i po dalších platbách za novou cenu. */
    const riseOpen = r => r.rise && r.riseSeen !== r.riseTxnId;
    /** Pohyb, ke kterému patří upozornění: první platba za novou cenu, u nové pravidelné platby poslední pohyb. */
    const alertOf = r => (r.rise ? r.riseTxnId : r.lastTxnId);

    /** Odložená upozornění už odešla (nebo je jádro zahodilo): tichá doba skončila a fronta je prázdná. */
    const outboxDone = () => ctx.notify.quiet?.() !== true && (ctx.notify.status?.()?.deferred ?? 0) === 0;

    async function refreshRecurring({ notify = false } = {}) {
      const store = col('recurring'), old = new Map(store.list().map(r => [r.key, r]));
      const riseSeen = new Map([...old].map(([key, r]) => [key, r.riseSeen]).filter(([, id]) => id));
      const found = detectRecurring(col('txns').list(), { today: today(), coverageEnd: coverageEnds(), riseSeen });
      const puts = [], alerts = [], fresh = [];
      for (const f of found) {
        const prev = old.get(f.key);
        old.delete(f.key);
        const rec = {
          id: prev?.id ?? recurringId(f.key), key: f.key, name: f.name ? cleanText(f.name).slice(0, 300) : null, counterAccount: f.counterAccount, category: f.category,
          period: f.period, lastDate: f.lastDate, nextDate: f.nextDate, firstDate: f.firstDate, lastAmount: fromCents(f.lastAmount), prevAmount: fromCents(f.prevAmount),
          monthly: fromCents(f.monthly), changePct: f.changePct, changeCzk: fromCents(f.changeCzk), rise: f.rise, drop: f.drop, state: f.state, cycles: f.cycles,
          isNew: prev ? !!prev.isNew && prev.lastTxnId === f.lastTxnId : f.isNew, ignored: prev?.ignored ?? false, seen: prev?.seen ?? null, notified: prev?.notified ?? null, queued: prev?.queued ?? null,
          riseTxnId: f.riseTxnId, riseSeen: prev?.riseSeen ?? null, lastTxnId: f.lastTxnId, accountId: f.accountId,
          history: f.history.map(h => ({ date: h.date, amount: fromCents(h.amount) })), settlements: f.settlements.map(h => ({ date: h.date, amount: fromCents(h.amount) })),
          compare: f.compare ? { currency: f.compare.currency, last: fromCents(f.compare.last), prev: fromCents(f.compare.prev) } : null,
        };
        if (!rec.ignored && rec.notified !== alertOf(rec) && (riseOpen(rec) || rec.isNew)) {
          // Upozornění už čeká v odložené frontě upozornění (tichá doba); fronta je zapečetěná a přežije restart, takže
          // se znovu neposílá. Po konci tiché doby a vyprázdnění fronty se označí jako odeslané.
          if (rec.queued === alertOf(rec)) { if (outboxDone()) { rec.notified = alertOf(rec); puts.push(rec); } }
          else (rec.rise ? alerts : fresh).push(rec);
        }
        if ((!prev || SAME.some(k => JSON.stringify(prev[k]) !== JSON.stringify(rec[k])) || prev.isNew !== rec.isNew) && !puts.includes(rec)) puts.push(rec);
      }
      for (const gone of old.values()) {
        // volbu uživatele (nehlídat, vzato na vědomí, už ohlášeno) si záznam pamatuje, i když platba z výpisů zmizí
        if (gone.ignored || gone.seen || gone.notified) {
          if (gone.state !== 'neaktivni') puts.push({ ...gone, state: 'neaktivni', rise: false, drop: false, isNew: false });
        } else await store.del(gone.id);
      }
      if (notify && opts().notifyRecurring && (alerts.length || fresh.length)) {
        const parts = [];
        if (alerts.length) parts.push(alerts.length === 1 ? 'Jedna pravidelná platba zdražila.' : `Pravidelné platby, které zdražily: ${alerts.length}.`);
        if (fresh.length) parts.push(fresh.length === 1 ? 'Objevila se nová pravidelná platba.' : `Nové pravidelné platby: ${fresh.length}.`);
        const r = await ctx.notify('vydaje.hlidac', { title: 'Hlídač zdražení', body: `${parts.join(' ')} Podrobnosti najdete v aplikaci.`, dedupe: [...alerts, ...fresh].map(r => `${r.id}:${alertOf(r)}`).join(',') }).catch(() => null);
        // Odesláno jen při sent:true. Bez kanálu, při chybě nebo zamčení se upozornění neoznačí a další běh hlídače to
        // zkusí znovu. 'duplicate' = totéž znění (stejný klíč) už odešlo v posledních hodinách, opakovat ho nejde.
        // 'quiet' = odloženo do konce tiché doby v zapečetěné frontě (přežije restart): zapamatuje se jako queued, aby ho
        // další běh (i po restartu, kdy jádro zapomnělo odeslané klíče) neposlal podruhé.
        const sent = r?.sent === true || r?.reason === 'duplicate';
        const queued = !sent && r?.reason === 'quiet';
        if (sent || queued) {
          for (const x of [...alerts, ...fresh]) {
            if (sent) x.notified = alertOf(x); else x.queued = alertOf(x);
            if (!puts.includes(x)) puts.push(x);
          }
        }
      }
      // volby uživatele těsně před zápisem znovu z uložených záznamů (mohl je mezitím změnit)
      for (const r of puts) { const cur = store.get(r.id); if (cur) Object.assign(r, { ignored: cur.ignored ?? false, seen: cur.seen ?? null, riseSeen: cur.riseSeen ?? null }); }
      if (puts.length) await store.putMany(puts);
      return found.length;
    }

    /* ---------- součty do ops ---------- */

    function analysisInput() {
      return { txns: col('txns').list(), accounts: col('accounts').list(), budgets: col('budgets').list(), today: today(), monthBy: opts().monthBy };
    }

    async function writeSummaries(months) {
      const input = analysisInput();
      const recurring = recurringNow(input.txns);
      const store = col('monthSummary');
      for (const m of months.filter(x => MONTH_RE.test(x ?? ''))) {
        const s = monthSummary(m, { ...input, recurring });
        if (!s.count && !store.get(m)) continue;
        await store.put({ id: m, month: m, income: fromCents(s.income), expenses: fromCents(s.expenses), left: fromCents(s.left), count: s.count, complete: s.complete, computedAt: new Date(ctx.clock()).toISOString() });
      }
    }

    /* ---------- PDF přes AI počítač ---------- */

    async function checkAiImports() {
      const docs = ctx.col('documents');
      if (!docs) return;
      for (const imp of col('imports').list(i => i.state === 'ceka-ai' && i.docId)) await evaluateDoc(imp, docs.get(imp.docId));
    }

    /**
     * Řádky `partial` (AI neuvedla datum, nebo částku) podle součtu: platí jediný výběr řádků s částkou, se kterým
     * počáteční zůstatek + pohyby dá konečný (prázdný výběr = všechny jsou mezisoučty). Bez zůstatků, s neznámou
     * částkou pevného pohybu, při více možnostech nebo bez shody zůstanou všechny a rozhodne uživatel.
     */
    function settlePartial(rows, opening, closing) {
      const doubt = rows.filter(r => r.partial);
      if (!doubt.length || !Number.isInteger(opening) || !Number.isInteger(closing)) return rows;
      const firm = rows.filter(r => !r.partial), priced = doubt.filter(r => Number.isInteger(r.amount));
      if (!firm.every(r => Number.isInteger(r.amount)) || priced.length > 12) return rows;
      const gap = closing - opening - firm.reduce((n, r) => n + r.amount, 0);
      const fits = [];
      for (let mask = 0; mask < 1 << priced.length && fits.length < 2; mask++) {
        if (priced.reduce((n, r, k) => (mask & (1 << k) ? n + r.amount : n), 0) === gap) fits.push(mask);
      }
      if (fits.length !== 1) return rows;
      const keep = new Set(priced.filter((_, k) => fits[0] & (1 << k)));
      // řádek bez částky by musel mít nulovou částku, pohyb to tedy není; vybrané řádky jsou pohyby (doplní se datum)
      return rows.filter(r => !r.partial || keep.has(r)).map(({ partial, ...r }) => r);
    }

    async function evaluateDoc(imp, doc) {
      const ai = doc?.ai;
      if (!ai) return;
      if (ai.status === 'chyba') { await col('imports').patch(imp.id, { state: 'chyba', error: 'AI počítač výpis nepřečetl. Zkuste ho přečíst znovu v Dokumentech, nebo stáhněte z bankovnictví CSV či GPC.' }); return; }
      if (ai.status === 'vypnuto') { await col('imports').patch(imp.id, { state: 'chyba', error: 'AI počítač není připojený, výpis se nepřečetl. Připojte ho v Nastavení, nebo stáhněte z bankovnictví CSV či GPC.' }); return; }
      if (ai.status !== 'hotovo') return;
      const s = ai.data?.statement;
      if (!s || !Array.isArray(s.txns)) { await col('imports').patch(imp.id, { state: 'chyba', error: 'AI počítač v dokumentu nenašel pohyby výpisu. Stáhněte z bankovnictví CSV nebo GPC.' }); return; }
      const unsure = new Set((ai.unsure ?? []).map(String));
      const money = v => (typeof v === 'number' && Number.isFinite(v) ? centsOfNumber(v) : typeof v === 'string' ? toCents(v) : null);
      // nejisté údaje po jednotlivých polích (statement.txns[1].date → booked); celý pohyb = všechna pole
      const unsureOf = i => {
        const pre = `statement.txns[${i}]`, out = new Set();
        for (const u of unsure) {
          if (!u.startsWith(pre)) continue;
          const rest = u.slice(pre.length).replace(/^\./, '');
          if (!rest) S.PROPOSAL_FIELDS.forEach(x => out.add(x));
          else if (AI_FIELDS[rest]) out.add(AI_FIELDS[rest]);
        }
        return S.PROPOSAL_FIELDS.filter(x => out.has(x));
      };
      // Datum nebo částku, které modul ai neukotvil v textu, vrací jako null s cestou v `unsure`. Takový pohyb v návrhu
      // zůstává (jinak by nesedl součet a nešel by doplnit); uživatel údaj doplní z originálu před uložením.
      // Řádek, u kterého AI datum ani částku neuvedla („Převedeno na další stranu“), pohyb není a do návrhu nepatří.
      // Řádek, kterému AI vůbec neuvedla jen datum, nebo jen částku, může být mezisoučet i skutečný pohyb (výpis tiskne
      // datum jednou nad skupinou pohybů). Rozhodne součet: když zůstatky sedí právě s jedním výběrem takových řádků,
      // platí ten; jinak zůstanou všechny s `partial` a uživatel údaj doplní, nebo řádek při kontrole vynechá.
      const given = v => v !== null && v !== undefined && v !== '';
      const claimed = (raw, i, names) => given(raw) || names.some(n => unsure.has(`statement.txns[${i}].${n}`));
      const rows = s.txns.slice(0, 3000).map((x, i) => {
        const booked = isoDate(x.booked ?? x.date), amount = money(x.amount);
        const noDate = booked === null && !claimed(x.booked ?? x.date, i, ['date', 'booked']), noAmount = !Number.isInteger(amount) && !claimed(x.amount, i, ['amount']);
        if (noDate && noAmount) return null;
        const fields = unsureOf(i);
        for (const [f, v] of [['booked', booked], ['amount', amount]]) if (v === null && !fields.includes(f)) fields.push(f);
        return {
          booked, amount: Number.isInteger(amount) ? amount : null, counterName: x.counterName ? cleanText(String(x.counterName)).slice(0, 300) : null,
          counterAccount: normAccount(x.counterAccount), vs: symbol(x.vs), ks: symbol(x.ks), ss: symbol(x.ss), message: x.message ? cleanText(String(x.message)).slice(0, 2000) : null,
          unsure: [...unsure].some(u => u.startsWith(`statement.txns[${i}]`)) || booked === null || amount === null, unsureFields: S.PROPOSAL_FIELDS.filter(f => fields.includes(f)),
          ...(noDate || noAmount ? { partial: true } : {}),
        };
      }).filter(Boolean);
      const proposalTxns = settlePartial(rows, money(s.opening), money(s.closing));
      const ccy = /^[A-Z]{3}$/.test(s.currency ?? '') ? s.currency : 'CZK';
      await col('imports').patch(imp.id, {
        state: 'navrh', error: null,
        // údaje výpisu (zůstatky, období) před pohyby, aby se do meze 50 vešly vždy
        proposal: { account: normAccount(s.account), currency: ccy, opening: money(s.opening), closing: money(s.closing), from: isoDate(s.from), to: isoDate(s.to), txns: proposalTxns, unsure: [...unsure].sort((a, b) => Number(a.startsWith('statement.txns')) - Number(b.startsWith('statement.txns'))).slice(0, 50).map(u => u.slice(0, 60)) },
      });
    }

    ctx.on('change:documents', ({ after }) => {
      if (!after?.id) return undefined;
      return Promise.resolve().then(() => {
        const imp = col('imports').list(i => i.state === 'ceka-ai' && i.docId === after.id)[0];
        return imp ? evaluateDoc(imp, after) : undefined;
      }).catch(e => { if (!(e instanceof LockedError)) ctx.log(`vydaje: dokument ${e?.name}`); });
    });

    /**
     * Výpis z návrhu AI; `edits` = opravy z kontroly vedle originálu (zůstatky a pohyby ve stejném pořadí jako návrh).
     * Opravený výpis prochází stejnou kontrolou součtu.
     */
    /** Pohyby návrhu, kterým chybí datum nebo částka (AI je nepřečetla spolehlivě); `null` = všechny jsou úplné. */
    function incomplete(p) {
      const i = p.txns.findIndex(x => !x.booked || !Number.isInteger(x.amount));
      if (i < 0) return null;
      return { index: i, field: p.txns[i].booked ? 'amount' : 'booked', count: p.txns.filter(x => !x.booked || !Number.isInteger(x.amount)).length };
    }

    function proposalStatement(imp, edits = {}) {
      const p = imp.proposal;
      let list = p.txns;
      if (!edits.txns) {
        const gap = incomplete(p);
        if (gap) throw new HttpError(422, gap.field === 'booked' ? `Pohyb ${gap.index + 1} nemá datum. Doplňte ho podle originálu.` : `Pohyb ${gap.index + 1} nemá částku. Doplňte ji podle originálu.`, { code: 'INVALID', field: `txns[${gap.index}].${gap.field}` });
      }
      if (edits.txns) {
        if (edits.txns.length !== p.txns.length) throw new HttpError(422, 'Počet pohybů neodpovídá návrhu. Načtěte návrh znovu.', { code: 'INVALID', field: 'txns' });
        list = p.txns.map((x, i) => {
          const e = edits.txns[i];
          if (e.skip === true) {
            if (!x.partial) throw new HttpError(422, `Pohyb ${i + 1} nejde vynechat: AI u něj uvedla datum i částku.`, { code: 'INVALID', field: `txns[${i}].skip` });
            return null;
          }
          if (!e.booked) throw new HttpError(422, `Pohyb ${i + 1} nemá datum. Doplňte ho podle originálu.`, { code: 'INVALID', field: `txns[${i}].booked` });
          if (e.amount === null || e.amount === undefined) throw new HttpError(422, `Pohyb ${i + 1} nemá částku. Doplňte ji podle originálu.`, { code: 'INVALID', field: `txns[${i}].amount` });
          return { ...x, booked: e.booked, amount: centsOfNumber(e.amount), counterName: e.counterName ? cleanText(e.counterName).trim().slice(0, 300) || null : null, vs: symbol(e.vs) };
        }).filter(Boolean);
      }
      const edited = (key, fallback) => (key in edits ? (edits[key] === null ? null : centsOfNumber(edits[key])) : fallback);
      const st = statement({
        bank: null, format: 'pdf-ai', account: p.account, currency: p.currency, opening: edited('opening', p.opening), closing: edited('closing', p.closing), period: p.from && p.to ? { from: p.from, to: p.to } : null,
        txns: list.map(x => txn({ booked: x.booked, amount: x.amount, currency: p.currency, kind: kindOf('', x.message, x.amount, x.counterAccount), counterAccount: x.counterAccount, counterName: x.counterName, vs: x.vs, ks: x.ks, ss: x.ss, message: x.message })),
      });
      st.check = checkStatement(st);
      return st;
    }

    /* ---------- billId zrcadlené z účtů (ucty) ---------- */

    async function mirrorBill(billId, oldTxn, newTxn) {
      const txns = col('txns');
      if (oldTxn && txns.get(oldTxn)?.billId === billId) await txns.patch(oldTxn, { billId: null });
      if (newTxn && txns.get(newTxn) && txns.get(newTxn).billId !== billId) await txns.patch(newTxn, { billId });
    }
    ctx.on('change:bills', ({ id, before, after }) => {
      const o = before?.txnId ?? null, n = after?.state === 'zruseno' ? null : after?.txnId ?? null;
      if (o === n) return undefined;
      return mirrorBill(id, o, n).catch(e => { if (!(e instanceof LockedError)) ctx.log(`vydaje: účet ${e?.name}`); });
    });

    ctx.on('open:private', () => {
      later('otevreni', async () => {
        await checkAiImports();
        const bills = ctx.col('bills');
        if (bills) {
          try { for (const b of bills.list(x => x.txnId)) await mirrorBill(b.id, null, b.txnId); } catch (e) { if (!(e instanceof LockedError)) throw e; }
        }
        if (col('txns').count()) await fillRates();
      });
    });

    ctx.every('vydaje.kurzy', 120, () => fillRates(), { comp: 'private' });
    ctx.daily('vydaje.hlidac', '08:00', async () => { await refreshRecurring({ notify: true }); await writeSummaries([today().slice(0, 7), prevMonths(today().slice(0, 7), 1)[0]]); }, { comp: 'private' });

    /* ---------- Dnes a hledání ---------- */

    const czDate = d => (d ? `${Number(d.slice(8, 10))}. ${Number(d.slice(5, 7))}. ${d.slice(0, 4)}` : '');
    const localDayPlus = (d, n) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
    const MONTH_NAMES = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
    const pct = v => `${v > 0 ? '+' : '−'}${Math.abs(Math.round(v * 100))} %`;

    ctx.today(() => {
      const items = [], day = today(), month = day.slice(0, 7);
      for (const r of col('recurring').list()) {
        if (!needsAck(r)) continue;
        const action = { label: 'Beru na vědomí', method: 'POST', path: `/vydaje/predplatne/${r.id}`, body: { seen: true }, done: 'Vzato na vědomí' };
        if (riseOpen(r)) items.push({ id: `vydaje:zdrazeni:${r.id}`, kind: 'platba', title: `Zdražení: ${r.name ?? 'pravidelná platba'}`, sub: `${fmtMoney(c(r.prevAmount))} → ${fmtMoney(c(r.lastAmount))} (${pct(r.changePct ?? 0)}), poslední platba ${czDate(r.lastDate)}`, date: r.lastDate, urgency: 1, link: '#/vydaje/predplatne', action });
        else if (r.isNew && r.state === 'aktivni') items.push({ id: `vydaje:nova:${r.id}`, kind: 'platba', title: `Nová pravidelná platba: ${r.name ?? 'bez názvu'}`, sub: `${fmtMoney(c(r.lastAmount))} každých ${r.period} dní, asi ${fmtMoney(c(r.monthly))} měsíčně`, date: r.lastDate, urgency: 0, link: '#/vydaje/predplatne', action });
        else if (r.state === 'skoncilo' && r.seen !== `konec:${r.lastTxnId}`) items.push({ id: `vydaje:konec:${r.id}`, kind: 'platba', title: `Pravidelná platba skončila: ${r.name ?? 'bez názvu'}`, sub: `Naposledy ${czDate(r.lastDate)} (${fmtMoney(c(r.lastAmount))}); další platba nepřišla`, date: r.lastDate, urgency: 0, link: '#/vydaje/predplatne', action: { ...action, body: { seen: true } } });
      }
      const input = analysisInput();
      const s = monthSummary(month, { ...input, recurring: [] });
      if (s.uncategorized) items.push({ id: 'vydaje:nezarazene', kind: 'platba', title: 'Nezařazené platby', sub: `${s.uncategorized} ${s.uncategorized === 1 ? 'platba' : s.uncategorized < 5 ? 'platby' : 'plateb'} v tomto měsíci bez kategorie`, urgency: 0, link: '#/vydaje/pohyby?stav=nezarazene' });
      for (const l of s.limits) {
        if (l.pct === null || l.pct < 0.9) continue;
        items.push({ id: `vydaje:limit:${l.category}`, kind: 'platba', title: l.over ? `Překročený limit: ${l.name}` : `Limit se blíží: ${l.name}`, sub: `Utraceno ${fmtMoney(l.spent)} z ${fmtMoney(l.limit)} v tomto měsíci`, urgency: l.over ? 2 : 1, link: '#/vydaje/mesic' });
      }
      for (const imp of col('imports').list(i => i.state === 'navrh')) items.push({ id: `vydaje:navrh:${imp.id}`, kind: 'navrh', title: 'Výpis z PDF čeká na kontrolu', sub: `${imp.fileName ?? 'výpis'}: AI počítač navrhl ${imp.proposal?.txns?.length ?? 0} pohybů`, urgency: 1, link: '#/vydaje/import' });
      const pairs = proposePairs(input.txns).length;
      if (pairs) items.push({ id: 'vydaje:prevody', kind: 'platba', title: 'Převod mezi vlastními účty?', sub: `${pairs} ${pairs === 1 ? 'dvojice plateb' : 'dvojic plateb'} ke kontrole`, urgency: 0, link: '#/vydaje/pohyby?stav=prevody' });
      if (Number(day.slice(8, 10)) >= 5) {
        const prev = prevMonths(month, 1)[0], oldest = `${prevMonths(month, 3)[2]}-01`;
        for (const a of input.accounts.filter(x => x.own !== false && (x.coverage ?? []).length)) {
          const end = a.coverage.reduce((m, r) => (r.to > m ? r.to : m), '');
          if (end && end < monthEnd(prev) && end >= oldest) items.push({ id: `vydaje:vypis:${a.id}`, kind: 'platba', title: `Nahrajte výpis za ${MONTH_NAMES[Number(prev.slice(5)) - 1]}`, sub: `Účet ${a.name}: výpisy jsou nahrané do ${czDate(end)}`, urgency: 0, link: '#/vydaje/import' });
        }
      }
      return items;
    });

    ctx.searchable('txns', t => ({
      title: t.merchant || t.counterName || t.message || 'Platba',
      text: [t.message, t.note, t.vs ? `VS ${t.vs}` : null, t.counterAccount, CATEGORY.get(t.category)?.name].filter(Boolean).join(' '),
      date: t.date, kind: 'platba', link: `#/vydaje/pohyby/${t.id}`,
    }));

    /* ---------- trasy ---------- */

    const P = { comp: 'private' };
    const accountsView = () => {
      const txns = col('txns');
      return col('accounts').list().map(a => {
        const list = txns.by('accountId', a.id);
        return { ...a, count: list.length, lastBooked: list.reduce((m, t) => (t.booked > m ? t.booked : m), '') || null };
      }).sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    };
    const view = (t, names) => ({ ...t, accountName: names.get(t.accountId) ?? null, categoryName: CATEGORY.get(t.category)?.name ?? t.category });
    const accountNames = () => new Map(col('accounts').list().map(a => [a.id, a.name]));
    const month = q => {
      const m = q.get('m') || today().slice(0, 7);
      if (!MONTH_RE.test(m)) throw new HttpError(422, 'Měsíc zadejte ve tvaru RRRR-MM.', { code: 'INVALID', field: 'm' });
      return m;
    };

    ctx.route('GET', '/api/vydaje/stav', async () => ({
      accounts: col('accounts').count(), txns: col('txns').count(), imports: col('imports').count(),
      lastImport: col('imports').list(i => i.state === 'hotovo').reduce((m, i) => (i.createdAt > (m ?? '') ? i.createdAt : m), null),
      waiting: col('imports').list(i => i.state === 'ceka-ai' || i.state === 'navrh').length,
      ai: aiOn(), documents: typeof ctx.api.dokumenty?.add === 'function', bills: !!ctx.col('bills'), monthBy: opts().monthBy, today: today(),
    }), P);

    ctx.route('GET', '/api/vydaje/kategorie', async () => CATEGORIES, P);

    ctx.route('GET', '/api/vydaje/mesic', async req => {
      const m = month(req.query), input = analysisInput();
      const recurring = recurringNow(input.txns);
      const s = monthSummary(m, { ...input, recurring });
      const months = [...new Set(input.txns.map(t => monthOf(dayOf(t, input.monthBy))))].sort();
      const names = accountNames();
      return {
        ...czkMonth(s), accounts: input.accounts.length, months, recurringMonthly: recurringMonthly(),
        incomplete: s.incomplete.map(x => ({ ...x, name: names.get(x.accountId) ?? x.name })), today: input.today,
      };
    }, P);

    ctx.route('GET', '/api/vydaje/rok', async req => {
      const y = req.query.get('r') || today().slice(0, 4);
      if (!/^\d{4}$/.test(y)) throw new HttpError(422, 'Rok zadejte čtyřmi číslicemi.', { code: 'INVALID', field: 'r' });
      const ys = yearSummary(y, { txns: col('txns').list(), monthBy: opts().monthBy });
      return { ...ys, months: ys.months.map(m => ({ ...m, income: kc(m.income), expenses: kc(m.expenses), left: kc(m.left) })), series: ys.series.map(x => ({ ...x, values: x.values.map(kc) })) };
    }, P);

    ctx.route('GET', '/api/vydaje/pohyby', async req => {
      const q = req.query, m = q.get('m'), acc = q.get('ucet'), cat = q.get('kategorie'), state = q.get('stav'), text = (q.get('q') ?? '').trim().toLowerCase();
      if (m && !MONTH_RE.test(m)) throw new HttpError(422, 'Měsíc zadejte ve tvaru RRRR-MM.', { code: 'INVALID', field: 'm' });
      if (text.length > 100) throw new HttpError(422, 'Hledaný text je příliš dlouhý.', { code: 'INVALID', field: 'q' });
      const by = opts().monthBy, names = accountNames();
      if (state === 'prevody') {
        return { items: [], pairs: proposePairs(col('txns').list()).map(p => ({ out: view(p.out, names), in: view(p.in, names), gap: p.gap })) };
      }
      const all = col('txns').list(t => (!m || monthOf(dayOf(t, by)) === m) && (!acc || t.accountId === acc) && (!cat || t.category === cat)
        && (!state || (state === 'nezarazene' && t.category === 'ostatni') || (state === 'ai' && t.by === 'ai') || (state === 'overit' && (t.unsure || t.possibleDup)) || (state === 'bez-kurzu' && t.czk === null))
        && (!text || [t.merchant, t.counterName, t.message, t.note, t.vs].some(v => String(v ?? '').toLowerCase().includes(text))));
      all.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
      return { items: all.slice(0, 3000).map(t => view(t, names)), total: all.length };
    }, P);

    ctx.route('GET', '/api/vydaje/pohyby/:id', async req => {
      const t = col('txns').get(req.params.id);
      if (!t) throw new HttpError(404, 'Pohyb neexistuje.', { code: 'NOT_FOUND' });
      const name = cleanMerchant(t.merchant || t.counterName || '');
      const similar = name ? col('txns').list(x => x.id !== t.id && cleanMerchant(x.merchant || x.counterName || '') === name).length : 0;
      const bill = t.billId ? ctx.col('bills')?.get(t.billId) ?? null : null;
      return { ...view(t, accountNames()), similar, bill: bill ? { id: bill.id, vendor: bill.vendor, state: bill.state } : null };
    }, P);

    ctx.route('POST', '/api/vydaje/pohyby/:id', async req => {
      const b = check(S.TXN_EDIT, req.body);
      const txns = col('txns'), t = txns.get(req.params.id);
      if (!t) throw new HttpError(404, 'Pohyb neexistuje.', { code: 'NOT_FOUND' });
      if (b.category !== undefined && !CATEGORY.has(b.category)) throw new HttpError(422, 'Neznámá kategorie.', { code: 'INVALID', field: 'category' });
      const patch = {};
      if (b.category !== undefined) Object.assign(patch, { category: b.category, by: 'uzivatel', unsure: false, ruleId: null });
      if (b.note !== undefined) patch.note = b.note ? cleanText(b.note) : null;
      if (b.excluded !== undefined) patch.excluded = b.excluded;
      const updated = await txns.patch(t.id, patch, { rev: b.rev });
      let applied = 0;
      if (b.category !== undefined && b.applyToSimilar) {
        const name = cleanMerchant(t.merchant || t.counterName || ''), acc = accountKey(t.counterAccount);
        const rule = name ? { match: 'merchant', value: name } : acc ? { match: 'account', value: acc } : null;
        if (!rule) throw new HttpError(422, 'Pohyb nemá obchodníka ani protiúčet, pravidlo nejde vytvořit.', { code: 'INVALID', field: 'applyToSimilar' });
        const rules = col('catRules'), old = rules.list(r => r.match === rule.match && r.value === rule.value)[0];
        await rules.put({ ...(old ? { id: old.id } : {}), ...rule, label: cleanText(t.merchant || t.counterName || t.counterAccount || '').slice(0, 200) || null, category: b.category });
        applied = await recategorize();
      } else afterChange([monthOf(dayOf(t, opts().monthBy))]);
      return { txn: view(updated, accountNames()), applied };
    }, P);

    ctx.route('GET', '/api/vydaje/predplatne', async () => {
      // platba, která z výpisů zmizela, se ukáže jen jako nehlídaná (pamatuje si volbu uživatele)
      const items = col('recurring').list(r => r.state !== 'neaktivni' || r.ignored).sort((a, b) => (a.state === b.state ? b.monthly - a.monthly : a.state === 'aktivni' ? -1 : 1));
      return { items: items.map(r => ({ ...r, needsAck: needsAck(r) })), monthly: recurringMonthly() };
    }, P);

    ctx.route('POST', '/api/vydaje/predplatne/:id', async req => {
      const b = check(S.RECURRING_EDIT, req.body);
      const r = col('recurring').get(req.params.id);
      if (!r) throw new HttpError(404, 'Opakovaná platba neexistuje.', { code: 'NOT_FOUND' });
      const patch = {};
      if (b.ignored !== undefined) patch.ignored = b.ignored;
      if (b.seen) {
        patch.seen = r.state === 'skoncilo' && !riseOpen(r) && !r.isNew ? `konec:${r.lastTxnId}` : r.lastTxnId;
        if (r.rise) patch.riseSeen = r.riseTxnId;
      }
      return col('recurring').patch(r.id, patch);
    }, P);

    ctx.route('POST', '/api/vydaje/prevody', async req => {
      const b = check(S.PAIR, req.body);
      const txns = col('txns'), a = txns.get(b.out), d = txns.get(b.in);
      if (!a || !d) throw new HttpError(404, 'Pohyb neexistuje.', { code: 'NOT_FOUND' });
      if (b.accept) {
        const pairId = newId();
        // jen pole párování a jen u nezměněných pohybů (rev); když se druhý mezitím změnil, první se vrátí
        await txns.patch(a.id, { pairId, category: 'prevod', by: 'uzivatel', unsure: false }, { rev: a.rev });
        try { await txns.patch(d.id, { pairId, category: 'prevod', by: 'uzivatel', unsure: false }, { rev: d.rev }); } catch (e) {
          await txns.patch(a.id, { pairId: a.pairId ?? null, category: a.category, by: a.by ?? null, unsure: !!a.unsure }).catch(() => {});
          throw e;
        }
        const loose = [a, d].find(t => !t.counterAccount && (t.merchant || t.counterName));
        if (loose) {
          const value = cleanMerchant(loose.merchant || loose.counterName);
          if (value && !col('catRules').list(r => r.match === 'merchant' && r.value === value).length) await col('catRules').put({ match: 'merchant', value, label: cleanText(loose.merchant || loose.counterName).slice(0, 200), category: 'prevod' });
        }
        afterChange([monthOf(dayOf(a, opts().monthBy))]);
      } else {
        for (const [x, y] of [[a, d], [d, a]]) await txns.patch(x.id, { pairRejected: [...new Set([...(x.pairRejected ?? []), y.id])].slice(-20) }, { rev: x.rev });
      }
      return { ok: true };
    }, P);

    /* vlastní účty */
    ctx.route('GET', '/api/vydaje/ucty-vlastni', async () => accountsView(), P);
    ctx.route('POST', '/api/vydaje/ucty-vlastni', async req => {
      const b = check(S.ACCOUNT_EDIT, req.body);
      if (!b.name) throw new HttpError(422, 'Pole je povinné.', { code: 'INVALID', field: 'name' });
      const number = b.number ? normAccount(b.number) : null;
      if (b.number && !number) throw new HttpError(422, accountHint(b.number), { code: 'INVALID', field: 'number' });
      const rec = await col('accounts').put({ name: cleanText(b.name), bank: b.bank ?? null, number: number && !/^[A-Z]{2}\d{2}/.test(number) ? number : null, iban: number && /^[A-Z]{2}\d{2}/.test(number) ? number : null, currency: b.currency ?? 'CZK', own: b.own ?? true, coverage: [], lastBalance: null, note: b.note ?? null });
      await recategorize();
      return rec;
    }, P);
    ctx.route('PUT', '/api/vydaje/ucty-vlastni/:id', async req => {
      const b = check(S.ACCOUNT_EDIT, req.body);
      const a = col('accounts').get(req.params.id);
      if (!a) throw new HttpError(404, 'Účet neexistuje.', { code: 'NOT_FOUND' });
      const patch = {};
      for (const k of ['name', 'own', 'note', 'bank']) if (b[k] !== undefined) patch[k] = typeof b[k] === 'string' ? cleanText(b[k]) : b[k];
      if (b.number !== undefined) {
        const n = b.number ? normAccount(b.number) : null;
        if (b.number && !n) throw new HttpError(422, accountHint(b.number), { code: 'INVALID', field: 'number' });
        patch.number = n && !/^[A-Z]{2}\d{2}/.test(n) ? n : null;
        if (n && /^[A-Z]{2}\d{2}/.test(n)) patch.iban = n;
      }
      if (b.currency !== undefined && b.currency !== a.currency) {
        if (col('txns').by('accountId', a.id).length) throw new HttpError(422, 'Měnu účtu s nahranými pohyby nejde změnit.', { code: 'INVALID', field: 'currency' });
        patch.currency = b.currency;
      }
      const rec = await col('accounts').patch(a.id, patch, { rev: b.rev });
      if ('own' in patch || 'number' in patch) await recategorize();
      return rec;
    }, P);
    ctx.route('DELETE', '/api/vydaje/ucty-vlastni/:id', async req => serial(async () => {
      const a = col('accounts').get(req.params.id);
      if (!a) throw new HttpError(404, 'Účet neexistuje.', { code: 'NOT_FOUND' });
      const txns = col('txns'), by = opts().monthBy, months = new Set((a.coverage ?? []).flatMap(r => monthsBetween(r.from, r.to)));
      let n = 0;
      for (const t of txns.by('accountId', a.id)) { await txns.del(t.id); months.add(monthOf(dayOf(t, by))); n++; }
      await col('accounts').del(a.id);
      // součty v ops za všechny měsíce, kterých se účet týkal, nejen za ten běžící
      afterChange([...months]);
      return { ok: true, removed: n };
    }), { ...P, sudo: true });

    /* pravidla, limity, profily */
    ctx.route('GET', '/api/vydaje/pravidla', async () => col('catRules').list().map(r => ({ ...r, categoryName: CATEGORY.get(r.category)?.name ?? r.category })), P);
    ctx.route('POST', '/api/vydaje/pravidla', async req => {
      const b = check(S.RULE_NEW, req.body);
      if (!CATEGORY.has(b.category)) throw new HttpError(422, 'Neznámá kategorie.', { code: 'INVALID', field: 'category' });
      const value = b.match === 'account' ? accountKey(b.value) : cleanMerchant(b.value);
      if (!value) throw new HttpError(422, b.match === 'account' ? accountHint(b.value) : 'Název obchodníka je prázdný.', { code: 'INVALID', field: 'value' });
      const old = col('catRules').list(r => r.match === b.match && r.value === value)[0];
      const rec = await col('catRules').put({ ...(old ? { id: old.id } : {}), match: b.match, value, label: cleanText(b.value).slice(0, 200), category: b.category });
      const applied = await recategorize();
      return { rule: rec, applied };
    }, P);
    ctx.route('DELETE', '/api/vydaje/pravidla/:id', async req => {
      if (!col('catRules').get(req.params.id)) throw new HttpError(404, 'Pravidlo neexistuje.', { code: 'NOT_FOUND' });
      await col('catRules').del(req.params.id);
      const applied = await recategorize();
      return { ok: true, applied };
    }, P);
    ctx.route('GET', '/api/vydaje/limity', async () => col('budgets').list(), P);
    ctx.route('PUT', '/api/vydaje/limity', async req => {
      const b = check(S.BUDGET_SET, req.body);
      if (!CATEGORY.has(b.category) || CATEGORY.get(b.category).type !== 'vydaj') throw new HttpError(422, 'Limit jde nastavit jen výdajové kategorii.', { code: 'INVALID', field: 'category' });
      if (b.amount === null) { await col('budgets').del(b.category); return { ok: true }; }
      return col('budgets').put({ id: b.category, category: b.category, amount: Math.round(b.amount * 100) / 100 });
    }, P);
    ctx.route('GET', '/api/vydaje/profily', async () => col('csvProfiles').list(), P);
    ctx.route('DELETE', '/api/vydaje/profily/:id', async req => {
      if (!col('csvProfiles').get(req.params.id)) throw new HttpError(404, 'Profil neexistuje.', { code: 'NOT_FOUND' });
      await col('csvProfiles').del(req.params.id);
      return { ok: true };
    }, P);

    /* import */
    ctx.route('POST', '/api/vydaje/import', async req => {
      let parsed;
      try { parsed = parseFile(req.body, { profiles: col('csvProfiles').list() }); } catch (e) { throw importHttp(e); }
      if (parsed.type === 'statements') {
        parsed.statements = mergeStatements(parsed.statements, checkStatement);
        if (parsed.statements.length > MAX_STATEMENTS) throw new HttpError(422, `Soubor obsahuje ${parsed.statements.length} výpisů, které na sebe nenavazují; najednou jde uložit nejvýš ${MAX_STATEMENTS}. Stáhněte z bankovnictví kratší období.`, { code: 'TOO_MANY_STATEMENTS' });
      }
      const p = { id: newId(), at: ctx.clock(), name: fileName(req.headers['x-file-name']), sha256: sha256hex(req.body), parsed, buf: parsed.type === 'statements' ? null : req.body, profileId: parsed.profileId ?? null };
      keep(p);
      return respond(p, null);
    }, { ...P, raw: true, limit: MAX_FILE });

    ctx.route('POST', '/api/vydaje/import/:id/nahled', async req => respond(preview(req.params.id), check(S.ASSIGN, req.body)), P);

    ctx.route('POST', '/api/vydaje/import/:id/prirazeni', async req => {
      const b = check(S.MAPPING, req.body), p = preview(req.params.id);
      if (p.parsed.type !== 'mapping') throw new HttpError(409, 'Tento soubor přiřazení sloupců nepotřebuje.', { code: 'STATE' });
      const cols = Object.values(b.columns);
      if (cols.some(i => i >= p.parsed.header.length)) throw new HttpError(422, 'Sloupec v souboru není.', { code: 'INVALID', field: 'columns' });
      const has = r => Number.isInteger(b.columns[r]);
      if (!has('date') && !has('booked')) throw new HttpError(422, 'Vyberte sloupec s datem.', { code: 'INVALID', field: 'columns.date' });
      if (b.expense === 'two' ? !has('debit') && !has('credit') : !has('amount')) throw new HttpError(422, 'Vyberte sloupec s částkou.', { code: 'INVALID', field: 'columns.amount' });
      if (b.expense === 'direction' && (!has('direction') || !b.outValue)) throw new HttpError(422, 'Vyberte sloupec se směrem a napište, jaký text znamená výdaj.', { code: 'INVALID', field: 'outValue' });
      const mapping = { ...b, delimiter: p.parsed.delimiter, headerIndex: p.parsed.headerIndex };
      let parsed;
      try { parsed = parseWithMapping(p.buf, mapping); } catch (e) { throw importHttp(e); }
      if (!parsed.statements[0].txns.length) throw new HttpError(422, 'S tímto přiřazením se nepřečetl žádný pohyb. Zkontrolujte sloupec s datem a částkou a pořadí dne a měsíce.', { code: 'MAPPING' });
      if (b.save) {
        const fp = fingerprint(p.parsed.header, p.parsed.delimiter), old = col('csvProfiles').list(x => x.fingerprint === fp)[0];
        const prof = await col('csvProfiles').put({
          ...(old ? { id: old.id } : {}), fingerprint: fp, name: cleanText(b.name ?? '').trim().slice(0, 80) || p.name.slice(0, 80), delimiter: p.parsed.delimiter,
          columns: b.columns, dateOrder: b.dateOrder, decimal: b.decimal, expense: b.expense, outValue: b.outValue ?? null, currency: b.currency, accountId: old?.accountId ?? null,
        });
        p.profileId = prof.id;
      }
      p.parsed = parsed;
      p.buf = null;
      return respond(p, null);
    }, P);

    ctx.route('POST', '/api/vydaje/import/:id/ulozit', async req => serial(async () => {
      const b = check(S.ASSIGN, req.body), p = preview(req.params.id);
      if (p.parsed.type !== 'statements') throw new HttpError(409, 'Soubor ještě není přečtený jako výpis.', { code: 'STATE' });
      const assign = b.statements?.length ? b : { ...b, ...(defaultAssign(p) ?? {}) };
      const out = await commit(p.parsed, assign, { name: p.name, sha256: p.sha256 });
      previews.delete(p.id);
      if (p.profileId && col('csvProfiles').get(p.profileId)) await col('csvProfiles').patch(p.profileId, { accountId: out.accounts[0].id });
      return out;
    }), P);

    ctx.route('POST', '/api/vydaje/import/:id/pdf', async req => {
      check(S.EMPTY, req.body);
      const p = preview(req.params.id);
      if (p.parsed.type !== 'pdf') throw new HttpError(409, 'Soubor není PDF.', { code: 'STATE' });
      if (typeof ctx.api.dokumenty?.add !== 'function' || typeof ctx.api.ai?.readDocument !== 'function') throw new HttpError(422, 'PDF výpis umí přečíst jen AI počítač spolu s modulem Dokumenty. Stáhněte z bankovnictví CSV, GPC nebo XML.', { code: 'NO_AI' });
      if (!aiOn()) throw new HttpError(422, 'AI počítač není připojený. Připojte ho v Nastavení, nebo stáhněte z bankovnictví CSV, GPC či XML.', { code: 'NO_AI' });
      const importId = newId();
      const doc = await ctx.api.dokumenty.add({ buffer: p.buf, name: p.name, title: 'Bankovní výpis', kind: 'vypis', date: null, tags: ['výpis'], source: { type: 'vydaje', ref: importId }, read: false });
      const docId = doc?.id;
      if (typeof docId !== 'string') throw new HttpError(502, 'Dokument se nepodařilo uložit.', { code: 'DOC' });
      // Stejný soubor už je v Dokumentech jako jiný druh: AI by ho nečetla jako výpis (pohyby čte jen u druhu „vypis“).
      if (doc.duplicate && typeof doc.kind === 'string' && doc.kind !== 'vypis') throw new HttpError(409, 'Tento soubor už je v Dokumentech uložený jako jiný druh dokumentu. Změňte tam druh na Bankovní výpis a nahrajte ho znovu, nebo stáhněte z bankovnictví CSV či GPC.', { code: 'DOC_KIND' });
      await col('imports').put({ id: importId, format: 'pdf-ai', bank: null, encoding: null, fileName: p.name, sha256: p.sha256, state: 'ceka-ai', statements: [], added: 0, known: 0, skipped: 0, possibleDup: 0, docId, error: null, proposal: null });
      previews.delete(p.id);
      await ctx.api.ai.readDocument(docId);
      return { importId, state: 'ceka-ai' };
    }, P);

    ctx.route('GET', '/api/vydaje/importy', async () => col('imports').list().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map(i => ({ ...i, proposal: i.proposal ? { ...i.proposal, txns: undefined, count: i.proposal.txns.length } : null })), P);
    ctx.route('GET', '/api/vydaje/importy/:id', async req => {
      const imp = col('imports').get(req.params.id);
      if (!imp) throw new HttpError(404, 'Import neexistuje.', { code: 'NOT_FOUND' });
      if (imp.state !== 'navrh') return imp;
      // chybí-li u některého pohybu datum nebo částka, součet nejde ověřit, dokud je uživatel nedoplní
      const gap = incomplete(imp.proposal);
      const check = gap ? { balance: null, diff: null, count: null, running: null, missing: gap.count } : { ...proposalStatement(imp).check, missing: 0 };
      // originál vedle návrhu: přečtený text dokumentu (jen jako text), jinak aspoň odkaz do Dokumentů
      let text = null;
      try { text = await ctx.api.dokumenty?.text?.(imp.docId); } catch { text = null; }
      const source = { docId: imp.docId ?? null, text: typeof text === 'string' && text.trim() ? cleanText(text).slice(0, 300_000) : null };
      return { ...imp, check, source, accounts: col('accounts').list().map(a => ({ id: a.id, name: a.name, number: a.number, currency: a.currency })) };
    }, P);
    ctx.route('POST', '/api/vydaje/importy/:id/ulozit', async req => serial(async () => {
      const b = check(S.PROPOSAL_SAVE, req.body), imp = col('imports').get(req.params.id);
      if (!imp || imp.state !== 'navrh') throw new HttpError(409, 'Návrh už není k dispozici.', { code: 'STATE' });
      const st = proposalStatement(imp, b);
      if (st.check.balance === null) throw new HttpError(422, 'Ve výpisu chybí počáteční nebo konečný zůstatek, takže součet nejde zkontrolovat. Stáhněte z bankovnictví CSV nebo GPC.', { code: 'BALANCE' });
      const out = await commit({ type: 'statements', format: 'pdf-ai', bank: null, encoding: null, statements: [st] }, { statements: [{ index: 0, accountId: b.accountId ?? null, account: b.account ?? null, from: b.from ?? null, to: b.to ?? null }] }, { name: imp.fileName, sha256: imp.sha256, docId: imp.docId });
      await col('imports').del(imp.id);
      return out;
    }), P);
    ctx.route('POST', '/api/vydaje/importy/:id/zahodit', async req => {
      check(S.EMPTY, req.body);
      const imp = col('imports').get(req.params.id);
      if (!imp || (imp.state !== 'navrh' && imp.state !== 'chyba' && imp.state !== 'ceka-ai')) throw new HttpError(409, 'Tento import nejde zahodit.', { code: 'STATE' });
      return col('imports').patch(imp.id, { state: 'odmitnuto', proposal: null });
    }, P);
    ctx.route('DELETE', '/api/vydaje/importy/:id', async req => serial(async () => {
      const imp = col('imports').get(req.params.id);
      if (!imp) throw new HttpError(404, 'Import neexistuje.', { code: 'NOT_FOUND' });
      const txns = col('txns'), by = opts().monthBy, months = new Set((imp.statements ?? []).flatMap(st => monthsBetween(st.from, st.to)));
      let n = 0;
      for (const t of txns.by('importId', imp.id)) { await txns.del(t.id); months.add(monthOf(dayOf(t, by))); n++; }
      await col('imports').del(imp.id);
      await recomputeCoverage(imp);
      afterChange([...months]);
      return { ok: true, removed: n };
    }), { ...P, sudo: true });
  },
};
