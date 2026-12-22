// Prvky jádra rozhraní v bezhlavém Edge/Chrome: formulář s poli pojmenovanými jako jeho metody, štítky při psaní po znacích,
// návrhy a dynamické volby, kontrola návrhu (pole „value“ ve skupině, návrh bez AI), fmt.withRel, graf s osobním normálem,
// sbalitelný blok a barvy kalendáře. Izolovaná kopie public/ jen s jádrem; přihlášení přes API (login z app.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import { startApp, login } from './app.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
// prázdná stránka jádra pro skládání prvků; module:null = nepotřebuje serverový modul
const JADRO_PAGE = `import { h, mount } from '../core/dom.js';
import { registerPage } from '../core/router.js';
registerPage({ id: 'jadro', label: 'Jádro', icon: 'star', group: 'prehled', module: null, render: root => mount(root, h('div#jadro-box')) });
`;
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

/** Kód ve stránce s ui, dom a fmt po ruce; box = prázdné místo na stránce Jádro. */
const run = js => p.ev(`(async()=>{const ui=await import('/js/core/ui.js'),dom=await import('/js/core/dom.js'),F=await import('/js/core/fmt.js');const box=document.getElementById('jadro-box');${js}})()`);
const fresh = async () => {
  await run(`ui.forgetUnsaved(document); box.replaceChildren(); return true`).catch(() => {});
  await p.ev(`location.hash='#/jadro'`);
  await p.wait('#jadro-box');
};

test('formulář: pole value, set, dirty, markSaved, setErrors a submit nespadnou a API je ve formApi', { skip }, async () => {
  const r = await run(`
    const names = ['value', 'set', 'dirty', 'markSaved', 'setErrors', 'submit'];
    const f = ui.form([...names.map(n => ({ name: n, label: 'Pole ' + n })), { name: 'title', label: 'Název', required: true }], { value: 'a', set: 'b' }, {
      id: 'kolize', onSubmit: async (v, el, api) => { window.__sub = { v, el: el === f, api: typeof api?.markSaved }; },
    });
    box.replaceChildren(f);
    const api = ui.formApi(f);
    const out = { api: !!api, value: api.value(), fieldShadows: f.value instanceof HTMLInputElement, dirty: api.dirty };
    // obyčejný formulář má metody i přímo na prvku (zpětná kompatibilita)
    const g = ui.form([{ name: 'a', label: 'A' }], { a: 'x' });
    out.legacy = [typeof g.value, typeof g.set, typeof g.markSaved, typeof g.setErrors, typeof g.submit, typeof g.setOptions, g.dirty, g.value().a];
    try { ui.form([{ name: 'append', label: 'Připojit' }]); out.reserved = null; } catch (e) { out.reserved = e.message; }
    out.empty = ui.formApi(document.body);
    return out;
  `);
  assert.equal(r.api, true);
  assert.deepEqual(r.value, { value: 'a', set: 'b', dirty: null, markSaved: null, setErrors: null, submit: null, title: null });
  assert.equal(r.fieldShadows, true, 'form.value je pole formuláře, API je mimo prvek');
  assert.equal(r.dirty, false);
  assert.deepEqual(r.legacy, ['function', 'function', 'function', 'function', 'function', 'function', false, 'x']);
  assert.match(r.reserved, /„append“.*Pojmenujte ho jinak/);
  assert.equal(r.empty, null);

  // rozepsání se pozná i bez vlastnosti dirty na prvku; přechod jinam se zeptá a po „Zahodit změny“ projde bez chyby
  await p.click('#kolize input[name=dirty]');
  await p.type('rozepsáno');
  assert.deepEqual(await run(`return [ui.formApi(document.getElementById('kolize')).dirty, ui.hasUnsaved(box)]`), [true, true]);
  await p.ev(`location.hash='#/dnes'`);
  await p.waitText('.modal h2', 'Zahodit rozepsané?');
  await p.clickText('Zahodit změny', '.modal');
  await p.wait('.dn-main');
  assert.equal(await p.ev('location.hash'), '#/dnes');

  // chyby, uložení a odeslání přes API
  await p.ev(`location.hash='#/jadro'`);
  await p.wait('#jadro-box');
  const s = await run(`
    const f = ui.form([{ name: 'value', label: 'Hodnota', type: 'number' }, { name: 'title', label: 'Název', required: true }], {}, { id: 'kolize2', onSubmit: async (v, el, api) => { window.__sub = { v, el: el === f, api: typeof api.markSaved }; } });
    box.replaceChildren(f);
    const api = ui.formApi(f);
    api.setErrors({ value: 'Hodnota je mimo rozsah.' });
    const err = f.querySelector('[data-name=value] .field-err').textContent;
    api.set({ value: 12.5, title: 'Glukóza' });
    const afterSet = [api.dirty, f.querySelector('[data-name=value] .field-err').hidden];
    api.submit();
    await new Promise(r => setTimeout(r, 100));
    return { err, afterSet, sub: window.__sub, dirty: api.dirty };
  `);
  assert.equal(s.err, 'Hodnota je mimo rozsah.');
  assert.deepEqual(s.afterSet, [false, true]);
  assert.deepEqual(s.sub, { v: { value: 12.5, title: 'Glukóza' }, el: true, api: 'function' });
  assert.equal(s.dirty, false);
  await fresh();
});

test('formulář: štítek se při psaní po znacích nerozpadne, zapíše se až Enterem', { skip }, async () => {
  await run(`box.replaceChildren(ui.form([{ name: 'tags', label: 'Štítky', type: 'tags', options: ['ráno', 'večer'] }], {}, { id: 'stitky' })); return true`);
  await p.click('#stitky .tags-in');
  for (const ch of 'po jídle') await p.type(ch);
  const during = await run(`const f = document.getElementById('stitky'); return { tags: [...f.querySelectorAll('.tag')].map(t => t.firstChild.textContent), text: f.querySelector('.tags-in').value }`);
  assert.deepEqual(during.tags, [], 'žádný štítek z jednotlivých písmen');
  assert.equal(during.text, 'po jídle');
  assert.equal(await run(`return ui.hasUnsaved(box)`), true, 'rozepsaný štítek se počítá jako změna');
  await p.key('Enter');
  const done = await run(`const f = document.getElementById('stitky'); return { tags: [...f.querySelectorAll('.tag')].map(t => t.firstChild.textContent), value: ui.formApi(f).value(), list: [...f.querySelectorAll('datalist option')].map(o => o.value) }`);
  assert.deepEqual(done.tags, ['po jídle']);
  assert.deepEqual(done.value, { tags: ['po jídle'] });
  assert.deepEqual(done.list, ['ráno', 'večer'], 'návrhy štítků zůstávají');
  await fresh();
});

test('formulář: návrhy u textového pole a volby selectu podle jiného pole i ze serveru', { skip }, async () => {
  const r = await run(`
    const f = ui.form([
      { name: 'city', label: 'Město', suggest: ['Praha', { value: 'Brno', label: 'Brno (Morava)' }] },
      { name: 'kind', label: 'Druh', type: 'select', options: [{ value: 'ucet', label: 'Účet' }, { value: 'karta', label: 'Karta' }] },
      { name: 'acc', label: 'Odkud', type: 'select', options: v => (v.kind === 'karta' ? [{ value: 'k1', label: 'Karta 1' }] : [{ value: 'u1', label: 'Účet 1' }, { value: 'u2', label: 'Účet 2' }]) },
      { name: 'place', label: 'Místo', suggest: v => (v.city ? [v.city + ' – centrum'] : []) },
    ], { kind: 'ucet', acc: 'u2', city: 'Brno' }, { id: 'volby' });
    box.replaceChildren(f);
    const api = ui.formApi(f);
    const opts = n => [...f.querySelector('select[name=' + n + ']').options].map(o => o.value);
    const dl = n => { const i = f.querySelector('input[name=' + n + ']'); return [...i.list.options].map(o => o.value); };
    const out = { city: dl('city'), cityLabel: f.querySelector('input[name=city]').list.options[1].textContent, place: dl('place'), acc: opts('acc'), accValue: api.value().acc };
    const kind = f.querySelector('select[name=kind]');
    kind.value = 'karta';
    kind.dispatchEvent(new Event('change', { bubbles: true }));
    out.afterKind = { acc: opts('acc'), accValue: api.value().acc };
    api.set({ kind: 'karta', acc: 'k1', city: 'Ostrava' });
    out.afterSet = { acc: api.value().acc, place: dl('place'), dirty: api.dirty };
    api.setOptions('city', ['Plzeň']);
    out.server = dl('city');
    try { api.setOptions('neni', []); } catch (e) { out.unknown = e.message; }
    return out;
  `);
  assert.deepEqual(r.city, ['Praha', 'Brno']);
  assert.equal(r.cityLabel, 'Brno (Morava)');
  assert.deepEqual(r.place, ['Brno – centrum'], 'návrhy z funkce podle počátečních hodnot');
  assert.deepEqual(r.acc, ['', 'u1', 'u2']);
  assert.equal(r.accValue, 'u2');
  assert.deepEqual(r.afterKind, { acc: ['', 'k1'], accValue: null }, 'hodnota, která v nových volbách není, se zruší');
  assert.deepEqual(r.afterSet, { acc: 'k1', place: ['Ostrava – centrum'], dirty: false });
  assert.deepEqual(r.server, ['Plzeň']);
  assert.match(r.unknown, /„neni“/);
  await fresh();
});

test('kontrola návrhu: úprava pole „value“ ve skupině funguje; návrh bez AI nemá štítek AI', { skip }, async () => {
  await run(`
    const rv = ui.review({
      fields: [{ name: 'doctor', label: 'Lékař', value: 'MUDr. Příklad' }],
      groups: [{ name: 'labs', title: 'Glukóza', fields: [{ name: 'value', label: 'Hodnota', type: 'number', unit: 'mmol/l', value: 5.1 }] }],
      source: 'Glukóza 5,1 mmol/l', onSubmit: async v => { window.__rv = v; },
    });
    box.replaceChildren(rv);
    return true;
  `);
  await p.click('[aria-label="Upravit: Hodnota"]');
  await p.wait('div.rv-edit form input');
  await p.fill('div.rv-edit form input', '6,2');
  await p.clickText('Použít', 'div.rv-edit');
  await p.gone('div.rv-edit');
  await p.clickText('Potvrdit a uložit', '.review');
  await until(() => p.ev('!!window.__rv'), 3000, 'uložení návrhu');
  assert.deepEqual(await p.ev('window.__rv'), { doctor: 'MUDr. Příklad', labs: [{ value: 6.2 }] });

  const r = await run(`
    const one = ui.review({ proposal: { source: 'parser', label: 'z potvrzení rezervace', intro: 'Údaje jsme vyčetli z potvrzení rezervace. Zkontrolujte je.' }, fields: [{ name: 'from', label: 'Odlet', value: 'Praha' }], source: 'Odlet Praha' });
    const ai = ui.review({ fields: [{ name: 'from', label: 'Odlet', value: 'Praha' }], source: 'Odlet Praha' });
    const plain = ui.review({ proposal: { source: 'import' }, fields: [{ name: 'from', label: 'Odlet', value: 'Praha' }], source: 'Odlet Praha' });
    const info = el => ({ badges: [...el.querySelectorAll('.rv-top .badge')].map(b => [b.className, b.textContent]), intro: el.querySelector('.rv-intro').textContent, kind: el.dataset.proposal });
    return { one: info(one), ai: info(ai), plain: info(plain) };
  `);
  assert.deepEqual(r.one, { badges: [['badge tone-neutral', 'z potvrzení rezervace']], intro: 'Údaje jsme vyčetli z potvrzení rezervace. Zkontrolujte je.', kind: 'parser' });
  assert.deepEqual(r.ai.badges, [['badge tone-ai', 'návrh AI']]);
  assert.match(r.ai.intro, /^Údaje přečetla AI/);
  assert.deepEqual(r.plain.badges, [['badge tone-neutral', 'návrh']]);
  assert.doesNotMatch(r.plain.intro, /AI/);
  await fresh();
});

test('fmt.withRel: datum s relativním údajem, u vzdálených dnů jen datum', { skip }, async () => {
  const r = await run(`
    const t = F.dayKey(), soon = F.addDays(t, 3), far = F.addDays(t, 200);
    return { soon: F.fmt.withRel(soon), soonComma: F.fmt.withRel(soon, ', '), today: F.fmt.withRel(t), far: F.fmt.withRel(far), none: F.fmt.withRel(null),
      dates: { soon: F.fmt.date(soon), far: F.fmt.date(far), today: F.fmt.date(t) }, rel: F.fmt.rel(soon) };
  `);
  assert.equal(r.soon, `${r.dates.soon} · ${r.rel}`);
  assert.match(r.rel, /^za 3\sdny$/);
  assert.equal(r.soonComma, `${r.dates.soon}, ${r.rel}`);
  assert.equal(r.today, `${r.dates.today} · dnes`);
  assert.equal(r.far, r.dates.far, 'datum se nezdvojí');
  assert.equal(r.none, 'bez dat');
});

test('graf: osobní normál má vlastní název pásma i text u bodů mimo něj', { skip }, async () => {
  const r = await run(`
    const pts = [['2026-12-01', 58], ['2026-12-02', 61], ['2026-12-03', 74]];
    const own = ui.lineChart({ series: [{ name: 'Klidový tep', points: pts }], ref: { lo: 55, hi: 65, loLabel: 'obvyklé rozpětí', hiLabel: '', label: 'obvyklé rozpětí', outLabel: 'mimo obvyklé rozpětí' }, unit: 'tepů/min', label: 'Klidový tep' });
    const lab = ui.lineChart({ series: [{ name: 'Glukóza', points: pts }], ref: { lo: 55, hi: 65 }, label: 'Glukóza' });
    box.replaceChildren(own, lab);
    await new Promise(r => setTimeout(r, 150));
    const speak = async c => { c.querySelector('.chart-plot').focus(); await new Promise(r => setTimeout(r, 50)); return c.querySelector('[aria-live]').textContent; };
    return { own: await speak(own), lab: await speak(lab), ownLabel: own.querySelector('.chart-plot').getAttribute('aria-label'), labLabel: lab.querySelector('.chart-plot').getAttribute('aria-label'),
      data: [own.querySelector('details').className, own.querySelector('summary').textContent] };
  `);
  assert.match(r.own, /74\stepů\/min \(mimo obvyklé rozpětí\)/);
  assert.match(r.lab, /74 \(mimo referenční mez\)/, 'výchozí text zůstává');
  assert.match(r.ownLabel, /obvyklé rozpětí 55 až 65/);
  assert.match(r.labLabel, /referenční meze 55 až 65/);
  assert.deepEqual(r.data, ['chart-data collapse', 'Zobrazit data jako tabulku']);
  await fresh();
});

test('graf: fokus a šipky fungují i před prvním snímkem (H3: pod zátěží přišel fokus dřív než ResizeObserver)', { skip }, async () => {
  // Graf se dřív kreslil jen z ResizeObserveru (až v příštím snímku). Když snímek pod zátěží přišel později než fokus,
  // fokus nic neřekl a živá oblast zůstala prázdná. Tady fokus i klávesa přijdou ve stejné úloze jako vložení, bez čekání.
  const r = await run(`
    const pts = [['2026-12-01', 58], ['2026-12-02', 61], ['2026-12-03', 74]];
    const c = ui.lineChart({ series: [{ name: 'Klidový tep', points: pts }], ref: { lo: 55, hi: 65, label: 'obvyklé rozpětí', outLabel: 'mimo obvyklé rozpětí' }, unit: 'tepů/min', label: 'Klidový tep' });
    box.replaceChildren(c);
    const plot = c.querySelector('.chart-plot'), live = c.querySelector('[aria-live]');
    plot.focus();
    const focus = live.textContent;
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    return { focus, home: live.textContent, drawn: !!plot.querySelector('svg') };
  `);
  assert.match(r.focus, /74\stepů\/min \(mimo obvyklé rozpětí\)/);
  assert.match(r.home, /58\stepů\/min/);
  assert.equal(r.drawn, true);
  await fresh();
});

test('h(): objekt style smí nastavit jen proměnné CSS (UUI-7)', { skip }, async () => {
  const r = await run(`
    const err = v => { try { dom.h('div', { style: v }); return null; } catch (e) { return e.message; } };
    return { color: err({ color: 'red' }), grid: err({ gridTemplateColumns: '1fr' }), ok: dom.h('span', { style: { '--w': '40%' } }).style.getPropertyValue('--w') };
  `);
  assert.match(r.color ?? '', /jen proměnné CSS/);
  assert.match(r.grid ?? '', /jen proměnné CSS/);
  assert.equal(r.ok, '40%');
});

test('sbalitelný blok a barvy kalendáře', { skip }, async () => {
  const r = await run(`
    let toggled = [];
    const c = ui.collapse('Jak to funguje', dom.h('p', 'Podrobný text'), { onToggle: o => toggled.push(o) });
    const d = ui.collapse('Otevřené', 'Text', { open: true });
    const dot = dom.h('span.cal-dot', { class: ui.calClass('amber') });
    box.replaceChildren(c, d, dot);
    const before = c.open;
    c.querySelector('summary').click();
    await new Promise(r => setTimeout(r, 50));
    const amber = getComputedStyle(document.documentElement).getPropertyValue('--amber').trim();
    return { before, after: c.open, toggled, d: d.open, summary: c.querySelector('summary').textContent, body: c.querySelector('.collapse-b').textContent,
      classes: [ui.calClass('amber'), ui.calClass('c6'), ui.calClass('fialová'), ui.calClass(undefined)], tones: ui.CAL_TONES.length,
      dot: getComputedStyle(dot).backgroundColor, amber };
  `);
  assert.deepEqual([r.before, r.after, r.toggled, r.d], [false, true, [true], true]);
  assert.equal(r.summary, 'Jak to funguje');
  assert.equal(r.body, 'Podrobný text');
  assert.deepEqual(r.classes, ['cal-amber', 'cal-c6', 'cal-c1', 'cal-c1']);
  assert.equal(r.tones, 12);
  assert.equal(r.dot, 'rgb(240, 169, 46)', `tečka v barvě --amber (${r.amber})`);
  await fresh();
});

const TOASTS = n => `for (let i = 0; i < ${n}; i++) ui.toast('Nepodařilo se načíst poštu ze schránky číslo ' + (i + 1) + ': server neodpověděl včas, zkusí se to znovu za pět minut.', 'bad');`;
const closeAll = () => run(`ui.forgetUnsaved(document); ui.closeAllModals(); document.getElementById('toasts').replaceChildren(); return true`);

test('oznámení nad otevřeným oknem: okno zůstane použitelné i se 4 oznámeními (UUI-4)', { skip }, async () => {
  for (const [w, hgt] of [[360, 640], [1280, 600]]) try {
    await p.size(w, hgt);
    await run(`const f = ui.form(Array.from({ length: 12 }, (_, i) => ({ name: 'p' + i, label: 'Pole ' + i })), {}, { onSubmit: async () => {}, cancel: 'Zrušit' });
      ui.modal('Upravit záznam', f, {}); ${TOASTS(4)} return true`);
    await sleep(400);
    const r = await p.ev(`(()=>{const m=document.querySelector('.modal').getBoundingClientRect();return {modalH:Math.round(m.height),bodyH:document.querySelector('.modal-b').clientHeight,shown:[...document.querySelectorAll('#toasts .toast')].filter(t=>t.offsetParent!==null).length}})()`);
    // dřív: 360×640 okno 106 px s tělem 36 px, 1280×600 okno 153 px s tělem 87 px
    assert.ok(r.modalH >= hgt * 0.45, `${w}×${hgt}: okno ${r.modalH} px`);
    assert.ok(r.bodyH >= 150, `${w}×${hgt}: viditelné tělo okna ${r.bodyH} px`);
    assert.equal(r.shown, 2, 'při otevřeném okně jen dvě nejnovější oznámení');
  } finally {
    await closeAll();
    await p.size(1440, 900);
  }
});

test('oznámení posune patičku okna: klik mířený na tlačítko nepadne na clonu a nezahodí rozepsané (UUI-4)', { skip }, async t => {
  t.after(() => closeAll());
  await closeAll();
  await run(`const f = ui.form(Array.from({ length: 30 }, (_, i) => ({ name: 'p' + i, label: 'Pole ' + i })), {}, { onSubmit: async () => {}, cancel: 'Zrušit' });
    window.__done = 0;
    ui.modal('Dlouhé okno', f, { actions: [ui.button('Hotovo', { kind: 'primary', onclick: () => { window.__done++; } })] });
    return true`);
  await sleep(300);
  const pos = () => p.ev(`(()=>{const b=[...document.querySelectorAll('.modal-f .btn')].find(x=>x.textContent.includes('Hotovo'));const r=b.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()`);
  const [x, y] = await pos();
  await p.ev(`(()=>{document.querySelector('.modal input').focus();return true})()`);
  await p.type('rozepsáno');
  await run(`${TOASTS(3)} return true`);
  await until(async () => (await pos())[1] < y - 20, 3000, 'posun patičky okna');
  assert.match(await p.ev(`document.elementFromPoint(${x}, ${y})?.className ?? ''`), /overlay/, 'na starém místě tlačítka je clona');
  // skutečný klik myší tam, kde tlačítko bylo před chvílí
  const mouse = () => Promise.all(['mousePressed', 'mouseReleased'].map(type => p.S('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })));
  await mouse();
  await sleep(300);
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('.modal .modal-t')].map(t => t.textContent)`), ['Dlouhé okno'], 'žádná otázka na zahození rozepsaného');
  // záměrný klik na clonu po ustálení rozvržení se dál ptá
  await sleep(900);
  await mouse();
  await p.waitText('#modal-root', 'Zahodit');
});

test('okno: fokus je v prvním poli hned a pozdní snímek nepřebere pole, do kterého se už píše (FL1)', { skip }, async t => {
  t.after(() => closeAll());
  await closeAll();
  // snímek pod zátěží: requestAnimationFrame proběhne až po 400 ms
  const sync = await run(`const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = cb => setTimeout(() => raf(cb), 400);
    try {
      const f = ui.form([{ name: 'prvni', label: 'První' }, { name: 'druhe', label: 'Druhé' }], {}, { onSubmit: async () => {}, cancel: 'Zrušit' });
      ui.modal('Pozdní snímek', f, {});
    } finally { window.requestAnimationFrame = raf; }
    return document.activeElement?.closest('.field')?.dataset.name ?? document.activeElement?.tagName`);
  assert.equal(sync, 'prvni', 'fokus v prvním poli hned po otevření okna, ne až v dalším snímku');
  await p.ev(`(()=>{document.querySelector('.modal .field[data-name="druhe"] input').focus();return true})()`);
  await p.type('Text ');
  await sleep(600); // pozdní snímek proběhl
  await p.type('pokračuje');
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('.modal input')].map(i => i.value)`), ['', 'Text pokračuje']);
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.logs.filter(l => !/Cross-Origin-Opener-Policy/.test(l)), []);
});
