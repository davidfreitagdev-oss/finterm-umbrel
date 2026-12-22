// Společné převody pro bankovní výpisy: kódování, částky v haléřích, data, čísla účtů, symboly a popis karetní platby.
// Částky se nikdy nepočítají ve float; převádějí se přímo z textu na celé číslo v setinách měny.

/** Chyba importu s českou hláškou pro uživatele. Hláška nesmí obsahovat data z výpisu. */
export class ImportError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export const stripDia = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
/** Klíč hlavičky: bez diakritiky, malá písmena, jedna mezera. */
export const headerKey = s => stripDia(s).toLowerCase().replace(/\s+/g, ' ').trim();
/** Text s jednou mezerou místo bílých znaků (i pevné mezery). */
export const squash = s => String(s ?? '').replace(/\s+/g, ' ').trim();
export const orNull = s => squash(s) || null;
/** Spojí neprázdné různé texty svislicí. */
export function joinTexts(...parts) {
  const out = [...new Set(parts.map(squash).filter(Boolean))];
  return out.length ? out.join(' | ') : null;
}

/* ---------- kódování ---------- */

/**
 * Kódování podle obsahu, nikdy podle banky: BOM UTF-8 → BOM UTF-16 → nuly na lichých bajtech → deklarace XML
 * → přísné UTF-8 → windows-1250.
 */
export function decode(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: new TextDecoder('utf-8').decode(buf), encoding: 'utf-8-bom' };
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf), encoding: 'utf-16le' };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf), encoding: 'utf-16be' };
  const n = Math.min(buf.length & ~1, 400);
  let zeros = 0;
  for (let i = 1; i < n; i += 2) if (buf[i] === 0) zeros++;
  if (n && zeros / (n / 2) > 0.3) return { text: new TextDecoder('utf-16le').decode(buf), encoding: 'utf-16le' };
  const xml = /^\s*<\?xml[^>]*encoding=["']([\w-]{1,40})["']/i.exec(buf.subarray(0, 200).toString('latin1'));
  if (xml && !/^utf-?8$/i.test(xml[1])) {
    let decoder;
    try { decoder = new TextDecoder(xml[1].toLowerCase()); } catch { throw new ImportError('ENCODING', 'Soubor uvádí kódování, které aplikace nezná.'); }
    return { text: decoder.decode(buf), encoding: decoder.encoding };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('windows-1250').decode(buf), encoding: 'windows-1250' };
  }
}

/* ---------- částky ---------- */

const CURRENCY_AT_START = /^(Kč|CZK|EUR|USD|GBP|PLN|CHF|[€$£])/i;
const CURRENCY_AT_END = /(Kč|[A-Z]{3}|[€$£])$/i;

/**
 * Text → celé číslo v setinách, nebo null. Umí „1 234,5“, „-1.234,56“, „1,234.56“, „-312,90 CZK“, „(12,00)“, „12-“.
 * Třetí desetinné místo zaokrouhlí (půl nahoru).
 */
export function cents(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? centsOfNumber(input) : null;
  let s = String(input ?? '').replace(/\s/g, '').replace(/[−–]/g, '-');
  s = s.replace(CURRENCY_AT_START, '').replace(CURRENCY_AT_END, '');
  if (!s || s.length > 40) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { negative = !negative; s = s.slice(0, -1); }
  if (s[0] === '-') { negative = !negative; s = s.slice(1); } else if (s[0] === '+') s = s.slice(1);
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  let whole = s, frac = '';
  if (comma >= 0 && dot >= 0) {
    const d = Math.max(comma, dot);
    whole = s.slice(0, d).replace(/[.,]/g, '');
    frac = s.slice(d + 1);
  } else if (comma >= 0 || dot >= 0) {
    const parts = s.split(comma >= 0 ? ',' : '.');
    if (parts.length > 2) whole = parts.join('');
    else [whole, frac] = parts;
  }
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac) || (!whole && !frac)) return null;
  const value = Number(whole || 0) * 100 + Number(`${frac}00`.slice(0, 2)) + (Number(frac[2] ?? 0) >= 5 ? 1 : 0);
  if (!Number.isSafeInteger(value)) return null;
  return negative && value ? -value : value;
}

/** Číslo (např. z XLSX) → setiny; posun přes exponent, aby 1.005 dalo 101. */
export function centsOfNumber(n) {
  const abs = Math.abs(n), text = String(abs);
  const c = Math.round(text.includes('e') ? abs * 100 : Number(`${text}e2`));
  return n < 0 && c !== 0 ? -c : c;
}

/** Setiny → číslo se dvěma desetinnými místy (tvar `amount` podle SPEC kap. 0). */
export const fromCents = c => (c === null || c === undefined ? null : c / 100);

/** Částka v setinách → „1 234,50 Kč“ (česky, s měnou). */
const moneyFormats = new Map();
export function fmtMoney(centsValue, currency = 'CZK') {
  if (centsValue === null || centsValue === undefined) return 'bez dat';
  let f = moneyFormats.get(currency);
  if (!f) {
    try { f = new Intl.NumberFormat('cs-CZ', { style: 'currency', currency }); } catch { f = new Intl.NumberFormat('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
    moneyFormats.set(currency, f);
  }
  return f.format(centsValue / 100);
}

/** Měny bez setin (JPY…) první verze odmítá: částky by se posunuly o dva řády. */
export function hasCents(currency) {
  if (!/^[A-Z]{3}$/.test(currency ?? '')) return true;
  try { return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === 2; } catch { return true; }
}

/* ---------- data ---------- */

/** d.m.rrrr, d. m. rrrr, dd/mm/rrrr, dd-mm-rrrr, rrrr-mm-dd, rrrrmmdd (i s časem) → 'RRRR-MM-DD' nebo null. */
export function isoDate(input, order = 'dmy') {
  const s = String(input ?? '').replace(/ /g, ' ').trim();
  let m, y, mo, d;
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?![\d])/.exec(s))) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})[./-]\s*(\d{1,2})[./-]\s*(\d{4})(?!\d)/.exec(s))) [, d, mo, y] = order === 'mdy' ? [m[0], m[2], m[1], m[3]] : m;
  else if ((m = /^(\d{4})(\d{2})(\d{2})(\d{6})?$/.exec(s))) [, y, mo, d] = m;
  else return null;
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(+t) && t.toISOString().slice(0, 10) === iso ? iso : null;
}

/** DDMMRR z ABO; '000000' znamená neuvedeno. */
export const ddmmyy = s => (/^\d{6}$/.test(s) && s !== '000000' ? isoDate(`${s.slice(0, 2)}.${s.slice(2, 4)}.20${s.slice(4)}`) : null);

/** Sériové datum Excelu (systém 1900) → 'RRRR-MM-DD hh:mm:ss'. */
export function excelDate(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 1 || v > 2_958_465) return null;
  return new Date(Math.round((v - 25569) * 86400) * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/* ---------- čísla účtů ---------- */

/** „19-123/0100“, „0000190000000123“ + kód banky a český IBAN → „19-123/0100“; cizí IBAN zůstává. */
export function account(number, bankCode) {
  let s = String(number ?? '').replace(/\s/g, '').toUpperCase();
  if (!s) return null;
  let bank = bankCode;
  if (/^CZ\d{22}$/.test(s)) { bank = s.slice(4, 8); s = s.slice(8); } else if (/^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(s)) return s;
  const m = /^(?:(\d{1,6})-)?(\d{1,16})(?:\/(\d{4}))?$/.exec(s);
  if (!m) return null;
  let [, prefix, num, code] = m;
  if (!prefix && num.length > 10) { prefix = num.slice(0, -10); num = num.slice(-10); }
  prefix = (prefix || '').replace(/^0+/, '');
  num = num.replace(/^0+/, '');
  if (!num || prefix.length > 6) return null;
  code = code || (bank ? String(bank).trim() : '');
  if (code && !/^\d{4}$/.test(code)) code = '';
  return `${prefix ? `${prefix}-` : ''}${num}${code ? `/${code}` : ''}`;
}

/** Totéž číslo účtu bez ohledu na zápis: klíč pro porovnání (vlastní účty, dodavatelé). */
export function accountKey(value) {
  const a = account(value);
  return a ? a.replace(/^0+/, '') : null;
}

/** Co zkontrolovat u čísla účtu, které nejde přečíst. */
export function accountHint(input) {
  const s = String(input).replace(/\s/g, '').toUpperCase();
  const how = 'Zadejte ho jako 19-123456789/0800 (předčíslí a pomlčka jen když je má) nebo jako IBAN.';
  if (/^[A-Z]{2}\d/.test(s)) return 'IBAN nemá správnou délku nebo je v něm jiný znak než písmena a číslice. Český IBAN má 24 znaků: písmena CZ a 22 číslic. Porovnejte ho s fakturou.';
  if (/[^\d/-]/.test(s)) return `Číslo účtu smí mít jen číslice, pomlčku a lomítko. ${how}`;
  const bank = s.split('/');
  if (bank.length > 2 || (bank.length === 2 && !/^\d{4}$/.test(bank[1]))) return `Kód banky za lomítkem má mít přesně 4 číslice. ${how}`;
  return `Číslo účtu má před lomítkem nejvýš 10 číslic a předčíslí před pomlčkou nejvýš 6. ${how}`;
}

const W_NUMBER = [6, 3, 7, 9, 10, 5, 8, 4, 2, 1];
const W_PREFIX = [10, 5, 8, 4, 2, 1];
const mod11 = (digits, w) => [...digits].reduce((a, d, i) => a + Number(d) * w[i], 0) % 11 === 0;

/** Kontrola modulo 11 českého čísla účtu (vyhláška ČNB 169/2011). Cizí IBAN → null (nekontroluje se). */
export function accountValid(value) {
  const a = account(value);
  if (!a || /^[A-Z]{2}\d{2}/.test(a)) return null;
  const m = /^(?:(\d{1,6})-)?(\d{1,10})(?:\/\d{4})?$/.exec(a);
  if (!m) return false;
  return mod11((m[1] ?? '').padStart(6, '0'), W_PREFIX) && mod11(m[2].padStart(10, '0'), W_NUMBER);
}

/** Kontrolní číslice IBAN (ISO 13616). */
export function ibanValid(iban) {
  const s = String(iban ?? '').replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(s)) return false;
  const digits = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const c of digits) rest = (rest * 10 + Number(c)) % 97;
  return rest === 1;
}

// ABO: vnitřní formát čísla účtu = číslice edičních pozic v tomto pořadí (ověřeno na příkladech RB).
const INTERNAL_ORDER = [16, 14, 15, 12, 7, 8, 9, 10, 11, 13, 1, 2, 3, 4, 5, 6];
export function fromInternal(s) {
  const out = Array(16);
  INTERNAL_ORDER.forEach((e, i) => { out[e - 1] = s[i]; });
  return out.join('');
}
export const toInternal = s => INTERNAL_ORDER.map(e => s[e - 1]).join('');
const valid16 = s => mod11(s.slice(0, 6), W_PREFIX) && mod11(s.slice(6), W_NUMBER);

/** Je 16místné číslo vlastního účtu z věty 074 ve vnitřním formátu? */
export function isInternal(own) {
  const starts = own.startsWith('000000'), ends = own.endsWith('000000');
  if (ends && !starts) return true;
  if (starts && !ends) return false;
  return !valid16(own) && valid16(fromInternal(own));
}

/* ---------- symboly ---------- */

/** Jen číslice bez úvodních nul, nebo null. */
export function symbol(s) {
  const v = String(s ?? '').replace(/\D/g, '').replace(/^0+/, '');
  return v ? v.slice(0, 10) : null;
}

/** „VS:123“, „/VS/123/SS/…/KS/…“, „VS123“ → {vs, ks, ss}. */
export function symbolsInText(text) {
  const out = {};
  for (const m of String(text ?? '').matchAll(/(?<![A-Z])(VS|KS|SS)\s*[:/]?\s*(\d{1,10})/g)) out[m[1].toLowerCase()] ??= symbol(m[2]);
  return out;
}

/* ---------- karetní popis a druh pohybu ---------- */

const CARD_PREFIX = /^(Nákup|Platba kartou|Výběr z bankomatu|Kredit|Vrácení)\s*:\s*/i;

/** „Nákup: BILLA 123, PRAHA, CZ, dne 1.6.2026, částka 245.50 CZK“ → {merchant, city, country, day, origAmount, origCurrency}. Rozebírá se od konce, název smí obsahovat čárku. */
export function cardText(text) {
  let s = squash(text);
  const p = CARD_PREFIX.exec(s);
  if (!p) return null;
  s = s.slice(p[0].length);
  const out = { prefix: headerKey(p[1]) };
  let m;
  if ((m = /,?\s*částka\s+(-?[\d.,]+)\s+([A-Z]{3})\s*$/i.exec(s))) { out.origAmount = Math.abs(cents(m[1]) ?? 0); out.origCurrency = m[2].toUpperCase(); s = s.slice(0, m.index); }
  if ((m = /,?\s*dne\s+(\d{1,2}\.\s?\d{1,2}\.\s?\d{4})\s*$/i.exec(s))) { out.day = isoDate(m[1]); s = s.slice(0, m.index); }
  if ((m = /,\s*([A-Z]{2,3})\s*$/.exec(s))) { out.country = m[1]; s = s.slice(0, m.index); }
  if ((m = /,\s*([^,]+)$/.exec(s))) { out.city = m[1].trim(); s = s.slice(0, m.index); }
  out.merchant = s.trim();
  return out;
}

// Výběr hotovosti ve zprávě jen jako celé spojení (karetní předpona „Výběr z bankomatu:“, „ATM“), ne slovo „výběrové řízení“.
const CASH_TEXT = /\bvyber z bankomatu\b|\bvyber hotovosti\b|\bhotovostni vyber\b|\batm\b|\bcash withdrawal\b/;

/**
 * Druh pohybu z typu banky a textu: prevod, karta, karta-vratka, hotovost, vklad-hotovosti, poplatek, dan, urok, smena, dobiti, storno.
 * Hotovost podle typu u banky; podle zprávy jen celé spojení a jen u pohybu bez protiúčtu (převod se zprávou
 * „Výběr dovolené“ nebo „oprava bankomatu“ hotovost není).
 */
export function kindOf(type, text, amount, counterAccount = null) {
  const t = headerKey(type);
  if (/storno|reversal/.test(t)) return 'storno';
  const cash = /vyber|bankomat|\batm\b|cash withdrawal/.test(t) || (!counterAccount && CASH_TEXT.test(headerKey(text)));
  if (cash && amount < 0 && !/poplat/.test(t)) return 'hotovost';
  if (/vklad hotovosti|vklad v hotovosti/.test(t)) return 'vklad-hotovosti';
  if (/poplat|\bfee\b|uctovat|vedeni uctu|charges for/.test(t)) return 'poplatek';
  if (/\bdan\b|odvod dane|srazkova dan/.test(t)) return 'dan';
  if (/urok|interest/.test(t)) return 'urok';
  if (/smena|exchange|conversion/.test(t)) return 'smena';
  if (/dobijeni|topup|top-up/.test(t)) return 'dobiti';
  if (/kart|nakup|\bpos\b|card/.test(t) || /^(nakup|kredit|platba kartou)\s*:/.test(headerKey(text))) return amount > 0 ? 'karta-vratka' : 'karta';
  if (/vraceni/.test(t)) return 'karta-vratka';
  return 'prevod';
}

export const isCardLike = kind => kind === 'karta' || kind === 'karta-vratka' || kind === 'hotovost';

/** Jednotný pohyb. Částky v setinách; `executed` se uvádí jen tehdy, když se liší od zaúčtování. */
export function txn(o) {
  return {
    bankId: o.bankId ?? null,
    booked: o.booked,
    executed: o.executed && o.executed !== o.booked ? o.executed : null,
    amount: o.amount,
    currency: o.currency || 'CZK',
    origAmount: o.origAmount ?? null,
    origCurrency: o.origCurrency ?? null,
    kind: o.kind,
    counterAccount: o.counterAccount ?? null,
    counterName: orNull(o.counterName),
    merchant: orNull(o.merchant),
    city: orNull(o.city),
    vs: o.vs ?? null,
    ks: o.ks ?? null,
    ss: o.ss ?? null,
    message: orNull(o.message),
    bankType: orNull(o.bankType),
    ...(o.balance !== undefined ? { balance: o.balance } : {}),
  };
}

/** Prázdný výpis. */
export function statement(o = {}) {
  return { bank: null, format: null, account: null, currency: null, opening: null, closing: null, period: null, expectedCount: null, txns: [], skipped: [], ...o };
}
