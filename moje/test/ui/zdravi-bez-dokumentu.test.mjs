// Zdraví bez serverového modulu Dokumenty, ale se stránkou Dokumenty v rozhraní (jako v produkci, kde se zavádějí všechny
// stránky): formulář události se na dokumenty serveru neptá, nevznikne 404 ani chybové oznámení (RR3). Data vymyšlená.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import { startApp, login } from './app.mjs';
import { request } from '../helpers.js';
import zdravi from '../../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const PAGES = ['zdravi', 'zdravi-spolecne', 'zdravi-leky', 'zdravi-vysledky', 'zdravi-prevence', 'zdravi-denik', 'zdravi-lekar', 'dokumenty'];
let a, b, p, token;

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [zdravi], pages: PAGES });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  token = await login(a, p, { hash: '#/zdravi/osa' });
});
after(async () => { await b?.stop(); await a?.stop(); });

const ready = () => until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 10_000, 'stránka');

test('RR3: formulář události bez modulu Dokumenty se serveru na dokumenty neptá a neukáže chybu', { skip }, async () => {
  const r = await request(a.port, 'POST', '/api/zdravi/udalosti', { token, json: { date: '2026-12-10', type: 'navsteva', title: 'Kontrola bez dokumentů', diagnoses: [], meds: [], procedures: [], amount: null } });
  assert.equal(r.status, 200, r.text);
  await ready();
  // dotazy rozhraní na /api/dokumenty* se zaznamenají
  await p.ev(`(()=>{const orig=window.fetch;window.__docCalls=[];window.fetch=function(u,o){if(/\\/api\\/dokumenty/.test(String(u)))window.__docCalls.push(String(u));return orig.apply(this,arguments);};document.querySelectorAll('#toasts .toast').forEach(t=>t.remove());return true})()`);
  assert.equal(await p.ev(`[...document.querySelectorAll('.page-h button')].some(b=>/Nahrát zprávu/.test(b.textContent))`), false, 'Nahrát zprávu je skryté');
  await p.clickText('Nová událost', '.page-h');
  await p.wait('.modal form [name=title]');
  await sleep(300);
  assert.equal(await p.ev(`!!document.querySelector('.modal [name=docId], .modal [data-name=newDoc]')`), false, 'bez Dokumentů žádné připojení dokumentu');
  await p.ev(`(()=>{const f=document.querySelector('.modal form');for(const [n,v] of [['date','2026-12-12'],['title','Nová bez dokumentů']]){const e=f.querySelector('[name='+n+']');e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));}return true})()`);
  await p.clickText('Zapsat událost', '.modal .form-actions');
  await p.gone('.modal');
  // úprava existující události
  await p.ev(`location.hash=${JSON.stringify(`#/zdravi/osa/${r.json.id}`)}`);
  await p.waitText('.modal', 'Upravit');
  await p.clickText('Upravit', '.modal');
  await p.wait('.modal form [name=title]');
  await sleep(300);
  assert.equal(await p.ev(`!!document.querySelector('.modal [name=docId]')`), false);
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('#toasts .toast.tone-bad')].map(t=>t.textContent)`), [], 'žádné chybové oznámení');
  assert.deepEqual(await p.ev('window.__docCalls'), [], 'žádný dotaz na /api/dokumenty');
  const titles = (await request(a.port, 'GET', '/api/zdravi/osa', { token })).json.items.filter(i => i.kind === 'udalost').map(i => i.title).sort();
  assert.deepEqual(titles, ['Kontrola bez dokumentů', 'Nová bez dokumentů']);
  assert.deepEqual(p.errors, []);
});
