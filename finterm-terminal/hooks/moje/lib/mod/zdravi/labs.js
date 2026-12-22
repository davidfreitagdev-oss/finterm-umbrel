// Laboratorní výsledky: rozpoznání analytu podle názvu a jednotky, převody jednotek, čtení hodnot a mezí.
// Nic se nehodnotí: „mimo mez“ je jen porovnání s mezí vytištěnou na zprávě.
import { normText } from '../../util.js';

/** Jednotka pro porovnání: µ ve všech podobách i z OCR („u“), bez mezer, bez ^ a *, čárka jako tečka. */
export function unitKey(u) {
  if (u === null || u === undefined) return '';
  return String(u).normalize('NFKC').toLowerCase().replace(/[µμ]/g, 'u').replace(/\s+/g, '').replace(/[\^*]/g, '').replace(/,/g, '.');
}

/** Název bez diakritiky a bez interpunkce; s `loose` i bez předpony systému (S_, B_, P_ …). */
export function nameKey(s, loose = true) {
  const t = normText(s);
  return (loose ? t.replace(/^(?:s|p|b|u|f|pt|se|pl|sp|bp|krev)[ _.:-]+(?=\S)/, '') : t).replace(/[^a-z0-9%]+/g, ' ').trim();
}

const SHORT = 2;

export function createLabIndex(analytes) {
  const exact = new Map(), loose = new Map(), byCode = new Map();
  const add = (map, key, a) => {
    if (!key) return;
    const list = map.get(key) ?? [];
    if (!list.includes(a)) list.push(a);
    map.set(key, list);
  };
  for (const a of analytes) {
    byCode.set(a.code, a);
    for (const x of [a.name, a.code, ...(a.aliases ?? [])]) {
      add(exact, nameKey(x, false), a);
      add(loose, nameKey(x), a);
    }
  }

  function pick(found, key, u) {
    if (!found?.length) return undefined;
    const fits = u ? found.filter(a => unitFits(a, u)) : [];
    if (fits.length === 1) return fits[0];
    if (fits.length > 1) return null;
    if (key.length <= SHORT) return null;
    return found.length === 1 ? found[0] : null;
  }

  /**
   * Analyt podle názvu a jednotky. Nejdřív přesný název i s předponou (U_Bílkovina ≠ S_Bílkovina), pak bez ní.
   * Krátké zkratky (K, P, Na) a stejné názvy podílu a počtu rozhoduje jednotka; nejednoznačné = null.
   */
  function match(name, unit) {
    const u = unitKey(unit);
    const full = nameKey(name, false);
    const key = nameKey(name);
    let hit = pick(exact.get(full), full, u);
    if (hit === undefined) hit = pick(loose.get(key), key, u) ?? null;
    // „Neutrofily“ v 10^9/l je absolutní počet, i když zpráva nepíše „abs“: jednotka rozhodne mezi příbuznými názvy
    if (key.length > SHORT && (!u || !hit || !unitFits(hit, u))) {
      const kin = new Set();
      for (const [k, list] of loose) if (k.startsWith(`${key} `)) for (const a of list) if (a !== hit && (!u || unitFits(a, u))) kin.add(a);
      if (!u && hit && [...kin].some(a => a.panel === hit.panel && unitKey(a.unit) !== unitKey(hit.unit))) return null;
      if (u && kin.size === 1) return [...kin][0];
    }
    return hit;
  }

  return { match, byCode: code => byCode.get(code) ?? null, all: analytes };
}

function unitFits(a, u) {
  if (unitKey(a.unit) === u) return true;
  if ((a.unitAliases ?? []).some(x => unitKey(x) === u)) return true;
  return (a.conversions ?? []).some(c => unitKey(c.from) === u);
}

const round = (v, d = 4) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

/**
 * Hodnota v základní jednotce analytu, nebo null, když převod neznáme. HbA1c v „%“ bez určení (DCCT nebo IFCC)
 * se záměrně nepřevádí: stejné číslo znamená u každé normy něco jiného.
 */
export function toCanonical(a, value, unit) {
  if (!a || value === null || value === undefined || !Number.isFinite(value)) return null;
  const u = unitKey(unit);
  if (!u) return null;
  if (unitKey(a.unit) === u || (a.unitAliases ?? []).some(x => unitKey(x) === u)) return round(value);
  const c = (a.conversions ?? []).find(x => unitKey(x.from) === u);
  return c ? round(value * c.factor + (c.offset ?? 0)) : null;
}

/** Orientační mez z přibalených dat pro pohlaví a věk; jen pro zobrazení s označením, nikdy pro hodnocení. */
export function orientRef(a, { sex = null, age = null } = {}) {
  if (!a?.ref?.length) return null;
  const hit = a.ref.find(r => (r.sex === '*' || !r.sex || (sex && r.sex === sex)) && !r.udal
    && (age === null || ((r.ageFrom ?? 0) <= age && (r.ageTo === null || r.ageTo === undefined || age < r.ageTo))));
  if (!hit || (hit.low === null && hit.high === null)) return null;
  return { lo: hit.low ?? null, hi: hit.high ?? null, source: hit.source ?? null };
}

const NUMBER = /^([+\-−]?)(\d{1,3}(?:[   ]\d{3})+|\d+)(?:[.,](\d+))?$/;

/** „6,1“ → 6.1; „<0,5“, „neg.“, „++“ zůstávají jako text a hodnota je null. */
export function parseLabValue(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? { value: input, valueText: null } : { value: null, valueText: null };
  const t = String(input ?? '').normalize('NFKC').trim();
  if (!t) return { value: null, valueText: null };
  const m = NUMBER.exec(t);
  if (m) return { value: Number(`${m[1] ? '-' : ''}${m[2].replace(/\D/g, '')}.${m[3] ?? '0'}`), valueText: null };
  return { value: null, valueText: t.slice(0, 200) };
}

// Číslo meze: se znaménkem a s mezerou mezi tisíci („-2,5“, „1 000“, „1 000,5“).
const N = '([+-]?(?:\\d{1,3}(?: \\d{3})+|\\d+)(?:[.,]\\d+)?)';
const num = s => Number(s.replace(/[ +]/g, '').replace(',', '.'));

/** Referenční rozmezí z textu zprávy: „3,9 - 5,6“, „3,9–5,6“, „(3,9;5,6)“, „< 5,0“, „do 5,0“, „> 90“, „-2,5 – 2,5“, „1 000–2 500“. */
export function parseRange(text) {
  if (typeof text !== 'string') return { lo: null, hi: null };
  const t = text.normalize('NFKC').replace(/[‐-―−]/g, '-').replace(/\s+/g, ' ').trim();
  let m = new RegExp(`^[([]?\\s*${N}\\s*(?:-|;|až|\\.\\.)\\s*${N}\\s*[)\\]]?$`, 'i').exec(t);
  if (m) return { lo: num(m[1]), hi: num(m[2]) };
  m = new RegExp(`^(?:<=?|≤|do|max\\.?)\\s*${N}$`, 'i').exec(t);
  if (m) return { lo: null, hi: num(m[1]) };
  m = new RegExp(`^(?:>=?|≥|nad|od|min\\.?)\\s*${N}$`, 'i').exec(t);
  if (m) return { lo: num(m[1]), hi: null };
  return { lo: null, hi: null };
}

/** Je hodnota mimo mez vytištěnou na zprávě? null = nejde říct (chybí hodnota nebo mez). */
export function outOfRange({ value, lo, hi }) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if ((lo === null || lo === undefined) && (hi === null || hi === undefined)) return null;
  return (Number.isFinite(lo) && value < lo) || (Number.isFinite(hi) && value > hi);
}

/** Klíč skupiny výsledků: kód analytu, jinak název. */
export const seriesKey = rec => (rec.code ? rec.code : `n-${nameKey(rec.name).replace(/%/g, ' pct ').trim().replace(/\s+/g, '-').slice(0, 80) || 'bez-nazvu'}`);

/** Hodnota je mimo fyzikálně možný rozsah analytu (nejspíš ztracená desetinná čárka). Jen pro upozornění při zápisu. */
export function implausible(a, value, unit) {
  if (!a?.plausible || value === null) return false;
  const v = toCanonical(a, value, unit);
  if (v === null) return false;
  return v < a.plausible[0] || v > a.plausible[1];
}
