// Rozvržení prvků jádra na 360 a 1440 px v bezhlavém Edge/Chrome: řádek s prvkem vpravo a dlouhou adresou, třídy kalendáře,
// oznámení mimo akce hlavičky a zavírací tlačítko okna, úryvky v hledání (zvýraznění, dlouhý text, čtečky), sbalitelný blok.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login } from './app.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
// stránka jádra s akcemi v hlavičce (jako Kalendář nebo Úkoly) a prázdným místem pro prvky
const JADRO_PAGE = `import { h, mount } from '../core/dom.js';
import { button } from '../core/ui.js';
import { registerPage } from '../core/router.js';
registerPage({ id: 'jadro', label: 'Jádro', icon: 'star', group: 'prehled', module: null, render(root, { header }) {
  header.actions(button('Export', { icon: 'download' }), button('Nová položka', { kind: 'primary', icon: 'plus' }));
  mount(root, h('div#jadro-box'));
} });
`;
const LONG_URL = 'https://www.example.com/velmi/dlouha/cesta/bez/jedine/mezery/a-jeste-delsi-nazev-souboru-ktery-nema-konec-2026-12-22.pdf';
const LONG_WORD = 'Nejneobhospodařovávatelnějšímipomůckamiprovšechnydomácnosti';
let a, b, p;

before(async () => {
  if (skip) return;
  a = await startApp({ pages: [], addPages: { 'jadro-stranka.js': JADRO_PAGE } });
  b = await startBrowser();
  p = await b.page();
  await p.fake({ '/api/moduly': { json: { modules: [{ name: 'test', ok: true }] } } });
  await p.size(1440, 900);
  await login(a, p, { hash: '#/jadro', ready: '#jadro-box' });
});
after(async () => { await b?.stop(); await a?.stop(); });

const run = js => p.ev(`(async()=>{const ui=await import('/js/core/ui.js'),dom=await import('/js/core/dom.js');const h=dom.h;const box=document.getElementById('jadro-box');${js}})()`);
const SIZES = [[360, 740, true], [1440, 900, false]];
async function size(w, hgt, touch) {
  await p.size(w, hgt);
  await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  await sleep(120);
}
const overflow = () => p.ev(`(()=>{const d=document.documentElement,m=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:m.scrollWidth-m.clientWidth}})()`);
/** Překrývají se obdélníky dvou prvků (s tolerancí 0,5 px)? */
const OVERLAP = `(a,b)=>{const r=a.getBoundingClientRect(),s=b.getBoundingClientRect();return r.left<s.right-.5&&s.left<r.right-.5&&r.top<s.bottom-.5&&s.top<r.bottom-.5}`;

test('řádek s prvkem vpravo, dlouhou adresou a dlouhým slovem se na 360 px vejde', { skip }, async () => {
  for (const [w, hgt, touch] of SIZES) {
    await size(w, hgt, touch);
    await run(`box.replaceChildren(ui.card('Odkazy', {}, ui.list([1, 2], i => ui.row({ title: i === 1 ? ${JSON.stringify(LONG_WORD)} : 'Smlouva', sub: ui.extLink(${JSON.stringify(LONG_URL)}, ${JSON.stringify(LONG_URL)}), meta: '1 850 Kč', icon: 'link', end: ui.button('Odebrat', { size: 'sm' }) })))); return true`);
    await sleep(80);
    assert.deepEqual(await overflow(), { doc: 0, main: 0 }, `${w} px: nic do strany`);
    const r = await p.ev(`(()=>{const b=document.querySelector('#jadro-box .line-e .btn').getBoundingClientRect(),c=document.querySelector('#jadro-box .card').getBoundingClientRect();return {btn:b.right<=c.right+.5&&b.width>0,inCard:[...document.querySelectorAll('#jadro-box .line-wrap')].every(l=>l.getBoundingClientRect().right<=c.right+.5)}})()`);
    assert.deepEqual(r, { btn: true, inCard: true }, `${w} px: tlačítko vpravo zůstává v kartě`);
    if (touch) assert.deepEqual(await p.ev(SMALL_TARGETS), [], `${w} px: dotykové cíle`);
  }
});

test('kalendář: mřížka měsíce 7 sloupců, týden vedle sebe na počítači a pod sebou na telefonu, barvy ze sady', { skip }, async () => {
  for (const [w, hgt, touch] of SIZES) {
    await size(w, hgt, touch);
    await run(`
      const wd = ['Po', 'Út', 'St', 'Čt', 'Pá', 'So', 'Ne'].map(x => h('div.cal-wd', { 'aria-hidden': 'true' }, x));
      const cells = Array.from({ length: 35 }, (_, i) => h('button.cal-cell', { type: 'button', class: i < 2 ? 'is-out' : null, 'aria-pressed': String(i === 10), 'aria-label': 'Den ' + (i + 1) },
        h('span.cal-num', { class: i === 10 ? 'is-today' : null }, String(i + 1)),
        h('span.cal-label', { 'aria-hidden': 'true' }, h('span.cal-dot', { class: ui.calClass('amber') }), ' 9:00 Porada týmu s velmi dlouhým názvem'),
        h('span.cal-label.is-more', { 'aria-hidden': 'true' }, '+ 2 další'),
        h('span.cal-dots', { 'aria-hidden': 'true' }, h('span.cal-dot', { class: ui.calClass('c3') }))));
      const days = Array.from({ length: 7 }, (_, d) => h('section.cal-day', h('h3.cal-day-h', 'Pondělí 21. 12.'), h('div.cal-stack',
        h('button.cal-item', { type: 'button', class: ui.calClass(d % 2 ? 'c3' : 'accent') }, h('span.cal-item-w', h('span.cal-dot'), '14:00–15:00'), h('span.cal-item-t', 'Porada ' + ${JSON.stringify(LONG_WORD)})),
        h('p.cal-none', 'Nic'))));
      box.replaceChildren(h('h2.cal-title', 'Prosinec 2026'), h('div.cal-grid', wd, cells), h('div.cal-week', days));
      return true;
    `);
    await sleep(80);
    const r = await p.ev(`(()=>{
      const grid = document.querySelector('.cal-grid'), week = document.querySelector('.cal-week');
      const cols = el => getComputedStyle(el).gridTemplateColumns.split(' ').length;
      const cell = document.querySelectorAll('.cal-cell')[10].getBoundingClientRect();
      const days = [...document.querySelectorAll('.cal-day')].map(d => d.getBoundingClientRect());
      const item = document.querySelectorAll('.cal-item');
      return { grid: cols(grid), week: getComputedStyle(week).display === 'grid' ? cols(week) : getComputedStyle(week).flexDirection,
        stacked: days[1].top >= days[0].bottom, side: Math.abs(days[1].top - days[0].top) < 1,
        cell: [Math.round(cell.width), Math.round(cell.height)], sel: getComputedStyle(document.querySelectorAll('.cal-cell')[10]).borderTopColor,
        bar: [getComputedStyle(item[0]).borderLeftColor, getComputedStyle(item[1]).borderLeftColor], dot: getComputedStyle(document.querySelector('.cal-label .cal-dot')).backgroundColor,
        today: getComputedStyle(document.querySelector('.cal-num.is-today')).backgroundColor, out: getComputedStyle(document.querySelector('.cal-cell.is-out')).backgroundColor,
        ellipsis: getComputedStyle(document.querySelector('.cal-label')).textOverflow };
    })()`);
    assert.equal(r.grid, 7, `${w} px: měsíc má 7 sloupců`);
    if (w < 761) { assert.equal(r.week, 'column'); assert.ok(r.stacked, 'dny týdne pod sebou'); } else { assert.equal(r.week, 7); assert.ok(r.side, 'dny týdne vedle sebe'); }
    assert.ok(r.cell[0] >= 40 && r.cell[1] >= 40, `${w} px: buňka dne ${r.cell}`);
    if (w >= 761) assert.ok(r.cell[1] >= 90, 'na počítači vysoká buňka se štítky');
    assert.equal(r.sel, 'rgb(107, 147, 255)', 'vybraný den má rámeček --accent2');
    assert.deepEqual(r.bar, ['rgb(107, 147, 255)', 'rgb(25, 158, 112)'], 'barevný pruh položky z třídy cal-*');
    assert.equal(r.dot, 'rgb(240, 169, 46)');
    assert.equal(r.today, 'rgb(41, 98, 255)');
    assert.equal(r.out, 'rgba(0, 0, 0, 0)');
    assert.equal(r.ellipsis, 'ellipsis');
    assert.deepEqual(await overflow(), { doc: 0, main: 0 }, `${w} px: nic do strany`);
    if (touch) assert.deepEqual(await p.ev(SMALL_TARGETS), [], `${w} px: dotykové cíle`);
  }
});

test('oznámení nepřekrývají akce v hlavičce stránky ani zavírací tlačítko a tlačítka okna; čtečky je dostanou', { skip }, async () => {
  for (const [w, hgt, touch] of [[1440, 900, false], [1024, 768, true], [768, 1024, true], [360, 740, true]]) {
    await size(w, hgt, touch);
    await run(`box.replaceChildren(); document.getElementById('toasts').replaceChildren(); return true`);
    await p.wait('#main .page-a .btn');
    const page = await run(`
      ui.toast('Uloženo', 'good');
      ui.toast('Záznam se nepodařilo uložit, protože se mezitím změnil v jiném okně. Zkuste to znovu.', 'bad');
      await new Promise(r => setTimeout(r, 50));
      const over = ${OVERLAP};
      const toasts = [...document.querySelectorAll('#toasts .toast')];
      return { hit: toasts.some(t => [...document.querySelectorAll('#main .page-a .btn, #main .page-t, #topbar button, #topbar a')].some(b => over(t, b))),
        roles: toasts.map(t => t.getAttribute('role')), region: [document.getElementById('toasts').getAttribute('role'), document.getElementById('toasts').getAttribute('aria-label')],
        visible: toasts.every(t => { const r = t.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; }) };
    `);
    assert.equal(page.hit, false, `${w} px: oznámení zakrývá hlavičku stránky`);
    assert.deepEqual(page.roles, ['status', 'alert']);
    assert.deepEqual(page.region, ['region', 'Oznámení']);
    assert.equal(page.visible, true, `${w} px: oznámení celé na obrazovce`);

    // nabídka karty u pravého dolního okraje (otevřená těsně nad spodním okrajem) zůstane volná
    const menu = await run(`
      document.getElementById('toasts').replaceChildren();
      const items = [{ label: 'Roztřídit ručně', onclick() {} }, { label: 'Upravit text', onclick() {} }, null, { label: 'Přesunout do koše', danger: true, onclick() {} }];
      box.replaceChildren(h('div.jadro-mezera'), ui.card('Poznámka', { actions: [ui.menu(items, { label: 'Akce s poznámkou' })] }, h('p', 'Text poznámky')));
      // karta tak nízko, aby nabídka končila u spodního okraje okna
      const card = box.querySelector('.card'), trig = card.querySelector('.menu > .btn');
      box.querySelector('.jadro-mezera').style.setProperty('height', Math.max(0, innerHeight - trig.getBoundingClientRect().bottom - 200 + document.getElementById('main').scrollTop) + 'px');
      document.getElementById('main').scrollTop = document.getElementById('main').scrollHeight;
      trig.click();
      ui.toast('Poznámka je uložená.', 'good');
      ui.toast('Záznam se nepodařilo uložit, protože se mezitím změnil v jiném okně. Zkuste to znovu.', 'bad');
      await new Promise(r => setTimeout(r, 80));
      const over = ${OVERLAP};
      const its = [...document.querySelectorAll('.menu-pop:not([hidden]) [role=menuitem]')];
      // každá položka nabídky jde kliknout: v jejím středu je ona sama, ne oznámení
      const top = i => { const r = i.getBoundingClientRect(); return i.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
      const out = { n: its.length, low: Math.round(innerHeight - its.at(-1).getBoundingClientRect().bottom), hit: !its.every(top) };
      trig.click();
      box.replaceChildren();
      document.getElementById('toasts').replaceChildren();
      return out;
    `);
    assert.equal(menu.n, 3);
    assert.ok(menu.low < 260, `${w} px: nabídka je u spodního okraje (${menu.low} px)`);
    assert.equal(menu.hit, false, `${w} px: oznámení zakrývá položky otevřené nabídky`);

    // vysoké okno: oznámení mimo okno (zavírací tlačítko, nadpis, tlačítka dole)
    const dlg = await run(`
      document.getElementById('toasts').replaceChildren();
      const m = ui.modal('Dlouhé okno s formulářem', h('div', Array.from({ length: 60 }, (_, i) => h('p', 'Řádek ' + (i + 1)))), { actions: [ui.button('Zrušit'), ui.button('Uložit', { kind: 'primary' })] });
      await new Promise(r => setTimeout(r, 80));
      ui.toast('Uloženo', 'good');
      ui.toast('Záznam se nepodařilo uložit, protože se mezitím změnil v jiném okně. Zkuste to znovu.', 'bad');
      await new Promise(r => setTimeout(r, 50));
      const over = ${OVERLAP};
      const dlgBox = m.el, close = m.el.querySelector('.modal-h .btn-icon');
      const toasts = [...document.querySelectorAll('#toasts .toast')];
      const c = close.getBoundingClientRect();
      const out = { close: toasts.some(t => over(t, close)), foot: toasts.some(t => [...m.el.querySelectorAll('.modal-f .btn')].some(b => over(t, b))), any: toasts.some(t => over(t, dlgBox)),
        top: close.contains(document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2)) };
      m.close();
      document.getElementById('toasts').replaceChildren();
      return out;
    `);
    assert.deepEqual(dlg, { close: false, foot: false, any: false, top: true }, `${w} px: oznámení přes okno`);
  }
});

test('kontrola návrhu na stránce: oznámení nezakryje tlačítka přilepené spodní lišty', { skip }, async () => {
  // regrese: lišta review (.rv-foot) je na počítači a tabletu přilepená dole a vpravo má Uložit, tedy přesně pod oznámeními
  for (const [w, hgt, touch] of [[1440, 900, false], [1024, 768, true]]) {
    await size(w, hgt, touch);
    const r = await run(`
      document.getElementById('toasts').replaceChildren();
      const fields = Array.from({ length: 30 }, (_, i) => ({ name: 'f' + i, label: 'Údaj ' + (i + 1), value: 'hodnota ' + (i + 1) }));
      box.replaceChildren(ui.review({ title: 'Návrh ke kontrole', source: 'Originál', fields, onSubmit() {}, onReject() {} }));
      document.getElementById('main').scrollTop = 200;
      ui.toast('V originálu se tento údaj nepodařilo najít.', 'warn');
      ui.toast('Záznam se nepodařilo uložit, protože se mezitím změnil v jiném okně. Zkuste to znovu.', 'bad');
      await new Promise(r => setTimeout(r, 80));
      const over = ${OVERLAP};
      const foot = box.querySelector('.rv-foot'), btns = [...foot.querySelectorAll('.rv-btns button')];
      const out = { lower: foot.getBoundingClientRect().bottom > innerHeight / 2, n: btns.length,
        hit: [...document.querySelectorAll('#toasts .toast')].some(t => btns.some(b => over(t, b))),
        free: btns.every(b => { const q = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2)); }) };
      document.getElementById('toasts').replaceChildren();
      box.replaceChildren();
      return out;
    `);
    assert.deepEqual(r, { lower: true, n: 2, hit: false, free: true }, `${w} px`);
  }
});

test('hledání: úryvek i název se zvýrazněním, neseřazené a neplatné značky, dlouhý text na 360 px, role pro čtečky', { skip }, async () => {
  const text = `…dříve uvedená částka a pak Zálohová faktura za elektřinu od dodavatele Elektrárny Příklad, podrobnosti na ${LONG_URL} a ještě dlouhý dovětek bez konce`;
  const at = s => [text.indexOf(s), text.indexOf(s) + s.length];
  const items = [
    // značky schválně v obráceném pořadí
    { title: 'Faktura za elektřinu prosinec', titleMarks: [[0, 7]], snippet: { text, marks: [at('elektřinu'), at('faktura')] }, date: '2026-12-01', kind: 'dokument', link: '#/jadro' },
    { title: 'Bez zvýraznění', snippet: 'prostý text', link: '#/jadro' },
    { title: 'Neplatné značky', snippet: { text: 'abc', marks: [[2, 1], [0, 99], 'x', [1, 2]] }, link: '#/jadro' },
    { title: 'Cizí odkaz se nevykreslí', link: 'https://example.com/' },
  ];
  await p.ev(`(()=>{const real=window.fetch;window.__realFetch=real;window.fetch=(u,o)=>String(u).startsWith('/api/hledat')?Promise.resolve(new Response(${JSON.stringify(JSON.stringify({ items }))},{status:200,headers:{'Content-Type':'application/json'}})):real(u,o);return true})()`);
  for (const [w, hgt, touch] of SIZES) {
    await size(w, hgt, touch);
    await p.click('.search-btn');
    await p.wait('.search-in');
    // pole dostane fokus až v dalším snímku; fill do něj klikne a teprve pak píše
    await p.fill('.search-in', 'faktura');
    await p.wait('#search-res li:nth-child(3)');
    const r = await p.ev(`(()=>{
      const li = [...document.querySelectorAll('#search-res li')];
      const s = li[0].querySelector('.sr-s'), lh = parseFloat(getComputedStyle(s).lineHeight);
      const input = document.querySelector('.search-in'), list = document.getElementById('search-res');
      return { count: li.length, titleMarks: [...li[0].querySelectorAll('.sr-t mark.hl')].map(m => m.textContent), marks: [...s.querySelectorAll('mark.hl')].map(m => m.textContent),
        full: s.textContent, plain: li[1].querySelector('.sr-s').textContent, bad: [li[2].querySelector('.sr-s').textContent, [...li[2].querySelectorAll('mark')].map(m => m.textContent)],
        lines: Math.round(s.getBoundingClientRect().height / lh), roles: [input.getAttribute('role'), input.getAttribute('aria-controls'), list.getAttribute('role'), li.every(x => x.getAttribute('role') === 'option')],
        selected: li.map(x => x.getAttribute('aria-selected')), active: input.getAttribute('aria-activedescendant'),
        fits: li.every(x => { const b = x.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth + .5; }), body: (b => b.scrollWidth - b.clientWidth)(document.querySelector('.modal-b')) };
    })()`);
    assert.equal(r.count, 3, 'jen výsledky s odkazem uvnitř aplikace');
    assert.deepEqual(r.marks, ['faktura', 'elektřinu'], 'obě shody i z neseřazených značek');
    assert.deepEqual(r.titleMarks, ['Faktura'], 'shoda v názvu (titleMarks z /api/hledat)');
    assert.equal(r.full, text, 'čtečka dostane celý úryvek');
    assert.equal(r.plain, 'prostý text');
    assert.deepEqual(r.bad, ['abc', ['b']], 'neplatné značky se vynechají, text zůstane celý');
    assert.ok(r.lines <= 2, `${w} px: úryvek nejvýš na dva řádky (${r.lines})`);
    assert.deepEqual(r.roles, ['combobox', 'search-res', 'listbox', true]);
    assert.deepEqual(r.selected, ['true', 'false', 'false']);
    assert.equal(r.active, 'sr-0');
    assert.equal(r.fits, true, `${w} px: výsledky se vejdou`);
    assert.equal(r.body, 0, `${w} px: okno hledání se neposouvá do strany`);
    await p.key('ArrowDown');
    assert.equal(await p.ev(`document.querySelector('.search-in').getAttribute('aria-activedescendant')`), 'sr-1');
    if (touch) assert.deepEqual(await p.ev(SMALL_TARGETS), [], `${w} px: dotykové cíle`);
    await p.key('Escape');
    await p.gone('.search-in');
  }
  await p.ev(`window.fetch = window.__realFetch; true`);
});

test('sbalitelný blok: dotykový cíl aspoň 40 px na telefonu, šipka se otočí', { skip }, async () => {
  await size(360, 740, true);
  await run(`box.replaceChildren(ui.collapse('Jak se počítá obvyklé rozpětí ' + ${JSON.stringify(LONG_WORD)}, h('p', 'Medián posledních 30 dní.')), ui.collapse('Krátké', 'x')); return true`);
  const r = await p.ev(`(()=>{const s=[...document.querySelectorAll('#jadro-box summary')].map(x=>x.getBoundingClientRect());return s.map(b=>[Math.round(b.width)>=40,Math.round(b.height)>=40])})()`);
  assert.deepEqual(r, [[true, true], [true, true]]);
  assert.deepEqual(await p.ev(SMALL_TARGETS), []);
  assert.deepEqual(await overflow(), { doc: 0, main: 0 });
  await p.click('#jadro-box summary');
  await sleep(250);
  assert.notEqual(await p.ev(`getComputedStyle(document.querySelector('#jadro-box summary .icon')).transform`), 'none');
  await size(1440, 900, false);
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.logs.filter(l => !/Cross-Origin-Opener-Policy/.test(l)), []);
});
