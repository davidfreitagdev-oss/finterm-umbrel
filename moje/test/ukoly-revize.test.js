// Úkoly a termíny – regrese z revize: upozornění na termín v tiché době a restart v noci, měsíční opakování drží den
// v měsíci, vrácení staršího výskytu nic nezdvojí, souběžné ctx.api.ukoly.add se stejným zdrojem založí jeden úkol.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

const HOOK = 'http://hooks.example.com/moje';
const at = s => Date.parse(s);

async function ready(t, clock) {
  const app = await createTestApp({ modules: [ukoly], clock, fetchImpl: fakeFetch(() => ({ ok: true })) });
  t.after(app.close);
  await app.setup();
  return app;
}
const hooks = app => app.fetch.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.body).message);
async function runJobs(app) {
  if ((await app.get('/api/nastaveni')).status === 401) assert.equal((await app.unlock()).status, 200);
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
}

test('upozornění na termín: hranice předstihu v tiché době, restart v noci – upozornění přijde po tiché době, jednou', async t => {
  const clock = fakeClock(at('2026-12-21T20:00:00.000Z')); // 21:00 v Praze
  const app = await ready(t, clock);
  // výchozí tichá doba 22:00–07:00
  assert.equal((await app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK } } })).status, 200);
  await app.ctx.api.terminy.upsert({ sourceKey: 'doklad:pas', title: 'Cestovní pas Jan Příklad', neutral: 'Platnost dokladu', date: '2026-12-29', kind: 'doklad', leadDays: [7] });
  await runJobs(app);
  assert.deepEqual(hooks(app), [], 've 21:00 zbývá 8 dní');

  clock.set(at('2026-12-21T23:20:00.000Z')); // 0:20 – 7 dní, ale tichá doba
  await runJobs(app);
  assert.deepEqual(hooks(app), []);
  assert.deepEqual((await app.get('/api/terminy')).json[0].notified, [], 'v tiché době se nic neoznačí');

  clock.set(at('2026-12-22T02:00:00.000Z')); // restart ve 3:00
  await app.restart();
  assert.equal((await app.unlock()).status, 200);
  for (const ts of ['2026-12-22T05:00:00.000Z', '2026-12-22T06:30:00.000Z', '2026-12-22T07:30:00.000Z', '2026-12-22T09:00:00.000Z']) {
    clock.set(at(ts));
    await runJobs(app);
    await app.ctx.notify.flush();
  }
  assert.deepEqual(hooks(app), ['Platnost dokladu: za 7 dní'], 'po tiché době přesně jednou');
  assert.deepEqual((await app.get('/api/terminy')).json[0].notified, [7]);
});

test('měsíční opakování od 31. 1. drží konec měsíce (28. 2., 31. 3., 30. 4.), i když se výskyt splní dřív', async t => {
  const clock = fakeClock(at('2027-01-31T09:00:00.000Z'));
  const app = await ready(t, clock);
  const first = (await app.post('/api/tasks', { title: 'Zaplatit nájem', due: '2027-01-31', repeat: { every: 1, unit: 'mesic' }, done: false })).json;
  // další výskyt po splnění přes úpravu záznamu vzniká v posluchači změny, chvíli po odpovědi
  const open = async () => {
    for (let i = 0; i < 100; i++) {
      const list = (await app.get('/api/tasks')).json.filter(x => !x.done);
      if (list.length) return list;
      await new Promise(res => setTimeout(res, 20));
    }
    return [];
  };

  await app.post(`/api/tasks/${first.id}/hotovo`);
  let [next] = await open();
  assert.equal(next.due, '2027-02-28');
  // splnění přes úpravu záznamu (PUT) spouští totéž
  clock.set(at('2027-02-28T09:00:00.000Z'));
  assert.equal((await app.unlock()).status, 200);
  let r = await app.put(`/api/tasks/${next.id}`, { title: next.title, due: next.due, repeat: { every: 1, unit: 'mesic' }, done: true, rev: next.rev });
  assert.equal(r.status, 200, r.text);
  [next] = await open();
  assert.equal(next?.due, '2027-03-31');
  assert.equal(next.repeat.anchor, '2027-01-31', 'kotvu (první termín řady) určuje server');
  // splněno o týden dřív: další výskyt je až ten po tomto, ne tentýž den
  clock.set(at('2027-03-24T09:00:00.000Z'));
  assert.equal((await app.unlock()).status, 200);
  await app.post(`/api/tasks/${next.id}/hotovo`);
  [next] = await open();
  assert.equal(next.due, '2027-04-30');

  // změna termínu začne řadu od nového dne
  r = await app.put(`/api/tasks/${next.id}`, { title: next.title, due: '2027-05-15', repeat: next.repeat, done: false, rev: next.rev });
  assert.equal(r.json.repeat.anchor, '2027-05-15');
  assert.equal((await app.post('/api/tasks', { title: 'X', done: false, repeat: { every: 1, unit: 'mesic', anchor: 'zitra' } })).status, 422);
});

test('vrácení a nové splnění staršího výskytu nezaloží další výskyt navíc', async t => {
  const clock = fakeClock(at('2026-12-21T09:00:00.000Z'));
  const app = await ready(t, clock);
  const a = (await app.post('/api/tasks', { title: 'Zalít květiny', due: '2026-12-21', repeat: { every: 1, unit: 'tyden' }, done: false })).json;
  await app.post(`/api/tasks/${a.id}/hotovo`);
  const b = (await app.get('/api/tasks')).json.find(x => x.source?.ref === a.id);
  assert.equal(b.due, '2026-12-28');
  await app.post(`/api/tasks/${b.id}/hotovo`);
  await app.post(`/api/tasks/${a.id}/znovu`);
  await app.post(`/api/tasks/${a.id}/hotovo`);
  await new Promise(res => setTimeout(res, 50));
  const open = (await app.get('/api/tasks')).json.filter(x => !x.done).map(x => x.due);
  assert.deepEqual(open, ['2027-01-04'], 'jen jeden otevřený výskyt');
  // ani když je další výskyt v koši
  const c = (await app.get('/api/tasks')).json.find(x => !x.done);
  await app.del(`/api/tasks/${c.id}`);
  await app.post(`/api/tasks/${b.id}/znovu`);
  await app.post(`/api/tasks/${b.id}/hotovo`);
  await new Promise(res => setTimeout(res, 50));
  assert.deepEqual((await app.get('/api/tasks')).json.filter(x => !x.done), []);
});

test('souběžné ctx.api.ukoly.add se stejným zdrojem založí jediný úkol', async t => {
  const app = await ready(t, fakeClock());
  const add = () => app.ctx.api.ukoly.add({ title: 'Objednat se k zubaři', due: '2026-12-30', source: { type: 'poznamka', ref: 'abc' } });
  const list = await Promise.all([add(), add(), add()]);
  assert.equal(new Set(list.map(x => x.id)).size, 1);
  assert.equal((await app.get('/api/tasks')).json.length, 1);
});
