// Přehledy a Nastavení → Upozornění v bezhlavém Edge/Chrome nad skutečným serverem: ranní souhrn bez připojených služeb,
// historie a detail týdenního přehledu, kanál webhook se zkušebním upozorněním, přepínač pohybu portfolia z FinTermu, podrobnosti
// s potvrzením heslem, 360 a 1440 px, zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import { fakeFetch } from '../helpers.js';
import ukoly from '../../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import prehledy, { FINTERM_URL } from '../../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const HOOK = 'http://hooks.example.com/moje';
let a, b, p, fetchImpl, fintermDown = false;

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const clearToasts = () => p.ev(`document.querySelectorAll('#toasts .toast').forEach(t=>t.remove());true`);
const goto = async hash => {
  await clearToasts();
  await p.ev(`import('/js/core/router.js').then(m=>{m.go(${JSON.stringify(hash)});return true})`);
  await until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 8000, hash);
  await sleep(60);
};
const api = (method, path, body) => p.ev(`import('/js/core/api.js').then(m=>m.api.${method}(${JSON.stringify(path)}${body ? `, ${JSON.stringify(body)}` : ''}))`);
const hooks = () => fetchImpl.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.body).message);
const shot = async (name, scrollTo) => {
  if (!process.env.SHOTS) return;
  if (scrollTo) await p.ev(`document.querySelector(${JSON.stringify(scrollTo)}).scrollIntoView({block:'center'});true`);
  fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), await p.shot());
};
const field = name => `#main .field[data-name="${name}"]`;

before(async () => {
  if (skip) return;
  fetchImpl = fakeFetch(url => (url === FINTERM_URL ? fintermDown ? new Response('{}', { status: 403 }) : { value: null, dayPct: 0.8234, currency: 'CZK', asOf: new Date().toISOString() } : { ok: true }));
  a = await startApp({ modules: [ukoly, prehledy], fetchImpl, propustka: true });
  const r = await fetch(`http://127.0.0.1:${a.port}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(r.status, 200);
  const { ctx } = a.app;
  // ukázková data: úkoly a jeden uložený týdenní přehled (jen data z ops)
  await ctx.col('tasks').putMany([
    { title: 'Vyzvednout balík', due: today(), done: false, priority: 2, repeat: null, doneAt: null, source: null },
    { title: 'Koupit stromek', due: addDays(today(), 2), done: false, priority: 2, repeat: null, doneAt: null, source: null },
  ]);
  await ctx.col('reports').put({
    id: `tyden-${addDays(today(), -2)}`, type: 'tyden', from: addDays(today(), -8), to: addDays(today(), -2), seenAt: null, notifiedAt: null,
    tasks: { done: 2, doneTitles: ['Uklidit sklep', 'Zaplatit nájem'], open: 2, overdue: 0, next: [{ title: 'Koupit stromek', due: addDays(today(), 2) }] },
    deadlines: { done: 0, overdue: 0, next: [{ title: 'Osobní termín', date: addDays(today(), 3), kind: 'zdravi' }] },
  });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await p.goto(a.url, `!!document.querySelector('.lock-card input[type=password]')`);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 10_000);
});
after(async () => { await b?.stop(); await a?.stop(); });

test('Přehledy bez připojených služeb: ranní souhrn s vysvětlením, historie a detail týdne', { skip }, async () => {
  assert.ok(await p.ev(`[...document.querySelectorAll('#nav a')].some(x=>x.getAttribute('href')==='#/prehledy')`), 'Přehledy jsou v navigaci');
  await goto('#/prehledy');
  const text = await p.text('#main .page-b');
  assert.match(text, /Úkoly na dnes\s*1/);
  assert.match(text, /Portfolio dnes\s*\+0,8\s%/, 'pohyb portfolia je zapnutý bez jakéhokoli nastavování');
  assert.match(text, /Text upozornění: Dnes: 1 úkol, 1 termín do týdne|Text upozornění: Dnes: 1 úkol/);
  assert.match(text, /Ranní upozornění je vypnuté/);
  assert.match(text, /nový/);
  assert.doesNotMatch(text, /Poslat teď do telefonu/, 'bez kanálu se nic posílat nenabízí');

  await p.clickText('Týden', '#main .list');
  await until(() => p.ev(`location.hash.startsWith('#/prehledy/tyden-')`), 5000, 'detail');
  await p.waitText('#main', 'Co se splnilo');
  const detail = await p.text('#main');
  assert.match(detail, /Týdenní přehled/);
  assert.match(detail, /Uklidit sklep/);
  assert.match(detail, /Osobní termín/);
  assert.match(detail, /Až budou v aplikaci data z hodinek nebo telefonu/);
  assert.match(detail, /Po importu výpisu z banky/);
  await goto('#/prehledy');
  assert.doesNotMatch(await p.text('#main .list'), /nový/, 'otevřený přehled už není nový');

  await goto('#/prehledy/nahled?typ=tyden');
  assert.match(await p.text('#main .page-h'), /Posledních 7 dní/);
  assert.match(await p.text('#main .page-h'), /neukládá se/);
  assert.deepEqual(p.errors, []);
});

test('Nastavení → Upozornění: webhook, zkušební upozornění, ranní přehled a pohyb portfolia z FinTermu', { skip }, async () => {
  await goto('#/nastaveni/upozorneni');
  assert.match(await p.text('#main'), /Kam posílat upozornění/);
  await p.click(`${field('channel')} input[value="webhook"]`);
  await p.wait(`${field('webhookUrl')} input:not([hidden])`);
  await p.fill(`${field('webhookUrl')} input`, 'ftp://spatne');
  await p.clickText('Uložit', `#main .card:first-of-type`);
  await p.waitText(`${field('webhookUrl')}`, 'http');
  await p.fill(`${field('webhookUrl')} input`, HOOK);
  await p.ev(`(()=>{for(const n of ['quietFrom','quietTo']){const e=document.querySelector('#main .field[data-name="'+n+'"] input');e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));}return true})()`);
  await p.clickText('Uložit', `#main .card:first-of-type`);
  await until(async () => (await api('get', '/nastaveni')).notify.channel === 'webhook', 5000, 'uložený kanál');
  await sleep(200);
  await clearToasts();
  await p.clickText('Poslat zkušební upozornění', '#main');
  await p.waitText('#toasts', 'Zkušební upozornění odešlo');
  assert.match(hooks().at(-1), /Zkušební upozornění/);

  // ranní přehled zapnout
  await p.click(`${field('briefEnabled')} input`);
  await p.wait(`${field('briefTime')}:not([hidden])`);
  const overview = `#main .card:nth-of-type(2)`;
  await p.clickText('Uložit', overview);
  await until(async () => (await api('get', '/nastaveni')).brief.enabled === true, 5000, 'ranní přehled zapnutý');

  // pohyb portfolia: jediný přepínač (výchozí zapnuto, uloží se hned) a zkouška; žádný klíč ani adresa
  const card = '#main .card:nth-of-type(3)';
  const box = `${field('finterm')} input`;
  assert.match(await p.text(card), /Pohyb portfolia z FinTermu.*Ukazovat v ranním přehledu denní pohyb portfolia/);
  assert.equal(await p.ev(`document.querySelectorAll('${card} input').length`), 1);
  assert.doesNotMatch(await p.text(card), /klíč/i);
  assert.equal(await p.ev(`document.querySelector(${JSON.stringify(box)}).checked`), true);
  await shot('nastaveni-finterm-1440', card);
  await clearToasts();
  await p.clickText('Vyzkoušet spojení', card);
  await p.waitText('#toasts', 'Spojení funguje. Portfolio dnes +0,82');
  const call = fetchImpl.calls.find(c => c.url === FINTERM_URL);
  assert.match(call.headers['X-Finterm-Klic'], /^.{32,}$/, 'klíč si obě části odvodí samy');
  assert.equal(await p.ev(`document.documentElement.outerHTML.includes(${JSON.stringify(call.headers['X-Finterm-Klic'])})`), false, 'klíč není ve stránce');
  await clearToasts();
  await p.click(box);
  await until(async () => (await api('get', '/nastaveni')).prehledy.finterm === false, 5000, 'vypnuto');
  await p.waitText('#toasts', 'se v ranním přehledu neukáže');
  await clearToasts();
  await p.clickText('Vyzkoušet spojení', card);
  await p.waitText('#toasts', 'Pohyb portfolia je vypnutý');
  await clearToasts();
  await p.click(box);
  await until(async () => (await api('get', '/nastaveni')).prehledy.finterm === true, 5000, 'zapnuto');

  // Přehledy pak ukážou procento a nabídnou poslání do telefonu
  await goto('#/prehledy');
  await p.waitText('#main', 'Portfolio dnes');
  assert.match(await p.text('#main'), /\+0,8\s%/);
  await clearToasts();
  await p.clickText('Poslat teď do telefonu', '#main');
  await p.waitText('#toasts', 'Ranní přehled je odeslaný');
  assert.match(hooks().at(-1), /^Dnes: .*Portfolio \+0,8 %\.$/);
  assert.doesNotMatch(hooks().at(-1), /balík|stromek/, 'v upozornění nejsou názvy');
  assert.deepEqual(p.errors, []);
});

test('podrobnosti v upozorněních zeslabují ochranu: zapnutí chce heslo', { skip }, async () => {
  await goto('#/nastaveni/upozorneni');
  await p.click(`${field('channel')} input[value="ntfy"]`);
  await p.wait(`${field('ntfyUrl')}:not([hidden])`);
  assert.match(await p.ev(`document.querySelector('#main .field[data-name="ntfyTopic"] input').value`), /^moje-[a-z0-9]{12}$/, 'navržené náhodné téma');
  await p.fill(`${field('ntfyUrl')} input`, 'http://100.64.0.10:8090');
  await p.click(`${field('details')} input`);
  await p.clickText('Uložit', '#main .card:first-of-type');
  await p.wait('#modal-root .modal input[type=password]');
  assert.match(await p.text('#modal-root'), /heslem/i);
  await p.fill('#modal-root .modal input[type=password]', PASSWORD);
  await p.key('Enter');
  await until(async () => (await api('get', '/nastaveni')).notify.details === true, 8000, 'podrobnosti zapnuté');
  assert.deepEqual(p.errors, []);
});

test('FinTerm neodpovídá podle očekávání: varování u přepínače, karta se vejde na telefon', { skip }, async () => {
  fintermDown = true;
  await goto('#/nastaveni/upozorneni');
  const card = '#main .card:nth-of-type(3)';
  await clearToasts();
  await p.clickText('Vyzkoušet spojení', card);
  await p.waitText('#toasts', 'Restartujte FinTerm v Umbrelu');
  await clearToasts();
  await p.size(390, 844);
  await goto('#/dnes');
  await goto('#/nastaveni/upozorneni');
  await shot('nastaveni-finterm-390', card);
  assert.equal(await p.ev(`(()=>{const c=document.querySelector('${card}');return c.scrollWidth-c.clientWidth})()`), 0);
  await p.size(1440, 900);
  fintermDown = false;
});

test('rozvržení 360 a 1440 px a zamčení', { skip }, async () => {
  const pages = ['prehledy', `prehledy/tyden-${addDays(today(), -2)}`, 'prehledy/nahled?typ=mesic', 'nastaveni/upozorneni'];
  const bad = [], small = [];
  for (const [w, hgt, touch] of [[360, 740, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    for (const pg of pages) {
      await goto(`#/${pg}`);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0) bad.push(`${w}px #/${pg} ${JSON.stringify(m)}`);
      if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px #/${pg}: ${s}`);
    }
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900);
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);

  await goto(`#/prehledy/tyden-${addDays(today(), -2)}`);
  assert.match(await p.text('#main'), /Uklidit sklep/);
  await p.ev(`import('/js/core/lock.js').then(m=>m.lockNow()).then(()=>true)`);
  await p.wait('.lock-card input[type=password]');
  assert.equal(await p.ev(`document.body.textContent.includes('Uklidit sklep')`), false);
  assert.deepEqual(p.errors, []);
});
