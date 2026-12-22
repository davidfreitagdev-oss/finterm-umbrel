// Zařízení + Google: synchronizace z Google Health API přes skutečný modul google a falešný Google (žádná síť).
// pairedDevices a lastSyncTime, dailyRollUp, list daily-*, reconcile spánku a cvičení, rollUp tepu po 300 s,
// přednost google před telefonem, dotažení historie po dávkách s přerušením, invalid_grant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';
import google from '../../finterm-terminal/hooks/moje/lib/mod/google.js';
import { createZarizeni } from '../../finterm-terminal/hooks/moje/lib/mod/zarizeni.js';
import { addDays, diffDays } from '../../finterm-terminal/hooks/moje/lib/util.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'zarizeni');
const load = n => fs.readFileSync(path.join(FIX, fs.readdirSync(FIX).find(f => f.startsWith(n))), 'utf8');
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-ukazkovyTajnyKlic000000000';
const json = (status, obj, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
const ymd = d => ({ year: +d.slice(0, 4), month: +d.slice(5, 7), day: +d.slice(8, 10) });
const dayOf = o => `${o.year}-${String(o.month).padStart(2, '0')}-${String(o.day).padStart(2, '0')}`;
const range = (a, b) => { const out = []; for (let d = a; d < b; d = addDays(d, 1)) out.push(d); return out; };
const MAX = { 'heart-rate': 14, 'total-calories': 14 };

/** Falešný Google: OAuth a Google Health API v4 s vymyšlenými hodnotami. */
function fakeGoogle() {
  const g = { api: [], errors: [], refresh: 0, lastSync: '2026-12-21T07:05:00Z', dead: false, notLinked: false, noSteps: new Set(['2026-12-20']) };
  g.fetch = fakeFetch(async (url, init) => {
    try { return await health(url, init); } catch (e) { g.errors.push(`${url}: ${e.message}`); throw e; }
  });
  async function health(url, init) {
    const u = new URL(url);
    if (u.href === 'https://oauth2.googleapis.com/token') {
      const p = new URLSearchParams(init.body);
      if (p.get('grant_type') === 'refresh_token') { g.refresh++; if (g.dead) return json(400, { error: 'invalid_grant' }); }
      return json(200, { access_token: 'ya29.test', expires_in: 3599, scope: 'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly https://www.googleapis.com/auth/googlehealth.sleep.readonly https://www.googleapis.com/auth/googlehealth.settings.readonly', refresh_token: '1//rtest' });
    }
    if (u.hostname !== 'health.googleapis.com') return json(404, {});
    const body = init.body ? JSON.parse(init.body) : null;
    g.api.push({ method: init.method ?? 'GET', path: u.pathname, query: u.searchParams, body });
    // vložená chyba (429, výpadek) pro jednotlivé dotazy
    if (g.fail) { const r = g.fail(u, body); if (r) return r; }
    if (g.notLinked && u.pathname !== '/v4/users/me/identity') return json(400, { error: { code: 400, status: 'FAILED_PRECONDITION', details: [{ reason: 'ACCOUNT_NOT_LINKED' }] } });
    const p = u.pathname.replace('/v4/users/me', '');
    if (p === '/identity') return json(200, { healthUserId: '111' });
    if (p === '/pairedDevices') return json(200, { pairedDevices: [{ name: 'users/me/pairedDevices/1', deviceType: 'TRACKER', deviceVersion: 'Fitbit Air', batteryStatus: 'High', batteryLevel: 88, lastSyncTime: g.lastSync }] });
    let m = /^\/dataTypes\/([a-z0-9-]+)\/dataPoints:dailyRollUp$/.exec(p);
    if (m) {
      assert.equal(init.method, 'POST');
      const days = range(dayOf(body.range.start.date), dayOf(body.range.end.date));
      if (days.length > (MAX[m[1]] ?? 90)) return json(400, { error: { message: 'range too long' } });
      const val = d => ({
        steps: g.noSteps.has(d) ? null : { steps: { countSum: String(10_000 + diffDays('2026-01-01', d)) } },
        distance: { distance: { millimetersSum: '6000000' } },
        'total-calories': { totalCalories: { kcalSum: 2300.4 } },
        'active-energy-burned': { activeEnergyBurned: { kcalSum: 500 } },
        'active-zone-minutes': { activeZoneMinutes: { sumInFatBurnHeartZone: '10', sumInCardioHeartZone: '5', sumInPeakHeartZone: '1' } },
        'heart-rate': { heartRate: { beatsPerMinuteMin: 48, beatsPerMinuteAvg: 66.4, beatsPerMinuteMax: 150 } },
      }[m[1]]);
      return json(200, { rollupDataPoints: days.reverse().map(d => ({ civilStartTime: { date: ymd(d), time: {} }, civilEndTime: { date: ymd(addDays(d, 1)), time: {} }, ...val(d) })) });
    }
    if (p === '/dataTypes/heart-rate/dataPoints:rollUp') {
      assert.equal(body.windowSize, '300s');
      const a = Date.parse(body.range.startTime); const b = Date.parse(body.range.endTime);
      const pts = [];
      for (let t = a; t < b; t += 300_000) pts.push({ startTime: new Date(t).toISOString(), endTime: new Date(t + 300_000).toISOString(), heartRate: { beatsPerMinuteMin: 55, beatsPerMinuteAvg: 61, beatsPerMinuteMax: 70 } });
      return json(200, { rollupDataPoints: pts.slice(0, 300) });
    }
    m = /^\/dataTypes\/([a-z0-9-]+)\/dataPoints(:reconcile)?$/.exec(p);
    if (m) {
      assert.equal(init.method ?? 'GET', 'GET');
      const f = u.searchParams.get('filter');
      const fm = /^([a-z0-9_.]+) >= "(\d{4}-\d\d-\d\d)" AND \1 < "(\d{4}-\d\d-\d\d)"$/.exec(f);
      assert.ok(fm, `filtr ${f}`);
      assert.ok(Number(u.searchParams.get('pageSize')) > 0, 'pageSize vždy výslovně');
      const days = range(fm[2], fm[3]);
      const type = m[1];
      const daily = {
        'daily-resting-heart-rate': d => ({ dailyRestingHeartRate: { date: ymd(d), beatsPerMinute: '54' } }),
        'daily-heart-rate-variability': d => ({ dailyHeartRateVariability: { date: ymd(d), averageHeartRateVariabilityMilliseconds: 41.3 } }),
        'daily-oxygen-saturation': d => ({ dailyOxygenSaturation: { date: ymd(d), averagePercentage: 95.8, lowerBoundPercentage: 93.1 } }),
        'daily-respiratory-rate': d => ({ dailyRespiratoryRate: { date: ymd(d), breathsPerMinute: 14.2 } }),
        'daily-sleep-temperature-derivations': d => ({ dailySleepTemperatureDerivations: { date: ymd(d), nightlyTemperatureCelsius: 34.1, baselineTemperatureCelsius: 33.9 } }),
        'daily-vo2-max': d => ({ dailyVo2Max: { date: ymd(d), vo2Max: 44.1 } }),
      }[type];
      if (daily) return json(200, { dataPoints: days.map(d => daily(d)), nextPageToken: '' });
      if (type === 'weight') return json(200, { dataPoints: days.includes('2026-12-20') ? [{ weight: { sampleTime: { physicalTime: '2026-12-20T06:10:00Z', utcOffset: '3600s' }, weightGrams: 82100 } }] : [] });
      if (type === 'sleep') {
        assert.equal(fm[1], 'sleep.interval.civil_end_time', 'spánek jen podle konce');
        const all = days.flatMap(d => {
          const prev = addDays(d, -1);
          const night = { dataPointName: `users/111/dataTypes/sleep/dataPoints/${diffDays('2026-01-01', d)}`, sleep: {
            interval: { startTime: `${prev}T21:57:30Z`, startUtcOffset: '3600s', endTime: `${d}T05:41:30Z`, endUtcOffset: '3600s' }, type: 'STAGES',
            stages: [{ startTime: `${prev}T21:57:30Z`, endTime: `${prev}T22:20:00Z`, type: 'LIGHT' }, { startTime: `${prev}T22:20:00Z`, endTime: `${prev}T23:05:00Z`, type: 'DEEP' }],
            metadata: { processed: true, mainSleep: true },
            summary: { minutesInSleepPeriod: '464', minutesAsleep: '407', minutesAwake: '57', stagesSummary: [{ type: 'LIGHT', minutes: '199' }, { type: 'DEEP', minutes: '114' }, { type: 'REM', minutes: '94' }, { type: 'AWAKE', minutes: '57' }] } } };
          const nap = d === '2026-12-20' ? [{ dataPointName: 'users/111/dataTypes/sleep/dataPoints/9', sleep: { interval: { startTime: `${d}T13:00:00Z`, endTime: `${d}T13:30:00Z`, endUtcOffset: '3600s' }, type: 'CLASSIC', metadata: { processed: true }, summary: { minutesInSleepPeriod: '30', minutesAsleep: '25' } } }] : [];
          return [night, ...nap];
        });
        const token = u.searchParams.get('pageToken');
        const start = token ? Number(token) : 0;
        const page = all.slice(start, start + 2);
        return json(200, { dataPoints: page, nextPageToken: start + 2 < all.length ? String(start + 2) : '' });
      }
      if (type === 'exercise') {
        return json(200, { dataPoints: days.includes('2026-12-20') ? [{ dataPointName: 'users/111/dataTypes/exercise/dataPoints/3054', exercise: { interval: { startTime: '2026-12-20T09:00:00Z', startUtcOffset: '3600s', endTime: '2026-12-20T09:42:00Z' }, exerciseType: 'WALKING', displayName: 'Walking', activeDuration: '2400s', metricsSummary: { caloriesKcal: 210, distanceMillimeters: 3400000, steps: '4650', averageHeartRateBeatsPerMinute: '104', activeZoneMinutes: '12' } } }] : [] });
      }
    }
    return json(404, { error: { message: 'neznámé' } });
  }
  return g;
}

async function ready(t, { clock = fakeClock(Date.parse('2026-12-21T09:00:00+01:00')), ...opts } = {}) {
  const g = fakeGoogle();
  const app = await createTestApp({ modules: [google, createZarizeni({ historyPauseMs: 0, ...opts })], fetchImpl: g.fetch, clock });
  t.after(app.close);
  await app.setup();
  return { app, g, clock };
}

async function connect(app) {
  const s = await app.post('/api/google/health/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const a = new URL(s.json.url);
  const back = new URL('http://127.0.0.1:8421/');
  back.searchParams.set('state', a.searchParams.get('state'));
  back.searchParams.set('code', '4/0Akod');
  await app.sudo(); const r = await app.post('/api/google/health/dokoncit', { url: back.href });
  assert.equal(r.status, 200, r.text);
}

async function until(fn, what, ms = 10_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`nedočkal jsem se: ${what} ${JSON.stringify(v)}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

const stav = async app => (await app.get('/api/zarizeni/stav')).json;
const days = async (app, from, to) => Object.fromEntries((await app.get(`/api/zarizeni/dny?od=${from}&do=${to}`)).json.map(d => [d.day, d]));

test('po připojení hned synchronizace: týden dat, součty, denní hodnoty, spánek, cvičení, tep po 5 min', async t => {
  const { app, g } = await ready(t);
  await connect(app);
  const s = await until(async () => { const x = await stav(app); return x.google.lastOkAt ? x : (x.google.error ? JSON.stringify(x.google) : null); }, "první synchronizace");
  assert.deepEqual(g.errors, []);
  assert.equal(s.google.lastSyncTime, '2026-12-21T07:05:00.000Z');
  assert.deepEqual(s.google.devices.map(d => [d.version, d.battery]), [['Fitbit Air', 88]]);
  const d = await days(app, '2026-12-15', '2026-12-21');
  assert.deepEqual(Object.keys(d), range('2026-12-15', '2026-12-22'), 'první běh dne = 7 dní');
  const x = d['2026-12-19'];
  assert.deepEqual([x.steps, x.distanceM, x.kcal, x.activeKcal, x.azm, x.hrAvg, x.hrMin, x.hrMax], [10_352, 6000, 2300, 500, 22, 66.4, 48, 150]);
  assert.deepEqual([x.rhr, x.hrv, x.spo2Avg, x.spo2Min, x.resp, x.skinTempDelta, x.vo2max], [54, 41.3, 95.8, 93.1, 14.2, 0.2, 44.1]);
  assert.deepEqual([x.sleepMin, x.inBedMin, x.deepMin, x.remMin, x.lightMin, x.awakeMin, x.sleepEnd], [407, 464, 114, 94, 199, 57, '2026-12-19T05:41:30.000Z']);
  assert.equal(x.src.steps, 'google');
  assert.equal(d['2026-12-20'].steps, null, 'nenošený náramek = bez dat, ne nula');
  assert.equal(d['2026-12-20'].weight, 82.1);
  const sl = (await app.get('/api/zarizeni/spanek?od=2026-12-20&do=2026-12-20')).json;
  assert.deepEqual(sl.map(s => [s.src, s.main, s.sleepMin]).sort(), [['google', false, 25], ['google', true, 407]]);
  const ex = (await app.get('/api/zarizeni/cviceni?od=2026-12-20&do=2026-12-20')).json;
  assert.deepEqual(ex.map(w => [w.label, w.minutes, w.distanceM, w.steps, w.hrAvg, w.azm]), [['Chůze', 40, 3400, 4650, 104, 12]]);
  const hr = (await app.get('/api/zarizeni/tep/2026-12-20')).json;
  assert.equal(hr.src, 'google');
  assert.equal(hr.v.filter(v => v === 61).length, 288);
  assert.ok((await app.get('/api/zarizeni/tep/2026-12-21')).json.v.slice(0, 100).every(v => v === 61));
  // čte se jen: POST výhradně pro součty
  for (const c of g.api.filter(c => c.method !== 'GET')) assert.match(c.path, /:(dailyRollUp|rollUp)$/);
  for (const c of g.api.filter(c => /dailyRollUp/.test(c.path))) assert.ok(diffDays(dayOf(c.body.range.start.date), dayOf(c.body.range.end.date)) <= (MAX[c.path.split('/')[5]] ?? 90));
});

test('přednost: google před telefonem, telefon jen kde google nemá data, ruční váha před oběma', async t => {
  const { app } = await ready(t, { clock: fakeClock(Date.parse('2026-12-21T08:00:00+01:00')) });
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  assert.equal((await app.sudo()).status, 200);
  const token = (await app.post('/api/zarizeni/telefon')).json.token;
  for (const f of ['01', '02']) assert.equal((await app.request('POST', '/ingest/hc', { token: null, body: load(f), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } })).status, 200);
  await app.post('/api/zarizeni/mereni', { kind: 'vaha', at: '2026-12-20T06:00:00.000Z', value: 81.5 });
  await new Promise(r => setTimeout(r, 100));
  const d = await days(app, '2026-12-20', '2026-12-21');
  assert.deepEqual([d['2026-12-21'].steps, d['2026-12-21'].src.steps], [10_354, 'google']);
  assert.deepEqual([d['2026-12-20'].steps, d['2026-12-20'].src.steps], [8420, 'telefon'], 'google pro 20. 12. kroky nemá');
  assert.deepEqual([d['2026-12-21'].sleepMin, d['2026-12-21'].src.sleep], [407, 'google'], 'nikdy 444,5 z telefonu ani součet');
  assert.deepEqual([d['2026-12-20'].weight, d['2026-12-20'].src.weight], [81.5, 'rucne']);
  assert.deepEqual([d['2026-12-21'].weight, d['2026-12-21'].src.weight], [78.4, 'telefon']);
  // vrstvy zůstávají vedle sebe a jde je zobrazit
  const layered = (await app.get('/api/zarizeni/dny?od=2026-12-21&do=2026-12-21&vrstvy=1')).json[0];
  assert.equal(layered.layers.telefon.steps, 980);
  assert.equal(layered.layers.google.steps, 10_354);
});

test('každých 30 min: beze změny lastSyncTime jen dotaz na zařízení; po změně 3 dny; další den znovu 7 dní', async t => {
  const { app, g, clock } = await ready(t);
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  const tick = async () => { app.app.scheduler.tick(); await app.app.scheduler.idle(); };
  clock.tick(34 * 60_000);
  await app.unlock();
  let n = g.api.length;
  await tick();
  assert.deepEqual(g.api.slice(n).map(c => c.path), ['/v4/users/me/pairedDevices']);
  g.lastSync = '2026-12-21T08:20:00Z';
  clock.tick(34 * 60_000);
  await app.unlock();
  n = g.api.length;
  await tick();
  const steps = g.api.slice(n).find(c => c.path.endsWith('steps/dataPoints:dailyRollUp'));
  assert.deepEqual([steps.body.range.start.date, steps.body.range.end.date], [ymd('2026-12-19'), ymd('2026-12-22')], 'dnešek a 2 dny zpět, konec se nepočítá');
  assert.equal((await stav(app)).google.lastSyncTime, '2026-12-21T08:20:00.000Z');
  clock.tick(24 * 3600_000);
  await app.unlock();
  n = g.api.length;
  await tick();
  const weekly = g.api.slice(n).find(c => c.path.endsWith('steps/dataPoints:dailyRollUp'));
  assert.deepEqual(weekly.body.range.start.date, ymd('2026-12-16'), 'jednou denně 7 dní i beze změny');
});

test('dotažení historie po dávkách s postupem; přerušení a navázání', async t => {
  const { app } = await ready(t, { historyPauseMs: 0, historyChunkDays: 30 });
  assert.equal((await app.post('/api/zarizeni/historie', { days: 60 })).json.code, 'NOT_CONNECTED');
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  assert.equal((await app.post('/api/zarizeni/historie', { days: 3 })).status, 422);
  const r = await app.post('/api/zarizeni/historie', { days: 60 });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.from, r.json.to], ['2026-10-22', '2026-12-20']);
  const h = await until(async () => { const x = (await stav(app)).history; return x?.status === 'hotovo' && x; }, 'historie');
  assert.deepEqual([h.done, h.total, h.doneFrom], [2, 2, '2026-10-22']);
  const d = await days(app, '2026-10-22', '2026-10-22');
  assert.equal(d['2026-10-22'].steps, 10_000 + diffDays('2026-01-01', '2026-10-22'));
});

test('přerušení dotahování a pokračování od místa, kde skončilo', async t => {
  const { app } = await ready(t, { historyPauseMs: 60_000, historyChunkDays: 30 });
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  await app.post('/api/zarizeni/historie', { days: 90 });
  await until(async () => (await stav(app)).history?.done === 1, 'první dávka');
  assert.equal((await app.post('/api/zarizeni/historie', { days: 90 })).json.code, 'BUSY');
  const stop = await app.del('/api/zarizeni/historie');
  assert.equal(stop.json.history.status, 'zastaveno');
  const again = await app.post('/api/zarizeni/historie', { days: 90 });
  assert.equal(again.json.to, addDays(stop.json.history.doneFrom, -1), 'navazuje na hotovou část');
  await app.del('/api/zarizeni/historie');
});

test('vypnutí serveru během dotahování: po startu stav „přerušeno“ a další spuštění naváže', async t => {
  const { app } = await ready(t, { historyPauseMs: 60_000, historyChunkDays: 30 });
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  await app.post('/api/zarizeni/historie', { days: 90 });
  await until(async () => (await stav(app)).history?.done === 1, 'první dávka');
  await app.restart();
  assert.equal((await app.unlock()).status, 200);
  const h = await until(async () => { const x = (await stav(app)).history; return x?.status !== 'bezi' && x; }, 'stav po startu');
  assert.deepEqual([h.status, h.running, h.done], ['preruseno', false, 1]);
  const again = await app.post('/api/zarizeni/historie', { days: 90 });
  assert.equal(again.json.to, addDays(h.doneFrom, -1), 'navazuje na hotovou část');
  await app.del('/api/zarizeni/historie');
});

/** 429 s retry-after u součtu kroků v dávkách historie (rozsah začíná před prosincem). */
const busyOnce = (n = 1) => { let left = n; return (u, body) => (u.pathname.endsWith('/steps/dataPoints:dailyRollUp') && body.range.start.date.month < 12 && left-- > 0 ? json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, { 'retry-after': '30' }) : null); };

test('přechodná chyba Googlu při dotahování: počká na povolený čas a dávku zopakuje', async t => {
  const clock = fakeClock(Date.parse('2026-12-21T09:00:00+01:00'));
  const waits = [];
  const { app, g } = await ready(t, { clock, historyChunkDays: 30, wait: async ms => { waits.push(ms); clock.tick(ms); } });
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  g.fail = busyOnce();
  assert.equal((await app.post('/api/zarizeni/historie', { days: 120 })).status, 200);
  const h = await until(async () => { const x = (await stav(app)).history; return x && x.status !== 'bezi' && x; }, 'konec dotahování');
  assert.deepEqual([h.status, h.done, h.total, h.error], ['hotovo', 4, 4, null]);
  assert.equal(waits.length, 1, 'jedno čekání');
  assert.ok(waits[0] >= 30_000 && waits[0] <= 15 * 60_000, `čekání ${waits[0]} ms podle retry-after`);
  assert.equal((await days(app, '2026-08-23', '2026-08-23'))['2026-08-23'].steps, 10_000 + diffDays('2026-01-01', '2026-08-23'));
});

test('opakovaně nedostupný Google: dotahování skončí chybou TEMP a nové spuštění naváže', async t => {
  const clock = fakeClock(Date.parse('2026-12-21T09:00:00+01:00'));
  const waits = [];
  const { app, g } = await ready(t, { clock, historyChunkDays: 30, wait: async ms => { waits.push(ms); } });
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  g.fail = busyOnce(Infinity);
  await app.post('/api/zarizeni/historie', { days: 120 });
  const h = await until(async () => { const x = (await stav(app)).history; return x && x.status !== 'bezi' && x; }, 'konec dotahování');
  assert.deepEqual([h.status, h.error?.code, h.done], ['chyba', 'TEMP', 0]);
  assert.ok(waits.length >= 3 && waits.length <= 10, `omezený počet pokusů (${waits.length})`);
  g.fail = null;
  clock.tick(2 * 3600_000);
  await app.unlock();
  assert.equal((await app.post('/api/zarizeni/historie', { days: 120 })).status, 200);
  const h2 = await until(async () => { const x = (await stav(app)).history; return x && x.startedAt !== h.startedAt && x.status !== 'bezi' && x; }, 'druhé dotahování');
  assert.deepEqual([h2.status, h2.error], ['hotovo', null]);
});

test('invalid_grant při synchronizaci: chyba ve stavu, Dnes „Znovu připojit Google“, data zůstávají', async t => {
  const { app, g, clock } = await ready(t);
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  clock.tick(2 * 3600_000);
  await app.unlock();
  g.dead = true;
  const r = await app.post('/api/zarizeni/synchronizovat');
  assert.equal(r.status, 200);
  assert.equal(r.json.error, 'REAUTH');
  const items = (await app.get('/api/dnes')).json.items;
  assert.ok(items.some(i => i.title === 'Znovu připojit Google'));
  assert.equal((await days(app, '2026-12-19', '2026-12-19'))['2026-12-19'].steps, 10_352);
  assert.equal((await app.post('/api/zarizeni/synchronizovat')).json.skipped, 'znovu');
});

test('účet nepropojený s Google Health a náramek bez synchronizace přes den', async t => {
  const { app, g, clock } = await ready(t);
  g.lastSync = '2026-12-19T07:05:00Z';
  await connect(app);
  await until(async () => (await stav(app)).google.lastOkAt, 'synchronizace');
  const items = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'zarizeni');
  assert.deepEqual(items.map(i => i.title), ['Náramek se déle než den nesynchronizoval']);
  g.notLinked = true;
  clock.tick(60_000);
  const r = await app.post('/api/zarizeni/synchronizovat');
  assert.equal(r.json.error, 'ACCOUNT_NOT_LINKED');
  assert.equal((await stav(app)).google.error.code, 'ACCOUNT_NOT_LINKED');
});

test('bez modulu google stránka zařízení funguje a synchronizace se jen přeskočí', async t => {
  const app = await createTestApp({ modules: [createZarizeni()], clock: fakeClock() });
  t.after(app.close);
  await app.setup();
  const s = await stav(app);
  assert.equal(s.google.state, 'nepripojeno');
  assert.equal(s.google.module, false);
  assert.equal((await app.post('/api/zarizeni/synchronizovat')).json.code, 'NOT_CONNECTED');
  assert.deepEqual((await app.get('/api/zarizeni/souvislosti')).json.items, []);
});
