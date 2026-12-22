// Úkoly, Poznámky a Nastavení → Upozornění v bezhlavém Edge/Chrome – regrese z revize: dlouhý název bez mezer
// na 360 px stránku nepřetáhne, příznaky z návrhu AI se do deníku zapíšou jen přijaté.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import ukoly from '../../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import poznamky from '../../../finterm-terminal/hooks/moje/lib/mod/poznamky.js';
import prehledy from '../../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const LONG = 'https://example.com/velmidlouhaadresabezmezerktera/sepridalazemailu/fakturace/2026/12/podklad-c-123456789';
const ai = { on: false, answer: null };
const diary = [];

/** Náhrada modulů ai a zdraví: návrh zapisuje jako skutečný modul ai, deník si jen pamatuje. */
const fakes = {
  name: 'nahrady',
  init(ctx) {
    ctx.api.ai = {
      enabled: () => ai.on,
      async note(id) {
        await ctx.col('notes').patch(id, { ai: { status: ai.answer ? 'hotovo' : 'ceka', at: new Date(ctx.clock()).toISOString(), model: 'test', error: null, unsure: [], ...(ai.answer ?? {}) } });
        return { ok: true };
      },
    };
    ctx.api.zdravi = { addDiary: async entry => { diary.push(entry); return { id: 'denik-1' }; } };
  },
};

let a, b, p;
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
const field = name => `#main .field[data-name="${name}"]`;

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [ukoly, poznamky, prehledy, fakes] });
  const r = await fetch(`http://127.0.0.1:${a.port}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(r.status, 200);
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await p.goto(a.url, `!!document.querySelector('.lock-card input[type=password]')`);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 10_000);
});
after(async () => { await b?.stop(); await a?.stop(); });

test('360 px: úkol a termín s dlouhým názvem bez mezer stránku vodorovně nepřetáhnou, tlačítka zůstanou na obrazovce', { skip }, async () => {
  await api('post', '/tasks', { title: LONG, due: today(), done: false, note: `Podklady: ${LONG}` });
  await api('post', '/terminy', { title: LONG, date: addDays(today(), 5), kind: 'jine' });
  await p.size(360, 740);
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const bad = [];
  for (const pg of ['ukoly', 'ukoly/terminy']) {
    await goto(`#/${pg}`);
    const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');
      const out=[...document.querySelectorAll('#main .line-e button')].filter(x=>x.getBoundingClientRect().right>innerWidth+0.5).length;
      return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth,out}})()`);
    if (m.doc > 0 || m.main > 0 || m.out > 0) bad.push(`#/${pg} ${JSON.stringify(m)}`);
    // text názvu zůstal celý a zalomení řeší CSS jádra (overflow-wrap), ne vložené prvky <wbr>
    assert.equal(await p.ev(`document.querySelectorAll('#main wbr').length`), 0, `bez <wbr> na #/${pg}`);
    assert.ok(await p.ev(`[...document.querySelectorAll('#main .line-t')].some(x=>x.textContent===${JSON.stringify(LONG)})`), `celý název na #/${pg}`);
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900);
  assert.deepEqual(bad, []);
  assert.deepEqual(p.errors, []);
});

test('návrh zápisu do deníku: příznaky jsou vidět, zapíšou se jen ponechané a přijaté', { skip }, async () => {
  ai.on = true;
  ai.answer = { kind: 'denik', title: 'Bolest hlavy', due: null, symptoms: [{ name: 'bolest hlavy', severity: 4 }, { name: 'nevolnost', severity: 2 }] };
  await goto('#/ukoly/poznamky');
  await p.fill('#main .field[data-name="text"] textarea', 'Odpoledne bolela hlava a bylo mi trochu špatně.');
  await p.clickText('Uložit poznámku', '#main');
  await p.waitText('#main', 'Návrh AI: Zápis do deníku');
  await p.clickText('Zkontrolovat a potvrdit', '#main');
  await p.wait('#modal-root .review');
  assert.equal(await p.ev(`[...document.querySelectorAll('#modal-root .rv-group legend')].filter(l=>l.textContent.startsWith('Příznak')).length`), 2, 'dva příznaky ke kontrole');
  assert.match(await p.text('#modal-root .review'), /bolest hlavy[\s\S]*nevolnost/);
  // druhý příznak nezapisovat
  await p.ev(`(()=>{const c=document.querySelectorAll('#modal-root .rv-group .rv-inc input')[1];c.click();return c.checked})()`);
  await p.clickText('Potvrdit a zapsat', '#modal-root');
  await p.gone('#modal-root .modal');
  await until(() => diary.length === 1, 5000, 'zápis do deníku');
  assert.deepEqual(diary[0].symptoms, [{ name: 'bolest hlavy', severity: 4 }]);
  ai.on = false;
  ai.answer = null;
  assert.deepEqual(p.errors, []);
});
