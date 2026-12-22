// Souvislosti: metrika zařízení × faktor (den v týdnu, čas usnutí, kroky předchozí den, deník, léky, nemoci, cesty).
// Výsledky se počítají při každém dotazu a nikam se neukládají; faktory ze zdravotních dat jsou jen v paměti.
import { addDays, cleanText, localDay } from '../../util.js';
import { bh, compare, median, seedOf } from './stats.js';
import { wallMinutes } from './days.js';

export const MIN_DAYS = 10;
export const WINDOW_DAYS = 180;
export const Q_LIMIT = 0.1;
export const NOTE = 'Souvislost neznamená příčinu.';

/** Metriky a nejmenší rozdíl, který má v běžném životě smysl. */
export const METRICS = [
  { key: 'sleepMin', label: 'Délka spánku', unit: 'min', min: 20, digits: 0 },
  { key: 'deepMin', label: 'Hluboký spánek', unit: 'min', min: 10, digits: 0 },
  { key: 'rhr', label: 'Klidový tep', unit: 'tepů/min', min: 2, digits: 1 },
  { key: 'hrv', label: 'Variabilita tepu (HRV)', unit: 'ms', min: 5, digits: 1 },
  { key: 'resp', label: 'Dechová frekvence', unit: 'dechů/min', min: 0.5, digits: 1 },
  { key: 'steps', label: 'Kroky', unit: 'kroků', min: 1000, digits: 0 },
];

const WEEKDAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' });
const isWeekend = (day) => ['Sat', 'Sun'].includes(WEEKDAY.format(Date.parse(`${day}T12:00:00Z`)));
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const label = (s, max = 60) => cleanText(String(s)).replace(/\s+/g, ' ').trim().slice(0, max);

/** Den záznamu z polí, která moduly běžně používají. */
function dayOf(r) {
  for (const k of ['date', 'day']) if (isDay(r?.[k])) return r[k];
  for (const k of ['at', 'createdAt']) if (r?.[k]) return localDay(r[k]);
  return null;
}

function eachDay(from, to, fn) { for (let d = from; d <= to; d = addDays(d, 1)) fn(d); }

/**
 * Faktory: {id, label, yes, no, private, kind, true:Set(dnů), known:Set(dnů)|null (null = všechny dny okna)}.
 * days = seznam dní okna, byDay = Map(den → denní záznam), extra = {diary, meds, events, trips, tripItems} (může chybět).
 */
export function factors(days, byDay, extra = {}) {
  const from = days[0]; const to = days.at(-1);
  const out = [];
  out.push({ id: 'vikend', label: 'Víkend', yes: 'o víkendu', no: 'v pracovní dny', kind: 'den', true: new Set(days.filter(isWeekend)), known: null });

  // usnutí: minuty od 18:00, aby půlnoc nedělila večer a noc
  const start = new Map();
  for (const d of days) {
    const s = byDay.get(d)?.sleepStart;
    if (s) start.set(d, (wallMinutes(Date.parse(s)) + 360) % 1440);
  }
  if (start.size >= 2 * MIN_DAYS) {
    const mid = median([...start.values()]);
    out.push({ id: 'usnuti', label: 'Pozdní usnutí', yes: 'po pozdějším usnutí', no: 'po dřívějším usnutí', kind: 'spanek', true: new Set([...start].filter(([, v]) => v > mid).map(([d]) => d)), known: new Set(start.keys()), skip: ['sleepMin'] });
  }

  const prevSteps = new Map();
  for (const d of days) { const v = byDay.get(addDays(d, -1))?.steps; if (typeof v === 'number' && byDay.get(addDays(d, -1))?.stepsFull !== false) prevSteps.set(d, v); }
  if (prevSteps.size >= 2 * MIN_DAYS) {
    const mid = median([...prevSteps.values()]);
    out.push({ id: 'kroky-vcera', label: 'Hodně kroků předchozí den', yes: 'po dni s více kroky', no: 'po dni s méně kroky', kind: 'pohyb', true: new Set([...prevSteps].filter(([, v]) => v > mid).map(([d]) => d)), known: new Set(prevSteps.keys()), skip: ['steps'] });
  }

  // deník: bez zápisu se neví, zda štítek platil; počítají se jen dny se zápisem
  if (Array.isArray(extra.diary)) {
    const written = new Set();
    const tags = new Map();
    for (const r of extra.diary) {
      const d = dayOf(r);
      if (!d || d < from || d > to) continue;
      written.add(d);
      const names = [
        ...(Array.isArray(r.tags) ? r.tags : []),
        ...(Array.isArray(r.symptoms) ? r.symptoms.map((s) => (typeof s === 'string' ? s : s?.name ?? s?.label ?? null)) : []),
      ].filter((x) => typeof x === 'string' && x.trim()).map((x) => label(x, 40));
      for (const n of names) { const k = n.toLowerCase(); if (!tags.has(k)) tags.set(k, { name: n, days: new Set() }); tags.get(k).days.add(d); }
    }
    for (const [k, t] of [...tags].slice(0, 40)) {
      out.push({ id: `denik:${k}`, label: `Deník: ${t.name}`, yes: `ve dnech se záznamem „${t.name}“`, no: 'v ostatních dnech se zápisem v deníku', kind: 'denik', private: true, true: t.days, known: written });
    }
  }

  const ranges = (list, fromOf, toOf) => {
    const set = new Set();
    for (const r of list) {
      const a = fromOf(r); const b = toOf(r) ?? a;
      if (!isDay(a)) continue;
      eachDay(a < from ? from : a, isDay(b) && b < to ? b : to, (d) => set.add(d));
    }
    return set;
  };

  if (Array.isArray(extra.meds)) {
    const byName = new Map();
    for (const m of extra.meds) {
      if (typeof m?.name !== 'string' || !isDay(m.since)) continue;
      const k = label(m.name).toLowerCase();
      if (!byName.has(k)) byName.set(k, { name: label(m.name), list: [] });
      byName.get(k).list.push(m);
    }
    for (const [k, m] of [...byName].slice(0, 20)) {
      out.push({ id: `lek:${k}`, label: `Lék: ${m.name}`, yes: `v období užívání (${m.name})`, no: 'mimo toto období', kind: 'lek', private: true, true: ranges(m.list, (r) => r.since, (r) => (isDay(r.until) ? r.until : to)), known: null });
    }
  }

  if (Array.isArray(extra.events)) {
    const ill = extra.events.filter((e) => e?.type === 'nemoc' && isDay(e.date));
    if (ill.length) out.push({ id: 'nemoc', label: 'Nemoc', yes: 've dnech nemoci', no: 'v ostatních dnech', kind: 'nemoc', private: true, true: ranges(ill, (r) => r.date, (r) => (isDay(r.endDate) ? r.endDate : r.date)), known: null });
  }

  const trips = [];
  for (const t of Array.isArray(extra.trips) ? extra.trips : []) if (isDay(t?.from)) trips.push({ from: t.from, to: isDay(t.to) ? t.to : t.from });
  if (!trips.length) {
    for (const i of Array.isArray(extra.tripItems) ? extra.tripItems : []) {
      if (i?.state !== 'potvrzeno') continue;
      const a = String(i.start?.local ?? '').slice(0, 10); const b = String(i.end?.local ?? i.start?.local ?? '').slice(0, 10);
      if (isDay(a)) trips.push({ from: a, to: isDay(b) && b >= a ? b : a });
    }
  }
  if (trips.length) out.push({ id: 'cesta', label: 'Na cestách', yes: 've dnech na cestách', no: 'doma', kind: 'cesta', true: ranges(trips, (r) => r.from, (r) => r.to), known: null });
  return out;
}

const tick = () => new Promise((r) => { setImmediate(r); });

/**
 * Všechny dvojice metrika × faktor s aspoň 10 dny v každé skupině, oprava BH přes všechny testované dvojice.
 * Vrací jen q < 0,1 a věcně nezanedbatelný rozdíl. Kroky dneška se nepočítají (den ještě běží).
 */
export async function analyze(byDay, facs, { from, to, today, boot = 1000, perm = 1000, signal } = {}) {
  const tested = [];
  for (const m of METRICS) {
    const values = new Map();
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const r = byDay.get(d);
      const v = r?.[m.key];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      if (m.key === 'steps' && (d === today || r.stepsFull === false)) continue;
      values.set(d, v);
    }
    for (const f of facs) {
      if (f.skip?.includes(m.key)) continue;
      const a = []; const b = [];
      for (const [d, v] of values) {
        if (f.known && !f.known.has(d)) continue;
        (f.true.has(d) ? a : b).push(v);
      }
      if (a.length < MIN_DAYS || b.length < MIN_DAYS) continue;
      if (signal?.aborted) throw Object.assign(new Error('Přerušeno'), { code: 'ABORTED' });
      await tick();
      const r = compare(a, b, { seed: seedOf(`${m.key}|${f.id}`), boot, perm });
      tested.push({ m, f, nA: a.length, nB: b.length, ...r });
    }
  }
  const q = bh(tested.map((t) => t.p));
  const round = (v, n) => Math.round(v * 10 ** n) / 10 ** n;
  const items = tested.map((t, i) => ({ ...t, q: q[i] }))
    .filter((t) => t.q < Q_LIMIT && Math.abs(t.diff) >= t.m.min)
    .sort((x, y) => x.q - y.q || Math.abs(y.diff) - Math.abs(x.diff))
    .map((t) => ({
      metric: t.m.key, metricLabel: t.m.label, unit: t.m.unit,
      factor: t.f.id, factorLabel: t.f.label, kind: t.f.kind, yes: t.f.yes, no: t.f.no, private: !!t.f.private,
      nA: t.nA, nB: t.nB, medianA: round(t.medianA, t.m.digits), medianB: round(t.medianB, t.m.digits),
      diff: round(t.diff, t.m.digits), ci: t.ci.map((x) => round(x, t.m.digits)), p: round(t.p, 4), q: round(t.q, 4),
    }));
  return { tested: tested.length, items };
}
