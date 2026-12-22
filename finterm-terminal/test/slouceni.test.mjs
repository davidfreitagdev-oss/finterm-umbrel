// Both parts of the application together: the real servers of FinTerm and Moje in their own processes (own data directories, one
// shared seed, as APP_SEED on Umbrel) and a headless Edge/Chrome that goes the way a user goes. FinTerm only has fetch() replaced
// by stub.cjs. The browser reaches FinTerm at its usual port 8420, mapped to the random port of the test, so the links in Moje are
// followed as they are. Skipped when no browser is installed (BROWSER_BIN points to one). SHOTS=<dir> saves screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBrowser, browserBin, until, sleep, freePort, HOST } from '../../moje/test/ui/lib.mjs';
import { SEED, PASSWORD, TOKEN_KEY, makePass } from '../../moje/test/ui/app.mjs';
import { startServer, raw, J } from './helpers.mjs';

const skip = browserBin() ? false : 'no Chromium-based browser found (set BROWSER_BIN)';
const KEY = 'moje.vstup';
const FINANCE = `http://${HOST}:8420/`;
const FT_READY = `document.readyState==='complete' && !!document.querySelector('.page.active')`;
const TODAY = `location.hash==='#/dnes' && !!document.querySelector('#nav') && !document.querySelector('.lock-card')`;
let dir, ft, moje, b, p, MOJE;
const pages = [];

// Moje exactly as docker-compose.yml starts it (node server.js), only on 127.0.0.1; port 0 = any free one, read from its log
async function startMoje(env) {
  const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'hooks', 'moje', 'server.js')], {
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TZ: 'Europe/Prague', NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0', FINTERM_SEED: SEED, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise(r => child.once('exit', r));
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', d => { out += d; });
  const port = +(await until(() => { if (child.exitCode !== null) throw new Error(out); return /běží na portu (\d+)\s/.exec(out); }, 20000, 'start of Moje: ' + out))[1];
  return { port, log: () => out, stop: async () => { child.kill(); await exited; } };
}
const status = async () => (await fetch(ft.base + '/api/status')).json();
const mojeOnline = on => until(async () => (await status()).apps.moje.online === on, 25000, `Moje online: ${on}`);
const history = async q => (await q.S('Page.getNavigationHistory')).entries.map(e => e.url);
const newPage = async (o = {}) => { const q = await b.page({ pass: false, ...o }); pages.push(q); await q.size(1440, 900); return q; };
const card = (q, text) => q.waitText('.lock-card', text, 15000);
const shot = async (q, name) => { if (process.env.SHOTS) for (const [w, h] of [[390, 844], [1440, 900]]) { await q.size(w, h); await sleep(400); writeFileSync(join(process.env.SHOTS, `${name}-${w}.png`), await q.shot()); } };
const is = (q, js, what) => until(() => q.ev(js), 15000, what);

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'finterm-spolu-'));
  const port = await freePort(); // Moje has to know the address of FinTerm before FinTerm is told the port of Moje
  moje = await startMoje({ DATA_DIR: join(dir, 'moje'), FINTERM_URL: `http://127.0.0.1:${port}` });
  ft = await startServer({ PORT: String(port), MOJE_URL: `http://127.0.0.1:${moje.port}`, FINTERM_SEED: SEED, STUB_QUOTES: JSON.stringify({ 'TESTQ.PR': [110, 100, 'CZK'] }) });
  const portfolio = { activities: [{ id: 'q1', source: 'manual', date: '2026-01-05', type: 'BUY', symbol: 'TESTQ.PR', qty: 10, price: 100, fee: 0, currency: 'CZK', account: '', comment: '' }] };
  assert.equal((await raw(ft.port, 'PUT', '/api/state/portfolio', { headers: J, body: JSON.stringify(portfolio) })).status, 200);
  await mojeOnline(true);
  MOJE = `http://${HOST}:${moje.port}/`;
  b = await startBrowser(`MAP ${HOST}:8420 127.0.0.1:${ft.port}, MAP ${HOST} 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`);
  p = await newPage();
});
after(async () => { await b?.stop(); await ft?.stop(); await moje?.stop(); if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

test('FinTerm → switch → Moje: set-up of the password, page Dnes, reload, back to Finance and Moje again', { skip }, async () => {
  await p.goto(FINANCE, FT_READY);
  await p.wait('#appsw a:not(.off)');
  await shot(p, 'finterm');
  await p.click('#appsw a');
  await card(p, 'Vítejte v části Moje');
  await shot(p, 'moje-vitejte');
  assert.equal(await p.ev('location.href'), MOJE, 'no ticket left in the address');
  assert.ok(!(await history(p)).some(u => u.includes('vstup=')), 'nor in the history');

  await p.clickText('Založit nový trezor');
  await p.fill('.pw .field:first-child input', PASSWORD);
  await p.fill('.pw .field:nth-child(2) input', PASSWORD);
  await p.clickText('Pokračovat', '.lock-card');
  await p.wait('.keybox', 20000);
  const key = await p.ev(`[...document.querySelectorAll('.keyg')].map(e=>e.lastChild.textContent)`);
  assert.equal(key.length, 9);
  await p.clickText('Mám ho uložený');
  await p.wait('.key-check');
  const asked = await p.ev(`[...document.querySelectorAll('.key-check label')].map(l=>parseInt(l.textContent))`);
  for (const [i, n] of asked.entries()) await p.fill(`.key-check .field:nth-child(${i + 1}) input`, key[n - 1]);
  await p.clickText('Potvrdit', '.lock-card');
  await is(p, TODAY, 'page Dnes after the set-up');
  await shot(p, 'moje-dnes');

  await p.S('Page.reload');
  await sleep(300);
  await is(p, TODAY, 'page Dnes after a reload, without the password');

  await p.click('.appsw a');
  await is(p, `location.href===${JSON.stringify(FINANCE)} && ${FT_READY}`, 'back in Finance');
  await p.wait('#appsw a:not(.off)');
  await p.click('#appsw a');
  await is(p, `location.port===${JSON.stringify(String(moje.port))} && ${TODAY}`, 'Moje again, still open in this tab');
  assert.ok(!(await history(p)).some(u => /vstup=|#moje/.test(u)));
});

test('Moje opened directly on another device: the only way is the button, it leads through FinTerm back to Moje', { skip }, async () => {
  const q = await newPage();
  await q.goto(MOJE, `!!document.querySelector('.lock-card')`);
  await card(q, 'Otevřete Moje přes FinTerm');
  await sleep(500);
  assert.equal(await q.ev('location.href'), MOJE, 'no redirect by itself');
  assert.equal(await q.ev(`localStorage.getItem('${KEY}')`), null);
  assert.equal(await q.ev(`fetch('/api/stav').then(r=>r.status)`), 403);
  await q.clickText('Otevřít přes FinTerm');
  await is(q, `location.port===${JSON.stringify(String(moje.port))} && !!document.querySelector('.lock-card input[type=password]')`, 'the password of Moje');
  assert.equal(await q.ev('location.href'), MOJE);
  assert.match(await q.ev(`localStorage.getItem('${KEY}')`), /^p1\./);
  await q.fill('.lock-card input[type=password]', PASSWORD);
  await q.key('Enter');
  await is(q, TODAY, 'page Dnes after unlocking');
});

test('the pass expires in the middle of writing: the text stays and is saved after the entry through FinTerm in another tab', { skip }, async () => {
  await p.ev(`location.hash='#/ukoly';true`);
  const title = '#main .field[data-name="title"] input';
  await p.wait(title);
  await p.fill(title, 'Rozepsaný úkol');
  await p.ev(`localStorage.setItem('${KEY}', ${JSON.stringify(makePass(-1000))});true`);
  await p.clickText('Přidat', '#main');
  await p.waitText('#modal-root .modal', 'Obnovte vstup přes FinTerm');
  const link = await p.ev(`document.querySelector('#modal-root a').href`);
  assert.equal(link, `${FINANCE}#moje`);
  const q = await newPage({ like: p });
  await q.goto(link, `location.port===${JSON.stringify(String(moje.port))} && !!document.querySelector('.lock-card input[type=password]')`);
  await p.S('Page.bringToFront'); // back in the first tab
  await p.gone('#modal-root .modal');
  assert.equal(await p.ev(`document.querySelector(${JSON.stringify(title)}).value`), 'Rozepsaný úkol');
  await p.clickText('Přidat', '#main');
  await p.wait('#main button[title="Hotovo: Rozepsaný úkol"]');
  await q.close();
});

test('the day move of the portfolio is in the morning overview without any key typed in', { skip }, async () => {
  await p.ev(`location.hash='#/prehledy';true`);
  await p.waitText('#main', 'Portfolio dnes');
  assert.match(await p.text('#main'), /Portfolio dnes\s*\+\d+,\d %\s*podle FinTermu/);
  await shot(p, 'moje-prehledy');
  assert.doesNotMatch(await p.text('#main'), /1\s?100|1\s?000/, 'no amount');
});

test('Moje stopped: FinTerm works on and says so; after its start the switch opens it again', { skip }, async () => {
  const q = await newPage();
  const port = moje.port;
  await moje.stop();
  await mojeOnline(false);
  await q.goto(FINANCE, FT_READY);
  await q.wait('#appsw a.off');
  await q.click('#appsw a');
  await q.waitText('#toasts', 'Část Moje teď neběží.');
  await shot(q, 'finterm-bez-moje');
  assert.equal(await q.ev('location.port'), '8420');
  await q.ev(`location.hash='#portfolio';true`);
  await is(q, `document.querySelector('.page.active')?.id.includes('portfolio')`, 'another page of FinTerm');
  assert.equal((await fetch(`${ft.base}/api/state`)).status, 200);

  const firstLog = moje.log();
  moje = await startMoje({ DATA_DIR: join(dir, 'moje'), FINTERM_URL: ft.base, PORT: String(port) });
  await mojeOnline(true);
  await q.goto(`${FINANCE}?znovu=1`, FT_READY);
  await q.wait('#appsw a:not(.off)');
  await q.click('#appsw a');
  await is(q, `location.port===${JSON.stringify(String(port))} && !!document.querySelector('.lock-card input[type=password]')`, 'the password of Moje after its restart');
  for (const log of [firstLog, moje.log(), ft.log()]) for (const secret of [SEED, 'p1.', 'v1.', PASSWORD]) assert.ok(!log.includes(secret), 'no secret in a log');
});

test('no exception on any page of either part', { skip }, () => {
  for (const q of pages) assert.deepEqual(q.errors, []);
});
