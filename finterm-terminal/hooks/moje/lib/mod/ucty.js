// Účty k úhradě (část ops): faktury a vyúčtování z e-mailu, dokumentů nebo ručně. Kontroly duplicity, jiného čísla účtu
// než dříve (výrazné varování, potvrzení zvlášť), modulo 11 a obvyklého rozpětí částky; termíny splatnosti; párování
// s pohyby z výpisu. Pohyby jsou v části private, proto párování běží jen při otevřené private a do ops zapisuje jen
// stav účtu (zaplaceno, ID pohybu), nic z výpisu. Aplikace nikdy neplatí ani nevytváří platební příkaz či QR platbu.
import { HttpError, LockedError, addDays, cleanText, diffDays, localDay } from '../util.js';
import { validate } from '../schema.js';
import { account as normAccount, accountHint, accountKey, accountValid, centsOfNumber, fmtMoney, ibanValid, isoDate, symbol } from '../bank/text.js';
import { cleanMerchant } from '../bank/categorize.js';

const ostr = (max, extra = {}) => ({ type: ['string', 'null'], maxLength: max, ...extra });
const day = { type: ['string', 'null'], format: 'date' };
const oid = { type: ['string', 'null'], format: 'id' };
const WARNING = { type: 'object', properties: { code: { type: 'string', pattern: '^[A-Z_]{2,30}$' }, level: { type: 'string', enum: ['info', 'warn', 'high'] }, text: { type: 'string', maxLength: 400 } }, required: ['code', 'level', 'text'] };
const SOURCE = { type: ['object', 'null'], properties: { type: { type: 'string', maxLength: 40 }, ref: ostr(120) }, required: ['type'] };

const BILL = {
  type: 'object',
  properties: {
    vendor: { type: 'string', minLength: 1, maxLength: 200 }, vendorKey: { type: 'string', maxLength: 220 }, ico: ostr(10, { pattern: '^\\d{1,10}$' }),
    amount: { type: ['number', 'null'], minimum: 0, maximum: 1e10 }, currency: { type: 'string', pattern: '^[A-Z]{3}$' }, issued: day, due: day,
    vs: ostr(10, { pattern: '^\\d{1,10}$' }), account: ostr(60), state: { type: 'string', enum: ['navrh', 'kuhrade', 'zaplaceno', 'zruseno'] },
    paidAt: day, paidBy: { type: ['string', 'null'], enum: ['rucne', 'vypis', null] }, source: SOURCE, docId: oid, mailId: oid,
    warnings: { type: 'array', maxItems: 20, items: WARNING }, txnId: oid, secondTxnId: oid, accountConfirmed: { type: 'boolean' }, note: ostr(1000),
  },
  required: ['vendor', 'vendorKey', 'currency', 'state', 'warnings'],
};

const VENDOR = {
  type: 'object',
  properties: {
    key: { type: 'string', maxLength: 220 }, name: { type: 'string', maxLength: 200 }, ico: ostr(10),
    accounts: { type: 'array', maxItems: 20, items: { type: 'object', properties: { account: { type: 'string', maxLength: 60 }, seen: { type: 'string', format: 'date' }, ok: { type: 'boolean' } }, required: ['account', 'seen', 'ok'] } },
    amounts: { type: 'array', maxItems: 24, items: { type: 'number' } },
  },
  required: ['key', 'name', 'accounts', 'amounts'],
};

// Vstup od jiných modulů i z formuláře: hodnoty se teprve normalizují, proto volnější typy.
const PROPOSE = {
  type: 'object',
  properties: {
    vendor: ostr(200), ico: { type: ['string', 'number', 'null'], maxLength: 20 }, amount: { type: ['number', 'string', 'null'], maxLength: 40 }, currency: ostr(10), issued: ostr(30), due: ostr(30),
    vs: { type: ['string', 'number', 'null'], maxLength: 20 }, account: ostr(60), source: SOURCE, docId: oid, mailId: oid, note: ostr(1000), confirmed: { type: 'boolean' },
    warnings: { type: ['array', 'null'], maxItems: 20, items: { type: ['string', 'object'], maxLength: 1000, properties: { code: { type: 'string', maxLength: 40 }, level: { type: 'string', maxLength: 10 }, text: { type: 'string', maxLength: 1000 } } } },
  },
};
const EDIT = { ...PROPOSE, properties: { ...PROPOSE.properties, rev: { type: 'integer', minimum: 1 } } };
const CONFIRM = { type: 'object', properties: { accountVerified: { type: 'boolean' } } };
const PAIR = { type: 'object', properties: { txnId: { type: 'string', format: 'id' } }, required: ['txnId'] };

function check(schema, value) {
  const { ok, errors } = validate(schema, value ?? {});
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
  return value ?? {};
}

// Varování, která kontroly při každé změně účtu počítají znovu; ostatní (zdroj, nečitelný údaj) u účtu zůstávají.
const RECHECKED = new Set(['DUPLICITA', 'MODULO', 'JINY_UCET', 'CASTKA', 'ICO']);

const cents = n => (n === null || n === undefined ? null : centsOfNumber(n));
const words = s => new Set(cleanMerchant(s ?? '').split(' ').filter(w => w.length >= 3));
/** Název dodavatele pro porovnání: bez diakritiky, právní formy a interpunkce („ENERGIE PŘÍKLAD, a.s.“ = „Energie Příklad a.s.“). */
const nameKey = vendor => cleanMerchant(vendor ?? '') || cleanText(vendor ?? '').toLowerCase().slice(0, 200);
// Druhá platba téhož účtu do tolika dní od první je „možná dvakrát“; pozdější patří spíš do dalšího cyklu stálého VS.
const TWICE_DAYS = 20;

/**
 * Období, ve kterém může přijít platba účtu: od vystavení (5 dní předem; bez vystavení 25 dní před splatností)
 * do 60 dní po splatnosti. `ref` = den, ke kterému se hledá nejbližší platba. Bez dat se vychází z data uložení.
 */
function payWindow(b) {
  const ref = b.due ?? b.issued ?? (b.createdAt ? String(b.createdAt).slice(0, 10) : null);
  if (!ref) return null;
  return { ref, from: b.issued ? addDays(b.issued, -5) : addDays(ref, -25), to: addDays(b.due ?? ref, 60) };
}

export default {
  name: 'ucty',
  init(ctx) {
    ctx.collection('bills', { comp: 'ops', schema: BILL, trash: true, index: { vendorKey: true } });
    ctx.collection('vendors', { comp: 'ops', schema: VENDOR });
    const col = name => ctx.col(name);
    const today = () => localDay(ctx.clock());
    const later = (name, fn) => { Promise.resolve().then(fn).catch(e => { if (!(e instanceof LockedError)) ctx.log(`ucty: ${name} ${e?.code ?? e?.name}`); }); };

    const vendorId = key => `v${Buffer.from(key).toString('base64url').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 100)}`;
    /** Dodavatelé se stejným IČO nebo stejným názvem: faktura bez IČO se porovná s dřívějšími s IČO a naopak. */
    const relatedVendors = (vendor, ico) => {
      const n = nameKey(vendor);
      return col('vendors').list(v => (ico && v.ico === ico) || (!!n && nameKey(v.name) === n));
    };
    /** Klíč dodavatele: IČO; bez IČO název, pokud ho neznáme s jediným IČO (pak patří k němu). */
    const vendorKeyOf = (vendor, ico) => {
      if (ico) return `ico:${ico}`;
      const n = nameKey(vendor);
      const icos = [...new Set(col('vendors').list(v => v.ico && nameKey(v.name) === n).map(v => v.ico))];
      return icos.length === 1 ? `ico:${icos[0]}` : `n:${n}`;
    };

    /** Hodnoty z cizího zdroje do tvaru účtu; nic se neopravuje „potichu“, neplatné se vynechá. */
    function normalize(input, { strict = false } = {}) {
      const b = check(PROPOSE, input);
      const loose = [];
      // ruční zadání chybu ukáže u pole; údaj z e-mailu či dokumentu účet nezastaví, jen se ohlásí k doplnění
      const bad = (field, text) => { if (strict) throw new HttpError(422, text, { code: 'INVALID', field }); loose.push({ code: 'UDAJ', level: 'warn', text: `${text} Údaj je vynechaný, doplňte ho.` }); return null; };
      const vendor = cleanText(b.vendor ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'Neznámý dodavatel';
      const ico = b.ico == null ? null : /^\d{1,10}$/.test(String(b.ico).replace(/\s/g, '')) ? String(b.ico).replace(/\s/g, '') : null;
      let amount = null;
      if (typeof b.amount === 'number') amount = Math.round(Math.abs(b.amount) * 100) / 100;
      else if (typeof b.amount === 'string' && b.amount.trim()) {
        const v = Number(b.amount.replace(/\s/g, '').replace(',', '.'));
        amount = Number.isFinite(v) ? Math.round(Math.abs(v) * 100) / 100 : bad('amount', 'Částka není číslo.');
      }
      const currency = /^[A-Z]{3}$/.test(b.currency ?? '') ? b.currency : 'CZK';
      let vs = b.vs == null || b.vs === '' ? null : symbol(String(b.vs));
      if (b.vs != null && b.vs !== '' && !/^\d{1,10}$/.test(String(b.vs).replace(/\s/g, ''))) vs = bad('vs', 'Variabilní symbol smí mít jen číslice (nejvýš 10).');
      let account = null;
      if (b.account) {
        account = normAccount(b.account);
        if (!account) account = bad('account', accountHint(b.account));
      }
      const given = [...loose, ...(b.warnings ?? []).map(w => (typeof w === 'string' ? { code: 'ZDROJ', level: 'warn', text: cleanText(w).slice(0, 400) } : { code: /^[A-Z_]{2,30}$/.test(w.code ?? '') ? w.code : 'ZDROJ', level: ['info', 'warn', 'high'].includes(w.level) ? w.level : 'warn', text: cleanText(String(w.text ?? '')).slice(0, 400) || 'Zdroj upozorňuje na nesrovnalost.' }))];
      // nečitelné datum z cizího zdroje účet nezastaví, jen se ohlásí k doplnění
      const date = (v, what) => {
        if (v === null || v === undefined || v === '') return null;
        const d = isoDate(v);
        if (!d) given.push({ code: 'DATUM', level: 'warn', text: `${what} se nepodařilo přečíst, doplňte ho.` });
        return d;
      };
      return { vendor, ico, amount, currency, issued: date(b.issued, 'Datum vystavení'), due: date(b.due, 'Datum splatnosti'), vs, account, source: b.source ?? null, docId: b.docId ?? null, mailId: b.mailId ?? null, note: b.note ? cleanText(b.note) : null, confirmed: !!b.confirmed, given };
    }

    /** Kontroly: podobný účet, jiné číslo účtu než dříve, modulo 11 / IBAN, částka mimo obvyklé rozpětí. */
    function checks(b, vendorKey, selfId = null) {
      const out = [];
      const live = col('bills').list(x => x.state !== 'zruseno' && x.id !== selfId);
      const similar = live.find(x => (x.vendorKey === vendorKey && b.vs && x.vs === b.vs) || (b.amount !== null && x.amount === b.amount && b.due && x.due === b.due));
      if (similar) out.push({ code: 'DUPLICITA', level: 'warn', text: `Podobný účet už je uložený: ${similar.vendor}, ${fmtMoney(cents(similar.amount), similar.currency)}, splatnost ${similar.due ?? 'neuvedena'}. Nejde o duplicitu?` });
      // dodavatel podle klíče i podle IČO a názvu: podvodná faktura často IČO vynechá nebo název zapíše jinak
      const own = col('vendors').get(vendorId(vendorKey));
      const vendors = [...new Map([...(own ? [own] : []), ...relatedVendors(b.vendor, b.ico)].map(v => [v.id, v])).values()];
      if (b.account) {
        const valid = /^[A-Z]{2}\d{2}/.test(b.account) ? ibanValid(b.account) : accountValid(b.account);
        if (valid === false) {
          const where = !/^[A-Z]{2}\d{2}/.test(b.account) ? 'všechny číslice před lomítkem i předčíslí před pomlčkou'
            : `všechny znaky IBAN${b.account.startsWith('CZ') ? ` (český jich má 24, tady je jich ${b.account.length})` : ''}`;
          out.push({ code: 'MODULO', level: 'warn', text: `U čísla účtu nesedí kontrolní součet, nejspíš je v něm překlep. Porovnejte s fakturou ${where}. Když se shodují, ověřte před zaplacením číslo u dodavatele.` });
        }
        const known = [...new Map(vendors.flatMap(v => v.accounts).filter(a => a.ok).map(a => [accountKey(a.account), a.account])).values()];
        if (known.length && !known.some(a => accountKey(a) === accountKey(b.account))) {
          out.push({ code: 'JINY_UCET', level: 'high', text: `Pozor: dodavatel dříve používal jiné číslo účtu (${known.join(', ')}). Podvodné faktury často mění jen číslo účtu. Než zaplatíte, ověřte nové číslo u dodavatele jinou cestou, například telefonem z jeho webu.` });
        }
      }
      const icos = [...new Set(vendors.map(v => v.ico).filter(Boolean))];
      if (!b.ico && icos.length) out.push({ code: 'ICO', level: 'info', text: `Faktura neuvádí IČO; dodavatel tohoto názvu dříve uváděl IČO ${icos.join(', ')}.` });
      else if (b.ico && icos.some(i => i !== b.ico)) out.push({ code: 'ICO', level: 'warn', text: `Dodavatel stejného názvu měl dříve jiné IČO (${icos.filter(i => i !== b.ico).join(', ')}). Ověřte, že jde o stejnou firmu.` });
      const amounts = col('vendors').get(vendorId(vendorKey))?.amounts ?? [];
      if (amounts.length >= 3 && b.amount !== null) {
        const min = Math.min(...amounts), max = Math.max(...amounts);
        if (b.amount > max * 1.5 || b.amount < min * 0.5) out.push({ code: 'CASTKA', level: 'warn', text: `Částka ${fmtMoney(cents(b.amount), b.currency)} je mimo obvyklé rozpětí tohoto dodavatele (${fmtMoney(cents(min), b.currency)} až ${fmtMoney(cents(max), b.currency)}).` });
      }
      return out;
    }

    async function learnVendor(bill) {
      const store = col('vendors'), id = vendorId(bill.vendorKey), v = store.get(id) ?? { id, key: bill.vendorKey, name: bill.vendor, ico: bill.ico, accounts: [], amounts: [] };
      const accounts = v.accounts.filter(a => !bill.account || accountKey(a.account) !== accountKey(bill.account));
      if (bill.account) accounts.push({ account: bill.account, seen: today(), ok: true });
      const amounts = bill.amount !== null ? [...v.amounts, bill.amount].slice(-24) : v.amounts;
      await store.put({ ...v, name: bill.vendor, ico: bill.ico ?? v.ico ?? null, accounts: accounts.slice(-20), amounts });
    }

    async function deadline(bill) {
      const terminy = ctx.api.terminy;
      if (!terminy) return;
      try {
        if (bill.state === 'kuhrade' && bill.due && !bill.deletedAt) {
          await terminy.upsert?.({ sourceKey: `ucet:${bill.id}`, title: `Zaplatit ${bill.vendor}${bill.amount !== null ? ` (${fmtMoney(cents(bill.amount), bill.currency)})` : ''}`, neutral: 'Splatnost účtu', date: bill.due, kind: 'platba', leadDays: [3, 1], link: `#/vydaje/ucty/${bill.id}` });
        } else await terminy.remove?.(`ucet:${bill.id}`);
      } catch (e) { ctx.log(`ucty: termín ${e?.code ?? e?.name}`); }
    }

    async function propose(input, { strict = false } = {}) {
      const b = normalize(input, { strict }), vendorKey = vendorKeyOf(b.vendor, b.ico), bills = col('bills');
      // Tentýž účet = dodavatel, částka a VS a k tomu stejný e-mail či dokument, nebo stejná splatnost či vystavení.
      // Když jedna strana data nemá (týž účet z e-mailu i z dokumentu), stačí stejný VS u dosud nezaplaceného účtu.
      // Měsíční předpis se stálým VS (smlouva, SVJ, pojistka) a stejnou částkou má jinou splatnost: nový účet s varováním.
      const sameSource = x => (!!b.docId && x.docId === b.docId) || (!!b.mailId && x.mailId === b.mailId);
      const conflict = x => (!!b.due && !!x.due && x.due !== b.due) || (!!b.issued && !!x.issued && x.issued !== b.issued);
      const sameDate = x => (!!b.due && x.due === b.due) || (!!b.issued && x.issued === b.issued);
      const exact = bills.list(x => x.state !== 'zruseno' && x.vendorKey === vendorKey && x.amount === b.amount && (!b.vs || !x.vs || x.vs === b.vs)
        && (sameSource(x) || (!conflict(x) && (sameDate(x) || (!!b.vs && x.vs === b.vs && x.state !== 'zaplaceno')))))[0];
      if (exact) {
        const fill = {};
        for (const k of ['docId', 'mailId', 'account', 'vs', 'due', 'issued']) if (!exact[k] && b[k]) fill[k] = b[k];
        const merged = Object.keys(fill).length ? await bills.patch(exact.id, fill) : exact;
        return { id: merged.id, duplicate: true, state: merged.state, warnings: merged.warnings };
      }
      const warnings = [...b.given, ...checks(b, vendorKey)];
      const high = warnings.some(w => w.level === 'high');
      const rec = await bills.put({
        vendor: b.vendor, vendorKey, ico: b.ico, amount: b.amount, currency: b.currency, issued: b.issued, due: b.due, vs: b.vs, account: b.account,
        state: b.confirmed && !high ? 'kuhrade' : 'navrh', paidAt: null, paidBy: null, source: b.source, docId: b.docId, mailId: b.mailId,
        warnings, txnId: null, secondTxnId: null, accountConfirmed: false, note: b.note,
      });
      if (rec.state === 'kuhrade') { await learnVendor(rec); await deadline(rec); later('párování', pairAll); } else {
        await ctx.notify('ucty.navrh', { title: 'Účty', body: high ? 'Nový účet k úhradě má jiné číslo účtu než dříve. Ověřte ho v aplikaci.' : 'Nový účet čeká na potvrzení.', dedupe: rec.id }).catch(() => {});
      }
      return { id: rec.id, duplicate: false, state: rec.state, warnings };
    }

    ctx.api.ucty = { propose };

    /* ---------- párování s pohyby (jen při otevřené části private) ---------- */

    /**
     * Oba účty známé a liší se. IBAN a domácí zápis jsou totéž. Chybějící předčíslí nebo kód banky na jedné straně
     * shodu nevylučuje: některé banky dávají předčíslí protistrany do zvláštního sloupce a ve výpisu chybí.
     */
    function otherAccount(billAccount, txnAccount) {
      const x = normAccount(billAccount), y = normAccount(txnAccount);
      if (!x || !y) return false;
      const parts = a => /^(?:(\d+)-)?(\d+)(?:\/(\d{4}))?$/.exec(a);
      const px = parts(x), py = parts(y);
      if (!px || !py) return x !== y;
      const differ = (a, b) => a !== undefined && b !== undefined && a !== b;
      return px[2] !== py[2] || differ(px[1], py[1]) || differ(px[3], py[3]);
    }

    function outgoing() {
      const txns = ctx.col('txns');
      if (!txns) return null;
      return txns.list(t => t.amount < 0 && !t.excluded);
    }

    let pairing = null;
    async function pairAll() {
      if (pairing) return pairing;
      pairing = (async () => {
        let out;
        try { out = outgoing(); } catch (e) { if (e instanceof LockedError) return 0; throw e; }
        if (!out) return 0;
        const bills = col('bills'), all = bills.list();
        const used = new Set(all.flatMap(b => [b.txnId, b.secondTxnId]).filter(Boolean));
        // Platba prokazatelně na jiný bankovní účet (oba známé a liší se) účet nezaplatí, i když sedí VS a částka:
        // krátký VS nebo číslo zákazníka mívá víc dodavatelů.
        const fits = (b, t, w) => t.vs === b.vs && cents(-t.amount) === cents(b.amount) && t.currency === b.currency && t.date >= w.from && t.date <= w.to && !otherAccount(b.account, t.counterAccount);
        let changed = 0;
        // Platba jen z období účtu (stará platba se stálým VS nový předpis nezaplatí); dvojice podle nejmenší
        // vzdálenosti od splatnosti, aby pozdní platba minulého účtu nevzala platbu účtu, kterému patří.
        const cands = [];
        for (const b of all.filter(x => x.state === 'kuhrade' && x.vs && x.amount !== null)) {
          const w = payWindow(b);
          if (!w) continue;
          for (const t of out) if (!used.has(t.id) && fits(b, t, w)) cands.push({ b, t, gap: Math.abs(diffDays(w.ref, t.date)) });
        }
        cands.sort((x, y) => x.gap - y.gap || (x.t.date < y.t.date ? -1 : x.t.date > y.t.date ? 1 : 0));
        const paid = new Set();
        for (const { b, t } of cands) {
          if (paid.has(b.id) || used.has(t.id)) continue;
          paid.add(b.id);
          used.add(t.id);
          const rec = await bills.patch(b.id, { state: 'zaplaceno', txnId: t.id, paidAt: today(), paidBy: 'vypis' });
          await deadline(rec);
          changed++;
        }
        // Dvakrát zaplaceno: druhá stejná platba v období účtu a nejvýš TWICE_DAYS dní od první.
        for (const b of bills.list(x => x.state === 'zaplaceno' && x.vs && x.txnId && x.amount !== null && !x.secondTxnId)) {
          const first = out.find(x => x.id === b.txnId), w = payWindow(b);
          if (!first || !w) continue;
          const t = out.find(x => !used.has(x.id) && fits(b, x, w) && Math.abs(diffDays(first.date, x.date)) <= TWICE_DAYS);
          if (!t) continue;
          used.add(t.id);
          await bills.patch(b.id, { secondTxnId: t.id, warnings: [...b.warnings.filter(w => w.code !== 'DVAKRAT'), { code: 'DVAKRAT', level: 'high', text: 'Podle výpisu je účet možná zaplacený dvakrát (stejný variabilní symbol i částka). Zkontrolujte pohyby a případně požádejte dodavatele o vrácení.' }] });
          await ctx.notify('ucty.dvakrat', { title: 'Účty', body: 'Jeden účet je možná zaplacený dvakrát. Zkontrolujte ho v aplikaci.', dedupe: `${b.id}:${t.id}` }).catch(() => {});
          changed++;
        }
        return changed;
      })().finally(() => { pairing = null; });
      return pairing;
    }

    /** Návrhy: částka + dodavatel (název nebo účet) a datum ±10 dní od splatnosti (bez VS nebo se špatným VS). */
    function suggestions() {
      const out = outgoing();
      if (!out) return [];
      const all = col('bills').list();
      const used = new Set(all.flatMap(b => [b.txnId, b.secondTxnId]).filter(Boolean));
      const res = [];
      for (const b of all.filter(x => x.state === 'kuhrade' && x.amount !== null)) {
        const ref = b.due ?? b.issued;
        const vw = words(b.vendor);
        const hits = out.filter(t => !used.has(t.id) && t.currency === b.currency && cents(-t.amount) === cents(b.amount) && (!ref || Math.abs(diffDays(ref, t.date)) <= 10)
          && ((b.account && accountKey(t.counterAccount) === accountKey(b.account)) || [...words(`${t.merchant ?? ''} ${t.counterName ?? ''}`)].some(w => vw.has(w))));
        for (const t of hits.slice(0, 3)) res.push({ billId: b.id, vendor: b.vendor, amount: b.amount, currency: b.currency, due: b.due, txn: { id: t.id, date: t.date, name: t.merchant ?? t.counterName ?? null, amount: t.amount, currency: t.currency, vs: t.vs } });
      }
      return res;
    }

    let timer = null;
    ctx.on('change:txns', () => {
      clearTimeout(timer);
      timer = setTimeout(() => later('párování', pairAll), 1500);
      timer.unref?.();
    });
    ctx.on('open:private', () => later('párování', pairAll));
    ctx.on('close:private', () => clearTimeout(timer));
    ctx.on('stop', () => clearTimeout(timer));

    /* ---------- Dnes a hledání ---------- */

    const czDate = d => (d ? `${Number(d.slice(8, 10))}. ${Number(d.slice(5, 7))}.` : 'bez splatnosti');
    ctx.today(() => {
      const items = [], now = today();
      for (const b of col('bills').list()) {
        const money = b.amount !== null ? fmtMoney(cents(b.amount), b.currency) : 'částka neuvedena';
        const link = `#/vydaje/ucty/${b.id}`;
        if (b.state === 'navrh') {
          const changed = b.warnings.some(w => w.code === 'JINY_UCET');
          items.push({ id: `ucty:navrh:${b.id}`, kind: changed ? 'varovani' : 'navrh', title: changed ? `Jiné číslo účtu: ${b.vendor}` : `Účet k potvrzení: ${b.vendor}`, sub: `${money}, splatnost ${czDate(b.due)}${changed ? ', ověřte číslo účtu jinou cestou' : ''}`, date: b.due ?? undefined, urgency: changed ? 3 : 1, link });
        } else if (b.state === 'kuhrade' && b.due && diffDays(now, b.due) <= 7) {
          const left = diffDays(now, b.due);
          items.push({
            id: `ucty:uhrada:${b.id}`, kind: 'ucet', title: `Zaplatit ${b.vendor}`, sub: `${money}${b.vs ? `, VS ${b.vs}` : ''}, ${left < 0 ? `po splatnosti od ${czDate(b.due)}` : left === 0 ? 'splatné dnes' : `splatnost ${czDate(b.due)}`}`,
            date: b.due, urgency: left < 0 ? 3 : left <= 1 ? 2 : 1, link, action: { label: 'Zaplaceno', method: 'POST', path: `/ucty/${b.id}/zaplaceno`, done: 'Účet je označený jako zaplacený' },
          });
        } else if (b.state === 'zaplaceno' && b.warnings.some(w => w.code === 'DVAKRAT')) {
          items.push({ id: `ucty:dvakrat:${b.id}`, kind: 'varovani', title: `Možná zaplaceno dvakrát: ${b.vendor}`, sub: `${money}${b.vs ? `, VS ${b.vs}` : ''}`, urgency: 2, link });
        }
      }
      return items;
    });

    ctx.searchable('bills', b => ({ title: b.vendor, text: [b.vs ? `VS ${b.vs}` : null, b.note, b.account].filter(Boolean).join(' '), date: b.due ?? b.issued, kind: 'ucet', link: `#/vydaje/ucty/${b.id}` }));

    /* ---------- trasy ---------- */

    const O = { comp: 'ops' };
    const get = id => {
      const b = col('bills').get(id);
      if (!b || b.deletedAt) throw new HttpError(404, 'Účet neexistuje.', { code: 'NOT_FOUND' });
      return b;
    };

    ctx.route('GET', '/api/ucty', async req => {
      const bin = req.query.get('smazane') === '1';
      return col('bills').list(undefined, { deleted: bin }).sort((a, b) => (a.due ?? '9999') < (b.due ?? '9999') ? -1 : 1);
    }, O);

    ctx.route('GET', '/api/ucty/dodavatele', async () => col('vendors').list(), O);

    ctx.route('GET', '/api/ucty/parovani', async () => suggestions(), { comp: 'private' });

    ctx.route('GET', '/api/ucty/:id', async req => {
      const b = col('bills').get(req.params.id);
      if (!b) throw new HttpError(404, 'Účet neexistuje.', { code: 'NOT_FOUND' });
      const v = col('vendors').get(vendorId(b.vendorKey));
      const history = col('bills').list(x => x.vendorKey === b.vendorKey && x.id !== b.id).sort((x, y) => ((x.due ?? '') < (y.due ?? '') ? 1 : -1)).slice(0, 12)
        .map(x => ({ id: x.id, amount: x.amount, currency: x.currency, due: x.due, state: x.state, account: x.account }));
      return { ...b, vendorInfo: v ? { accounts: v.accounts, amounts: v.amounts } : null, history };
    }, O);

    ctx.route('POST', '/api/ucty', async req => {
      const res = await propose({ ...req.body, confirmed: true, source: { type: 'rucne', ref: null } }, { strict: true });
      return { ...res, bill: col('bills').get(res.id) };
    }, O);

    ctx.route('PUT', '/api/ucty/:id', async req => {
      const body = check(EDIT, req.body), old = get(req.params.id);
      const { rev, ...rest } = body;
      const b = normalize({ vendor: old.vendor, ico: old.ico, amount: old.amount, currency: old.currency, issued: old.issued, due: old.due, vs: old.vs, account: old.account, note: old.note, ...rest }, { strict: true });
      const vendorKey = vendorKeyOf(b.vendor, b.ico);
      const kept = old.warnings.filter(w => !RECHECKED.has(w.code));
      const warnings = [...kept, ...checks(b, vendorKey, old.id)];
      const accountChanged = accountKey(b.account) !== accountKey(old.account);
      let state = old.state;
      if (state === 'kuhrade' && accountChanged && warnings.some(w => w.code === 'JINY_UCET')) state = 'navrh';
      const rec = await col('bills').patch(old.id, {
        vendor: b.vendor, vendorKey, ico: b.ico, amount: b.amount, currency: b.currency, issued: b.issued, due: b.due, vs: b.vs, account: b.account, note: b.note,
        warnings, state, accountConfirmed: accountChanged ? false : old.accountConfirmed,
      }, { rev });
      await deadline(rec);
      if (rec.state === 'kuhrade') later('párování', pairAll);
      return rec;
    }, O);

    ctx.route('POST', '/api/ucty/:id/potvrdit', async req => {
      const body = check(CONFIRM, req.body), b = get(req.params.id);
      if (b.state !== 'navrh') throw new HttpError(409, 'Účet už potvrzený je.', { code: 'STATE' });
      if (b.warnings.some(w => w.code === 'JINY_UCET') && !body.accountVerified) {
        throw new HttpError(422, 'Dodavatel má jiné číslo účtu než dříve. Potvrďte zvlášť, že jste nové číslo ověřili u dodavatele jinou cestou.', { code: 'ACCOUNT_CONFIRM', field: 'accountVerified' });
      }
      const rec = await col('bills').patch(b.id, { state: 'kuhrade', accountConfirmed: !!body.accountVerified || !b.warnings.some(w => w.code === 'JINY_UCET'), warnings: b.warnings.filter(w => w.code !== 'JINY_UCET') });
      await learnVendor(rec);
      await deadline(rec);
      later('párování', pairAll);
      return rec;
    }, O);

    ctx.route('POST', '/api/ucty/:id/zaplaceno', async req => {
      const b = get(req.params.id);
      if (b.state === 'zruseno') throw new HttpError(409, 'Zrušený účet nejde označit jako zaplacený.', { code: 'STATE' });
      if (b.state === 'navrh' && b.warnings.some(w => w.code === 'JINY_UCET')) throw new HttpError(409, 'Nejdřív ověřte a potvrďte nové číslo účtu.', { code: 'ACCOUNT_CONFIRM' });
      const rec = await col('bills').patch(b.id, { state: 'zaplaceno', paidAt: today(), paidBy: b.paidBy ?? 'rucne' });
      if (b.state === 'navrh') await learnVendor(rec);
      await deadline(rec);
      return rec;
    }, O);

    ctx.route('POST', '/api/ucty/:id/nezaplaceno', async req => {
      const b = get(req.params.id);
      if (b.state !== 'zaplaceno') throw new HttpError(409, 'Účet není označený jako zaplacený.', { code: 'STATE' });
      const rec = await col('bills').patch(b.id, { state: 'kuhrade', paidAt: null, paidBy: null, txnId: null, secondTxnId: null, warnings: b.warnings.filter(w => w.code !== 'DVAKRAT') });
      await deadline(rec);
      return rec;
    }, O);

    ctx.route('POST', '/api/ucty/:id/zrusit', async req => {
      const b = get(req.params.id);
      const rec = await col('bills').patch(b.id, { state: 'zruseno' });
      await deadline(rec);
      return rec;
    }, O);

    /**
     * Zrušený účet zpět mezi účty k úhradě, se stejným ID, zdrojem i odkazy. Kontroly proběhnou znovu: mezitím mohl přibýt
     * stejný účet nebo jiné číslo účtu dodavatele (pak čeká na potvrzení jako každý jiný). Zaplacení se zapomene,
     * platba z výpisu se případně spáruje znovu.
     */
    ctx.route('POST', '/api/ucty/:id/vratit', async req => {
      const b = get(req.params.id);
      if (b.state !== 'zruseno') throw new HttpError(409, 'Účet zrušený není.', { code: 'STATE' });
      const vendorKey = vendorKeyOf(b.vendor, b.ico);
      const warnings = [...b.warnings.filter(w => !RECHECKED.has(w.code) && w.code !== 'DVAKRAT'), ...checks(b, vendorKey, b.id)];
      const state = warnings.some(w => w.code === 'JINY_UCET') ? 'navrh' : 'kuhrade';
      const rec = await col('bills').patch(b.id, { vendorKey, state, warnings, accountConfirmed: state === 'kuhrade' && b.accountConfirmed, paidAt: null, paidBy: null, txnId: null, secondTxnId: null });
      if (state === 'kuhrade') {
        // účet potvrzený už před zrušením dodavatel zná; podruhé by se jeho částka počítala do obvyklého rozpětí dvakrát
        const v = col('vendors').get(vendorId(vendorKey));
        const known = !!v && (rec.amount === null || v.amounts.includes(rec.amount)) && (!rec.account || v.accounts.some(a => a.ok && accountKey(a.account) === accountKey(rec.account)));
        if (!known) await learnVendor(rec);
        later('párování', pairAll);
      }
      await deadline(rec);
      return rec;
    }, O);

    ctx.route('POST', '/api/ucty/:id/sparovat', async req => {
      const body = check(PAIR, req.body), b = get(req.params.id);
      const t = ctx.col('txns')?.get(body.txnId);
      if (!t || t.amount >= 0) throw new HttpError(404, 'Pohyb neexistuje nebo není platba.', { code: 'NOT_FOUND', field: 'txnId' });
      if (col('bills').list(x => x.id !== b.id && (x.txnId === t.id || x.secondTxnId === t.id)).length) throw new HttpError(409, 'Tento pohyb už je spárovaný s jiným účtem.', { code: 'STATE' });
      const rec = await col('bills').patch(b.id, { state: 'zaplaceno', txnId: t.id, paidAt: today(), paidBy: 'vypis' });
      await deadline(rec);
      return rec;
    }, { comp: 'private' });

    ctx.route('DELETE', '/api/ucty/:id', async req => {
      const b = get(req.params.id);
      await col('bills').del(b.id);
      await deadline({ ...b, deletedAt: 'x' });
      return { ok: true };
    }, O);
    ctx.route('POST', '/api/ucty/:id/obnovit', async req => {
      const b = col('bills').get(req.params.id);
      if (!b?.deletedAt) throw new HttpError(404, 'Účet v koši není.', { code: 'NOT_FOUND' });
      const rec = await col('bills').restore(b.id);
      await deadline(rec);
      return rec;
    }, O);
    ctx.route('DELETE', '/api/ucty/:id/natrvalo', async req => {
      const b = col('bills').get(req.params.id);
      if (!b?.deletedAt) throw new HttpError(404, 'Účet v koši není.', { code: 'NOT_FOUND' });
      await col('bills').purge(b.id);
      return { ok: true };
    }, { ...O, sudo: true });
  },
};
