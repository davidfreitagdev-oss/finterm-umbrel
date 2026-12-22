// The page in a headless Edge/Chrome (temporary profile, no internet) on http://umbrel.test:<port>, i.e. not a secure context,
// as on a home server. Skipped when no browser is installed (BROWSER_BIN points to one). SHOTS=<dir> saves screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, startBrowser, browserBin, raw, J, until, sleep } from './helpers.mjs';
import { createApp } from '../hooks/moje/server.js';

const skip = browserBin() ? false : 'no Chromium-based browser found (set BROWSER_BIN)';
let s, b, p, U, moje;
// stands for the part Moje on its own port: any path answers with a page, so the address the switch leads to can be read
const SEED = 'sample-seed-for-the-tests-only-0123456789';
const fakeMoje = () => new Promise(ok => {
  const srv = http.createServer((q, r) => {
    const probe = q.url === '/healthz';
    r.writeHead(200, { 'Content-Type': probe ? 'application/json' : 'text/html; charset=utf-8' });
    r.end(probe ? '{"ok":true,"app":"finterm-moje","version":"1.6.0"}' : '<!DOCTYPE html><title>Moje</title><h1 id="moje">Moje</h1>');
  });
  srv.listen(0, '127.0.0.1', () => ok({ port: srv.address().port, stop: () => new Promise(d => { srv.closeAllConnections(); srv.close(d); }) }));
});
const withMoje = port => ({ MOJE_URL: `http://127.0.0.1:${port}`, FINTERM_SEED: SEED });
const online = x => until(async () => (await (await fetch(x.base + '/api/status')).json()).apps.moje?.online, 8000, 'Moje detected');
const TAILNET = 'umbrel.tail0000.ts.net'; // Moje answers only on such a name or a private address
const MOJE_READY = `!!document.querySelector('h1#moje')`;
const toasts = () => p.ev(`[...document.querySelectorAll('#toasts .toast')].map(t=>t.textContent).join('|')`);
const READY = `document.readyState==='complete' && !!document.querySelector('.page.active')`;
const PAGES = ['market', 'stock', 'calendar', 'news', 'analytics', 'crypto', 'portfolio', 'tools'];
const XSS = '<img src=x onerror="window.__xss=1">';
const FORMULA = "=cmd|' /C calc'!A0";
const A = (id, date, type, symbol, qty, price, fee, currency, account = '') => ({ id, source: 'manual', date, type, symbol, qty, price, fee, currency, account, comment: '' });
const PF = { bench: '^GSPC', activities: [
  A('c1', '2022-01-10', 'BUY', 'CEZ.PR', 10, 900, 0, 'CZK', 'Broker <b>A</b>'), A('c2', '2026-02-10', 'SELL', 'CEZ.PR', 5, 1100, 0, 'CZK', 'Broker <b>A</b>'),
  A('t1', '2025-01-06', 'BUY', 'TAXT', 20, 100, 1, 'USD', FORMULA), A('t2', '2026-03-02', 'SELL', 'TAXT', 10, 150, 1, 'USD', FORMULA),
  A('u1', '2024-01-05', 'BUY', 'CG:uniswap', 100, 5, 0, 'USD'), A('u2', '2026-04-01', 'SELL', 'CG:uniswap', 50, 8, 0, 'USD'),
  A('d1', '2026-05-05', 'DIVIDEND', 'TAXT', 1, 50, 7.5, 'USD', FORMULA), A('x1', '2023-12-20', 'BUY', 'XYZ.PR', 5, 100, 0, 'CZK'), A('x2', '2026-01-05', 'BUY', XSS, 1, 10, 0, 'CZK'),
  // a Czech interest (state guessed from the Prague listing) and a crypto yield: shown apart from the filing sum
  A('i1', '2026-06-30', 'INTEREST', 'CEZ.PR', 1, 1200, 0, 'CZK', 'Broker <b>A</b>'), A('k1', '2026-07-01', 'DIVIDEND', 'CG:uniswap', 1, 20, 0, 'USD'),
] };
const shot = async name => { if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, name + '.png'), Buffer.from((await p.S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })).data, 'base64')); };
const overflow = () => p.ev(`(()=>{const m=document.querySelector('#main'),t=document.querySelector('#topbar'),d=document.documentElement;return {main:m.scrollWidth-m.clientWidth,top:t.scrollWidth-t.clientWidth,doc:d.scrollWidth-d.clientWidth}})()`);

before(async () => {
  if (skip) return;
  moje = await fakeMoje();
  s = await startServer(withMoje(moje.port));
  assert.equal((await raw(s.port, 'PUT', '/api/state/portfolio', { headers: J, body: JSON.stringify(PF) })).status, 200); // before a PIN exists
  await online(s);
  b = await startBrowser(`MAP umbrel.test 127.0.0.1, MAP ${TAILNET} 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`);
  p = await b.page();
  U = `http://umbrel.test:${s.port}/`;
});
after(async () => { await b?.stop(); await s?.stop(); await moje?.stop(); });

test('switch Finance | Moje: shown, links to #moje, fits from 320 to 1920 px', { skip }, async () => {
  for (const [w, h] of [[1920, 1080], [1440, 900], [1100, 800], [761, 800], [760, 800], [412, 800], [375, 700], [320, 640]]) {
    await p.size(w, h);
    await p.goto(U + '#market', READY);
    await until(() => p.ev(`!document.querySelector('#appsw').hidden`), 5000, 'switch ' + w);
    const m = await p.ev(`(()=>{const r=q=>document.querySelector(q).getBoundingClientRect(),sw=r('#appsw'),cmd=r('#cmdwrap');return {sw:[sw.x,sw.width,sw.height],cmd:[cmd.x,cmd.width],href:document.querySelector('#appsw a').href,cur:document.querySelector('#appsw [aria-current]').textContent,has:document.body.classList.contains('has-moje')}})()`);
    assert.equal(m.href, `${U}#moje`, w);
    assert.equal(m.cur, 'Finance');
    assert.ok(m.has);
    assert.ok(m.sw[1] > 60 && m.sw[2] > 20, `switch visible at ${w}: ${JSON.stringify(m)}`);
    assert.ok(m.sw[0] + m.sw[1] <= m.cmd[0] + 0.5, `switch left of the command line at ${w}`);
    assert.ok(m.cmd[1] >= 80, `command line usable at ${w}: ${m.cmd[1]}`);
    const o = await overflow();
    assert.equal(o.top, 0, `top bar overflow at ${w}`); assert.equal(o.doc, 0, `page overflow at ${w}`);
    if (w === 1440 || w === 412) await shot('switch-' + w);
  }
});

test('switch: a click takes a ticket and goes to Moje over http; Back returns to FinTerm', { skip }, async () => {
  await p.size(1440, 900);
  await p.goto(U + '#news', READY);
  await until(() => p.ev(`!document.querySelector('#appsw').hidden`), 5000, 'switch');
  await p.click('#appsw a');
  await until(() => p.ev(MOJE_READY), 8000, 'Moje opened');
  const href = await p.ev('location.href');
  const m = new RegExp(`^http://umbrel\\.test:${moje.port}/#vstup=(v1\\.\\d{13}\\.[\\w-]{22}\\.[\\w-]{43})$`).exec(href);
  assert.ok(m, 'address of Moje: ' + href.replace(/vstup=.*/, 'vstup=…'));
  assert.ok(!s.log().includes(m[1]), 'the ticket is not in the log');
  await p.ev('history.back()');
  await until(() => p.ev(READY + ` && location.hash==='#news'`), 8000, 'back in FinTerm');
});

test('switch: FinTerm opened with #moje (new tab, bookmark, button in Moje) goes to Moje once, without a trap for Back', { skip }, async () => {
  await p.goto('about:blank');
  await p.S('Page.navigate', { url: U + '?bookmark=1#moje' });
  await until(() => p.ev(MOJE_READY), 10000, 'Moje opened');
  assert.match(await p.ev('location.hash'), /^#vstup=v1\./);
  await p.ev('history.back()');
  await until(() => p.ev(READY + ` && location.search==='?bookmark=1'`), 10000, 'back in FinTerm');
  await sleep(1200);
  assert.match(await p.ev('location.href'), new RegExp(`:${s.port}/\\?bookmark=1(#market)?$`), 'FinTerm stays');
  // an open FinTerm: the hash typed into the address
  await p.goto(U + '?open=1#crypto', READY);
  await p.ev(`location.hash='#moje';true`);
  await until(() => p.ev(MOJE_READY), 8000, 'Moje opened');
});

test('switch: the whole way with the real Moje: one click opens it, its address without a ticket does not', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finterm-moje-'));
  const app = await createApp({ dataDir: dir, env: { FINTERM_SEED: SEED }, log: () => {}, modules: [], kdf: { N: 16384, r: 8, p: 1 } });
  let x, q;
  try {
    const { port } = await app.start(0, '127.0.0.1');
    x = await startServer(withMoje(port));
    await online(x);
    q = await b.page();
    await q.size(390, 844);
    const card = text => until(() => q.ev(`(document.querySelector('.lock-card')?.textContent||'').includes(${JSON.stringify(text)})`), 10000, text);
    await q.goto(`http://${TAILNET}:${port}/`, `!!document.querySelector('.lock-card')`);
    await card('Otevřete Moje přes FinTerm');
    assert.equal(await q.ev(`document.querySelector('.lock-card a').href`), `http://${TAILNET}:8420/#moje`);
    await q.goto(`http://${TAILNET}:${x.port}/`, READY);
    await until(() => q.ev(`!document.querySelector('#appsw').hidden`), 5000, 'switch');
    await q.click('#appsw a');
    await card('Vítejte v části Moje');
    assert.equal(await q.ev('location.href'), `http://${TAILNET}:${port}/`, 'no ticket left in the address');
    assert.ok(!(await q.S('Page.getNavigationHistory')).entries.some(e => e.url.includes('vstup=')), 'nor in the history');
    assert.deepEqual(q.errors, []);
  } finally { await x?.stop(); await app.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('switch: Moje not running is grey with an explanation, refusals are explained in Czech', { skip }, async () => {
  const q = await b.page();
  const main = p;
  try {
    // answers of the server replaced in the page
    await q.S('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{const real=window.fetch.bind(window);window.__moje={online:false};window.__tickets=0;window.fetch=async(u,o)=>{
      if(String(u)==='api/moje/vstup'){window.__tickets++;const r=window.__answer;if(r instanceof Error||!r)throw new TypeError('Failed to fetch');return new Response(JSON.stringify(r[1]),{status:r[0]})}
      const r=await real(u,o);if(String(u)!=='api/status')return r;const j=await r.json();j.apps={moje:{port:8421,version:null,...window.__moje}};return new Response(JSON.stringify(j))}})()` });
    p = q;
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      await q.size(w, h);
      await q.goto(U + `?off=${w}#market`, READY);
      await until(() => q.ev(`!!document.querySelector('#appsw a.off')`), 8000, 'grey switch');
      assert.match(await q.ev(`document.querySelector('#appsw a').title`), /neběží.*FinTerm funguje dál/);
      await q.click('#appsw a');
      await until(async () => (await toasts()).includes('Část Moje teď neběží.'), 5000, 'explanation');
      assert.equal(await q.ev('window.__tickets'), 0);
      await sleep(300);
      await shot('switch-off-' + w);
    }
    // the explanation offers to try anyway
    await q.ev(`window.__answer=[503,{error:'Část Moje tu není zapnutá',code:'VYPNUTO'}];true`);
    await q.click('[data-moje-force]');
    await until(async () => (await toasts()).includes('nedostal od Umbrelu tajný klíč'), 5000, 'no key');
    for (const [answer, text] of [
      [`[403,{error:'Část Moje se otevírá jen z FinTermu otevřeného přes Umbrel',code:'ZDROJ'}]`, 'jen z FinTermu otevřeného přes Umbrel.'],
      [`[403,{error:'x',code:'ORIGIN'}]`, 'Obnovte stránku'],
      [`[404,{error:'Not found'}]`, 'starší verzi'],
      ['null', 'vypršelo přihlášení do Umbrelu'],
    ]) {
      await q.ev(`document.querySelectorAll('#toasts .toast').forEach(t=>t.remove());window.__moje.online=true;window.__answer=${answer};true`);
      await q.click('#appsw a');
      await until(async () => (await toasts()).includes(text), 5000, text);
      assert.match(await toasts(), /Moje se nepodařilo otevřít\./);
      assert.equal(await q.ev('location.hash'), '#market');
    }
    await shot('switch-refused-390');
    assert.deepEqual(q.errors, []);
  } finally { p = main; }
});

test('switch: the address of Moje is http on its port for IPv6, https and an address without a port', { skip }, async () => {
  await p.goto(U + '?url=1#market', READY);
  const url = (hostname, port) => p.ev(`new Function('location', 'return ({' + Apps.url.toString() + '}).url(' + ${JSON.stringify(JSON.stringify(port))} + ')')({ hostname: ${JSON.stringify(hostname)}, protocol: 'https:' })`);
  assert.equal(await url('100.64.0.5', 8421), 'http://100.64.0.5:8421/');
  assert.equal(await url('[fd7a:115c::5]', 8421), 'http://[fd7a:115c::5]:8421/');
  assert.equal(await url('fd7a:115c::5', 8421), 'http://[fd7a:115c::5]:8421/');
  assert.equal(await url('umbrel.local', '9000'), 'http://umbrel.local:9000/');
  for (const bad of [null, 0, 70000, 'x', '1/@example']) assert.equal(await url('umbrel.local', bad), 'http://umbrel.local:8421/', String(bad));
});

test('switch: no layout shift of the top bar after a reload', { skip }, async () => {
  await p.size(1440, 900);
  // another URL than the one open: a real load of the document, not a same-document jump to a hash; the switch comes from
  // the last answer kept in localStorage
  await p.goto(U + '?reload=1#market', READY);
  assert.equal(await p.ev('performance.getEntriesByType("navigation")[0].type'), 'navigate');
  await sleep(800);
  const cls = await p.ev(`new Promise(ok=>{let v=0;new PerformanceObserver(l=>{for(const e of l.getEntries())for(const s of e.sources||[])if(s.node&&s.node.closest&&s.node.closest('#topbar'))v+=e.value}).observe({type:'layout-shift',buffered:true});setTimeout(()=>ok(v),300)})`);
  assert.equal(cls, 0);
});

test('every page and portfolio tab at 1440 and 375: no overflow, no errors', { skip }, async () => {
  await p.size(1440, 900);
  await p.goto(U + '#market', READY);
  const res = {};
  for (const w of [1440, 375]) {
    await p.size(w, w > 700 ? 900 : 740);
    for (const pg of PAGES.filter(x => x !== 'portfolio')) {
      await p.ev(`location.hash='#${pg}'`);
      await until(() => p.ev(`document.querySelector('#page-${pg}').classList.contains('active')`), 5000, pg);
      await sleep(300);
      res[`${w} ${pg}`] = (await overflow()).main;
    }
  }
  // the portfolio: the PIN is set up by real typing, then every tab
  await p.size(1440, 900);
  await p.ev(`location.hash='#portfolio'`);
  await until(() => p.ev(`!!document.querySelector('#pf-pin-form [data-pin="again"]')`), 5000, 'PIN setup form');
  for (const k of ['pin', 'again']) { await p.click(`#pf-pin-form [data-pin="${k}"]`); await p.type('2580'); }
  await p.key('Enter');
  await until(() => p.ev(`!!document.querySelector('[data-g="pf"].tabs .tab.active')`), 8000, 'portfolio');
  const tabs = await p.ev(`[...document.querySelectorAll('[data-g="pf"].tabs .tab')].map(x=>x.dataset.t)`);
  assert.ok(tabs.includes('tax'));
  for (const w of [1440, 375]) {
    await p.size(w, w > 700 ? 900 : 740);
    for (const t of tabs) {
      await p.ev(`location.hash='#portfolio/${t}'`);
      if (t === 'tax') await until(() => p.ev(`!!document.querySelector('#tax-body .tax-ctl')`), 30000, 'tax report');
      await sleep(t === 'tax' ? 300 : 700);
      await p.ev(`document.querySelectorAll('#modal-root .ov').forEach(o=>o._m&&!o.querySelector('[data-x="ok"]')&&o._m.close())`);
      res[`${w} portfolio/${t}`] = (await overflow()).main;
      if (t === 'tax') await shot('tax-' + w);
    }
  }
  const bad = Object.entries(res).filter(([, v]) => v > 0);
  assert.deepEqual(bad, [], JSON.stringify(res));
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.consoleErrors, []);
});

test('Daně: notice, reasons "k ověření", risks, escaped foreign text', { skip }, async () => {
  await p.size(1440, 900);
  await p.ev(`location.hash='#portfolio/tax'`);
  await until(() => p.ev(`!!document.querySelector('#tax-body .tax-ctl')`), 30000, 'tax report');
  // the longer notice at the first opening, until it is confirmed
  await until(() => p.ev(`!!document.querySelector('#modal-root [data-x="ok"]')`), 5000, 'notice');
  assert.match(await p.ev(`document.querySelector('#modal-root .modal-b').textContent`), /Za správnost přiznání odpovídáte vy\. Pravidla: stav k 21\. 12\. 2026, rok \d{4}\./);
  await p.click('#modal-root [data-x="ok"]');
  assert.equal(await p.ev(`L().taxAck`), 1);
  await p.click('#tax-body [data-tax="year"] button[data-v="2026"]');
  await until(() => p.ev(`Pages.portfolio.tax && Pages.portfolio.tax.year === 2026 && !document.querySelector('#tax-st .loading')`), 30000, 'year 2026');
  const txt = await p.ev(`document.querySelector('#tax-body').textContent`); // textContent: headers are upper-cased by CSS
  for (const t of ['Prodeje po dávkách (FIFO)', 'Časový test – držené dávky', 'Dividendy a úroky 2026', 'Výklady a rizika', 'Orientační výpočet podle pravidel pro daný rok.', 'k ověření', 'Kryptoaktivum mimo BTC a ETH', 'Sražená daň není zadaná', 'Do 30 dnů',
    'Úroky z Česka (srážka 15 % u zdroje', 'Úrok z Česka (vklad u banky, dluhopis) se daní srážkou', 'Navíc výnosy kryptoaktiv, v součtu nejsou', 'Výnos z kryptoaktiva (staking, airdrop, lending)'])
    assert.ok(txt.includes(t), 'missing: ' + t);
  const dv = await p.ev(`(()=>{const r=Pages.portfolio.tax;return {cz:r.dividends.interestCz,other:r.filing.other,inc:r.filing.income}})()`);
  assert.equal(dv.cz, 1200); assert.ok(dv.other > 0);
  const risks = await p.ev(`document.querySelectorAll('#tax-body .tax-list li').length`);
  assert.ok(risks >= (await p.ev(`Pages.portfolio.tax.risks.length`)));
  assert.equal(await p.ev(`window.__xss`), undefined);
  assert.ok(txt.includes(XSS) && txt.includes('Broker <b>A</b>'), 'foreign text shown as text');
  // XYZ.PR bought on 20. 12. 2023 (settlement ≈ 22. 12.): exempt from 23. 12. 2026, counted by the date of the report
  const x = await p.ev(`(()=>{const r=Pages.portfolio.tax,o=r.open.find(o=>o.symbol==='XYZ.PR');return {today:r.today,o,s:r.openBySymbol.find(o=>o.symbol==='XYZ.PR')}})()`);
  assert.equal(x.o.exemptFrom, '2026-12-23');
  assert.equal(x.s.exempt, x.today >= x.o.exemptFrom ? 5 : 0);
  if (x.today < x.o.exemptFrom && x.o.days <= 30) assert.equal(x.s.d30, 5);
});

test('small selects (tax pairing, benchmark): the text is not clipped at 1440 and 390', { skip }, async () => {
  const room = sel => p.ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}),c=getComputedStyle(e);return (e.clientHeight-parseFloat(c.paddingTop)-parseFloat(c.paddingBottom))/parseFloat(c.fontSize)})()`);
  for (const w of [1440, 390]) {
    await p.size(w, w > 700 ? 900 : 844);
    await p.ev(`location.hash='#portfolio/tax'`);
    await until(() => p.ev(`!!document.querySelector('#tax-body [data-tax="scope"]')`), 30000, 'tax controls');
    await p.ev(`document.querySelector('#tax-body [data-tax="scope"]').scrollIntoView({block:'center'})`);
    assert.ok(await room('#tax-body [data-tax="scope"]') >= 1.2, `tax select at ${w}: ${await room('#tax-body [data-tax="scope"]')}`);
    await shot('tax-select-' + w);
  }
  await p.size(1440, 900);
  await p.ev(`location.hash='#portfolio/overview'`);
  await until(() => p.ev(`(document.querySelector('#pf-bench')?.clientHeight ?? 0) > 0`), 8000, 'benchmark select');
  assert.ok(await room('#pf-bench') >= 1.2, `benchmark select: ${await room('#pf-bench')}`);
  await p.ev(`location.hash='#portfolio/tax'`);
});

test('Daně: CSV export is safe against formulas', { skip }, async () => {
  await p.ev(`window.__dl=null; window.downloadFile=(n,c,t)=>{window.__dl={n,c,t}}`);
  await p.click('#tax-body [data-tax="csv"]');
  const dl = await until(() => p.ev('window.__dl'), 3000, 'csv');
  assert.match(dl.n, /^finterm-dane-2026-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.equal(dl.c[0], '﻿');
  const lines = dl.c.slice(1).split('\r\n');
  assert.ok(lines.some(l => l.includes(",'=cmd|' /C calc'!A0,")), 'formula neutralised');
  assert.ok(!lines.some(l => /(^|,)\s*"?[=+@]/.test(l)), 'no cell starts a formula');
  assert.ok(lines.some(l => l.startsWith('Výklady a rizika')));
  for (const [v, out] of [[' =1+1', "' =1+1"], ['\t=1', "'\t=1"], ['@SUM(A1)', "'@SUM(A1)"], ['-5', '-5'], ['+3,5', '"+3,5"'], [-2.5, '-2.5'], ['-x', "'-x"]])
    assert.equal(await p.ev(`csvCell(${JSON.stringify(v)})`), out, JSON.stringify(v));
});

test('Daně: settings for a title are saved with the portfolio', { skip }, async () => {
  await p.click(`#tax-body [data-tax-edit="div"]`);
  await until(() => p.ev(`!!document.querySelector('#modal-root [data-e="country"]')`), 3000, 'edit dialog');
  await p.ev(`(()=>{const m=document.querySelector('#modal-root .modal:last-child')||document;document.querySelector('#modal-root [data-e="country"]').value='US';document.querySelector('#modal-root [data-e="wd"]').value='7,5'})()`);
  await p.click('#modal-root [data-e="save"]');
  await until(() => p.ev(`(()=>{const r=Pages.portfolio.tax;const d=r&&r.dividends.rows[0];return d&&d.countryUser&&d.whSet})()`), 15000, 'saved');
  const st = await (await raw(s.port, 'GET', '/api/state/portfolio', { headers: { cookie: await p.ev('document.cookie') } })).text;
  assert.ok(st.length > 0);
  const d = await p.ev(`Pages.portfolio.tax.dividends.rows[0]`);
  assert.equal(d.whCur, 7.5); assert.equal(d.country, 'US');
});

test('Settings: no key for Moje to copy, the two parts agree on it themselves', { skip }, async () => {
  await p.ev(`openSettings('data')`);
  await until(() => p.ev(`!!document.querySelector('#st-pin [data-pc="save"]')`), 5000, 'data settings');
  assert.doesNotMatch(await p.ev(`document.querySelector('#modal-root').textContent`), /Klíč pro|aplikac[ei] Moje/);
  await p.ev(`closeTopModal()`);
});

test('lock: the tax page is behind the PIN', { skip }, async () => {
  await p.ev(`location.hash='#portfolio/tax'`);
  await p.ev(`Pin.lock()`);
  await until(() => p.ev(`!!document.querySelector('#pf-pin-form') && !document.querySelector('#tax-body')`), 5000, 'locked');
  assert.equal(await p.ev(`Pages.portfolio.tax`), null);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.consoleErrors.filter(e => !/^$/.test(e)), []);
});
