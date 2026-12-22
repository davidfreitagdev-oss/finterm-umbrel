// CSV výpisy: rozpoznání banky podle otisku hlavičky (13 bank), převod řádků na jednotný pohyb
// a obecné čtení podle uloženého přiřazení sloupců pro neznámé hlavičky.
import crypto from 'node:crypto';
import {
  ImportError, account, cardText, cents, headerKey, isCardLike, isoDate, joinTexts, kindOf, orNull, squash, statement, symbol, txn,
} from './text.js';

export const MAX_ROWS = 50_000;
const HEADER_SEARCH = 40;
const MAX_COLS = 1_000; // žádný výpis tolik sloupců nemá; víc jen nafukuje paměť (soubor z oddělovačů)
const DELIMITERS = [';', ',', '\t', '|'];

/** CSV → pole řádků. Uvozovky jen na začátku pole, "" uvnitř = uvozovka, CR mimo uvozovky se zahazuje. */
export function splitCsv(text, delimiter, maxRows = MAX_ROWS + HEADER_SEARCH + 10) {
  const rows = [];
  // blank = buňka zatím jen z bílých znaků; dřív cell.trim() u každé uvozovky zploštil celou buňku (kvadratický čas)
  let row = [], cell = '', quoted = false, blank = true;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += c;
    } else if (c === '"' && blank) { quoted = true; cell = ''; blank = false; } else if (c === delimiter) { if (row.length < MAX_COLS) row.push(cell); cell = ''; blank = true; } else if (c === '\n') {
      if (row.length < MAX_COLS) row.push(cell);
      rows.push(row);
      if (rows.length > maxRows) throw new ImportError('TOO_MANY_ROWS', `Soubor má víc než ${MAX_ROWS.toLocaleString('cs-CZ')} řádků. Stáhněte z bankovnictví kratší období.`);
      row = []; cell = ''; blank = true;
    } else if (c !== '\r') { if (row.length < MAX_COLS) cell += c; if (blank && !/\s/.test(c)) blank = false; }
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/* ---------- profily bank ---------- */

const PROFILES = [
  { id: 'fio-vypis', bank: 'fio', need: ['id operace', 'datum', 'objem', 'mena', 'protiucet'] },
  { id: 'fio-api', bank: 'fio', need: ['id pohybu', 'datum', 'objem', 'mena', 'protiucet'] },
  { id: 'fio-pohyby', bank: 'fio', need: ['zdrojovy ucet', 'datum', 'objem', 'typ'] },
  { id: 'kb-plus', bank: 'kb', need: ['datum zauctovani', 'protistrana', 'castka', 'identifikace transakce', 'typ transakce'] },
  { id: 'rb', bank: 'rb', need: ['datum provedeni', 'zauctovana castka', 'id transakce'] },
  { id: 'airbank', bank: 'airbank', need: ['datum provedeni', 'castka v mene uctu', 'nazev protistrany'] },
  { id: 'partners', bank: 'partners', need: ['datum provedeni', 'datum zuctovani', 'smer', 'castka'] },
  { id: 'unicredit', bank: 'unicredit', need: ['cislo uctu', 'castka', 'mena', 'datum rezervace', 'prijemce'] },
  { id: 'george', bank: 'csas', need: ['cislo uctu vlastnika', 'datum zauctovani', 'castka'] },
  { id: 'mbank', bank: 'mbank', need: ['#datum operace', '#popis operace', '#castka'] },
  { id: 'mbank-starsi', bank: 'mbank', need: ['#datum uskutecneni transakce', '#castka transakce'] },
  { id: 'revolut', bank: 'revolut', need: ['type', 'product', 'started date', 'amount', 'state'] },
  { id: 'revolut', bank: 'revolut', need: ['typ', 'produkt', 'datum zahajeni', 'castka', 'state'] },
  { id: 'wise', bank: 'wise', need: ['transferwise id', 'date', 'amount', 'running balance'] },
];

export const BANK_NAMES = {
  fio: 'Fio banka', kb: 'Komerční banka', rb: 'Raiffeisenbank', airbank: 'Air Bank', partners: 'Partners Banka', unicredit: 'UniCredit Bank', csas: 'Česká spořitelna',
  mbank: 'mBank', revolut: 'Revolut', wise: 'Wise', csob: 'ČSOB', moneta: 'MONETA Money Bank', trinity: 'Trinity Bank',
};

/** Najde řádek hlavičky (do 40. řádku) a profil banky v již rozdělených řádcích. */
export function detectRows(rows) {
  for (let i = 0; i < Math.min(HEADER_SEARCH, rows.length); i++) {
    const keys = rows[i].map(headerKey), set = new Set(keys);
    for (const p of PROFILES) if (p.need.every(k => set.has(k))) return { profile: p, headerIndex: i, header: keys };
  }
  return null;
}

/** Zkusí všechny oddělovače; rozhoduje nalezený profil, ne počet oddělovačů. */
export function detectCsv(text) {
  for (const delimiter of DELIMITERS) {
    const rows = splitCsv(text, delimiter);
    const hit = detectRows(rows);
    if (hit) return { ...hit, delimiter, rows };
  }
  return null;
}

/** Převede rozdělené řádky podle rozpoznaného profilu na výpis. */
export function parseKnown({ profile, headerIndex, header, rows, delimiter = null }) {
  const meta = rows.slice(0, headerIndex);
  const data = rows.slice(headerIndex + 1).filter(r => r.some(c => String(c).trim()));
  if (data.length > MAX_ROWS) throw new ImportError('TOO_MANY_ROWS', `Soubor má víc než ${MAX_ROWS.toLocaleString('cs-CZ')} řádků. Stáhněte z bankovnictví kratší období.`);
  const st = statement({ bank: profile.bank, format: profile.id });
  const col = (name, nth = 0) => { for (let j = 0; j < header.length; j++) if (header[j] === name && nth-- === 0) return j; return -1; };
  const fromMeta = key => meta.find(r => headerKey(r[0]) === key)?.[1];
  const push = (rowNo, o) => {
    if (o.amount === null || o.amount === undefined || !o.booked) {
      st.skipped.push({ row: rowNo, reason: o.booked ? 'castka' : 'nezauctovano' });
      return null;
    }
    const t = txn(o);
    st.txns.push(t);
    return t;
  };
  const run = ROWS[profile.id];
  const ctx = { st, meta, fromMeta, push, delimiter, header };
  HEADERS[profile.id]?.(ctx);
  data.forEach((r, i) => {
    const g = (name, nth) => { const k = col(name, nth); return k < 0 ? '' : String(r[k] ?? '').trim(); };
    run(g, i + headerIndex + 2, ctx);
  });
  return st;
}

/* ---------- metadata nad hlavičkou ---------- */

const metaText = ({ meta, delimiter }) => meta.map(r => r.join(delimiter ?? ';')).join('\n');

const HEADERS = {
  'fio-vypis': ctx => fioMeta(ctx),
  'fio-api': ctx => fioMeta(ctx),
  'kb-plus': ({ st, fromMeta }) => {
    st.account = account(fromMeta('cislo uctu'), '0100');
    st.currency = squash(fromMeta('mena uctu / hlavni mena uctu')) || 'CZK';
    st.opening = cents(fromMeta('pocatecni zustatek'));
    st.closing = cents(fromMeta('konecny zustatek'));
    const from = isoDate(fromMeta('vypis od')), to = isoDate(fromMeta('vypis do'));
    if (from && to) st.period = { from, to };
    const count = Number(squash(fromMeta('pocet polozek')));
    if (Number.isInteger(count) && squash(fromMeta('pocet polozek'))) st.expectedCount = count;
  },
  mbank: ({ st, meta }) => {
    const r = meta.find(x => headerKey(x[0]).startsWith('#za obdobi'));
    const from = isoDate(r?.[1]), to = isoDate(r?.[2]);
    if (from && to) st.period = { from, to };
  },
};

function fioMeta(ctx) {
  const { st, fromMeta } = ctx;
  const all = metaText(ctx);
  const acc = /z účtu\s*"*([\d-]+\/\d{4})/.exec(all);
  st.account = acc ? account(acc[1]) : account(fromMeta('accountid'), fromMeta('bankid') ?? '2010');
  const open = /Počáteční stav[^:]*:\s*(-?[\d\s.,]+)([A-Z]{3})/.exec(all), close = /Koncový stav[^:]*:\s*(-?[\d\s.,]+)([A-Z]{3})/.exec(all);
  st.opening = cents(open?.[1] ?? fromMeta('openingbalance'));
  st.closing = cents(close?.[1] ?? fromMeta('closingbalance'));
  st.currency = open?.[2] ?? (squash(fromMeta('currency')) || null);
  const period = /Období:\s*(\d{1,2}\.\d{1,2}\.\d{4})\s*-\s*(\d{1,2}\.\d{1,2}\.\d{4})/.exec(all);
  const from = isoDate(period?.[1] ?? fromMeta('datestart')), to = isoDate(period?.[2] ?? fromMeta('dateend'));
  if (from && to) st.period = { from, to };
}

/* ---------- řádky podle banky ---------- */

const cardKind = kind => kind === 'karta' || kind === 'karta-vratka';

function fioRow(g, row, { st, push }, api) {
  const type = g('typ'), msg = g('zprava pro prijemce'), ident = api ? g('uzivatelska identifikace') : g('poznamka');
  const amount = cents(g('objem')), card = cardText(msg) ?? cardText(ident), spec = /^(-?[\d\s.,]+)\s+([A-Z]{3})$/.exec(g('upresneni'));
  if (!api && g('zdrojovy ucet')) st.account ??= account(g('zdrojovy ucet'), '2010');
  const foreign = card?.origCurrency && card.origCurrency !== g('mena');
  push(row, {
    bankId: orNull(g('id operace') || g('id pohybu')), booked: isoDate(g('datum')), executed: card?.day, amount, currency: g('mena'),
    origAmount: foreign ? card.origAmount : spec ? Math.abs(cents(spec[1]) ?? 0) : null, origCurrency: foreign ? card.origCurrency : spec?.[2],
    kind: kindOf(type, msg || ident, amount, account(g('protiucet'), g('kod banky'))), counterAccount: account(g('protiucet'), g('kod banky')), counterName: g('nazev protiuctu'),
    merchant: card?.merchant, city: card?.city, vs: symbol(g('vs')), ks: symbol(g('ks')), ss: symbol(g('ss')), message: joinTexts(msg, ident), bankType: type,
  });
}

const ROWS = {
  'fio-vypis': (g, row, ctx) => fioRow(g, row, ctx, false),
  'fio-pohyby': (g, row, ctx) => fioRow(g, row, ctx, false),
  'fio-api': (g, row, ctx) => fioRow(g, row, ctx, true),

  // Platba v cizí měně má dva řádky: cizoměnový (jméno obchodníka) a „Vyrovnávací úhrada“ v Kč; počítá se jen korunový.
  'kb-plus': (g, row, ctx) => {
    const { st, push } = ctx;
    ctx.foreign ??= [];
    const type = g('typ transakce'), amount = cents(g('castka')), currency = g('mena') || st.currency;
    if (currency !== st.currency) {
      ctx.foreign.push({ amount, currency, name: g('nazev protiuctu') });
      st.skipped.push({ row, reason: 'cizi-mena-vyrovnani' });
      return;
    }
    const settle = headerKey(type) === 'vyrovnavaci uhrada', covered = settle ? ctx.foreign : [];
    if (settle) ctx.foreign = [];
    const card = settle || /^(nakup|mobilni nakup|mobilni platba|uhrada bezkontaktni|vraceni nakupu)/.test(headerKey(type));
    const orig = cents(g('originalni castka'));
    push(row, {
      bankId: orNull(g('identifikace transakce')), booked: isoDate(g('datum zauctovani')), executed: isoDate(g('datum provedeni')), amount, currency,
      origAmount: covered.length === 1 ? Math.abs(covered[0].amount) : orig === null ? null : Math.abs(orig),
      origCurrency: covered.length === 1 ? covered[0].currency : orNull(g('originalni mena')),
      kind: card ? (amount > 0 ? 'karta-vratka' : 'karta') : kindOf(type, '', amount), counterAccount: account(g('protistrana')),
      counterName: card ? null : g('nazev protiuctu'), merchant: settle ? covered.map(x => x.name).join(', ') : card ? g('nazev protiuctu') : null,
      vs: symbol(g('vs')), ks: symbol(g('ks')), ss: symbol(g('ss')), message: joinTexts(g('zprava pro prijemce'), g('popis pro me')), bankType: type,
    });
  },

  rb: (g, row, { st, push }) => {
    const type = g('typ transakce'), amount = cents(g('zauctovana castka')), fee = cents(g('poplatky')) || 0, booked = isoDate(g('datum zauctovani'));
    st.account ??= account(g('cislo uctu'));
    st.currency ??= orNull(g('mena uctu'));
    const kind = kindOf(`${type} ${g('kategorie transakce')}`, '', amount);
    push(row, {
      bankId: orNull(g('id transakce')), booked, executed: isoDate(g('datum provedeni')), amount, currency: g('mena uctu'),
      origAmount: g('puvodni castka') ? Math.abs(cents(g('puvodni castka')) ?? 0) : null, origCurrency: orNull(g('puvodni mena')), kind,
      counterAccount: account(g('cislo protiuctu')), counterName: g('nazev protiuctu'), merchant: g('nazev obchodnika'), city: g('mesto'),
      vs: symbol(g('vs')), ks: symbol(g('ks')), ss: symbol(g('ss')), message: joinTexts(g('zprava'), g('poznamka'), g('vlastni poznamka')), bankType: type,
    });
    if (fee && booked) push(row, { bankId: `${g('id transakce')}#poplatek`, booked, amount: -Math.abs(fee), currency: g('mena uctu'), kind: 'poplatek', message: `Poplatek: ${type}`, bankType: 'Poplatek' });
  },

  airbank: (g, row, { push }) => {
    const type = g('typ uhrady'), booked = isoDate(g('datum zauctovani')), fee = cents(g('poplatek v mene uctu')) || 0;
    let amount = cents(g('castka v mene uctu'));
    if (amount > 0 && /odchozi/.test(headerKey(g('smer uhrady')))) amount = -amount;
    const kind = kindOf(type, '', amount);
    const t = push(row, {
      bankId: orNull(g('referencni cislo')), booked, executed: isoDate(g('datum provedeni')), amount, currency: g('mena uctu') || 'CZK', kind,
      counterAccount: account(g('cislo uctu protistrany')), counterName: isCardLike(kind) ? null : g('nazev protistrany'), merchant: cardKind(kind) ? g('nazev protistrany') : null,
      vs: symbol(g('variabilni symbol')), ks: symbol(g('konstantni symbol')), ss: symbol(g('specificky symbol')),
      message: joinTexts(g('poznamka k uhrade'), g('zprava pro prijemce')), bankType: type,
    });
    if (t && fee) push(row, { bankId: `${t.bankId}#poplatek`, booked, amount: -Math.abs(fee), currency: t.currency, kind: 'poplatek', message: `Poplatek: ${type}`, bankType: 'Poplatek' });
  },

  partners: (g, row, { push }) => {
    const type = g('typ');
    let amount = cents(g('castka'));
    if (/odchozi/.test(headerKey(g('smer'))) && amount > 0) amount = -amount;
    const kind = kindOf(type, '', amount), orig = orNull(g('puvodni mena'));
    push(row, {
      bankId: orNull(g('identifikace transakce')), booked: isoDate(g('datum zuctovani')), executed: isoDate(g('datum provedeni')), amount, currency: g('mena'),
      origAmount: orig && orig !== g('mena') ? Math.abs(cents(g('puvodni castka')) ?? 0) : null, origCurrency: orig !== g('mena') ? orig : null, kind,
      counterAccount: account(g('cislo uctu protistrany'), g('kod banky protistrany')) ?? account(g('iban protistrany')),
      counterName: cardKind(kind) ? null : g('nazev protistrany'), merchant: cardKind(kind) ? g('nazev protistrany') : null,
      vs: symbol(g('variabilni symbol')), ks: symbol(g('konstantni symbol')), ss: symbol(g('specificky symbol')),
      message: joinTexts(g('zprava pro prijemce'), g('poznamka pro me')), bankType: type,
    });
  },

  // Tisíce oddělené tečkou, desetiny čárkou; obchodník u karty je v posledním neprázdném detailu.
  unicredit: (g, row, { st, push }) => {
    const details = [1, 2, 3, 4, 5, 6].map(n => g(`detaily transakce ${n}`)).filter(Boolean);
    const amount = cents(g('castka').replace(/\./g, '')), type = details[0] ?? '';
    const kind = kindOf(type, '', amount);
    st.account ??= account(g('cislo uctu'), '2700');
    st.currency ??= orNull(g('mena'));
    if (g('datum zamitnuti')) { st.skipped.push({ row, reason: 'zamitnuto' }); return; }
    push(row, {
      bankId: orNull(g('referencni cislo')), booked: isoDate(g('datum rezervace')), executed: isoDate(g('datum')), amount, currency: g('mena'), kind,
      counterAccount: account(g('cislo uctu protistrany'), g('kod banky protistrany')), counterName: g('prijemce'), merchant: cardKind(kind) ? details.at(-1) : null,
      vs: symbol(g('vs')), ks: symbol(g('ks')), ss: symbol(g('ss')), message: joinTexts(...details.slice(1)), bankType: type,
    });
  },

  // George: zůstatky ani typ pohybu export nemá; výdaj bez protiúčtu je karta.
  george: (g, row, { st, push }) => {
    const amount = cents(g('castka')), counter = account(g('protiucet'), g('bankovni kod protiuctu')) ?? account(g('iban')), card = !counter && amount < 0;
    st.account ??= account(g('cislo uctu vlastnika'));
    st.currency ??= orNull(g('mena'));
    push(row, {
      booked: isoDate(g('datum zauctovani')), amount, currency: g('mena'), kind: card ? 'karta' : 'prevod', counterAccount: counter,
      counterName: card ? null : g('nazev protiuctu'), merchant: card ? g('nazev protiuctu') : null, vs: symbol(g('variabilni symbol')),
      ks: symbol(g('konstantni symbol')), ss: symbol(g('specificky symbol')), message: joinTexts(g('zprava pro prijemce')),
    });
  },

  mbank: (g, row, { push }) => {
    const raw = g('#popis operace'), amount = cents(g('#castka'));
    const day = /DATUM PROVEDENÍ TRANSAKCE:\s*(\d{4}-\d{2}-\d{2})/i.exec(raw), plain = raw.replace(/DATUM PROVEDENÍ TRANSAKCE:.*$/i, '');
    const parts = plain.split(/\s{2,}/).map(x => x.trim()).filter(Boolean);
    const kind = kindOf(parts[0] ?? '', '', amount), card = cardKind(kind);
    push(row, {
      booked: isoDate(g('#datum operace')), executed: day && isoDate(day[1]), amount, currency: /([A-Z]{3})\s*$/.exec(g('#castka'))?.[1] ?? 'CZK', kind,
      merchant: card ? parts[1] : null, counterName: card ? null : parts[1], message: squash(plain), bankType: parts[0],
    });
  },

  'mbank-starsi': (g, row, { push }) => {
    const raw = g('#popis transakce'), amount = cents(g('#castka transakce'));
    const day = /DATUM PROVEDENÍ TRANSAKCE:\s*(\d{4}-\d{2}-\d{2})/i.exec(raw);
    const kind = kindOf(raw, '', amount), card = cardKind(kind);
    const who = g('#platce/prijemce');
    push(row, {
      booked: isoDate(g('#datum zauctovani transakce')) ?? isoDate(g('#datum uskutecneni transakce')), executed: day ? isoDate(day[1]) : isoDate(g('#datum uskutecneni transakce')),
      amount, currency: /([A-Z]{3})\s*$/.exec(g('#castka transakce'))?.[1] ?? 'CZK', kind, counterAccount: account(g('#cislo uctu platce/prijemce')),
      merchant: card ? who : null, counterName: card ? null : who, vs: symbol(g('#vs')), ks: symbol(g('#ks')), ss: symbol(g('#ss')),
      message: joinTexts(raw.replace(/DATUM PROVEDENÍ TRANSAKCE:.*$/i, ''), g('#zprava pro prijemce')), bankType: squash(raw.split(/\s{2,}/)[0]),
    });
  },

  // Poplatek není v částce (zůstatek = předchozí + částka − poplatek); počítají se jen dokončené pohyby.
  revolut: (g, row, { st, push, header }) => {
    const en = header.includes('type'), k = (cz, eng) => g(en ? eng : cz);
    const state = headerKey(g('state')), type = k('typ', 'type'), amount = cents(k('castka', 'amount')), fee = Math.abs(cents(k('poplatek', 'fee')) ?? 0), currency = k('mena', 'currency');
    if (!/^(completed|dokonceno)$/.test(state)) { st.skipped.push({ row, reason: 'stav' }); return; }
    const started = k('datum zahajeni', 'started date'), done = k('datum dokonceni', 'completed date') || started, text = k('popis', 'description');
    const kind = kindOf(type.replace(/_/g, ' '), '', amount), card = cardKind(kind), balance = cents(k('zustatek', 'balance'));
    const group = `${k('produkt', 'product')}|${currency}`;
    const made = [];
    if (amount) made.push(push(row, { booked: isoDate(done), executed: isoDate(started), amount, currency, kind, merchant: card ? text : null, counterName: card ? null : text, message: null, bankType: type }));
    if (fee) made.push(push(row, { booked: isoDate(done), executed: isoDate(started), amount: -fee, currency, kind: 'poplatek', message: `Poplatek: ${text}`, bankType: type }));
    if (!amount && !fee) st.skipped.push({ row, reason: 'nula' });
    const rowTxns = made.filter(Boolean);
    for (const t of rowTxns) t.balanceGroup = group;
    if (rowTxns.length && balance !== null) rowTxns.at(-1).balance = balance;
  },

  // Wise: předpona ID určuje druh (CARD-, TRANSFER-, BALANCE- = směna); řádky „Wise Charges for:“ jsou poplatky se stejným ID.
  wise: (g, row, { push }) => {
    const id = g('transferwise id'), amount = cents(g('amount')), fee = /^wise charges for/i.test(g('description'));
    const kind = fee ? 'poplatek' : id.startsWith('CARD') ? (amount > 0 ? 'karta-vratka' : 'karta') : id.startsWith('BALANCE') ? 'smena' : 'prevod';
    const rate = Number(g('exchange rate')), foreign = g('exchange to') && g('exchange to') !== g('currency') && Number.isFinite(rate) && rate > 0;
    const t = push(row, {
      bankId: fee ? `${id}#poplatek` : id, booked: isoDate(g('date')), amount, currency: g('currency'),
      origAmount: foreign && amount !== null ? Math.round(Math.abs(amount) * rate) : null, origCurrency: foreign ? g('exchange to') : null, kind,
      counterAccount: account(g('payee account number')), counterName: g('payee name') || g('payer name'), merchant: g('merchant'),
      message: joinTexts(g('payment reference'), g('note')), bankType: g('description'),
    });
    const balance = cents(g('running balance'));
    if (t && balance !== null) Object.assign(t, { balance, balanceGroup: g('currency') });
  },
};

/* ---------- neznámá hlavička: přiřazení sloupců ---------- */

export const ROLES = ['date', 'booked', 'amount', 'debit', 'credit', 'currency', 'counterAccount', 'bankCode', 'counterName', 'message', 'vs', 'ks', 'ss', 'id', 'direction'];

// Slovník rolí pro návrh přiřazení: první shoda vyhrává, porovnává se klíč hlavičky bez diakritiky.
const ROLE_WORDS = [
  ['booked', /^(datum zauctovani|datum zuctovani|booking date|zauctovano)$/],
  ['date', /datum|date|den\b/],
  ['debit', /^(debet|vydaj|vydej|debit|withdrawal|odepsano|castka debet)/],
  ['credit', /^(kredit|prijem|credit|deposit|pripsano|castka kredit)/],
  ['amount', /castka|amount|objem|suma|hodnota/],
  ['currency', /^(mena|currency|ccy)/],
  ['bankCode', /kod banky|bank code|banka protistrany/],
  ['counterAccount', /protiucet|cislo uctu|ucet protistrany|iban|account/],
  ['vs', /^(vs|variabilni symbol)/],
  ['ks', /^(ks|konstantni symbol)/],
  ['ss', /^(ss|specificky symbol)/],
  ['id', /^(id|identifikace|reference|referencni cislo|cislo transakce)/],
  ['direction', /smer|direction|typ pohybu/],
  ['counterName', /nazev|protistrana|prijemce|platce|payee|payer|obchodnik|merchant|description|popis/],
  ['message', /zprava|poznamka|message|note|ucel|detail/],
];

/** Otisk hlavičky pro uložený profil: normalizované názvy sloupců a oddělovač. */
export function fingerprint(header, delimiter) {
  return crypto.createHash('sha256').update(`${delimiter}\u0001${header.map(headerKey).join('\u0001')}`).digest('hex').slice(0, 32);
}

/** Návrh přiřazení rolí sloupcům (každá role nejvýš jednou). */
export function suggestRoles(header) {
  const out = {};
  header.forEach((name, i) => {
    const key = headerKey(name);
    if (!key) return;
    for (const [role, re] of ROLE_WORDS) if (re.test(key) && out[role] === undefined) { out[role] = i; return; }
  });
  return out;
}

const looksLikeData = cell => /^[-+(]?\s*\d[\d\s.,/:-]*\)?\s*[A-Za-z]{0,3}$/.test(String(cell).trim());

/** Neznámý CSV: oddělovač s nejstálejším počtem sloupců, hlavička = první řádek s aspoň dvěma texty. */
export function analyzeUnknown(text) {
  let best = null;
  for (const delimiter of DELIMITERS) {
    const rows = splitCsv(text, delimiter).filter(r => r.some(c => c.trim()));
    if (rows.length < 2) continue;
    for (let i = 0; i < Math.min(HEADER_SEARCH, rows.length - 1); i++) {
      const head = rows[i];
      if (head.length < 2 || head.filter(c => c.trim() && !looksLikeData(c)).length < 2) continue;
      const after = rows.slice(i + 1, i + 21);
      const same = after.filter(r => Math.abs(r.length - head.length) <= 2).length;
      const score = same / after.length + head.length / 100;
      if (same / after.length >= 0.8 && (!best || score > best.score)) best = { delimiter, headerIndex: i, rows, score };
      break;
    }
  }
  if (!best) {
    const r = splitCsv(text, ';');
    if (r[0]?.length === 27 || splitCsv(text, ',')[0]?.length === 27) {
      throw new ImportError('KB_BUSINESS', 'Tohle je klientský formát KB bez hlavičky, ten aplikace nečte. Stáhněte v KB+ výpis jako CSV, nebo v MojeBance soubor GPC.');
    }
    throw new ImportError('UNKNOWN_FORMAT', 'Soubor se nepodařilo přečíst jako výpis. Stáhněte z bankovnictví CSV, GPC (ABO) nebo XML výpis.');
  }
  const header = best.rows[best.headerIndex].map(c => squash(c));
  const data = best.rows.slice(best.headerIndex + 1);
  if (data.length > MAX_ROWS) throw new ImportError('TOO_MANY_ROWS', `Soubor má víc než ${MAX_ROWS.toLocaleString('cs-CZ')} řádků. Stáhněte z bankovnictví kratší období.`);
  return { delimiter: best.delimiter, headerIndex: best.headerIndex, header, rows: best.rows, sample: data.slice(0, 5).map(r => header.map((_, j) => squash(r[j] ?? '').slice(0, 80))), fingerprint: fingerprint(header, best.delimiter), suggestion: suggestRoles(header) };
}

/** Částka podle zvoleného desetinného znaku. */
function amountWith(value, decimal) {
  const s = String(value ?? '');
  return cents(decimal === ',' ? s.replace(/\./g, '') : s.replace(/,/g, ''));
}

/**
 * Výpis z neznámého CSV podle přiřazení: {columns:{role: index}, dateOrder:'dmy'|'ymd'|'mdy', decimal:','|'.',
 * expense:'sign'|'direction'|'two', outValue, currency}.
 */
export function parseMapped(rows, headerIndex, mapping) {
  const { columns: c, dateOrder = 'dmy', decimal = ',', expense = 'sign', outValue = '', currency = 'CZK' } = mapping;
  const st = statement({ bank: null, format: 'csv-vlastni', currency });
  const data = rows.slice(headerIndex + 1).filter(r => r.some(x => String(x).trim()));
  const cell = (r, role) => (Number.isInteger(c[role]) && c[role] >= 0 ? String(r[c[role]] ?? '').trim() : '');
  const out = headerKey(outValue);
  data.forEach((r, i) => {
    const row = i + headerIndex + 2;
    let amount;
    if (expense === 'two') {
      const debit = amountWith(cell(r, 'debit'), decimal), credit = amountWith(cell(r, 'credit'), decimal);
      amount = debit === null && credit === null ? null : (credit ?? 0) - Math.abs(debit ?? 0);
    } else {
      amount = amountWith(cell(r, 'amount'), decimal);
      if (expense === 'direction' && amount !== null && out && headerKey(cell(r, 'direction')).includes(out)) amount = -Math.abs(amount);
    }
    const booked = isoDate(cell(r, 'booked') || cell(r, 'date'), dateOrder);
    if (amount === null || !booked) { st.skipped.push({ row, reason: booked ? 'castka' : 'datum' }); return; }
    const text = cell(r, 'message'), name = cell(r, 'counterName'), counter = account(cell(r, 'counterAccount'), cell(r, 'bankCode'));
    const kind = kindOf(name, text, amount, counter);
    st.txns.push(txn({
      bankId: orNull(cell(r, 'id')), booked, executed: c.booked !== undefined ? isoDate(cell(r, 'date'), dateOrder) : null, amount,
      currency: cell(r, 'currency').toUpperCase() || currency, kind, counterAccount: counter,
      counterName: cardKind(kind) ? null : name, merchant: cardKind(kind) ? name : null,
      vs: symbol(cell(r, 'vs')), ks: symbol(cell(r, 'ks')), ss: symbol(cell(r, 'ss')), message: text, bankType: null,
    }));
  });
  return st;
}
