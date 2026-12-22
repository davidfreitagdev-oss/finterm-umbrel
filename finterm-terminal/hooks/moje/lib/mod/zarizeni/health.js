// Čtení z Google Health API (v4) přes ctx.api.google.request: denní součty, denní hodnoty, spánek, cvičení a tep po 5 min.
// Jen čtení; POST se používá výhradně pro součty (rollUp, dailyRollUp), jinak to google.request ani nepustí.
import { TZ, addDays, cleanText, dayStart, diffDays, localDay } from '../../util.js';
import { civilDay, slots } from './days.js';

export const BASE = 'https://health.googleapis.com/v4/users/me';
const MAX_PAGES = 40;

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const r1 = (v, n = 1) => (v === null ? null : Math.round(v * 10 ** n) / 10 ** n);
const ymd = (day) => { const [year, month, d] = day.split('-').map(Number); return { year, month, day: d }; };
const dateOf = (d) => (d && Number.isInteger(d.year) && Number.isInteger(d.month) && Number.isInteger(d.day)
  ? `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}` : null);
const lastSegment = (name) => (typeof name === 'string' ? (name.split('/').pop() ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 100) : '') || null;

/** Součty po místních dnech. maxDays = nejdelší rozsah jednoho dotazu podle dokumentace. */
export const ROLLUPS = {
  steps: { group: 'steps', maxDays: 90, read: (p) => ({ steps: num(p.steps?.countSum) }) },
  distance: { group: 'distanceM', maxDays: 90, read: (p) => { const mm = num(p.distance?.millimetersSum); return { distanceM: mm === null ? null : Math.round(mm / 1000) }; } },
  'total-calories': { group: 'kcal', maxDays: 14, read: (p) => ({ kcal: r1(num(p.totalCalories?.kcalSum), 0), kcalEstimate: null }) },
  'active-energy-burned': { group: 'activeKcal', maxDays: 90, read: (p) => ({ activeKcal: r1(num(p.activeEnergyBurned?.kcalSum), 0) }) },
  // minuty v zóně: spalování tuků se počítá jednou, kardio a vrchol dvakrát (jako aplikace Google Health)
  'active-zone-minutes': {
    group: 'azm', maxDays: 90,
    read: (p) => {
      const z = p.activeZoneMinutes;
      if (!z) return { azm: null };
      return { azm: (num(z.sumInFatBurnHeartZone) ?? 0) + 2 * ((num(z.sumInCardioHeartZone) ?? 0) + (num(z.sumInPeakHeartZone) ?? 0)) };
    },
  },
  'heart-rate': { group: 'hr', maxDays: 14, read: (p) => ({ hrAvg: r1(num(p.heartRate?.beatsPerMinuteAvg)), hrMin: num(p.heartRate?.beatsPerMinuteMin), hrMax: num(p.heartRate?.beatsPerMinuteMax) }) },
};

/** Denní hodnoty (metoda list, filtr podle data). */
export const DAILY = {
  'daily-resting-heart-rate': { group: 'rhr', filter: 'daily_resting_heart_rate', field: 'dailyRestingHeartRate', read: (o) => ({ rhr: num(o.beatsPerMinute) }) },
  'daily-heart-rate-variability': { group: 'hrv', filter: 'daily_heart_rate_variability', field: 'dailyHeartRateVariability', read: (o) => ({ hrv: r1(num(o.averageHeartRateVariabilityMilliseconds)) }) },
  'daily-oxygen-saturation': { group: 'spo2', filter: 'daily_oxygen_saturation', field: 'dailyOxygenSaturation', read: (o) => ({ spo2Avg: r1(num(o.averagePercentage)), spo2Min: r1(num(o.lowerBoundPercentage)) }) },
  'daily-respiratory-rate': { group: 'resp', filter: 'daily_respiratory_rate', field: 'dailyRespiratoryRate', read: (o) => ({ resp: r1(num(o.breathsPerMinute)) }) },
  // zobrazuje se rozdíl noci proti základu, ne absolutní teplota
  'daily-sleep-temperature-derivations': {
    group: 'skinTempDelta', filter: 'daily_sleep_temperature_derivations', field: 'dailySleepTemperatureDerivations',
    read: (o) => { const a = num(o.nightlyTemperatureCelsius); const b = num(o.baselineTemperatureCelsius); return { skinTempDelta: a === null || b === null ? null : r1(a - b, 2) }; },
  },
  'daily-vo2-max': { group: 'vo2max', filter: 'daily_vo2_max', field: 'dailyVo2Max', read: (o) => ({ vo2max: r1(num(o.vo2Max)) }) },
};

/** Chyba, kvůli které nemá smysl pokračovat (účet nepropojený, odpojeno, přechodný výpadek…). */
export class SyncStop extends Error {
  constructor(code, message) { super(message); this.name = 'SyncStop'; this.code = code; }
}

const NOT_LINKED = /ACCOUNT_NOT_LINKED/;

async function read(call, url, opts) {
  const res = await call(url, opts);
  let body = null;
  try { body = JSON.parse(res.body.toString('utf8')); } catch { body = null; }
  if (res.ok) return body ?? {};
  if (NOT_LINKED.test(JSON.stringify(body?.error ?? ''))) throw new SyncStop('ACCOUNT_NOT_LINKED', 'Účet Google není propojený s aplikací Google Health.');
  // jiný stav (chybějící oprávnění, typ dat, který zařízení nemá): skupina se přeskočí a stará data zůstanou
  return null;
}

async function pages(call, url, query, opts, take) {
  let pageToken = '';
  for (let i = 0; i < MAX_PAGES; i++) {
    const q = { ...query, ...(pageToken ? { pageToken } : {}) };
    const j = await read(call, url, { ...opts, query: q });
    if (j === null) return false;
    take(j);
    pageToken = typeof j.nextPageToken === 'string' ? j.nextPageToken : '';
    if (!pageToken) return true;
  }
  return true;
}

async function postPages(call, url, body, opts, take) {
  let pageToken = '';
  for (let i = 0; i < MAX_PAGES; i++) {
    const j = await read(call, url, { ...opts, method: 'POST', body: { ...body, ...(pageToken ? { pageToken } : {}) } });
    if (j === null) return false;
    take(j);
    pageToken = typeof j.nextPageToken === 'string' ? j.nextPageToken : '';
    if (!pageToken) return true;
  }
  return true;
}

/** Rozdělí [from, to] na úseky nejvýš po n dnech. */
export function windows(from, to, n) {
  const out = [];
  for (let a = from; a <= to; a = addDays(a, n)) {
    const b = addDays(a, n - 1);
    out.push([a, b < to ? b : to]);
  }
  return out;
}

const filterRange = (field, from, to) => `${field} >= "${from}" AND ${field} < "${addDays(to, 1)}"`;

function parseSleep(p, tz) {
  const s = p?.sleep;
  const start = Date.parse(s?.interval?.startTime);
  const end = Date.parse(s?.interval?.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 86_400_000) return null;
  const minutes = (type) => num((s.summary?.stagesSummary ?? []).find?.((x) => x?.type === type)?.minutes);
  const classic = s.type === 'CLASSIC';
  const stages = (Array.isArray(s.stages) ? s.stages : []).slice(0, 1000).map((x) => {
    const a = Date.parse(x?.startTime); const b = Date.parse(x?.endTime);
    const t = { LIGHT: 'light', DEEP: 'deep', REM: 'rem', AWAKE: 'awake', ASLEEP: 'asleep', RESTLESS: 'awake' }[x?.type] ?? 'unknown';
    return Number.isFinite(a) && Number.isFinite(b) && b > a ? [a, b, t] : null;
  }).filter(Boolean);
  return {
    extId: lastSegment(p.dataPointName ?? p.name),
    day: civilDay(s.interval.endTime, s.interval.endUtcOffset, (t) => localDay(t, tz)),
    start, end,
    main: s.metadata?.mainSleep === true,
    processed: s.metadata?.processed !== false,
    sleepMin: num(s.summary?.minutesAsleep),
    inBedMin: num(s.summary?.minutesInSleepPeriod) ?? Math.round((end - start) / 60_000),
    awakeMin: num(s.summary?.minutesAwake) ?? minutes('AWAKE'),
    deepMin: classic ? null : minutes('DEEP'),
    remMin: classic ? null : minutes('REM'),
    lightMin: classic ? null : minutes('LIGHT'),
    stages,
  };
}

function parseExercise(p, tz) {
  const x = p?.exercise;
  const start = Date.parse(x?.interval?.startTime);
  const end = Date.parse(x?.interval?.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const m = x.metricsSummary ?? {};
  const active = /^(\d+(?:\.\d+)?)s$/.exec(String(x.activeDuration ?? ''));
  const dist = num(m.distanceMillimeters);
  return {
    extId: lastSegment(p.dataPointName ?? p.name),
    day: civilDay(x.interval.startTime, x.interval.startUtcOffset, (t) => localDay(t, tz)),
    start, end,
    minutes: active ? Math.round(Number(active[1]) / 6) / 10 : Math.round((end - start) / 6000) / 10,
    type: typeof x.exerciseType === 'string' ? cleanText(x.exerciseType).slice(0, 40) : null,
    title: typeof x.displayName === 'string' ? cleanText(x.displayName).slice(0, 120) : null,
    distanceM: dist === null ? null : Math.round(dist / 1000),
    steps: num(m.steps), kcal: r1(num(m.caloriesKcal), 0), hrAvg: num(m.averageHeartRateBeatsPerMinute), azm: num(m.activeZoneMinutes),
  };
}

/** Hlavní noc dne: příznak mainSleep, jinak nejdelší. */
export function mainSleep(list) {
  return list.find((s) => s.main) ?? [...list].sort((a, b) => (b.end - b.start) - (a.end - a.start))[0] ?? null;
}

/**
 * Stáhne dny [from, to]. Vrací {layers: Map(den → pole vrstvy google), groups: skupiny, které se načetly,
 * sleeps, workouts (null = nenačteno), hr: Map(den → 288 hodnot)}.
 * call(url, opts) = google.request('health', …). Výjimka GoogleError/SyncStop sync ukončí.
 */
export async function fetchRange(call, from, to, { tz = TZ, now = Date.now(), signal, hrDays = [], onStep } = {}) {
  const layers = new Map();
  const groups = new Set();
  const layer = (day) => { if (!layers.has(day)) layers.set(day, {}); return layers.get(day); };
  const opts = { signal };
  const step = () => { if (signal?.aborted) throw new SyncStop('ABORTED', 'Přerušeno.'); onStep?.(); };

  for (const [type, def] of Object.entries(ROLLUPS)) {
    let ok = true;
    for (const [a, b] of windows(from, to, def.maxDays)) {
      step();
      const n = diffDays(a, b) + 1;
      ok = await postPages(call, `${BASE}/dataTypes/${type}/dataPoints:dailyRollUp`, { range: { start: { date: ymd(a) }, end: { date: ymd(addDays(b, 1)) } }, windowSizeDays: 1, pageSize: n }, opts, (j) => {
        for (const p of Array.isArray(j.rollupDataPoints) ? j.rollupDataPoints : []) {
          const day = dateOf(p?.civilStartTime?.date);
          if (day && day >= from && day <= to) Object.assign(layer(day), def.read(p));
        }
      }) && ok;
      if (!ok) break;
    }
    if (ok) groups.add(def.group);
  }

  for (const [type, def] of Object.entries(DAILY)) {
    step();
    const ok = await pages(call, `${BASE}/dataTypes/${type}/dataPoints`, { pageSize: 1000, filter: filterRange(`${def.filter}.date`, from, to) }, opts, (j) => {
      for (const p of Array.isArray(j.dataPoints) ? j.dataPoints : []) {
        const o = p?.[def.field];
        const day = dateOf(o?.date);
        if (day && day >= from && day <= to) Object.assign(layer(day), def.read(o));
      }
    });
    if (ok) groups.add(def.group);
  }

  step();
  const weights = new Map();
  if (await pages(call, `${BASE}/dataTypes/weight/dataPoints`, { pageSize: 1000, filter: filterRange('weight.sample_time.civil_time', from, to) }, opts, (j) => {
    for (const p of Array.isArray(j.dataPoints) ? j.dataPoints : []) {
      const w = p?.weight;
      const g = num(w?.weightGrams);
      const at = Date.parse(w?.sampleTime?.physicalTime);
      if (g === null || !Number.isFinite(at) || g < 1000 || g > 500_000) continue;
      const day = civilDay(w.sampleTime.physicalTime, w.sampleTime.utcOffset, (t) => localDay(t, tz));
      if (day && day >= from && day <= to && (!weights.has(day) || weights.get(day).at <= at)) weights.set(day, { at, kg: r1(g / 1000, 2) });
    }
  })) {
    groups.add('weight');
    for (const [day, w] of weights) layer(day).weight = w.kg;
  }

  // spánek: filtr jen podle konce (podle začátku Google nedovolí); noc patří dni probuzení
  step();
  let sleeps = [];
  const sleepOk = await pages(call, `${BASE}/dataTypes/sleep/dataPoints:reconcile`, { pageSize: 25, filter: filterRange('sleep.interval.civil_end_time', from, to) }, opts, (j) => {
    for (const p of Array.isArray(j.dataPoints) ? j.dataPoints : []) { const s = parseSleep(p, tz); if (s?.extId && s.day >= from && s.day <= to) sleeps.push(s); }
  });
  if (sleepOk) {
    groups.add('sleep');
    const byDay = new Map();
    for (const s of sleeps) { if (!byDay.has(s.day)) byDay.set(s.day, []); byDay.get(s.day).push(s); }
    for (const [day, list] of byDay) {
      const m = mainSleep(list);
      for (const s of list) s.main = s === m;
      Object.assign(layer(day), {
        sleepMin: m.sleepMin, inBedMin: m.inBedMin, sleepStart: new Date(m.start).toISOString(), sleepEnd: new Date(m.end).toISOString(),
        deepMin: m.deepMin, remMin: m.remMin, lightMin: m.lightMin, awakeMin: m.awakeMin,
      });
    }
  } else sleeps = null;

  step();
  let workouts = [];
  const exOk = await pages(call, `${BASE}/dataTypes/exercise/dataPoints:reconcile`, { pageSize: 25, filter: filterRange('exercise.interval.civil_start_time', from, to) }, opts, (j) => {
    for (const p of Array.isArray(j.dataPoints) ? j.dataPoints : []) { const x = parseExercise(p, tz); if (x?.extId && x.day >= from && x.day <= to) workouts.push(x); }
  });
  if (!exOk) workouts = null;

  const hr = new Map();
  for (const day of hrDays) {
    step();
    const start = dayStart(day, tz);
    const end = Math.min(now, dayStart(addDays(day, 1), tz));
    if (end <= start) continue;
    const points = [];
    const ok = await postPages(call, `${BASE}/dataTypes/heart-rate/dataPoints:rollUp`, { range: { startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() }, windowSize: '300s', pageSize: 300 }, opts, (j) => {
      for (const p of Array.isArray(j.rollupDataPoints) ? j.rollupDataPoints : []) {
        const t = Date.parse(p?.startTime); const v = num(p?.heartRate?.beatsPerMinuteAvg);
        if (Number.isFinite(t) && v !== null && v >= 25 && v <= 250) points.push([t, v]);
      }
    });
    if (ok) hr.set(day, slots(points, tz));
  }

  // skupina se načetla, ale pro den nic nevrátila = náramek nebyl nošený; den dostane prázdné hodnoty, ne nulu
  return { layers, groups, sleeps, workouts, hr };
}

/** Zařízení a poslední synchronizace náramku s cloudem. null = nelze zjistit (chybí oprávnění). */
export async function pairedDevices(call, { signal } = {}) {
  const j = await read(call, `${BASE}/pairedDevices`, { signal });
  if (j === null) return null;
  const list = (Array.isArray(j.pairedDevices) ? j.pairedDevices : []).slice(0, 10).map((d) => ({
    type: typeof d?.deviceType === 'string' ? cleanText(d.deviceType).slice(0, 30) : null,
    version: typeof d?.deviceVersion === 'string' ? cleanText(d.deviceVersion).slice(0, 60) : null,
    battery: Number.isInteger(d?.batteryLevel) && d.batteryLevel >= 0 && d.batteryLevel <= 100 ? d.batteryLevel : null,
    batteryStatus: typeof d?.batteryStatus === 'string' ? cleanText(d.batteryStatus).slice(0, 20) : null,
    lastSyncTime: Number.isFinite(Date.parse(d?.lastSyncTime)) ? new Date(Date.parse(d.lastSyncTime)).toISOString() : null,
  }));
  const last = list.map((d) => d.lastSyncTime).filter(Boolean).sort().at(-1) ?? null;
  return { devices: list, lastSyncTime: last };
}
