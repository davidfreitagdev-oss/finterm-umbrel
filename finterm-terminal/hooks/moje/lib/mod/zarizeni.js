// Zařízení: denní údaje z náramku (Google Health API), záložní příjem z telefonu (HC Webhook → POST /ingest/hc)
// a ruční měření. Vše v části ops. Přednost zdrojů na den a skupinu metrik: ručně > google > telefon, bez sčítání.
// Osobní normál a neutrální upozornění na odchylku; souvislosti se počítají jen na vyžádání a neukládají se.
import { randomBytes } from 'node:crypto';
import { HttpError, LockedError, addDays, cleanText, diffDays, isDay, localDay, safeEqual, sha256hex, sleep } from '../util.js';
import { validate } from '../schema.js';
import * as hc from './zarizeni/hc.js';
import { DAILY_SCHEMA, GROUPS, cleanLayer, hasValues, merge, slots } from './zarizeni/days.js';
import { SyncStop, fetchRange, pairedDevices, windows } from './zarizeni/health.js';
import { NORMAL_DAYS, WATCHED, deviations, normalFor } from './zarizeni/stats.js';
import { MIN_DAYS, NOTE, WINDOW_DAYS, analyze, factors } from './zarizeni/souvislosti.js';

const TZ = 'Europe/Prague';
const INGEST_PATH = '/ingest/hc';
const INGEST_LIMIT = 16 * 1024 * 1024;
const HC_KEEP_DAYS = 45;
const HR_KEEP_DAYS = 400;
const MAX_RANGE = 800;
const STALE_SYNC_MS = 24 * 3600_000;
const CACHE_MS = 10 * 60_000;
const NOT_MEDICAL = 'Přehled vašich záznamů, ne lékařské hodnocení.';

const NUM = { type: ['number', 'null'] };
const DT = { type: ['string', 'null'], format: 'datetime' };
const TXT = (n) => ({ type: ['string', 'null'], maxLength: n });
const STAGES = { type: 'array', maxItems: 1000, items: { type: 'array', maxItems: 3, items: { type: ['number', 'string'], maxLength: 10 } } };

const SLEEP_SCHEMA = {
  type: 'object',
  properties: {
    day: { type: 'string', format: 'date' }, src: { type: 'string', enum: ['google', 'telefon'] }, extId: TXT(120),
    start: { type: 'number' }, end: { type: 'number' }, main: { type: 'boolean' }, processed: { type: 'boolean' },
    sleepMin: NUM, inBedMin: NUM, deepMin: NUM, remMin: NUM, lightMin: NUM, awakeMin: NUM, stages: STAGES,
  },
  required: ['day', 'src', 'start', 'end'],
};
const WORKOUT_SCHEMA = {
  type: 'object',
  properties: {
    day: { type: 'string', format: 'date' }, src: { type: 'string', enum: ['google', 'telefon'] }, extId: TXT(120),
    start: { type: 'number' }, end: { type: 'number' }, minutes: NUM, type: TXT(40), label: TXT(60), title: TXT(200),
    distanceM: NUM, steps: NUM, kcal: NUM, hrAvg: NUM, hrMax: NUM, azm: NUM,
  },
  required: ['day', 'src', 'start', 'end'],
};
const HR_SCHEMA = { type: 'object', properties: { day: { type: 'string', format: 'date' }, src: { type: 'string', enum: ['google', 'telefon'] }, v: { type: 'array', maxItems: 288, items: NUM } }, required: ['day', 'src', 'v'] };
const HC_SCHEMA = { type: 'object', properties: { day: { type: 'string', format: 'date' }, items: { type: 'object', additionalProperties: true } }, required: ['day', 'items'] };
// Kořen dávky z telefonu. Schéma hlídá jen známá pole: čas dávky, příznak testu a známé typy dat jako seznamy
// (HC Webhook pošle nejvýš 25 000 položek). Neznámé pole se přeskočí a zapíše do diagnostiky, verze a zóna se ořežou:
// odmítnutou dávku by telefon posílal pořád dokola a další data by neprošla.
const ROOT_DATA = new Set([...hc.KNOWN_TYPES, 'deleted']);
const INGEST_SCHEMA = {
  type: 'object',
  properties: {
    timestamp: { type: 'string', maxLength: 40 }, test: { type: 'boolean' }, timezone: { type: 'string', maxLength: 64 },
    ...Object.fromEntries([...ROOT_DATA].map((k) => [k, { type: 'array', maxItems: 25_000 }])),
  },
  additionalProperties: false,
};
const MAX_UNKNOWN = 50;

/** Z kořene dávky vybere známá pole; názvy ostatních vrátí ořezané pro diagnostiku (nejvýš 50). */
function ingestRoot(body) {
  const root = {};
  const skipped = [];
  for (const [k, v] of Object.entries(body)) {
    if (k === 'timestamp' || k === 'test' || ROOT_DATA.has(k)) root[k] = v;
    else if (k === 'timezone') { if (typeof v === 'string') root.timezone = v.slice(0, 64); }
    else if (k === 'app_version') continue; // jen pro informaci, nepoužívá se
    else if (skipped.length < MAX_UNKNOWN) skipped.push(cleanText(k.slice(0, 40)));
  }
  return { root, skipped };
}
const MEASURE_KINDS = ['vaha', 'tlak', 'cukr', 'teplota'];
const MEASURE_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: MEASURE_KINDS }, at: { type: 'string', format: 'datetime' }, day: { type: 'string', format: 'date' },
    value: { type: 'number', minimum: 0, maximum: 500 }, value2: { type: ['number', 'null'], minimum: 0, maximum: 300 }, pulse: { type: ['number', 'null'], minimum: 20, maximum: 250 },
    context: { type: ['string', 'null'], enum: ['nalacno', 'po-jidle', 'jine'] }, note: TXT(300),
  },
  required: ['kind', 'at', 'value'],
};
const DEVICE = { type: 'object', properties: { type: TXT(30), version: TXT(60), battery: { type: ['integer', 'null'], minimum: 0, maximum: 100 }, batteryStatus: TXT(20), lastSyncTime: DT } };
const ERR = { type: ['object', 'null'], properties: { code: { type: 'string', maxLength: 60 }, at: { type: 'string', format: 'datetime' }, retryAt: DT } };
const STATE_SCHEMA = {
  type: 'object',
  properties: {
    ingestHash: { type: ['string', 'null'], pattern: '^[0-9a-f]{64}$' }, ingestCreatedAt: DT, lastReceivedAt: DT, lastTestAt: DT,
    lastCounts: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } }, lastSkipped: { type: 'integer', minimum: 0 },
    lastUnknown: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 40 } },
    google: {
      type: 'object',
      properties: { lastSyncTime: DT, lastRunAt: DT, lastOkAt: DT, lastWeeklyDay: { type: ['string', 'null'], format: 'date' }, devices: { type: 'array', maxItems: 10, items: DEVICE }, error: ERR },
    },
    history: {
      type: ['object', 'null'],
      properties: {
        status: { type: 'string', enum: ['bezi', 'hotovo', 'zastaveno', 'chyba', 'preruseno'] }, from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' },
        doneFrom: { type: ['string', 'null'], format: 'date' }, done: { type: 'integer', minimum: 0 }, total: { type: 'integer', minimum: 0 },
        startedAt: DT, finishedAt: DT, error: ERR,
      },
    },
    alerts: { type: 'object', additionalProperties: { type: 'string', format: 'date' } },
  },
};
const EMPTY_STATE = {
  ingestHash: null, ingestCreatedAt: null, lastReceivedAt: null, lastTestAt: null, lastCounts: {}, lastSkipped: 0, lastUnknown: [],
  google: { lastSyncTime: null, lastRunAt: null, lastOkAt: null, lastWeeklyDay: null, devices: [], error: null }, history: null, alerts: {},
};

/** Druhy cvičení z Health Connect (kód) a z Google Health (název). Neznámé = „Cvičení“. */
const HC_EXERCISE = { 0: 'Cvičení', 8: 'Kolo', 9: 'Rotoped', 13: 'Kalistenika', 16: 'Tanec', 25: 'Eliptický trenažér', 33: 'Dechové cvičení', 36: 'HIIT', 37: 'Turistika', 46: 'Pádlování', 48: 'Pilates', 53: 'Veslování', 54: 'Veslovací trenažér', 56: 'Běh', 57: 'Běžecký pás', 61: 'Lyže', 62: 'Snowboard', 64: 'Fotbal', 68: 'Schody', 69: 'Schodový trenažér', 70: 'Posilování', 71: 'Protahování', 73: 'Plavání venku', 74: 'Plavání v bazénu', 76: 'Tenis', 79: 'Chůze', 81: 'Vzpírání', 83: 'Jóga' };
const GOOGLE_EXERCISE = { WALKING: 'Chůze', RUNNING: 'Běh', BIKING: 'Kolo', CYCLING: 'Kolo', SWIMMING: 'Plavání', HIKING: 'Turistika', YOGA: 'Jóga', WEIGHTLIFTING: 'Vzpírání', STRENGTH_TRAINING: 'Posilování', ELLIPTICAL: 'Eliptický trenažér', TREADMILL: 'Běžecký pás', HIIT: 'HIIT', PILATES: 'Pilates', DANCING: 'Tanec', ROWING: 'Veslování', TENNIS: 'Tenis', SKIING: 'Lyže' };

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const strip = ({ id: _i, rev: _r, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest }) => rest;
const same = (a, b) => JSON.stringify(strip(a)) === JSON.stringify(strip(b));
const iso = (ts) => new Date(ts).toISOString();
const cz = (v, digits = 0) => (v === null || v === undefined ? 'bez dat' : Number(v).toFixed(digits).replace('.', ',').replace('-', '−'));
const shortId = (text) => sha256hex(Buffer.from(String(text))).slice(0, 24);

function check(schema, value) {
  const r = validate(schema, value);
  if (!r.ok) throw new HttpError(422, `${r.errors[0].message}.`, { code: 'INVALID', field: r.errors[0].path || null });
}

/** Rozsah dnů z dotazu ?od=&do=; výchozí posledních `def` dní. */
function rangeOf(req, today, def = 30) {
  const to = req.query.get('do') || today;
  const from = req.query.get('od') || addDays(to, -(def - 1));
  if (!isDay(from)) throw new HttpError(422, 'Neplatné datum od.', { code: 'INVALID', field: 'od' });
  if (!isDay(to)) throw new HttpError(422, 'Neplatné datum do.', { code: 'INVALID', field: 'do' });
  if (from > to || diffDays(from, to) >= MAX_RANGE) throw new HttpError(422, `Rozsah musí být 1 až ${MAX_RANGE} dní.`, { code: 'INVALID', field: 'od' });
  return [from, to];
}

/** Čekání, které přerušení ukončí hned. */
function pauseFor(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

// Přechodná chyba Googlu (429, 5xx, síť) při dotahování: počkat do povoleného času a dávku zopakovat.
const HISTORY_RETRIES = 5;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;

/** Moduly: export default = výchozí nastavení; createZarizeni({historyPauseMs, historyChunkDays, wait}) pro testy. */
export function createZarizeni({ historyPauseMs = 8000, historyChunkDays = 30, wait = pauseFor } = {}) {
  return {
    name: 'zarizeni',
    init(ctx) {
      ctx.collection('daily', { comp: 'ops', schema: DAILY_SCHEMA });
      ctx.collection('sleeps', { comp: 'ops', schema: SLEEP_SCHEMA, index: { day: true } });
      ctx.collection('workouts', { comp: 'ops', schema: WORKOUT_SCHEMA, index: { day: true } });
      ctx.collection('hrDay', { comp: 'ops', schema: HR_SCHEMA });
      ctx.collection('measures', { comp: 'ops', schema: MEASURE_SCHEMA, index: { day: true }, trash: true });
      ctx.collection('hcDays', { comp: 'ops', schema: HC_SCHEMA });
      ctx.collection('zarizeniState', { comp: 'ops', schema: STATE_SCHEMA });
      ctx.settings.extend('zarizeni', { type: 'object', properties: { alerts: { type: 'boolean' } } }, { alerts: true });

      const now = () => ctx.clock();
      const today = () => localDay(now());
      const col = (n) => ctx.col(n);

      // ───────────── stav ─────────────

      const state = () => { const s = col('zarizeniState').get('state'); return s ? { ...EMPTY_STATE, ...strip(s), google: { ...EMPTY_STATE.google, ...s.google } } : structuredClone(EMPTY_STATE); };
      let stateQueue = Promise.resolve();
      /** Změny stavu po jedné, aby se souběžné zápisy (příjem z telefonu, synchronizace) nepřepsaly. */
      function saveState(fn) {
        const run = stateQueue.then(async () => {
          const cur = state();
          const next = typeof fn === 'function' ? fn(cur) : { ...cur, ...fn };
          await col('zarizeniState').put({ ...next, id: 'state' });
          return next;
        });
        stateQueue = run.then(() => {}, () => {});
        return run;
      }

      let queue = Promise.resolve();
      /** Zápisy denních záznamů po jedné (telefon, Google, ruční měření). */
      function serial(fn) {
        const run = queue.then(fn);
        queue = run.then(() => {}, () => {});
        return run;
      }

      let version = 0;
      ctx.on('change:daily', () => { version++; });

      /**
       * changes: Map(den → {zdroj: vrstva | (stará vrstva) => nová vrstva | null}). Sloučí a zapíše jen změněné dny.
       */
      async function writeDays(changes) {
        const daily = col('daily');
        const put = [];
        for (const [day, srcs] of changes) {
          const old = daily.get(day);
          const layers = { ...(old?.layers ?? {}) };
          for (const [s, v] of Object.entries(srcs)) {
            const layer = cleanLayer(typeof v === 'function' ? v(layers[s] ?? null) : v);
            if (layer) layers[s] = layer; else delete layers[s];
          }
          const rec = merge({ id: day, day, layers });
          if (!hasValues(rec)) { if (old) await daily.del(day); continue; }
          if (old && same(old, rec)) continue;
          put.push(rec);
        }
        if (put.length) await daily.putMany(put);
        return put.length;
      }

      function loadDays(from, to) {
        const m = new Map();
        const daily = col('daily');
        for (let d = from; d <= to; d = addDays(d, 1)) { const r = daily.get(d); if (r) m.set(d, r); }
        return m;
      }

      // ───────────── ruční měření ─────────────

      function manualLayer(day) {
        const list = col('measures').by('day', day).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
        const last = (k) => list.filter((m) => m.kind === k).at(-1)?.value ?? null;
        const bp = list.filter((m) => m.kind === 'tlak' && Number.isFinite(m.value2));
        return {
          weight: last('vaha'), bodyTemp: last('teplota'),
          bpSys: bp.length ? Math.round(bp.reduce((s, m) => s + m.value, 0) / bp.length) : null,
          bpDia: bp.length ? Math.round(bp.reduce((s, m) => s + m.value2, 0) / bp.length) : null,
        };
      }

      ctx.on('change:measures', ({ before, after }) => {
        const days = new Set([before?.day, after?.day].filter(isDay));
        return serial(() => writeDays(new Map([...days].map((d) => [d, { rucne: manualLayer(d) }])))).then(() => checkAlerts()).catch((e) => { if (!(e instanceof LockedError)) ctx.log(`zarizeni: měření ${e?.code ?? e?.name}`); });
      });

      const RANGES = { vaha: [1, 500, 'Váha musí být 1 až 500 kg.'], tlak: [40, 300, 'Horní tlak musí být 40 až 300 mmHg.'], cukr: [0.5, 50, 'Glukóza musí být 0,5 až 50 mmol/l.'], teplota: [25, 45, 'Teplota musí být 25 až 45 °C.'] };
      ctx.crud('/api/zarizeni/mereni', 'measures', {
        list: (req, items) => items.sort((a, b) => (a.at < b.at ? 1 : -1)),
        before: (obj) => {
          if (!MEASURE_KINDS.includes(obj.kind)) throw new HttpError(422, 'Vyberte druh měření.', { code: 'INVALID', field: 'kind' });
          const [lo, hi, msg] = RANGES[obj.kind];
          if (typeof obj.value !== 'number' || obj.value < lo || obj.value > hi) throw new HttpError(422, msg, { code: 'INVALID', field: 'value' });
          if (obj.kind === 'tlak' && !(typeof obj.value2 === 'number' && obj.value2 >= 20 && obj.value2 <= 200)) throw new HttpError(422, 'Dolní tlak musí být 20 až 200 mmHg.', { code: 'INVALID', field: 'value2' });
          const at = Date.parse(obj.at);
          if (!Number.isFinite(at)) throw new HttpError(422, 'Zadejte datum a čas měření.', { code: 'INVALID', field: 'at' });
          if (at > now() + 3600_000) throw new HttpError(422, 'Měření nemůže být v budoucnosti.', { code: 'INVALID', field: 'at' });
          return {
            ...obj, day: localDay(at),
            value2: obj.kind === 'tlak' ? obj.value2 : null, pulse: obj.kind === 'tlak' ? (obj.pulse ?? null) : null,
            context: obj.kind === 'cukr' ? (obj.context ?? null) : null, note: obj.note ?? null,
          };
        },
      });

      // ───────────── telefon (HC Webhook) ─────────────

      let ingestHash = null;
      const opsOpen = () => { try { col('zarizeniState').get('state'); return true; } catch (e) { if (e instanceof LockedError) return false; throw e; } };
      ctx.on('open:ops', async () => {
        ingestHash = state().ingestHash;
        // dotahování, které běželo při vypnutí serveru, už neběží
        if (!history && state().history?.status === 'bezi') await saveState((s) => ({ ...s, history: { ...s.history, status: 'preruseno' } }));
      });

      // Token se ověří dřív, než server začne číst tělo. Při zavřené části 503: telefon data podrží a pošle je znovu.
      function authIngest(token) {
        const open = opsOpen();
        if (!ingestHash && open) ingestHash = state().ingestHash;
        if (!ingestHash) throw open ? new HttpError(401, 'Token neplatí.', { code: 'TOKEN' }) : new HttpError(503, 'Aplikace je zamčená. Data se přijmou po odemčení.', { code: 'LOCKED' });
        if (!safeEqual(sha256hex(Buffer.from(String(token))), ingestHash)) throw new HttpError(401, 'Token neplatí.', { code: 'TOKEN' });
        if (!open) throw new HttpError(503, 'Aplikace je zamčená. Data se přijmou po odemčení.', { code: 'LOCKED' });
        return { phone: true };
      }

      function phoneWorkouts(day, ex) {
        return (ex ?? []).map((x) => ({
          id: `t-${shortId(`${day}|${x.id ?? x.app}|${x.start}`)}`, day, src: 'telefon', extId: x.id ?? null, start: x.start, end: x.end, minutes: x.min,
          type: x.code ? `hc:${x.code}` : null, label: HC_EXERCISE[x.code] ?? 'Cvičení', title: x.title ? cleanText(x.title).slice(0, 200) : null,
          distanceM: x.distance_m === null ? null : Math.round(x.distance_m), steps: x.steps, kcal: null, hrAvg: x.hr_avg, hrMax: x.hr_max, azm: null,
        }));
      }

      /** Přepočet dnů z položek telefonu: vrstva telefon, spánek, cvičení a tep po 5 min. */
      async function recomputePhone(days, items) {
        const changes = new Map();
        for (const day of [...days].sort()) {
          const all = [addDays(day, -1), day, addDays(day, 1)].flatMap((d) => Object.values(items(d) ?? {}));
          const out = hc.summarize(all, day, { tz: TZ, now: now() });
          changes.set(day, { telefon: hc.toLayer(out) });

          const sleeps = col('sleeps');
          const s = out.sleep;
          const sid = `t-${day}`;
          if (s) {
            const rec = {
              id: sid, day, src: 'telefon', extId: s.id ?? null, start: s.start, end: s.end, main: true, processed: true,
              sleepMin: s.asleep_min, inBedMin: s.in_bed_min, deepMin: s.deep_min ?? null, remMin: s.rem_min ?? null, lightMin: s.light_min ?? null, awakeMin: s.awake_min ?? null,
              stages: s.stageList.map(([a, b, t]) => [a, b, t]),
            };
            const old = sleeps.get(sid);
            if (!old || !same(old, rec)) await sleeps.put(rec);
          } else if (sleeps.get(sid)) await sleeps.del(sid);

          const workouts = col('workouts');
          const fresh = phoneWorkouts(day, out.exercise);
          const keep = new Set(fresh.map((w) => w.id));
          for (const w of workouts.by('day', day)) if (w.src === 'telefon' && !keep.has(w.id)) await workouts.del(w.id);
          const changed = fresh.filter((w) => { const o = workouts.get(w.id); return !o || !same(o, w); });
          if (changed.length) await workouts.putMany(changed);

          const hr = col('hrDay');
          const v = out.hr ? slots(out.hr.points.map((p) => [p.s, p.v]), TZ) : null;
          const old = hr.get(day);
          if (v && old?.src !== 'google') { const rec = { id: day, day, src: 'telefon', v }; if (!old || !same(old, rec)) await hr.put(rec); }
          await sleep(0);
        }
        await writeDays(changes);
      }

      async function ingest(body, skipped = []) {
        let norm;
        try { norm = hc.normalize(body, { tz: TZ }); } catch {
          throw new HttpError(400, 'Data z telefonu nemají platný tvar (chybí čas dávky timestamp).', { code: 'FORMAT' });
        }
        norm.unknown = [...new Set([...skipped, ...norm.unknown])].slice(0, MAX_UNKNOWN);
        if (norm.test) {
          // tlačítko Test v telefonu posílá smyšlená data; neuloží se, jen se zapíše, že spojení funguje
          await saveState({ lastTestAt: iso(now()) });
          return { ok: true, test: true };
        }
        return serial(async () => {
          const store = col('hcDays');
          const cache = new Map();
          const items = (d, create = false) => {
            if (!cache.has(d)) cache.set(d, store.get(d)?.items ?? null);
            if (!cache.get(d) && create) cache.set(d, {});
            return cache.get(d);
          };
          const { dirty, touched } = hc.apply(norm, { dayItems: items, allDays: () => store.list().map((r) => r.id), tz: TZ });
          const puts = [];
          for (const d of touched) {
            const it = cache.get(d) ?? {};
            if (Object.keys(it).length) puts.push({ id: d, day: d, items: it });
            else if (store.get(d)) await store.del(d);
          }
          if (puts.length) await store.putMany(puts);
          await recomputePhone(dirty, items);
          await saveState((s) => ({ ...s, lastReceivedAt: iso(now()), lastCounts: norm.counts, lastSkipped: norm.bad, lastUnknown: norm.unknown }));
          checkAlerts().catch(() => {});
          return { ok: true, counts: norm.counts, skipped: norm.bad, unknown: norm.unknown, days: dirty.size };
        });
      }

      ctx.machineRoute('POST', INGEST_PATH, async (req) => {
        if (!isObject(req.body)) throw new HttpError(400, 'Očekává se objekt JSON.', { code: 'FORMAT' });
        const { root, skipped } = ingestRoot(req.body);
        const shape = validate(INGEST_SCHEMA, root);
        if (!shape.ok) throw new HttpError(400, `Data z telefonu nemají platný tvar (${shape.errors[0].path}).`, { code: 'FORMAT' });
        try { return await ingest(root, skipped); } catch (e) {
          if (e instanceof LockedError) throw new HttpError(503, 'Aplikace je zamčená. Data se přijmou po odemčení.', { code: 'LOCKED' });
          throw e;
        }
      }, { auth: (token) => authIngest(token), limit: INGEST_LIMIT });

      ctx.route('GET', '/api/zarizeni/telefon', async () => {
        const s = state();
        return { configured: !!s.ingestHash, createdAt: s.ingestCreatedAt, lastReceivedAt: s.lastReceivedAt, lastTestAt: s.lastTestAt, lastCounts: s.lastCounts, lastSkipped: s.lastSkipped, lastUnknown: s.lastUnknown, path: INGEST_PATH };
      }, { comp: 'ops' });

      // Nový token dává telefonu právo zapisovat, proto chce heslo; odvolání ochranu jen zesiluje.
      ctx.route('POST', '/api/zarizeni/telefon', async () => {
        const token = randomBytes(32).toString('base64url');
        const hash = sha256hex(Buffer.from(token));
        await saveState((s) => ({ ...s, ingestHash: hash, ingestCreatedAt: iso(now()), lastTestAt: null }));
        ingestHash = hash;
        await ctx.audit('sluzba.pripojena', { service: 'telefon' });
        return { token, path: INGEST_PATH };
      }, { comp: 'ops', sudo: true });

      ctx.route('DELETE', '/api/zarizeni/telefon', async () => {
        await saveState((s) => ({ ...s, ingestHash: null, ingestCreatedAt: null }));
        ingestHash = null;
        await ctx.audit('sluzba.odpojena', { service: 'telefon' });
        return { ok: true };
      }, { comp: 'ops' });

      // ───────────── Google Health ─────────────

      const google = () => ctx.api.google;
      const healthState = () => { try { return google()?.status?.().health ?? null; } catch (e) { if (e instanceof LockedError) return null; throw e; } };
      const call = (url, opts) => google().request('health', url, opts);

      async function applyGoogle(res, from, to) {
        const changes = new Map();
        for (let d = from; d <= to; d = addDays(d, 1)) {
          const fetched = res.layers.get(d) ?? {};
          changes.set(d, {
            google: (old) => {
              const l = { ...(old ?? {}) };
              for (const g of res.groups) for (const f of GROUPS[g]) l[f] = fetched[f] ?? null;
              return l;
            },
          });
        }
        await writeDays(changes);
        const inRange = (r) => r.src === 'google' && r.day >= from && r.day <= to;
        if (res.sleeps) {
          const sleeps = col('sleeps');
          const fresh = res.sleeps.map((s) => ({
            id: `g-${s.extId}`, day: s.day, src: 'google', extId: s.extId, start: s.start, end: s.end, main: !!s.main, processed: s.processed,
            sleepMin: s.sleepMin, inBedMin: s.inBedMin, deepMin: s.deepMin, remMin: s.remMin, lightMin: s.lightMin, awakeMin: s.awakeMin, stages: s.stages,
          }));
          const keep = new Set(fresh.map((s) => s.id));
          for (const s of sleeps.list(inRange)) if (!keep.has(s.id)) await sleeps.del(s.id);
          const changed = fresh.filter((s) => { const o = sleeps.get(s.id); return !o || !same(o, s); });
          if (changed.length) await sleeps.putMany(changed);
        }
        if (res.workouts) {
          const workouts = col('workouts');
          const fresh = res.workouts.map((w) => ({ id: `g-${w.extId}`, day: w.day, src: 'google', extId: w.extId, start: w.start, end: w.end, minutes: w.minutes, type: w.type, label: GOOGLE_EXERCISE[w.type] ?? 'Cvičení', title: w.title ? cleanText(w.title) : null, distanceM: w.distanceM, steps: w.steps, kcal: w.kcal, hrAvg: w.hrAvg, hrMax: null, azm: w.azm }));
          const keep = new Set(fresh.map((w) => w.id));
          for (const w of workouts.list(inRange)) if (!keep.has(w.id)) await workouts.del(w.id);
          const changed = fresh.filter((w) => { const o = workouts.get(w.id); return !o || !same(o, w); });
          if (changed.length) await workouts.putMany(changed);
        }
        for (const [d, v] of res.hr) if (v) await col('hrDay').put({ id: d, day: d, src: 'google', v });
      }

      const errorOf = (e) => ({ code: String(e?.code ?? e?.name ?? 'ERR').replace(/[^\w-]/g, '').slice(0, 60) || 'ERR', at: iso(now()), retryAt: e?.retryAt ?? null });

      let syncing = null;
      /** Synchronizace: nejdřív pairedDevices; beze změny lastSyncTime konec. Jinak dnešek + 2 dny, jednou denně 7 dní. */
      function syncGoogle({ force = false } = {}) {
        syncing ??= (async () => {
          const h = healthState();
          if (!h || h.state === 'nepripojeno' || h.state === 'znovu') return { skipped: h?.state ?? 'nepripojeno' };
          const day = today();
          const s = state();
          const weekly = s.google.lastWeeklyDay !== day;
          try {
            const dev = await pairedDevices(call);
            if (!force && !weekly && dev?.lastSyncTime && dev.lastSyncTime === s.google.lastSyncTime) {
              await saveState((x) => ({ ...x, google: { ...x.google, lastRunAt: iso(now()), devices: dev.devices, error: null } }));
              return { unchanged: true };
            }
            const from = addDays(day, weekly ? -6 : -2);
            const res = await serial(async () => {
              const r = await fetchRange(call, from, day, { tz: TZ, now: now(), hrDays: [addDays(day, -1), day] });
              await applyGoogle(r, from, day);
              return r;
            });
            await saveState((x) => ({
              ...x,
              google: { ...x.google, lastSyncTime: dev?.lastSyncTime ?? x.google.lastSyncTime, lastRunAt: iso(now()), lastOkAt: iso(now()), lastWeeklyDay: weekly ? day : x.google.lastWeeklyDay, devices: dev?.devices ?? x.google.devices, error: null },
            }));
            checkAlerts().catch(() => {});
            return { ok: true, from, to: day, groups: [...res.groups] };
          } catch (e) {
            if (e instanceof LockedError) throw e;
            await saveState((x) => ({ ...x, google: { ...x.google, lastRunAt: iso(now()), error: errorOf(e) } })).catch(() => {});
            return { error: errorOf(e).code };
          }
        })().finally(() => { syncing = null; });
        return syncing;
      }

      ctx.every('zarizeni.google', 30, async () => { await syncGoogle(); }, { comp: 'ops' });

      // po připojení Google Health hned první synchronizace (historii nabídne stránka)
      ctx.on('change:googleConn', ({ id, before, after }) => {
        if (id !== 'health' || after?.state !== 'pripojeno' || before?.state === 'pripojeno') return;
        later(syncGoogle({ force: true }));
      });

      const running = new Set();
      function later(p) {
        const x = Promise.resolve(p).catch((e) => { if (!(e instanceof LockedError)) ctx.log(`zarizeni: ${e?.code ?? e?.name}`); }).finally(() => running.delete(x));
        running.add(x);
      }

      // ───────────── historie ─────────────

      let history = null; // {ac, promise}
      async function runHistory(from, to, ac) {
        const chunks = windows(from, to, historyChunkDays).reverse();
        const total = chunks.length;
        let done = 0;
        await saveState((s) => ({ ...s, history: { status: 'bezi', from, to, doneFrom: null, done: 0, total, startedAt: iso(now()), finishedAt: null, error: null } }));
        try {
          for (const [a, b] of chunks) {
            for (let attempt = 0; ; attempt++) {
              if (ac.signal.aborted) throw new SyncStop('ABORTED', 'Přerušeno.');
              try {
                await serial(async () => { const r = await fetchRange(call, a, b, { tz: TZ, now: now(), signal: ac.signal }); await applyGoogle(r, a, b); });
                break;
              } catch (e) {
                // jen přechodná chyba (GoogleError TEMP); ostatní dotahování ukončí
                if (e?.code !== 'TEMP' || attempt >= HISTORY_RETRIES || ac.signal.aborted) throw e;
                const err = errorOf(e);
                await saveState((s) => ({ ...s, history: { ...s.history, error: err } }));
                const ms = Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, (Date.parse(e.retryAt ?? '') || 0) - now()));
                await wait(ms, ac.signal);
              }
            }
            done++;
            await saveState((s) => ({ ...s, history: { ...s.history, doneFrom: a, done, error: null } }));
            if (done < total && historyPauseMs) await wait(historyPauseMs, ac.signal);
          }
          await saveState((s) => ({ ...s, history: { ...s.history, status: 'hotovo', finishedAt: iso(now()), error: null } }));
        } catch (e) {
          const stopped = ac.signal.aborted || e?.code === 'ABORTED';
          // důvod přerušení nese signál: 'close' = zamčení nebo vypnutí serveru, jinak tlačítko Zastavit
          const status = stopped ? (ac.signal.reason === 'close' ? 'preruseno' : 'zastaveno') : 'chyba';
          await saveState((s) => ({ ...s, history: { ...s.history, status, finishedAt: iso(now()), error: stopped ? null : errorOf(e) } })).catch(() => {});
        }
      }

      ctx.route('POST', '/api/zarizeni/historie', async (req) => {
        check({ type: 'object', properties: { days: { type: 'integer', minimum: 7, maximum: 730 } }, required: ['days'] }, req.body);
        const h = healthState();
        if (!h || h.state !== 'pripojeno') throw new HttpError(409, 'Google Health není připojený.', { code: 'NOT_CONNECTED' });
        if (history) throw new HttpError(409, 'Dotahování historie už běží.', { code: 'BUSY' });
        const day = today();
        const from = addDays(day, -req.body.days);
        let to = addDays(day, -1);
        // navázat na přerušené dotahování stejného období
        const prev = state().history;
        if (prev && prev.status !== 'hotovo' && prev.status !== 'bezi' && prev.doneFrom && prev.from <= from && prev.doneFrom > from) to = addDays(prev.doneFrom, -1);
        const ac = new AbortController();
        history = { ac, promise: null };
        history.promise = runHistory(from, to, ac).finally(() => { history = null; });
        later(history.promise);
        return { ok: true, from, to };
      }, { comp: 'ops' });

      ctx.route('DELETE', '/api/zarizeni/historie', async () => {
        if (history) { history.ac.abort('user'); await history.promise.catch(() => {}); }
        return { ok: true, history: state().history };
      }, { comp: 'ops' });

      for (const comp of ['ops', 'all']) ctx.on(`close:${comp}`, () => { history?.ac.abort('close'); ingestHash = null; souvislostiCache = null; });
      ctx.on('close:private', () => { souvislostiCache = null; });
      ctx.on('stop', async () => { history?.ac.abort('close'); await Promise.allSettled([...running]); });

      ctx.route('POST', '/api/zarizeni/synchronizovat', async () => {
        const h = healthState();
        if (!h || h.state === 'nepripojeno') throw new HttpError(409, 'Google Health není připojený.', { code: 'NOT_CONNECTED' });
        const r = await syncGoogle({ force: true });
        return { ...r, google: state().google };
      }, { comp: 'ops' });

      // ───────────── normál a upozornění ─────────────

      async function checkAlerts() {
        const day = today();
        const devs = deviations(loadDays(addDays(day, -(NORMAL_DAYS + 5)), day), day);
        const s = state();
        const fresh = devs.filter((d) => s.alerts?.[d.key] !== d.day);
        if (!fresh.length) return;
        await saveState((x) => ({ ...x, alerts: { ...x.alerts, ...Object.fromEntries(fresh.map((d) => [d.key, d.day])) } }));
        if (ctx.settings.get().zarizeni?.alerts === false) return;
        // text bez zdravotních údajů; podrobnosti jen v aplikaci
        await ctx.notify('zarizeni', { title: 'Moje', body: 'Na stránce Zařízení je nové upozornění k nahlédnutí.', dedupe: `zarizeni-${day}` }).catch(() => {});
      }
      ctx.daily('zarizeni.normal', '09:00', checkAlerts, { comp: 'ops' });

      ctx.daily('zarizeni.uklid', '03:40', async () => {
        const day = today();
        for (const r of col('hcDays').list((x) => x.day < addDays(day, -HC_KEEP_DAYS))) await col('hcDays').del(r.id);
        for (const r of col('hrDay').list((x) => x.day < addDays(day, -HR_KEEP_DAYS))) await col('hrDay').del(r.id);
      }, { comp: 'ops' });

      ctx.route('GET', '/api/zarizeni/normal', async () => {
        const day = today();
        const byDay = loadDays(addDays(day, -(NORMAL_DAYS + 5)), day);
        const get = (k) => (d) => { const v = byDay.get(d)?.[k]; return typeof v === 'number' ? v : null; };
        return {
          days: NORMAL_DAYS,
          metrics: WATCHED.map((m) => ({ key: m.key, label: m.label, unit: m.unit, normal: normalFor(get(m.key), addDays(day, -(NORMAL_DAYS - 1)), day) })),
          deviations: deviations(byDay, day),
          note: NOT_MEDICAL,
        };
      }, { comp: 'ops' });

      // ───────────── souvislosti ─────────────

      let souvislostiCache = null;
      const tryList = (name, comp) => {
        const c = ctx.col(name);
        if (!c || (comp && c.comp !== comp)) return undefined;
        if (c.comp === 'private' && ctx.vault.info().private !== 'open') return undefined;
        try { return c.list(); } catch (e) { if (e instanceof LockedError || e?.status === 503) return undefined; throw e; }
      };

      ctx.route('GET', '/api/zarizeni/souvislosti', async (req) => {
        const day = today();
        const from = addDays(day, -(WINDOW_DAYS - 1));
        const privateOpen = ctx.vault.info().private === 'open';
        const key = `${version}|${day}|${privateOpen}`;
        if (souvislostiCache?.key === key && now() - souvislostiCache.at < CACHE_MS) return souvislostiCache.value;
        const byDay = loadDays(addDays(from, -1), day);
        const days = [];
        for (let d = from; d <= day; d = addDays(d, 1)) days.push(d);
        // zdravotní data (deník, léky, nemoci) jen při otevřené části private a jen v paměti tohoto dotazu
        const extra = {
          diary: privateOpen ? tryList('diary', 'private') : undefined,
          meds: privateOpen ? tryList('meds', 'private') : undefined,
          events: privateOpen ? tryList('healthEvents', 'private') : undefined,
          trips: tryList('trips'), tripItems: tryList('tripItems'),
        };
        const facs = factors(days, byDay, extra);
        const r = await analyze(byDay, facs, { from, to: day, today: day, signal: req.signal });
        const value = {
          from, to: day, days: [...byDay.keys()].filter((d) => d >= from).length, minDays: MIN_DAYS, tested: r.tested, items: r.items,
          factors: facs.length, private: privateOpen && extra.diary !== undefined ? 'open' : 'closed', note: NOTE,
        };
        souvislostiCache = { key, at: now(), value };
        return value;
      }, { comp: 'ops' });

      // ───────────── čtení ─────────────

      ctx.route('GET', '/api/zarizeni/stav', async () => {
        const s = state();
        const h = healthState();
        const daily = col('daily');
        const latest = daily.list().map((r) => r.day).sort().at(-1) ?? null;
        return {
          today: today(),
          google: { state: h?.state ?? 'nepripojeno', module: !!google(), missing: h?.missing ?? [], ...s.google, syncing: !!syncing },
          history: s.history ? { ...s.history, running: !!history } : null,
          telefon: { configured: !!s.ingestHash, createdAt: s.ingestCreatedAt, lastReceivedAt: s.lastReceivedAt, lastTestAt: s.lastTestAt, lastCounts: s.lastCounts, lastSkipped: s.lastSkipped, path: INGEST_PATH },
          measures: col('measures').count(),
          days: daily.count(),
          latest,
        };
      }, { comp: 'ops' });

      ctx.route('GET', '/api/zarizeni/dny', async (req) => {
        const [from, to] = rangeOf(req, today(), 30);
        const layers = req.query.get('vrstvy') === '1';
        return [...loadDays(from, to).values()].map((r) => (layers ? r : (({ layers: _l, ...x }) => x)(r)));
      }, { comp: 'ops' });

      ctx.route('GET', '/api/zarizeni/spanek', async (req) => {
        const [from, to] = rangeOf(req, today(), 30);
        return col('sleeps').list((r) => r.day >= from && r.day <= to).sort((a, b) => a.start - b.start);
      }, { comp: 'ops' });

      ctx.route('GET', '/api/zarizeni/cviceni', async (req) => {
        const [from, to] = rangeOf(req, today(), 30);
        return col('workouts').list((r) => r.day >= from && r.day <= to).sort((a, b) => a.start - b.start);
      }, { comp: 'ops' });

      ctx.route('GET', '/api/zarizeni/tep/:day', async (req) => {
        if (!isDay(req.params.day)) throw new HttpError(422, 'Neplatné datum.', { code: 'INVALID', field: 'day' });
        return col('hrDay').get(req.params.day) ?? { day: req.params.day, src: null, v: null };
      }, { comp: 'ops' });

      // ───────────── Dnes a hledání ─────────────

      ctx.today(() => {
        const day = today();
        const out = [];
        for (const d of deviations(loadDays(addDays(day, -(NORMAL_DAYS + 5)), day), day)) {
          const u = d.unit;
          out.push({
            id: `zarizeni:odchylka:${d.key}:${d.day}`, kind: 'zarizeni', title: d.text,
            sub: `${cz(d.values[0], d.digits)} a ${cz(d.values[1], d.digits)} ${u}, obvykle ${cz(d.normal.lo, d.digits)}–${cz(d.normal.hi, d.digits)} ${u}. ${NOT_MEDICAL}`,
            date: d.day, urgency: 1, link: '#/zarizeni/trendy',
          });
        }
        const h = healthState();
        const last = state().google.lastSyncTime;
        if (h?.state === 'pripojeno' && last && now() - Date.parse(last) > STALE_SYNC_MS) {
          out.push({ id: 'zarizeni:synchronizace', kind: 'zarizeni', title: 'Náramek se déle než den nesynchronizoval', sub: 'Otevřete v telefonu aplikaci Google Health a zkontrolujte Bluetooth.', at: last, urgency: 1, link: '#/zarizeni/prehled' });
        }
        return out;
      });

      ctx.searchable('workouts', (r) => ({
        title: cleanText(r.title || r.label || 'Cvičení'),
        text: cleanText([r.label, r.minutes ? `${Math.round(r.minutes)} min` : null].filter(Boolean).join(' ')),
        // Přehled s ?cviceni=den ukáže kartu Cvičení za 14 dní končících tím dnem
        date: r.day, kind: 'zarizeni', link: isDay(r.day) ? `#/zarizeni/prehled?cviceni=${r.day}` : '#/zarizeni/prehled',
      }));
    },
  };
}

export default createZarizeni();
