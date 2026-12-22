import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const TZ = 'Europe/Prague';
export const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

export const newId = () => crypto.randomBytes(16).toString('hex');

/* ---------- chyby ---------- */

export class HttpError extends Error {
  constructor(status, message, { code = null, field = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export class LockedError extends HttpError {
  constructor(comp) {
    super(423, 'Tato část je zamčená. Odemkněte ji heslem.', { code: 'LOCKED' });
    this.name = 'LockedError';
    this.comp = comp ?? null;
  }
}

export class ConflictError extends HttpError {
  constructor(message = 'Záznam mezitím někdo změnil. Načtěte ho znovu a úpravu zopakujte.') {
    super(409, message, { code: 'CONFLICT' });
    this.name = 'ConflictError';
  }
}

/* ---------- čas ---------- */

const formats = new Map();
function formatFor(tz) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formats.set(tz, f);
  }
  return f;
}

function wallClock(ts, tz) {
  const out = {};
  for (const p of formatFor(tz).formatToParts(ts)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

// Date.UTC přičítá k rokům 0–99 číslo 1900, setUTCFullYear ne.
function utc(y, m, d, h = 0, min = 0, s = 0) {
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d);
  t.setUTCHours(h, min, s, 0);
  return t.getTime();
}

function tzOffset(ts, tz) {
  const w = wallClock(ts, tz);
  return utc(w.year, w.month, w.day, w.hour, w.minute, w.second) - Math.floor(ts / 1000) * 1000;
}

const pad = (n, len = 2) => String(n).padStart(len, '0');
const dayString = (y, m, d) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`;

export function isDay(s) {
  const m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m || m[1] === '0000') return false;
  const t = new Date(utc(+m[1], +m[2], +m[3]));
  return t.getUTCFullYear() === +m[1] && t.getUTCMonth() === +m[2] - 1 && t.getUTCDate() === +m[3];
}

function splitDay(day) {
  if (!isDay(day)) throw new RangeError('Neplatný den');
  return day.split('-').map(Number);
}

/** Místní den okamžiku (číslo, Date nebo ISO text). Chybějící nebo neplatný okamžik → null. */
export function localDay(ts, tz = TZ) {
  if (ts === null || ts === undefined || ts === '') return null;
  const t = new Date(ts).getTime();
  if (!Number.isFinite(t)) return null;
  const w = wallClock(t, tz);
  return dayString(w.year, w.month, w.day);
}

/**
 * Místní čas → okamžik. Čas, který při posunu hodin vpřed neexistuje, se posune o délku skoku
 * (02:30 → 03:30); čas, který při posunu zpět nastane dvakrát, znamená první výskyt.
 */
export function zonedToUtc({ y, m, d, h = 0, min = 0, s = 0 }, tz = TZ) {
  const inRange = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!inRange(y, 1, 9999) || !inRange(m, 1, 12) || !inRange(d, 1, 31) || !isDay(dayString(y, m, d))
    || !inRange(h, 0, 24) || !inRange(min, 0, 59) || !inRange(s, 0, 60)) throw new RangeError('Neplatné datum nebo čas');
  const wall = utc(y, m, d, h, min, s);
  const before = tzOffset(wall - 86_400_000, tz);
  const after = tzOffset(wall + 86_400_000, tz);
  const valid = [before, after].filter(o => tzOffset(wall - o, tz) === o).map(o => wall - o);
  return valid.length ? Math.min(...valid) : wall - before;
}

export function dayStart(day, tz = TZ) {
  const [y, m, d] = splitDay(day);
  return zonedToUtc({ y, m, d }, tz);
}

export function addDays(day, n) {
  const [y, m, d] = splitDay(day);
  if (!Number.isInteger(n)) throw new RangeError('Počet dní musí být celé číslo');
  const t = new Date(utc(y, m, d + n));
  return dayString(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Den, který v cílovém měsíci není, se zkrátí na jeho poslední den (31. 1. + 1 měsíc = 28. 2.). */
export function addMonths(day, n) {
  const [y, m, d] = splitDay(day);
  if (!Number.isInteger(n)) throw new RangeError('Počet měsíců musí být celé číslo');
  const first = new Date(utc(y, m + n, 1));
  const ty = first.getUTCFullYear(), tm = first.getUTCMonth() + 1;
  const last = new Date(utc(ty, tm + 1, 0)).getUTCDate();
  return dayString(ty, tm, Math.min(d, last));
}

/** Počet dní od `a` do `b`; kladný, když je `b` později. */
export function diffDays(a, b) {
  return Math.round((utc(...splitDay(b)) - utc(...splitDay(a))) / 86_400_000);
}

/* ---------- peníze ---------- */

function toCents(n) {
  const abs = Math.abs(n), text = String(abs);
  // Posun desetinné čárky přes exponent zaokrouhlí 1.005 na 1.01, prosté násobení stem ne.
  const cents = Math.round(text.includes('e') ? abs * 100 : Number(`${text}e2`));
  return n < 0 && cents !== 0 ? -cents : cents;
}

export function round2(n) {
  return typeof n === 'number' && Number.isFinite(n) ? toCents(n) / 100 : null;
}

/** Součet přes haléře. Chybějící hodnoty se vynechají; když chybí všechny, je výsledek null. */
export function sumMoney(numbers) {
  let cents = 0, seen = 0, total = 0;
  for (const n of numbers) {
    total++;
    if (n === null || n === undefined) continue;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new TypeError('Částka musí být číslo');
    cents += toCents(n);
    seen++;
  }
  return total && !seen ? null : cents / 100;
}

const CURRENCY_WORDS = new Map(Object.entries({
  kc: 'CZK', korun: 'CZK', koruna: 'CZK', koruny: 'CZK', 'korun ceskych': 'CZK', 'koruna ceska': 'CZK', 'koruny ceske': 'CZK',
  '€': 'EUR', euro: 'EUR', eura: 'EUR', eur: 'EUR', $: 'USD', us$: 'USD', '£': 'GBP', '¥': 'JPY', zl: 'PLN', ft: 'HUF',
}));
const DOT_GROUPS = new Set(['CZK', 'EUR', 'PLN', 'HUF']);
const COMMA_GROUPS = new Set(['USD', 'GBP', 'JPY']);
let isoCurrencies;

function currencyOf(word) {
  const w = normText(word);
  if (CURRENCY_WORDS.has(w)) return CURRENCY_WORDS.get(w);
  isoCurrencies ??= new Set(Intl.supportedValuesOf('currency'));
  const iso = w.toUpperCase();
  return isoCurrencies.has(iso) ? iso : null;
}

/** Možná čtení zápisu čísla. Dvě čtení (nejdřív s oddělovačem tisíců) má jen zápis typu 1.234 nebo 1,234. */
function numberReadings(s) {
  if (/[ ']/.test(s)) {
    return /^\d{1,3}(?:([ '])\d{3})(?:\1\d{3})*(?:[.,]\d+)?$/.test(s) ? [Number(s.replace(/[ ']/g, '').replace(',', '.'))] : [];
  }
  const seps = s.replace(/\d/g, '');
  if (!seps) return [Number(s)];
  if (seps.length === 1) {
    const [a, b] = s.split(seps);
    const decimal = Number(`${a}.${b}`);
    return b.length === 3 && /^[1-9]\d{0,2}$/.test(a) ? [Number(a + b), decimal] : [decimal];
  }
  const dec = seps.at(-1), group = seps[0];
  if (group === dec) {
    return /^\d{1,3}(?:[.,]\d{3})+$/.test(s) && new Set(seps).size === 1 ? [Number(s.replace(/[.,]/g, ''))] : [];
  }
  const [whole, ...rest] = s.split(dec);
  if (rest.length !== 1 || !/^\d{1,3}(?:[.,]\d{3})+$/.test(whole)) return [];
  return [Number(`${whole.replace(/[.,]/g, '')}.${rest[0]}`)];
}

const AMOUNT_RE = /^([-+]?) ?([\p{L}\p{Sc}][\p{L}\p{Sc} ]{0,20})? ?([-+]?) ?(\d(?:[\d .,']*\d)?)([.,]-{1,2})? ?([\p{L}\p{Sc}][\p{L}\p{Sc} ]{0,20})?$/u;

/**
 * Přečte částku i s měnou. Bez uvedené měny je `currency` null. Nejednoznačný zápis (1,234 Kč) vrací
 * null, aby se částka nezměnila tisíckrát.
 */
export function parseAmount(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? { amount: round2(input), currency: null } : null;
  if (typeof input !== 'string' || input.length > 64) return null;
  const m = AMOUNT_RE.exec(plainText(input).replace(/\s+/g, ' ').trim());
  if (!m || (m[1] && m[3]) || (m[2] && m[6])) return null;
  const word = m[2] ?? m[6];
  const currency = word ? currencyOf(word) : null;
  if (word && !currency) return null;
  const readings = numberReadings(m[4]);
  let amount = readings[0];
  if (readings.length > 1 && !m[5]) {
    const groups = m[4].includes('.') ? DOT_GROUPS : COMMA_GROUPS;
    if (!groups.has(currency)) return null;
  } else if (m[5] && readings.length === 1 && !Number.isInteger(amount)) return null;
  if (amount === undefined || amount > 1e13) return null;
  if ((m[1] || m[3]) === '-' && amount !== 0) amount = -amount;
  return { amount: round2(amount), currency };
}

/* ---------- text ---------- */

// Písmena, která NFKD nerozloží na základ a znaménko.
const FOLD = { ł: 'l', đ: 'd', ø: 'o', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i' };
const INVISIBLE = /[­​-‏⁠﻿]/g;

// Řídicí znaky směru psaní (U+202A–202E, U+2066–2069) a jiné neviditelné formátovací znaky by v cizím textu obrátily nebo skryly zobrazení („‮fdp.exe“ jako „exe.pdf“).
const BIDI = /[‪-‮⁦-⁩]/g;

/** Cizí text pro zobrazení, upozornění, export i log: bez řídicích znaků směru, bez řídicích znaků C0/C1 (kromě \n a \t), dobře utvořený Unicode. Délka se nezkracuje. */
export function cleanText(s) {
  if (s === null || s === undefined) return s;
  return String(s).toWellFormed().replace(BIDI, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

export function normText(s) {
  if (s === null || s === undefined) return '';
  return String(s).normalize('NFKD').replace(/\p{M}+/gu, '').replace(INVISIBLE, '').toLowerCase()
    .replace(/[łđøßæœı]/g, c => FOLD[c]).replace(/[\p{Pd}−]/gu, '-').replace(/\s+/g, ' ').trim();
}

/** Sjednotí typografii, ale nechá diakritiku, velikost písmen a konce řádků. */
function plainText(s) {
  return s.normalize('NFKC').replace(INVISIBLE, '').replace(/[\p{Pd}−]/gu, '-').replace(/[’‘`´]/g, "'");
}

/* ---------- ukotvení hodnot ve zdrojovém textu ---------- */

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

const MONTHS = [
  ['ledna', 'leden', 'januara', 'januar', 'january', 'jan'],
  ['unora', 'unor', 'februara', 'februar', 'february', 'feb'],
  ['brezna', 'brezen', 'marca', 'marec', 'march', 'mar'],
  ['dubna', 'duben', 'aprila', 'april', 'apr'],
  ['kvetna', 'kveten', 'maja', 'maj', 'may'],
  ['cervna', 'cerven', 'juna', 'jun', 'june'],
  ['cervence', 'cervenec', 'jula', 'jul', 'july'],
  ['srpna', 'srpen', 'augusta', 'august', 'aug'],
  ['zari', 'septembra', 'september', 'sept', 'sep'],
  ['rijna', 'rijen', 'oktobra', 'oktober', 'october', 'oct'],
  ['listopadu', 'listopad', 'novembra', 'november', 'nov'],
  ['prosince', 'prosinec', 'decembra', 'december', 'dec'],
];

function dateGrounded(value, text) {
  const m = /^(?:(\d{4})|-)-(\d{2})-(\d{2})(?:T[\d:.]+Z)?$/.exec(value);
  if (!m) return false;
  // Okamžik v UTC může být v Praze už další den; v textu stojí místní datum.
  const day = value.includes('T') ? localDay(value) : m[1] ? value : `2000-${m[2]}-${m[3]}`;
  if (!isDay(day)) return false;
  const [y, mo, d] = day.split('-').map(Number);
  const t = normText(text);
  const D = `0?${d}`, M = `0?${mo}`, names = MONTHS[mo - 1].join('|');
  if (!m[1]) {
    return new RegExp(`(?<![\\d.,/-])${D}\\. ?(?:${M}\\.(?! ?\\d)|(?:${names})(?![a-z]))`).test(t);
  }
  const Y = `(?:${y}|${pad(y % 100)})`;
  const forms = [
    `(?<![\\d.,])${D}\\. ?${M}\\. ?${Y}(?![\\d]|[.,]\\d)`,
    `(?<![\\d/-])${D} ?([/-]) ?${M} ?\\1 ?${Y}(?![\\d]|[/-]\\d)`,
    `(?<![\\d-])${y}([-/.]) ?${M}\\1 ?${D}(?![\\d]|[-/]\\d)`,
    `(?<!\\d)${y}${pad(mo)}${pad(d)}(?!\\d)`,
    `(?<!\\d)${D}(?:\\.|st|nd|rd|th)? ?(?:of )?(?:${names})\\.?,? ?${y}(?!\\d)`,
    `(?<![a-z])(?:${names})\\.? ${D}(?:st|nd|rd|th)?,? ${y}(?!\\d)`,
  ];
  // Americké pořadí jen tehdy, když ho nejde zaměnit s evropským.
  if (d > 12) forms.push(`(?<![\\d/])${M}/${D}/${Y}(?![\\d/])`);
  return forms.some(f => new RegExp(f).test(t));
}

const NUMBER_TOKEN = /(?<![\p{L}\d_]|\d[.,:/-])(?:\d{1,3}(?:[ ']\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)*)(?!\d|[.,:/-]\d)/gu;
// Rozpětí „3,9–5,6“ (po plainText je pomlčka „-“): dvě čísla s nejvýš 5 číslicemi a 3 desetinnými místy, ne uprostřed
// delší řady čísel (datum 21-12-2026, telefon 603-123-456, účet 19-2000145399/0800, čas, zlomek). Telefon s mezerou
// („603 123-456“, „603-123 456“) pozná až phoneLike, protože stejně vypadá řádek laboratorní zprávy
// „Glukóza 6,1 3,9-5,6 mmol/l“ (hodnota, meze) i „Trombocyty 150-400 10^9/l“ (jednotka začíná číslicí).
const RANGE = /(?<![\p{L}\d_/:-]|\d[.,])(\d{1,5}(?:[.,]\d{1,3})?)-(\d{1,5}(?:[.,]\d{1,3})?)(?![\d/:-]|[.,]\d)/gu;
const CHAIN_LEFT = /(\+?)((?:\d+(?:[.,]\d+)*[ -])*)$/;
const CHAIN_RIGHT = /^(?:[ -]\d+(?:[.,]\d+)*)*/;

/**
 * Telefonní číslo: celá čísla ve skupinách oddělených mezerou nebo pomlčkou, aspoň tři skupiny, dohromady 9 číslic
 * (ne od 0 a 1, ty v Česku telefon nezačínají) nebo 12 s předvolbou 420. Desetinná čárka ani jednotka za číslem
 * („250 150-400 G/l“) k telefonu nepatří.
 */
function phoneLike(str, start, end) {
  const from = Math.max(0, start - 40);
  const left = CHAIN_LEFT.exec(str.slice(from, start));
  if (left.index === 0 && from > 0) return false; // řada čísel delší než telefon
  const right = CHAIN_RIGHT.exec(str.slice(end, end + 40))[0];
  const chain = left[2] + str.slice(start, end) + right;
  if (/[.,]/.test(chain) || chain.split(/[ -]/).length < 3) return false;
  if (/^ ?(?:[\p{L}µ]{1,6}\/|\^|%)/u.test(str.slice(end + right.length, end + right.length + 12))) return false;
  const digits = chain.replace(/\D/g, '');
  return (digits.length === 9 && /^[2-9]/.test(digits)) || (digits.length === 12 && digits.startsWith('420'));
}

/**
 * Rozpětí jako dvě samostatná čísla, jen když dává smysl: dolní mez menší než horní, nejde o měsíc-rok ani o telefon.
 * Celé číslo před rozpětím („Hemoglobin 145 135-175“) je samostatná hodnota, ne skupina tisíců dolní meze.
 */
function splitRange(all, a, b, offset, str) {
  const lo = Number(a.replace(',', '.')), hi = Number(b.replace(',', '.'));
  if (!(lo < hi)) return all;
  if (/^\d{1,2}$/.test(a) && /^(?:19|20)\d\d$/.test(b) && lo >= 1 && lo <= 12) return all;
  if (phoneLike(str, offset, offset + all.length)) return all;
  const apart = /^[1-9]\d{2}$/.test(a) && /(?<![\d.,])\d{1,3} $/.test(str.slice(Math.max(0, offset - 5), offset));
  return `${apart ? '; ' : ''}${a} ; ${b}`; // ne mezera: „135 145“ by se četlo jako jedno číslo s oddělenými tisíci
}

/** Všechna čísla v textu (každé ve všech možných čteních); data a časy se vynechají, rozpětí se rozepíše na meze. */
export function numbersIn(text) {
  const t = plainText(String(text ?? ''))
    .replace(/(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g, ' # ')
    .replace(/(?<![\d.,])(\d{1,2})\. ?(\d{1,2})\. ?(?:\d{4}(?!\d)|(?!\d))/g, (all, d, m) => (+d >= 1 && +d <= 31 && +m >= 1 && +m <= 12 ? ' # ' : all))
    .replace(/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g, ' # ')
    .replace(RANGE, splitRange)
    .replace(/(kč|czk|eur|usd|gbp)(?=\d)/giu, '$1 ');
  const out = new Set();
  for (const [token] of t.matchAll(NUMBER_TOKEN)) {
    if (!/^0\d/.test(token)) for (const n of numberReadings(token)) out.add(n);
  }
  return out;
}

function amountGrounded(value, text) {
  const wanted = typeof value === 'number' ? new Set([Math.abs(value)]) : numbersIn(String(value));
  if (wanted.size === 0 || [...wanted].some(n => !Number.isFinite(n))) return false;
  if (typeof value === 'string' && [...plainText(value).matchAll(NUMBER_TOKEN)].length !== 1) return false;
  const present = numbersIn(text);
  return [...wanted].some(n => present.has(n));
}

function digitsGrounded(value, text) {
  const v = plainText(value).trim();
  if (!/^\d(?:[ ./-]?\d)*$/.test(v)) return false;
  const t = plainText(text);
  if (/[./-]/.test(v)) return new RegExp(`(?<!\\d|\\d[.,/-])${escapeRe(v)}(?!\\d|[.,/-]\\d)`).test(t);
  const want = v.replace(/ /g, '');
  for (const [run] of t.matchAll(/(?<!\d|\d[.,/-])\d+(?: \d{2,})*(?!\d|[.,/-]\d)/g)) {
    const groups = run.split(' ');
    for (let i = 0; i < groups.length; i++) {
      if (groups[i] === want) return true;
      // Skupiny oddělené mezerou spojit jen u dlouhých čísel, jinak by „12 34“ doložilo 1234.
      if (want.length < 6) continue;
      let joined = groups[i];
      for (let j = i + 1; j < groups.length && joined.length < want.length && groups[i].length > 1; j++) {
        joined += groups[j];
        if (joined === want) return true;
      }
    }
  }
  return false;
}

function ibanValid(iban) {
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const c of digits) rest = (rest * 10 + Number(c)) % 97;
  return rest === 1;
}

const localAccount = (prefix, number, bank) => `${Number(prefix || 0)}-${Number(number)}/${bank}`;

/** Český IBAN a domácí tvar téhož účtu mají stejný klíč. IBAN s chybným kontrolním číslem na domácí tvar nepřevádět. */
function accountKey(iban) {
  const cz = /^CZ\d{2}(\d{4})(\d{6})(\d{10})$/.exec(iban);
  return cz && ibanValid(iban) ? localAccount(cz[2], cz[3], cz[1]) : iban;
}

function accountsIn(text) {
  const t = plainText(text), out = new Set();
  for (const m of t.matchAll(/(?<!\d|\d ?- ?)(?:(\d{1,6}) ?- ?)?(\d{2,10}) ?\/ ?(\d{4})(?!\d)/g)) out.add(localAccount(m[1], m[2], m[3]));
  for (const [m] of t.toUpperCase().matchAll(/(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}(?![A-Z0-9])/g)) {
    // Za IBAN může po mezeře následovat další slovo, proto zkusit i kratší úseky končící na mezeře.
    const parts = m.split(' ');
    for (let n = parts.length; n > 0; n--) {
      const iban = parts.slice(0, n).join('');
      if (iban.length >= 15 && iban.length <= 34) out.add(accountKey(iban));
    }
  }
  return out;
}

function accountGrounded(value, text) {
  const v = plainText(value).trim();
  const local = /^(?:(\d{1,6}) ?- ?)?(\d{2,10}) ?\/ ?(\d{4})$/.exec(v);
  if (local) return accountsIn(text).has(localAccount(local[1], local[2], local[3]));
  const iban = v.replace(/ /g, '').toUpperCase();
  return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban) && accountsIn(text).has(accountKey(iban));
}

function phoneGrounded(value, text) {
  const v = plainText(value).trim();
  if (!/^(?:\+|00)?[\d ().\/-]+$/.test(v)) return false;
  const intl = /^(?:\+|00)/.test(v);
  let digits = v.replace(/\D/g, '');
  if (intl && v.startsWith('00')) digits = digits.slice(2);
  if (!intl && digits.length < 9) return digitsGrounded(digits, text);
  if (digits.length < 8 || digits.length > 15) return false;
  let national = null;
  if (!intl && digits.length === 9) national = digits;
  else if (digits.length === 12 && digits.startsWith('420')) national = digits.slice(3);
  const gap = '[ ().\\/-]{0,2}', spread = s => [...s].join(gap);
  const pattern = national
    ? `(?<!\\d)(?<!(?:\\+|(?<!\\d)00) ?\\d{1,3}${gap})(?:(?:\\+|00)? ?${spread('420')}${gap})?${spread(national)}(?!\\d)`
    : `(?<!\\d)(?:\\+|00)? ?${spread(digits)}(?!\\d)`;
  return new RegExp(pattern).test(plainText(text));
}

function sameUrl(raw) {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return /^https?:$/.test(u.protocol) && u.hostname.includes('.') && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

/** Adresa musí v textu stát celá. Diakritika se neodstraňuje, jinak by podvržená doména splynula se skutečnou. */
function urlGrounded(value, text) {
  const want = sameUrl(value.trim());
  if (!want) return false;
  for (const [raw] of text.replace(INVISIBLE, '').matchAll(/(?<![\p{L}\p{N}@._-])(?:https?:\/\/|(?=[\p{L}\p{N}-]+\.))[^\s<>"'„“”]+/giu)) {
    if (raw.length > 4096) continue;
    // Koncová interpunkce patří spíš větě; počet pokusů je omezený kvůli cizím textům s tisíci vykřičníků.
    for (let s = raw, n = 0; n < 8; n++, s = s.slice(0, -1)) {
      if (sameUrl(s) === want) return true;
      if (!/[.,;:!?)\]}*_|]$/.test(s)) break;
    }
  }
  return false;
}

function textGrounded(value, text) {
  const raw = value.trim();
  if (/^https?:\/\//i.test(raw)) return urlGrounded(raw, text);
  if (/^[^\s@]+@[^\s@]+$/.test(raw)) {
    const want = raw.normalize('NFC').toLowerCase();
    const found = text.replace(INVISIBLE, '').normalize('NFC').toLowerCase().matchAll(/(?<![\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-])[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu);
    for (const [m] of found) if (m === want) return true;
    return false;
  }
  const v = normText(raw);
  if (!v) return false;
  const t = normText(text), word = /[\p{L}\p{N}]/u;
  for (let i = t.indexOf(v); i !== -1; i = t.indexOf(v, i + 1)) {
    const cutsBefore = i > 0 && word.test(v[0]) && word.test(t[i - 1]);
    const cutsAfter = i + v.length < t.length && word.test(v.at(-1)) && word.test(t[i + v.length]);
    if (!cutsBefore && !cutsAfter) return true;
  }
  return false;
}

/**
 * Stojí hodnota opravdu ve zdrojovém textu? Porovnává celé číslo, datum nebo účet, nikdy jejich část.
 * `amount` platí pro každé číslo s desetinnou částí (peníze i naměřené hodnoty) a nehledí na znaménko.
 * `date` vyžaduje i rok; samotný den a měsíc lze ověřit hodnotou `--MM-DD`.
 */
export function grounded(value, text, kind) {
  if (value === null || value === undefined || typeof text !== 'string' || !text) return false;
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  if (typeof value === 'number' && !Number.isFinite(value)) return false;
  switch (kind) {
    case 'amount': return amountGrounded(value, text);
    case 'digits': return typeof value === 'number' && !Number.isInteger(value) ? amountGrounded(value, text) : digitsGrounded(String(value), text);
    case 'date': return dateGrounded(String(value).trim(), text);
    case 'account': return accountGrounded(String(value), text);
    case 'phone': return phoneGrounded(String(value), text);
    case 'url': return urlGrounded(String(value), text);
    case 'text': return textGrounded(String(value), text);
    default: throw new TypeError(`Neznámý druh ukotvení: ${kind}`);
  }
}

/* ---------- obecné ---------- */

export const sha256hex = buf => crypto.createHash('sha256').update(buf).digest('hex');

/** Porovnání v konstantním čase i pro různě dlouhé vstupy (porovnávají se otisky). */
export function safeEqual(a, b) {
  const ok = v => typeof v === 'string' || v instanceof Uint8Array;
  if (!ok(a) || !ok(b)) return false;
  const h = v => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

/** Výsledky ve stejném pořadí jako vstup. Po první chybě nespouští další a počká na ty rozběhnuté. */
export async function mapLimit(items, n, fn) {
  const list = [...items], out = new Array(list.length);
  let next = 0, failed = false, error;
  const lane = async () => {
    while (!failed && next < list.length) {
      const i = next++;
      try { out[i] = await fn(list[i], i); } catch (e) { if (!failed) { failed = true; error = e; } }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, n | 0), list.length) }, lane));
  if (failed) throw error;
  return out;
}

export const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

export function once(fn) {
  let done = false, failed = false, value;
  return (...args) => {
    if (!done) {
      done = true;
      try { value = fn(...args); } catch (e) { failed = true; value = e; }
    }
    if (failed) throw value;
    return value;
  };
}

/* ---------- trvalé zápisy ---------- */

const WINDOWS = process.platform === 'win32';

/** Složku nejde synchronizovat na Windows a na některých síťových systémech; jiná chyba se hlásí. */
export async function fsyncDir(dir) {
  if (WINDOWS) return;
  const fh = await fsp.open(dir, 'r');
  try {
    await fh.sync();
  } catch (e) {
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(e.code)) throw e;
  } finally { await fh.close(); }
}

/** Vytvoří chybějící složky jen pro vlastníka a potvrdí jejich zápis na disk. */
export async function ensureDir(dir) {
  const first = await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!first) {
    // mode u mkdir platí jen pro nově založenou složku: dřív založenou (jiný umask, ruční kopie) utáhnout na 0700
    if (!WINDOWS) {
      try { const st = await fsp.stat(dir); if (st.mode & 0o077) await fsp.chmod(dir, 0o700); } catch { /* cizí vlastník: ukáže samokontrola */ }
    }
    return;
  }
  for (let p = path.resolve(dir), up = path.dirname(p); p !== up; p = up, up = path.dirname(p)) {
    await fsyncDir(up);
    if (p === path.resolve(first)) return;
  }
}

async function writeAll(fh, buf, position) {
  for (let off = 0; off < buf.length;) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off, position + off);
    off += bytesWritten;
  }
}

// Na Windows přejmenování krátce selhává, když soubor drží antivirus nebo indexace.
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return await fsp.rename(from, to); } catch (e) {
      if (!WINDOWS || i >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await sleep(10 * 2 ** i);
    }
  }
}

/** Přípona nedokončených zápisů; vlastník složky je při startu smaže. */
export const TMP_RE = /\.[0-9a-f]{32}\.tmp$/;

/**
 * Čtenář vidí vždy celou starou, nebo celou novou verzi. Chyba s `renamed: true` znamená, že nová verze
 * už na místě je, jen se nepotvrdil zápis složky.
 */
export async function writeFileAtomic(file, data, { mode = 0o600 } = {}) {
  const tmp = `${file}.${newId()}.tmp`;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  try {
    const fh = await fsp.open(tmp, 'wx', mode);
    try {
      await writeAll(fh, buf, 0);
      await fh.sync();
    } finally { await fh.close(); }
    await renameRetry(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  try { await fsyncDir(path.dirname(file)); } catch (e) { e.renamed = true; throw e; }
}

const appendQueues = new Map();

/**
 * Připíše na konec a vrátí se až po zápisu na disk; vrací novou velikost souboru. Při chybě soubor vrátí
 * na původní délku; když se to nepodaří, má chyba `torn: true` a za konec se už nesmí psát.
 */
export function appendDurable(file, data) {
  const key = path.resolve(file);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const run = (appendQueues.get(key) ?? Promise.resolve()).then(() => appendNow(key, buf));
  const tail = run.then(() => {}, () => {});
  appendQueues.set(key, tail);
  tail.then(() => { if (appendQueues.get(key) === tail) appendQueues.delete(key); });
  return run;
}

async function appendNow(file, buf) {
  // Ne režim „a“: soubor otevřený k připisování nejde na Windows zkrátit.
  let fh, created = false;
  try { fh = await fsp.open(file, 'r+'); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    fh = await fsp.open(file, 'wx+', 0o600);
    created = true;
  }
  try {
    const { size } = await fh.stat();
    try {
      await writeAll(fh, buf, size);
      await fh.datasync();
      if (created) await fsyncDir(path.dirname(file));
    } catch (e) {
      try { await fh.truncate(size); await fh.datasync(); } catch { e.torn = true; }
      throw e;
    }
    return size + buf.length;
  } finally {
    // Po datasync je zápis na disku. Chyba zavření ho nezmění; ohlásit ho jako neúspěšný by volající
    // nechalo se starou verzí v paměti a další zápis by zopakoval stejnou verzi záznamu.
    await fh.close().catch(() => {});
  }
}
