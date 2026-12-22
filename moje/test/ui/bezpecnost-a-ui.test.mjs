// Bezpečnostní opravy rozhraní (část A): data v titulku karty a v adrese (trvalá historie prohlížeče),
// nepotvrzený záchranný klíč napříč kartami, úseky „..“ v cestách API a adresa po zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import ai from '../../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import zeptat from '../../../finterm-terminal/hooks/moje/lib/mod/zeptat.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const SECRET = 'TAJNE-TITULEK Inzulínová pumpa';
const PAGE = `import { h, mount } from '../core/dom.js';
import { registerPage } from '../core/router.js';
registerPage({
  id: 'tajne', label: 'Tajná zkouška', icon: 'star', group: 'prehled',
  async render(root, { header }) { header.title(${JSON.stringify(SECRET)}); mount(root, h('p#tajne-ok', 'obsah')); },
});
`;
let a, b;

before(async () => {
  if (skip) return;
  a = await startApp({ addPages: { 'tajne.js': PAGE }, modules: [{ name: 'tajne', init() {} }] });
  b = await startBrowser();
});
after(async () => { await b?.stop(); await a?.stop(); });

test('UI-1: titulek karty ani záznamy historie nenesou data z nadpisu; zamčení smaže dotaz z adresy', { skip }, async () => {
  const p = await b.page();
  await login(a, p, { hash: '#/tajne?filtr=TAJNE-FILTR', ready: '#tajne-ok' });
  assert.match(await p.text('h1'), /TAJNE-TITULEK/);
  assert.equal(await p.ev('document.title'), 'Tajná zkouška – Moje');
  const { entries } = await p.S('Page.getNavigationHistory');
  assert.ok(entries.length > 0);
  for (const e of entries) assert.ok(!e.title.includes('TAJNE'), `titulek v historii: ${e.title}`);
  await p.ev(`import('/js/core/lock.js').then(m=>m.lockNow({full:false})).then(()=>true)`);
  await p.wait('.lock-card', 10_000);
  assert.equal(await p.ev('location.hash'), '#/tajne');
  assert.equal(await p.ev('document.title'), 'Moje – zamčeno');
});

test('UI-4: cesta API s úsekem „..“ (i zakódovaným) neodejde', { skip }, async () => {
  const p = await b.page();
  await login(a, p);
  const tried = await p.ev(`import('/js/core/api.js').then(async m => {
    const out = [];
    for (const path of ['/posta/zpravy/../../obalka', '/posta/zpravy/%2e%2e/x', '/a/.%2E/b', '/a/./b']) {
      try { await m.api.get(path); out.push('odešlo'); } catch (e) { out.push(e instanceof TypeError ? 'TypeError' : e.code ?? e.name); }
    }
    return out;
  })`);
  assert.deepEqual(tried, ['TypeError', 'TypeError', 'TypeError', 'TypeError']);
});

test('UI-2: nepotvrzený záchranný klíč upozorní i v jiné kartě; potvrzení ho zruší pro všechny', { skip }, async () => {
  const c = await startApp();
  try {
    // karta A založí trezor a klíč nepotvrdí (zavřela se dřív)
    const r = await fetch(`http://127.0.0.1:${c.port}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
    assert.equal(r.status, 200);
    // karta B se přihlásí heslem na obrazovce zámku
    const p = await b.page();
    await p.goto(c.url, `!!document.querySelector('.lock-card input[type=password]')`);
    await p.fill('.lock-card input[type=password]', PASSWORD);
    await p.key('Enter');
    await p.wait('#nav', 15_000);
    await p.wait('.key-pending', 8000);
    // potvrzení v kartě B (po opsání skupin) zruší příznak i na serveru
    await p.ev(`import('/js/core/lock.js').then(m=>{m.clearKeyPending();return true})`);
    const t = await p.ev(`sessionStorage.getItem('moje.token')`);
    await until(async () => (await (await fetch(`http://127.0.0.1:${c.port}/api/zachranny-klic`, { headers: { Authorization: `Bearer ${t}` } })).json()).pending === false, 5000, 'potvrzení na serveru');
    // třetí karta po přihlášení upozornění nemá
    const q = await b.page();
    await q.goto(c.url, `!!document.querySelector('.lock-card input[type=password]')`);
    await q.fill('.lock-card input[type=password]', PASSWORD);
    await q.key('Enter');
    await q.wait('#nav', 15_000);
    await q.wait('#main .page-b', 8000);
    assert.equal(await q.count('.key-pending'), 0);
    assert.deepEqual([...p.errors, ...q.errors], []);
  } finally { await c.stop(); }
});

test('UI-1: hledaný text nejde do adresy ani do historie karty', { skip }, async () => {
  const c = await startApp({ modules: [ai, zeptat] });
  try {
    const p = await b.page();
    await login(c, p, { hash: '#/zeptat', ready: '#main input[type=search]' });
    await p.click('#main input[type=search]');
    await p.type('TAJNE-DOTAZ psychiatr');
    await p.key('Enter');
    await until(() => p.ev(`location.hash.startsWith('#/zeptat/hledat?h=')`), 5000, 'adresa s klíčem hledání');
    await p.waitText('#main', 'Výsledky hledání');
    assert.equal(await p.ev(`document.querySelector('#main input[type=search]').value`), 'TAJNE-DOTAZ psychiatr');
    const { entries } = await p.S('Page.getNavigationHistory');
    for (const e of entries) assert.ok(!decodeURIComponent(e.url + e.title).includes('TAJNE'), `historie: ${e.url} | ${e.title}`);
    // zpět na výsledky v téže kartě funguje (text je v paměti stránky)
    await p.ev(`location.hash = '#/dnes'; true`);
    await p.wait('.page-dnes', 8000);
    await p.ev('history.back(); true');
    await until(() => p.ev(`document.querySelector('#main input[type=search]')?.value === 'TAJNE-DOTAZ psychiatr'`), 8000, 'návrat na výsledky');
    assert.deepEqual(p.errors, []);
  } finally { await c.stop(); }
});
