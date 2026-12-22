// Stránka Dokumenty v bezhlavém Edge: bez AI počítače (prázdný stav, nahrání, detail), s falešným AI počítačem
// (návrh vedle originálu, nejisté pole, potvrzení), rozvržení na 360 a 1440 px a zmizení obsahu při zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import ai from '../../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import dokumenty from '../../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import zeptat from '../../../finterm-terminal/hooks/moje/lib/mod/zeptat.js';
import { connectWorkerSim } from '../worker-sim.mjs';
import { startMine, unlock, open, checkSizes, chooseFile, lockAndCheck } from '../fixtures/ai/ui.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const INVOICE_TEXT = 'FAKTURA – daňový doklad č. 2026/0145\nDodavatel: Vodárny Příklad, IČO 12345678\nDatum vystavení: 1. 12. 2026\nDatum splatnosti: 14. 1. 2027\nK úhradě: 4 840,00 Kč\nÚčet: 19-2000145399/0800\nVariabilní symbol: 2026014501';
const INVOICE_AI = {
  kind: 'faktura', title: 'Faktura za vodné', date: '2026-12-01', issuer: 'Vodárny Příklad', summary: 'Faktura za vodné a stočné na 4 840,00 Kč.', health: null,
  invoice: { vendor: 'Vodárny Příklad', ico: '12345678', amount: 4840, currency: 'CZK', issued: '2026-12-01', due: '2027-01-14', vs: '9999999999', account: '19-2000145399/0800' },
  validTo: null, deadlines: [],
};

let a, b, p, sim, dir;

before(async () => {
  if (skip) return;
  a = await startMine({ modules: [dokumenty, ai, zeptat] });
  dir = fs.mkdtempSync(path.join(a.root, 'soubory-'));
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  await unlock(p);
});
after(async () => { await sim?.stop(); await b?.stop(); await a?.stop(); });

test('bez AI počítače: prázdný stav s prvním krokem, vysvětlení a nahrání souboru do detailu', { skip }, async () => {
  await open(p, '#/dokumenty', '.empty');
  assert.match(await p.text('.empty'), /Zatím žádné dokumenty/);
  assert.match(await p.text('#main'), /AI počítač není připojený\..*AI počítač, až ho připojíte/);
  assert.ok(await p.ev(`[...document.querySelectorAll('#main a.btn')].some(a=>a.getAttribute('href')==='#/nastaveni/ai')`), 'odkaz na připojení AI počítače');
  const file = path.join(dir, 'Pojistka_domacnosti.txt');
  fs.writeFileSync(file, 'Pojistná smlouva č. 123456\nPojištění domácnosti platí do 31. 12. 2027.\n');
  await chooseFile(p, file);
  await until(() => p.ev(`location.hash.startsWith('#/dokumenty/vse/d')`), 20_000, 'přechod na detail');
  await p.waitText('#page-title', 'Pojistka domacnosti');
  await until(() => p.ev(`!!document.querySelector('.reader')`), 20_000, 'přečtený text');
  assert.match(await p.text('.reader'), /Pojištění domácnosti platí do 31\. 12\. 2027/);
  assert.ok(await p.ev(`[...document.querySelectorAll('#main button')].some(b=>b.textContent.includes('Stáhnout originál'))`));
  assert.deepEqual(p.errors, []);
});

test('úprava: formulář v okně uloží název, druh a platnost', { skip }, async () => {
  await p.ev(`document.getElementById('toasts').replaceChildren()`);
  await p.clickText('Upravit', '.page-h');
  await p.wait('.modal form');
  await p.fill('.modal input[name=title]', 'Pojistka domácnosti');
  await p.ev(`(()=>{const s=document.querySelector('.modal select[name=kind]');s.value='pojistka';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  await p.ev(`(()=>{const i=document.querySelector('.modal input[name=validTo]');i.value='2027-12-31';i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  await p.click('.modal button[type=submit]');
  await p.gone('.modal');
  await p.waitText('#page-title', 'Pojistka domácnosti');
  assert.match(await p.text('.kv'), /Pojistka/);
  assert.match(await p.text('.kv'), /31\.\s12\.\s2027/);
  // vzdálené datum: fmt.rel vrací samo datum, nesmí se zobrazit dvakrát („31. 12. 2027 (31. 12. 2027)“)
  assert.equal((await p.text('.kv')).match(/31\.\s12\.\s2027/g).length, 1);
});

test('s AI počítačem: návrh vedle originálu, nejistý VS je potřeba rozhodnout, potvrzení zapíše údaje', { skip }, async () => {
  sim = await connectWorkerSim(a.client, {
    ocr: async () => ({ pages: [{ n: 1, text: INVOICE_TEXT, source: 'ocr', conf: 0.93 }], truncated: false }),
    llm: async () => JSON.stringify(INVOICE_AI),
  });
  const pdf = path.join(dir, 'faktura-vodne.pdf');
  fs.writeFileSync(pdf, `%PDF-1.7\n% vymyšlená faktura\n${INVOICE_TEXT}\n%%EOF\n`);
  await open(p, '#/dokumenty', '.filedrop');
  await chooseFile(p, pdf);
  await until(() => p.ev(`location.hash.startsWith('#/dokumenty/vse/d')`), 20_000, 'detail');
  const id = await p.ev(`location.hash.split('/')[3]`);
  await sim.done(2, { timeout: 40_000 });
  await until(async () => (await a.client.get(`/api/dokumenty/${id}`)).json.ai.status === 'hotovo', 30_000, 'návrh');
  await open(p, '#/dokumenty/potvrdit', '.list');
  assert.match(await p.text('#main .list'), /Faktura za vodné/);
  await p.click('#main .list a.line');
  await p.wait('.review');
  assert.match(await p.text('.rv-right'), /Variabilní symbol: 2026014501/);
  assert.equal(await p.count('.rv-row.is-unsure'), 1, 'jen VS je nejistý');
  assert.equal(await p.ev(`document.querySelector('.rv-row.is-unsure').dataset.name`), 'inv_vs');
  assert.equal(await p.ev(`[...document.querySelectorAll('.rv-foot button')].find(b=>b.textContent.includes('Potvrdit')).disabled`), true, 'uložit nejde, dokud nejisté pole není rozhodnuté');
  // Najít v originálu: datum v českém zápisu
  await p.click('.rv-row[data-name="inv_due"] .rv-src');
  await until(() => p.ev(`[...document.querySelectorAll('.rv-right mark.hl')].some(m=>m.textContent.includes('14. 1. 2027'))`), 5000, 'zvýraznění v originálu');
  // Klik podle souřadnic může pod zátěží minout (stránka se po „Najít v originálu“ ještě posouvá): opakovat, dokud
  // řádek není opravdu vynechaný. Vynechání je idempotentní.
  await until(async () => {
    if (await p.ev(`document.querySelector('.rv-row[data-name="inv_vs"]')?.dataset.state === 'skip'`)) return true;
    await p.click('.rv-row[data-name="inv_vs"] .rv-skip');
    return false;
  }, 10_000, 'vynechaný VS');
  await p.ev(`document.getElementById('toasts').replaceChildren()`);
  // Klik až na povolené tlačítko; pak čekat na odpověď serveru (stav dokumentu), teprve potom na přechod do detailu.
  await until(() => p.ev(`[...document.querySelectorAll('.rv-foot button')].some(b=>b.textContent.includes('Potvrdit') && !b.disabled)`), 10_000, 'povolené Potvrdit');
  await p.clickText('Potvrdit a uložit', '.rv-foot');
  await until(async () => {
    if ((await a.client.get(`/api/dokumenty/${id}`)).json.state === 'potvrzeno') return true;
    // klik minul: tlačítko je pořád volné (ne „pracuji“) a stránka se nezměnila
    if (await p.ev(`[...document.querySelectorAll('.rv-foot button')].some(b=>b.textContent.includes('Potvrdit') && !b.disabled && !b.classList.contains('is-busy'))`)) await p.clickText('Potvrdit a uložit', '.rv-foot');
    return false;
  }, 30_000, 'potvrzení na serveru');
  await until(() => p.ev(`location.hash === '#/dokumenty/vse/${id}'`), 30_000, 'zpět v detailu');
  await p.waitText('#page-title', 'Faktura za vodné');
  const doc = (await a.client.get(`/api/dokumenty/${id}`)).json;
  assert.deepEqual([doc.state, doc.kind, doc.date, doc.issuer], ['potvrzeno', 'faktura', '2026-12-01', 'Vodárny Příklad']);
  assert.deepEqual(p.errors, []);
});

test('rozvržení: seznam, detail a kontrola návrhu na 360 i 1440 px bez posouvání do strany a s cíli aspoň 40 px', { skip }, async () => {
  const f = (await a.client.upload(Buffer.from(`%PDF-1.7\n${INVOICE_TEXT}\n`), 'druha-faktura.pdf')).json;
  const id = (await a.client.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }] })).json.items[0].id;
  await sim.done(4, { timeout: 40_000 });
  await until(async () => (await a.client.get(`/api/dokumenty/${id}`)).json.ai.status === 'hotovo', 30_000, 'návrh');
  const problems = [
    ...await checkSizes(p, '#/dokumenty', '.filedrop'),
    ...await checkSizes(p, `#/dokumenty/vse/${id}`, '.kv'),
    ...await checkSizes(p, `#/dokumenty/potvrdit/${id}`, '.review'),
    ...await checkSizes(p, '#/dokumenty/potvrdit', '.list'),
  ];
  assert.deepEqual(problems, []);
  // na telefonu je návrh a originál přepínač, ne dva sloupce
  await p.size(360, 740, true);
  await open(p, `#/dokumenty/potvrdit/${id}`, '.review');
  assert.equal(await p.ev(`document.querySelector('.review').dataset.view`), 'navrh');
  await p.size(1440, 900, false);
  await p.ev(`document.querySelectorAll('[data-unsaved]').forEach(x=>delete x.dataset.unsaved)`);
});

test('zamčení odstraní obsah dokumentu z obrazovky i náhledy blob:', { skip }, async () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 7)]);
  const f = (await a.client.upload(jpg, 'uctenka-pracka.jpg')).json;
  const id = (await a.client.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }], read: false })).json.items[0].id;
  await open(p, `#/dokumenty/vse/${id}`, '.kv');
  await until(() => p.ev(`[...document.querySelectorAll('#main img')].some(i=>i.src.startsWith('blob:'))`), 8000, 'náhled obrázku');
  const r = await lockAndCheck(p, ['uctenka-pracka', 'Faktura za vodné']);
  assert.deepEqual(r, { left: [], blobs: 0, page: 0 });
  await unlock(p);
  await sleep(200);
  assert.ok(!p.errors.some(e => !/LOCKED|AbortError/.test(e)), p.errors.join('\n'));
});
