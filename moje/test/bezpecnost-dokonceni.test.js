// Dokončení bezpečnostních oprav: žádné okno po startu (R-ZDROJ-AUTO-OKNO),
// kapání do obnovy (R-OBNOVA-KAPANI), volné místo při obnově (OKRAJ-13 zbytek), datová složka 0700 (R-DATADIR-0700).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { tarHeader } from '../../finterm-terminal/hooks/moje/lib/backup.js';
import { createApp } from '../../finterm-terminal/hooks/moje/server.js';
import { PASSWORD, createTestApp, tempDir } from './helpers.js';

const PROXY = '10.21.0.1'; // výchozí brána kontejneru = hostitel, na kterém běží brána umbrelOS
const FOREIGN = '10.21.0.9';
const ROUTES = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t0100150A\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t0000150A\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n';
const pause = ms => new Promise(r => { setTimeout(r, ms); });
const from = (addr, extra = {}) => ({ ...extra, headers: { 'X-Test-Zdroj': addr, ...extra.headers } });
const BYTES = { 'Content-Type': 'application/octet-stream' };
const source = { routes: () => ROUTES, remoteOf: req => req.headers['x-test-zdroj'] ?? req.socket.remoteAddress };

test('R-ZDROJ-AUTO-OKNO: cizí zdroj od startu nic nepřečte, nezaloží trezor, neodemkne ani neobnoví; tělo obnovy se nečte', async t => {
  const app = await createTestApp({ source });
  t.after(app.close);
  assert.equal((await app.get('/api/stav', from(FOREIGN, { token: null }))).status, 403);
  const setup = await app.post('/api/setup', { password: PASSWORD }, from(FOREIGN, { token: null }));
  assert.equal(setup.status, 403);
  assert.equal(setup.json.code, 'SOURCE');
  assert.equal((await app.post('/api/unlock', { password: PASSWORD }, from(FOREIGN, { token: null }))).status, 403);
  const restore = await app.request('POST', '/api/obnova', { body: Buffer.alloc(1024), token: null, headers: { ...BYTES, 'X-Test-Zdroj': FOREIGN } });
  assert.equal(restore.status, 403);
  assert.equal(restore.json.code, 'SOURCE');
  assert.equal(app.app.ctx.vault.exists(), false);
  // majitel přes bránu trezor založí
  const owner = await app.post('/api/setup', { password: PASSWORD }, from(PROXY, { token: null }));
  assert.equal(owner.status, 200, owner.text);
  assert.ok(owner.json.token);
});

test('R-ZDROJ-AUTO-OKNO: start serveru mimo loopback zjistí vlastní síť hned a zapíše jeden řádek; na loopbacku se nezjišťuje', async t => {
  const boot = async (host, routes) => {
    const { dir, remove } = tempDir();
    const logs = [];
    const app = await createApp({ dataDir: dir, env: {}, log: l => logs.push(String(l)), modules: [], publicDir: `${dir}/public`, source: { ...source, routes } });
    t.after(async () => { await app.stop(); remove(); });
    await app.start(0, host);
    return { app, lines: logs.filter(l => l.startsWith('zdroj:')) };
  };
  // loopback zapsaný jako IPv6: pro start() není loopback, a přitom test neposlouchá do sítě
  const all = await boot('::ffff:127.0.0.1', () => ROUTES);
  assert.deepEqual(all.lines, [`zdroj: vlastní síť 10.21.0.0/16, brána ${PROXY}`]);
  const unknown = await boot('::ffff:127.0.0.1', () => { throw Object.assign(new Error('chybí'), { code: 'ENOENT' }); });
  assert.deepEqual(unknown.lines, ['zdroj: vlastní síť není známá (ENOENT), jiné kontejnery se podle adresy nepoznají']);
  const local = await boot('127.0.0.1', () => assert.fail('na loopbacku se síť nezjišťuje'));
  assert.deepEqual(local.lines, []);
  assert.equal(local.app.source.denied(), false);
});

/** Pošle hlavičku a pak po `step` bajtech každých `everyMs` ms; vrátí první řádek odpovědi a dobu do ní. */
function drip(port, head, { step, everyMs, maxMs }) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    let answer = '';
    const started = Date.now();
    const timer = setInterval(() => {
      if (answer || Date.now() - started > maxMs) { clearInterval(timer); socket.destroy(); return; }
      if (!socket.destroyed) socket.write(Buffer.alloc(step));
    }, everyMs);
    socket.on('data', d => { answer ||= String(d).split('\r\n')[0]; clearInterval(timer); socket.destroy(); });
    socket.on('error', () => {});
    socket.on('close', () => { clearInterval(timer); resolve({ answer, ms: Date.now() - started }); });
    socket.write(head);
  });
}

test('R-OBNOVA-KAPANI: kapání nad minimální rychlostí skončí celkovou lhůtou a zámek obnovy uvolní', async t => {
  const app = await createTestApp({ timeouts: { idle: 400, minRate: 1, streamMin: 900, streamMax: 900, linger: 100 }, backup: { statfs: async () => ({ bavail: 2 ** 40, bsize: 1 }) } });
  t.after(app.close);
  const head = `POST /api/obnova HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nContent-Length: ${4000 * 1024 * 1024}\r\n\r\n`;
  // 1,5 KiB/s: nad minRate, takže bez celkové lhůty by spojení drželo zámek týdny
  const held = drip(app.port, head, { step: 150, everyMs: 100, maxMs: 6000 });
  await pause(300);
  const busy = await app.request('POST', '/api/obnova', { body: Buffer.alloc(1024), headers: BYTES, token: null });
  assert.equal(busy.json?.code, 'BUSY', 'během kapání obnova běží');
  const { answer, ms } = await held;
  assert.match(answer, /^HTTP\/1\.1 408/, `po ${ms} ms: ${answer || 'bez odpovědi'}`);
  assert.ok(ms < 3000, `lhůta ${ms} ms`);
  const after = await app.request('POST', '/api/obnova', { body: Buffer.alloc(1024, 7), headers: BYTES, token: null });
  assert.notEqual(after.json?.code, 'BUSY', 'zámek je volný');
});

test('OKRAJ-13 (zbytek): obnova bez místa na disku skončí 507 před zápisem i u dalšího souboru a nic nenechá', async t => {
  const tiny = { bavail: 16, bsize: 4096 };
  const leftovers = dir => fs.readdirSync(dir).filter(n => n.startsWith('.obnova-'));
  const full = await createTestApp({ backup: { statfs: async () => tiny, reserve: 0 } });
  t.after(full.close);
  const big = await full.request('POST', '/api/obnova', { body: Buffer.alloc(256 * 1024), headers: BYTES, token: null });
  assert.equal(big.status, 507);
  assert.equal(big.json.code, 'NO_SPACE');
  assert.deepEqual(leftovers(full.dir), []);

  // na začátku místo je, před zápisem souboru už ne (jiná aplikace disk mezitím zaplnila)
  let n = 0;
  const later = await createTestApp({ backup: { statfs: async () => (n++ === 0 ? { bavail: 1e9, bsize: 4096 } : tiny), reserve: 1024 * 1024 } });
  t.after(later.close);
  const body = Buffer.concat([tarHeader('vault.json', 100, Date.now()), Buffer.alloc(512 + 1024)]);
  const mid = await later.request('POST', '/api/obnova', { body, headers: BYTES, token: null });
  assert.equal(mid.status, 507, mid.text);
  assert.ok(n >= 2);
  assert.deepEqual(leftovers(later.dir), []);
  assert.equal(later.app.ctx.vault.exists(), false);
});

test('R-DATADIR-0700: dřív založená datová složka s 0755 se při startu utáhne na 0700', { skip: process.platform === 'win32' && 'jen POSIX' }, async t => {
  const app = await createTestApp();
  t.after(app.close);
  fs.chmodSync(app.dir, 0o755);
  await app.restart();
  assert.equal(fs.statSync(app.dir).mode & 0o777, 0o700);
  await app.setup();
  assert.equal((await app.get('/api/nastaveni/bezpecnost')).json.dataDirPrivate, true);
});
