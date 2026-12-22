// Ukotvení výstupu AI ve zdrojovém textu (SPEC 8.2). Částky, data, účty, VS, IČO, naměřené hodnoty, adresy a telefony
// projdou, jen když stojí ve zdroji; jinak se vypustí a cesta pole se zapíše do `unsure`. Volný text se projde po
// údajích a co ve zdroji není, nahradí se značkou.
import { addDays, addMonths, diffDays, grounded, isDay, normText } from '../util.js';

export const UNVERIFIED = '[neověřený údaj]';
export const FILL = {
  amount: '[doplnit částku]', date: '[doplnit datum]', account: '[doplnit číslo účtu]', url: '[doplnit odkaz]',
  email: '[doplnit e-mail]', phone: '[doplnit telefon]', time: '[doplnit čas]',
};
export const fillFor = kind => FILL[kind] ?? '[doplnit údaj]';

export function ok(value, text, kind) {
  try { return grounded(value, text, kind); } catch { return false; }
}

const WEEKDAYS = { pondeli: 1, utery: 2, streda: 3, stredu: 3, ctvrtek: 4, patek: 5, sobota: 6, sobotu: 6, nedele: 7, nedeli: 7 };
const WORD_NUMS = { jeden: 1, jednu: 1, dva: 2, dve: 2, tri: 3, ctyri: 4, pet: 5, sest: 6, sedm: 7, osm: 8, devet: 9, deset: 10, ctrnact: 14 };
const isoWeekday = day => (new Date(`${day}T12:00:00Z`).getUTCDay() || 7);

/** Dny, na které ukazují výrazy jako „zítra“, „za 3 dny“, „v pátek“, „do konce měsíce“ vzhledem ke dni `base`. */
export function relativeDays(text, base) {
  const out = new Set();
  if (!isDay(base)) return out;
  const t = ` ${normText(text)} `;
  if (/\bdnes(ka)?\b/.test(t)) out.add(base);
  if (/\bzitra\b/.test(t)) out.add(addDays(base, 1));
  if (/\bpozitri\b/.test(t)) out.add(addDays(base, 2));
  if (/\bza tyden\b/.test(t)) out.add(addDays(base, 7));
  if (/\bza mesic\b/.test(t)) out.add(addMonths(base, 1));
  for (const m of t.matchAll(/\bza (\d{1,3}|[a-z]+) (den|dny|dni|dnu|tyden|tydny|tydnu|mesic|mesice|mesicu)\b/g)) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : WORD_NUMS[m[1]];
    if (!n) continue;
    if (m[2].startsWith('d')) out.add(addDays(base, n));
    else if (m[2].startsWith('t')) out.add(addDays(base, 7 * n));
    else out.add(addMonths(base, n));
  }
  const today = isoWeekday(base);
  for (const [name, wd] of Object.entries(WEEKDAYS)) {
    const m = new RegExp(`\\b(pristi |tento |ve? )?${name}\\b`).exec(t);
    if (!m) continue;
    const ahead = ((wd - today + 7) % 7) || 7;
    out.add(addDays(base, ahead));
    if (m[1] === 'pristi ') out.add(addDays(base, ahead + 7));
  }
  if (/\bkonce tydne\b/.test(t)) out.add(addDays(base, 7 - today));
  if (/\bkonce mesice\b/.test(t)) out.add(addDays(addMonths(`${base.slice(0, 8)}01`, 1), -1));
  return out;
}

/** Den bez roku („do 14. 2.“) patří k nejbližšímu výskytu od data zdroje (nejvýš 60 dní zpět). */
function nearest(md, base) {
  const y = Number(base.slice(0, 4));
  const same = `${y}-${md}`;
  if (isDay(same) && diffDays(base, same) >= -60) return same;
  const next = `${y + 1}-${md}`;
  return isDay(next) ? next : null;
}

export function dateOk(value, text, base) {
  if (!isDay(value)) return false;
  if (ok(value, text, 'date')) return true;
  if (!isDay(base)) return false;
  if (relativeDays(text, base).has(value)) return true;
  return ok(`--${value.slice(5)}`, text, 'date') && nearest(value.slice(5), base) === value;
}

/** Projde pole objektu podle cesty 'a.b', 'labs[].value'; fn(holder, klíč, plná cesta). */
function visit(node, parts, path, fn) {
  if (node === null || typeof node !== 'object') return;
  const [head, ...rest] = parts;
  const arr = head.endsWith('[]');
  const key = arr ? head.slice(0, -2) : head;
  const here = path ? `${path}.${key}` : key;
  if (arr) {
    const items = node[key];
    if (!Array.isArray(items)) return;
    items.forEach((item, i) => { if (rest.length) visit(item, rest, `${here}[${i}]`, fn); });
    return;
  }
  if (!rest.length) { fn(node, key, here); return; }
  visit(node[key], rest, here, fn);
}

// Rozpětí „3,9-5,6“ přesně tak, jak ho util.numbersIn rozepisuje na dvě meze (po úpravě jako util.plainText).
const INVISIBLE = /[\u00ad\u200b-\u200f\u2060\ufeff]/g;
const SPLIT_RANGE = /(?<![\p{L}\d_/:-]|\d[.,])\d{1,5}(?:[.,]\d{1,3})?-\d{1,5}(?:[.,]\d{1,3})?(?![\d/:-]|[.,]\d)/gu;

/**
 * Zdroj bez rozpětí: naměřená hodnota ani částka se nesmí ukotvit referenční mezí („Glukóza 6,1 (3,9–5,6)“ nedoloží
 * hodnotu 5,6). Pole druhu 'value' se ověřují proti němu; meze z rozpětí smí ukotvit jen 'limit' (a obecné 'amount').
 */
export function withoutRanges(text, { money = false } = {}) {
  return String(text ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(/[\p{Pd}−]/gu, '-').replace(SPLIT_RANGE, ' # ')
    .replace(SPACED_RANGE, (m, lo, hi, at, src) => (num(lo) < num(hi) && !amountLike(lo, hi, src.slice(0, at), src.slice(at + m.length))
      && !(money && CENTS.test(lo) && CENTS.test(hi)) ? ' # ' : m));
}
// Výpis z účtu (druh 'money'): dvojice s haléři na obou stranách („Albert 8,40 - 150,00“, „Kino 250,00 - 812,40“) je
// částka a zůstatek, ne rozpětí. Formátem ji od laboratorní meze s haléři („TSH 0,27 - 4,20“) odlišit nejde, proto
// platí jen pro pole výpisu, kde referenční meze nejsou; nálezy a doklady ('value') ji maskují dál.
const CENTS = /^\d{1,5}[.,]\d{2}$/;
// Rozpětí s mezerou za pomlčkou („3,9 - 5,6“, „(3,9 – 5,6)“, „44- 104“), jak ho bere i withLimits. Mezera jen před
// pomlčkou („1234 -500,00“) je záporná částka, ne rozpětí; dolní mez musí být menší než horní.
const SPACED_RANGE = /(?<![\p{L}\d_/:-]|\d[.,])(\d{1,5}(?:[.,]\d{1,3})?)[ \t]?-[ \t]+(\d{1,5}(?:[.,]\d{1,3})?)(?![\d/:-]|[.,]\d)/gu;
const num = s => Number(s.replace(',', '.'));
// Částky výpisu a dokladu, které SPACED_RANGE jen připomínají: „42 000,00 – 57 000,00“ (prázdný sloupec zastupuje
// pomlčka), „Albert 8,40 - 15 000,00“, „Celkem 1 000 - 1 210“, „KS 0308 - 812,40“. Mez rozpětí nezačíná nulou a není
// skupinou tisíců: dolní mez „000,00“ za „42 “ ani horní mez „15“ před „ 000,00“. Skupina tisíců se pozná podle
// haléřů nebo podle toho, že tisíce mají obě strany; „Trombocyty 250 150 - 400“ tak zůstane rozpětím.
const LO_GROUP = /(?<![\d.,])\d{1,3}[ \t]$/;
const HI_GROUP = /^[ \t]\d{3}(?![\d])([.,]\d{2}(?![\d]))?/;
function amountLike(lo, hi, before, after) {
  if (/^0\d/.test(lo)) return true;
  const loGroup = /^\d{3}(?![\d])/.test(lo) && LO_GROUP.test(before);
  const hiMatch = /^\d{1,3}$/.test(hi) ? HI_GROUP.exec(after) : null;
  return (loGroup && (/^\d{3}[.,]\d{2}$/.test(lo) || !!hiMatch)) || (!!hiMatch && (!!hiMatch[1] || loGroup));
}

// Rozpětí i s mezerami kolem pomlčky („44 - 104“) a i tam, kde util.numbersIn vidí telefon („Trombocyty 250 150-400“).
const LIMIT_RANGE = /(?<![\d.,:/-])(\d{1,5}(?:[.,]\d{1,3})?) ?- ?(\d{1,5}(?:[.,]\d{1,3})?)(?![\d:/-]|[.,]\d)/g;
/** Zdroj doplněný o meze každého rozpětí jako dvě samostatná čísla (jen pro ukotvení mezí 'limit'). */
export function withLimits(text) {
  const src = String(text ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(/[\p{Pd}−]/gu, '-');
  const extra = [...src.matchAll(LIMIT_RANGE)]
    .filter(m => Number(m[1].replace(',', '.')) < Number(m[2].replace(',', '.')))
    .map(m => `${m[1]} ; ${m[2]}`);
  return extra.length ? `${src}\n${extra.join('\n')}` : src;
}

/**
 * specs: [{path, kind: 'amount'|'value'|'money'|'limit'|'date'|'account'|'digits'|'text'|'phone'|'url', drop = true}]
 * 'value' = naměřená hodnota nebo částka dokladu: mez rozpětí ve zdroji ji nedoloží (záměna hodnoty a meze zůstane
 * nejistá). 'money' = částka nebo zůstatek výpisu: jako 'value', ale dvojice s haléři na obou stranách („8,40 - 150,00“)
 * rozpětím není. 'limit' = referenční mez, doloží ji i rozpětí s mezerami nebo bez jednotky. 'amount' = číslo podle util.grounded.
 * Neukotvenou hodnotu nahradí null (u drop:false ponechá) a vrátí seznam cest pro `unsure`.
 */
export function ground(obj, specs, text, { base } = {}) {
  const unsure = [];
  let plain, money, ranges;
  const check = (v, kind) => {
    if (kind === 'date') return dateOk(String(v), text, base);
    if (kind === 'value') return ok(v, plain ??= withoutRanges(text), 'amount');
    if (kind === 'money') return ok(v, money ??= withoutRanges(text, { money: true }), 'amount');
    if (kind === 'limit') return ok(v, text, 'amount') || ok(v, ranges ??= withLimits(text), 'amount');
    return ok(v, text, kind);
  };
  for (const { path, kind, drop = true } of specs) {
    visit(obj, path.split('.'), '', (holder, key, full) => {
      const v = holder[key];
      if (v === null || v === undefined || v === '') return;
      const good = check(v, kind);
      if (good) return;
      unsure.push(full);
      if (drop) holder[key] = null;
    });
  }
  return unsure;
}

const MONTHS = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];
const pad = n => String(n).padStart(2, '0');

function dateValue(token) {
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(token);
  if (m) return token;
  m = /^(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4}))?$/.exec(token);
  if (m) return m[3] ? `${m[3]}-${pad(m[2])}-${pad(m[1])}` : `--${pad(m[2])}-${pad(m[1])}`;
  m = /^(\d{1,2})\.\s?(\p{L}+)(?:\s(\d{4}))?$/u.exec(token);
  if (m) {
    const i = MONTHS.indexOf(m[2].toLowerCase());
    if (i < 0) return null;
    return m[3] ? `${m[3]}-${pad(i + 1)}-${pad(m[1])}` : `--${pad(i + 1)}-${pad(m[1])}`;
  }
  return null;
}

function timeOk(token, text) {
  const [h, min] = token.split(':').map(Number);
  return new RegExp(`(?<![\\d:])0?${h}[:.]${pad(min)}(?![\\d])`).test(text) || (min === 0 && new RegExp(`(?<![\\d:])0?${h} ?(h|hod)`, 'i').test(normText(text)));
}

// Holá doména bez http(s):// a www. („priklad.com“, „priklad-platby.top/x“) s běžnou koncovkou; ne uvnitř e-mailu.
const BARE_DOMAIN = /(?<![\p{L}\p{N}@._%+-])(?:[\p{L}\p{N}-]+\.)+(?:cz|sk|com|eu|de|at|net|org|io|info|biz|app|xyz|top|shop|online|site)(?:\/(?:[^\s<>"'„“”)\]]*[^\s<>"'„“”)\].,;:!?])?)?(?![\p{L}\p{N}@-])/giu;

const TOKENS = [
  ['url', /\bhttps?:\/\/[^\s<>"'„“”]+|\bwww\.[^\s<>"'„“”]+/giu],
  ['email', /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu],
  ['url', BARE_DOMAIN],
  ['account', /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/g],
  ['account', /(?<![\d/])(?:\d{1,6} ?- ?)?\d{2,10} ?\/ ?\d{4}(?!\d)/g],
  ['date', /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g],
  ['date', new RegExp(`(?<![\\d.,])\\d{1,2}\\.\\s?(?:\\d{1,2}\\.(?:\\s?\\d{4}(?!\\d))?|(?:${MONTHS.join('|')})(?:\\s\\d{4}(?!\\d))?)(?![\\p{L}])`, 'giu')],
  ['time', /(?<![\d:.])(?:[01]?\d|2[0-3]):[0-5]\d(?![\d:])/g],
  ['phone', /(?:\+|\b00)\d{3}(?: ?\d{3}){3}(?!\d)|(?<!\d|\d[,.])\d{3} \d{3} \d{3}(?!\d|[,.]\d)/g],
  ['amount', /(?<![\p{L}\d.,])\d{1,3}(?:[  ]\d{3})+(?:,\d+)?(?![\d])|(?<![\p{L}\d.,/-])\d+(?:[.,]\d+)?(?![\d])/gu],
];

function tokenOk(kind, raw, text, base) {
  const token = raw.trim();
  switch (kind) {
    case 'url': return ok(token.replace(/[.,;:!?)\]]+$/, ''), text, 'url');
    case 'email': return ok(token, text, 'text');
    case 'account': return ok(token, text, 'account');
    case 'phone': return ok(token, text, 'phone');
    case 'time': return timeOk(token, text);
    case 'date': {
      const v = dateValue(raw.trim());
      if (!v) return true;
      if (!v.startsWith('--')) return dateOk(v, text, base);
      // den bez roku: stačí, když ho zdroj uvádí s kterýmkoli rokem
      const years = yearsIn(text);
      return ok(v, text, 'date') || [...years].some(y => ok(`${y}${v.slice(1)}`, text, 'date')) || [...relativeDays(text, base)].some(d => d.endsWith(v.slice(1)));
    }
    default:
      // Samotný letopočet („prosinec 2026“) stačí najít ve zdroji kdekoli, i uvnitř data („1. 12. 2026“).
      if (/^(?:19|20)\d{2}$/.test(token) && yearsIn(text).has(token)) return true;
      return ok(token, text, 'amount');
  }
}

/** Letopočty 19xx a 20xx ze zdroje, i ty uvnitř dat a čísel dokladů. */
const yearsIn = text => new Set(String(text).match(/(?<!\d)(?:19|20)\d{2}(?!\d)/g) ?? []);

/** Je číslo v textu natolik konkrétní, aby se muselo ověřit? (od 3 číslic nebo s desetinnou částí) */
const significant = raw => raw.replace(/\D/g, '').length >= 3 || /\d[.,]\d/.test(raw);

/**
 * Projde volný text (shrnutí, odpověď, návrh e-mailu) a údaje, které ve zdroji nejsou, nahradí `replace(kind)`.
 * Vrací {text, changed, kinds}.
 */
export function scrub(s, source, { replace = () => UNVERIFIED, base } = {}) {
  const text = String(s ?? '');
  const taken = [];
  const hits = [];
  const free = (a, b) => taken.every(([x, y]) => b <= x || a >= y);
  for (const [kind, re] of TOKENS) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const a = m.index;
      const b = a + m[0].length;
      if (!free(a, b)) continue;
      if (kind === 'amount' && !significant(m[0])) continue;
      taken.push([a, b]);
      if (!tokenOk(kind, m[0], source, base)) hits.push({ a, b, kind });
    }
  }
  if (!hits.length) return { text, changed: false, kinds: [] };
  hits.sort((x, y) => x.a - y.a);
  let out = '';
  let at = 0;
  for (const { a, b, kind } of hits) {
    out += text.slice(at, a) + replace(kind);
    at = b;
  }
  out += text.slice(at);
  return { text: out, changed: true, kinds: [...new Set(hits.map(h => h.kind))] };
}

/**
 * Zkrátí volný text na mez cílového schématu (značka „[neověřený údaj]“ je delší než číslo, které nahradila).
 * Neřeže uprostřed značky a pokud to jde, ani uprostřed slova; zkrácení označí třemi tečkami.
 */
export function fit(s, max) {
  const text = String(s ?? '');
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  const open = cut.lastIndexOf('[');
  if (open >= 0 && !cut.includes(']', open)) cut = cut.slice(0, open);
  const space = cut.search(/\s\S*$/);
  if (space > max * 0.6) cut = cut.slice(0, space);
  return `${cut.trimEnd()}…`;
}

/** Jen číslice (IČO, VS); prázdné → null. */
export const digitsOnly = v => {
  if (v === null || v === undefined) return null;
  const d = String(v).replace(/\D/g, '');
  return d || null;
};
