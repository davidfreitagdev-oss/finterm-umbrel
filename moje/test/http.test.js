import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { HttpError } from '../../finterm-terminal/hooks/moje/lib/util.js';
import { SECURITY_HEADERS, canonicalPath, createHttp, describeError, hostAllowed, loadStatic, originAllowed, sniffMime, tableOf } from '../../finterm-terminal/hooks/moje/lib/http.js';
import { createTestApp, request, tempDir } from './helpers.js';

const NOTE = { type: 'object', properties: { text: { type: 'string', maxLength: 200 } }, required: ['text'] };
const BYTES = { 'Content-Type': 'application/octet-stream' };
const pause = ms => new Promise(r => { setTimeout(r, ms); });

/** Modul s trasami, na kterých jde vyzkoušet chování HTTP vrstvy. */
function probe(state = {}) {
  return {
    name: 'zkouska',
    init(ctx) {
      state.hits = 0;
      ctx.collection('notes', { comp: 'ops', schema: NOTE, trash: true });
      ctx.collection('plain', { comp: 'private', schema: NOTE });
      ctx.crud('/api/notes', 'notes', { before: obj => ({ ...obj, text: String(obj.text ?? '').trim() }) });
      ctx.crud('/api/plain', 'plain');
      ctx.collection('envelope', { comp: 'private', schema: NOTE });
      ctx.crud('/api/envelope', 'envelope', { sudo: true });
      ctx.route('POST', '/api/echo', async req => { state.hits++; return { body: req.body, query: Object.fromEntries(req.query) }; });
      ctx.route('GET', '/api/things/:id', async req => ({ id: req.params.id }));
      ctx.route('GET', '/api/things/special', async () => ({ special: true }));
      ctx.route('GET', '/api/boom', async () => { throw new Error('rodné číslo 000000/0000'); });
      ctx.route('GET', '/api/typed', async () => { throw new HttpError(422, 'Zadejte název.', { code: 'NAME', field: 'name' }); });
      ctx.route('GET', '/api/secret', async () => ({ ok: true }), { sudo: true });
      ctx.route('GET', '/api/hidden', async () => ({ ok: true }), { comp: 'private' });
      ctx.route('GET', '/api/empty', async () => ctx.reply(204));
      ctx.route('GET', '/api/stream', async () => ctx.file({ body: (async function* () { yield Buffer.from('abc'); yield Buffer.from('def'); })(), name: 'Zpráva „1“; říjen.txt', mime: 'text/html' }));
      ctx.route('GET', '/api/broken', async () => ctx.file({ body: (async function* () { throw new HttpError(500, 'Soubor je poškozený.', { code: 'BLOB_DAMAGED' }); })() }));
      ctx.route('GET', '/api/torn', async () => ctx.file({ body: (async function* () { yield Buffer.alloc(1000); throw new Error('uprostřed'); })(), size: 5000 }));
      ctx.route('POST', '/api/slow', async req => { state.entered?.(); await state.gate; return { size: req.body.length }; }, { raw: true, limit: 1024 * 1024 });
      ctx.route('POST', '/ingest/data', async req => ({ who: req.principal }), { auth: async token => (token === 'strojovy-token-0001' ? 'watch' : null) });
    },
  };
}

test('kanonická cesta: 26 vektorů', () => {
  const good = ['/', '/worker/jobs', '/ingest/hae?x=1', '/api/zaznamy/abc_1-2.~', '/js/core/dom.js', '/api/a?q=%2e%2e/../x', '/healthz'];
  const wrong = ['', '*', 'worker/jobs', '//worker/jobs', '/worker//jobs', '/worker/', '/worker/../api/records', '/worker/./x', '/worker/%2e%2e/api/records', '/worker/..%2fapi/records', '/worker/..%5capi/records',
    '/api/records/../../worker/x', '/worker/..;/api/records', '/worker/x%00', '/%77orker/jobs', '/worker%2fjobs', 'http://evil/worker/jobs', '/worker\\..\\api', '/api/žlutý'];
  assert.equal(good.length + wrong.length, 26);
  for (const p of good) assert.equal(canonicalPath(p), p.split('?')[0], p);
  for (const p of wrong) assert.equal(canonicalPath(p), null, p);
  assert.equal(canonicalPath(`/${'a'.repeat(2047)}`)?.length, 2048);
  assert.equal(canonicalPath(`/${'a'.repeat(2048)}`), null);
  assert.equal(canonicalPath('/api/x#y'), null);
  assert.equal(canonicalPath(undefined), null);
});

test('tabulka se určuje podle celého prvního úseku', () => {
  assert.deepEqual(['/worker/next', '/ingest', '/api', '/api/x', '/healthz', '/healthz/x', '/', '/workers/x', '/Worker/x', '/apis'].map(tableOf),
    ['machine', 'machine', 'api', 'api', 'healthz', 'static', 'static', 'static', 'static', 'static']);
});

test('Host: Tailscale a místní adresy ano, ostatní jen s povolenou sítí nebo ve strojové tabulce', () => {
  for (const h of ['100.64.0.1', '100.127.255.254:8421', 'umbrel.tail1234.ts.net', 'UMBREL.tail1234.TS.NET:443', 'localhost:8421', '127.0.0.1', '[::1]', '[::1]:8421']) assert.equal(hostAllowed(h), true, h);
  for (const h of ['192.168.1.5', '10.21.0.4:8421', '172.31.0.1', 'umbrel.local:8421', '[fd00::1]:8421', '[fe80::1]']) {
    assert.equal(hostAllowed(h), false, h);
    assert.equal(hostAllowed(h, { lan: true }), true, h);
  }
  for (const h of ['192.168.1.5', 'finterm-terminal_moje_1:8421', '[fd00::1]']) assert.equal(hostAllowed(h, { machine: true }), true, h);
  assert.equal(hostAllowed('umbrel.local', { machine: true }), false);
  assert.equal(hostAllowed('finterm-terminal_moje_1', { lan: true }), false);
  for (const h of [undefined, '', 'evil.example', '100.63.255.255', '100.128.0.1', '8.8.8.8', 'ts.net', 'evil-ts.net', 'x.ts.net.evil.example', 'x..ts.net', 'localhost.', 'localhost:0', 'localhost:99999', 'localhost:', '127.0.0.1.', '0100.64.0.1',
    '127.1', '2130706433', '[::1', '::1', '[::ffff:127.0.0.1]', '[2001:4860::1]', 'a@localhost', 'localhost/x', 'localhost, evil', ' localhost', '[::1%25lo]']) assert.equal(hostAllowed(h, { lan: true, machine: true }), false, String(h));
});

test('Origin se musí rovnat adrese stránky včetně portu', () => {
  assert.equal(originAllowed(undefined, 'localhost'), true);
  for (const [o, h] of [['http://100.64.0.1:8421', '100.64.0.1:8421'], ['https://100.64.0.1:8421', '100.64.0.1:8421'], ['http://[::1]:8421', '[::1]:8421'], ['https://x.ts.net', 'x.ts.net'], ['https://x.ts.net', 'x.ts.net:443'], ['HTTP://X.ts.net', 'x.TS.net:80']]) assert.equal(originAllowed(o, h), true, o);
  for (const [o, h] of [['null', 'localhost'], ['', 'localhost'], ['http://100.64.0.1:8420', '100.64.0.1:8421'], ['http://100.64.0.1', '100.64.0.1:8421'], ['https://x.ts.net', 'x.ts.net:80'], ['http://evil.example', 'x.ts.net'], ['http://x.ts.net@evil.example', 'x.ts.net'],
    ['http://x.ts.net/', 'x.ts.net'], ['http://x.ts.net, http://x.ts.net', 'x.ts.net'], ['file://x.ts.net', 'x.ts.net'], ['http://[::1]:8421', '[::2]:8421']]) assert.equal(originAllowed(o, h), false, o);
});

test('syrové útoky na cestu skončí 400, spojení se zavře a žádná trasa se nespustí', async t => {
  const state = {};
  const app = await createTestApp({ modules: [probe(state)] });
  t.after(app.close);
  await app.setup();
  const line = target => `POST ${target} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`;
  for (const target of ['/worker/../api/echo', '/worker/%2e%2e/api/echo', '/worker/..%2fapi/echo', '/worker/..%5capi/echo', '//api/echo', '/api//echo', '/api/echo/', '/api/./echo', '/%61pi/echo', 'http://localhost/api/echo', '/api\\echo', '/api/echo;x']) {
    const r = await app.raw(line(target));
    assert.equal(r.status, 400, target);
    assert.match(r.text, /Connection: close/i);
  }
  assert.equal(state.hits, 0);
  assert.equal((await app.raw('GET * HTTP/1.1\r\nHost: localhost\r\n\r\n')).status, 400);
  assert.equal((await app.raw(`GET /${'a'.repeat(3000)} HTTP/1.1\r\nHost: localhost\r\n\r\n`)).status, 400);
  assert.equal((await app.raw('GET /healthz HTTP/1.1\r\nHost: localhost\r\nHost: evil.example\r\n\r\n')).status, 400);
  assert.equal((await app.raw('GET /healthz HTTP/1.1\r\nConnection: close\r\n\r\n')).status, 421);
  assert.equal((await app.raw(`GET /healthz HTTP/1.1\r\nHost: localhost\r\nX: ${'a'.repeat(20_000)}\r\n\r\n`)).status, 431);
  assert.equal((await app.raw('nesmysl\r\n\r\n')).status, 400);
  for (const target of ['/api/echo', '/worker/next', '/']) {
    const r = await app.raw(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\n\r\n`);
    assert.equal(r.status, 400);
    assert.match(r.text, /X-Frame-Options: DENY/);
  }
  assert.equal((await app.get('/healthz')).status, 200);
});

test('token jedné tabulky v druhé neplatí', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  assert.equal((await app.post('/worker/next', {})).status, 401);
  assert.equal((await app.post('/ingest/data', {})).status, 401);
  assert.equal((await app.post('/ingest/data', {}, { token: null })).status, 401);
  const ok = await app.post('/ingest/data', {}, { token: 'strojovy-token-0001' });
  assert.deepEqual(ok.json, { who: 'watch' });
  const key = { token: null, headers: { 'X-Api-Key': 'strojovy-token-0001' } };
  assert.deepEqual((await app.post('/ingest/data', {}, key)).json, { who: 'watch' });
  assert.equal((await app.post('/api/echo', {}, { token: null, headers: { 'X-Api-Key': app.token } })).status, 401);
  assert.equal((await app.post('/api/echo', {}, { token: 'strojovy-token-0001' })).status, 401);
  assert.equal((await app.post('/api/echo', {}, { token: null })).status, 401);
  const { code } = (await app.post('/api/worker/kod')).json;
  const paired = await app.post('/worker/pair', { code, name: 'PC', version: '1', caps: {} }, { token: null, host: 'finterm-terminal_moje_1:8421' });
  assert.equal(paired.status, 200, paired.text);
  assert.equal((await app.get('/api/nastaveni', { token: paired.json.token })).status, 401);
});

test('nepovolený Host: statické soubory normálně (bez dat), rozhraní 421, stroj a healthz podle svých pravidel', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  // rozhraní se načte a samo ukáže vysvětlení podle 421 z /api/stav; neznámý soubor je 404 jako jinde
  const page = await app.get('/cokoli.js', { host: '192.168.1.5:8421' });
  assert.equal(page.status, 404);
  const head = await app.request('HEAD', '/', { host: 'evil.example' });
  assert.equal(head.status, 404); // testovací aplikace nemá public/; obsluhu index.html ověřuje bezpecnost-a-okraj.test.js
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['x-frame-options'], 'DENY');
  assert.match(head.headers['content-security-policy'], /frame-ancestors 'none'/);
  const api = await app.get('/api/stav', { host: '192.168.1.5:8421' });
  assert.equal(api.status, 421);
  assert.equal(api.json.code, 'HOST');
  assert.equal((await app.post('/api/setup', { password: 'x' }, { host: 'evil.example' })).status, 421);
  assert.equal((await app.get('/healthz', { host: 'finterm-terminal_moje_1:8421' })).status, 200);
  assert.equal((await app.get('/healthz', { host: 'evil.example' })).status, 421);
  assert.equal((await app.post('/worker/next', {}, { host: '10.21.0.7:8421', token: 'a'.repeat(64) })).status, 401);
  assert.equal((await app.post('/worker/next', {}, { host: 'evil.example', token: 'a'.repeat(64) })).status, 421);
});

test('povolená domácí síť platí jen dokud je nastavení otevřené', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  await app.sudo();
  assert.equal((await app.put('/api/nastaveni', { allowLan: true })).status, 200);
  assert.equal((await app.get('/api/stav', { host: 'umbrel.local:8421' })).status, 200);
  await app.restart();
  assert.equal((await app.get('/api/stav', { host: 'umbrel.local:8421' })).status, 421);
  await app.unlock();
  assert.equal((await app.get('/api/stav', { host: '192.168.1.5' })).status, 200);
});

test('cizí původ a Sec-Fetch-Site', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  const own = `http://localhost:${app.port}`;
  assert.equal((await app.post('/api/echo', {}, { origin: own })).status, 200);
  for (const origin of ['null', 'http://localhost:8420', 'http://evil.example']) {
    const r = await app.post('/api/echo', {}, { origin });
    assert.equal(r.status, 403, origin);
    assert.equal(r.json.code, 'ORIGIN');
  }
  assert.equal((await app.get('/api/stav', { origin: 'http://localhost:8420' })).status, 403);
  for (const site of ['same-origin', 'none']) assert.equal((await app.get('/api/stav', { headers: { 'Sec-Fetch-Site': site } })).status, 200);
  for (const site of ['same-site', 'cross-site', 'x']) assert.equal((await app.get('/api/stav', { headers: { 'Sec-Fetch-Site': site } })).status, 403);
  // odkaz z FinTermu na stránku projde, vložení souboru do cizí stránky ne
  assert.notEqual((await app.get('/', { headers: { 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'navigate' } })).status, 403);
  assert.equal((await app.get('/', { headers: { 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'no-cors' } })).status, 403);
  assert.equal((await app.get('/api/stav', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } })).status, 403);
  const cors = await app.request('OPTIONS', '/api/echo', { origin: own });
  assert.equal(cors.status, 405);
  assert.equal(Object.keys(cors.headers).some(k => k.startsWith('access-control')), false);
});

test('metody HEAD a OPTIONS, neznámá cesta, povinné hlavičky', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  const head = await app.request('HEAD', '/healthz');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.ok(Number(head.headers['content-length']) > 0);
  for (const [method, target, allow] of [['HEAD', '/api/stav', 'GET'], ['OPTIONS', '/api/stav', 'GET'], ['DELETE', '/api/notes', 'GET, POST'], ['POST', '/', 'GET, HEAD'], ['PUT', '/healthz', 'GET, HEAD']]) {
    const r = await app.request(method, target);
    assert.equal(r.status, 405, `${method} ${target}`);
    assert.equal(r.headers.allow, allow);
  }
  assert.equal((await app.get('/api/neznam')).status, 404);
  for (const r of [await app.get('/healthz'), await app.get('/api/neznam'), await app.get('/'), await app.get('/api/boom'), await app.request('OPTIONS', '/x'), await app.get('/', { host: 'evil.example' })]) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[k.toLowerCase()], v, k);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['set-cookie'], undefined);
  }
  assert.deepEqual((await app.get('/healthz')).json, { ok: true, app: 'finterm-moje', version: app.ctx.version });
});

test('trasy: přednost doslovného úseku, 204, chyba s polem, zákaz trasy bez relace', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  assert.deepEqual((await app.get('/api/things/special')).json, { special: true });
  assert.deepEqual((await app.get('/api/things/42')).json, { id: '42' });
  const empty = await app.get('/api/empty');
  assert.equal(empty.status, 204);
  assert.equal(empty.body.length, 0);
  const typed = await app.get('/api/typed');
  assert.equal(typed.status, 422);
  assert.deepEqual(typed.json, { error: 'Zadejte název.', code: 'NAME', field: 'name' });
  assert.throws(() => app.ctx.route('GET', '/api/verejne', async () => 1, { auth: false }), /musí vyžadovat relaci/);
  assert.throws(() => app.ctx.route('GET', '/api/things/:jiny', async () => 1), /už existuje/);
  assert.throws(() => app.ctx.route('GET', '/jinam', async () => 1), /neplatná cesta/);
  assert.throws(() => app.ctx.machineRoute('GET', '/api/x', async () => 1), /strojové/);
});

test('neočekávaná chyba: odpověď ani log neobsahují text výjimky a server běží dál', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  const r = await app.get('/api/boom');
  assert.equal(r.status, 500);
  assert.equal(r.json.code, 'INTERNAL');
  const ref = /kód ([0-9a-f]{8})/.exec(r.json.error)[1];
  assert.doesNotMatch(r.text, /rodné/);
  assert.match(app.logs.find(l => l.includes(ref)), /GET \/api\/boom Error http\.test\.js:\d+:\d+$/);
  assert.equal(app.logs.some(l => l.includes('rodné')), false);
  assert.equal((await app.get('/healthz')).status, 200);
  assert.equal(describeError(Object.assign(new TypeError('tajné'), { code: 'x y' })).includes('tajné'), false);
  assert.equal(describeError(null), 'object');
});

test('JSON: typ, kódování, tvar, zanoření a __proto__', async t => {
  const state = {};
  const app = await createTestApp({ modules: [probe(state)] });
  t.after(app.close);
  await app.setup();
  const send = (body, type = 'application/json', headers = {}) => app.request('POST', '/api/echo', { body, headers: { ...(type ? { 'Content-Type': type } : {}), ...headers } });
  assert.deepEqual((await app.request('POST', '/api/echo?a=1&b=%C5%BE', { json: { x: 'ž' } })).json, { body: { x: 'ž' }, query: { a: '1', b: 'ž' } });
  assert.equal((await send('{}', 'application/json; charset=UTF-8')).status, 200);
  assert.deepEqual((await app.request('POST', '/api/echo')).json.body, {});
  for (const [body, type, headers] of [['{}', 'text/plain'], ['{}', null], ['a=1', 'application/x-www-form-urlencoded'], ['{}', 'application/json; charset=utf-16'], ['{}', 'application/jsonx'], ['{}', 'application/octet-stream'], ['{}', 'application/json', { 'Content-Encoding': 'gzip' }]]) {
    assert.equal((await send(body, type, headers)).status, 415, String(type));
  }
  const before = state.hits;
  for (const body of ['{', '1', 'null', '"x"', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), '{"a":{"__proto__":{"admin":true}}}', '{"\\u005f_proto__":1}', '['.repeat(500_000), '['.repeat(100) + ']'.repeat(100)]) {
    const r = await send(body);
    assert.equal(r.status, 400, String(body).slice(0, 30));
    assert.equal(r.json.code, 'JSON');
  }
  assert.equal(state.hits, before);
  assert.equal((await app.request('GET', '/api/typed', { body: 'x' })).status, 400);
});

test('413 dojde klientovi, i když ještě posílá, a to i bez Content-Length', async t => {
  const app = await createTestApp({ modules: [probe()], timeouts: { linger: 3000 } });
  t.after(app.close);
  await app.setup();
  const big = Buffer.alloc(6 * 1024 * 1024, 0x20);
  for (let i = 0; i < 5; i++) {
    const r = await app.request('POST', '/api/echo', { body: big, headers: { 'Content-Type': 'application/json' } });
    assert.equal(r.status, 413);
    assert.equal(r.json.code, 'TOO_LARGE');
    assert.equal(r.headers.connection, 'close');
  }
  assert.equal((await app.request('POST', '/api/slow', { body: big, headers: { ...BYTES, 'Transfer-Encoding': 'chunked' } })).status, 413);
  // odmítnutí bez přihlášení musí dojít stejně spolehlivě
  assert.equal((await app.request('POST', '/api/blobs?comp=private', { token: null, body: big, headers: BYTES })).status, 401);
  // odpověď odejde hned, ne až po dočtení těla
  const started = performance.now();
  const answer = await new Promise((resolve, reject) => {
    const s = net.connect(app.port, '127.0.0.1');
    s.on('error', reject);
    s.write(`POST /api/echo HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/json\r\nContent-Length: 90000000\r\n\r\n{`);
    s.once('data', d => { resolve(d.toString()); s.destroy(); });
  });
  assert.match(answer, /^HTTP\/1\.1 413 /);
  assert.ok(performance.now() - started < 2000);
  assert.equal((await app.get('/healthz')).status, 200);
});

test('odmítnuté tělo se nečte donekonečna', async t => {
  const app = await createTestApp({ modules: [probe()], timeouts: { linger: 300 } });
  t.after(app.close);
  const started = performance.now();
  const r = await app.raw('POST /api/echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
  assert.equal(r.status, 401);
  assert.ok(performance.now() - started < 5000);
});

test('Expect: 100-continue: odmítnutí přijde místo výzvy k odeslání', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  const head = length => `POST /api/echo HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nExpect: 100-continue\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;
  assert.equal((await app.raw(head(9_000_000))).status, 413);
  const yes = await app.raw(head(7), { more: s => s.once('data', () => s.write('{"a":1}')) });
  assert.match(yes.text, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 OK/);
});

test('pomalé nahrávání skončí 408 a uvolní místo', async t => {
  const app = await createTestApp({ modules: [probe()], timeouts: { headers: 400, request: 400, linger: 200, check: 10_000 } });
  t.after(app.close);
  await app.setup();
  const head = `POST /api/slow HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\n`;
  const drip = s => { const i = setInterval(() => { if (s.destroyed) clearInterval(i); else s.write('x'); }, 50); s.on('close', () => clearInterval(i)); };
  for (const r of await Promise.all([app.raw(head, { more: drip }), app.raw(head, { more: drip })])) {
    assert.equal(r.status, 408);
    assert.match(r.text, /TIMEOUT/);
  }
  assert.deepEqual((await app.request('POST', '/api/slow', { body: 'abc', headers: BYTES })).json, { size: 3 });
});

test('nedokončené hlavičky zavře server sám', async t => {
  const app = await createTestApp({ timeouts: { headers: 200, request: 400, check: 50 } });
  t.after(app.close);
  assert.equal((await app.raw('GET /healthz HTTP/1.1\r\nHost: loc')).status, 408);
});

test('nejvýš dvě nahrání současně; přerušené nahrání místo uvolní', async t => {
  const state = {};
  const app = await createTestApp({ modules: [probe(state)] });
  t.after(app.close);
  await app.setup();
  let open, entered = 0;
  state.gate = new Promise(r => { open = r; });
  const both = new Promise(r => { state.entered = () => { if (++entered === 2) r(); }; });
  const slow = () => app.request('POST', '/api/slow', { body: 'abc', headers: BYTES });
  const running = [slow(), slow()];
  await both;
  const third = await slow();
  assert.equal(third.status, 429);
  assert.equal(third.json.code, 'BUSY');
  assert.equal((await app.post('/api/echo', {})).status, 200, 'běžné požadavky limit nahrávání neovlivní');
  open();
  for (const r of await Promise.all(running)) assert.equal(r.status, 200);

  for (let i = 0; i < 2; i++) {
    const socket = net.connect(app.port, '127.0.0.1');
    socket.write(`POST /api/slow HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\nxxx`);
    await pause(50);
    socket.destroy();
  }
  await pause(50);
  for (const r of await Promise.all([slow(), slow()])) assert.equal(r.status, 200);
});

test('ctx.file: vždy příloha, sandbox, neaktivní typ, bezpečný název; chyba před prvním blokem je řádná odpověď', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  const r = await app.get('/api/stream');
  assert.equal(r.text, 'abcdef');
  assert.equal(r.headers['content-type'], 'application/octet-stream');
  assert.match(r.headers['content-security-policy'], /^sandbox/);
  assert.match(r.headers['content-disposition'], /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''Zpr%C3%A1va/);
  assert.equal(r.headers['content-disposition'].split('"').length, 3);
  const broken = await app.get('/api/broken');
  assert.equal(broken.status, 500);
  assert.equal(broken.json.code, 'BLOB_DAMAGED');
  await assert.rejects(app.get('/api/torn'));
  assert.equal((await app.get('/healthz')).status, 200);
});

test('zavřená část 423, citlivá akce 403 SUDO', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  assert.equal((await app.get('/api/hidden')).status, 200);
  const sudo = await app.get('/api/secret');
  assert.equal(sudo.status, 403);
  assert.equal(sudo.json.code, 'SUDO');
  assert.equal((await app.get('/api/envelope')).json.code, 'SUDO');
  await app.sudo();
  assert.equal((await app.get('/api/secret')).status, 200);
  assert.equal((await app.get('/api/envelope')).status, 200);
  app.ctx.vault.close('private');
  const locked = await app.get('/api/hidden');
  assert.equal(locked.status, 423);
  assert.equal(locked.json.code, 'LOCKED');
});

test('CRUD: verze, koš, obnovení, trvalé smazání s heslem', async t => {
  const app = await createTestApp({ modules: [probe()] });
  t.after(app.close);
  await app.setup();
  const made = (await app.post('/api/notes', { text: ' první ', id: 'podstrcene', rev: 7, deletedAt: '2020-01-01T00:00:00.000Z' })).json;
  assert.match(made.id, /^[0-9a-f]{32}$/);
  assert.equal(made.rev, 1);
  assert.equal(made.text, 'první');
  assert.equal(made.deletedAt, undefined);
  const bad = await app.post('/api/notes', { text: 'x'.repeat(300) });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.field, 'text');
  assert.equal((await app.post('/api/notes', [])).status, 422);
  const url = `/api/notes/${made.id}`;
  const noRev = await app.put(url, { text: 'b' });
  assert.equal(noRev.status, 422);
  assert.equal(noRev.json.field, 'rev');
  assert.equal((await app.put(url, { text: 'b', rev: 1 })).json.rev, 2);
  assert.equal((await app.put(url, { text: 'c', rev: 1 })).status, 409);
  assert.equal((await app.get(url)).json.text, 'b');
  assert.equal((await app.del(url)).status, 200);
  assert.equal((await app.del(url)).status, 404);
  assert.deepEqual((await app.get('/api/notes')).json, []);
  assert.equal((await app.get('/api/notes?smazane=1')).json.length, 1);
  assert.equal((await app.put(url, { text: 'd', rev: 3 })).status, 404);
  assert.equal((await app.post(`${url}/obnovit`)).json.text, 'b');
  assert.equal((await app.post(`${url}/obnovit`)).status, 404);
  await app.del(url);
  assert.equal((await app.del(`${url}/natrvalo`)).json.code, 'SUDO');
  await app.sudo();
  assert.equal((await app.del(`${url}/natrvalo`)).status, 200);
  assert.equal((await app.get(url)).status, 404);

  const plain = (await app.post('/api/plain', { text: 'x' })).json;
  assert.equal((await app.del(`/api/plain/${plain.id}/natrvalo`)).status, 404, 'bez koše není co mazat natrvalo');
  assert.equal((await app.del(`/api/plain/${plain.id}`)).status, 200);
});

test('statické soubory jen ze seznamu, ETag a 304', async t => {
  const { dir, remove } = tempDir();
  const pub = path.join(dir, 'public');
  fs.mkdirSync(path.join(pub, 'js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tajne.txt'), 'tajne');
  for (const [f, s] of [['index.html', '<!doctype html>'], ['js/app.js', 'export {}'], ['stary.js', 'pozustatek']]) fs.writeFileSync(path.join(pub, f), s);
  fs.writeFileSync(path.join(pub, 'files.json'), JSON.stringify(['index.html', 'js/app.js', '../tajne.txt', '/etc/passwd', 'chybi.js', 'js', 'api/x', 7]));
  const logs = [];
  assert.deepEqual([...(await loadStatic(pub, m => logs.push(m))).keys()].sort(), ['/', '/index.html', '/js/app.js'], 'stránka bez skriptů žádnou verzi nemá');
  assert.match(logs[0], /6 položek/);

  const app = await createTestApp({ publicDir: pub });
  t.after(async () => { await app.close(); remove(); });
  const js = await app.get('/js/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /text\/javascript/);
  assert.equal(js.headers['cache-control'], 'no-cache');
  const again = await app.get('/js/app.js', { headers: { 'If-None-Match': `"x", W/${js.headers.etag}` } });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal((await app.get('/')).text, '<!doctype html>');
  const head = await app.request('HEAD', '/');
  assert.equal(head.headers['content-length'], '15');
  assert.equal(head.body.length, 0);
  for (const p of ['/stary.js', '/files.json', '/tajne.txt', '/js']) assert.equal((await app.get(p)).status, 404, p);
});

test('statické soubory: skripty a styly pod adresou s verzí se uloží natrvalo, po změně dostanou novou', async t => {
  const { dir, remove } = tempDir();
  const pub = path.join(dir, 'public');
  fs.mkdirSync(path.join(pub, 'js', 'core'), { recursive: true });
  const long = `// ${'x'.repeat(3000)}\n`;
  const write = (f, s) => fs.writeFileSync(path.join(pub, f), s);
  write('index.html', '<!doctype html><html><head><link rel="icon" href="icon.svg"><link rel="stylesheet" href="app.css"><script type="module" src="js/app.js"></script><script src="js/neni.js"></script></head><body></body></html>');
  write('app.css', `/* ${'y'.repeat(2000)} */`);
  write('js/app.js', `import './core/a.js';\n${long}`);
  write('js/core/a.js', 'export const a = 1;');
  write('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  write('files.json', JSON.stringify(['app.css', 'icon.svg', 'index.html', 'js/app.js', 'js/core/a.js']));
  const start = async () => { const app = await createTestApp({ publicDir: pub }); t.after(app.close); return app; };
  t.after(remove);
  const app = await start();
  const page = await app.get('/');
  assert.equal(page.headers['cache-control'], 'no-cache', 'stránka se ověřuje vždy');
  const base = /src="(v\/[A-Za-z0-9_-]{16})\/js\/app\.js"/.exec(page.text)?.[1];
  assert.ok(base, page.text);
  assert.ok(page.text.includes(`href="${base}/app.css"`));
  assert.ok(page.text.includes(`<link rel="modulepreload" href="${base}/js/core/a.js">`), 'importy se ohlásí předem');
  assert.ok(!page.text.includes(`modulepreload" href="${base}/js/app.js"`));
  assert.ok(page.text.includes('href="icon.svg"') && page.text.includes('src="js/neni.js"'), 'ostatní adresy beze změny');

  const js = await app.get(`/${base}/js/app.js`);
  assert.deepEqual([js.status, js.headers['cache-control'], js.headers.vary, js.headers['content-encoding']], [200, 'max-age=31536000, immutable', 'Accept-Encoding', undefined]);
  assert.equal(js.text, `import './core/a.js';\n${long}`);
  assert.equal((await app.get(`/${base}/js/core/a.js`)).text, 'export const a = 1;', 'relativní import zůstane ve stejné verzi');
  assert.equal((await app.get('/js/app.js')).headers['cache-control'], 'no-cache', 'adresa bez verze platí dál');
  for (const p of [`/${base}/index.html`, `/${base}/icon.svg`, '/v/AAAAAAAAAAAAAAAA/js/app.js', `/${base}`]) assert.equal((await app.get(p)).status, 404, p);

  // komprese: menší tělo, stejný obsah, vlastní ETag; q=0 ji zakáže, malý soubor zůstane, jak je
  const packed = await app.get(`/${base}/js/app.js`, { headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.deepEqual([packed.status, packed.headers['content-encoding'], Number(packed.headers['content-length'])], [200, 'gzip', packed.body.length]);
  assert.ok(packed.body.length < js.body.length / 5);
  assert.equal(zlib.gunzipSync(packed.body).toString(), js.text);
  assert.notEqual(packed.headers.etag, js.headers.etag);
  const known = await app.get(`/${base}/js/app.js`, { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': packed.headers.etag } });
  assert.deepEqual([known.status, known.body.length, known.headers['content-encoding']], [304, 0, undefined]);
  assert.equal((await app.get('/app.css', { headers: { 'Accept-Encoding': 'gzip;q=0, identity' } })).headers['content-encoding'], undefined);
  assert.equal((await app.get('/js/core/a.js', { headers: { 'Accept-Encoding': 'gzip' } })).headers['content-encoding'], undefined);

  // změna jediného souboru = nová verze všech, stará adresa zmizí
  write('js/core/a.js', 'export const a = 2;');
  const next = await start(), page2 = (await next.get('/')).text;
  assert.ok(!page2.includes(base) && /src="v\/[A-Za-z0-9_-]{16}\/js\/app\.js"/.test(page2));
  assert.equal((await next.get(`/${base}/js/app.js`)).status, 404);
  assert.notEqual((await next.get('/')).headers.etag, page.headers.etag);
});

test('typ obsahu podle bajtů', () => {
  const b = (s, enc = 'latin1') => Buffer.from(s, enc);
  const cases = [
    [b('%PDF-1.7\n'), 'application/pdf'], [b('\xff\xd8\xff\xe0'), 'image/jpeg'], [b('\x89PNG\r\n\x1a\n'), 'image/png'], [b('GIF89a'), 'image/gif'], [b('RIFF\0\0\0\0WEBPVP8 '), 'image/webp'], [b('RIFF\0\0\0\0WAVEfmt '), 'audio/wav'],
    [b('\0\0\0\x18ftypheic'), 'image/heic'], [b('\0\0\0\x18ftypM4A '), 'audio/mp4'], [b('\0\0\0\x18ftypisom'), 'video/mp4'], [b('ID3\x04'), 'audio/mpeg'], [b('\xff\xfb\x90\x00'), 'audio/mpeg'], [b('OggS'), 'audio/ogg'], [b('PK\x03\x04'), 'application/zip'],
    [Buffer.concat([b('308201000609', 'hex'), b('2a864886f70d010702', 'hex'), b('<q:MessageDownloadResponse xmlns:q="http://isds.czechpoint.cz/v20"')]), 'application/vnd.software602.filler.form-xml-zip'],
    [b('<?xml version="1.0"?>\n<!-- x --><Vysledky/>'), 'application/xml'], [b('<n:a xmlns:n="urn:x"/>'), 'application/xml'],
    [b('datum;částka\n2026-01-02;1\n2026-01-03;2\n', 'utf8'), 'text/csv'], [b('Dobrý den,\nposílám zprávu.', 'utf8'), 'text/plain'], [Buffer.concat([b('efbbbf', 'hex'), b('a;b\n1;2')]), 'text/csv'],
    [b('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), 'application/octet-stream'], [b('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "b">]><svg/>'), 'application/octet-stream'],
    [b('<?xml version="1.0"?><x:html xmlns:x="http://www.w3.org/1999/xhtml"/>'), 'application/octet-stream'], [b('<!doctype html><p>'), 'application/octet-stream'], [b('  <script>alert(1)</script>'), 'application/octet-stream'],
    [b('MZ\0\x01'), 'application/octet-stream'], [b(''), 'application/octet-stream'],
  ];
  for (const [buf, mime] of cases) assert.equal(sniffMime(buf), mime, buf.toString('latin1').slice(0, 40));
  assert.equal(sniffMime(crypto.createHash('sha512').update('x').digest()), 'application/octet-stream');
});

test('createHttp samostatně: neplatná registrace a ukončení bez spuštění', async () => {
  const http = createHttp({ version: '0', authenticate: () => null, isOpen: () => false, col: () => undefined });
  assert.throws(() => http.route('TRACE', '/api/x', () => 1), /metoda/);
  assert.throws(() => http.route('GET', '/api/x'), /chybí funkce/);
  assert.throws(() => http.route('GET', '/api/:a/%2f', () => 1), /neplatná cesta/);
  assert.throws(() => http.crud('/api/x', 'neni'), /zaregistrovaná/);
  assert.throws(() => http.file({ body: 'text' }), /Buffer/);
  await http.close(10);
});

test('ukončení: dlouhý dotaz stroje skončí hned, běžný požadavek doběhne, nový se nepřijme', async t => {
  const state = {};
  const app = await createTestApp({ modules: [probe(state), {
    name: 'dlouhy',
    init(ctx) {
      ctx.machineRoute('POST', '/ingest/wait', req => new Promise(r => {
        state.waiting?.();
        req.signal.addEventListener('abort', () => r(ctx.reply(204)), { once: true });
      }), { auth: async token => (token === 'strojovy-token-0002' ? 'wait' : null) });
    },
  }] });
  t.after(app.close);
  await app.setup();
  let open;
  state.gate = new Promise(r => { open = r; });
  const entered = new Promise(r => { state.entered = r; });
  const waiting = new Promise(r => { state.waiting = r; });
  const poll = app.post('/ingest/wait', {}, { token: 'strojovy-token-0002' });
  const upload = app.request('POST', '/api/slow', { body: 'abcd', headers: BYTES });
  await Promise.all([entered, waiting]);
  const stopping = app.app.stop();
  assert.equal((await poll).status, 204);
  await assert.rejects(request(app.port, 'GET', '/healthz'));
  open();
  assert.deepEqual((await upload).json, { size: 4 });
  await stopping;
  assert.equal(app.ctx.vault.info().ops, 'closed');
});
