// Nastavení → AI počítač v bezhlavém Edge: vypnutý stav s vysvětlením, kód pro spárování, schválení heslem,
// stav po připojení, odvolání, rozvržení na 360 a 1440 px a zmizení obsahu při zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startBrowser, browserBin, until } from './lib.mjs';
import ai from '../../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import dokumenty from '../../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import zeptat from '../../../finterm-terminal/hooks/moje/lib/mod/zeptat.js';
import { createWorkerSim } from '../worker-sim.mjs';
import { startMine, unlock, open, checkSizes, lockAndCheck, PASSWORD } from '../fixtures/ai/ui.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
let a, b, p, sim;

before(async () => {
  if (skip) return;
  a = await startMine({ modules: [dokumenty, ai, zeptat] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  await unlock(p);
});
after(async () => { await sim?.stop(); await b?.stop(); await a?.stop(); });

test('nepřipojený: stránka řekne, co AI počítač přidá, a nabídne připojení i návod', { skip }, async () => {
  await open(p, '#/nastaveni/ai', '.card');
  const text = await p.text('#main');
  assert.match(text, /AI počítač není připojený/);
  assert.match(text, /Dokumenty: přečte text/);
  assert.match(text, /moje\/worker\/CTIMNE\.md/);
  assert.ok(await p.ev(`[...document.querySelectorAll('#main button')].some(b=>b.textContent.includes('Připojit AI počítač'))`));
  assert.ok(!text.includes('Fronta'), 'bez spárování není fronta');
  assert.deepEqual(p.errors, []);
});

test('spárování: kód na obrazovce, AI počítač se ozve, schválení s heslem, stav a modely', { skip }, async () => {
  await p.clickText('Připojit AI počítač', '#main');
  await p.wait('.pair-code');
  const code = await p.text('.pair-code');
  assert.match(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.match(await p.text('#main'), /Kód platí ještě \d+:\d\d\./);
  sim = createWorkerSim({ port: a.port, models: ['gemma4:e4b-it-q4_K_M'], llm: async () => '{}' });
  await sim.pair(code);
  await p.waitText('#main', 'Čeká na schválení', 10_000);
  assert.match(await p.text('#main'), /Testovací AI počítač/);
  // B4-INT-5: otisk u čekajícího stroje = otisk, který vypíše příkaz spoj (sha256 tokenu, 8 znaků, XXXX-XXXX)
  const h = createHash('sha256').update(sim.token).digest('hex').slice(0, 8).toUpperCase();
  assert.equal(await p.text('#main .otisk'), `${h.slice(0, 4)}-${h.slice(4)}`);
  assert.match(await p.text('#main'), /Schvalte jen při stejném otisku/);
  await p.clickText('Schválit', '#main');
  await p.wait('.modal input[type=password]');
  await p.fill('.modal input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.gone('.modal');
  await p.waitText('#main', 'Verze programu', 10_000);
  sim.start();
  await until(async () => (await a.client.get('/api/worker')).json.online, 10_000, 'worker online');
  await open(p, '#/nastaveni/ai', '.card');
  await p.waitText('#main', 'gemma4:e4b-it-q4_K_M', 10_000);
  const text = await p.text('#main');
  assert.match(text, /Fronta/);
  assert.match(text, /připravený/);
  assert.deepEqual(p.errors, []);
});

test('rozvržení na 360 i 1440 px a zamčení skryje stav', { skip }, async () => {
  assert.deepEqual(await checkSizes(p, '#/nastaveni/ai', '.card'), []);
  await open(p, '#/nastaveni/ai', '.card');
  const r = await lockAndCheck(p, ['Testovací AI počítač', 'gemma4']);
  assert.deepEqual(r, { left: [], blobs: 0, page: 0 });
  await unlock(p);
});

test('odvolání: potvrzení, AI počítač ztratí přístup a stránka se vrátí k připojení', { skip }, async () => {
  await open(p, '#/nastaveni/ai', '.card');
  await p.clickText('Odvolat', '#main');
  await p.wait('.modal');
  await p.clickText('Odvolat', '.modal');
  await p.waitText('#main', 'AI počítač není připojený', 10_000);
  await until(() => sim.revoked, 10_000, 'odvolaný worker');
  assert.equal((await a.client.get('/api/worker')).json.paired, false);
});
