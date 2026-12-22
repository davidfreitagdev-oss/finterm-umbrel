// Bezpečnostní opravy okraje (část A): odmítnutí jiných kontejnerů podle zdroje, počítadlo záchranného klíče, relace ověřená
// i po přečtení těla, úplné zamčení s vypršelou relací, strojové trasy s povinným ověřením, statika na cizím Host,
// kapání do průběžného nahrávání a nepotvrzený záchranný klíč na serveru.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHttp, createSourceGuard } from '../../finterm-terminal/hooks/moje/lib/http.js';
import { PASSWORD, SEED, createTestApp, tempDir } from './helpers.js';

const PROXY = '10.21.0.1'; // výchozí brána kontejneru = hostitel (brána umbrelOS, docker-proxy)
const FOREIGN = '10.21.0.57'; // jiná aplikace na téže síti Dockeru
const NEXT = 'zelený slon skáče přes 77 louží';
const pause = ms => new Promise(r => { setTimeout(r, ms); });

/** /proc/net/route tak, jak ho vypisuje jádro: tabulátory, sloupce Iface Destination Gateway Flags … Mask …, výplň do 127 znaků. */
const routeTable = (...rows) => ['Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT', ...rows.map(([iface, dest, gw, flags, mask]) => [iface, dest, gw, flags, 0, 0, 0, mask, 0, 0, 0].join('\t'))].map(l => `${l.padEnd(127)}\n`).join('');
const ROUTES = routeTable(['eth0', '00000000', '0100150A', '0003', '00000000'], ['eth0', '0000150A', '00000000', '0001', '0000FFFF']);
const missing = () => { throw Object.assign(new Error('chybí'), { code: 'ENOENT' }); };

/** Ochrana zdroje s podstrčenou tabulkou tras; adresu odesílatele určuje v testu hlavička X-Test-Zdroj (jinak loopback). */
const source = { routes: () => ROUTES, remoteOf: req => req.headers['x-test-zdroj'] ?? req.socket.remoteAddress };
const from = (addr, extra = {}) => ({ ...extra, headers: { 'X-Test-Zdroj': addr, ...extra.headers } });
/** Samotná ochrana zdroje bez serveru; `req(adresa)` je požadavek z té adresy. */
const guard = (options = {}) => createSourceGuard({ routes: () => ROUTES, ...options });
const req = addr => ({ socket: { remoteAddress: addr } });

function store() {
  return {
    name: 'zkouska-a',
    init(ctx) {
      ctx.collection('tst', { comp: 'ops', schema: { type: 'object', properties: { text: { type: 'string', maxLength: 200 } } } });
      ctx.crud('/api/tst', 'tst');
      ctx.route('POST', '/api/proud', async req => {
        let n = 0;
        for await (const c of req.stream) n += c.length;
        return { n };
      }, { raw: 'stream', comp: 'ops', limit: 1024 * 1024 });
    },
  };
}

/** Syrový požadavek: hlavičky a začátek těla hned, zbytek až po `rest()`. Vrací {rest(bytes), response}. */
function partial(port, head, first) {
  const socket = net.connect(port, '127.0.0.1');
  let data = '';
  const response = new Promise(resolve => {
    socket.on('data', d => { data += d; });
    socket.on('close', () => resolve(data));
    socket.on('error', () => resolve(data));
  });
  socket.write(head + first);
  return { socket, response, rest: bytes => { socket.end(bytes); }, text: () => data };
}

test('OKRAJ-13: jiný kontejner je odmítnutý od prvního požadavku po startu; majitel přímo i přes bránu projde, stroj a healthz se neomezují', async t => {
  const app = await createTestApp({ source, seed: SEED, enter: false });
  t.after(app.close);
  // cizí kontejner s povoleným Host (útočník si Host napíše sám), ještě před prvním požadavkem majitele
  for (const target of ['/api/vstup', '/api/setup', '/api/unlock', '/api/obnova', '//api/stav']) {
    const r = await app.post(target, { password: PASSWORD, listek: 'x' }, from(FOREIGN, { token: null, host: '100.64.0.1' }));
    assert.deepEqual([r.status, r.json.code], [403, 'SOURCE'], target);
  }
  // ani s platným lístkem nebo propustkou: přes síť Dockeru se nepoužívají
  assert.equal((await app.post('/api/vstup', { listek: app.ticket() }, from(FOREIGN))).json.code, 'SOURCE');
  await app.enter();
  assert.equal((await app.get('/api/stav', from(FOREIGN))).json.code, 'SOURCE');
  assert.equal((await app.get('/api/stav', from(`::ffff:${FOREIGN}`))).json.code, 'SOURCE');
  assert.equal(app.ctx.vault.exists(), false);
  const page = await app.get('/', from(FOREIGN));
  assert.equal(page.status, 403);
  assert.match(page.headers['content-type'], /^text\/plain; charset=utf-8/);
  assert.match(page.text, /z FinTermu/);
  // strojová tabulka a healthz mají vlastní ochranu (token), zdroj se u nich nekontroluje
  assert.equal((await app.get('/healthz', from(FOREIGN, { host: 'finterm-terminal_moje_1:8421' }))).status, 200);
  assert.equal((await app.post('/worker/next', {}, from(FOREIGN, { host: 'finterm-terminal_moje_1:8421', token: 'a'.repeat(64) }))).status, 401);
  // majitel: skutečná adresa (Tailscale, domácí síť), nebo adresa brány; rozhoduje propustka
  for (const addr of ['100.64.1.2', '::ffff:100.101.102.103', '192.168.1.20', PROXY, `::ffff:${PROXY}`, '10.22.0.57', 'fd7a:115c:a1e0::1', '127.0.0.1']) {
    assert.equal((await app.get('/api/stav', from(addr))).status, 200, addr);
    assert.equal((await app.get('/api/stav', from(addr, { pass: null }))).json.code, 'VSTUP', addr);
  }
  const owner = await app.post('/api/setup', { password: PASSWORD }, from('100.64.1.2', { token: null }));
  assert.equal(owner.status, 200, owner.text);
  // log: jeden řádek o síti a odmítnuté kontejnery (nejvýš 8 za běh); adresa majitele v něm není
  for (let i = 20; i < 40; i++) await app.get('/api/stav', from(`10.21.0.${i}`));
  const lines = app.logs.filter(l => l.startsWith('zdroj:'));
  assert.equal(lines.filter(l => l === `zdroj: vlastní síť 10.21.0.0/16, brána ${PROXY}`).length, 1);
  assert.equal(lines.filter(l => l === `zdroj: ${FOREIGN} je jiný kontejner na Umbrelu, odmítnuto`).length, 1);
  assert.equal(lines.length, 1 + 8, lines.join('\n'));
  assert.ok(!/100\.64|100\.101|192\.168/.test(app.logs.join('\n')));
  // Dnes ohlásí odmítnutí bez adresy
  app.token = owner.json.token;
  const w = (await app.get('/api/dnes')).json.items.find(i => i.id === 'jadro:zdroj');
  assert.equal(w?.urgency, 2);
  assert.doesNotMatch(w.title, /10\.21/);
});

test('OKRAJ-13: bez tabulky tras (vývoj) se podle zdroje neodmítá a Dnes nevaruje; rozhoduje propustka', async t => {
  const app = await createTestApp({ source: { ...source, routes: missing }, seed: SEED });
  t.after(app.close);
  await app.setup();
  assert.equal((await app.get('/api/stav', from(FOREIGN))).status, 200);
  assert.equal((await app.get('/api/stav', from(FOREIGN, { pass: null }))).json.code, 'VSTUP');
  assert.ok(app.logs.includes('zdroj: vlastní síť není známá (ENOENT), jiné kontejnery se podle adresy nepoznají'), app.logs.join('\n'));
  assert.ok(!(await app.get('/api/dnes')).json.items.some(i => i.id.startsWith('jadro:zdroj')));
});

test('OKRAJ-8: chybná hesla od kohokoli nezablokují obnovu záchranným klíčem', async t => {
  const app = await createTestApp();
  t.after(app.close);
  const { recoveryKey } = await app.setup();
  await app.post('/api/lock', { full: true });
  let last;
  for (let i = 0; i < 6; i++) last = await app.post('/api/unlock', { password: `spatne heslo cislo ${i} xyz` }, { token: null });
  assert.equal(last.status, 429);
  const back = await app.post('/api/unlock', { recoveryKey, next: NEXT }, { token: null });
  assert.equal(back.status, 200, back.text);
  // chybné klíče mají vlastní čekání
  for (let i = 0; i < 5; i++) await app.post('/api/unlock', { recoveryKey: 'AAAA-BBBB-CCCC', next: NEXT }, { token: null });
  assert.equal((await app.post('/api/unlock', { recoveryKey: 'AAAA-BBBB-CCCC', next: NEXT }, { token: null })).status, 429);
  const saved = JSON.parse(fs.readFileSync(path.join(app.dir, 'attempts.json'), 'utf8'));
  assert.equal(saved.recovery.fails, 5);
});

test('RELACE-ZA-BEHU: rozpracovaný zápis relace zrušené změnou hesla po dočtení těla neprojde', async t => {
  const app = await createTestApp({ modules: [store()] });
  t.after(app.close);
  await app.setup();
  const stolen = app.token;
  await app.unlock();
  const body = JSON.stringify({ text: 'zapsano ukradenou relaci' });
  const req = partial(app.port, `POST /api/tst HTTP/1.1\r\nHost: localhost:${app.port}\r\nAuthorization: Bearer ${stolen}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`, body.slice(0, 5));
  await pause(150);
  assert.equal((await app.post('/api/heslo', { password: PASSWORD, next: NEXT })).status, 200);
  req.rest(body.slice(5));
  const out = await req.response;
  assert.match(out, /^HTTP\/1\.1 401/, out);
  assert.equal(app.ctx.col('tst').list().length, 0);
});

test('LOCK-FULL: úplné zamčení přijme jednou token relace, která vypršela sama; neznámý ani odvolaný token ne', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const old = app.token;
  app.clock.tick(16 * 60_000);
  assert.equal((await app.get('/api/nastaveni')).status, 401);
  assert.equal(app.ctx.vault.info().ops, 'open');
  assert.equal((await app.post('/api/lock', { full: false }, { token: old })).status, 401);
  assert.equal((await app.post('/api/lock', { full: true }, { token: 'f'.repeat(64) })).status, 401);
  const r = await app.post('/api/lock', { full: true }, { token: old });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([app.ctx.vault.info().ops, app.ctx.vault.info().private], ['closed', 'closed']);
  // jen jednou
  await app.unlock();
  assert.equal((await app.post('/api/lock', { full: true }, { token: old })).status, 401);
  // záměrně ukončená relace (odhlášení) zamčení nevyvolá
  const second = app.token;
  await app.unlock();
  assert.equal((await app.post('/api/lock', {}, { token: second })).status, 200);
  assert.equal((await app.post('/api/lock', { full: true }, { token: second })).status, 401);
  assert.equal(app.ctx.vault.info().ops, 'open');
});

test('STROJ-AUTH: strojová trasa bez ověřovací funkce se nezaregistruje; párování jen s malým limitem', () => {
  const h = createHttp({ version: 't', authenticate: () => null, isOpen: () => true, col: () => null });
  const fn = async () => ({});
  assert.throws(() => h.machineRoute('POST', '/ingest/bez', fn), /musí ověřit token/);
  assert.throws(() => h.machineRoute('POST', '/ingest/nepravda', fn, { auth: false }), /musí ověřit token/);
  assert.throws(() => h.route('POST', '/ingest/pravda', fn), /musí ověřit token/);
  assert.throws(() => h.route('POST', '/worker/x', fn, { auth: true }), /musí ověřit token/);
  assert.throws(() => h.machineRoute('POST', '/worker/pair', fn, { limit: 1024 * 1024 }), /příliš velký limit/);
  h.machineRoute('POST', '/worker/pair', fn, { limit: 8 * 1024 });
  h.machineRoute('POST', '/ingest/s-tokenem', fn, { auth: async () => 'x' });
});

test('UI-3: na nepovoleném Host se rozhraní načte (bez dat), /api dál 421', async t => {
  const pub = tempDir('moje-pub-');
  t.after(() => pub.remove());
  fs.writeFileSync(path.join(pub.dir, 'files.json'), JSON.stringify(['index.html', 'app.css']));
  fs.writeFileSync(path.join(pub.dir, 'index.html'), '<!doctype html><title>Moje</title><link rel="stylesheet" href="/app.css">');
  fs.writeFileSync(path.join(pub.dir, 'app.css'), 'body{margin:0}');
  const app = await createTestApp({ publicDir: pub.dir });
  t.after(app.close);
  for (const host of ['192.168.1.20:8421', 'umbrel.local', 'evil.example']) {
    const page = await app.get('/', { host });
    assert.equal(page.status, 200, host);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal((await app.get('/app.css', { host })).status, 200);
    const api = await app.get('/api/stav', { host });
    assert.equal(api.status, 421);
    assert.equal(api.json.code, 'HOST');
  }
});

test('OKRAJ-13 (2): kapání do průběžného nahrávání skončí 408, nedrží spojení', async t => {
  const app = await createTestApp({ modules: [store()], timeouts: { idle: 400 } });
  t.after(app.close);
  await app.setup();
  const req = partial(app.port, `POST /api/proud HTTP/1.1\r\nHost: localhost:${app.port}\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/octet-stream\r\nContent-Length: 100\r\n\r\n`, 'x');
  const started = Date.now();
  let i = 1;
  while (!req.text() && Date.now() - started < 3000) {
    await pause(150);
    if (!req.socket.destroyed && i++ < 99) req.socket.write('x');
  }
  req.socket.destroy();
  assert.match(req.text(), /^HTTP\/1\.1 408/, `po ${Date.now() - started} ms: ${req.text() || 'bez odpovědi'}`);
  // běžné nahrání projde
  const ok = await app.request('POST', '/api/proud', { body: Buffer.alloc(200_000, 1), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.n, 200_000);
});

test('UL-4: nepotvrzený záchranný klíč zná server pro všechna zařízení; potvrzení ho zruší, nový klíč nastaví', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const first = app.token;
  await app.unlock(); // jiné zařízení
  assert.equal((await app.get('/api/zachranny-klic')).json.pending, true);
  assert.equal((await app.get('/api/zachranny-klic', { token: first })).json.pending, true);
  assert.ok(!('keyPending' in (await app.get('/api/stav', { token: null })).json));
  assert.equal((await app.get('/api/zachranny-klic', { token: null })).status, 401);
  assert.equal((await app.post('/api/zachranny-klic/potvrzeno', {})).status, 200);
  assert.deepEqual((await app.get('/api/zachranny-klic')).json, { pending: false, since: null });
  // chybné heslo příznak nezmění
  assert.equal((await app.post('/api/zachranny-klic', { password: 'tohle neni spravne heslo' })).status, 403);
  assert.equal((await app.get('/api/zachranny-klic')).json.pending, false);
  const fresh = await app.post('/api/zachranny-klic', { password: PASSWORD });
  assert.equal(fresh.status, 200);
  const st = (await app.get('/api/zachranny-klic')).json;
  assert.equal(st.pending, true);
  assert.match(st.since, /^\d{4}-\d\d-\d\dT/);
  // příznak nic neodvozuje z klíče
  assert.ok(!JSON.stringify(app.ctx.col('zabezpeceni').list()).includes(fresh.json.recoveryKey.slice(0, 4)));
});

test('OKRAJ-13: rozbor /proc/net/route: víc sítí, poškozený a prázdný soubor, síť host', () => {
  const pass = (table, ...addrs) => { const g = guard({ routes: () => table }); return addrs.map(a => g.check(req(a))); };
  const REAL = ['10.21.0.1', '10.21.0.57', '10.21.255.254', '10.22.0.1', '100.64.1.2', '192.168.1.20'];
  assert.deepEqual(pass(ROUTES, ...REAL), [true, false, false, true, true, true]);
  // dvě sítě: jiný kontejner je v obou, bránou je jen výchozí; trasa přes jinou bránu vlastní síť není
  const two = routeTable(['eth0', '0000150A', '00000000', '0001', '0000FFFF'], ['eth1', '00000000', '0115160A', '0003', '00000000'], ['eth1', '0015160A', '00000000', '0001', '00FFFFFF'], ['eth0', '0000A8C0', '6300150A', '0003', '0000FFFF']);
  assert.deepEqual(pass(two, '10.22.21.1', '10.22.21.9', '10.22.22.9', '10.21.0.1', '10.21.0.57', '192.168.1.20'), [true, false, true, false, false, true]);
  // síť menší než /24 a cesta k jedinému stroji
  assert.deepEqual(pass(routeTable(['eth0', '4000150A', '00000000', '0001', 'C0FFFFFF'], ['eth0', '0900160A', '00000000', '0005', 'FFFFFFFF']), '10.21.0.63', '10.21.0.64', '10.21.0.127', '10.21.0.128', '10.22.0.9', '10.22.0.8'), [true, false, false, true, false, true]);
  // nečitelná tabulka, jen výchozí trasa, výchozí trasa bez brány (celý internet), nesouvislá maska, useknuté řádky: nic se neodmítá
  const none = ['', '\0\u0001\ufffd\n\n\t\t', undefined, ROUTES.split('\n')[0], routeTable(['eth0', '00000000', '0100150A', '0003', '00000000']), routeTable(['wg0', '00000000', '00000000', '0001', '00000000']),
    routeTable(['eth0', '0000150A', '00000000', '0001', '00FF00FF']), 'eth0\t0000150A\t00000000\t0001', routeTable(['eth0', '000015', '00000000', '0001', '0000FFFF'])];
  for (const table of none) assert.deepEqual(pass(table, ...REAL), REAL.map(() => true), JSON.stringify(table));
  // poškozený řádek nezkazí dobrý
  assert.deepEqual(pass(`eth9\t00000000\tXX\n${ROUTES}`, ...REAL), pass(ROUTES, ...REAL));
  // síťový režim host: vlastní podsíť je domácí síť majitele
  assert.deepEqual(pass(routeTable(['eth0', '0001A8C0', '00000000', '0001', '00FFFFFF'], ['br-0123456789ab', '0000150A', '00000000', '0001', '0000FFFF']), '192.168.1.20', FOREIGN), [true, true]);
  // spojení, které mezitím skončilo, adresu nemá: neobslouží se a není to pokus cizí aplikace
  const g = guard();
  assert.deepEqual([g.check(req(undefined)), g.denied(), g.check(req(FOREIGN)), g.denied()], [false, false, false, true]);
});

test('OKRAJ-13: neznámá síť se čte znovu nejvýš jednou za 5 s, známá už ne; chyba čtení nic neshodí', () => {
  let now = 1_000_000, reads = 0, table = null;
  const logs = [];
  const g = guard({ clock: () => now, log: l => logs.push(l), routes: () => { reads++; return table ?? missing(); } });
  g.prime();
  for (let i = 0; i < 10; i++) assert.equal(g.check(req(FOREIGN)), true);
  assert.equal(reads, 1);
  table = ROUTES;
  now += 4_999;
  assert.equal(g.check(req(FOREIGN)), true);
  now += 1;
  assert.equal(g.check(req(FOREIGN)), false);
  now += 60_000;
  assert.equal(g.check(req(PROXY)), true);
  assert.equal(reads, 2);
  assert.equal(logs.filter(l => l.startsWith('zdroj: vlastní síť')).length, 2);
  // hodiny posunuté zpět (Umbrel po startu bez sítě) další pokus neodloží
  table = null;
  const back = guard({ clock: () => now, routes: () => table ?? missing() });
  assert.equal(back.check(req(FOREIGN)), true);
  table = ROUTES;
  now -= 3_600_000;
  assert.equal(back.check(req(FOREIGN)), false);
});
