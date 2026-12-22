// Stránka Úkoly (Úkoly, Termíny, Poznámky) v bezhlavém Edge/Chrome nad skutečným serverem: prázdné stavy, přidání,
// opakování, termín z jiného modulu, poznámka bez AI i s návrhem AI (náhrada modulu ai), 360 a 1440 px, zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import ukoly from '../../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import poznamky from '../../../finterm-terminal/hooks/moje/lib/mod/poznamky.js';
import prehledy from '../../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const M4A = [0, 0, 0, 0x20, ...Buffer.from('ftypM4A \0\0\0\0M4A isommp42'), ...new Array(64).fill(7)];
const ai = { on: false, answer: null };

/** Náhrada modulu ai: návrh zapisuje stejně jako skutečný modul (ai.kind/title/due, nejistá pole v ai.unsure). */
const fakeAi = {
  name: 'ai-nahrada',
  init(ctx) {
    ctx.api.ai = {
      enabled: () => ai.on,
      async note(id) {
        const at = new Date(ctx.clock()).toISOString();
        await ctx.col('notes').patch(id, { ai: { status: ai.answer ? 'hotovo' : 'ceka', at, model: 'test', error: null, unsure: ['due'], ...(ai.answer ?? {}) } });
        return { ok: true };
      },
    };
  },
};

let a, b, p;
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const goto = async hash => {
  // stejná adresa = jen znovu vykreslit (router.go)
  await p.ev(`import('/js/core/router.js').then(m=>{m.go(${JSON.stringify(hash)});return true})`);
  await until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 8000, hash);
  await sleep(60);
};
/** Datum a čas jdou do pole jen nastavením hodnoty (psaní do type=date prohlížeč neumí). */
const setValue = (sel, value) => p.ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
const api = (method, path, body) => p.ev(`import('/js/core/api.js').then(m=>m.api.${method}(${JSON.stringify(path)}${body ? `, ${JSON.stringify(body)}` : ''}))`);
const closeModals = () => p.ev(`import('/js/core/ui.js').then(m=>{document.querySelectorAll('form.form').forEach(f=>{f.dirty=false});document.querySelectorAll('[data-unsaved]').forEach(x=>delete x.dataset.unsaved);m.closeAllModals();return true})`);

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [ukoly, poznamky, prehledy, fakeAi] });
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

test('Úkoly: prázdný stav, rychlé přidání, hotovo, opakovaný úkol a jeho další výskyt', { skip }, async () => {
  await goto('#/ukoly');
  assert.match(await p.text('#main .page-b'), /Zatím žádné úkoly/);
  assert.equal(await p.ev(`[...document.querySelectorAll('#main .page-tabs a')].map(x=>x.textContent).join('|')`), 'Úkoly|Termíny|Poznámky');

  await p.fill('#main .field[data-name="title"] input', 'Zalít květiny');
  await setValue('#main .field[data-name="due"] input', today());
  await p.clickText('Přidat', '#main');
  await p.waitText('#main', 'Zalít květiny');
  assert.match(await p.text('#main .page-b'), /Dnes\s*1\s+úkol/);

  await p.click(`#main button[title="Hotovo: Zalít květiny"]`);
  await p.waitText('#main', 'Zobrazit hotové (1)');
  assert.doesNotMatch(await p.text('#main .page-b'), /Dnes\s*1\s+úkol/);

  // opakovaný úkol: po splnění se objeví další výskyt za týden
  await p.clickText('Nový úkol', '#main .page-h');
  await p.wait('#modal-root .modal .field[data-name="title"] input');
  await p.fill('#modal-root .field[data-name="title"] input', 'Vynést tříděný odpad');
  await setValue('#modal-root .field[data-name="due"] input', today());
  await p.ev(`(()=>{const s=document.querySelector('#modal-root .field[data-name="repeat"] select');s.value='tyden:1';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  await p.clickText('Přidat úkol', '#modal-root');
  await p.gone('#modal-root .modal');
  await p.waitText('#main', 'Vynést tříděný odpad');
  await p.click(`#main button[title="Hotovo: Vynést tříděný odpad"]`);
  await p.waitText('#main', 'Tento týden');
  const tasks = await api('get', '/tasks');
  const next = tasks.find(t => t.title === 'Vynést tříděný odpad' && !t.done);
  assert.equal(next.due, addDays(today(), 7));
  assert.match(await p.text('#main .page-b'), /Každý týden/);
  assert.deepEqual(p.errors, []);
});

test('Termíny: upozornění bez kanálu, termín z jiné části jen s předstihem, vlastní termín, vyřízení', { skip }, async () => {
  await a.app.ctx.api.terminy.upsert({ sourceKey: 'doklad:pas', title: 'Cestovní pas Jan Příklad', neutral: 'Platnost dokladu', date: addDays(today(), 10), kind: 'doklad', link: '#/neexistuje/1' });
  await goto('#/ukoly/terminy');
  assert.match(await p.text('#main .page-b'), /Upozornění na termíny zatím nikam neodcházejí/);
  assert.match(await p.text('#main .page-b'), /Do 14 dnů/);
  assert.match(await p.text('#main .page-b'), /Cestovní pas Jan Příklad/);
  assert.match(await p.text('#main .page-b'), /upozornění 30, 7 a 1 den předem/);

  await p.clickText('Cestovní pas Jan Příklad', '#main');
  await p.wait('#modal-root .modal');
  assert.match(await p.text('#modal-root'), /vznikl jinde v aplikaci/);
  assert.equal(await p.count('#modal-root .field[data-name="title"]'), 0, 'název termínu z jiné části nejde měnit');
  assert.match(await p.text('#modal-root'), /Vzniklo z dokladu/);
  await p.fill('#modal-root .field[data-name="lead"] input', '14, 2');
  await p.clickText('Uložit', '#modal-root');
  await p.gone('#modal-root .modal');
  await p.waitText('#main', '14 a 2 dny předem');
  await p.clickText('Nový termín', '#main .page-h');
  await p.wait('#modal-root .field[data-name="title"] input');
  await p.fill('#modal-root .field[data-name="title"] input', 'STK auta');
  await setValue('#modal-root .field[data-name="date"] input', addDays(today(), 40));
  await p.fill('#modal-root .field[data-name="lead"] input', 'třicet');
  await p.clickText('Přidat termín', '#modal-root');
  await p.waitText('#modal-root', 'Zadejte celá čísla');
  await p.fill('#modal-root .field[data-name="lead"] input', '30, 7');
  await p.clickText('Přidat termín', '#modal-root');
  await p.gone('#modal-root .modal');
  await p.waitText('#main', 'Později');
  assert.match(await p.text('#main .page-b'), /STK auta/);

  await p.click('#main button[aria-label="Akce: STK auta"]');
  await p.clickText('Vyřízeno', '.menu-pop');
  await p.waitText('#main', 'Vyřízené a skryté');
  assert.equal((await api('get', '/terminy')).find(d => d.title === 'STK auta').state, 'hotovo');
  assert.deepEqual(p.errors, []);
});

test('Poznámky bez AI: vysvětlení, text, hlasová nahrávka z telefonu, přehrání a ruční roztřídění na úkol', { skip }, async () => {
  await goto('#/ukoly/poznamky');
  assert.match(await p.text('#main .page-b'), /Bez AI počítače se poznámky ukládají/);
  assert.match(await p.text('#main .page-b'), /Zatím žádné poznámky/);
  assert.equal(await p.ev(`document.querySelector('#main .filedrop input[type=file]').accept`), 'audio/*');
  assert.ok(await p.ev(`[...document.querySelectorAll('#main .filedrop input[type=file]')].some(i=>i.getAttribute('capture'))`), 'pole s capture pro nahrávání v telefonu');
  assert.ok(await p.ev(`[...document.querySelectorAll('#main .filedrop button')].some(b=>b.textContent.includes('Nahrát hlas'))`));

  await p.fill('#main .field[data-name="text"] textarea', 'Zavolat instalatérovi kvůli kohoutku');
  await p.clickText('Uložit poznámku', '#main');
  await p.waitText('#main .page-b', 'Zavolat instalatérovi');
  assert.equal(await p.count('#main section.card[id^="poznamka-"]'), 1, 'každá poznámka je samostatná karta');

  // nahrávka z telefonu: soubor vybraný v poli
  await p.ev(`(()=>{const i=document.querySelector('#main .filedrop input[type=file]');const dt=new DataTransfer();dt.items.add(new File([new Uint8Array(${JSON.stringify(M4A)})],'Nahrávka 1.m4a',{type:'audio/mp4'}));i.files=dt.files;i.dispatchEvent(new Event('change'));return true})()`);
  await p.waitText('#main .page-b', 'Nahrávka 1.m4a');
  await p.clickText('Přehrát nahrávku', '#main');
  await until(() => p.ev(`document.querySelector('#main audio')?.src.startsWith('blob:')`), 5000, 'přehrávač');

  const first = (await api('get', '/poznamky')).items.find(n => n.text?.startsWith('Zavolat'));
  await p.click(`#main #poznamka-${first.id} button[aria-label^="Akce s poznámkou"]`);
  await p.clickText('Roztřídit ručně', '.menu-pop');
  await p.wait('#modal-root .field[data-name="title"] input');
  assert.equal(await p.ev(`document.querySelector('#modal-root .field[data-name="title"] input').value`), 'Zavolat instalatérovi kvůli kohoutku');
  await p.clickText('Zapsat', '#modal-root');
  await p.gone('#modal-root .modal');
  await p.waitText(`#main #poznamka-${first.id}`, 'zapsáno: úkol');
  assert.ok((await api('get', '/tasks')).some(t => t.title === 'Zavolat instalatérovi kvůli kohoutku' && t.source?.type === 'poznamka'));
  assert.deepEqual(p.errors, []);
});

test('Poznámky s AI: návrh se štítkem, kontrola vedle originálu, nejisté pole je nutné rozhodnout', { skip }, async () => {
  ai.on = true;
  ai.answer = { kind: 'termin', title: 'Prodloužit parkovací kartu', due: addDays(today(), 20) };
  await goto('#/ukoly/poznamky');
  assert.doesNotMatch(await p.text('#main .page-b'), /Bez AI počítače/);
  await p.fill('#main .field[data-name="text"] textarea', 'Do konce měsíce prodloužit parkovací kartu.');
  await p.clickText('Uložit poznámku', '#main');
  await p.waitText('#main', 'Návrh AI: Termín „Prodloužit parkovací kartu“');
  assert.ok(await p.ev(`!!document.querySelector('#main .notice.tone-ai')`), 'návrh AI má fialové označení');
  await p.clickText('Zkontrolovat a potvrdit', '#main');
  await p.wait('#modal-root .review');
  assert.match(await p.text('#modal-root .rv-right'), /prodloužit parkovací kartu/);
  assert.equal(await p.ev(`document.querySelector('#modal-root .rv-row[data-name="due"]').classList.contains('is-unsure')`), true);
  const saveDisabled = () => p.ev(`[...document.querySelectorAll('#modal-root .rv-btns button')].find(b=>b.textContent.includes('Potvrdit a zapsat')).disabled`);
  assert.equal(await saveDisabled(), true, 'nejisté datum se musí rozhodnout');
  await p.click('#modal-root .rv-row[data-name="due"] .rv-ok');
  assert.equal(await saveDisabled(), false);
  await p.clickText('Potvrdit a zapsat', '#modal-root');
  await p.gone('#modal-root .modal');
  await until(async () => (await api('get', '/terminy')).some(d => d.title === 'Prodloužit parkovací kartu'), 5000, 'termín z poznámky');
  await p.waitText('#main', 'zapsáno: termín');
  ai.on = false;
  ai.answer = null;
  assert.deepEqual(p.errors, []);
});

test('rozvržení 360 a 1440 px: bez vodorovného posouvání, dotykové cíle aspoň 40 px', { skip }, async () => {
  const pages = ['ukoly', 'ukoly/terminy', 'ukoly/poznamky', 'dnes'];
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
    // otevřené okno úkolu na telefonu
    await goto('#/ukoly');
    await p.clickText('Nový úkol', '#main .page-h');
    await p.wait('#modal-root .modal input.in');
    const modalOver = await p.ev(`(()=>{const m=document.querySelector('#modal-root .modal');return m.scrollWidth-m.clientWidth})()`);
    if (modalOver > 0) bad.push(`${w}px okno úkolu ${modalOver}`);
    if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px okno: ${s}`);
    await closeModals();
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900);
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
  // Dnes ukazuje úkoly a termíny z tohoto modulu
  await goto('#/dnes');
  assert.match(await p.text('#main'), /Cestovní pas Jan Příklad/);
});

test('zamčení: obsah stránky okamžitě zmizí, po odemčení se vrátí na stejné místo', { skip }, async () => {
  await goto('#/ukoly/poznamky');
  assert.match(await p.text('#main'), /parkovací kartu/);
  await p.ev(`import('/js/core/lock.js').then(m=>m.lockNow()).then(()=>true)`);
  await p.wait('.lock-card input[type=password]');
  assert.equal(await p.ev(`document.body.textContent.includes('parkovací') || document.body.textContent.includes('instalatérovi')`), false, 'nic z poznámek nezůstalo v DOM');
  assert.equal(await p.ev(`[...document.querySelectorAll('audio')].length`), 0);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 10_000);
  await until(() => p.ev(`location.hash === '#/ukoly/poznamky' && document.querySelector('#main')?.textContent.includes('parkovací')`), 8000, 'návrat na poznámky');
  assert.deepEqual(p.errors, []);
});

test('Dnes: rychlé akce Úkolů jen se zavedeným serverovým modulem (UUI-2)', { skip }, async () => {
  // dřív se „Nový úkol“ ukázal i s nespuštěným modulem ukoly a uložení skončilo 404 „Tato adresa neexistuje.“
  const quick = async list => {
    const q = await b.page();
    try {
      await q.size(1440, 900);
      await q.fake({ '/api/moduly': { json: { modules: list } } });
      await login(a, q, { hash: '#/dnes', ready: '#main .dn-item, #main .empty, #main .quick' });
      await sleep(300);
      return await q.ev(`[...document.querySelectorAll('#main .quick .btn')].map(x => x.textContent.trim())`);
    } finally { await q.close(); }
  };
  const base = [{ name: 'test', ok: true }, { name: 'prehledy', ok: true }, { name: 'ai-nahrada', ok: true }];
  const noTasks = await quick([...base, { name: 'ukoly', ok: false }, { name: 'poznamky', ok: true }]);
  assert.equal(noTasks.includes('Nový úkol'), false, 'Nový úkol bez modulu ukoly');
  const noNotes = await quick([...base, { name: 'ukoly', ok: true }, { name: 'poznamky', ok: false }]);
  assert.equal(noNotes.includes('Nový úkol'), true);
  assert.equal(noNotes.includes('Poznámka nebo hlas'), false, 'Poznámka bez modulu poznamky');
  const all = await quick([...base, { name: 'ukoly', ok: true }, { name: 'poznamky', ok: true }]);
  assert.ok(all.includes('Nový úkol') && all.includes('Poznámka nebo hlas'), JSON.stringify(all));
});
