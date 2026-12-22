// Jádro, služby pro moduly: upozornění, denní úlohy, zapůjčení úlohy, hledání, odchozí požadavky, ukotvení rozpětí,
// /api/moduly, schéma těla trasy a hlavička Cross-Origin-Opener-Policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScheduler } from '../../finterm-terminal/hooks/moje/lib/scheduler.js';
import { createFetch } from '../../finterm-terminal/hooks/moje/lib/fetch.js';
import { isSecretName } from '../../finterm-terminal/hooks/moje/lib/settings.js';
import { LockedError, grounded, numbersIn } from '../../finterm-terminal/hooks/moje/lib/util.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tick = () => new Promise(r => { setImmediate(r); });
const sleep = ms => new Promise(r => { setTimeout(r, ms); });

// ───────────── upozornění ─────────────

const NTFY = { channel: 'ntfy', ntfy: { url: 'https://ntfy.example.test', topic: 'moje-test' }, quietFrom: '09:00', quietTo: '11:00' };
const inbox = dir => { try { return fs.readdirSync(path.join(dir, 'inbox', 'ops')); } catch { return []; } };

test('notify: výsledek {sent, reason} a ctx.notify.quiet()', async t => {
  const clock = fakeClock(Date.parse('2026-12-21T12:00:00Z')); // 13:00 v Praze
  const app = await createTestApp({ clock, fetchImpl: fakeFetch(() => ({ ok: true })) });
  t.after(() => app.close());
  await app.setup();
  assert.deepEqual(await app.ctx.notify('zkouska', { body: 'Text' }).then(r => [r.sent, r.reason]), [false, 'no-channel']);
  assert.equal((await app.put('/api/nastaveni', { notify: NTFY })).status, 200);
  let r = await app.ctx.notify('zkouska', { body: '2 úkoly čekají', dedupe: 'a' });
  assert.deepEqual([r.sent, r.reason, r.status], [true, null, 'sent']);
  r = await app.ctx.notify('zkouska', { body: '2 úkoly čekají', dedupe: 'a' });
  assert.deepEqual([r.sent, r.reason], [false, 'duplicate']);
  assert.equal(app.ctx.notify.quiet(), false);
  assert.equal(app.ctx.notify.quiet(Date.parse('2026-12-21T09:30:00Z')), true, '10:30 v Praze');
  app.fetch.respond = () => new Response('', { status: 500 });
  r = await app.ctx.notify('zkouska', { body: 'Jiný text' });
  assert.deepEqual([r.sent, r.reason], [false, 'error']);
});

test('notify: odložené v tiché době přežije restart a odejde po jejím konci, jen obecný text', async t => {
  const clock = fakeClock(Date.parse('2026-12-21T09:00:00Z')); // 10:00 v Praze, tichá doba 9–11
  const app = await createTestApp({ clock, fetchImpl: fakeFetch(() => ({ ok: true })) });
  t.after(() => app.close());
  await app.setup();
  await app.put('/api/nastaveni', { notify: NTFY });
  const r = await app.ctx.notify('ukoly', { title: 'Úkol pro Janu Vymyšlenou', body: '2 úkoly čekají', detail: 'Zaplatit nájem', dedupe: 'den' });
  assert.deepEqual([r.sent, r.reason, r.status], [false, 'quiet', 'deferred']);
  assert.equal(app.ctx.notify.quiet(), true);
  assert.equal(inbox(app.dir).length, 1, 'zapečetěno do části ops');
  assert.ok(!fs.readFileSync(path.join(app.dir, 'inbox', 'ops', inbox(app.dir)[0]), 'utf8').includes('úkoly'), 'na disku jen šifrovaně');

  await app.restart();
  assert.equal((await app.unlock()).status, 200);
  await sleep(50);
  assert.equal(app.fetch.calls.length, 0, 'v tiché době se neposílá ani po restartu');

  clock.set(Date.parse('2026-12-21T10:30:00Z')); // 11:30
  await app.ctx.notify.flush();
  const sent = app.fetch.calls.filter(c => c.url.startsWith('https://ntfy.example.test'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body, '2 úkoly čekají');
  assert.ok(!JSON.stringify(sent[0]).includes('Vymyšlen') && !JSON.stringify(sent[0]).includes('nájem'));
  for (let i = 0; i < 20 && inbox(app.dir).length; i++) await sleep(20);
  assert.equal(inbox(app.dir).length, 0, 'odeslané zmizí ze schránky');

  await app.restart();
  await app.unlock();
  await sleep(50);
  await app.ctx.notify.flush();
  assert.equal(app.fetch.calls.length, 1, 'po dalším restartu se neposílá znovu');
});

test('notify: novější znění se stejným klíčem nahradí odložené i ve schránce', async t => {
  const clock = fakeClock(Date.parse('2026-12-21T09:00:00Z'));
  const app = await createTestApp({ clock, fetchImpl: fakeFetch(() => ({ ok: true })) });
  t.after(() => app.close());
  await app.setup();
  await app.put('/api/nastaveni', { notify: NTFY });
  await app.ctx.notify('ukoly', { body: '1 úkol čeká', dedupe: 'den' });
  await app.ctx.notify('ukoly', { body: '3 úkoly čekají', dedupe: 'den' });
  assert.equal(app.ctx.notify.status().deferred, 1);
  await app.restart();
  clock.set(Date.parse('2026-12-21T10:30:00Z'));
  await app.unlock();
  for (let i = 0; i < 50 && !app.fetch.calls.length; i++) await sleep(20);
  await app.ctx.notify.flush();
  assert.deepEqual(app.fetch.calls.map(c => c.body), ['3 úkoly čekají']);
});

// ───────────── denní úlohy ─────────────

function scheduler(t, at) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-jadro-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = { now: Date.parse(at), logs: [] };
  const ctx = { clock: () => s.now, log: m => s.logs.push(m), dataDir: dir, vault: { info: () => ({ exists: true, ops: 'open', private: 'open' }) }, on() {} };
  s.plan = createScheduler(ctx, { random: () => 0.5 });
  t.after(() => s.plan.stop());
  s.at = async iso => { s.now = Date.parse(iso); s.plan.tick(); await s.plan.idle(); };
  return s;
}

test('daily: čas z funkce (nastavení), null = neběžet, chyba neshodí plánovač', async t => {
  const s = scheduler(t, '2026-12-21T05:00:00Z'); // 6:00 v Praze
  let time = '07:30', runs = 0;
  s.plan.daily('ranni', () => time, () => { runs++; });
  await s.at('2026-12-21T06:00:00Z');
  assert.equal(runs, 0);
  time = '08:00';
  await s.at('2026-12-21T06:45:00Z'); // 7:45, nový čas ještě nenastal
  assert.equal(runs, 0);
  assert.equal(s.plan.status().find(x => x.name === 'ranni').time, '08:00');
  await s.at('2026-12-21T07:00:00Z');
  assert.equal(runs, 1);
  await s.at('2026-12-21T08:00:00Z');
  assert.equal(runs, 1, 'jednou za den');

  let off = 0, locked = 0, bad = 0;
  s.plan.daily('vypnuta', () => null, () => { off++; });
  s.plan.daily('zamcena', () => { throw new LockedError('ops'); }, () => { locked++; });
  s.plan.daily('spatna', () => '25:00', () => { bad++; });
  await s.at('2026-12-21T20:00:00Z');
  await s.at('2026-12-21T21:00:00Z');
  assert.deepEqual([off, locked, bad], [0, 0, 0]);
  assert.equal(s.logs.filter(l => l.includes('spatna')).length, 1, 'neplatný čas se ohlásí jednou');
  assert.throws(() => s.plan.daily('x', '07:00', () => {}, { catchUpHours: 30 }), TypeError);
});

test('daily: dohnání zmeškaného běhu jen v okně catchUpHours, i přes půlnoc', async t => {
  const s = scheduler(t, '2026-12-21T20:00:00Z'); // 21:00 v Praze
  const days = [];
  s.plan.daily('vecer', '23:30', () => { days.push(new Date(s.now).toISOString()); }, { catchUpHours: 2 });
  s.plan.daily('bez-okna', '23:30', () => { days.push('bez-okna'); });
  // server stál 23:00–0:45: večerní běh se dožene po půlnoci, úloha bez okna ne
  await s.at('2026-12-21T23:45:00Z'); // 0:45 dalšího dne
  assert.deepEqual(days, ['2026-12-21T23:45:00.000Z']);
  await s.at('2026-12-22T22:30:00Z'); // 23:30 téhož dne zase normálně
  assert.equal(days.filter(d => d !== 'bez-okna').length, 2);
  assert.equal(days.filter(d => d === 'bez-okna').length, 1);
  // po okně se zmeškaný běh vynechá
  const late = scheduler(t, '2026-12-21T05:00:00Z');
  let runs = 0;
  late.plan.daily('rano', '07:00', () => { runs++; }, { catchUpHours: 2 });
  await late.at('2026-12-21T09:30:00Z'); // 10:30, o 3,5 h později
  assert.equal(runs, 0);
  await late.at('2026-12-22T06:00:00Z');
  assert.equal(runs, 1);
});

// ───────────── zapůjčení úlohy ─────────────

test('jobs: událost a obsluha při zapůjčení úlohy workeru (bez obsahu úlohy)', async t => {
  const app = await createTestApp();
  t.after(() => app.close());
  await app.setup();
  const { code } = (await app.post('/api/worker/kod', {})).json;
  const paired = (await app.post('/worker/pair', { code, name: 'Zkušební', version: '1.0', caps: { llm: true } }, { token: null })).json;
  await app.sudo();
  assert.equal((await app.post('/api/worker/schvalit', { workerId: paired.workerId })).status, 200);

  const seen = [], events = [];
  app.ctx.jobs.onLease('zkouska.lease', (meta, info) => { seen.push({ meta, ...info }); });
  app.ctx.jobs.onLease('jina.obsluha', () => { seen.push('cizí'); });
  app.ctx.on('job:lease', e => { events.push(e); });
  app.ctx.jobs.enqueue({ key: 'k1', kind: 'llm', comp: 'ops', handler: 'zkouska.lease', input: { messages: [{ role: 'user', content: 'Tajný text Jany Vymyšlené' }] }, meta: { ref: 'abc' } });
  const r = await app.post('/worker/next', { caps: { llm: true }, models: [] }, { token: paired.token });
  assert.equal(r.status, 200, r.text);
  await app.ctx.jobs.idle();
  assert.deepEqual(seen, [{ meta: { ref: 'abc' }, id: r.json.id, key: 'k1', kind: 'llm', handler: 'zkouska.lease', comp: 'ops' }]);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].meta, { ref: 'abc' });
  assert.ok(!JSON.stringify([seen, events]).includes('Tajný'));
  assert.throws(() => app.ctx.jobs.onLease('', () => {}), TypeError);
});

// ───────────── hledání ─────────────

test('ctx.reindex: po změně funkce pro hledání se index kolekce přepočítá', async t => {
  let field = 'title';
  const app = await createTestApp({ modules: [{ name: 'x', init(ctx) {
    ctx.collection('veci', { comp: 'ops', schema: { type: 'object', properties: { title: { type: 'string' }, note: { type: 'string' } } } });
    ctx.searchable('veci', r => ({ title: r[field], text: '', kind: 'vec', link: '#/veci' }));
  } }] });
  t.after(() => app.close());
  await app.setup();
  await app.ctx.col('veci').put({ title: 'jablko', note: 'hruška' });
  await sleep(20);
  const found = async q => (await app.ctx.search(q)).map(x => x.title);
  assert.deepEqual(await found('jablko'), ['jablko']);
  field = 'note';
  assert.equal(app.ctx.reindex('veci'), true);
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(await found('hruska'), ['hruška']);
  assert.deepEqual(await found('jablko'), []);
  assert.throws(() => app.ctx.reindex('neexistuje'), TypeError);
});

// ───────────── odchozí požadavky ─────────────

test('ctx.fetch: maxRedirects jen sníží výchozí strop', async () => {
  const hops = n => async url => {
    const i = Number(new URL(url).pathname.slice(1)) || 0;
    return i < n ? new Response('', { status: 302, headers: { location: `/${i + 1}` } }) : new Response('cíl', { status: 200 });
  };
  const run = (n, opts) => createFetch({ fetchImpl: hops(n) })('https://example.com/0', opts);
  assert.equal((await run(1, { maxRedirects: 1 })).status, 200);
  await assert.rejects(run(2, { maxRedirects: 1 }), e => e.code === 'REDIRECTS');
  await assert.rejects(run(1, { maxRedirects: 0 }), e => e.code === 'REDIRECTS');
  assert.equal((await run(4, { maxRedirects: 50 })).status, 200);
  await assert.rejects(run(5, { maxRedirects: 50 }), e => e.code === 'REDIRECTS', 'víc než výchozí 4 nejde');
  assert.equal((await run(4)).status, 200);
  for (const bad of [-1, 1.5, '2']) await assert.rejects(run(0, { maxRedirects: bad }), TypeError);
});

// ───────────── ukotvení ─────────────

test('numbersIn a grounded(amount): rozpětí se rozepíše na meze, data, účty a telefony ne', () => {
  for (const text of ['Glukóza 3,9–5,6 mmol/l', 'Glukóza 3,9-5,6 mmol/l', 'ref. 3.9—5.6', '(3,9–5,6)']) {
    assert.ok(grounded(3.9, text, 'amount'), text);
    assert.ok(grounded(5.6, text, 'amount'), text);
  }
  assert.ok(grounded(135, 'Sodík 135-145 mmol/l', 'amount'));
  assert.ok(grounded(145, 'Sodík 135-145 mmol/l', 'amount'));
  assert.ok(grounded(1.025, 'Hustota 1,015–1,025', 'amount'));
  assert.deepEqual([...numbersIn('rozmezí 10–20')].sort((a, b) => a - b), [10, 20]);
  for (const [value, text] of [
    [12, 'Splatnost 21-12-2026'], [2026, 'Splatnost 21-12-2026'],
    [603, 'Telefon 603-123-456'], [123, 'Telefon 603-123-456'],
    [19, 'Účet 19-2000145399/0800'],
    [12, 'Období 2026-12'], [12, 'Platnost 12-2026'],
    [10, 'Ordinace 10:00-12:00'],
    [5, 'Hodnota 5,6-3,9'], [2, 'Dávka 1/2-3'],
    [123456, 'Kód 123456-123457'], [3.9999, 'Mez 3,9999-5,1'],
  ]) assert.equal(grounded(value, text, 'amount'), false, `${value} v „${text}“`);
});

test('isSecretName: …Key, _key, token a heslo ano; monkey, hockey, sortKey, publicKey ne', () => {
  for (const k of ['fintermKey', 'apiKey', 'api_key', 'API_KEY', 'FINTERM_KEY', 'key', 'accessKey', 'token', 'accessToken', 'password', 'heslo', 'passkey', 'clientSecret']) assert.ok(isSecretName(k), k);
  for (const k of ['monkey', 'hockey', 'turkey', 'whiskey', 'keyboard', 'keyword', 'sortKey', 'groupKey', 'publicKey', 'dedupeKey', 'sort_key', 'url', 'monthly']) assert.ok(!isSecretName(k), k);
});

// ───────────── sestavení a HTTP ─────────────

test('server.js načte lib/modules.js jen dynamicky, když modules chybí', () => {
  const src = fs.readFileSync(path.join(HERE, '..', '..', 'finterm-terminal', 'hooks', 'moje', 'server.js'), 'utf8');
  assert.doesNotMatch(src, /^import[^\n]*lib\/modules\.js/m);
  assert.match(src, /import\('\.\/lib\/modules\.js'\)/);
});

test('GET /api/moduly: které moduly se zavedly, jen pro přihlášené', async t => {
  const app = await createTestApp({ allowBrokenModules: true, modules: [{ name: 'dobry', init() {} }, { name: 'vadny', init() { throw new Error('rozbitý modul s textem Jany'); } }] });
  t.after(() => app.close());
  assert.equal((await app.get('/api/moduly')).status, 401);
  await app.setup();
  const r = await app.get('/api/moduly');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { modules: [{ name: 'dobry', ok: true }, { name: 'vadny', ok: false }] });
});

test('route schema: tělo se ověří před trasou, 422 INVALID s polem a českou hláškou', async t => {
  const bodies = [];
  const app = await createTestApp({ modules: [{ name: 'x', init(ctx) {
    ctx.route('POST', '/api/zkouska/schema', req => { bodies.push(req.body); return { ok: true }; }, { schema: { type: 'object', properties: { name: { type: 'string', maxLength: 5 }, n: { type: 'integer' } }, required: ['name'] } });
    assert.throws(() => ctx.route('GET', '/api/zkouska/schema', () => ({}), { schema: { type: 'object' } }), /schéma/);
    assert.throws(() => ctx.route('PUT', '/api/zkouska/schema', () => ({}), { schema: { type: 'object', preklep: 1 } }), TypeError);
  } }] });
  t.after(() => app.close());
  await app.setup();
  for (const [body, field] of [[{}, 'name'], [{ name: 'dlouhé jméno' }, 'name'], [{ name: 'ok', n: 1.5 }, 'n'], [{ name: 'ok', jine: 1 }, 'jine']]) {
    const r = await app.post('/api/zkouska/schema', body);
    assert.equal(r.status, 422, JSON.stringify(body));
    assert.equal(r.json.code, 'INVALID');
    assert.equal(r.json.field, field);
    assert.match(r.json.error, /^[A-ZĚŠČŘŽÝÁÍÉÚŮ][^]*\.$/);
    assert.ok(!r.text.includes('dlouhé jméno'), 'hláška neopakuje hodnotu');
  }
  assert.equal((await app.post('/api/zkouska/schema', { name: 'ok' })).status, 200);
  assert.deepEqual(bodies, [{ name: 'ok' }]);
});

test('Cross-Origin-Opener-Policy jen tam, kde ji prohlížeč použije (https, localhost)', async t => {
  const app = await createTestApp();
  t.after(() => app.close());
  const coop = async headers => (await app.get('/api/stav', headers)).headers['cross-origin-opener-policy'];
  assert.equal(await coop({}), 'same-origin', 'localhost je zabezpečený kontext');
  assert.equal(await coop({ host: '100.101.102.103:8421' }), undefined, 'http přes Tailscale ji ignoruje');
  assert.equal(await coop({ host: '100.101.102.103:8421', headers: { 'X-Forwarded-Proto': 'https' } }), 'same-origin');
  assert.equal(await coop({ host: 'moje.tailnet-ukazka.ts.net', headers: { 'X-Forwarded-Proto': 'https' } }), 'same-origin');
  const r = await app.get('/api/stav', { host: '100.101.102.103:8421' });
  for (const h of ['x-frame-options', 'content-security-policy', 'cross-origin-resource-policy']) assert.ok(r.headers[h], h);
});
