// Vstup přes FinTerm: lístek, propustka, brána před /api/* na všech trasách a ochrana zdroje za ní (návrh kap. 4 a 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import modules from '../../finterm-terminal/hooks/moje/lib/modules.js';
import { aimsAtApi, createEntrance, deriveKey } from '../../finterm-terminal/hooks/moje/lib/vstup.js';
import { PASSWORD, SEED, START, createTestApp, fakeClock, proof, rawRequest, request } from './helpers.js';

const MIN = 60_000, DAY = 86_400_000;
const NO = { token: null, pass: null };
const vstup = (app, listek, opts = {}) => app.post('/api/vstup', { listek }, { ...NO, ...opts });
const app = async (t, options = {}) => { const a = await createTestApp({ seed: SEED, ...options }); t.after(a.close); return a; };

test('lístek se vymění za propustku na 30 dní a ta pustí na /api; bez ní nejde ani založit trezor', async t => {
  const a = await app(t, { enter: false });
  assert.deepEqual([(await a.post('/api/setup', { password: PASSWORD })).status, a.ctx.vault.exists()], [403, false]);
  const r = await vstup(a, a.ticket());
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json).sort(), ['do', 'propustka']);
  assert.match(r.json.propustka, /^p1\.\d{13}\.[\w-]{22}\.[\w-]{43}$/);
  assert.equal(r.json.do, new Date(a.clock() + 30 * DAY).toISOString());
  a.pass = r.json.propustka;
  assert.equal((await a.get('/api/stav')).status, 200);
  await a.setup();
  assert.equal((await a.get('/api/nastaveni')).status, 200);
  // propustka nenahrazuje relaci a relace nenahrazuje propustku
  assert.equal((await a.get('/api/nastaveni', { token: null })).status, 401);
  const only = await a.get('/api/nastaveni', { pass: null });
  assert.deepEqual([only.status, only.json.code], [403, 'VSTUP']);
  // platí i po restartu, po 30 dnech končí a nová je na jedno otevření z FinTermu
  await a.restart();
  assert.equal((await a.get('/api/stav')).status, 200);
  a.clock.tick(30 * DAY - 1);
  assert.equal((await a.get('/api/stav')).status, 200);
  a.clock.tick(1);
  assert.equal((await a.get('/api/stav')).json.code, 'VSTUP');
  await a.enter();
  assert.equal((await a.get('/api/stav')).status, 200);
});

test('bez propustky vrátí každá trasa /api/* jen 403 VSTUP, i neznámá, jinou metodou a v jiném zápisu cesty', async t => {
  const a = await app(t, { modules });
  await a.setup();
  const routes = a.app.routes();
  assert.ok(routes.length > 150, `tabulka tras má ${routes.length} položek`);
  assert.ok(['GET /api/stav', 'POST /api/setup', 'POST /api/unlock', 'POST /api/obnova', 'POST /api/lock', 'POST /api/vstup'].every(x => routes.some(r => `${r.method} ${r.pattern}` === x)));
  const paths = [...new Set(routes.map(r => r.pattern.replace(/:[^/]+/g, 'abc')))];
  const targets = [
    ...routes.map(r => [r.method, r.pattern.replace(/:[^/]+/g, 'abc')]),
    ...paths.flatMap(p => ['HEAD', 'OPTIONS', 'PATCH', 'GET', 'DELETE'].map(m => [m, p])),
    ...['/api', '/api/', '/api/neni', '/api/stav/', '/api/stav?x=1', '//api/stav', '/api//stav', '///api/stav', '/API/stav', '/Api/Stav', '/api%2Fstav', '/api%2fstav', '/%61pi/stav', '/%2561pi/stav', '/%2Fapi/stav', '/./api/stav',
      '/api/./stav', '/api/../api/stav', '/api/../stav', '/x/../api/stav', '/x/%2e%2e/api/stav', '/healthz/../api/stav', '/worker/../api/stav', '/\\api/stav', '/api\\stav', '/api;x=1/stav', '/api/stav%00', '/api/vstup/', '//api/vstup', '/API/vstup', '/api/vstup/x',
      'http://localhost/api/stav', 'http://localhost//API/stav', '/api/stav#x'].flatMap(p => ['GET', 'POST', 'HEAD', 'OPTIONS'].map(m => [m, p])),
  ].filter(([m, p]) => `${m} ${p}` !== 'POST /api/vstup');
  // propustka chybí, je cizí, prošlá, pozměněná, nebo je to lístek; platná relace nepomůže
  const bad = { 'X-Moje-Vstup': proof({ seed: SEED.toUpperCase(), purpose: 'propustka', kind: 'p1', exp: a.clock() + DAY }) };
  const wrong = [];
  let i = 0;
  for (const [method, target] of targets) {
    const headers = i++ % 2 ? bad : {};
    const r = await a.request(method, target, { pass: null, headers });
    if (r.status !== 403 || (method !== 'HEAD' && r.json.code !== 'VSTUP')) wrong.push(`${method} ${target} → ${r.status} ${r.text.slice(0, 80)}`);
  }
  assert.deepEqual(wrong, []);
  t.diagnostic(`${routes.length} tras, ${targets.length} požadavků bez propustky`);
  // s propustkou se chovají jako dřív
  for (const [method, target, status] of [['GET', '/api/stav', 200], ['GET', '/api/neni', 404], ['HEAD', '/api/stav', 405], ['OPTIONS', '/api/stav', 405], ['GET', '/api/vstup', 405], ['GET', '//api/stav', 400], ['GET', '/API/stav', 404]]) {
    assert.equal((await a.request(method, target)).status, status, `${method} ${target}`);
  }
});

test('propustka nenahrazuje odemčení: bez přihlášení každá trasa /api/* kromě vstupních vrátí 401, i když je trezor otevřený', async t => {
  const a = await app(t, { modules });
  await a.setup();
  assert.equal((await a.get('/api/nastaveni')).status, 200, 'trezor je otevřený v jiném okně');
  const open = new Set(['POST /api/vstup', 'GET /api/stav', 'POST /api/setup', 'POST /api/unlock', 'POST /api/obnova', 'POST /api/lock']);
  const routes = a.app.routes().filter(r => r.pattern.startsWith('/api/') && !open.has(`${r.method} ${r.pattern}`));
  assert.ok(routes.length > 150, `tabulka tras má ${routes.length} položek`);
  const wrong = [];
  for (const token of [null, 'x'.repeat(64)]) {
    for (const r of routes) {
      const res = await a.request(r.method, r.pattern.replace(/:[^/]+/g, 'abc'), { token });
      if (res.status !== 401 || res.json.code !== 'SESSION') wrong.push(`${r.method} ${r.pattern} → ${res.status} ${res.text.slice(0, 80)}`);
    }
  }
  assert.deepEqual(wrong, []);
  // stav řekne jen to, jestli je trezor založený a otevřený
  assert.deepEqual(Object.keys((await a.get('/api/stav', { token: null })).json).sort(), ['app', 'hostOk', 'ops', 'private', 'retryIn', 'setup', 'version']);
});

test('rozpoznání cesty na /api: ostatní adresy se jako /api neberou', () => {
  for (const p of ['/', '/index.html', '/js/api.js', '/js/core/api/x.js', '/apis', '/api.js', '/healthz', '/worker/next', '/ingest/zdravi', '/x/api', '/?p=/api/stav', '/%']) assert.equal(aimsAtApi(p), false, p);
  for (const p of ['/api', '/api/x', '//API//x', '/%25%36%31pi', '/x%2f..%2fapi']) assert.equal(aimsAtApi(p), true, p);
});

test('odmítnutí přijde před čtením těla a bez propustky projdou jen stránky, healthz a stroje', async t => {
  const a = await app(t, { enter: false });
  const began = Date.now();
  // ohlášené velké tělo se nepošle: odpověď musí přijít hned a server spojení zavře
  const r = await rawRequest(a.port, `POST /api/obnova HTTP/1.1\r\nHost: localhost:${a.port}\r\nContent-Type: application/octet-stream\r\nContent-Length: 50000000\r\nExpect: 100-continue\r\n\r\n`, { more: s => { s.on('data', () => s.end()); } });
  assert.equal(r.status, 403, r.text);
  assert.doesNotMatch(r.text, /100 Continue/);
  assert.match(r.text, /"code":"VSTUP"/);
  assert.ok(Date.now() - began < 5_000);
  // bez propustky i s cizím Host a Origin jen VSTUP
  assert.equal((await a.get('/api/stav', { host: 'evil.example', origin: 'http://evil.example' })).json.code, 'VSTUP');
  assert.equal((await a.get('/healthz')).status, 200);
  assert.equal((await a.get('/healthz', { host: 'finterm-terminal_moje_1:8421' })).status, 200);
  assert.equal((await a.post('/worker/next', {}, { token: 'a'.repeat(64) })).status, 401, 'stroje mají vlastní token');
  assert.equal((await a.get('/neni.js')).status, 404);
});

test('lístek: prošlý, z budoucnosti, cizí, pozměněný, podruhé použitý ani špatného tvaru neprojde', async t => {
  const a = await app(t, { enter: false });
  a.clock.tick(5 * MIN); // ať prošlý lístek neodmítne už to, že je starší než start
  const flip = (s, i) => `${s.slice(0, i)}${s[i] === 'A' ? 'B' : 'A'}${s.slice(i + 1)}`;
  const parts = (s, change) => { const p = s.split('.'); change(p); return p.join('.'); };
  const bad = {
    prošlý: () => proof({ exp: a.clock() }), 'z budoucnosti': () => proof({ exp: a.clock() + MIN + 5_001 }), 'cizí tajemství': g => proof({ seed: `${SEED}x`, exp: Number(g.split('.')[1]) }),
    'jiný podpis': g => flip(g, g.length - 10), 'jiná náhodná část': g => flip(g, 20), 'delší platnost': g => parts(g, p => { p[1] = Number(p[1]) + 1; }), 'jiný konec podpisu': g => flip(g, g.length - 1),
    'klíč propustky': () => proof({ purpose: 'propustka', exp: a.clock() + MIN }), 'druh propustky': () => proof({ kind: 'p1', exp: a.clock() + MIN }), 'bez podpisu': g => parts(g, p => { p[3] = ''; }), 'něco navíc': g => `${g}.x`,
    prázdný: () => '', číslo: () => 5, nic: () => null, dlouhý: () => 'v'.repeat(500),
  };
  const codes = [];
  for (const make of Object.values(bad)) {
    a.clock.tick(6_100); // víc než 10 pokusů za minutu by skončilo 429
    const r = await vstup(a, make(a.ticket()));
    codes.push(`${r.status} ${r.json.code}`);
  }
  assert.deepEqual(codes, Object.keys(bad).map(() => '403 LISTEK'), Object.keys(bad).join(', '));
  const once = a.ticket();
  assert.equal((await vstup(a, once)).status, 200);
  const again = await vstup(a, once);
  assert.deepEqual([again.status, again.json.code], [403, 'LISTEK']);
  assert.equal((await vstup(a, a.ticket(), { origin: 'http://evil.example' })).json.code, 'ORIGIN');
  assert.equal((await vstup(a, a.ticket(), { host: 'evil.example' })).json.code, 'HOST');
  assert.equal((await a.request('POST', '/api/vstup', { ...NO, body: `{"listek":"${'x'.repeat(2000)}"}`, headers: { 'Content-Type': 'application/json' } })).status, 413);
});

test('lístek a propustka se nedají zaměnit', async t => {
  const a = await app(t);
  const asPass = await a.get('/api/stav', { pass: a.ticket() });
  assert.deepEqual([asPass.status, asPass.json.code], [403, 'VSTUP']);
  const asTicket = await vstup(a, a.pass);
  assert.deepEqual([asTicket.status, asTicket.json.code], [403, 'LISTEK']);
  // ani správně podepsaný text s druhým klíčem nebo druhým označením
  for (const o of [{ purpose: 'listek', kind: 'p1' }, { purpose: 'propustka', kind: 'v1' }, { purpose: 'souhrn', kind: 'p1' }]) {
    assert.equal((await a.get('/api/stav', { pass: proof({ ...o, exp: a.clock() + DAY }) })).json.code, 'VSTUP', JSON.stringify(o));
  }
  assert.equal((await a.get('/api/stav', { pass: proof({ purpose: 'propustka', kind: 'p1', exp: a.clock() + DAY }) })).status, 200);
  const keys = ['listek', 'propustka', 'souhrn'].map(p => deriveKey(SEED, p).toString('hex'));
  assert.equal(new Set(keys).size, 3);
});

test('použitý lístek neprojde ani po restartu; nový ano, i když se hodiny opraví zpět', async t => {
  const a = await app(t, { enter: false });
  const used = a.ticket(), unused = a.ticket();
  assert.equal((await vstup(a, used)).status, 200);
  await a.restart();
  for (const x of [used, unused]) assert.equal((await vstup(a, x)).json.code, 'LISTEK', 'lístek vydaný před startem se odmítne');
  assert.equal((await vstup(a, a.ticket())).status, 200);
  a.clock.tick(-3 * 3_600_000);
  assert.equal((await vstup(a, a.ticket())).json.code, 'LISTEK', 'první pokus po posunu jen srovná počátek');
  assert.equal((await vstup(a, a.ticket())).status, 200);
});

test('pokusy: 11. neplatný lístek za minutu vrátí 429 POKUSY, platný projde i tehdy; po minutě se počítá znovu', async t => {
  const a = await app(t, { enter: false });
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await vstup(a, `spatny-${i}`)).json.code);
  assert.deepEqual(codes, [...Array(10).fill('LISTEK'), 'POKUSY', 'POKUSY']);
  const r = await vstup(a, 'spatny');
  assert.equal(r.status, 429);
  assert.ok(r.json.retryAfter > 0 && r.json.retryAfter <= 60, r.text);
  assert.equal(r.headers['retry-after'], String(r.json.retryAfter));
  assert.equal((await vstup(a, a.ticket())).status, 200);
  a.clock.tick(61_000);
  assert.equal((await vstup(a, 'spatny')).json.code, 'LISTEK');
  assert.equal(a.logs.filter(l => l.startsWith('vstup:')).length, 1);
});

test('použitých lístků si server pamatuje nejvýš 4096: další odmítne, žádný nezapomene', () => {
  const clock = fakeClock();
  const e = createEntrance({ seed: SEED, clock });
  clock.tick(1);
  const first = proof({ exp: clock() + MIN });
  e.exchange(first);
  for (let i = 1; i < 4096; i++) e.exchange(proof({ exp: clock() + MIN }));
  assert.throws(() => e.exchange(proof({ exp: clock() + MIN })), { code: 'POKUSY' });
  assert.throws(() => e.exchange(first), { code: 'LISTEK' });
  clock.tick(MIN + 6_000);
  assert.ok(e.exchange(proof({ exp: clock() + MIN })).propustka);
});

test('bez tajemství: na loopbacku se propustka nevyžaduje, na jiné adrese server /api nevydá; krátké tajemství neplatí', async t => {
  const dev = await createTestApp();
  t.after(dev.close);
  assert.equal((await dev.get('/api/stav')).status, 200);
  assert.equal((await vstup(dev, proof({ exp: dev.clock() + MIN }))).json.code, 'LISTEK');
  for (const seed of [undefined, '', 'x'.repeat(31)]) {
    const a = await createTestApp({ enter: false, ...(seed === undefined ? {} : { seed }) });
    t.after(a.close);
    assert.equal((await a.get('/api/stav')).status, 200, 'loopback');
    // loopback zapsaný jako IPv6: pro start() není loopback, a přitom test neposlouchá do sítě
    const { port } = await second(t, a, '::ffff:127.0.0.1');
    for (const target of ['/api/stav', '/api/neni', '/API/stav']) {
      const r = await request(port, 'GET', target);
      assert.deepEqual([r.status, r.json.code], [403, 'VSTUP'], target);
      assert.match(r.json.error, /FINTERM_SEED/);
    }
    assert.equal((await request(port, 'POST', '/api/vstup', { json: { listek: 'x' } })).json.code, 'LISTEK');
    assert.equal((await request(port, 'GET', '/healthz')).status, 200);
  }
  assert.equal(deriveKey('x'.repeat(31), 'listek'), null);
  assert.equal(deriveKey(undefined, 'listek'), null);
});

/** Stejná aplikace znovu, tentokrát na jiné adrese. */
async function second(t, a, host) {
  await a.app.stop();
  const { createApp } = await import('../../finterm-terminal/hooks/moje/server.js');
  const logs = [];
  const app2 = await createApp({ dataDir: a.dir, env: {}, clock: a.clock, log: l => logs.push(String(l)), modules: [], source: { routes: () => '' } });
  const { port } = await app2.start(0, host);
  a.app.stop = app2.stop;
  assert.ok(logs.some(l => l.startsWith('vstup: chybí FINTERM_SEED')), logs.join('\n'));
  return { port };
}

test('tajemství, lístek ani propustka nejsou v lozích, v odpovědích ani v ctx pro moduly', async t => {
  const a = await app(t, { modules });
  await a.setup();
  const ticket = a.ticket();
  const texts = [(await vstup(a, ticket)).text.replace(/"propustka":"[^"]+"/, '')];
  texts.push((await vstup(a, ticket)).text, (await vstup(a, `${ticket}x`)).text, (await a.get('/api/stav', { pass: `${a.pass}x` })).text, (await a.get('/api/stav')).text, (await a.get('/api/nastaveni')).text, (await a.get('/api/audit')).text, a.logs.join('\n'));
  const secrets = [SEED, ticket, a.pass, ...['listek', 'propustka', 'souhrn'].flatMap(p => [deriveKey(SEED, p).toString('hex'), deriveKey(SEED, p).toString('base64url')])];
  for (const text of texts) for (const x of secrets) assert.ok(!text.includes(x), text.slice(0, 200));
  assert.equal(JSON.stringify(a.ctx.env).includes(SEED), false);
  assert.equal(a.ctx.env.FINTERM_SEED, undefined);
});

test('propustka platí i pro velké nahrání a stažení a rozdíl je jen v hlavičce, ne v cookie', async t => {
  const a = await app(t);
  await a.setup();
  const up = await a.upload(Buffer.from('%PDF-1.4 zkouska'), { name: 'a.pdf' });
  assert.equal(up.status, 200, up.text);
  assert.equal((await a.get(`/api/blobs/${up.json.blobId}`)).status, 200);
  assert.equal((await a.get(`/api/blobs/${up.json.blobId}`, { pass: null, headers: { Cookie: `moje.vstup=${a.pass}; X-Moje-Vstup=${a.pass}` } })).json.code, 'VSTUP');
  assert.equal((await a.get(`/api/stav?vstup=${a.pass}`, { pass: null })).json.code, 'VSTUP');
  assert.equal(up.headers['set-cookie'], undefined);
  assert.equal(a.clock() > START, true);
});
