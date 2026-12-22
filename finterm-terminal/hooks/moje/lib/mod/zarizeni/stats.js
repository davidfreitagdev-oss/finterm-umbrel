// Statistika bez závislostí: kvantily, osobní normál, odchylky a porovnání dvou skupin dní
// (rozdíl mediánů, interval bootstrapem a permutační p se stálým semínkem, oprava Benjamini–Hochberg).
import { addDays } from '../../util.js';

/** Kvantil seřazeného pole s lineární interpolací (q v 0–1). */
export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i); const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

const sortNum = (a) => Float64Array.from(a).sort();
export const median = (a) => (a.length ? quantile(sortNum(a), 0.5) : null);

export const NORMAL_DAYS = 60;
export const NORMAL_MIN = 14;

/** Osobní normál: medián a rozpětí 10.–90. percentilu; null, když je méně než 14 dní dat. */
export function normalOf(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (v.length < NORMAL_MIN) return null;
  const s = sortNum(v);
  const r = (x) => Math.round(x * 100) / 100;
  return { median: r(quantile(s, 0.5)), lo: r(quantile(s, 0.1)), hi: r(quantile(s, 0.9)), n: v.length };
}

/** Metriky hlídané proti osobnímu normálu. Věty jsou neutrální, bez příčin a hodnocení. */
export const WATCHED = [
  { key: 'rhr', label: 'Klidový tep', unit: 'tepů/min', digits: 0, up: 'Klidový tep je druhý den vyšší než obvykle', down: 'Klidový tep je druhý den nižší než obvykle' },
  { key: 'hrv', label: 'Variabilita tepu (HRV)', unit: 'ms', digits: 0, up: 'Variabilita tepu (HRV) je druhý den vyšší než obvykle', down: 'Variabilita tepu (HRV) je druhý den nižší než obvykle' },
  { key: 'resp', label: 'Dechová frekvence', unit: 'dechů/min', digits: 1, up: 'Dechová frekvence je druhý den vyšší než obvykle', down: 'Dechová frekvence je druhý den nižší než obvykle' },
  { key: 'skinTempDelta', label: 'Teplota kůže v noci', unit: '°C', digits: 1, up: 'Teplota kůže v noci je druhý den vyšší než obvykle', down: 'Teplota kůže v noci je druhý den nižší než obvykle' },
];

/** Normál metriky z dní [od, do] (včetně). get(day) → hodnota|null. */
export function normalFor(get, from, to) {
  const values = [];
  for (let d = from; d <= to; d = addDays(d, 1)) { const v = get(d); if (v !== null && v !== undefined) values.push(v); }
  return normalOf(values);
}

/**
 * Odchylky: poslední den s hodnotou (nejvýš 2 dny starý) a den před ním jsou oba mimo rozpětí normálu
 * spočítaného z 60 dní před nimi, a to stejným směrem.
 * byDay: Map(den → denní záznam) ; today: den. → [{key, label, dir:'up'|'down', text, day, values, normal}]
 */
export function deviations(byDay, today) {
  const out = [];
  for (const m of WATCHED) {
    const get = (d) => { const v = byDay.get(d)?.[m.key]; return typeof v === 'number' ? v : null; };
    let day = null;
    for (let i = 0; i <= 2; i++) { const d = addDays(today, -i); if (get(d) !== null) { day = d; break; } }
    if (!day) continue;
    const prev = addDays(day, -1);
    if (get(prev) === null) continue;
    const normal = normalFor(get, addDays(day, -(NORMAL_DAYS + 1)), addDays(day, -2));
    if (!normal) continue;
    const dir = (v) => (v > normal.hi ? 'up' : v < normal.lo ? 'down' : null);
    const a = dir(get(prev)); const b = dir(get(day));
    if (a && a === b) out.push({ key: m.key, label: m.label, unit: m.unit, digits: m.digits, dir: a, text: m[a], day, values: [get(prev), get(day)], normal });
  }
  return out;
}

// ───────────── porovnání skupin ─────────────

/** Generátor pseudonáhodných čísel se semínkem (mulberry32): stejná data dají vždy stejný výsledek. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Semínko z textu (FNV-1a), aby výsledek dvojice nezávisel na pořadí ostatních. */
export function seedOf(text, base = 0x5eed) {
  let h = 0x811c9dc5 ^ base;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

function medianOf(buf, n) {
  const s = buf.subarray(0, n).sort();
  return n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/**
 * Rozdíl mediánů skupin a − b, 95% interval bootstrapem a oboustranné permutační p.
 * → {diff, ci:[lo, hi], p, medianA, medianB}
 */
export function compare(a, b, { seed = 1, boot = 1000, perm = 1000 } = {}) {
  const A = Float64Array.from(a); const B = Float64Array.from(b);
  const ma = medianOf(Float64Array.from(A), A.length); const mb = medianOf(Float64Array.from(B), B.length);
  const diff = ma - mb;
  const r = rng(seed);
  const ba = new Float64Array(A.length); const bb = new Float64Array(B.length);
  const diffs = new Float64Array(boot);
  for (let i = 0; i < boot; i++) {
    for (let j = 0; j < A.length; j++) ba[j] = A[Math.floor(r() * A.length)];
    for (let j = 0; j < B.length; j++) bb[j] = B[Math.floor(r() * B.length)];
    diffs[i] = medianOf(ba, A.length) - medianOf(bb, B.length);
  }
  diffs.sort();
  const all = Float64Array.from([...A, ...B]);
  const pa = new Float64Array(A.length); const pb = new Float64Array(B.length);
  let extreme = 0;
  for (let i = 0; i < perm; i++) {
    for (let j = all.length - 1; j > 0; j--) { const k = Math.floor(r() * (j + 1)); const t = all[j]; all[j] = all[k]; all[k] = t; }
    pa.set(all.subarray(0, A.length)); pb.set(all.subarray(A.length));
    if (Math.abs(medianOf(pa, A.length) - medianOf(pb, B.length)) >= Math.abs(diff) - 1e-12) extreme++;
  }
  return { diff, ci: [quantile(diffs, 0.025), quantile(diffs, 0.975)], p: (extreme + 1) / (perm + 1), medianA: ma, medianB: mb };
}

/** Benjamini–Hochberg: p hodnoty → q hodnoty ve stejném pořadí. */
export function bh(ps) {
  const n = ps.length;
  const order = ps.map((p, i) => [p, i]).sort((x, y) => x[0] - y[0]);
  const q = new Array(n);
  let min = 1;
  for (let k = n - 1; k >= 0; k--) {
    const [p, i] = order[k];
    min = Math.min(min, (p * n) / (k + 1));
    q[i] = min;
  }
  return q;
}
