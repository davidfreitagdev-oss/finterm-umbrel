// Denní záznam zařízení: vrstvy podle zdroje (ručně, Google, telefon) a z nich sloučené hodnoty.
// Přednost na den a skupinu metrik: ručně > google > telefon. Hodnoty se přes zdroje nikdy nesčítají ani nemíchají
// uvnitř jedné skupiny (spánek, tep, tlak), aby začátek spánku z jednoho zdroje nestál vedle délky z druhého.
import { TZ } from '../../util.js';

export const SOURCES = ['rucne', 'google', 'telefon'];

/** Skupina → pole; první pole rozhoduje, zda zdroj má pro den hodnotu. */
export const GROUPS = {
  steps: ['steps', 'stepsFull'],
  distanceM: ['distanceM'],
  kcal: ['kcal', 'kcalEstimate'],
  activeKcal: ['activeKcal'],
  azm: ['azm'],
  hr: ['hrAvg', 'hrMin', 'hrMax'],
  rhr: ['rhr'],
  hrv: ['hrv'],
  spo2: ['spo2Avg', 'spo2Min'],
  resp: ['resp'],
  skinTempDelta: ['skinTempDelta'],
  vo2max: ['vo2max'],
  weight: ['weight'],
  bodyFat: ['bodyFat'],
  bodyTemp: ['bodyTemp'],
  bp: ['bpSys', 'bpDia'],
  sleep: ['sleepMin', 'inBedMin', 'sleepStart', 'sleepEnd', 'deepMin', 'remMin', 'lightMin', 'awakeMin'],
};
export const FIELDS = Object.values(GROUPS).flat();
const TEXT_FIELDS = new Set(['sleepStart', 'sleepEnd']);
const BOOL_FIELDS = new Set(['stepsFull', 'kcalEstimate']);

const LAYER = { type: ['object', 'null'], additionalProperties: { type: ['number', 'string', 'boolean', 'null'], maxLength: 40 } };
export const DAILY_SCHEMA = {
  type: 'object',
  properties: {
    day: { type: 'string', format: 'date' },
    ...Object.fromEntries(FIELDS.map((f) => [f, TEXT_FIELDS.has(f) ? { type: ['string', 'null'], format: 'datetime' } : BOOL_FIELDS.has(f) ? { type: ['boolean', 'null'] } : { type: ['number', 'null'] }])),
    src: { type: 'object', additionalProperties: { type: 'string', enum: SOURCES } },
    layers: { type: 'object', properties: Object.fromEntries(SOURCES.map((s) => [s, LAYER])) },
  },
  required: ['day', 'src', 'layers'],
};

const has = (v) => v !== null && v !== undefined;

/** Sloučí vrstvy do polí záznamu. Vrací nový záznam (vrstvy beze změny). */
export function merge(rec) {
  const out = { id: rec.id ?? rec.day, day: rec.day, src: {}, layers: {} };
  for (const s of SOURCES) if (rec.layers?.[s]) out.layers[s] = rec.layers[s];
  for (const [g, fields] of Object.entries(GROUPS)) {
    const from = SOURCES.find((s) => has(out.layers[s]?.[fields[0]]));
    for (const f of fields) out[f] = from ? (out.layers[from][f] ?? null) : null;
    if (from) out.src[g] = from;
  }
  return out;
}

/** Vrstva jen se známými poli; čísla zaokrouhlená, aby se nepsaly změny v šumu desetinných míst. */
export function cleanLayer(layer) {
  if (!layer) return null;
  const out = {};
  for (const f of FIELDS) {
    if (!(f in layer)) continue;
    const v = layer[f];
    if (v === null || v === undefined) out[f] = null;
    else if (TEXT_FIELDS.has(f)) out[f] = typeof v === 'string' ? v : null;
    else if (BOOL_FIELDS.has(f)) out[f] = typeof v === 'boolean' ? v : null;
    else out[f] = typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
  }
  return Object.values(out).some(has) ? out : null;
}

export const hasValues = (rec) => SOURCES.some((s) => rec.layers?.[s] && Object.values(rec.layers[s]).some(has));

const wall = new Map();
function wallFormat(tz) {
  let f = wall.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); wall.set(tz, f); }
  return f;
}
/** Minuty od místní půlnoci (podle hodin na zdi, ne podle uplynulého času). */
export function wallMinutes(ts, tz = TZ) {
  const p = Object.fromEntries(wallFormat(tz).formatToParts(ts).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return p.hour * 60 + p.minute;
}

/** Den z času a posunu, jak ho hlásí Google („3600s“); bez posunu podle zóny aplikace. */
export function civilDay(isoTime, offset, fallback) {
  const t = Date.parse(isoTime);
  if (!Number.isFinite(t)) return null;
  const m = /^(-?\d{1,6})s$/.exec(String(offset ?? ''));
  if (!m) return fallback(t);
  return new Date(t + Number(m[1]) * 1000).toISOString().slice(0, 10);
}

/** Pětiminutové průměry tepu do 288 hodnot podle času na zdi. */
export function slots(points, tz = TZ) {
  const sum = new Array(288).fill(0); const cnt = new Array(288).fill(0);
  for (const [ts, v] of points) {
    if (!Number.isFinite(v)) continue;
    const i = Math.floor(wallMinutes(ts, tz) / 5);
    sum[i] += v; cnt[i]++;
  }
  return cnt.some(Boolean) ? sum.map((s, i) => (cnt[i] ? Math.round((s / cnt[i]) * 10) / 10 : null)) : null;
}
