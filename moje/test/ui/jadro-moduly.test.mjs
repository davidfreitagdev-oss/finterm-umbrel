// Stránky a serverové moduly v bezhlavém Edge/Chrome: GET /api/moduly rozhodne, zda se stránka a její odznak smí zeptat serveru.
// Chybějící nebo nespuštěný modul = srozumitelný stav bez požadavků (a bez 404 v konzoli); starší server bez trasy = vše jako dřív.
// Navíc zdroje položek Přehledy a Domácnost na Dnes, rychlé akce jen s funkčním cílem a pomůcky startApp({pages}) a login().
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import { startApp, login, TOKEN_KEY } from './app.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const day = new Date().toISOString().slice(0, 10);
const TODAY = [
  { id: 'p1', kind: 'prehled', title: 'Měsíční přehled je připravený', sub: 'Prosinec 2026', date: day, urgency: 1, link: '#/dnes' },
  { id: 'h1', kind: 'domacnost', title: 'Odečíst stav vodoměru', sub: 'Byt Ukázková 12', date: day, urgency: 2, link: '#/dnes' },
];
// stránka s vlastním (na serveru neexistujícím) modulem, odznakem a rychlou akcí; počítá, kolikrát se zavolala
const MOD_PAGE = `import { h, mount } from '../core/dom.js';
import { registerPage, registerQuick } from '../core/router.js';
registerPage({ id: 'bezmodulu', label: 'Bez modulu', icon: 'box', group: 'domacnost', module: 'jadro-modul',
  badge: () => { window.__badge = (window.__badge ?? 0) + 1; return 7; },
  render(root) { window.__render = (window.__render ?? 0) + 1; mount(root, h('p#bez-obsah', 'Obsah stránky')); } });
registerQuick({ id: 'bez-rychle', label: 'Zapsat bez modulu', icon: 'plus', href: '#/bezmodulu' });
`;
// GET /api/moduly podle režimu v sessionStorage; dotazy Pošty dostanou podvrženou odpověď, aby žádný nešel na server (a nedal 404)
const STUB = `(()=>{
  const real = window.fetch.bind(window);
  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  window.__urls = [];
  window.fetch = (u, o) => {
    const url = String(u);
    window.__urls.push(url);
    if (url.startsWith('/api/posta')) return json({ open: 2 });
    if (!url.startsWith('/api/moduly')) return real(u, o);
    const mode = sessionStorage.getItem('test.moduly') || 'chybi';
    if (mode === '404') return json({ error: 'Nenalezeno.', code: 'NOT_FOUND' }, 404);
    const list = [{ name: 'test', ok: true }];
    if (mode === 'selhal') list.push({ name: 'jadro-modul', ok: false });
    if (mode === 'ok') list.push({ name: 'jadro-modul', ok: true });
    return json({ modules: list });
  };
})();`;
let a, b, p, token;

before(async () => {
  if (skip) return;
  // části Nastavení modulů, které skutečný server nemá (zavedený je jen testovací modul)
  const settings = ['nastaveni-posta', 'nastaveni-kalendare', 'nastaveni-google', 'nastaveni-ai', 'nastaveni-domacnost', 'nastaveni-upozorneni'];
  a = await startApp({ today: structuredClone(TODAY), pages: ['posta', ...settings], addPages: { 'jadro-moduly.js': MOD_PAGE } });
  b = await startBrowser();
  p = await b.page();
  await p.S('Page.addScriptToEvaluateOnNewDocument', { source: STUB });
  await p.size(1440, 900);
  token = await login(a, p);
});
after(async () => { await b?.stop(); await a?.stop(); });

let n = 0;
async function mode(m, hash) {
  await p.ev(`sessionStorage.setItem('test.moduly', ${JSON.stringify(m)}); true`);
  await p.goto(`${a.url}?rezim=${++n}${hash}`, `!!document.querySelector('#nav')`);
}
const go = async hash => {
  await p.ev(`location.hash=${JSON.stringify(hash)}`);
  await until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading')`), 8000, hash);
};
const postaCalls = () => p.ev(`window.__urls.filter(u => u.startsWith('/api/posta'))`);

test('startApp({pages}) a login(): izolovaná kopie jen s jádrem a vybranými stránkami, token pod klíčem jádra', { skip }, async () => {
  assert.equal(TOKEN_KEY, 'moje.token');
  assert.equal(await p.ev(`sessionStorage.getItem(${JSON.stringify(TOKEN_KEY)})`), token);
  const nav = await p.ev(`[...document.querySelectorAll('#nav [data-page]')].map(a => a.dataset.page).sort()`);
  assert.deepEqual(nav, ['bezmodulu', 'dnes', 'nastaveni', 'posta', 'test']);
});

test('modul chybí: odznak ani stránka se serveru neptají a stránka to vysvětlí', { skip }, async () => {
  await sleep(400);
  assert.equal(await p.ev('window.__badge ?? 0'), 0, 'odznak stránky bez modulu se nevolá');
  assert.deepEqual(await postaCalls(), [], 'Pošta bez modulu se na nic neptá');
  assert.equal(await p.ev(`[...document.querySelectorAll('#nav [data-page="bezmodulu"] .nav-n')].every(x => x.hidden)`), true);
  await go('#/bezmodulu');
  assert.match(await p.text('#main .page-unavailable'), /Část Bez modulu na serveru chybí.*Ostatní části aplikace fungují/);
  assert.equal(await p.ev('window.__render ?? 0'), 0, 'render se nespustí');
  assert.equal(await p.ev(`document.querySelector('#main .page-unavailable a.btn')?.getAttribute('href')`), '#/dnes');
  await go('#/posta');
  assert.match(await p.text('#main .page-unavailable'), /Část Pošta na serveru chybí/);
  assert.deepEqual(await postaCalls(), []);
  assert.equal(await p.text('#page-title'), 'Pošta', 'nadpis stránky zůstává');
});

test('Dnes: Přehledy a Domácnost mají vlastní ikonu a zdroj; rychlá akce jen s funkčním cílem', { skip }, async () => {
  await go('#/dnes');
  await p.wait('.dn-item[data-id="h1"]');
  const r = await p.ev(`['p1', 'h1'].map(id => { const li = document.querySelector('.dn-item[data-id="' + id + '"]'); return [li.querySelector('.dn-i svg').getAttribute('class'), li.querySelector('.sr').textContent]; })`);
  assert.deepEqual(r, [['icon icon-prehledy', ' (Přehledy)'], ['icon icon-domacnost', ' (Domácnost)']]);
  assert.equal(await p.ev(`document.body.textContent.includes('Zapsat bez modulu')`), false, 'rychlá akce na stránku bez modulu se neukáže');
});

test('modul se nespustil: stránka to řekne a nic nevolá', { skip }, async () => {
  await mode('selhal', '#/bezmodulu');
  await p.wait('#main .page-unavailable');
  assert.match(await p.text('#main .page-unavailable'), /Část Bez modulu se na serveru nespustila.*protokolu FinTermu na Umbrelu/);
  await sleep(300);
  assert.deepEqual(await p.ev('[window.__render ?? 0, window.__badge ?? 0]'), [0, 0]);
});

test('starší server bez /api/moduly (404): vše se bere jako zavedené, bez oznámení a chyb', { skip }, async () => {
  await mode('404', '#/bezmodulu');
  await p.wait('#bez-obsah');
  await until(() => p.ev('(window.__badge ?? 0) > 0'), 3000, 'odznak');
  await until(async () => (await postaCalls()).includes('/api/posta/pocet'), 3000, 'odznak Pošty');
  await until(() => p.ev(`document.querySelector('#nav [data-page="posta"] .nav-n')?.textContent === '2'`), 3000, 'číslo u Pošty');
  assert.equal(await p.ev(`document.querySelector('#nav [data-page="bezmodulu"] .nav-n').textContent`), '7');
  assert.equal(await p.count('#toasts .toast'), 0, 'chybějící trasa se uživateli nehlásí');
  await go('#/dnes');
  await p.waitText('#main', 'Zapsat bez modulu');
});

test('modul zavedený: stránka i odznak normálně, Pošta bez modulu dál vysvětlí stav', { skip }, async () => {
  await mode('ok', '#/bezmodulu');
  await p.wait('#bez-obsah');
  await until(() => p.ev(`document.querySelector('#nav [data-page="bezmodulu"] .nav-n')?.textContent === '7'`), 3000, 'odznak');
  await go('#/posta');
  assert.match(await p.text('#main .page-unavailable'), /Pošta na serveru chybí/);
  assert.deepEqual(await postaCalls(), []);
});

test('skutečný server: /api/moduly zná zavedené moduly a stránka bez modulu nic nežádá', { skip }, async t => {
  const r = await fetch(`http://127.0.0.1:${a.port}/api/moduly`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 404) { t.skip('server zatím trasu GET /api/moduly nemá (dělá ji jádro serveru)'); return; }
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.modules.some(m => m.name === 'test' && m.ok === true), JSON.stringify(j));
  const q = await b.page();
  await q.size(1440, 900);
  await q.goto(a.url);
  await q.ev(`sessionStorage.setItem(${JSON.stringify(TOKEN_KEY)}, ${JSON.stringify(token)}); true`);
  await q.goto(`${a.url}?server=1#/posta`, `!!document.querySelector('#main .page-unavailable')`);
  await sleep(500);
  assert.deepEqual(q.errors, []);
  assert.deepEqual(q.logs.filter(l => !/Cross-Origin-Opener-Policy/.test(l)), [], 'žádná 404 do konzole');
  await q.close();
});

test('Nastavení na skutečném serveru: části chybějících modulů se neukážou a nic nežádají (bez 404 v konzoli)', { skip }, async () => {
  const q = await b.page();
  try {
    await q.size(1440, 900);
    await q.goto(a.url);
    await q.ev(`sessionStorage.setItem(${JSON.stringify(TOKEN_KEY)}, ${JSON.stringify(token)}); true`);
    // Upozornění jsou část jádra, ale stav ranních přehledů a FinTerm patří modulu Přehledy (ten tu není)
    await q.goto(`${a.url}?nastaveni=1#/nastaveni/upozorneni`, `!!document.querySelector('#main .set-body > *')`);
    await sleep(400);
    const shown = await q.ev(`[...new Set([...document.querySelectorAll('a[href^="#/nastaveni/"]')].map(x => x.getAttribute('href').split('/')[2]))].sort()`);
    assert.deepEqual(shown, ['o-aplikaci', 'upozorneni', 'zabezpeceni', 'zalohy']);
    assert.doesNotMatch(await q.text('#main'), /Pohyb portfolia z FinTermu/);
    // přímý odkaz na část bez modulu: vysvětlení místo dotazu na server
    await q.ev(`location.hash = '#/nastaveni/posta'; true`);
    await until(() => q.ev(`!!document.querySelector('#main .page-unavailable')`), 5000, 'vysvětlení');
    assert.match(await q.text('#main .page-unavailable'), /Část Pošta na serveru chybí.*Ostatní nastavení funguje/);
    assert.equal(await q.ev(`document.querySelector('#main .page-unavailable a.btn')?.getAttribute('href')`), '#/nastaveni');
    // UUI-6: titulek, záložky i oznámení pro čtečku patří zobrazené části (dřív hlásily první část, Zabezpečení)
    assert.equal(await q.ev('document.title'), 'Pošta – Nastavení – Moje');
    assert.deepEqual(await q.ev(`[...document.querySelectorAll('#main .page-tabs .tab.active, #main .page-tabs [aria-current=page]')].map(t => t.textContent.trim())`), [], 'žádná záložka není aktivní');
    assert.equal(await q.ev(`[...document.querySelectorAll('#main .page-tabs .tab')].some(t => t.textContent.includes('Pošta'))`), false, 'chybějící část nemá záložku');
    await until(async () => (await q.text('#live')) === 'Pošta – Nastavení', 2000, 'oznámení pro čtečku');
    await sleep(300);
    assert.deepEqual(q.errors, []);
    assert.deepEqual(q.logs.filter(l => !/Cross-Origin-Opener-Policy/.test(l)), [], 'žádná 404 do konzole');
  } finally { await q.close(); }
});

test('/api/moduly neodpovídá: po odemčení je hned vidět nadpis stránky a indikátor načítání, ne prázdná plocha (UUI-3)', { skip }, async () => {
  const q = await b.page();
  try {
    await q.size(1440, 900);
    // dotaz na seznam modulů visí, dokud ho kostra po 5 s nezruší
    await q.S('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{const real=window.fetch.bind(window);window.fetch=(u,o)=>String(u).split('?')[0]==='/api/moduly'?new Promise((_,rej)=>o?.signal?.addEventListener('abort',()=>rej(o.signal.reason))):real(u,o);})();` });
    await q.goto(a.url);
    await q.ev(`sessionStorage.setItem(${JSON.stringify(TOKEN_KEY)}, ${JSON.stringify(token)}); true`);
    await q.goto(`${a.url}?visi=1#/test`, `!!document.querySelector('#nav')`);
    const t0 = Date.now();
    await until(() => q.ev(`!!document.querySelector('#main #page-title') && !!document.querySelector('#main .loading')`), 2000, 'nadpis a indikátor načítání');
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(await q.text('#main #page-title'), 'Test');
    // po vypršení limitu se stránka vykreslí (vše se bere jako zavedené)
    await until(() => q.ev(`!!document.querySelector('#main .page-b') && !document.querySelector('#main .loading') && document.querySelector('#main section.page')?.getAttribute('aria-busy') !== 'true'`), 9000, 'stránka po limitu');
    assert.deepEqual(q.errors, []);
  } finally { await q.close(); }
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.logs.filter(l => !/Cross-Origin-Opener-Policy/.test(l)), []);
});
