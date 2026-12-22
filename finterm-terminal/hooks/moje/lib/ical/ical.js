// Rozbor kalendáře iCalendar (RFC 5545) a rozbalení opakování do výskytů. Jen výpočet bez vstupu a výstupu;
// v aplikaci běží mimo hlavní vlákno přes ctx.offload (job.js, index.js), aby velký nebo nepřátelský kalendář neblokoval server.
// Pásma jen přes Intl s mezipamětí přechodů na pásmo a rok: bez ní je rozbalení velkého kalendáře asi 20× pomalejší.
import { createHash } from 'node:crypto';

export const LIMITS = Object.freeze({
  bytes: 40 * 1024 * 1024,   // po rozbalení komprese
  events: 50_000,            // VEVENT v jednom souboru
  attendees: 10,             // řádků ATTENDEE s mou adresou v jedné komponentě (jiné se nedrží vůbec)
  depth: 10,
  perEvent: 2_000,           // výskytů jedné události v okně
  periods: 20_000,           // období jednoho pravidla (DAILY = 55 let, WEEKLY = 384 let)
  rules: 8,                  // RRULE u jedné události
  dates: 5_000,              // hodnot EXDATE a RDATE u jedné události
  byList: 400,               // položek v jedné části BY…
  out: 30_000,               // výskytů z celého kalendáře
  stepsPerEvent: 2_000_000,  // zkoumaných dní a časů u jedné události
  steps: 25_000_000,         // totéž za celý kalendář
  spanDays: 3_660,           // nejdelší trvání události
  summary: 500,
  location: 1_000,
  description: 2_000,
  uid: 1_000,
});

const DAY = 86_400_000;
const WD = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
// Vlastnosti, které rozbor potřebuje; ostatní (přílohy, HTML popisy, alarmy) se zahodí hned při čtení a nezabírají paměť.
const KEEP = new Set(['UID', 'DTSTART', 'DTEND', 'DURATION', 'RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID', 'SUMMARY', 'LOCATION', 'DESCRIPTION',
  'STATUS', 'TRANSP', 'SEQUENCE', 'LAST-MODIFIED', 'DTSTAMP', 'ATTENDEE', 'TZID', 'TZOFFSETFROM', 'TZOFFSETTO', 'X-WR-CALNAME', 'X-WR-TIMEZONE']);
// Kolikrát se vlastnost v jedné komponentě drží. Ostatní z KEEP jen jednou: rozbor čte vždy první výskyt, takže UID a SUMMARY
// za tisíci řádky EXDATE (Google píše každé na vlastní řádek) nezmizí. EXDATE a RDATE mají společný strop LIMITS.dates;
// o jeden víc, aby rozbor poznal překročení a ohlásil ho.
const MULTI = { RRULE: LIMITS.rules + 1, EXDATE: LIMITS.dates + 1, RDATE: LIMITS.dates + 1, ATTENDEE: LIMITS.attendees };
const GROUP = { EXDATE: 'DATES', RDATE: 'DATES' };
const TOO_MANY_DATES = 'událost s příliš mnoha výjimkami, část se vynechala';

export class IcalError extends Error {
  constructor(code) {
    super(code);
    this.name = 'IcalError';
    this.code = code;
  }
}

/** Rozpočet práce: nepřátelské pravidlo (obří COUNT, BYHOUR × BYMINUTE) nesmí počítat donekonečna. */
export class Budget {
  constructor(total = LIMITS.steps, perEvent = LIMITS.stepsPerEvent) {
    this.total = total;
    this.perEvent = perEvent;
    this.event = perEvent;
  }
  startEvent() { this.event = this.perEvent; }
  take() {
    this.total--;
    this.event--;
    if (this.total < 0 || this.event < 0) throw new IcalError('BUDGET');
  }
}

// ───────────── pásma jen přes Intl ─────────────

const fmts = new Map();
function formatter(tz) {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmts.set(tz, f);
  }
  return f;
}

function rawOffset(utc, tz) {
  const p = {};
  for (const x of formatter(tz).formatToParts(utc)) if (x.type !== 'literal') p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utc / 1000) * 1000;
}

const years = new Map(); // „pásmo|rok“ → [[od_utc, posun], …]

/** Posun pásma v ms (východ kladně) v daném okamžiku. */
export function offsetAt(utc, tz) {
  const y = new Date(utc).getUTCFullYear(), key = `${tz}|${y}`;
  let t = years.get(key);
  if (!t) {
    let a = Date.UTC(y, 0, 1), oa = rawOffset(a, tz);
    const end = Date.UTC(y + 1, 0, 1);
    t = [[a, oa]];
    while (a < end) {
      const b = Math.min(a + 7 * DAY, end), ob = rawOffset(b, tz);
      if (ob !== oa) {
        let lo = a, hi = b;
        while (hi - lo > 60_000) {
          const m = Math.floor((lo + hi) / 120_000) * 60_000;
          if (rawOffset(m, tz) === oa) lo = m; else hi = m;
        }
        t.push([hi, ob]);
      }
      a = b;
      oa = ob;
    }
    if (years.size > 5_000) years.clear();
    years.set(key, t);
  }
  let o = t[0][1];
  for (const x of t) if (x[0] <= utc) o = x[1];
  return o;
}

/**
 * Místní čas → UTC. `L` je místní čas zapsaný, jako by byl UTC. RFC 5545, 3.3.5: dvojznačný čas = první výskyt,
 * neexistující (jarní mezera) = posun před mezerou, tedy 2:30 → 3:30 letního času.
 */
export function localToUtc(L, tz) {
  const off = typeof tz === 'string' ? t => offsetAt(t, tz) : tz.offsetAt;
  const a = off(L - DAY);
  if (off(L - a) === a) return L - a;
  const b = off(L + DAY);
  if (off(L - b) === b) return L - b;
  return L - a;
}

// Výběr z CLDR windowsZones.xml: názvy, které posílá Outlook a Exchange.
const WINDOWS = {
  'Central Europe Standard Time': 'Europe/Prague', 'Central European Standard Time': 'Europe/Warsaw', 'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris', 'GMT Standard Time': 'Europe/London', 'E. Europe Standard Time': 'Europe/Chisinau', 'FLE Standard Time': 'Europe/Kiev',
  'GTB Standard Time': 'Europe/Bucharest', 'Turkey Standard Time': 'Europe/Istanbul', 'Russian Standard Time': 'Europe/Moscow', UTC: 'UTC',
  'Greenwich Standard Time': 'Atlantic/Reykjavik', 'Eastern Standard Time': 'America/New_York', 'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver', 'Pacific Standard Time': 'America/Los_Angeles', 'India Standard Time': 'Asia/Kolkata',
  'China Standard Time': 'Asia/Shanghai', 'Tokyo Standard Time': 'Asia/Tokyo',
};

function okZone(z) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: z }).resolvedOptions().timeZone; } catch { return null; }
}

const resolved = new Map();

/** TZID → název pásma IANA, vlastní pásmo z VTIMEZONE, nebo null. Intl bere i „+01:00“ a „EST“, proto napřed tvar „Oblast/Město“. */
export function resolveZone(tzid, vtz) {
  if (typeof tzid !== 'string' || tzid.length > 200) return null;
  if (resolved.has(tzid)) return resolved.get(tzid);
  const t = tzid.trim().replace(/^"|"$/g, '');
  let z = null;
  if (/^[A-Za-z]+(\/[A-Za-z0-9_+-]+)+$|^(UTC|GMT)$/.test(t)) z = okZone(t);
  if (!z) {
    const m = /([A-Za-z]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?)$/.exec(t); // /mozilla.org/20050126_1/Europe/Prague
    if (m) z = okZone(m[1]);
  }
  if (!z && Object.hasOwn(WINDOWS, t)) z = okZone(WINDOWS[t]);
  if (typeof z === 'string') {
    if (resolved.size > 1_000) resolved.clear();
    resolved.set(tzid, z);
    return z;
  }
  return vtz?.has(tzid) ? customZone(vtz.get(tzid)) : null;
}

const offs = s => {
  const m = /^([+-])(\d\d)(\d\d)(\d\d)?$/.exec(s || '');
  return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 3600 + +m[3] * 60 + +(m[4] || 0)) * 1000 : NaN;
};

/** Pravidla z VTIMEZONE, jen když TZID není IANA ani Windows. */
function customZone(comp) {
  const obs = comp.children.map(c => ({
    from: offs(c.first('TZOFFSETFROM')?.value), to: offs(c.first('TZOFFSETTO')?.value), start: parseDt(c.first('DTSTART')), rrule: c.first('RRULE')?.value,
  })).filter(o => o.start && Number.isFinite(o.to) && Number.isFinite(o.from)).slice(0, 20);
  if (!obs.length) return null;
  const cache = new Map();
  const budget = new Budget(2_000_000, 100_000);
  const trans = y => {
    if (cache.has(y)) return cache.get(y);
    const r = [];
    for (const o of obs) {
      const L = [];
      if (new Date(o.start.L).getUTCFullYear() <= y) {
        if (o.rrule) {
          budget.startEvent();
          try {
            for (const x of expandRule(o.rrule, o.start.L, { from: Date.UTC(y - 1, 0, 1), to: Date.UTC(y + 1, 0, 1), toUtc: l => l - o.from, budget }).list) L.push(x);
          } catch (e) { if (!(e instanceof IcalError)) throw e; }
        } else L.push(o.start.L);
      }
      for (const l of L) r.push({ at: l - o.from, to: o.to });
    }
    r.sort((p, q) => p.at - q.at);
    if (cache.size > 200) cache.clear();
    cache.set(y, r);
    return r;
  };
  return {
    custom: true,
    offsetAt(utc) {
      let best = null;
      for (const t of trans(new Date(utc).getUTCFullYear())) if (t.at <= utc) best = t;
      return best ? best.to : obs[0].from;
    },
  };
}

// ───────────── řádky a komponenty ─────────────

/** Bajty z workeru přijdou jako Uint8Array; pohled bez kopie. */
const asBuffer = b => (Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));

/** Rozbalí zalomené řádky na bajtech (zalomení smí rozdělit znak UTF-8, RFC 5545, 3.1) a vrátí řádky textu. */
export function parseLines(buf) {
  if (buf.length > LIMITS.bytes) throw new IcalError('TOO_LARGE');
  const b = asBuffer(buf);
  const out = Buffer.allocUnsafe(b.length);
  let w = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 13 && b[i + 1] === 10) continue;
    if (b[i] === 10 && (b[i + 1] === 32 || b[i + 1] === 9)) { i++; continue; }
    out[w++] = b[i];
  }
  return out.toString('utf8', 0, w).split('\n');
}

/** Jeden řádek „NÁZEV;PARAM=hodnota;PARAM="v uvozovkách":hodnota“ → {name, params, value}, nebo null. */
export function parseLine(l) {
  let i = 0;
  while (i < l.length && l[i] !== ';' && l[i] !== ':') i++;
  const name = l.slice(0, i).toUpperCase();
  const params = Object.create(null);
  if (!name || !/^[A-Z0-9-]+$/.test(name)) return null;
  while (l[i] === ';') {
    const e = l.indexOf('=', i);
    if (e < 0) return null;
    const k = l.slice(i + 1, e).toUpperCase(), v = [];
    i = e;
    do {
      i++;
      if (l[i] === '"') {
        const q = l.indexOf('"', i + 1);
        if (q < 0) return null;
        v.push(l.slice(i + 1, q));
        i = q + 1;
      } else {
        const s = i;
        while (i < l.length && !',;:'.includes(l[i])) i++;
        v.push(l.slice(s, i));
      }
    } while (l[i] === ',');
    params[k] = v.join(',');
  }
  return l[i] === ':' ? { name, params, value: l.slice(i + 1) } : null;
}

export const unText = s => s.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));

class Comp {
  constructor(name) { this.name = name; this.props = []; this.children = []; this.seen = new Map(); }
  first(n) { return this.props.find(p => p.name === n); }
  all(n) { return this.props.filter(p => p.name === n); }
  text(n) { const p = this.first(n); return p ? unText(p.value) : ''; }
}

/**
 * Soubor → komponenta VCALENDAR (nebo null). Uříznutý soubor se přečte, co jde. Příliš hluboké vnoření je chyba,
 * víc než LIMITS.events událostí se zkrátí s varováním. `me` = moje adresy; jiné ATTENDEE se nedrží.
 */
export function parseIcs(buf, { me = [], warnings = new Set() } = {}) {
  const root = new Comp('ROOT'), st = [root];
  const mine = new Set(me.map(m => String(m).toLowerCase()));
  let events = 0, skipping = 0;
  for (const l of parseLines(buf)) {
    if (!l.trim()) continue;
    const p = parseLine(l);
    if (!p) continue;
    if (p.name === 'BEGIN') {
      if (st.length > LIMITS.depth) throw new IcalError('DEEP');
      const c = new Comp(p.value.trim().toUpperCase().slice(0, 40));
      if (skipping || (c.name === 'VEVENT' && ++events > LIMITS.events)) {
        if (!skipping) warnings.add(`víc než ${LIMITS.events} událostí, zbytek se vynechal`);
        skipping++;
        continue;
      }
      st.at(-1).children.push(c);
      st.push(c);
    } else if (p.name === 'END') {
      if (skipping) skipping--;
      else if (st.length > 1) st.pop();
    } else if (!skipping && KEEP.has(p.name)) {
      const c = st.at(-1);
      if (p.name === 'ATTENDEE' && !mine.has(p.value.replace(/^mailto:/i, '').toLowerCase())) continue;
      const g = GROUP[p.name] ?? p.name, n = c.seen.get(g) ?? 0;
      if (n >= (MULTI[p.name] ?? 1)) {
        if (g === 'DATES') warnings.add(TOO_MANY_DATES);
        continue;
      }
      c.seen.set(g, n + 1);
      c.props.push(p);
    }
  }
  return root.children.find(c => c.name === 'VCALENDAR') || null;
}

// Rok pod 1000 neexistuje v žádném skutečném kalendáři a Date.UTC by roky 0–99 posunul o 1900.
/** {L: ms místního času „jako UTC“, date: bez času, utc: s „Z“, tzid} nebo null. */
export function parseDt(p, v = p?.value) {
  const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z)?)?$/.exec((v || '').trim());
  if (!m || +m[1] < 1000) return null;
  if (m[4] !== undefined && (+m[4] > 23 || +m[5] > 59 || +m[6] > 60)) return null;
  const L = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), Math.min(59, +(m[6] || 0)));
  if (new Date(L).getUTCDate() !== +m[3] || new Date(L).getUTCMonth() !== +m[2] - 1) return null;
  return { L, date: m[4] === undefined, utc: !!m[7], tzid: p?.params?.TZID };
}

export function parseDuration(s) {
  const m = /^([+-])?P(?:(\d{1,8})W|(?:(\d{1,8})D)?(?:T(?:(\d{1,8})H)?(?:(\d{1,8})M)?(?:(\d{1,8})S)?)?)$/.exec((s || '').trim());
  if (!m) return null;
  const g = m[1] === '-' ? -1 : 1;
  return { days: g * (+(m[2] || 0) * 7 + +(m[3] || 0)), ms: g * (+(m[4] || 0) * 3600 + +(m[5] || 0) * 60 + +(m[6] || 0)) * 1000 };
}

// ───────────── RRULE ─────────────

const RANGES = { BYMONTHDAY: [-31, 31], BYMONTH: [1, 12], BYYEARDAY: [-366, 366], BYWEEKNO: [-53, 53], BYSETPOS: [-366, 366], BYHOUR: [0, 23], BYMINUTE: [0, 59] };

export function parseRule(s) {
  const r = { interval: 1, wkst: 1, unsupported: [] };
  const ints = (k, v) => {
    const [lo, hi] = RANGES[k];
    const list = [...new Set(v.split(',').slice(0, LIMITS.byList).map(x => (/^[+-]?\d{1,3}$/.test(x.trim()) ? Number(x) : NaN)))];
    return list.filter(n => Number.isInteger(n) && n >= lo && n <= hi && (n !== 0 || lo === 0));
  };
  for (const kv of String(s).trim().split(';').slice(0, 20)) {
    const [k, v = ''] = kv.split('=');
    const key = k.toUpperCase();
    switch (key) {
      case 'FREQ': r.freq = v.toUpperCase(); break;
      case 'INTERVAL': r.interval = Math.min(10_000, Math.max(1, parseInt(v, 10) || 1)); break;
      case 'COUNT': r.count = Math.max(0, parseInt(v, 10) || 0); break;
      case 'UNTIL': r.until = parseDt(null, v); break;
      case 'WKST': r.wkst = WD[v.toUpperCase()] ?? 1; break;
      case 'BYDAY':
        r.byday = v.split(',').slice(0, LIMITS.byList).map(x => /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(x.trim())).filter(Boolean)
          .map(m => ({ n: m[1] ? +m[1] : 0, d: WD[m[2].toUpperCase()] })).filter(b => Math.abs(b.n) <= 53);
        break;
      case 'BYMONTHDAY': case 'BYMONTH': case 'BYYEARDAY': case 'BYWEEKNO': case 'BYSETPOS': case 'BYHOUR': case 'BYMINUTE': {
        const list = ints(key, v);
        r[key.toLowerCase()] = list.length ? list : undefined;
        if (!list.length) r.unsupported.push(`${key} bez platné hodnoty`);
        break;
      }
      case '': break;
      default: r.unsupported.push(key.slice(0, 20));
    }
  }
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(r.freq)) r.unsupported.push(`FREQ=${String(r.freq).slice(0, 20)}`);
  return r;
}

const dow = L => new Date(L).getUTCDay();
const ymd = L => { const d = new Date(L); return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]; };
const PERIOD_LEN = { DAILY: DAY, WEEKLY: 7 * DAY, MONTHLY: 31 * DAY, YEARLY: 366 * DAY };

/**
 * Místní časy výskytů pravidla v okně [from, to), DTSTART vždy jako první výskyt. Počítá se v místním čase po obdobích
 * (den, týden od WKST, měsíc, rok); do UTC se převádí až hotový výskyt. `cut` v odpovědi = narazilo se na strop.
 */
export function expandRule(rule, start, { from, to, toUtc, dateOnly = false, budget = new Budget() }) {
  const r = typeof rule === 'string' ? parseRule(rule) : rule;
  if (r.unsupported.length) return { list: [start], unsupported: r.unsupported, cut: false };
  const [sy, sm, sd] = ymd(start), tod = start - Date.UTC(sy, sm, sd);
  let { bymonth, bymonthday, byday, byyearday, byweekno } = r;
  if (!bymonthday && !byday && !byyearday && !byweekno) {
    if (r.freq === 'YEARLY') { if (!bymonth) bymonth = [sm + 1]; bymonthday = [sd]; }
    else if (r.freq === 'MONTHLY') bymonthday = [sd];
    else if (r.freq === 'WEEKLY') byday = [{ n: 0, d: dow(start) }];
  }
  const times = r.byhour || r.byminute
    ? (r.byhour || [new Date(start).getUTCHours()]).flatMap(h => (r.byminute || [new Date(start).getUTCMinutes()]).map(m => (h * 60 + m) * 60_000 + (tod % 60_000))).sort((a, b) => a - b)
    : [tod];
  const weekOf = L => L - ((dow(L) - r.wkst + 7) % 7) * DAY;
  const week1 = y => weekOf(Date.UTC(y, 0, 4));
  const dayOk = L => {
    const [y, m, d] = ymd(L), dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    if (bymonth && !bymonth.includes(m + 1)) return false;
    if (byweekno) {
      const w1 = week1(y), wn = Math.round((week1(y + 1) - w1) / (7 * DAY)), w = Math.floor((L - w1) / (7 * DAY)) + 1;
      if (w < 1 || w > wn || !(byweekno.includes(w) || byweekno.includes(w - wn - 1))) return false;
    }
    if (byyearday) {
      const j = Date.UTC(y, 0, 1), len = (Date.UTC(y + 1, 0, 1) - j) / DAY, n = (L - j) / DAY + 1;
      if (!byyearday.includes(n) && !byyearday.includes(n - len - 1)) return false;
    }
    if (bymonthday && !bymonthday.includes(d) && !bymonthday.includes(d - dim - 1)) return false;
    if (byday) {
      const w = dow(L);
      const hit = byday.some(b => {
        if (b.d !== w) return false;
        if (!b.n || r.freq === 'WEEKLY' || r.freq === 'DAILY') return true;
        if (r.freq === 'YEARLY' && !bymonth) {
          const j = Date.UTC(y, 0, 1), len = (Date.UTC(y + 1, 0, 1) - j) / DAY, n = (L - j) / DAY;
          return b.n > 0 ? Math.floor(n / 7) + 1 === b.n : Math.floor((len - 1 - n) / 7) + 1 === -b.n;
        }
        return b.n > 0 ? Math.ceil(d / 7) === b.n : Math.ceil((dim - d + 1) / 7) === -b.n;
      });
      if (!hit) return false;
    }
    return true;
  };
  const period = k => {
    const n = k * r.interval;
    if (r.freq === 'DAILY') { const a = Date.UTC(sy, sm, sd + n); return [a, a + DAY]; }
    if (r.freq === 'WEEKLY') { const a = weekOf(Date.UTC(sy, sm, sd)) + n * 7 * DAY; return [a, a + 7 * DAY]; }
    if (r.freq === 'MONTHLY') return [Date.UTC(sy, sm + n, 1), Date.UTC(sy, sm + n + 1, 1)];
    return [Date.UTC(sy + n, 0, 1), Date.UTC(sy + n + 1, 0, 1)];
  };
  let k = 0;
  // Bez COUNT lze přeskočit rovnou k oknu; s COUNT se musí počítat od začátku.
  if (!r.count && from > start) k = Math.max(0, Math.floor((from - start) / (PERIOD_LEN[r.freq] * r.interval)) - 2);
  const past = L => {
    if (!r.until) return false;
    // UNTIL jako datum u události s časem je proti RFC, ale Google ho posílá: platí celý ten den.
    if (r.until.date) return L > r.until.L + DAY - 1;
    return dateOnly || !r.until.utc ? L > r.until.L : toUtc(L) > r.until.L;
  };
  const list = [];
  let n = 0;
  if (!past(start)) {
    n = 1;
    if (start >= from && start < to) list.push(start);
  }
  if (r.count !== undefined && n >= r.count) return { list, unsupported: [], cut: false };
  for (let it = 0; it < LIMITS.periods; it++, k++) {
    if (list.length >= LIMITS.perEvent) return { list, unsupported: [], cut: true };
    const [a, b] = period(k);
    if (!Number.isFinite(a) || a >= to) return { list, unsupported: [], cut: false };
    let set = [];
    for (let d = a; d < b; d += DAY) {
      budget.take();
      if (dayOk(d)) for (const t of times) { budget.take(); set.push(d + t); }
    }
    if (r.bysetpos) set = [...new Set(r.bysetpos.map(p => (p > 0 ? set[p - 1] : set[set.length + p])).filter(x => x !== undefined))].sort((x, y) => x - y);
    for (const L of set) {
      if (L <= start) continue;
      if (past(L)) return { list, unsupported: [], cut: false };
      if (r.count !== undefined && ++n > r.count) return { list, unsupported: [], cut: false };
      if (L >= from && L < to && list.push(L) >= LIMITS.perEvent) return { list, unsupported: [], cut: true };
    }
  }
  return { list, unsupported: [], cut: true };
}

// ───────────── celý kalendář ─────────────

const MAX_MS = Date.UTC(9999, 11, 31);
const okMs = ms => Number.isFinite(ms) && ms > Date.UTC(1000, 0, 1) && ms < MAX_MS;
const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const dstr = L => new Date(L).toISOString().slice(0, 10);
const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);

const dayMs = d => (typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) ? Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) : null);

/** Stálý klíč události bez UID z jejího obsahu (pořadí v souboru se může měnit); stejné události dostanou pořadové číslo. */
const NO_UID_PROPS = ['DTSTART', 'DTEND', 'DURATION', 'RRULE', 'RECURRENCE-ID', 'SUMMARY', 'LOCATION'];
function contentKey(e) {
  const h = createHash('sha256');
  for (const n of NO_UID_PROPS) {
    const p = e.first(n);
    h.update(p ? `${p.params.TZID ?? ''}|${p.value}\n` : '\n');
  }
  return h.digest('hex').slice(0, 32);
}

/**
 * Výskyty v okně [from, to) (ms UTC). Celodenní mají start/end jako RRRR-MM-DD (end vylučující), ostatní ISO UTC.
 * Celodenní se porovnávají po dnech: `fromDay`/`toDay` (RRRR-MM-DD, toDay vylučující) jsou dny okna; bez nich platí from/to.
 * Událost bez UID má v `key` stálý náhradní klíč. Varování jsou krátké české věty; nepodporované pravidlo dá první výskyt
 * a varování, nikdy tiché vynechání.
 */
export function occurrences(cal, { from, to, fromDay, toDay, defaultTz = 'Europe/Prague', me = [], warnings: given, budget = new Budget() }) {
  const warnings = given ?? new Set();
  const vtz = new Map(), out = [], masters = new Map(), over = new Map();
  const mine = new Set(me.map(m => String(m).toLowerCase()));
  const dFrom = dayMs(fromDay) ?? from, dTo = dayMs(toDay) ?? to;
  if (!cal) return { events: out, warnings: [...warnings], name: '' };
  for (const z of cal.children.filter(c => c.name === 'VTIMEZONE')) {
    const id = z.first('TZID')?.value;
    if (id) vtz.set(id, z);
  }
  const xwr = cal.first('X-WR-TIMEZONE')?.value;
  const floatTz = (xwr && typeof resolveZone(xwr) === 'string' && resolveZone(xwr)) || defaultTz;
  const zc = new Map(); // vlastní pásma platí jen v tomto kalendáři
  const zone = t => {
    if (!t.tzid) return floatTz;
    let z = zc.get(t.tzid);
    if (z === undefined) zc.set(t.tzid, z = resolveZone(t.tzid, vtz));
    if (!z) { warnings.add(`neznámé pásmo ${clip(t.tzid, 60)}`); return floatTz; }
    return z;
  };
  const utcOf = t => (t.date || t.utc ? t.L : localToUtc(t.L, zone(t)));
  const seq = c => { const n = parseInt(c.first('SEQUENCE')?.value ?? '0', 10); return Number.isFinite(n) ? n : 0; };
  const stamp = c => c.first('LAST-MODIFIED')?.value || c.first('DTSTAMP')?.value || '';
  const newer = (a, b) => !b || seq(a) > seq(b) || (seq(a) === seq(b) && stamp(a) >= stamp(b));
  const full = () => {
    if (out.length < LIMITS.out) return false;
    warnings.add(`víc než ${LIMITS.out} výskytů, zbytek se vynechal`);
    return true;
  };

  const noUid = new Map();
  for (const e of cal.children) {
    if (e.name !== 'VEVENT') continue;
    // Událost bez UID dostane vlastní stálý klíč, jinak by se všechny takové slily do jedné (tady i v modulu podle ID výskytu).
    let uid = e.first('UID')?.value;
    if (!uid) {
      const k = contentKey(e), n = (noUid.get(k) ?? 0) + 1;
      noUid.set(k, n);
      e.key = n > 1 ? `${k}-${n}` : k;
      uid = `\u0000${e.key}`;
    }
    const ridProp = e.first('RECURRENCE-ID'), rid = parseDt(ridProp);
    if (!rid) { if (newer(e, masters.get(uid))) masters.set(uid, e); continue; }
    if (ridProp.params.RANGE) warnings.add('RANGE=THISANDFUTURE není podporováno');
    if (!over.has(uid)) over.set(uid, new Map());
    const k = (rid.date ? 'd' : 't') + utcOf(rid), o = over.get(uid); // klíč v UTC: pásmo výjimky se smí lišit
    if (newer(e, o.get(k))) o.set(k, e);
  }

  // DTEND dává opakováním stejnou přesnou délku, DURATION nominální dny a přesné hodiny (RFC 5545, 3.3.6).
  // Strop LIMITS.spanDays platí pro součet, takže PT36H je 36 hodin, ne 24.
  const span = (e, s) => {
    const en = parseDt(e.first('DTEND')), du = parseDuration(e.first('DURATION')?.value);
    const cap = d => Math.min(LIMITS.spanDays, Math.max(0, d));
    if (s.date) return { days: en ? Math.max(1, cap(Math.round((en.L - s.L) / DAY))) : du ? Math.max(1, cap(du.days)) : 1, ms: 0 };
    if (en) return { days: 0, ms: Math.min(LIMITS.spanDays * DAY, Math.max(0, utcOf(en) - utcOf(s))) };
    if (!du || du.days < 0 || du.ms < 0) return { days: 0, ms: 0 };
    const days = cap(du.days);
    return { days, ms: Math.min(du.ms, (LIMITS.spanDays - days) * DAY) };
  };
  const emit = (e, s, L, u, sp, extra) => {
    if (full()) return;
    const rawUid = e.first('UID')?.value || '';
    const o = {
      uid: clip(rawUid, LIMITS.uid), summary: clip(e.text('SUMMARY'), LIMITS.summary), location: clip(e.text('LOCATION'), LIMITS.location),
      description: clip(e.text('DESCRIPTION'), LIMITS.description), status: clip(e.first('STATUS')?.value || 'CONFIRMED', 20).toUpperCase(),
      busy: e.first('TRANSP')?.value !== 'TRANSPARENT', ...extra,
    };
    if (!rawUid) o.key = e.key;
    if (mine.size) {
      const at = e.all('ATTENDEE').find(a => mine.has(a.value.replace(/^mailto:/i, '').toLowerCase()));
      if (at) o.partstat = clip(at.params.PARTSTAT || 'NEEDS-ACTION', 20).toUpperCase();
    }
    if (s.date) {
      const endL = L + sp.days * DAY;
      if (!okMs(L) || !okMs(endL)) return;
      Object.assign(o, { allDay: true, start: dstr(L), end: dstr(endL) }); // end je vylučující
      if (endL > dFrom && L < dTo) out.push(o);
      return;
    }
    const z = s.utc ? null : zone(s);
    const end = sp.days ? localToUtc(L + sp.days * DAY, z || 'UTC') + sp.ms : u + sp.ms;
    if (!okMs(u) || !okMs(end)) return;
    Object.assign(o, { allDay: false, start: iso(u), end: iso(end), tz: s.utc ? 'UTC' : typeof z === 'string' ? z : clip(String(s.tzid), 64) });
    if (Math.max(end, u + 1) > from && u < to) out.push(o);
  };

  for (const [uid, e] of masters) {
    const s = parseDt(e.first('DTSTART'));
    if (!s) { warnings.add('událost bez DTSTART'); continue; }
    if (e.first('STATUS')?.value === 'CANCELLED') continue;
    budget.startEvent();
    const ov = over.get(uid) || new Map(), sp = span(e, s), z = s.date || s.utc ? null : zone(s);
    const toUtc = L => (z ? localToUtc(L, z) : L);
    const pad = sp.days * DAY + sp.ms + 2 * DAY;
    const W = { from: from - pad, to: to + 2 * DAY, toUtc, dateOnly: s.date, budget };
    const Ls = new Set();
    const rules = e.all('RRULE');
    if (rules.length > LIMITS.rules) warnings.add('událost s příliš mnoha pravidly opakování, část se vynechala');
    if (!rules.length) Ls.add(s.L);
    for (const rr of rules.slice(0, LIMITS.rules)) {
      let x;
      try { x = expandRule(rr.value, s.L, W); } catch (err) {
        if (!(err instanceof IcalError)) throw err;
        x = { list: [s.L], unsupported: [], cut: true };
        if (budget.total < 0) warnings.add('kalendář je příliš složitý, část opakování se vynechala');
      }
      if (x.unsupported.length) warnings.add(`nepodporované pravidlo ${x.unsupported.join(',')}`);
      if (x.cut) warnings.add('opakování s příliš mnoha výskyty se zkrátilo');
      for (const L of x.list) Ls.add(L);
    }
    const exT = new Set(), exD = new Set(), extra = [];
    let dates = 0;
    for (const p of e.all('EXDATE')) for (const v of p.value.split(',')) {
      if (++dates > LIMITS.dates) break;
      const x = parseDt(p, v);
      if (x) (x.date ? exD : exT).add(x.date ? x.L : utcOf(x));
    }
    for (const p of e.all('RDATE')) for (const v of p.value.split(',')) {
      if (++dates > LIMITS.dates) break;
      const x = parseDt(p, v.split('/')[0]);
      if (x) extra.push(x);
    }
    if (dates > LIMITS.dates) warnings.add(TOO_MANY_DATES);
    const inst = [...Ls].map(L => ({ L, u: s.date ? L : toUtc(L) }));
    for (const x of extra) {
      const u = utcOf(x);
      inst.push({ L: s.date || !z ? x.L : u + (typeof z === 'string' ? offsetAt(u, z) : z.offsetAt(u)), u });
    }
    const seen = new Set();
    for (const { L, u } of inst) {
      if (seen.has(u) || exT.has(u) || exD.has(Math.floor(L / DAY) * DAY)) continue;
      seen.add(u);
      if (ov.has((s.date ? 'd' : 't') + u)) continue;
      emit(e, s, L, u, sp, rules.length || extra.length ? { recurrenceId: s.date ? dstr(L) : iso(u) } : {});
    }
  }
  // Výjimky, i osiřelé (pozvánka jen na jeden výskyt cizí řady), jsou samostatné výskyty.
  for (const [, m] of over) {
    for (const [k, e] of m) {
      if (e.first('STATUS')?.value === 'CANCELLED') continue;
      const s = parseDt(e.first('DTSTART'));
      if (!s) continue;
      const id = +k.slice(1);
      if (!okMs(id)) continue;
      emit(e, s, s.L, utcOf(s), span(e, s), { recurrenceId: k[0] === 'd' ? dstr(id) : iso(id), override: true });
    }
  }
  out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.summary < b.summary ? -1 : a.summary > b.summary ? 1 : 0));
  return { events: out, warnings: [...warnings], name: clip(cal.text('X-WR-CALNAME'), 200) };
}

/** Otisk obsahu bez řádků DTSTAMP (Google je přepisuje při každém stažení), aby šlo poznat, že se nic nezměnilo. */
export function contentHash(buf) {
  const h = createHash('sha256');
  const b = asBuffer(buf);
  let start = 0, skip = false;
  while (start < b.length) {
    let nl = b.indexOf(10, start);
    if (nl < 0) nl = b.length;
    const first = b[start];
    const folded = first === 32 || first === 9;
    if (!folded) skip = nl - start >= 7 && b.subarray(start, start + 7).toString('latin1').toUpperCase() === 'DTSTAMP' && (b[start + 7] === 58 || b[start + 7] === 59);
    if (!skip) h.update(b.subarray(start, Math.min(nl + 1, b.length)));
    start = nl + 1;
  }
  return h.digest('hex');
}

/** Začíná obsah jako kalendář iCal (po BOM a bílých znacích)? */
export function looksLikeIcs(buf) {
  const head = asBuffer(buf).subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  return /^BEGIN:VCALENDAR/i.test(head);
}

/** Celý rozbor v jednom volání: soubor → {events, warnings, name}. Pro worker i testy. */
export function parseCalendar(buf, { from, to, fromDay, toDay, me = [], defaultTz } = {}) {
  const warnings = new Set();
  const cal = parseIcs(buf, { me, warnings });
  if (!cal) throw new IcalError('NOT_ICS');
  return occurrences(cal, { from, to, fromDay, toDay, me, defaultTz, warnings });
}
