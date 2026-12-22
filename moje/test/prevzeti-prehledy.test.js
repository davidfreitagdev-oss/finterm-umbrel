// Převzetí API jádra v Úkolech, Přehledech a Domácnosti: ranní přehled jako denní úloha plánovače (ctx.daily s časem
// z nastavení), tichá doba z ctx.notify.quiet, výsledek ctx.notify čtený přes {sent, reason} a stejné pravidlo sudo
// pro tajné údaje a adresy služeb v obecném PUT /api/nastaveni i ve vlastních trasách. Vymyšlená data, žádná síť.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import prehledy, { FINTERM_URL } from '../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';
import domacnost from '../../finterm-terminal/hooks/moje/lib/mod/domacnost.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

const HOOK = 'http://hooks.example.com/moje';
const at = s => Date.parse(s);

async function ready(t, { clock = fakeClock(at('2026-12-21T09:00:00.000Z')), modules = [ukoly, prehledy] } = {}) {
  const fetchImpl = fakeFetch(url => (url === FINTERM_URL ? { value: null, dayPct: 0.5, currency: 'CZK', asOf: new Date(clock()).toISOString() } : url === HOOK ? { ok: true } : null));
  const app = await createTestApp({ clock, fetchImpl, modules });
  t.after(app.close);
  await app.setup();
  return app;
}
async function runJobs(app) {
  if ((await app.get('/api/nastaveni')).status === 401) assert.equal((await app.unlock()).status, 200);
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
}
const hooks = app => app.fetch.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.body).message);
const task = (app, name) => app.app.scheduler.status().find(x => x.name === name);
const auditOf = async app => (await app.get('/api/audit')).json;

/* ---------- Přehledy: ranní přehled přes ctx.daily ---------- */

test('ranní přehled je denní úloha plánovače s časem z nastavení; v tiché době až její konec, vypnutý = null (převzetí)', async t => {
  const app = await ready(t);
  assert.equal((await app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK }, quietFrom: '', quietTo: '' }, brief: { enabled: true, time: '07:15' } })).status, 200);
  assert.deepEqual([task(app, 'prehledy.rano')?.type, task(app, 'prehledy.rano')?.time, task(app, 'prehledy.rano')?.comp], ['daily', '07:15', 'ops']);
  // čas v tiché době (22:00–07:30): přehled odejde až po jejím konci
  assert.equal((await app.put('/api/nastaveni', { notify: { quietFrom: '22:00', quietTo: '07:30' } })).status, 200);
  assert.equal(task(app, 'prehledy.rano').time, '07:30');
  assert.equal((await app.put('/api/nastaveni', { brief: { enabled: false } })).status, 200);
  assert.equal(task(app, 'prehledy.rano').time, null);
});

test('ranní přehled zmeškaný restartem se dožene v okně, jednou; za oknem se ukáže jako vynechaný (převzetí)', async t => {
  const clock = fakeClock(at('2026-12-21T05:30:00.000Z')); // 6:30 v Praze
  const app = await ready(t, { clock });
  assert.equal((await app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK }, quietFrom: '', quietTo: '' }, brief: { enabled: true, time: '07:00' } })).status, 200);
  await app.post('/api/tasks', { title: 'Vymyšlený úkol', due: '2026-12-21', done: false });
  await runJobs(app);
  // server stál v 7:00, nastartoval v 8:30
  clock.set(at('2026-12-21T07:30:00.000Z'));
  await app.restart();
  await runJobs(app);
  assert.deepEqual(hooks(app), ['Dnes: 1 úkol.']);
  clock.set(at('2026-12-21T08:00:00.000Z'));
  await app.restart();
  await runJobs(app);
  assert.equal(hooks(app).length, 1, 'po dalším restartu znovu ne');
  assert.deepEqual(Object.values((await app.get('/api/prehledy')).json.brief).slice(2), ['2026-12-21', 'sent']);
  // další den server nastartoval až ve 12:00: mimo okno, vynechaný
  clock.set(at('2026-12-22T11:00:00.000Z'));
  await app.restart();
  await runJobs(app);
  assert.equal(hooks(app).length, 1);
  assert.deepEqual(Object.values((await app.get('/api/prehledy')).json.brief).slice(2), ['2026-12-22', 'pozde']);
});

/* ---------- Úkoly: tichá doba z jádra, výsledek {sent, reason} ---------- */

test('upozornění na termín: tichou dobu určuje ctx.notify.quiet, výsledek se čte z {sent, reason} (převzetí)', async t => {
  const clock = fakeClock(at('2026-12-21T09:00:00.000Z'));
  const app = await ready(t, { clock, modules: [ukoly] });
  const notes = [];
  const state = { quiet: true, reply: { sent: false, reason: 'locked' } };
  const real = app.ctx.notify;
  app.ctx.notify = Object.assign(async (kind, o) => { notes.push({ kind, ...o }); return state.reply; }, { stop: () => real.stop(), flush: () => real.flush(), quiet: () => state.quiet });
  await app.ctx.api.terminy.upsert({ sourceKey: 'doklad:op', title: 'Vymyšlený doklad', neutral: 'Platnost dokladu', date: '2026-12-25', kind: 'doklad', leadDays: [7] });
  const notified = async () => (await app.get('/api/terminy')).json[0].notified;
  const next = async () => { clock.tick(40 * 60_000); await runJobs(app); };

  // nastavení tichou dobu nemá, ale jádro říká „ticho“: nic se neposílá ani neoznačí
  await next();
  assert.deepEqual([notes.length, await notified()], [0, []]);
  // zamčené nastavení (reason 'locked', bez pole status): neoznačí se, další běh to zkusí znovu
  state.quiet = false;
  await next();
  assert.equal(notes.length, 1);
  assert.deepEqual(await notified(), []);
  state.reply = { sent: true, reason: null };
  await next();
  assert.equal(notes.length, 2);
  assert.deepEqual(await notified(), [7]);
  await next();
  assert.equal(notes.length, 2, 'odeslané se neopakuje');
});

test('výsledek ctx.notify: vyřízené je jen sent, duplicate a no-channel; stav pro rozhraní z reason (převzetí)', async t => {
  const { delivered, notifyStatus } = await import('../../finterm-terminal/hooks/moje/lib/mod/ukoly/common.js');
  assert.deepEqual([{ sent: true, reason: null }, { sent: false, reason: 'duplicate' }, { sent: false, reason: 'no-channel' }].map(delivered), [true, true, true]);
  assert.deepEqual(['error', 'quiet', 'locked', 'disabled', undefined].map(reason => delivered({ sent: false, reason })), [false, false, false, false, false]);
  assert.deepEqual([{ sent: true }, { reason: 'quiet' }, { reason: 'no-channel' }, { reason: 'duplicate' }, { reason: 'locked' }, { reason: 'error' }, {}].map(notifyStatus),
    ['sent', 'deferred', 'off', 'duplicate', 'locked', 'failed', 'failed']);
});

/* ---------- Nastavení: sudo pro tajné údaje a adresy služeb ---------- */

test('Domácnost: obecné PUT /api/nastaveni adresu ani token Home Assistantu nezmění, ani se sudo; vlastní trasa chce sudo (převzetí)', async t => {
  const app = await ready(t, { modules: [domacnost] });
  const HA = 'http://10.21.0.1:8123', TOKEN = 'vymysleny.ha.token.0123456789';
  assert.equal((await app.put('/api/domacnost/pripojeni', { url: HA, token: TOKEN })).json.code, 'SUDO');
  assert.equal((await app.sudo()).status, 200);
  assert.equal((await app.put('/api/domacnost/pripojeni', { url: HA, token: TOKEN })).status, 200);
  await app.post('/api/lock', { full: false });
  assert.equal((await app.unlock()).status, 200); // nová relace bez sudo
  const conn = async () => (await app.get('/api/domacnost/pripojeni')).json;
  for (const home of [{ token: 'cizi-token' }, { token: '' }, { url: 'http://10.9.9.9:8123' }, { url: 'http://10.9.9.9:8123', token: 'cizi-token' }]) {
    const r = await app.put('/api/nastaveni', { home });
    assert.ok([403, 422].includes(r.status), `${JSON.stringify(home)} → ${r.status}`);
  }
  assert.deepEqual(await conn(), { url: HA, token: { set: true }, connected: true, entities: [] });
  assert.equal((await app.sudo()).status, 200);
  const r = await app.put('/api/nastaveni', { home: { url: 'http://10.9.9.9:8123', token: 'cizi-token' } });
  assert.notEqual(r.status, 200, 'obecná trasa k připojení nemá přístup ani se sudo');
  assert.deepEqual(await conn(), { url: HA, token: { set: true }, connected: true, entities: [] });
  const audit = JSON.stringify(await auditOf(app));
  assert.ok(!audit.includes(TOKEN) && !audit.includes('cizi-token'), 'token v auditu není');
});
