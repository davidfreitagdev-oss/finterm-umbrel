// Zprávy od lékaře ve Zdraví bez AI počítače (H1): nahrání z Zdraví, ruční kontrola vedle originálu (review se zdrojem 'rucne'),
// potvrzení zapíše událost na časovou osu, nepotvrzená zpráva je ve Zdraví vidět ke kontrole a formulář události připojí
// existující dokument i nově nahraný soubor. Skutečné moduly Dokumenty a Zdraví, bez modulu ai (AI počítač offline). Data vymyšlená.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import { startApp, login } from './app.mjs';
import { request } from '../helpers.js';
import dokumenty from '../../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import zdravi from '../../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const PAGES = ['zdravi', 'zdravi-spolecne', 'zdravi-leky', 'zdravi-vysledky', 'zdravi-prevence', 'zdravi-denik', 'zdravi-lekar', 'dokumenty'];
let a, b, p, token, dir;
const call = async (method, target, json) => {
  const r = await request(a.port, method, `/api${target}`, { token, json });
  assert.ok(r.status < 300, `${method} ${target}: ${r.status} ${r.text}`);
  return r.json;
};
const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };

before(async () => {
  if (skip) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-zpravy-'));
  a = await startApp({ modules: [dokumenty, zdravi], pages: PAGES });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  token = await login(a, p, { hash: '#/zdravi/prehled' });
});
after(async () => { await b?.stop(); await a?.stop(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

const ready = () => until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 10_000, 'stránka');
const go = async hash => { await p.ev(`document.querySelectorAll('#toasts .toast').forEach(t=>t.remove());location.hash=${JSON.stringify(hash)}`); await ready(); await sleep(80); };
/** Soubor do <input type=file> v daném prvku a čekání na „nahráno“. */
async function pickFile(scope, f) {
  const { root } = await p.S('DOM.getDocument', { depth: -1 });
  const { nodeId } = await p.S('DOM.querySelector', { nodeId: root.nodeId, selector: `${scope} input[type=file]:not([capture])` });
  await p.S('DOM.setFileInputFiles', { nodeId, files: [f] });
  await p.waitText(scope, 'nahráno');
}
/** Pole v kontrole (review): Upravit → hodnota → Použít. group = nadpis skupiny (fieldset), jinak horní pole. */
async function edit(name, value, group = null) {
  const row = await p.ev(`(()=>{const g=${JSON.stringify(group)};const box=g?[...document.querySelectorAll('#main .review fieldset')].find(f=>f.querySelector('legend')?.textContent===g):document.querySelector('#main .review');const r=[...box.querySelectorAll('.rv-row')].find(x=>x.dataset.name===${JSON.stringify(name)});r.dataset.t=String(Math.random()).slice(2);return '[data-t="'+r.dataset.t+'"]'})()`);
  await p.ev(`document.querySelector(${JSON.stringify(row)} + ' button.rv-edit').click(); true`);
  await p.wait(`${row} form`);
  await p.ev(`(()=>{const e=document.querySelector(${JSON.stringify(row)} + ' form [name=${name}]');e.value=${JSON.stringify(String(value))};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  await p.clickText('Použít', row);
  await until(() => p.ev(`document.querySelector(${JSON.stringify(row)}).dataset.state === 'edit'`), 3000, `pole ${name}`);
}

test('Zdraví: nahrání zprávy bez AI počítače vede na ruční kontrolu, potvrzení ji zapíše na časovou osu', { skip }, async () => {
  await ready();
  assert.match(await p.text('#main'), /nahrajte zprávu od lékaře/, 'prázdný stav zmíní nahrání zprávy');
  await p.clickText('Nahrát zprávu od lékaře', '.page-h');
  await p.wait('.modal input[type=file]');
  await pickFile('.modal', file('zprava-kardiologie.txt', 'Ambulantní zpráva – kardiologie\nMUDr. Vymyšlená Vzorová\nCholesterol 5,4 mmol/l (do 5,0)\nDoporučení: Vzorolol 5 mg 1-0-0\n'));
  await p.clickText('Nahrát', '.modal .form-actions');
  // bez AI počítače rovnou ruční kontrola vedle originálu
  await until(() => p.ev(`location.hash.startsWith('#/dokumenty/potvrdit/') && !!document.querySelector('#main .review')`), 10_000, 'ruční kontrola');
  const docId = await p.ev(`location.hash.split('/')[3]`);
  assert.equal(await p.ev(`document.querySelector('#main .review').dataset.proposal`), 'rucne');
  assert.equal(await p.ev(`!!document.querySelector('#main .review .badge.tone-ai')`), false, 'žádný štítek návrh AI');
  assert.match(await p.text('#main .review .rv-notices'), /AI počítač není připojený.*vyplňte ručně/);
  assert.match(await p.text('#main .review'), /Cholesterol 5,4/, 'originál vedle kontroly');
  // nepotvrzená zpráva je ve Zdraví vidět ke kontrole (na ose ještě není)
  await go('#/zdravi/prehled');
  assert.match(await p.text('#main'), /Zpráva od lékaře čeká na kontrolu.*bez AI počítače – zkontrolujte ručně/);
  await go('#/zdravi/osa');
  assert.match(await p.text('#main'), /Zpráva „zprava-kardiologie(\.txt)?“: bez AI počítače – zkontrolujte ručně/);
  await p.clickText('Zkontrolovat ručně', '#main');
  await until(() => p.ev(`!!document.querySelector('#main .review')`), 10_000, 'kontrola z časové osy');
  // vyplnění: název, datum, lékař, odbornost, shrnutí, jeden výsledek a jeden lék
  await edit('title', 'Kontrola u kardiologa');
  await edit('h_visitDate', '2026-12-10');
  await edit('h_doctor', 'MUDr. Vymyšlená Vzorová');
  await edit('h_specialty', 'kardiologie');
  await edit('summary', 'Kontrola bez akutního nálezu.');
  await p.ev(`(()=>{const f=[...document.querySelectorAll('#main .review fieldset')].find(x=>x.querySelector('legend')?.textContent==='Výsledek 1');const c=f.querySelector('.rv-inc input');c.click();return c.checked})()`);
  await edit('name', 'Cholesterol', 'Výsledek 1');
  await edit('value', '5.4', 'Výsledek 1');
  await edit('unit', 'mmol/l', 'Výsledek 1');
  await edit('hi', '5', 'Výsledek 1');
  await p.ev(`(()=>{const f=[...document.querySelectorAll('#main .review fieldset')].find(x=>x.querySelector('legend')?.textContent==='Lék 1');f.querySelector('.rv-inc input').click();return true})()`);
  await edit('name', 'Vzorolol', 'Lék 1');
  await edit('dose', '5 mg', 'Lék 1');
  await p.clickText('Potvrdit a uložit', '#main .rv-foot');
  await until(() => p.ev(`location.hash === '#/dokumenty/vse/${docId}'`), 10_000, 'potvrzeno');
  const osa = await call('GET', '/zdravi/osa');
  assert.deepEqual(osa.reports, []);
  const ev = osa.items.find(i => i.kind === 'udalost');
  assert.equal(ev?.title, 'Kontrola u kardiologa');
  assert.deepEqual(ev.docIds, [docId]);
  const detail = await call('GET', `/zdravi/udalosti/${ev.ref.id}`);
  assert.deepEqual([detail.date, detail.doctor, detail.specialty, detail.meds.map(m => m.name)], ['2026-12-10', 'MUDr. Vymyšlená Vzorová', 'kardiologie', ['Vzorolol']]);
  assert.ok(osa.items.some(i => i.kind === 'nalez' && /Cholesterol/.test(i.title)), 'výsledek na ose');
  await go('#/zdravi/osa');
  assert.match(await p.text('#main'), /Kontrola u kardiologa/);
  assert.doesNotMatch(await p.text('#main'), /čeká na kontrolu|zkontrolujte ručně/);
});

test('Dokumenty: nepotvrzený dokument bez návrhu AI nabídne ruční kontrolu', { skip }, async () => {
  const up = await request(a.port, 'POST', '/api/blobs?comp=private', { token, body: Buffer.from('Výsledky krevního obrazu\n'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'krevni-obraz.txt' } });
  const id = (await call('POST', '/dokumenty', { files: [{ blobId: up.json.id ?? up.json.blobId, name: 'krevni-obraz.txt' }], kind: 'zdravotni' })).items[0].id;
  await go(`#/dokumenty/vse/${id}`);
  await p.waitText('#main', 'Zkontrolovat ručně');
  await p.clickText('Zkontrolovat ručně', '#main');
  await until(() => p.ev(`document.querySelector('#main .review')?.dataset.proposal === 'rucne'`), 10_000, 'ruční kontrola');
});

test('formulář události: připojí existující dokument a nově nahraný soubor (dokumenty.link)', { skip }, async () => {
  const up = await request(a.port, 'POST', '/api/blobs?comp=private', { token, body: Buffer.from('Recept na brýle, vymyšlený\n'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'recept.txt' } });
  const existing = (await call('POST', '/dokumenty', { files: [{ blobId: up.json.id ?? up.json.blobId, name: 'recept.txt' }], kind: 'zdravotni' })).items[0].id;
  await go('#/zdravi/osa');
  await p.clickText('Nová událost', '.page-h');
  await p.wait('.modal select[name=docId]');
  await p.ev(`(()=>{const f=document.querySelector('.modal form');const set=(n,v)=>{const e=f.querySelector('[name='+n+']');e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));};set('date','2026-12-15');set('title','Oční vyšetření');set('docId',${JSON.stringify(existing)});return true})()`);
  await pickFile('.modal .field[data-name=newDoc]', file('vysledky-oci.txt', 'Výsledky očního vyšetření, vymyšlené\n'));
  await p.clickText('Zapsat událost', '.modal .form-actions');
  await p.gone('.modal');
  const ev = (await call('GET', '/zdravi/osa')).items.find(i => i.title === 'Oční vyšetření');
  assert.equal(ev?.docIds.length, 2, JSON.stringify(ev));
  assert.ok(ev.docIds.includes(existing));
  for (const id of ev.docIds) {
    const d = await call('GET', `/dokumenty/${id}`);
    assert.ok(d.links.some(l => l.col === 'healthEvents' && l.id === ev.ref.id), `${d.title}: zpětný odkaz`);
  }
  // připojené dokumenty už ve Zdraví ke kontrole nečekají
  assert.equal((await call('GET', '/zdravi/prehled')).reports.some(r => ev.docIds.includes(r.id)), false);
  assert.deepEqual(p.errors, []);
});

/** Jedno selhání sítě u příštího POST na adresu končící `suffix` (jako výpadek spojení); pak zase běžný fetch. */
const failOnce = suffix => p.ev(`(()=>{const orig=window.fetch;window.__failed=false;window.fetch=function(u,o){if(String(u).endsWith(${JSON.stringify(suffix)})&&o?.method==='POST'){window.__failed=true;window.fetch=orig;return Promise.reject(new TypeError('Failed to fetch'));}return orig.apply(this,arguments);};return true})()`);
const setFields = values => p.ev(`(()=>{const f=document.querySelector('.modal form');for(const [n,v] of Object.entries(${JSON.stringify(values)})){const e=f.querySelector('[name='+n+']');e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));}return true})()`);
const formError = () => until(() => p.ev(`window.__failed === true && document.querySelector('.modal .form-err')?.hidden === false`), 10_000, 'chyba ve formuláři');

test('RR2: formulář události po selhání nahrání nebo připojení dokumentu opakovaným odesláním nic nezdvojí', { skip }, async () => {
  const named = async title => (await call('GET', '/zdravi/osa')).items.filter(i => i.kind === 'udalost' && i.title === title);
  // nová událost: nahrání nového souboru jednou selže, událost už je uložená
  await go('#/zdravi/osa');
  await p.clickText('Nová událost', '.page-h');
  await p.wait('.modal input[type=file]');
  await setFields({ date: '2026-12-16', title: 'Opakované odeslání' });
  await pickFile('.modal .field[data-name=newDoc]', file('zprava-opakovani.txt', 'Vymyšlená zpráva k opakovanému odeslání\n'));
  await failOnce('/api/dokumenty');
  await p.clickText('Zapsat událost', '.modal .form-actions');
  await formError();
  assert.equal(await p.ev(`!!document.querySelector('.modal')`), true, 'okno zůstane otevřené s chybou');
  assert.equal((await named('Opakované odeslání')).length, 1);
  await p.clickText('Zapsat událost', '.modal .form-actions');
  await p.gone('.modal');
  const items = await named('Opakované odeslání');
  assert.equal(items.length, 1, 'opakované odeslání nevytvoří druhou událost');
  assert.equal(items[0].docIds.length, 1, 'nový soubor je k události připojený');
  // úprava: připojení existujícího dokumentu jednou selže, opakované uložení naváže bez konfliktu verzí
  const up = await request(a.port, 'POST', '/api/blobs?comp=private', { token, body: Buffer.from('Vymyšlené výsledky k úpravě\n'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'vysledky-uprava.txt' } });
  const docId = (await call('POST', '/dokumenty', { files: [{ blobId: up.json.id ?? up.json.blobId, name: 'vysledky-uprava.txt' }], kind: 'zdravotni' })).items[0].id;
  await go(`#/zdravi/osa/${items[0].ref.id}`);
  await p.waitText('.modal', 'Upravit');
  await p.clickText('Upravit', '.modal');
  await p.wait('.modal select[name=docId]');
  await setFields({ docId, doctor: 'MUDr. Vymyšlená' });
  await failOnce(`/api/zdravi/udalosti/${items[0].ref.id}/dokumenty`);
  await p.clickText('Uložit', '.modal .form-actions');
  await formError();
  await p.clickText('Uložit', '.modal .form-actions');
  await p.gone('.modal select[name=docId]'); // po uložení se znovu otevře detail události (adresa ho nese)
  const ev = await call('GET', `/zdravi/udalosti/${items[0].ref.id}`);
  assert.equal(ev.doctor, 'MUDr. Vymyšlená');
  assert.deepEqual([...ev.docIds].sort(), [...items[0].docIds, docId].sort());
  assert.equal((await named('Opakované odeslání')).length, 1);
  assert.deepEqual(p.errors, []);
});

test('RR5: ruční kontrola zdravotní zprávy bez údajů se před potvrzením zeptá a po potvrzení to řekne', { skip }, async () => {
  const up = await request(a.port, 'POST', '/api/blobs?comp=private', { token, body: Buffer.from('Vymyšlená zpráva bez údajů\n'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'zprava-prazdna.txt' } });
  const id = (await call('POST', '/dokumenty', { files: [{ blobId: up.json.id ?? up.json.blobId, name: 'zprava-prazdna.txt' }], kind: 'zdravotni' })).items[0].id;
  await go(`#/dokumenty/potvrdit/${id}`);
  await until(() => p.ev(`document.querySelector('#main .review')?.dataset.proposal === 'rucne'`), 10_000, 'ruční kontrola');
  await p.clickText('Potvrdit a uložit', '#main .rv-foot');
  await p.waitText('.modal', 'Potvrdit bez údajů zprávy?');
  assert.match(await p.text('.modal'), /do Zdraví nezapíše žádná událost/);
  await p.clickText('Vyplnit údaje', '.modal');
  await p.gone('.modal');
  assert.equal((await call('GET', `/dokumenty/${id}`)).state, 'navrh', 'po „Vyplnit údaje“ se nic nepotvrdilo');
  assert.ok((await call('GET', '/zdravi/osa')).reports.some(r => r.id === id), 'zpráva dál čeká na kontrolu');
  assert.ok(await p.ev(`!!document.querySelector('#main .review')`), 'kontrola zůstala otevřená');
  // vědomé potvrzení bez údajů: dokument se uloží, oznámení řekne, že do Zdraví se nic nezapsalo
  await p.clickText('Potvrdit a uložit', '#main .rv-foot');
  await p.waitText('.modal', 'Potvrdit bez údajů zprávy?');
  await p.clickText('Potvrdit bez údajů', '.modal .modal-f');
  await until(() => p.ev(`location.hash === '#/dokumenty/vse/${id}'`), 10_000, 'potvrzeno');
  assert.match(await p.text('#toasts'), /Dokument je potvrzený\. Údaje zprávy nejsou vyplněné, do Zdraví se nic nezapsalo\./);
  assert.equal((await call('GET', `/dokumenty/${id}`)).state, 'potvrzeno');
  const osa = await call('GET', '/zdravi/osa');
  assert.ok(!osa.reports.some(r => r.id === id));
  assert.ok(osa.items.some(i => i.kind === 'dokument' && i.ref.id === id), 'na časové ose zůstane jako dokument');
  assert.deepEqual(p.errors, []);
});
