// Import výpisu: náhled (nové / už známé / přeskočené / možné duplicity), stálý klíč pohybu a uložení.
// Klíč: s ID banky „účet|měna|druh exportu|id“, bez ID obsah pohybu + pořadí výskytu v souboru (#1, #2…),
// takže překryv výpisů ani opakovaný import nic nezdvojí. Jiný formát téhož účtu hlídá měkká shoda (±3 dny).
import crypto from 'node:crypto';
import { HttpError, addDays, addMonths, cleanText, diffDays, newId } from '../../util.js';
import { accountKey, account as normAccount, fromCents, headerKey, stripDia } from '../../bank/text.js';
import { categorize, cleanMerchant } from '../../bank/categorize.js';
import { mergeRanges } from '../../bank/analyze.js';
import { BANK_NAMES } from '../../bank/csv.js';

const FAMILY = { 'fio-vypis': 'fio', 'fio-api': 'fio', 'xlsx-revolut': 'revolut', revolut: 'revolut' };
export const familyOf = format => FAMILY[format] ?? format;
const norm = s => headerKey(s).replace(/[^a-z0-9]+/g, ' ').trim();

export const FORMAT_NAMES = {
  abo: 'ABO/GPC', camt053: 'XML camt.053', 'moneta-xml': 'XML MONETA', 'csob-txt': 'ČSOB TXT', 'csv-vlastni': 'CSV podle přiřazení', 'pdf-ai': 'PDF (AI)',
  'fio-vypis': 'CSV výpis Fio', 'fio-api': 'CSV Fio API', 'fio-pohyby': 'CSV pohyby Fio', 'kb-plus': 'CSV KB+', rb: 'CSV Raiffeisenbank', airbank: 'CSV Air Bank',
  partners: 'CSV Partners', unicredit: 'CSV UniCredit', george: 'CSV George', mbank: 'CSV mBank', 'mbank-starsi': 'CSV mBank', revolut: 'CSV Revolut',
  'xlsx-revolut': 'XLSX Revolut', wise: 'CSV Wise',
};

/** Obsahový klíč bez pořadí. */
export function baseKey(accountId, currency, format, t) {
  if (t.bankId) return `${accountId}|${currency}|${familyOf(format)}|id:${t.bankId}`;
  const text = norm([t.merchant ?? t.counterName, t.message, t.bankType].filter(Boolean).join(' '));
  return `${accountId}|${t.booked}|${t.amount}|${currency}|${t.counterAccount ?? ''}|${t.vs ?? ''}|${text}`;
}
const hashKey = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);

/** Klíče pohybů výpisu v pořadí souboru: [{key, n}]. */
export function keysFor(accountId, currency, format, txns) {
  const seen = new Map();
  return txns.map(t => {
    const base = baseKey(accountId, currency, format, t), n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { key: hashKey(`${base}#${n}`), n };
  });
}

// Stejný obchodník i v jiném zápisu banky: „ALBERT HYPERMARKET 1234“ a „ALBERT 1234“ sdílejí slovo „albert“.
const sameName = (a, b) => {
  const x = new Set(cleanMerchant(a ?? '').split(' ').filter(w => w.length >= 3)), y = cleanMerchant(b ?? '').split(' ').filter(w => w.length >= 3);
  return y.some(w => x.has(w));
};

/** Účet z výpisu odpovídá uloženému: stejné číslo, nebo číslo bez kódu banky (ABO ho často nemá). */
export function sameAccount(stored, fromFile) {
  const a = accountKey(stored), b = accountKey(fromFile);
  if (!a || !b) return false;
  return a === b || (!b.includes('/') && a.startsWith(`${b}/`)) || (!a.includes('/') && b.startsWith(`${a}/`));
}

/**
 * Roztřídí pohyby výpisu proti uloženým: {fresh:[i], known:[i], dup:[{i, existingId}]}.
 * `existing` = uložené pohyby účtu, `formatOf(importId)` = druh exportu, ze kterého pohyb pochází.
 */
export function classify(txnsCol, accountId, currency, format, txns, { existing = [], formatOf = () => null } = {}) {
  const keys = keysFor(accountId, currency, format, txns);
  const out = { keys, fresh: [], known: [], dup: [] };
  const claimed = new Set();
  const family = familyOf(format);
  keys.forEach(({ key }, i) => {
    if (txnsCol.by('key', key).length) { out.known.push(i); return; }
    const t = txns[i], amount = fromCents(t.amount);
    const twin = existing.find(e => !claimed.has(e.id) && e.amount === amount && Math.abs(diffDays(e.booked, t.booked)) <= 3
      && familyOf(formatOf(e.importId)) !== family
      && ((t.counterAccount && e.counterAccount === t.counterAccount) || (t.vs && e.vs === t.vs) || sameName(t.merchant ?? t.counterName, e.merchant ?? e.counterName)));
    if (twin) { claimed.add(twin.id); out.dup.push({ i, existingId: twin.id }); } else out.fresh.push(i);
  });
  return out;
}

/** Pohyb výpisu (částky v setinách) → záznam kolekce txns (částky se dvěma desetinnými místy). */
export function toRecord(t, { accountId, currency, importId, key, n, fx }) {
  const amount = fromCents(t.amount);
  let czk = null, rate = null, rateSource = null;
  if (currency === 'CZK') czk = amount;
  else if (t.origCurrency === 'CZK' && t.origAmount) {
    czk = fromCents(t.amount < 0 ? -Math.abs(t.origAmount) : Math.abs(t.origAmount));
    rate = Math.round((Math.abs(t.origAmount) / Math.abs(t.amount || 1)) * 1e6) / 1e6;
    rateSource = 'vypis';
  } else if (fx) {
    czk = fromCents(Math.round(t.amount * fx.rate));
    rate = Math.round(fx.rate * 1e6) / 1e6;
    rateSource = 'cnb';
  }
  const clip = (s, n2) => (s == null ? null : cleanText(String(s)).slice(0, n2));
  return {
    id: newId(), accountId, key, n, bankId: clip(t.bankId, 120), date: t.executed ?? t.booked, booked: t.booked, amount, currency,
    czk, rate, rateSource, rateDate: rateSource === 'cnb' ? fx.date : null,
    origAmount: t.origAmount === null ? null : fromCents(t.origAmount), origCurrency: t.origCurrency ?? null,
    counterName: clip(t.counterName, 300), counterAccount: clip(t.counterAccount, 60), vs: t.vs, ks: t.ks, ss: t.ss, message: clip(t.message, 2000), type: clip(t.bankType, 200),
    kind: t.kind, merchant: clip(t.merchant, 300), city: clip(t.city, 120), category: 'ostatni', by: null, ruleId: null, unsure: false,
    pairId: null, billId: null, note: null, importId, excluded: false, possibleDup: false,
  };
}

/** Vlastní účty jako klíče čísel (i z IBAN). */
export function ownKeys(accounts) {
  const out = new Set();
  for (const a of accounts) {
    if (a.own === false) continue;
    for (const v of [a.number, a.iban]) { const k = accountKey(v); if (k) out.add(k); }
  }
  return out;
}

/** Kategorie nových pohybů; storno převezme kategorii původního pohybu (stejná částka s opačným znaménkem a protiúčet). */
export function categorizeAll(records, { accounts, rules, existing = [] }) {
  const own = ownKeys(accounts);
  for (const r of records) {
    if (r.by === 'uzivatel') continue;
    if (r.kind === 'storno') {
      const orig = [...existing, ...records].find(o => o !== r && o.kind !== 'storno' && o.accountId === r.accountId && o.amount === -r.amount
        && (o.counterAccount ?? null) === (r.counterAccount ?? null) && o.booked <= r.booked && diffDays(o.booked, r.booked) <= 120);
      if (orig) { Object.assign(r, { category: orig.category, by: orig.by ?? 'pravidlo', ruleId: null, unsure: !!orig.unsure }); continue; }
    }
    const res = categorize(r, { own, rules });
    Object.assign(r, { category: res.category, by: res.by, ruleId: res.ruleId, unsure: res.unsure });
  }
  return records;
}

/** Popis výpisu pro náhled bez ukládání. */
export function describeStatement(st, i, { assignment, accounts, txnsCol, formatOf, accountTxns }) {
  const acc = assignment?.accountId ? accounts.find(a => a.id === assignment.accountId) : null;
  const suggested = acc ?? (st.account ? accounts.find(a => (sameAccount(a.number, st.account) || sameAccount(a.iban, st.account)) && (st.currencyFromAccount || a.currency === st.currency)) : null) ?? null;
  const currency = st.currencyFromAccount && suggested ? suggested.currency : st.currency ?? suggested?.currency ?? 'CZK';
  const cls = suggested ? classify(txnsCol, suggested.id, currency, st.format, st.txns, { existing: accountTxns(suggested.id), formatOf }) : { fresh: st.txns.map((_, k) => k), known: [], dup: [] };
  const dates = st.txns.map(t => t.booked).sort();
  const sample = idx => idx.slice(0, 20).map(k => sampleTxn(st.txns[k]));
  return {
    index: i, bank: st.bank, bankName: BANK_NAMES[st.bank] ?? null, format: st.format, formatName: FORMAT_NAMES[st.format] ?? st.format, account: st.account, currency,
    currencyFromAccount: !!st.currencyFromAccount, opening: st.opening, closing: st.closing, period: st.period,
    dates: dates.length ? { from: dates[0], to: dates.at(-1) } : null, check: st.check,
    suggestedAccountId: suggested?.id ?? null, counts: { total: st.txns.length, fresh: cls.fresh.length, known: cls.known.length, possibleDup: cls.dup.length, skipped: st.skipped.length },
    skipped: summarizeSkipped(st.skipped), fresh: sample(cls.fresh), possibleDups: cls.dup.slice(0, 20).map(d => sampleTxn(st.txns[d.i])),
    sums: { in: st.txns.filter(t => t.amount > 0).reduce((a, t) => a + t.amount, 0), out: st.txns.filter(t => t.amount < 0).reduce((a, t) => a + t.amount, 0) },
  };
}

const SKIP_TEXT = {
  nezauctovano: 'čekající (nezaúčtované) platby', stav: 'nedokončené nebo vrácené platby', castka: 'řádky bez částky', datum: 'řádky bez data',
  'cizi-mena-vyrovnani': 'cizoměnové řádky zaúčtované jako „Vyrovnávací úhrada“ v Kč', neucetni: 'neúčetní položky', zamitnuto: 'zamítnuté platby', nula: 'nulové pohyby',
};
function summarizeSkipped(list) {
  const by = new Map();
  for (const s of list) by.set(s.reason, (by.get(s.reason) ?? 0) + 1);
  return [...by].map(([reason, count]) => ({ reason, text: SKIP_TEXT[reason] ?? 'přeskočené řádky', count }));
}

const sampleTxn = t => ({
  booked: t.booked, executed: t.executed, amount: t.amount, currency: t.currency, name: cleanText(t.merchant ?? t.counterName ?? t.message ?? '') || null,
  message: t.message ? cleanText(t.message).slice(0, 200) : null, kind: t.kind,
});

/** Vysvětlení zastaveného importu (nesedí zůstatky). */
export function balanceError(st, fmtMoney) {
  return new HttpError(422, `Import se zastavil: počáteční zůstatek ${fmtMoney(st.opening, st.currency)} a pohyby ve výpisu nedávají konečný zůstatek ${fmtMoney(st.closing, st.currency)} (rozdíl ${fmtMoney(st.check.diff, st.currency)}). Výpis je nejspíš neúplný nebo poškozený; stáhněte ho z bankovnictví znovu.`, { code: 'BALANCE' });
}

/** Období, které výpis pokrývá: zadané uživatelem, ze souboru, nebo od prvního do posledního pohybu. */
export function periodOf(st, assignment) {
  const dates = st.txns.map(t => t.booked).sort();
  const from = assignment?.from ?? st.period?.from ?? dates[0] ?? null, to = assignment?.to ?? st.period?.to ?? dates.at(-1) ?? null;
  if (!from || !to || from > to) return null;
  if (dates.length && (from > dates[0] || to < dates.at(-1))) throw new HttpError(422, 'Zadané období musí obsahovat všechny pohyby výpisu.', { code: 'INVALID', field: 'from' });
  return { from, to };
}

export const addCoverage = (coverage, period) => (period ? mergeRanges([...(coverage ?? []), period]).slice(-400) : coverage ?? []);

/** Intervaly bez dnů z `cut` (obojí {from, to} po dnech, včetně krajů). */
export function subtractRanges(ranges, cut) {
  let out = mergeRanges(ranges);
  for (const c of mergeRanges(cut)) {
    out = out.flatMap(r => {
      if (c.to < r.from || c.from > r.to) return [r];
      const parts = [];
      if (c.from > r.from) parts.push({ from: r.from, to: addDays(c.from, -1) });
      if (c.to < r.to) parts.push({ from: addDays(c.to, 1), to: r.to });
      return parts;
    });
  }
  return out;
}

/** Měsíce 'RRRR-MM', do kterých období zasahuje (nejvýš `max`). */
export function monthsBetween(from, to, max = 60) {
  if (!from || !to || from > to) return [];
  const out = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7) && out.length < max; m = addMonths(`${m}-01`, 1).slice(0, 7)) out.push(m);
  return out;
}

const maxBooked = txns => txns.reduce((m, t) => (t.booked > m ? t.booked : m), '');
const lastDay = st => st.period?.to ?? maxBooked(st.txns);
const firstDay = st => st.period?.from ?? st.txns.reduce((m, t) => (!m || t.booked < m ? t.booked : m), '');

/** Navazuje výpis `b` na výpis `a` téhož účtu? Stejný účet a měna, oba sedí se zůstatky, konec `a` = začátek `b`. */
function continues(a, b, lastA = null) {
  const ka = accountKey(a.account);
  return !!ka && ka === accountKey(b.account) && a.currency === b.currency && a.format === b.format && !!a.currencyFromAccount === !!b.currencyFromAccount
    && a.check?.balance === true && b.check?.balance === true && a.closing === b.opening
    && (a.period && b.period ? a.period.to < b.period.from : (lastA ?? lastDay(a)) <= firstDay(b));
}

/**
 * Navazující výpisy téhož účtu v jednom souboru sloučí do jednoho (KB GPC má větu 074 pro každý den, za delší
 * období jich jsou stovky). Nenavazující zůstanou zvlášť, aby kontrola zůstatků ukázala, kde nesedí.
 * `check` = kontrola výpisu (parse.checkStatement).
 */
export function mergeStatements(list, check) {
  // Pohyby se přidávají do jednoho pole a plná kontrola (součet, průběžné zůstatky) běží jednou za celý řetěz:
  // kopie pole a kontrola při každém sloučení byly kvadratické (8 MB GPC s 32 000 větami 074 = 30 s zastaveného serveru).
  const out = [];
  const open = new Map(); // sloučený výpis → nejpozdější den jeho pohybů (lastDay bez období by jinak procházel všechny pohyby)
  for (const st of list) {
    const prev = out.at(-1);
    if (!prev || !continues(prev, st, open.has(prev) && !prev.period ? open.get(prev) : null)) { out.push(st); continue; }
    let merged = prev;
    if (!open.has(prev)) {
      merged = { ...prev, txns: [...prev.txns], skipped: [...prev.skipped], expectedCount: null, merged: prev.merged ?? 1, check: { ...prev.check } };
      out[out.length - 1] = merged;
    }
    for (const t of st.txns) merged.txns.push(t);
    for (const t of st.skipped) merged.skipped.push(t);
    merged.closing = st.closing;
    merged.period = merged.period && st.period ? { from: merged.period.from, to: st.period.to } : null;
    merged.merged += 1;
    // oba výpisy sedí se zůstatky a konec prvního = začátek druhého, takže sedí i sloučený (celé částky)
    const counts = [merged.check.count, st.check.count];
    merged.check = { ...merged.check, balance: true, diff: 0, count: counts.includes(false) ? false : counts.every(x => x === true) ? true : null };
    let last = open.get(merged) ?? maxBooked(prev.txns);
    for (const t of st.txns) if (t.booked > last) last = t.booked;
    open.set(merged, last);
  }
  for (const merged of open.keys()) {
    // počet položek podle hlaviček se ověřil u každého výpisu zvlášť
    const count = merged.check.count;
    merged.check = check(merged);
    merged.check.count = count;
  }
  return out;
}

/** Nový vlastní účet z výpisu nebo ze zadání v náhledu. */
export function newAccount(st, spec) {
  const number = spec?.number ? normAccount(spec.number) : st.account && !/^[A-Z]{2}\d{2}/.test(st.account) ? st.account : null;
  const iban = st.account && /^[A-Z]{2}\d{2}/.test(st.account) ? st.account : null;
  const bankName = BANK_NAMES[st.bank] ?? null;
  return {
    id: newId(), name: cleanText(spec?.name ?? '').trim().slice(0, 80) || [bankName, number ?? iban, spec?.currency ?? st.currency].filter(Boolean).join(' ') || 'Účet',
    bank: st.bank ?? null, number, iban, currency: spec?.currency ?? st.currency ?? 'CZK', own: spec?.own ?? true, coverage: [], lastBalance: null, note: null,
  };
}

export const folded = s => stripDia(String(s ?? '')).toLowerCase();
