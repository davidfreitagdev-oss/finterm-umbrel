// The server over HTTP with every outbound request stubbed: the switch and the entry to the part Moje, the summary for Moje, the
// tax report behind the PIN with ČNB yearly files. node --test test/server.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, hkdfSync } from 'node:crypto';
import { startServer, raw, J, cookieOf, until, sleep } from './helpers.mjs';
import { createApp } from '../hooks/moje/server.js';
import { deriveKey } from '../hooks/moje/lib/vstup.js';

const SEED = 'fictional-app-seed-for-tests-0123456789abcdef';
const keyOf = (purpose, seed = SEED) => Buffer.from(hkdfSync('sha256', seed, '', `finterm/moje/${purpose}/v1`, 32));
const SUMMARY = { 'X-Finterm-Klic': keyOf('souhrn').toString('base64url') };

// Preloaded into the server: a fake /proc/net/route (ROUTES) and the client address from the header x-test-remote.
const hookDir = mkdtempSync(join(tmpdir(), 'finterm-hook-')), hook = join(hookDir, 'hook.cjs');
writeFileSync(hook, `'use strict';
const fs = require('node:fs'), http = require('node:http'), read = fs.readFileSync, create = http.createServer;
fs.readFileSync = (p, ...a) => { if (p !== '/proc/net/route') return read(p, ...a); if (!process.env.ROUTES) throw Object.assign(new Error('no routes'), { code: 'ENOENT' }); return process.env.ROUTES; };
http.createServer = h => create((q, r) => { const a = q.headers['x-test-remote']; if (a) Object.defineProperty(q.socket, 'remoteAddress', { value: a, configurable: true }); else delete q.socket.remoteAddress; h(q, r); });
`);
after(() => rmSync(hookDir, { recursive: true, force: true }));
const ROUTES = ['Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT', 'eth0\t00000000\t0100150A\t0003\t0\t0\t0\t00000000\t0\t0\t0', 'eth0\t0000150A\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0', ''].join('\n');
const withHook = (env = {}) => startServer({ NODE_OPTIONS: `--require ${JSON.stringify(hook)}`, FINTERM_SEED: SEED, ROUTES, ...env });
// something that answers /healthz on 127.0.0.1
async function healthz(body) {
  const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  return { port: srv.address().port, url: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise(ok => { srv.close(ok); srv.closeAllConnections(); }) };
}
const enter = (x, headers = {}, method = 'POST') => raw(x.port, method, '/api/moje/vstup', { headers: { ...J, ...headers }, body: method === 'POST' ? '{}' : undefined });
const codeOf = r => `${r.status} ${r.json().code}`;

let s, logf;
const QUOTES = { 'TESTQ.PR': [110, 100, 'CZK'] };
before(async () => {
  const data = mkdtempSync(join(tmpdir(), 'finterm-test-'));
  logf = join(data, 'fetch.log');
  s = await startServer({ DATA_DIR: data, STUB_LOG: logf, FINTERM_SEED: SEED, STUB_QUOTES: JSON.stringify(QUOTES) });
});
after(() => s && s.stop());
const get = (p, h = {}) => raw(s.port, 'GET', p, { headers: h });
const post = (p, o = {}, h = {}) => raw(s.port, 'POST', p, { headers: { ...J, ...h }, body: JSON.stringify(o) });
const put = (p, o, h = {}) => raw(s.port, 'PUT', p, { headers: { ...J, ...h }, body: JSON.stringify(o) });
let cookie = null; // the PIN session once the PIN is set
const auth = () => (cookie ? { cookie } : {});

test('switch: Moje is reported whenever MOJE_URL is set, online only when its /healthz answers as finterm-moje', async () => {
  assert.deepEqual((await get('/api/status')).json().apps, {}, 'without MOJE_URL there is no switch');
  assert.deepEqual((await get('/api/state')).json()._server.apps, {});
  const moje = await healthz({ ok: true, app: 'finterm-moje', version: '1.6.0' }), other = await healthz({ ok: true, app: 'jina-aplikace', version: '9' });
  try {
    for (const [url, port, version] of [[moje.url, moje.port, '1.6.0'], [other.url, other.port, null], ['http://finterm-terminal_moje_1:8421', 8421, null], ['http://finterm-terminal_moje_1', 8421, null]]) {
      const x = await withHook({ MOJE_URL: url });
      try {
        assert.equal((await raw(x.port, 'GET', '/api/status')).json().apps.moje.port, port, url);
        if (version) await until(async () => (await raw(x.port, 'GET', '/api/status')).json().apps.moje.online, 8000, 'Moje online'); else await sleep(1200); // the first check runs 0,5 s after the start
        const want = { moje: { port, version, online: !!version } };
        assert.deepEqual((await raw(x.port, 'GET', '/api/status')).json().apps, want, url);
        assert.deepEqual((await raw(x.port, 'GET', '/api/state')).json()._server.apps, want);
      } finally { await x.stop(); }
    }
    const x = await withHook({ MOJE_URL: 'not an address' });
    try { assert.deepEqual((await raw(x.port, 'GET', '/api/status')).json().apps, {}); } finally { await x.stop(); }
  } finally { await moje.stop(); await other.stop(); }
});

test('entry to Moje: a ticket only through the umbrelOS gateway or loopback, only from its own page, only by POST', async () => {
  const x = await withHook({ MOJE_URL: 'http://finterm-terminal_moje_1:8421' });
  try {
    const t0 = Date.now(), r = await enter(x);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(Object.keys(r.json()).sort(), ['listek', 'port']);
    assert.equal(r.json().port, 8421);
    const [kind, exp, nonce, mac] = r.json().listek.split('.');
    assert.equal(kind, 'v1');
    assert.ok(+exp >= t0 + 60e3 && +exp <= Date.now() + 60e3);
    assert.equal(Buffer.from(nonce, 'base64url').length, 16);
    assert.equal(mac, createHmac('sha256', keyOf('listek')).update(`v1.${exp}.${nonce}`).digest('base64url'));
    assert.notEqual((await enter(x)).json().listek, r.json().listek);
    assert.equal(r.headers['cache-control'], 'no-store');
    // the source: the default gateway and loopback, nobody else
    for (const a of ['10.21.0.1', '::ffff:10.21.0.1', '127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal((await enter(x, { 'x-test-remote': a })).status, 200, a);
    for (const a of ['10.21.0.57', '::ffff:10.21.0.57', '100.64.1.2', '192.168.1.20', '10.21.0.10', '110.21.0.1', 'fd00::1']) {
      const d = await enter(x, { 'x-test-remote': a, 'x-forwarded-for': '10.21.0.1' });
      assert.equal(codeOf(d), '403 ZDROJ', a);
      assert.equal(d.json().listek, undefined);
    }
    // the page: Origin has to be this address including the port
    const host = '100.64.0.9:8420';
    for (const h of [{ origin: `http://${host}` }, { origin: `https://${host}`, 'sec-fetch-site': 'same-origin' }, {}]) assert.equal((await enter(x, { host, ...h })).status, 200, JSON.stringify(h));
    for (const h of [{ origin: 'http://100.64.0.9:8421' }, { origin: 'http://evil.example' }, { origin: 'null' }, { origin: 'http://100.64.0.9' }, { 'sec-fetch-site': 'same-site' }, { origin: `http://${host}`, 'sec-fetch-site': 'cross-site' }]) assert.equal(codeOf(await enter(x, { host, ...h })), '403 ORIGIN', JSON.stringify(h));
    // the method and the type
    for (const m of ['GET', 'PUT', 'DELETE']) assert.equal((await enter(x, {}, m)).status, 404, m);
    assert.equal((await raw(x.port, 'POST', '/api/moje/vstup', { headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
    assert.ok(!x.log().includes(SEED) && !x.log().includes(nonce), 'neither the seed nor a ticket in the log');
  } finally { await x.stop(); }
});

test('entry to Moje: unknown gateway refuses everybody but loopback; without the seed or MOJE_URL it is off', async () => {
  const url = 'http://finterm-terminal_moje_1:8421';
  const noDefault = ROUTES.split('\n').filter(l => !l.includes('0100150A')).join('\n'), broken = 'eth0\t00000000\t0100150A\t0001\t0\t0\t0\t00000000\neth0\t00000000\tXX\t0003\n';
  for (const routes of ['', noDefault, broken]) {
    const x = await withHook({ MOJE_URL: url, ROUTES: routes });
    try {
      const r = await enter(x, { 'x-test-remote': '10.21.0.1' });
      assert.equal(codeOf(r), '403 ZDROJ', JSON.stringify(routes));
      assert.match(r.json().error, /nezná adresu brány/);
      assert.equal((await enter(x)).status, 200);
    } finally { await x.stop(); }
  }
  for (const env of [{ MOJE_URL: url, FINTERM_SEED: '' }, { MOJE_URL: url, FINTERM_SEED: 'x'.repeat(31) }, { MOJE_URL: '' }]) {
    const x = await withHook(env);
    try {
      assert.equal(codeOf(await enter(x)), '503 VYPNUTO', JSON.stringify(env));
      if (env.MOJE_URL) for (const k of [undefined, '', SUMMARY['X-Finterm-Klic']]) assert.equal((await raw(x.port, 'GET', '/api/souhrn', { headers: k === undefined ? {} : { 'X-Finterm-Klic': k } })).status, 401);
    } finally { await x.stop(); }
  }
});

test('both parts together: the ticket of FinTerm opens Moje once, Moje reads the summary of FinTerm with its own derived key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finterm-moje-'));
  const { default: prehledy } = await import('../hooks/moje/lib/mod/prehledy.js');
  const x = await withHook({ STUB_QUOTES: JSON.stringify(QUOTES), MOJE_URL: 'http://127.0.0.1:1' });
  const a = await createApp({ dataDir: dir, env: { FINTERM_SEED: SEED, FINTERM_URL: x.base }, log: () => {}, modules: [prehledy], kdf: { N: 16384, r: 8, p: 1 } });
  const { port } = await a.start(0, '127.0.0.1');
  const moje = (m, p, body, h = {}) => raw(port, m, p, { headers: { ...(body ? J : {}), ...h }, body: body && JSON.stringify(body) });
  try {
    await raw(x.port, 'PUT', '/api/state/portfolio', { headers: J, body: JSON.stringify(PF_DAY) });
    const { listek } = (await enter(x)).json();
    assert.equal(codeOf(await moje('GET', '/api/stav')), '403 VSTUP');
    const r = await moje('POST', '/api/vstup', { listek });
    assert.equal(r.status, 200, r.text);
    assert.equal(codeOf(await moje('POST', '/api/vstup', { listek })), '403 LISTEK');
    const pass = { 'X-Moje-Vstup': r.json().propustka };
    assert.equal((await moje('GET', '/api/stav', null, pass)).status, 200);
    const setup = await moje('POST', '/api/setup', { password: 'modrý kocour tančí 42' }, pass);
    assert.equal(setup.status, 200, setup.text);
    const day = await moje('POST', '/api/prehledy/finterm/zkouska', {}, { ...pass, authorization: `Bearer ${setup.json().token}` });
    assert.equal(day.status, 200, day.text);
    assert.equal(day.json().status, 'ok', day.text);
    assert.ok(day.json().dayPct > 0);
    assert.equal(keyOf('souhrn').toString('hex'), deriveKey(SEED, 'souhrn').toString('hex'));
  } finally { await a.stop(); await x.stop(); rmSync(dir, { recursive: true, force: true }); }
});

const PF_DAY = { activities: [{ id: 'q1', source: 'manual', date: '2026-01-05', type: 'BUY', symbol: 'TESTQ.PR', qty: 10, price: 100, fee: 0, currency: 'CZK', account: '', comment: '' }] };
test('summary: only with the key derived from the shared seed; day move in percent, never the value of the portfolio', async () => {
  await put('/api/state/portfolio', PF_DAY);
  const wrong = [undefined, '', 'x', 'á'.repeat(43), keyOf('listek').toString('base64url'), keyOf('souhrn', SEED + 'x').toString('base64url'), keyOf('souhrn').toString('hex'), SUMMARY['X-Finterm-Klic'] + 'x', SEED];
  for (const k of wrong) assert.equal((await get('/api/souhrn', k === undefined ? {} : { 'X-Finterm-Klic': encodeURI(k) })).status, 401, k);
  const r = await get('/api/souhrn', SUMMARY); // wrong keys before it do not block the right one
  assert.equal(r.status, 200, r.text);
  const j = r.json();
  assert.deepEqual(Object.keys(j).sort(), ['asOf', 'currency', 'dayPct', 'value']);
  assert.equal(j.value, null);
  assert.equal(j.currency, 'CZK');
  // the day move of the portfolio analysis (the stub has a quote but no chart for the title), rounded to 2 decimals
  const an = (await get('/api/portfolio/analysis?base=CZK')).json();
  // bought at 100, yesterday 100, now 110: the value uses the quote although the chart is missing, the risk figures do not jump
  assert.deepEqual([an.summary.value, an.summary.dayChange, an.summary.dayPct, an.holdings[0].price, an.summary.vol], [1100, 100, 10, 110, 0]);
  assert.equal(j.dayPct, Math.round(an.summary.dayPct * 100) / 100);
  assert.ok(!Number.isNaN(Date.parse(j.asOf)));
  assert.ok(!/1100|1000|1 100|1 000/.test(r.text), 'no amount of the portfolio in the answer');
  // the former manual key left nothing behind
  for (const [m, p] of [['GET', '/api/portfolio/souhrn-klic'], ['POST', '/api/portfolio/souhrn-klic'], ['POST', '/api/portfolio/souhrn-klic/odvolat']]) assert.equal((m === 'GET' ? await get(p) : await post(p)).status, 404, p);
  assert.ok(!existsSync(join(s.data, 'souhrn-klic.json')));
});

test('PIN: the tax report is locked, the summary works with the key alone', async () => {
  const r = await post('/api/pin/setup', { pin: '4826' });
  assert.equal(r.status, 200);
  cookie = cookieOf(r);
  assert.equal((await get('/api/portfolio/tax?year=2025')).status, 423);
  assert.equal((await get('/api/souhrn', SUMMARY)).status, 200);
});

// purchases in USD 2023, a sale 2025 (not exempt: less than 3 years), a dividend 2025; ČNB data of the stub:
// USD = 20 + (year − 2020) × 0,5 + month × 0,1, i.e. 21,8 on 8. 3. 2023 and 22,8 on 4. 3. 2025
const PF = {
  activities: [
    { id: 'b1', source: 'manual', date: '2023-03-06', type: 'BUY', symbol: 'TAXT', qty: 10, price: 10000, fee: 1, currency: 'USD', account: 'Broker', comment: '' },
    { id: 's1', source: 'manual', date: '2025-03-03', type: 'SELL', symbol: 'TAXT', qty: 5, price: 15000, fee: 1, currency: 'USD', account: 'Broker', comment: '' },
    { id: 'd1', source: 'manual', date: '2025-06-02', type: 'DIVIDEND', symbol: 'TAXT', qty: 1, price: 100, fee: 0, currency: 'USD', account: 'Broker', comment: '' },
  ],
  bench: '^GSPC',
};

test('tax report: daily ČNB rates, FIFO lot, whole-year files only', async () => {
  assert.equal((await put('/api/state/portfolio', PF, auth())).status, 200);
  const r = await get('/api/portfolio/tax?year=2025', auth());
  assert.equal(r.status, 200, r.text);
  const t = r.json();
  assert.equal(t.year, 2025); assert.equal(t.method, 'daily'); assert.equal(t.final, true, JSON.stringify(t.errors));
  assert.equal(t.parts.length, 1);
  const p = t.parts[0];
  assert.deepEqual([p.sold, p.incomeDate, p.settleEst, p.acq, p.acqEst, p.exemptFrom, p.title], ['2025-03-03', '2025-03-04', true, '2023-03-08', true, '2026-03-09', null]);
  assert.equal(p.kInc, 22.8); assert.equal(p.kCost, 21.8);
  assert.equal(t.r207, 1710000); assert.equal(t.r208, 1090033.7); assert.equal(t.r209, 619966.3);
  assert.deepEqual(t.limits.cp, { used: 1710000, limit: 100000, left: 0, over: true });
  assert.deepEqual(t.openBySymbol.map(o => [o.symbol, o.account, o.qty]), [['TAXT', 'Broker', 5]]);
  const d = t.dividends.rows[0];
  assert.equal(d.country, 'US'); assert.equal(d.countryUser, false); assert.equal(d.gross, 2310); // 100 USD × 23,1 (2. 6. 2025)
  assert.match(d.checks.join(' '), /Sražená daň není zadaná/);
  assert.ok(t.risks.length >= 10 && t.disclaimer.short && t.verified === '2026-12-21');
  // ČNB: only whole years were asked for, and they are cached on the server
  const asked = readFileSync(logf, 'utf8').trim().split('\n').map(l => JSON.parse(l).url).filter(u => /kurzy-devizoveho-trhu\/kurzy-devizoveho-trhu\//.test(u) && !/denni_kurz/.test(u)); // exchange-rate files only
  assert.ok(asked.length > 0 && asked.every(u => /\/rok\.txt\?rok=\d{4}$/.test(u)), asked.join(' '));
  for (const y of [2023, 2025]) assert.ok(existsSync(join(s.data, `cnb-${y}.json`)), `cnb-${y}.json`);
  const n = asked.length;
  await get('/api/portfolio/tax?year=2025', auth());
  const again = readFileSync(logf, 'utf8').trim().split('\n').filter(l => /rok\.txt/.test(l)).length;
  assert.equal(again, n, 'finished years are not downloaded again');
});

test('tax report: uniform rate of the purchase year, settings saved with the portfolio', async () => {
  assert.equal((await put('/api/state/portfolio', { ...PF, tax: { years: { 2025: { fx: 'uniform' } }, symbols: { TAXT: { country: 'US', wh: 0.15 } } } }, auth())).status, 200);
  const t = (await get('/api/portfolio/tax?year=2025', auth())).json();
  assert.equal(t.method, 'uniform');
  assert.equal(t.parts[0].kInc, 21.84); assert.equal(t.parts[0].kCost, 22.14);
  assert.equal(t.r207, 1638000); assert.equal(t.r208, 1107032.91); assert.equal(t.r209, 530967.09);
  const d = t.dividends.rows[0];
  assert.equal(d.countryUser, true); assert.equal(d.withheld, 327.6); assert.equal(d.creditable, 327.6);
  assert.deepEqual(t.dividends.p4, { r401a: 2184, r409: 2100, r410: 315, r411: 2184, r412: 327.6, r413: 327.6, r414: 0 });
  assert.deepEqual(t.fx.rates.map(x => [x.cur, x.year, x.k, x.official]).sort(), [['USD', 2023, 22.14, true], ['USD', 2025, 21.84, true]]);
  // a year outside the rules falls back to a year of the rules
  assert.ok(Object.keys((await get('/api/portfolio/tax?year=1999', auth())).json().rules).length > 0);
});

test('tax report: 1 January takes the last fixing of the year before', async () => {
  const pf = { bench: '^GSPC', activities: [{ id: 'n1', source: 'manual', date: '2025-01-01', type: 'DIVIDEND', symbol: 'TAXT', qty: 1, price: 100, fee: 0, currency: 'USD', account: '', comment: '' }] };
  assert.equal((await put('/api/state/portfolio', pf, auth())).status, 200);
  const t = (await get('/api/portfolio/tax?year=2025', auth())).json();
  assert.equal(t.final, true, JSON.stringify(t.errors));
  assert.equal(t.dividends.rows[0].k, 23.2); // 31. 12. 2024: 20 + 4 × 0,5 + 12 × 0,1
});

test('tax report: unreachable ČNB data make the sums not final', async () => {
  const x = await startServer({ STUB_CNB_FAIL: '1' });
  try {
    await raw(x.port, 'PUT', '/api/state/portfolio', { headers: J, body: JSON.stringify(PF) });
    const t = (await raw(x.port, 'GET', '/api/portfolio/tax?year=2025')).json();
    assert.equal(t.final, false);
    assert.match(t.errors.map(e => e.text).join(' '), /Chybí kurz ČNB USD/);
  } finally { await x.stop(); }
});

// ── findings of the review: splits without any sale, the ČNB answer for a year without fixings
test('tax report: held lots are re-based by a split also when there is no sale', async () => {
  const x = await startServer();
  try {
    const pf = { bench: '^GSPC', activities: [{ id: 'b', source: 'manual', date: '2024-01-08', type: 'BUY', symbol: 'SPLT', qty: 10, price: 500, fee: 0, currency: 'USD', account: '', comment: '' }] };
    assert.equal((await raw(x.port, 'PUT', '/api/state/portfolio', { headers: J, body: JSON.stringify(pf) })).status, 200);
    const an = (await raw(x.port, 'GET', '/api/portfolio/analysis?base=CZK')).json();
    assert.equal(an.holdings.find(h => h.symbol === 'SPLT').qty, 100);
    const t = (await raw(x.port, 'GET', '/api/portfolio/tax?year=2026')).json();
    assert.deepEqual(t.openBySymbol.map(o => [o.symbol, o.qty]), [['SPLT', 100]]);
    assert.match(t.open[0].checks.join(' '), /splitu \(poměr 10\)/);
  } finally { await x.stop(); }
});

test('tax report: a ČNB file of another year is never used as the year asked for', async () => {
  // a finished year answered with the year before: an error, not the rates of 2024 under 2025
  const x = await startServer({ STUB_CNB_PREV: '2025' });
  try {
    await raw(x.port, 'PUT', '/api/state/portfolio', { headers: J, body: JSON.stringify(PF) });
    const t = (await raw(x.port, 'GET', '/api/portfolio/tax?year=2025')).json();
    assert.equal(t.final, false);
    assert.match(t.errors.map(e => e.text).join(' '), /Chybí kurz ČNB USD k 2025-/);
    assert.ok(!t.cnb.some(c => c.year === 2025), JSON.stringify(t.cnb));
  } finally { await x.stop(); }
});

const NOW_Y = +new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' }).slice(0, 4);
test('tax report: a running year without any fixing takes the last rate of the year before', { skip: ![2025, 2026, 2027].includes(NOW_Y) && 'the rules do not cover the current year' }, async () => {
  const x = await startServer({ STUB_CNB_PREV: String(NOW_Y) });
  try {
    const firstBiz = [2, 3, 4, 5].map(d => `${NOW_Y}-01-0${d}`).find(d => ![0, 6].includes(new Date(d + 'T00:00:00Z').getUTCDay()));
    const pf = { bench: '^GSPC', activities: [['n1', `${NOW_Y}-01-01`], ['n2', firstBiz]].map(([id, date]) => ({ id, source: 'manual', date, type: 'DIVIDEND', symbol: 'TAXT', qty: 1, price: 100, fee: 0, currency: 'USD', account: '', comment: '' })) };
    await raw(x.port, 'PUT', '/api/state/portfolio', { headers: J, body: JSON.stringify(pf) });
    const t = (await raw(x.port, 'GET', `/api/portfolio/tax?year=${NOW_Y}`)).json();
    assert.equal(t.final, true, JSON.stringify(t.errors));
    const dec31 = Math.round((20 + (NOW_Y - 1 - 2020) * 0.5 + 1.2) * 1000) / 1000; // the stub's rate of the last business day of the year before
    const [a, b] = t.dividends.rows;
    assert.deepEqual([a.k, b.k], [dec31, dec31]);
    assert.doesNotMatch(a.checks.join(' '), /nebyl vyhlášen/); // 1 January is a holiday: the rate is final
    assert.match(b.checks.join(' '), /nebyl vyhlášen; použit poslední známý kurz/);
    assert.deepEqual(t.cnb.find(c => c.year === NOW_Y), { year: NOW_Y, fetched: t.cnb.find(c => c.year === NOW_Y).fetched, days: 0, last: null, complete: false });
  } finally { await x.stop(); }
});
