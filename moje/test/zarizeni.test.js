// Modul zarizeni: příjem z telefonu (POST /ingest/hc) včetně testovacích vektorů,
// přednost zdrojů, ruční měření, osobní normál s neutrálním upozorněním a souvislosti. Bez sítě, falešné hodiny.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';
import { createZarizeni } from '../../finterm-terminal/hooks/moje/lib/mod/zarizeni.js';
import { merge } from '../../finterm-terminal/hooks/moje/lib/mod/zarizeni/days.js';
import { analyze, factors } from '../../finterm-terminal/hooks/moje/lib/mod/zarizeni/souvislosti.js';
import { bh, compare, normalOf } from '../../finterm-terminal/hooks/moje/lib/mod/zarizeni/stats.js';
import { addDays, dayStart } from '../../finterm-terminal/hooks/moje/lib/util.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'zarizeni');
const load = n => fs.readFileSync(path.join(FIX, fs.readdirSync(FIX).find(f => f.startsWith(n))), 'utf8');
const MORNING = Date.parse('2026-12-21T08:00:00+01:00');

async function ready(t, { clock = fakeClock(MORNING), modules = [], fetchImpl } = {}) {
  const app = await createTestApp({ modules: [...modules, createZarizeni({ historyPauseMs: 0 })], clock, ...(fetchImpl ? { fetchImpl } : {}) });
  t.after(app.close);
  await app.setup();
  return app;
}

async function phoneToken(app) {
  assert.equal((await app.sudo()).status, 200);
  const r = await app.post('/api/zarizeni/telefon');
  assert.equal(r.status, 200);
  assert.match(r.json.token, /^[A-Za-z0-9_-]{43}$/);
  return r.json.token;
}

const send = (app, token, body, { header = 'bearer' } = {}) => app.request('POST', '/ingest/hc', {
  token: null, body, headers: { 'Content-Type': 'application/json; charset=utf-8', ...(header === 'bearer' ? { Authorization: `Bearer ${token}` } : { 'X-Api-Key': token }) },
});
const days = async (app, from, to) => Object.fromEntries((await app.get(`/api/zarizeni/dny?od=${from}&do=${to}`)).json.map(d => [d.day, d]));

test('příjem z telefonu: token jen s heslem, Bearer i X-Api-Key, ověření před čtením těla, zamčeno = 503', async t => {
  const app = await ready(t);
  assert.equal((await send(app, 'x'.repeat(43), load('01'))).status, 401, 'bez nastaveného tokenu');
  assert.equal((await app.post('/api/zarizeni/telefon')).json.code, 'SUDO');
  const token = await phoneToken(app);
  assert.equal((await send(app, token, load('05'))).status, 200);
  assert.equal((await send(app, token, load('05'), { header: 'key' })).status, 200);
  assert.equal((await send(app, 'y'.repeat(43), load('01'))).status, 401);
  // špatný token: odpověď dřív, než by se tělo četlo (nečitelný JSON by jinak dal 400)
  assert.equal((await send(app, 'y'.repeat(43), '{nesmysl')).status, 401);
  assert.equal((await app.request('POST', '/ingest/hc', { token: null, body: load('05'), headers: { 'Content-Type': 'application/json' } })).status, 401);
  // aplikační token na strojové trase neplatí
  assert.equal((await app.request('POST', '/ingest/hc', { body: load('05'), headers: { 'Content-Type': 'application/json' } })).status, 401);
  assert.equal((await send(app, token, '{nesmysl')).status, 400);
  assert.equal((await send(app, token, '[1,2]')).status, 400);
  assert.equal((await send(app, token, '{"steps":[]}')).status, 400, 'bez času dávky');
  assert.equal((await send(app, token, JSON.stringify({ timestamp: '2026-12-21T07:40:12+01:00', steps: { count: 1 } }))).status, 400, 'typ dat musí být seznam');
  const st = (await app.get('/api/zarizeni/telefon')).json;
  assert.equal(st.configured, true);
  assert.ok(!JSON.stringify(st).includes(token), 'token se ukáže jen jednou');
  await app.post('/api/lock', { full: true });
  assert.equal((await send(app, token, load('01'))).status, 503, 'zamčená část: telefon data podrží');
  await app.unlock();
  assert.equal((await send(app, token, load('05'))).status, 200);
  assert.equal((await app.del('/api/zarizeni/telefon')).status, 200);
  assert.equal((await send(app, token, load('05'))).status, 401, 'odvolaný token');
  const audit = (await app.get('/api/audit')).json.filter(a => a.info.service === 'telefon').map(a => a.kind);
  assert.deepEqual(audit.sort(), ['sluzba.odpojena', 'sluzba.pripojena']);
});

test('příjem z telefonu: neznámé pole v kořeni dávku neodmítne, jen se přeskočí; verze a zóna se ořežou', async t => {
  const app = await ready(t);
  const token = await phoneToken(app);
  // nová verze HC Webhook může do kořene přidat cokoli; 400 by telefon posílal pořád dokola
  const batch = { ...JSON.parse(load('01')), app_version: `1.9.36-${'x'.repeat(80)}`, timezone: `Europe/Prague${'x'.repeat(100)}`, device_info: { model: 'Pixel 9' }, note: 'x'.repeat(500), build: 42, beta: true, hydration: [{ volume: 1 }] };
  const r = await send(app, token, JSON.stringify(batch));
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.counts.steps, 3);
  assert.deepEqual([...r.json.unknown].sort(), ['beta', 'bmi', 'build', 'device_info', 'height', 'hydration', 'note']);
  assert.equal((await days(app, '2026-12-19', '2026-12-21'))['2026-12-19'].steps, 6120, 'data z dávky se uložila');
  const st = (await app.get('/api/zarizeni/telefon')).json;
  assert.deepEqual([...st.lastUnknown].sort(), ['beta', 'bmi', 'build', 'device_info', 'height', 'hydration', 'note']);
  // známá pole dál hlídá schéma: datový typ musí být seznam a čas dávky text
  assert.equal((await send(app, token, JSON.stringify({ ...batch, sleep: { id: 1 } }))).status, 400);
  assert.equal((await send(app, token, JSON.stringify({ ...batch, timestamp: 1 }))).status, 400);
  // neznámých polí je v diagnostice nejvýš 50 a název nejvýš 40 znaků
  const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`pole_${i}_${'y'.repeat(60)}`, { i }]));
  const r2 = await send(app, token, JSON.stringify({ ...batch, ...many }));
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.unknown.length, 50);
  assert.ok(r2.json.unknown.every(k => k.length <= 40));
});

test('tlačítko Test v telefonu: nic se neuloží, jen „test dorazil“', async t => {
  const app = await ready(t);
  const token = await phoneToken(app);
  const r = await send(app, token, load('05'));
  assert.deepEqual(r.json, { ok: true, test: true });
  assert.deepEqual((await app.get('/api/zarizeni/dny?od=2026-12-01&do=2026-12-31')).json, []);
  const st = (await app.get('/api/zarizeni/telefon')).json;
  assert.equal(st.lastTestAt, new Date(MORNING).toISOString());
  assert.equal(st.lastReceivedAt, null);
});

test('testovací vektory 01 → 02: součet se nahradí, koš tepu přepíše, spánek podle id, smazání', async t => {
  const app = await ready(t);
  const token = await phoneToken(app);
  const r1 = await send(app, token, load('01'));
  assert.equal(r1.status, 200);
  assert.equal(r1.json.counts.steps, 3);
  assert.equal(r1.json.skipped, 0);
  let d = await days(app, '2026-12-19', '2026-12-21');
  assert.equal(d['2026-12-19'].steps, 6120);
  assert.equal(d['2026-12-19'].stepsFull, false);
  assert.equal(d['2026-12-20'].steps, 8420);
  assert.equal(d['2026-12-20'].stepsFull, true);
  assert.equal(d['2026-12-21'].steps, 312);
  assert.equal(d['2026-12-20'].rhr, 57);
  assert.equal(d['2026-12-20'].hrv, null, 'HRV z 23:35 patří až dni probuzení');

  assert.equal((await send(app, token, load('02'))).status, 200);
  d = await days(app, '2026-12-19', '2026-12-21');
  const x = d['2026-12-21'];
  assert.deepEqual(
    [x.steps, x.distanceM, x.kcal, x.kcalEstimate, x.hrAvg, x.hrMin, x.hrMax, x.rhr, x.hrv, x.spo2Avg, x.spo2Min, x.resp, x.skinTempDelta, x.bpSys, x.bpDia, x.weight, x.bodyFat],
    [980, 215, 1921, true, 70, 49, 101, 56, 44, 95.5, 93, 14.6, -0.12, 122, 80, 78.4, 18.2]);
  assert.deepEqual([x.sleepStart, x.sleepEnd, x.inBedMin, x.sleepMin, x.awakeMin, x.lightMin, x.deepMin, x.remMin],
    ['2026-12-20T21:58:30.000Z', '2026-12-21T05:44:00.000Z', 465.5, 444.5, 21, 285.5, 86, 73]);
  assert.equal(x.src.steps, 'telefon');
  assert.equal(d['2026-12-20'].rhr, null, 'smazaný klidový tep zmizí');
  const sleeps = (await app.get('/api/zarizeni/spanek?od=2026-12-21&do=2026-12-21')).json;
  assert.equal(sleeps.length, 1);
  assert.equal(sleeps[0].sleepMin, 444.5);
  assert.ok(sleeps[0].stages.length >= 10);
  const ex = (await app.get('/api/zarizeni/cviceni?od=2026-12-20&do=2026-12-20')).json;
  assert.deepEqual(ex.map(w => [w.label, w.minutes, w.title, w.hrAvg]), [['Běh', 34.5, 'Večerní běh', 148]]);
  const hr = (await app.get('/api/zarizeni/tep/2026-12-21')).json;
  assert.equal(hr.v.length, 288);
  assert.equal(hr.v[3 * 12 + 2], 52.5, '3:10 a 3:11 v jednom pětiminutovém okně');

  // opakování a starší dávka po novější nic nezmění
  const before = JSON.stringify(await days(app, '2026-12-19', '2026-12-21'));
  await send(app, token, load('02'));
  assert.equal(JSON.stringify(await days(app, '2026-12-19', '2026-12-21')), before);
  await send(app, token, load('01'));
  const after = await days(app, '2026-12-19', '2026-12-21');
  assert.equal(after['2026-12-21'].steps, 980);
  assert.equal(after['2026-12-21'].sleepMin, 444.5);
});

test('vektory: UTC dá totéž, oprava starého dne vyhraje širším pokrytím, změny času 23/25 h', async t => {
  const app = await ready(t);
  const token = await phoneToken(app);
  await send(app, token, load('01'));
  await send(app, token, load('06'));
  const d = await days(app, '2026-12-19', '2026-12-21');
  assert.equal(d['2026-12-21'].steps, 980);
  assert.equal(d['2026-12-21'].sleepMin, 444.5);
  await send(app, token, load('07'));
  const e = await days(app, '2026-12-19', '2026-12-21');
  assert.equal(e['2026-12-19'].steps, 9315);
  assert.equal(e['2026-12-19'].stepsFull, true);
  assert.equal(e['2026-12-21'].steps, 2400);
  await send(app, token, load('04a'));
  await send(app, token, load('04b'));
  const autumn = (await days(app, '2026-10-25', '2026-10-25'))['2026-10-25'];
  assert.equal(autumn.stepsFull, true);
  assert.equal(autumn.inBedMin, 540);
  const spring = (await days(app, '2026-03-29', '2026-03-29'))['2026-03-29'];
  assert.equal(spring.stepsFull, true);
  assert.equal(spring.inBedMin, 420);
  assert.equal(spring.deepMin, null, 'spánek bez fází');
  assert.equal((dayStart('2026-10-26') - dayStart('2026-10-25')) / 3600_000, 25);
});

test('surové kroky ze dvou aplikací: jeden zdroj, nikdy součet; vadná položka se přeskočí', async t => {
  const app = await ready(t, { clock: fakeClock(Date.parse('2026-12-16T09:00:00+01:00')) });
  const token = await phoneToken(app);
  const p = JSON.parse(load('03'));
  p.steps.push({ count: -5, start_time: '2026-12-15T10:00:00+01:00', end_time: '2026-12-15T10:05:00+01:00' }, { count: 10, start_time: '2026-12-15T10:00:00', end_time: '2026-12-15T10:05:00' });
  p.hydration = [{ volume: 1 }];
  const r = await send(app, token, JSON.stringify(p));
  assert.equal(r.status, 200);
  assert.equal(r.json.skipped, 2);
  assert.deepEqual(r.json.unknown, ['hydration']);
  const d = await days(app, '2026-12-14', '2026-12-15');
  assert.equal(d['2026-12-14'].steps, 500, 'interval přes půlnoc poměrem času');
  assert.equal(d['2026-12-15'].steps, 4500, 'jen Fitbit, ne 8200');
});

test('přednost zdrojů: ručně > google > telefon, skupiny se nemíchají, nic se nesčítá', () => {
  const r = merge({ day: '2026-12-20', layers: {
    telefon: { steps: 9000, weight: 80, sleepMin: 400, sleepStart: '2026-12-19T22:00:00.000Z', deepMin: 60, hrAvg: 70, hrMin: 50, hrMax: 120 },
    google: { steps: 8500, sleepMin: 410, sleepStart: '2026-12-19T22:30:00.000Z', deepMin: null, hrAvg: null },
    rucne: { weight: 79.4 },
  } });
  assert.equal(r.steps, 8500);
  assert.equal(r.src.steps, 'google');
  assert.equal(r.weight, 79.4);
  assert.equal(r.src.weight, 'rucne');
  assert.equal(r.sleepMin, 410);
  assert.equal(r.deepMin, null, 'hluboký spánek z téhož zdroje jako délka');
  assert.equal(r.src.sleep, 'google');
  assert.deepEqual([r.hrAvg, r.hrMin, r.hrMax, r.src.hr], [70, 50, 120, 'telefon']);
});

test('ruční měření: kontrola hodnot, přednost před telefonem, koš a návrat po smazání', async t => {
  const app = await ready(t);
  const token = await phoneToken(app);
  await send(app, token, load('01'));
  const at = '2026-12-21T06:30:00.000Z';
  assert.equal((await app.post('/api/zarizeni/mereni', { kind: 'tlak', at, value: 130 })).json.field, 'value2');
  assert.equal((await app.post('/api/zarizeni/mereni', { kind: 'vaha', at, value: 900 })).json.field, 'value');
  assert.equal((await app.post('/api/zarizeni/mereni', { kind: 'vaha', at: '2027-01-05T06:00:00.000Z', value: 80 })).json.field, 'at');
  assert.equal((await app.post('/api/zarizeni/mereni', { kind: 'vaha', at, value: 80, navic: 1 })).status, 422);
  const w = await app.post('/api/zarizeni/mereni', { kind: 'vaha', at, value: 77.9, note: 'ráno' });
  assert.equal(w.status, 200);
  assert.equal(w.json.day, '2026-12-21');
  await app.post('/api/zarizeni/mereni', { kind: 'tlak', at, value: 128, value2: 84, pulse: 60 });
  await app.post('/api/zarizeni/mereni', { kind: 'cukr', at, value: 5.4, context: 'nalacno' });
  // den se přepočítává po odpovědi; čeká se na podmínku, ne pevnou dobu (zatížený stroj)
  const dayWhen = async cond => { for (const end = Date.now() + 15_000; ; await new Promise(r => setTimeout(r, 20))) { const x = (await days(app, '2026-12-21', '2026-12-21'))['2026-12-21']; if (cond(x) || Date.now() > end) return x; } };
  let d = await dayWhen(x => x?.src?.weight === 'rucne' && x.src.bp === 'rucne');
  assert.deepEqual([d.weight, d.src.weight, d.bpSys, d.bpDia, d.src.bp], [77.9, 'rucne', 128, 84, 'rucne']);
  assert.equal((await app.get('/api/zarizeni/mereni')).json.length, 3);
  assert.equal((await app.del(`/api/zarizeni/mereni/${w.json.id}`)).status, 200);
  d = await dayWhen(x => x?.src?.weight === 'telefon');
  assert.deepEqual([d.weight, d.src.weight], [78.4, 'telefon']);
  app.clock.tick(6 * 60_000);
  assert.equal((await app.del(`/api/zarizeni/mereni/${w.json.id}/natrvalo`)).json.code, 'SUDO', 'trvalé smazání jen s heslem');
});

/** 60+ dní umělých dat: klidový tep 54–56, poslední dva dny 62. */
async function seedNormal(app, { lastTwo = [62, 63], n = 62 } = {}) {
  const today = '2026-12-21';
  const recs = [];
  for (let i = n; i >= 0; i--) {
    const day = addDays(today, -i);
    const rhr = i === 1 ? lastTwo[0] : i === 0 ? lastTwo[1] : 54 + (i % 3);
    recs.push(merge({ day, layers: { google: { rhr, hrv: 40 + (i % 5), steps: 8000 } } }));
  }
  await app.ctx.col('daily').putMany(recs);
}

test('osobní normál: medián a 10.–90. percentil, nejméně 14 dní; odchylka 2 dny po sobě v Dnes a neutrální upozornění', async t => {
  const sent = [];
  const fetchImpl = fakeFetch((url, init) => { sent.push({ url, body: String(init.body ?? '') }); return { ok: true }; });
  const app = await ready(t, { fetchImpl, clock: fakeClock(Date.parse('2026-12-21T09:30:00+01:00')) });
  assert.deepEqual(normalOf([1, 2, 3]), null);
  assert.deepEqual(normalOf(Array.from({ length: 14 }, (_, i) => i + 1)), { median: 7.5, lo: 2.3, hi: 12.7, n: 14 });
  await app.put('/api/nastaveni', { notify: { channel: 'ntfy', ntfy: { url: 'https://ntfy.example.com', topic: 'moje' } } });
  await seedNormal(app);
  const n = (await app.get('/api/zarizeni/normal')).json;
  const rhr = n.metrics.find(m => m.key === 'rhr');
  assert.equal(rhr.normal.n, 60);
  assert.equal(n.deviations.length, 1);
  assert.equal(n.deviations[0].text, 'Klidový tep je druhý den vyšší než obvykle');
  const items = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'zarizeni');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Klidový tep je druhý den vyšší než obvykle');
  assert.match(items[0].sub, /62 a 63 tepů\/min, obvykle 54–56 tepů\/min\. Přehled vašich záznamů, ne lékařské hodnocení\./);
  // kontrola po nových datech pošle upozornění bez hodnot a bez zdravotních údajů, a jen jednou
  for (const value of [80.1, 80.3]) {
    assert.equal((await app.post('/api/zarizeni/mereni', { kind: 'vaha', at: '2026-12-21T07:00:00.000Z', value })).status, 200);
    await new Promise(r => setTimeout(r, 100));
  }
  const notes = sent.filter(s => s.url.startsWith('https://ntfy.example.com'));
  assert.equal(notes.length, 1);
  assert.equal(notes[0].body, 'Na stránce Zařízení je nové upozornění k nahlédnutí.');
});

test('odchylka jen jeden den, opačným směrem nebo bez 14 dní dat se nehlásí', async t => {
  const app = await ready(t);
  await seedNormal(app, { lastTwo: [55, 63] });
  assert.equal((await app.get('/api/zarizeni/normal')).json.deviations.length, 0);
  await seedNormal(app, { lastTwo: [40, 63] });
  assert.equal((await app.get('/api/zarizeni/normal')).json.deviations.length, 0);
  const b = await ready(t);
  await seedNormal(b, { n: 14 });
  assert.equal((await b.get('/api/zarizeni/normal')).json.deviations.length, 0, '12 dní normálu nestačí');
});

test('statistika: stálé semínko, permutační p a Benjamini–Hochberg', () => {
  const a = Array.from({ length: 20 }, (_, i) => 480 + (i % 7) * 5);
  const b = Array.from({ length: 40 }, (_, i) => 420 + (i % 9) * 5);
  const r1 = compare(a, b, { seed: 7 });
  const r2 = compare(a, b, { seed: 7 });
  assert.deepEqual(r1, r2, 'stejná data, stejný výsledek');
  assert.ok(r1.diff > 40 && r1.p < 0.01 && r1.ci[0] > 0);
  const same = compare(b.slice(0, 20), b.slice(20), { seed: 7 });
  assert.ok(same.p > 0.1);
  assert.deepEqual(bh([0.01, 0.04, 0.03, 0.2]).map(q => Math.round(q * 1000) / 1000), [0.04, 0.053, 0.053, 0.2]);
});

/** 150 dní: o víkendu se spí o hodinu déle, klidový tep na dni nezávisí. */
async function seedSleep(app) {
  const recs = [];
  for (let i = 150; i >= 0; i--) {
    const day = addDays('2026-12-21', -i);
    const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
    const weekend = wd === 0 || wd === 6;
    recs.push(merge({ day, layers: { google: { sleepMin: (weekend ? 480 : 420) + ((i * 7) % 11) - 5, rhr: 55 + ((i * 5) % 11) - 5, hrv: 40 + (i % 2 ? 6 : -6), steps: 8000 + ((i * 37) % 900) } } }));
  }
  await app.ctx.col('daily').putMany(recs);
}

test('souvislosti: jen q < 0,1 a věcný rozdíl, počty dní, věta o příčině; nic se neukládá', async t => {
  const app = await ready(t);
  await seedSleep(app);
  const started = Date.now();
  const r = (await app.get('/api/zarizeni/souvislosti')).json;
  assert.ok(Date.now() - started < 20_000);
  assert.equal(r.note, 'Souvislost neznamená příčinu.');
  assert.ok(r.tested >= 6);
  const hit = r.items.find(i => i.metric === 'sleepMin' && i.factor === 'vikend');
  assert.ok(hit, JSON.stringify(r.items));
  assert.ok(hit.q < 0.1);
  assert.ok(hit.diff >= 50 && hit.diff <= 70);
  assert.ok(hit.nA >= 10 && hit.nB >= 10);
  assert.ok(hit.ci[0] > 0);
  assert.equal(r.items.some(i => i.metric === 'rhr' && i.factor === 'vikend'), false, 'bez souvislosti se nic neukáže');
  // opakovaný dotaz dá totéž (stálé semínko)
  assert.deepEqual((await app.get('/api/zarizeni/souvislosti')).json.items, r.items);
});

test('souvislosti s deníkem: faktory ze zdravotní části jen v paměti dotazu, do ops se nic nezapíše', async t => {
  const diary = {
    name: 'denik-test',
    init(ctx) { ctx.collection('diary', { comp: 'private', schema: { type: 'object', properties: { date: { type: 'string', format: 'date' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['date'] } }); },
  };
  const app = await ready(t, { modules: [diary] });
  const recs = []; const notes = [];
  for (let i = 120; i >= 0; i--) {
    const day = addDays('2026-12-21', -i);
    const coffee = i % 3 === 0;
    recs.push(merge({ day, layers: { google: { hrv: coffee ? 30 + (i % 4) : 45 + (i % 4), sleepMin: 430 + (i % 5) } } }));
    notes.push({ date: day, tags: coffee ? ['Večerní káva'] : ['procházka'] });
  }
  await app.ctx.col('daily').putMany(recs);
  await app.ctx.col('diary').putMany(notes);
  const r = (await app.get('/api/zarizeni/souvislosti')).json;
  assert.equal(r.private, 'open');
  const hit = r.items.find(i => i.metric === 'hrv' && i.factor === 'denik:večerní káva');
  assert.ok(hit, JSON.stringify(r.items.map(i => i.factor)));
  assert.equal(hit.private, true);
  assert.equal(hit.factorLabel, 'Deník: Večerní káva');
  for (const name of ['daily', 'zarizeniState', 'sleeps', 'workouts', 'settings', 'audit']) {
    const c = app.ctx.col(name);
    assert.equal(c.comp, 'ops');
    assert.ok(!JSON.stringify(c.list()).toLowerCase().includes('káva'), `${name} nesmí obsahovat údaje z deníku`);
  }
  // bez deníku (zavřená část) se faktor vůbec nepočítá
  const facs = factors(['2026-12-20', '2026-12-21'], new Map(), { diary: undefined });
  assert.deepEqual(facs.map(f => f.id), ['vikend']);
  const empty = await analyze(new Map(), facs, { from: '2026-12-20', to: '2026-12-21', today: '2026-12-21' });
  assert.deepEqual(empty, { tested: 0, items: [] });
});

test('velká dávka (25 000 položek) projde a nezablokuje server', async t => {
  const app = await ready(t);
  const token = await phoneToken(app);
  const hr = [];
  const start = Date.parse('2026-12-04T00:00:00+01:00');
  for (let i = 0; i < 25_000; i++) hr.push({ time: new Date(start + i * 60_000).toISOString(), avg: 60 + (i % 20), min: 55, max: 80, bpm: 60 + (i % 20) });
  const body = JSON.stringify({ timestamp: '2026-12-21T07:40:12.345+01:00', app_version: '1.9.36', timezone: 'UTC', heart_rate: hr });
  assert.ok(body.length > 1024 * 1024, 'větší než běžný limit JSON');
  const t0 = Date.now();
  const r = await send(app, token, body);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.counts.heart_rate, 25_000);
  assert.ok(Date.now() - t0 < 60_000);
  assert.equal((await app.get('/api/zarizeni/stav')).status, 200);
  const d = await days(app, '2026-12-05', '2026-12-05');
  assert.ok(d['2026-12-05'].hrAvg > 60);
});
