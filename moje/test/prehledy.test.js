// Přehledy: ranní upozornění jen s počty a procentem z FinTermu (odvozený klíč v hlavičce, nikdy v logu), týdenní a měsíční přehled
// (uloží se jen data z ops, výdaje se dopočítají při otevření), Dnes, zkušební upozornění a přepínač FinTermu.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import prehledy, { FINTERM_URL } from '../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';
import { deriveKey } from '../../finterm-terminal/hooks/moje/lib/vstup.js';
import { SEED, createTestApp, fakeClock, fakeFetch } from './helpers.js';

const HOOK = 'http://hooks.example.com/moje';
const KEY = deriveKey(SEED, 'souhrn').toString('base64url');
const at = s => Date.parse(s);
/**
 * Počká na stav, který vytvoří posluchač události (zápis do deníku s fsync). Pevná pauza 100 ms pod zátěží celé sady
 * nestačila (FL3: „přehled vznikne hned“ selhal), čas se tu neposouvá, takže přehled může vzniknout jen z události.
 */
async function eventually(fn, label, ms = 5000) {
  for (const end = Date.now() + ms; ; await new Promise(r => { setTimeout(r, 20); })) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`nedočkal jsem se: ${label}`);
  }
}

/** Náhrada modulu výdajů: pohyby v soukromé části a měsíční součty v ops. */
const vydaje = {
  name: 'vydaje-nahrada',
  init(ctx) {
    ctx.collection('txns', { comp: 'private', schema: { type: 'object', properties: { date: { type: 'string', format: 'date' }, amount: { type: 'number' }, currency: { type: 'string' }, czk: { type: ['number', 'null'] }, category: { type: ['string', 'null'] }, pairId: { type: ['string', 'null'] } }, required: ['date', 'amount', 'currency'] } });
    ctx.collection('monthSummary', { comp: 'ops', schema: { type: 'object', properties: { income: { type: 'number' }, expense: { type: 'number' }, complete: { type: 'boolean' } } } });
  },
};

async function ready(t, { clock, modules = [ukoly, prehledy], finterm = () => ({ value: null, dayPct: 0.8234, currency: 'CZK', asOf: '2026-12-21T06:00:00.000Z' }), ...options } = {}) {
  const fetchImpl = fakeFetch(url => (url === FINTERM_URL ? finterm() : { ok: true }));
  const app = await createTestApp({ seed: SEED, modules, clock, fetchImpl, ...options });
  t.after(app.close);
  await app.setup();
  return app;
}
const hooks = app => app.fetch.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.body).message);
// ranní přehled (termíny z modulu úkolů posílají vlastní upozornění)
const briefs = app => hooks(app).filter(m => m.startsWith('Dnes'));
async function runJobs(app, ms = 2 * 60_000) {
  if (ms) app.clock.tick(ms);
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
  if ((await app.get('/api/stav')).status === 200 && (await app.get('/api/nastaveni')).status === 401) assert.equal((await app.unlock()).status, 200);
}
const configure = (app, extra = {}) => app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK }, quietFrom: '', quietTo: '' }, ...extra });

test('ranní přehled: v nastavený čas jen počty a procento, klíč jen v hlavičce, po restartu znovu ne', async t => {
  const clock = fakeClock(at('2026-12-21T05:30:00.000Z')); // 6:30 v Praze
  const app = await ready(t, { clock });
  let r = await configure(app, { brief: { enabled: true, time: '07:00' } });
  assert.equal(r.status, 200, r.text);
  const cfg = (await app.get('/api/nastaveni')).json;
  assert.deepEqual(cfg.prehledy, { finterm: true, monthly: false }, 'pohyb portfolia je zapnutý bez jakéhokoli nastavování');
  assert.ok(!JSON.stringify(cfg).includes(KEY));

  for (const [title, due] of [['Vyzvednout balík Jan Příklad', '2026-12-21'], ['Zaplatit nájem', '2026-12-21'], ['Vrátit knihu', '2026-12-19'], ['Později', '2027-01-10']]) await app.post('/api/tasks', { title, due, done: false });
  await app.ctx.api.terminy.upsert({ sourceKey: 'doklad:op', title: 'Občanka Jan Příklad', date: '2026-12-24', kind: 'doklad' });

  await runJobs(app);
  assert.deepEqual(briefs(app), [], 'před sedmou nic');
  clock.set(at('2026-12-21T06:01:00.000Z'));
  await runJobs(app, 0);
  const sent = briefs(app);
  assert.deepEqual(sent, ['Dnes: 3 úkoly (1 po termínu), 1 termín do týdne. Portfolio +0,8 %.']);
  const call = app.fetch.calls.find(c => c.url === FINTERM_URL);
  assert.equal(call.method, 'GET');
  assert.equal(call.headers['X-Finterm-Klic'], KEY);
  assert.equal(call.body, null);
  assert.doesNotMatch(JSON.stringify(app.fetch.calls.filter(c => c.url === HOOK)), /Příklad|nájem|balík|Občanka/);
  assert.equal(app.logs.join('\n').includes(KEY), false);

  await runJobs(app, 30 * 60_000);
  await app.restart();
  await app.unlock();
  await runJobs(app);
  assert.equal(briefs(app).length, 1, 'jednou za den, ani po restartu');
  const s = (await app.get('/api/prehledy')).json;
  assert.equal(s.brief.lastDay, '2026-12-21');
  assert.equal(s.brief.lastStatus, 'sent');
  assert.deepEqual(s.finterm, { on: true, error: null, at: s.finterm.at });
  assert.ok(Date.parse(s.finterm.at));

  // pozdě odpoledne se ranní přehled za nový den už neposílá
  clock.set(at('2026-12-22T14:00:00.000Z'));
  await runJobs(app, 0);
  assert.equal(briefs(app).length, 1);
  assert.equal((await app.get('/api/prehledy')).json.brief.lastStatus, 'pozde');
});

test('FinTerm neodpoví: ranní přehled bez procenta a chyba jen u přepínače; vypnutý přepínač se FinTermu vůbec neptá', async t => {
  const clock = fakeClock(at('2026-12-21T06:30:00.000Z'));
  let answer = () => new Response(JSON.stringify({ error: 'Souhrn je jen pro část Moje' }), { status: 401 });
  const app = await ready(t, { clock, finterm: () => answer() });
  await configure(app, { brief: { enabled: true, time: '07:00' } });
  await runJobs(app);
  assert.deepEqual(hooks(app), ['Dnes na vás nic nečeká.']);
  const zkouska = async () => (await app.post('/api/prehledy/finterm/zkouska')).json;
  assert.deepEqual(await zkouska(), { status: 'error', error: 'KEY' });
  assert.deepEqual((await app.get('/api/prehledy')).json.finterm, { on: true, error: 'KEY', at: (await app.get('/api/prehledy')).json.finterm.at });
  assert.ok(!(await app.get('/api/dnes')).json.items.some(i => i.id === 'prehledy:finterm'), 'uživatel s klíčem nic dělat nemá');
  for (const [make, error] of [[() => new Response('', { status: 502 }), 'HTTP'], [() => new Response('<html>'), 'FORMAT'], [() => { throw new TypeError('fetch failed'); }, 'NETWORK']]) {
    answer = make;
    assert.deepEqual(await zkouska(), { status: 'error', error });
  }
  const calls = () => app.fetch.calls.filter(c => c.url === FINTERM_URL).length;
  const before = calls();
  // přepínač není tajný údaj ani adresa: heslo nechce
  assert.equal((await app.put('/api/nastaveni', { prehledy: { finterm: false } })).status, 200);
  assert.deepEqual(await zkouska(), { status: 'off' });
  assert.equal((await app.get('/api/prehledy/rano')).json.portfolio.status, 'off');
  const s = (await app.get('/api/prehledy')).json.finterm;
  assert.deepEqual([s.on, s.error], [false, null]);
  assert.equal(calls(), before);
  // ruční klíč ani adresa už neexistují
  for (const body of [{ fintermKey: 'x' }, { fintermUrl: FINTERM_URL }, { finterm: 'ano' }]) assert.equal((await app.put('/api/nastaveni', { prehledy: body })).status, 422, JSON.stringify(body));
  for (const m of ['PUT', 'DELETE']) assert.equal((await app.request(m, '/api/prehledy/finterm', { json: {} })).status, 405, m); // GET /api/prehledy/:id
});

test('bez společného tajemství (vývoj) se FinTermu neptá', async t => {
  const app = await ready(t, { seed: undefined });
  assert.deepEqual((await app.post('/api/prehledy/finterm/zkouska')).json, { status: 'off' });
  assert.equal(app.fetch.calls.length, 0);
});

test('týdenní přehled v neděli 18:00: uloží jen data z ops, výdaje se dopočítají při otevření', async t => {
  const clock = fakeClock(at('2026-12-20T16:00:00.000Z')); // neděle 17:00
  const app = await ready(t, { clock, modules: [ukoly, prehledy, vydaje] });
  await configure(app, { weekly: { enabled: true, day: 7, time: '18:00' } });
  const done = (await app.post('/api/tasks', { title: 'Uklidit sklep', due: '2026-12-18', done: false })).json;
  await app.post(`/api/tasks/${done.id}/hotovo`);
  await app.post('/api/tasks', { title: 'Koupit stromek', due: '2026-12-22', done: false });
  await app.ctx.api.terminy.upsert({ sourceKey: 'prevence:krev', title: 'Odběr krve – cholesterol', date: '2026-12-23', kind: 'zdravi' });
  const txns = app.ctx.col('txns');
  await txns.putMany([
    { date: '2026-12-15', amount: -1200.5, currency: 'CZK', czk: -1200.5, category: 'potraviny', pairId: null },
    { date: '2026-12-16', amount: 30000, currency: 'CZK', czk: 30000, category: 'mzda', pairId: null },
    { date: '2026-12-17', amount: -5000, currency: 'CZK', czk: -5000, category: 'prevod', pairId: 'prevod-1' },
    { date: '2026-12-10', amount: -999, currency: 'CZK', czk: -999, category: 'potraviny', pairId: null },
  ]);

  await runJobs(app);
  assert.equal(app.ctx.col('reports').count(), 0, 'před 18:00 ještě nic');
  clock.set(at('2026-12-20T17:05:00.000Z'));
  await runJobs(app, 0);
  const stored = app.ctx.col('reports').get('tyden-2026-12-20');
  assert.ok(stored, 'přehled je uložený');
  assert.equal(stored.from, '2026-12-14');
  assert.equal(stored.tasks.done, 1);
  assert.deepEqual(stored.tasks.doneTitles, ['Uklidit sklep']);
  assert.deepEqual(stored.tasks.next, [{ title: 'Koupit stromek', due: '2026-12-22' }]);
  assert.deepEqual(stored.deadlines.next, [{ title: 'Osobní termín', date: '2026-12-23', kind: 'zdravi' }]);
  const raw = JSON.stringify(stored);
  assert.doesNotMatch(raw, /Potraviny|1200|30000|cholesterol/, 'nic ze soukromé části ani zdravotní údaj');
  assert.deepEqual(hooks(app).filter(m => m.startsWith('Týdenní')), ['Týdenní přehled je připravený: splněno 1 úkol, 2 na příští týden.']);

  let dnes = (await app.get('/api/dnes')).json.items;
  assert.equal(dnes.find(i => i.kind === 'prehled')?.link, '#/prehledy/tyden-2026-12-20');
  const open = (await app.get('/api/prehledy/tyden-2026-12-20')).json;
  assert.equal(open.report.label, 'týden 14. 12.–20. 12.');
  assert.deepEqual({ ...open.live.expenses, categories: open.live.expenses.categories.map(c => c.name) }, { currency: 'CZK', income: 30000, spent: 1200.5, balance: 28799.5, savings: 0, count: 3, skipped: 0, categories: ['Potraviny'] });
  dnes = (await app.get('/api/dnes')).json.items;
  assert.equal(dnes.find(i => i.kind === 'prehled'), undefined, 'po otevření z Dnes zmizí');

  // ani otevření nic soukromého neuloží
  assert.doesNotMatch(JSON.stringify(app.ctx.col('reports').list()), /Potraviny|1200/);
  // tentýž týden se znovu nevytváří ani po restartu
  await app.restart();
  await app.unlock();
  await runJobs(app);
  assert.equal(hooks(app).filter(m => m.startsWith('Týdenní')).length, 1);
  assert.equal((await app.get('/api/prehledy')).json.items.length, 1);

  app.ctx.vault.close('private');
  assert.deepEqual((await app.get('/api/prehledy/tyden-2026-12-20')).json.live, { expenses: null, locked: true, complete: null });
  assert.equal((await app.get('/api/prehledy/tyden-2026-12-21')).status, 404);
  assert.equal((await app.get('/api/prehledy/..%2Fvault')).status, 400);
});

test('měsíční přehled po importu výpisu za minulý měsíc, upozornění jen jednou a jen když je zapnuté', async t => {
  const clock = fakeClock(at('2026-12-21T09:00:00.000Z'));
  const app = await ready(t, { clock, modules: [ukoly, prehledy, vydaje] });
  await configure(app, { prehledy: { monthly: true } });
  const sums = app.ctx.col('monthSummary');
  await sums.put({ id: '2026-12', income: 1, expense: 1 });
  await sums.put({ id: '2026-11', income: 1, expense: 1, complete: false });
  // posluchač běžícího měsíce skončí hned (ještě během put), takže po vzniku přehledu za listopad je jasné, že jiný nevznikl
  await eventually(() => app.ctx.col('reports').get('mesic-2026-11'), 'přehled vznikne hned (bez posunu času)');
  assert.deepEqual(app.ctx.col('reports').list().map(r => r.id), ['mesic-2026-11'], 'běžící měsíc ne');
  assert.deepEqual(hooks(app), [], 'neúplný měsíc se ještě neohlašuje');
  await sums.put({ id: '2026-11', income: 2, expense: 1, complete: true });
  await eventually(() => app.ctx.col('reports').get('mesic-2026-11').notifiedAt, 'ohlášení úplného měsíce');
  // přehled je ohlášený, další import téhož měsíce se rozhodne ještě během put: znovu se neohlašuje
  await sums.put({ id: '2026-11', income: 3, expense: 1, complete: true });
  await new Promise(r => { setTimeout(r, 100); });
  assert.deepEqual(hooks(app), ['Měsíční přehled je připravený: splněno 0 úkolů, 0 na další týden.']);
  const r = (await app.get('/api/prehledy/mesic-2026-11')).json;
  assert.equal(r.report.label, 'listopad 2026');
  assert.equal(r.live.expenses.count, 0);
  assert.equal(r.live.complete, true);
});

test('zkušební upozornění, poslání ranního přehledu teď a náhled běžícího týdne', async t => {
  const clock = fakeClock(at('2026-12-21T12:00:00.000Z'));
  const app = await ready(t, { clock });
  assert.equal((await app.post('/api/upozorneni/zkouska')).json.code, 'NO_CHANNEL');
  await configure(app);
  let r = await app.post('/api/upozorneni/zkouska');
  assert.equal(r.json.status, 'sent');
  assert.deepEqual(r.json.results, [{ channel: 'webhook', ok: true, status: 200, error: null }]);
  assert.equal((await app.post('/api/upozorneni/zkouska')).json.status, 'duplicate', 'opakované kliknutí neposílá znovu');
  assert.match(hooks(app)[0], /Zkušební upozornění/);

  r = await app.post('/api/prehledy/rano/poslat');
  assert.equal(r.json.status, 'sent');
  assert.equal(r.json.text, 'Dnes na vás nic nečeká. Portfolio +0,8 %.');

  await app.put('/api/nastaveni', { notify: { quietFrom: '12:00', quietTo: '14:00' } });
  assert.equal((await app.post('/api/upozorneni/zkouska')).json.status, 'quiet');
  assert.equal(hooks(app).length, 2, 'v tiché době se nic neodešle');

  r = (await app.get('/api/prehledy/rano')).json;
  assert.equal(r.text, 'Dnes na vás nic nečeká. Portfolio +0,8 %.');
  assert.deepEqual([r.portfolio.status, r.portfolio.dayPct], ['ok', 0.82]);
  r = (await app.get('/api/prehledy/nahled?typ=tyden')).json;
  assert.equal(r.preview, true);
  assert.equal(r.report.from, '2026-12-15');
  assert.deepEqual(r.live, { expenses: null });
  assert.equal((await app.get('/api/prehledy/nahled?typ=rok')).status, 422);
  assert.equal(app.ctx.col('reports').count(), 0, 'náhled se neukládá');
});
