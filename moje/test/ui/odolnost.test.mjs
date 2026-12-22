// Výpadky a nečekané odpovědi mezi prohlížečem a serverem: aplikace neodpovídá, cizí proxy před Moje chce přihlášení,
// odmítnutá adresa (421), prohlížeč bez sessionStorage. Skutečné createApp, před ním prostředník, který umí odpovědi podvrhnout.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, startProxy, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const api = req => req.url.startsWith('/api/');
let a, px, b, p;

before(async () => {
  if (skip) return;
  a = await startApp();
  // trezor založený rovnou na serveru; stránka pak začíná obrazovkou Odemknout
  const r = await fetch(`http://127.0.0.1:${a.port}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(r.status, 200);
  px = await startProxy(a.port);
  b = await startBrowser();
  p = await b.page();
  await p.size(375, 812, true);
});
after(async () => { await b?.stop(); await px?.stop(); await a?.stop(); });

const stavCount = () => px.log.filter(l => l.url === '/api/stav').length;
const unlock = async page => {
  await page.wait('.lock-card input[type=password]');
  await page.fill('.lock-card input[type=password]', PASSWORD);
  await page.key('Enter');
  await page.wait('#nav', 10_000);
};

test('server neodpovídá: obrazovka s opakováním, po návratu jediné vykreslení a rozepsané heslo zůstane', { skip }, async () => {
  const down = { match: api, action: (_req, res) => res.destroy() };
  px.rules.push(down);
  await p.goto(px.url, `!!document.querySelector('.lock-card')`);
  await p.waitText('.lock-card', 'Aplikace neodpovídá');
  assert.match(await p.text('.lock-card'), /Se serverem Moje se nepodařilo spojit/);
  assert.deepEqual(await p.ev(SMALL_TARGETS), []);
  for (let i = 0; i < 2; i++) {
    await p.clickText('Zkusit znovu');
    await until(() => p.ev(`!document.querySelector('.lock-card .is-busy')`), 5000, 'pokus');
    await p.waitText('.lock-card', 'Aplikace neodpovídá');
  }
  px.rules.splice(px.rules.indexOf(down), 1);
  await p.wait('.lock-card input[type=password]', 15_000);
  await p.ev(`(()=>{const i=document.querySelector('.lock-card input[type=password]');i.dataset.puvodni='1';return true})()`);
  await p.click('.lock-card input[type=password]');
  await p.type('rozepsané');
  const before = stavCount();
  // každý dřívější časovač by do 10 s obrazovku vykreslil znovu a heslo smazal
  await sleep(11_000);
  assert.equal(stavCount(), before, 'po návratu serveru už se nic neopakuje');
  assert.deepEqual(await p.ev(`(()=>{const i=document.querySelector('.lock-card input[type=password]');return [i.dataset.puvodni, i.value]})()`), ['1', 'rozepsané']);
});

test('cizí proxy přesměruje na přihlášení: vlastní obrazovka, ne „server neodpovídá“', { skip }, async () => {
  const login = { match: api, action: (_req, res) => { res.writeHead(302, { Location: 'http://proxy.invalid/login' }); res.end(); } };
  px.rules.push(login);
  await p.goto(px.url, `!!document.querySelector('.lock-card')`);
  await p.waitText('.lock-card', 'Před Moje je další přihlášení');
  assert.doesNotMatch(await p.text('.lock-card'), /Umbrelu vypršelo|heslo/);
  assert.deepEqual(await p.ev(SMALL_TARGETS), []);
  px.rules.splice(px.rules.indexOf(login), 1);
  await p.ev(`window.__old = 1; true`);
  await p.clickText('Obnovit stránku');
  await until(() => p.ev(`!window.__old && !!document.querySelector('.lock-card input[type=password]')`), 10_000, 'obnovená stránka');
  await unlock(p);

  // za běhu: požadavek stránky i nahrání souboru skončí srozumitelnou chybou a jedním oznámením s obnovením stránky
  px.rules.push(login);
  await p.ev(`location.hash='#/nastaveni/zabezpeceni'`);
  await p.waitText('#main .errbox', 'Před Moje je další přihlášení');
  const up = await p.ev(`import('/js/core/api.js').then(m=>m.api.upload(new Blob(['x']), {comp:'private', name:'a.txt'})).then(()=>'ok', e=>e.code)`);
  assert.equal(up, 'REAUTH');
  await p.waitText('#toasts', 'Obnovte stránku');
  assert.equal(await p.ev(`[...document.querySelectorAll('#toasts .toast')].filter(t=>t.textContent.includes('další přihlášení')).length`), 1);
  px.rules.splice(px.rules.indexOf(login), 1);
});

// s platnou propustkou (zařízení, kterému přístup z domácí sítě zase zakázali); bez ní viz vstup.test.mjs
test('odmítnutá adresa (421) na všech trasách: vysvětlení Tailscale a po nápravě pokračování', { skip }, async () => {
  const host = { match: api, action: (_req, res) => { res.writeHead(421, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Otevřete Moji stránku přes Tailscale.', code: 'HOST' })); } };
  px.rules.push(host);
  await p.goto(px.url, `!!document.querySelector('.lock-card')`);
  await p.waitText('.lock-card', 'Otevřete Moji stránku přes Tailscale');
  assert.equal(await p.count('#nav'), 0);
  px.rules.splice(px.rules.indexOf(host), 1);
  await p.clickText('Zkusit znovu');
  await p.wait('.lock-card input[type=password]');
});

test('bez sessionStorage: přihlášení funguje a „Zamknout úplně“ opravdu zamkne server', { skip }, async () => {
  const q = await b.page();
  await q.size(1280, 800);
  await q.S('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Úložiště je zakázané', 'SecurityError'); } });` });
  await q.goto(px.url, `!!document.querySelector('.lock-card')`);
  await unlock(q);
  const stav = async () => (await fetch(`http://127.0.0.1:${a.port}/api/stav`)).json();
  assert.equal((await stav()).ops, 'open');

  // nejdřív selhání: obrazovka nesmí tvrdit, že je zamčeno všechno
  const fail = { match: req => req.url === '/api/lock', action: (_req, res) => res.destroy() };
  px.rules.push(fail);
  await q.click('.lock-more button');
  await q.clickText('Zamknout úplně', '.menu-pop');
  await q.waitText('.lock-card .notice', 'nepodařilo zamknout úplně');
  assert.equal((await stav()).ops, 'open');
  px.rules.splice(px.rules.indexOf(fail), 1);

  await unlock(q);
  await q.click('.lock-more button');
  await q.clickText('Zamknout úplně', '.menu-pop');
  await q.waitText('.lock-card .notice', 'Vše je zamčené');
  const s = await stav();
  assert.deepEqual([s.ops, s.private], ['closed', 'closed']);
  assert.deepEqual(q.errors, []);
  await q.close();
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  // záměrné výpadky a přesměrování prohlížeč hlásí jako chyby sítě
  const other = p.logs.filter(l => !/Cross-Origin-Opener-Policy|status of (401|403|421|429)|ERR_EMPTY_RESPONSE|ERR_CONNECTION|ERR_FAILED|ERR_NAME_NOT_RESOLVED|proxy\.invalid|CORS/.test(l));
  assert.deepEqual(other, []);
});
