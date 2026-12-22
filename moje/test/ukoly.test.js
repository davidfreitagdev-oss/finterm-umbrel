// Úkoly a termíny: CRUD se schématem, opakování, ctx.api.ukoly/terminy, oznámení jednou za předstih i po restartu, Dnes, fronta při zavřené části.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly, { deadlineId } from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

const HOOK = 'http://hooks.example.com/moje';
const at = s => Date.parse(s);

async function ready(t, { clock = fakeClock(), modules = [ukoly] } = {}) {
  const fetchImpl = fakeFetch(() => ({ ok: true }));
  const app = await createTestApp({ modules, clock, fetchImpl });
  t.after(app.close);
  await app.setup();
  return app;
}
const hooks = app => app.fetch.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.body));
// opakovaná úloha běží poprvé hned po založení trezoru, další běh až po intervalu (30 min ± 10 %)
async function runJobs(app, ms = 40 * 60_000) {
  if (ms) app.clock.tick(ms);
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
  // posun hodin přes dobu nečinnosti ukončí relaci (15 min)
  if (ms) assert.equal((await app.unlock()).status, 200);
}
const webhook = app => app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK }, quietFrom: '', quietTo: '' } });

test('úkoly: schéma, hotovo, opakování bez zdvojení, verze a koš', async t => {
  const app = await ready(t);
  assert.equal((await app.post('/api/tasks', { title: 'Podvržený původ', done: false, source: { type: 'podvrh', ref: 'x' } })).status, 422, 'původ z rozhraní se nepřijímá');
  let r = await app.post('/api/tasks', { title: '  Zalít květiny ', due: '2026-12-21', repeat: { every: 1, unit: 'tyden' }, done: false });
  assert.equal(r.status, 200, r.text);
  const task = r.json;
  assert.equal(task.title, 'Zalít květiny');
  assert.equal(task.priority, 2);
  assert.equal(task.source, null);

  assert.equal((await app.post('/api/tasks', { title: 'X', done: false, navic: 1 })).status, 422);
  assert.equal((await app.post('/api/tasks', { title: '', done: false })).status, 422);
  assert.equal((await app.post('/api/tasks', { title: 'X', done: false, due: '2026-02-30' })).status, 422);
  assert.equal((await app.post('/api/tasks', { title: 'X'.repeat(201), done: false })).status, 422);
  assert.equal((await app.post('/api/tasks', { title: 'X', done: false, repeat: { every: 0, unit: 'den' } })).status, 422);

  r = await app.post(`/api/tasks/${task.id}/hotovo`);
  assert.equal(r.json.done, true);
  assert.ok(r.json.doneAt);
  const next = async () => (await app.get('/api/tasks')).json.filter(x => x.source?.type === 'opakovani');
  let follow = await next();
  assert.equal(follow.length, 1, 'po splnění vznikl další výskyt (už v odpovědi)');
  assert.equal(follow[0].due, '2026-12-28');
  assert.equal(follow[0].source.ref, task.id);

  // vrácení a opětovné splnění nezaloží další výskyt
  await app.post(`/api/tasks/${task.id}/znovu`);
  await app.post(`/api/tasks/${task.id}/hotovo`);
  await new Promise(res => setTimeout(res, 50));
  follow = await next();
  assert.equal(follow.length, 1);

  const cur = (await app.get(`/api/tasks/${follow[0].id}`)).json;
  assert.equal((await app.put(`/api/tasks/${cur.id}`, { title: 'Bez verze', done: false })).status, 422);
  assert.equal((await app.put(`/api/tasks/${cur.id}`, { title: 'Stará verze', done: false, rev: cur.rev + 5 })).status, 409);
  r = await app.put(`/api/tasks/${cur.id}`, { title: 'Zalít i bylinky', due: cur.due, done: false, priority: 1, repeat: cur.repeat, rev: cur.rev });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.source.type, 'opakovani', 'úprava původ zachová');

  assert.deepEqual((await app.get('/api/ukoly/pocet')).json, { open: 1, overdue: 0, today: 0, deadlines: 0 });
  assert.equal((await app.del(`/api/tasks/${cur.id}`)).status, 200);
  assert.equal((await app.get('/api/tasks?smazane=1')).json.length, 1);
  assert.equal((await app.post(`/api/tasks/${cur.id}/obnovit`)).status, 200);
  await app.del(`/api/tasks/${cur.id}`);
  assert.equal((await app.del(`/api/tasks/${cur.id}/natrvalo`)).json.code, 'SUDO');
  await app.sudo();
  assert.equal((await app.del(`/api/tasks/${cur.id}/natrvalo`)).status, 200);
  assert.equal((await app.get(`/api/tasks/${cur.id}`)).status, 404);
});

test('ctx.api.ukoly.add: stejný zdroj podruhé vrátí stejný úkol', async t => {
  const app = await ready(t);
  const add = app.ctx.api.ukoly.add;
  const a = await add({ title: 'Objednat se k zubaři', due: '2026-12-30', note: 'Ráno', source: { type: 'poznamka', ref: 'abc' } });
  const b = await add({ title: 'Objednat se k zubaři', due: '2026-12-30', source: { type: 'poznamka', ref: 'abc' } });
  assert.equal(a.id, b.id);
  assert.equal((await app.get('/api/tasks')).json.length, 1);
  await assert.rejects(add({ title: '' }), /prázdné|povinné/i);
});

test('ctx.api.terminy: stálý klíč přepisuje, nové datum začíná znovu, úpravy a odebrání', async t => {
  const app = await ready(t);
  const { upsert, remove } = app.ctx.api.terminy;
  const base = { sourceKey: 'doklad:obcanka-1', title: 'Občanský průkaz Jan Příklad', neutral: 'Platnost dokladu', date: '2027-03-14', kind: 'doklad', link: '#/dokumenty/vse/1' };
  const d1 = await upsert(base);
  const d2 = await upsert({ ...base, title: 'Občanský průkaz – Jan Příklad' });
  assert.equal(d1.id, d2.id);
  assert.equal(d1.id, deadlineId(base.sourceKey));
  assert.deepEqual(d1.leadDays, [30, 7, 1]);
  let list = (await app.get('/api/terminy')).json;
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Občanský průkaz – Jan Příklad');

  // uživatel termín vyřídí a změní předstih; stejné datum od zdroje stav i předstih ponechá
  await app.post(`/api/terminy/${d1.id}/stav`, { state: 'hotovo' });
  let cur = (await app.get('/api/terminy')).json[0];
  let r = await app.put(`/api/terminy/${d1.id}`, { rev: cur.rev, leadDays: [14, 2] });
  assert.equal(r.status, 200, r.text);
  await upsert(base);
  cur = (await app.get('/api/terminy')).json[0];
  assert.equal(cur.state, 'hotovo');
  assert.deepEqual(cur.leadDays, [14, 2]);
  // nové datum = nový běh
  await upsert({ ...base, date: '2037-03-14' });
  cur = (await app.get('/api/terminy')).json[0];
  assert.equal(cur.state, 'aktivni');
  assert.deepEqual(cur.notified, []);

  // název a datum termínu z jiného modulu se mění u zdroje
  r = await app.put(`/api/terminy/${d1.id}`, { rev: cur.rev, title: 'Jiný název' });
  assert.equal(r.json.code, 'MANAGED');
  assert.equal((await app.put(`/api/terminy/${d1.id}`, { rev: cur.rev, navic: true })).status, 422);

  await assert.rejects(upsert({ ...base, sourceKey: 's mezerou' }), /tvar/);
  await assert.rejects(upsert({ ...base, sourceKey: 'Velka:1' }), /tvar/);
  // jediný termín modulu může mít klíč bez ID (modul zdraví: lékárnička)
  const single = await upsert({ sourceKey: 'lekarnicka', title: 'Zkontrolovat domácí lékárničku', date: '2027-02-01', kind: 'zdravi', leadDays: [14] });
  assert.equal(single.sourceKey, 'lekarnicka');
  assert.equal(await remove('lekarnicka'), true);
  await assert.rejects(upsert({ ...base, date: '2027-13-01' }), /datum/);
  await assert.rejects(upsert({ ...base, link: 'javascript:alert(1)' }), /tvar/);
  assert.equal(await remove(base.sourceKey), true);
  assert.equal((await app.get('/api/terminy')).json.length, 0);
  assert.equal(await remove(base.sourceKey), false);

  // ruční termín: vlastní klíč, plná úprava, koš
  r = await app.post('/api/terminy', { title: 'STK auta', date: '2027-01-15', kind: 'auto' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.manual, true);
  assert.match(r.json.sourceKey, /^rucne:/);
  assert.equal((await app.post('/api/terminy', { title: 'STK', date: '2027-01-15', kind: 'auto', sourceKey: 'doklad:x' })).status, 422);
  assert.deepEqual(r.json.leadDays, [30, 7, 1]);
  r = await app.put(`/api/terminy/${r.json.id}`, { rev: r.json.rev, title: 'STK a emise', date: '2027-01-20', leadDays: [] });
  assert.equal(r.json.date, '2027-01-20');
  assert.deepEqual(r.json.leadDays, [], 'prázdný předstih = bez upozornění');
  assert.equal((await app.del(`/api/terminy/${r.json.id}`)).status, 200);
  assert.equal((await app.get('/api/terminy')).json.length, 0);
  assert.equal((await app.get('/api/terminy?smazane=1')).json.length, 1);
});

test('oznámení termínů: jednou za každý předstih, neutrální text, po restartu nic znovu', async t => {
  const clock = fakeClock(at('2026-12-21T09:00:00.000Z'));
  const app = await ready(t, { clock });
  assert.equal((await webhook(app)).status, 200);
  await app.ctx.api.terminy.upsert({ sourceKey: 'doklad:pas', title: 'Cestovní pas Jan Příklad', neutral: 'Platnost dokladu', date: '2026-12-28', kind: 'doklad' });
  await app.ctx.api.terminy.upsert({ sourceKey: 'prevence:zubar', title: 'Kontrola u zubaře – paradentóza', date: '2027-06-01', kind: 'zdravi' });
  await runJobs(app);
  let sent = hooks(app);
  assert.equal(sent.length, 1, 'jedno upozornění');
  assert.equal(sent[0].message, 'Platnost dokladu: za 7 dní');
  assert.doesNotMatch(JSON.stringify(sent), /Příklad|pas|zubař|paradent/i, 'bez názvu a zdravotního údaje');

  await runJobs(app, 40 * 60_000);
  assert.equal(hooks(app).length, 1, 'stejný předstih se neopakuje');

  await app.restart();
  await app.unlock();
  await runJobs(app, 40 * 60_000);
  assert.equal(hooks(app).length, 1, 'ani po restartu');

  clock.set(at('2026-12-27T08:00:00.000Z'));
  await runJobs(app, 0);
  sent = hooks(app);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].message, 'Platnost dokladu: zítra');

  // zdravotní termín bez neutrálního textu: obecný text druhu
  await app.ctx.api.terminy.upsert({ sourceKey: 'prevence:zubar', title: 'Kontrola u zubaře – paradentóza', date: '2026-12-29', kind: 'zdravi', leadDays: [7] });
  await runJobs(app, 40 * 60_000);
  sent = hooks(app);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].message, 'Osobní termín: za 2 dny');
  assert.doesNotMatch(app.logs.join('\n'), /Příklad|zubař/);
});

test('oznámení: nefunkční kanál se zkusí znovu, vyřízený termín ne', async t => {
  const clock = fakeClock(at('2026-12-21T09:00:00.000Z'));
  const app = await ready(t, { clock });
  await webhook(app);
  app.fetch.respond = () => new Response('', { status: 500 });
  const d = await app.ctx.api.terminy.upsert({ sourceKey: 'smlouva:najem', title: 'Výpověď nájmu', date: '2026-12-22', kind: 'smlouva' });
  await runJobs(app);
  assert.equal(hooks(app).length, 1);
  assert.deepEqual((await app.get('/api/terminy')).json[0].notified, [], 'neodeslané se nepočítá');
  app.fetch.respond = () => ({ ok: true });
  await runJobs(app, 40 * 60_000);
  assert.equal(hooks(app).length, 2);
  assert.deepEqual((await app.get('/api/terminy')).json[0].notified, [30, 7, 1]);

  await app.ctx.api.terminy.upsert({ sourceKey: 'smlouva:najem', title: 'Výpověď nájmu', date: '2027-01-10', kind: 'smlouva' });
  await app.post(`/api/terminy/${d.id}/stav`, { state: 'hotovo' });
  await runJobs(app, 40 * 60_000);
  assert.equal(hooks(app).length, 2, 'vyřízený termín mlčí');
});

test('Dnes: úkoly a termíny podle naléhavosti, zdravotní termín bez názvu při zavřené soukromé části', async t => {
  const app = await ready(t, { clock: fakeClock(at('2026-12-21T09:00:00.000Z')) });
  for (const [title, due] of [['Po termínu', '2026-12-19'], ['Dnešní', '2026-12-21'], ['Pozítří', '2026-12-23'], ['Za dva týdny', '2027-01-04'], ['Bez data', null]]) {
    await app.post('/api/tasks', { title, due, done: false });
  }
  await app.ctx.api.terminy.upsert({ sourceKey: 'prevence:kardio', title: 'Kardiologie Jan Příklad', date: '2026-12-30', kind: 'zdravi' });
  await app.ctx.api.terminy.upsert({ sourceKey: 'doklad:ridicak', title: 'Řidičský průkaz', date: '2027-02-01', kind: 'doklad' });
  let d = (await app.get('/api/dnes')).json;
  const byTitle = Object.fromEntries(d.items.map(i => [i.title, i]));
  assert.equal(byTitle['Po termínu'].urgency, 3);
  assert.equal(byTitle['Dnešní'].urgency, 2);
  assert.equal(byTitle['Pozítří'].urgency, 1);
  assert.equal(byTitle['Po termínu'].sub, 'po termínu');
  assert.equal(byTitle['Dnešní'].sub, null);
  assert.equal(byTitle['Za dva týdny'], undefined);
  assert.equal(byTitle['Bez data'], undefined);
  assert.equal(byTitle['Řidičský průkaz'], undefined, 'termín za víc než 14 dní není v Dnes');
  const kardio = byTitle['Kardiologie Jan Příklad'];
  assert.equal(kardio.kind, 'termin');
  assert.equal(kardio.urgency, 0);
  assert.equal(kardio.sub, 'Zdraví · 30. 12.');
  assert.equal(byTitle['Dnešní'].action.path, `/tasks/${byTitle['Dnešní'].id.slice(5)}/hotovo`);

  const r = await app.post(byTitle['Dnešní'].action.path.replace(/^/, '/api'));
  assert.equal(r.json.done, true);

  app.ctx.vault.close('private');
  d = (await app.get('/api/dnes')).json;
  assert.ok(d.items.some(i => i.title === 'Osobní termín'), 'zdravotní termín jen neutrálně');
  assert.ok(!JSON.stringify(d).includes('Kardiologie'));
});

test('zavřená část: termín z jiného modulu počká ve frontě a po odemčení se použije', async t => {
  const app = await ready(t);
  await app.ctx.api.terminy.upsert({ sourceKey: 'zaruka:pracka', title: 'Záruka pračky', date: '2027-05-01', kind: 'zaruka' });
  assert.equal((await app.post('/api/lock', { full: true })).status, 200);
  assert.equal(app.ctx.vault.info().ops, 'closed');
  const q = await app.ctx.api.terminy.upsert({ sourceKey: 'pojisteni:auto', title: 'Povinné ručení', date: '2027-04-01', kind: 'pojisteni' });
  assert.equal(q.queued, true);
  assert.equal(await app.ctx.api.terminy.remove('zaruka:pracka'), true);
  assert.equal((await app.unlock()).status, 200);
  await new Promise(res => setTimeout(res, 200));
  const list = (await app.get('/api/terminy')).json;
  assert.deepEqual(list.map(x => x.title), ['Povinné ručení']);
  assert.equal(app.ctx.col('deadlineQueue').count(), 0);
});

test('hledání najde úkol i termín, zdravotní termín jen neutrálně', async t => {
  const app = await ready(t);
  await app.post('/api/tasks', { title: 'Vyměnit filtr v digestoři', note: 'kuchyně', done: false });
  await app.ctx.api.terminy.upsert({ sourceKey: 'prevence:oci', title: 'Oční vyšetření glaukom', date: '2027-02-01', kind: 'zdravi' });
  await new Promise(res => setTimeout(res, 50));
  const found = (await app.get('/api/hledat?q=digestor')).json.items;
  assert.equal(found[0].kind, 'ukol');
  assert.match(found[0].link, /^#\/ukoly\/ukoly\//);
  assert.equal((await app.get('/api/hledat?q=glaukom')).json.items.length, 0);
});
