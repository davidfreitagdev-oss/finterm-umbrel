// The update from 1.5.0: fixtures/data-1.5.0 is a data directory written by the real FinTerm 1.5.0 (made-up portfolio, alerts, journal,
// settings with passwords, an imported Ghostfolio file, PIN 482615). This version has to open a copy of it without losing or
// changing anything, keep it locked and leave the rest alone when it saves one part.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, raw, J, cookieOf, until } from './helpers.mjs';

const OLD = join(import.meta.dirname, 'fixtures', 'data-1.5.0');
const FILES = ['fx-last.json', 'pin.json', 'portfolio-external.json', 'state.json'];
const read = (dir, f) => readFileSync(join(dir, f), 'utf8');

test('data of 1.5.0: everything is there, the PIN works, saving one part keeps the others', async () => {
  const data = mkdtempSync(join(tmpdir(), 'finterm-150-'));
  cpSync(OLD, data, { recursive: true });
  const s = await startServer({ DATA_DIR: data, MOJE_URL: 'http://127.0.0.1:1', FINTERM_SEED: 'sample-seed-for-the-tests-only-0123456789', STUB_QUOTES: JSON.stringify({ 'CEZ.PR': [1100, 1000, 'CZK'], AAPL: [200, 198, 'USD'] }) });
  const get = (p, h = {}) => raw(s.port, 'GET', p, { headers: h });
  const send = (m, p, o, h = {}) => raw(s.port, m, p, { headers: { ...J, ...h }, body: JSON.stringify(o) });
  try {
    for (const f of FILES.slice(1)) assert.equal(read(data, f), read(OLD, f), `${f} untouched by the start`);
    const old = JSON.parse(read(OLD, 'state.json'));
    // locked: no private part, no portfolio and no tax report
    const locked = (await get('/api/state')).json();
    for (const k of ['portfolio', 'journal', 'notes']) assert.ok(!(k in locked), k);
    assert.deepEqual(locked.watchlist, old.watchlist);
    for (const p of ['/api/portfolio/analysis?base=CZK', '/api/portfolio/tax?year=2026', '/api/state/portfolio']) assert.equal((await get(p)).status, 423, p);
    assert.notEqual((await send('POST', '/api/pin/unlock', { pin: '000000' })).status, 200);
    const r = await send('POST', '/api/pin/unlock', { pin: '482615' });
    assert.equal(r.status, 200, r.text);
    const me = { cookie: cookieOf(r) };
    // open: the same content, passwords masked
    const { _server, _pin, settings, ...rest } = (await get('/api/state', me)).json();
    const { settings: was, ...want } = old;
    assert.deepEqual(rest, want);
    assert.deepEqual([settings.bitcoin.rpcPass, settings.notify.ntfyToken, settings.notify.telegramToken, settings.ghostfolio.token], new Array(4).fill('••••••••'));
    assert.deepEqual(settings.news, was.news);
    const an = (await get('/api/portfolio/analysis?base=CZK', me)).json();
    assert.deepEqual(an.holdings.map(h => h.symbol).sort(), ['AAPL', 'BTC-USD', 'CEZ.PR', 'SAP.DE'], 'own transactions and the imported file');
    assert.equal((await get('/api/portfolio/tax?year=2026', me)).status, 200);
    // the page sends the settings back with masks: the passwords stay
    assert.equal((await send('PUT', '/api/state/settings', { ...settings, uiScale: 1.25 }, me)).status, 200);
    await until(() => JSON.parse(read(data, 'state.json')).settings.uiScale === 1.25, 5000, 'state written');
    assert.deepEqual(JSON.parse(read(data, 'state.json')), { ...old, settings: { ...was, uiScale: 1.25 } });
    for (const f of ['pin.json', 'portfolio-external.json']) assert.equal(read(data, f), read(OLD, f), f);
  } finally { await s.stop(); }
});
