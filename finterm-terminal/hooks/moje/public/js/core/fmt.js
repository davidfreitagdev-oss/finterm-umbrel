// Formátování pro čtení. Vše česky a v čase Europe/Prague; chybějící hodnota je „bez dat“, nikdy nula.

const TZ = 'Europe/Prague';
export const NONE = 'bez dat';
const NBSP = String.fromCharCode(160);
const DAY_MS = 86_400_000;
const isDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const missing = v => v === null || v === undefined || v === '' || (typeof v === 'number' && !Number.isFinite(v));

const cache = new Map();
function intl(Kind, key, options) {
  const id = `${Kind.name}:${key}`;
  if (!cache.has(id)) cache.set(id, new Kind('cs-CZ', options));
  return cache.get(id);
}
const dtf = (key, options) => intl(Intl.DateTimeFormat, key, { timeZone: TZ, ...options });

/** Den bez času se bere v poledne UTC, aby ho žádný časový posun nepřehodil na vedlejší datum. */
function toDate(v) {
  if (missing(v)) return null;
  const d = v instanceof Date ? v : isDay(v) ? new Date(`${v}T12:00:00Z`) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Den v Europe/Prague jako RRRR-MM-DD. */
export function dayKey(v = Date.now()) {
  if (isDay(v)) return v;
  const d = toDate(v);
  if (!d) return null;
  const p = Object.fromEntries(intl(Intl.DateTimeFormat, 'key', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

const dayNumber = key => Date.parse(`${key}T00:00:00Z`) / DAY_MS;
/** Počet celých dní mezi dvěma dny (b − a). */
export const diffDays = (a, b) => Math.round(dayNumber(dayKey(b)) - dayNumber(dayKey(a)));
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Skloňování podle počtu: plural(3, 'den', 'dny', 'dní') → „3 dny“. Desetinné číslo bere čtvrtý tvar, jinak třetí. */
export function plural(n, one, few, many, fraction = many) {
  const abs = Math.abs(n);
  const word = !Number.isInteger(abs) ? fraction : abs === 1 ? one : abs >= 2 && abs <= 4 ? few : many;
  return `${fmt.num(n)}${NBSP}${word}`;
}

function digitsOf(v, digits) {
  if (digits !== undefined) return { minimumFractionDigits: digits, maximumFractionDigits: digits };
  return { maximumFractionDigits: Math.abs(v) >= 100 ? 1 : 2 };
}

export const fmt = {
  /** 21. 12. 2026 */
  date(v) {
    const d = toDate(v);
    return d ? dtf('date', { day: 'numeric', month: 'numeric', year: 'numeric' }).format(d).replace(/ /g, NBSP) : NONE;
  },
  /** 21. 12. (stejný rok), jinak s rokem */
  dayShort(v) {
    const d = toDate(v);
    if (!d) return NONE;
    if (dayKey(d).slice(0, 4) !== dayKey().slice(0, 4)) return fmt.date(v);
    return dtf('short', { day: 'numeric', month: 'numeric' }).format(d).replace(/ /g, NBSP);
  },
  /** 21. 12. 2026 19:05 */
  dateTime(v) {
    const d = toDate(v);
    return d ? `${fmt.date(d)} ${fmt.time(d)}` : NONE;
  },
  /** 19:05 */
  time(v) {
    const d = toDate(v);
    return d ? dtf('time', { hour: 'numeric', minute: '2-digit' }).format(d) : NONE;
  },
  /** pondělí 21. prosince (jiný rok i s rokem) */
  day(v) {
    const d = toDate(v);
    if (!d) return NONE;
    const same = dayKey(d).slice(0, 4) === dayKey().slice(0, 4);
    return dtf(same ? 'day' : 'dayY', { weekday: 'long', day: 'numeric', month: 'long', ...(same ? {} : { year: 'numeric' }) }).format(d);
  },
  /** prosinec 2026 */
  month(v) {
    const d = toDate(typeof v === 'string' && /^\d{4}-\d{2}$/.test(v) ? `${v}-15` : v);
    return d ? dtf('month', { month: 'long', year: 'numeric' }).format(d) : NONE;
  },
  /** Den: „dnes“, „zítra“, „za 3 dny“. Okamžik: do hodiny „před 5 min“, tentýž den „před 3 h“, dál po dnech. */
  rel(v, now = Date.now()) {
    const d = toDate(v);
    if (!d) return NONE;
    const days = diffDays(dayKey(now), isDay(v) ? v : dayKey(d));
    if (!isDay(v)) {
      const ms = d.getTime() - now, abs = Math.abs(ms);
      if (abs < 60_000) return 'právě teď';
      const word = ms < 0 ? 'před' : 'za';
      if (abs < 3_600_000) return `${word} ${Math.round(abs / 60_000)}${NBSP}min`;
      if (days === 0) return `${word} ${Math.round(abs / 3_600_000)}${NBSP}h`;
    }
    if (days === 0) return 'dnes';
    if (days === 1) return 'zítra';
    if (days === -1) return 'včera';
    if (Math.abs(days) > 60) return fmt.date(v);
    return days > 0 ? `za ${plural(days, 'den', 'dny', 'dní')}` : `před ${Math.abs(days)}${NBSP}dny`;
  },
  /**
   * Datum a k němu relativní údaj: „24. 12. 2026 · za 3 dny“. U vzdálených dnů, kde fmt.rel vrací samo datum, jen datum (nezdvojí se).
   * sep = oddělovač (např. ', ' uvnitř věty).
   */
  withRel(v, sep = ' · ', now = Date.now()) {
    const date = fmt.date(v);
    if (date === NONE) return NONE;
    const rel = fmt.rel(v, now);
    return rel === date ? date : `${date}${sep}${rel}`;
  },
  /** 1 234,50 Kč; celé koruny bez haléřů jen s {digits:0} */
  money(amount, currency = 'CZK', { digits = 2, sign = false } = {}) {
    if (missing(amount)) return NONE;
    const cur = /^[A-Z]{3}$/.test(currency ?? '') ? currency : 'CZK';
    return intl(Intl.NumberFormat, `money:${cur}:${digits}:${sign}`, { style: 'currency', currency: cur, minimumFractionDigits: digits, maximumFractionDigits: digits, ...(sign ? { signDisplay: 'exceptZero' } : {}) }).format(amount).replace('-', '−');
  },
  /** 1 234,5; bez určení míst nejvýš dvě desetinná (od 100 jedno) */
  num(v, digits) {
    if (missing(v) || typeof v !== 'number') return NONE;
    const o = digitsOf(v, digits);
    return intl(Intl.NumberFormat, `num:${JSON.stringify(o)}`, o).format(v).replace('-', '−');
  },
  /** 0,123 → 12 % */
  pct(v, digits = 0) {
    return missing(v) ? NONE : `${fmt.num(v * 100, digits)}${NBSP}%`;
  },
  /** minuty → 7 h 32 min */
  dur(min) {
    if (missing(min)) return NONE;
    const total = Math.round(Math.abs(min)), hours = Math.floor(total / 60), rest = total % 60, sign = min < 0 ? '−' : '';
    if (!hours) return `${sign}${rest}${NBSP}min`;
    return `${sign}${fmt.num(hours)}${NBSP}h${rest ? ` ${rest}${NBSP}min` : ''}`;
  },
  /** 1536 → 1,5 kB */
  bytes(n) {
    if (missing(n)) return NONE;
    const units = ['B', 'kB', 'MB', 'GB', 'TB'];
    let i = 0, v = n;
    while (Math.abs(v) >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    return `${fmt.num(v, i && Math.abs(v) < 10 ? 1 : 0)}${NBSP}${units[i]}`;
  },
  /** sekundy → 4:05 (odpočet) */
  clock(seconds) {
    const s = Math.max(0, Math.ceil(seconds));
    const hours = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, '0');
    return hours ? `${hours}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
  },
};

/** „1 234,50 Kč“, „1.234,50“, „1234.5“ → 1234.5; nerozpoznaný text → null. */
export function parseNum(text) {
  let s = String(text ?? '').replace(/\s/g, '').replace(/[−–]/g, '-').replace(/[^\d,.\-+]/g, '');
  if (!s) return null;
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (comma >= 0) s = s.split(',').length > 2 ? s.replace(/,/g, '') : s.replace(',', '.');
  else if (s.split('.').length > 2) s = s.replace(/\./g, '');
  return /^[+-]?\d*\.?\d+$|^[+-]?\d+\.$/.test(s) ? Number(s) : null;
}
