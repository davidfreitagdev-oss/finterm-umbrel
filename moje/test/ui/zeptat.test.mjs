// Stránka Zeptat se v bezhlavém Edge: hledání bez AI, otázka s citacemi, odpověď bez citace jen na vyžádání,
// historie, rozvržení na 360 a 1440 px a zmizení obsahu při zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import ai from '../../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import dokumenty from '../../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import zeptat from '../../../finterm-terminal/hooks/moje/lib/mod/zeptat.js';
import { connectWorkerSim } from '../worker-sim.mjs';
import { startMine, unlock, open, checkSizes, lockAndCheck } from '../fixtures/ai/ui.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
let a, b, p, sim, answers;

before(async () => {
  if (skip) return;
  a = await startMine({ modules: [dokumenty, ai, zeptat] });
  const f = (await a.client.upload(Buffer.from('Faktura za vodné a stočné\nVodárny Příklad\nK úhradě 4 840,00 Kč do 14. 1. 2027.\n'), 'faktura-vodne.txt')).json;
  await a.client.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  await unlock(p);
});
after(async () => { await sim?.stop(); await b?.stop(); await a?.stop(); });

test('bez AI počítače: hledání funguje, stránka vysvětlí, co přibude s AI', { skip }, async () => {
  await open(p, '#/zeptat', 'input[type=search]');
  assert.match(await p.text('#main'), /AI počítač není připojený\..*Hledání funguje i bez něj/);
  assert.equal(await p.ev(`[...document.querySelectorAll('#main button')].some(b=>b.textContent.includes('Zeptat se AI'))`), false);
  await p.click('#main input[type=search]');
  await p.type('stočné');
  await p.key('Enter');
  // hledaný text do adresy (a tím do trvalé historie prohlížeče) nepatří, jen klíč do paměti stránky
  await until(() => p.ev(`location.hash.includes('h=')`), 5000, 'adresa s klíčem hledání');
  assert.equal(await p.ev(`decodeURIComponent(location.hash).includes('stočné') || document.title.includes('stočné')`), false);
  await p.waitText('#main', 'Výsledky hledání');
  assert.match(await p.text('#main .list'), /faktura-vodne/);
  assert.ok(!(await p.text('#main')).includes('[object Object]'), 'úryvek se nikdy neukáže jako [object Object]');
  assert.equal(await p.ev(`document.querySelector('#main .list a.line').getAttribute('href').startsWith('#/dokumenty/vse/d')`), true);
  assert.deepEqual(p.errors, []);
});

test('s AI: odpověď s citacemi a odkazem na zdroj, neověřené číslo je označené', { skip }, async () => {
  answers = [{ answer: 'Za vodné máte zaplatit 4 840,00 Kč do 14. 1. 2027, případně 9 990 Kč.', cites: [1], notFound: false }];
  sim = await connectWorkerSim(a.client, { llm: async () => JSON.stringify(answers.shift() ?? { answer: 'Nevím.', cites: [], notFound: false }) });
  await open(p, '#/zeptat', 'input[type=search]');
  await p.click('#main input[type=search]');
  await p.type('Kolik mám zaplatit za vodné?');
  await p.clickText('Zeptat se AI', '#main');
  await p.waitText('#main', 'Zdroje', 40_000);
  const text = await p.text('#main');
  assert.match(text, /Za vodné máte zaplatit 4 840,00 Kč do 14\. 1\. 2027, případně \[neověřený údaj\] Kč\./);
  assert.match(text, /návrh AI|odpověď AI/);
  assert.equal(await p.ev(`[...document.querySelectorAll('#main .list a.line')].some(a=>a.getAttribute('href').startsWith('#/dokumenty/vse/'))`), true);
  assert.match(text, /Výsledky hledání/, 'výsledky hledání jsou vidět i s AI');
});

test('s AI: odpověď bez citace se neukáže jako fakt, jen na vyžádání', { skip }, async () => {
  answers = [{ answer: 'Platit nemusíte nic.', cites: [], notFound: false }];
  await open(p, '#/zeptat', 'input[type=search]');
  await p.click('#main input[type=search]');
  await p.type('Musím platit fakturu za vodné?');
  await p.clickText('Zeptat se AI', '#main');
  await p.waitText('#main', 'neukazujeme jako fakt', 40_000);
  assert.equal(await p.ev(`[...document.querySelectorAll('#main p')].some(x=>x.textContent==='Platit nemusíte nic.' && x.offsetParent!==null)`), false);
  await p.clickText('Zobrazit neověřenou odpověď', '#main');
  assert.equal(await p.ev(`[...document.querySelectorAll('#main p')].some(x=>x.textContent==='Platit nemusíte nic.' && x.offsetParent!==null)`), true);
});

test('historie: seznam dotazů a detail s úryvky', { skip }, async () => {
  await open(p, '#/zeptat/historie', '.list');
  assert.equal(await p.count('#main .list > li'), 2);
  await p.ev(`[...document.querySelectorAll('#main .list a.line')].find(a=>a.textContent.includes('Kolik mám zaplatit')).dataset.cil='1'`);
  await p.click('#main .list a.line[data-cil="1"]');
  await p.waitText('#main', 'Úryvky z hledání');
  assert.deepEqual(p.errors, []);
});

test('rozvržení na 360 i 1440 px a zamčení odstraní otázky i odpovědi', { skip }, async () => {
  const id = await p.ev(`location.hash.split('/')[3]`);
  const problems = [
    ...await checkSizes(p, '#/zeptat', 'input[type=search]'),
    ...await checkSizes(p, `#/zeptat/hledat?q=${encodeURIComponent('vodné')}`, '.list'),
    ...await checkSizes(p, '#/zeptat/historie', '.list'),
    ...await checkSizes(p, `#/zeptat/historie/${id}`, '.card'),
  ];
  assert.deepEqual(problems, []);
  await open(p, '#/zeptat/historie', '.list');
  const r = await lockAndCheck(p, ['Musím platit fakturu za vodné?', 'Kolik mám zaplatit za vodné?']);
  assert.deepEqual(r, { left: [], blobs: 0, page: 0 });
  await unlock(p);
  await sleep(100);
});
