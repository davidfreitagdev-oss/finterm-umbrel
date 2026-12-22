// Stránka Cesty v bezhlavém Edge/Chrome nad skutečným serverem: vypnutý stav, nahrání potvrzení, kontrola návrhů,
// spojení do cesty s kontrolou dokladů, ruční položka, rozvržení 360 a 1440 px a zmizení obsahu při zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import { request } from '../helpers.js';
import cesty from '../../../finterm-terminal/hooks/moje/lib/mod/cesty.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, '..', 'fixtures', 'cesty');
const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';

// Náhrada stránky Dokumenty jen v kopii public/ pro tento test: odkaz na uložený originál potřebuje existující trasu.
const FAKE_DOCS_PAGE = `import { h, mount } from '../core/dom.js';
import { registerPage } from '../core/router.js';
registerPage({ id: 'dokumenty', module: 'nahrada-dokumenty', label: 'Dokumenty', icon: 'dokumenty', group: 'domacnost', comp: 'private', render: async root => mount(root, h('p', 'Náhrada Dokumentů')) });
`;

/** Dokumenty jako náhrada: kolekce v soukromé části a ukládání originálu; Pošta ani Úkoly tu nejsou. */
const documents = {
  name: 'nahrada-dokumenty',
  init(ctx) {
    ctx.collection('documents', { comp: 'private', trash: true, schema: { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string' }, validTo: { type: ['string', 'null'] }, date: { type: ['string', 'null'] }, tags: { type: 'array', items: { type: 'string' } } }, required: ['title'] } });
    ctx.api.dokumenty = { add: async () => ({ id: DOC_ID, duplicate: false }), link: async (docId, target) => { links.push([docId, target]); return { ok: true }; } };
  },
};

const DOC_ID = 'e'.repeat(32);
const links = [];
let a, b, p, token, tripId;
const call = async (method, target, json) => (await request(a.port, method, target, { token, json })).json;

before(async () => {
  if (skip) return;
  // izolovaná kopie public/ jen se stránkami jádra, Cestami a náhradou Dokumentů: rozpracované stránky jiných modulů test neovlivní
  a = await startApp({ modules: [documents, cesty], pages: ['cesty'], addPages: { 'nahrada-dokumenty.js': FAKE_DOCS_PAGE } });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  token = await login(a, p);
});
after(async () => { await b?.stop(); await a?.stop(); });

const go = async (hash, ready) => {
  await p.ev(`location.hash=${JSON.stringify(hash)}`);
  await until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 8000, hash);
  if (ready) await p.waitText('#main', ready);
};
const text = () => p.ev(`document.querySelector('#main').textContent`);
const clearToasts = () => p.ev(`document.getElementById('toasts').replaceChildren()`);
const setFields = (scope, values) => p.ev(`(()=>{const f=document.querySelector(${JSON.stringify(scope)});const set=(n,v)=>{const e=f.querySelector('[name='+n+']');e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));};for(const [n,v] of ${JSON.stringify(Object.entries(values))})set(n,v);})()`);
// kontrola návrhu (review): tlačítko uložení, přijetí pole a úprava pole
const SUBMIT = `[...document.querySelectorAll('.modal .rv-foot button')].find(x => x.textContent.includes('Potvrdit a uložit'))`;
const accept = name => p.ev(`document.querySelector('.modal .rv-row[data-name=${name}] button.rv-ok').click()`);
const overflow = () => p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);

test('prázdný stav: první krok a co přibude po zapnutí Pošty a Úkolů', { skip }, async () => {
  await go('#/cesty', 'Zatím žádné cesty');
  const t = await text();
  assert.match(t, /Nahrajte potvrzení/);
  assert.match(t, /Pošta: potvrzení z e-mailů/);
  assert.match(t, /Úkoly: odjezd se objeví v termínech/);
  assert.doesNotMatch(t, /Dokumenty: kontrola/, 'Dokumenty jsou k dispozici');
  assert.ok(await p.ev(`[...document.querySelectorAll('#nav a')].some(a => a.textContent.includes('Cesty'))`), 'Cesty v navigaci');
});

test('nahrání potvrzení: rozpoznané položky čekají na potvrzení, nic nalezeného se řekne', { skip }, async () => {
  await p.clickText('Nahrát potvrzení', '.page-h');
  await p.wait('.modal input[type=file]');
  const { root } = await p.S('DOM.getDocument', { depth: -1 });
  const { nodeId } = await p.S('DOM.querySelector', { nodeId: root.nodeId, selector: '.modal input[type=file]' });
  await p.S('DOM.setFileInputFiles', { nodeId, files: ['let-zpatecni-jsonld.eml', 'hotel-google-pole.eml', 'vlak-jen-ics.eml', 'preposlany-bez-dat.eml'].map(n => path.join(FIX, n)) });
  await until(() => p.ev(`document.querySelectorAll('.modal .notice').length >= 4`), 15_000, 'výsledky nahrání');
  const msg = await p.ev(`document.querySelector('.modal').textContent`);
  assert.match(msg, /let-zpatecni-jsonld\.eml: 2\snové položky\./);
  assert.match(msg, /preposlany-bez-dat\.eml: rezervaci jsem v souboru nenašel/);
  assert.match(msg, /Originál je v Dokumentech/);
  // dokument dostal odkaz zpět na položky z něj
  assert.ok(links.length >= 2 && links.every(([d, l]) => d === DOC_ID && l.col === 'tripItems'), JSON.stringify(links));
  await p.clickText('Zkontrolovat návrhy', '.modal');
  await p.gone('.modal');
  await until(() => p.ev(`location.hash === '#/cesty/navrhy'`), 5000, 'přechod na návrhy');
  await p.waitText('#main', 'Potvrzení mohl poslat kdokoli');
  assert.equal(await p.count('#main .card'), 5);
  assert.ok(await p.count('#main .badge.tone-warn') >= 5, 'k potvrzení / nejisté');
  assert.match(await text(), /nejisté/);

  await p.clickText('Zobrazit originál', '#main');
  await p.waitText('#main', 'Co aplikace z potvrzení přečetla');
  assert.match(await text(), /DTSTART;TZID=Europe\/Prague:20270120T142000/, 'první je vlak z .ics');
  assert.equal(await p.count('#main .reader script, #main iframe'), 0, 'originál jen jako text');

  await p.clickText('Potvrdit vše bez nejistých údajů (3)', '#main');
  await until(async () => (await p.count('#main .card')) === 2, 8000, 'zbývají dva nejisté vlaky');
  for (let i = 0; i < 2; i++) {
    await p.clickText('Zkontrolovat a potvrdit', '#main');
    await p.wait('.modal .review .rv-row.is-unsure');
    // regrese: okno ukazuje originál a nejisté údaje nejdou potvrdit jedním kliknutím bez porovnání
    await p.waitText('.modal', 'Co aplikace z potvrzení přečetla');
    // návrh z rozpoznání potvrzení, ne z AI: neutrální štítek a úvodní věta bez zmínky o AI
    assert.equal(await p.ev(`document.querySelector('.modal .review').dataset.proposal`), 'parser');
    assert.match(await p.text('.modal .rv-top'), /z potvrzení rezervace/);
    assert.doesNotMatch(await p.text('.modal .rv-top') + await p.text('.modal .rv-intro'), /\bAI\b/);
    assert.equal(await p.count('.modal .rv-top .badge-ai, .modal .rv-top .tone-ai'), 0, 'bez štítku AI');
    const submit = SUBMIT;
    assert.equal(await p.ev(`${submit}.disabled`), true, 'nejistá pole nejsou rozhodnutá');
    assert.match(await p.text('.modal .review-sum'), /Zbývá rozhodnout/);
    const open = await p.ev(`[...document.querySelectorAll('.modal .rv-row.is-unsure')].map(x => x.dataset.name)`);
    assert.ok(open.length >= 1, 'nejistá pole jsou označená');
    for (const [k, name] of open.entries()) {
      assert.equal(await p.ev(`${submit}.disabled`), true, `${name}: ještě nerozhodnuto`);
      await accept(name);
      if (k === open.length - 1) await until(() => p.ev(`!${submit}.disabled`), 3000, 'odemčené potvrzení');
    }
    await p.clickText('Potvrdit a uložit', '.modal');
    await p.gone('.modal');
    await until(async () => (await p.count('#main .card')) === 1 - i || (await text()).includes('Nic nečeká na potvrzení'), 8000, 'potvrzení vlaku');
  }
  await p.waitText('#main', 'Nic nečeká na potvrzení');
  const states = (await call('GET', '/api/cesty-polozky')).map(i => i.state);
  assert.deepEqual(states, ['potvrzeno', 'potvrzeno', 'potvrzeno', 'potvrzeno', 'potvrzeno']);
});

test('spojení do cesty a kontrola: noci, doklad z Dokumentů jen na obrazovce', { skip }, async () => {
  await a.app.ctx.col('documents').put({ title: 'Cestovní pas Jana Příkladu', kind: 'doklad', validTo: '2027-03-08', date: null, tags: [] });
  await go('#/cesty', 'Návrhy spojení do cest');
  await p.clickText('Spojit do cesty', '#main');
  await p.wait('.modal input[name=title]');
  assert.equal(await p.ev(`document.querySelector('.modal input[name=title]').value`), 'Lisabon');
  await p.clickText('Vytvořit cestu', '.modal');
  await until(() => p.ev(`location.hash.startsWith('#/cesty/prehled/')`), 5000, 'detail cesty');
  tripId = (await p.ev('location.hash')).split('/').pop();
  await p.waitText('#main', 'Na každou noc cesty je ubytování');
  const t = await text();
  assert.match(t, /Cestovní pas Jana Příkladu platí jen do 8\. 3\. 2027/);
  assert.match(t, /pojištění/);
  assert.match(t, /čtvrtek 4\. března 2027|4\. března 2027/);
  assert.equal(await p.text('#page-title'), 'Lisabon');
  const ops = JSON.stringify(await call('GET', '/api/cesty/prehled'));
  assert.ok(!ops.includes('Cestovní pas'), 'doklad se do přehledu cest neukládá');
});

test('uložený originál: odkaz do Dokumentů v detailu položky', { skip }, async () => {
  const saved = (await call('GET', '/api/cesty-polozky')).find(i => i.docIds?.includes(DOC_ID));
  assert.ok(saved, 'položka s uloženým originálem');
  await go(`#/cesty/polozky/${saved.id}`, 'Originál v Dokumentech');
  assert.ok(await p.ev(`[...document.querySelectorAll('#main a')].some(x => x.getAttribute('href') === '#/dokumenty/vse/${DOC_ID}')`), 'odkaz na dokument');
  await go(`#/cesty/prehled/${tripId}`, 'Program');
});

test('nejistý čas návrhu: potvrdit jde až po rozhodnutí každého pole, oprava hodnoty rozhoduje také', { skip }, async () => {
  // regrese: okno bez originálu a s aktivním tlačítkem potvrdilo nejisté datum MM-dd-yyyy jedním kliknutím
  await a.app.ctx.api.cesty.propose([{ eml: fs.readFileSync(path.join(FIX, 'let-chybi-carka-datum-mdy.eml')) }], { type: 'mail', ref: 'b'.repeat(32) });
  const [first, ...rest] = (await call('GET', '/api/cesty-polozky')).filter(i => i.state === 'navrh' && i.unsure?.includes('start') && i.unsure?.includes('end'));
  assert.ok(first, 'návrh s nejistým začátkem a koncem');
  for (const it of rest) await call('POST', `/api/cesty-polozky/${it.id}/zahodit`);
  await go('#/cesty/navrhy', 'Zkontrolovat a potvrdit');
  await p.clickText('Zkontrolovat a potvrdit', '#main');
  await p.waitText('.modal', 'Co aplikace z potvrzení přečetla');
  const submit = SUBMIT;
  assert.equal(await p.ev(`${submit}.disabled`), true);
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('.modal .rv-row.is-unsure')].map(x => x.dataset.name)`), ['startDate', 'startTime', 'endDate', 'endTime']);
  assert.match(await p.text('.modal .review-sum'), /Zbývá rozhodnout 4 nejistá pole/);
  await accept('startDate');
  await accept('startTime');
  await p.waitText('.modal .review-sum', 'Zbývá rozhodnout 2 nejistá pole');
  await accept('endDate');
  assert.equal(await p.ev(`${submit}.disabled`), true, 'čas konce ještě není rozhodnutý');
  // oprava hodnoty rozhoduje také
  await p.ev(`document.querySelector('.modal .rv-row[data-name=endTime] button.rv-edit').click()`);
  await p.wait('.modal .rv-row[data-name=endTime] form');
  await setFields('.modal .rv-row[data-name=endTime] form', { endTime: '18:05' });
  await p.clickText('Použít', '.modal .rv-row[data-name=endTime]');
  await until(() => p.ev(`!${submit}.disabled`), 3000, 'oprava hodnoty odemkne potvrzení');
  assert.equal(await p.ev(`document.querySelector('.modal .rv-row[data-name=endTime]').dataset.state`), 'edit');
  await p.clickText('Potvrdit a uložit', '.modal');
  await p.gone('.modal');
  const done = (await call('GET', '/api/cesty-polozky')).find(i => i.id === first.id);
  assert.deepEqual([done.state, done.end.local.slice(11), done.unsure], ['potvrzeno', '18:05', []]);
  await call('DELETE', `/api/cesty-polozky/${first.id}`);
  await go(`#/cesty/prehled/${tripId}`, 'Program');
});

/** Jediný návrh z fixture: ostatní čekající návrhy zahodí, ať je v seznamu K potvrzení jen on. */
async function onlyProposal(file) {
  await a.app.ctx.api.cesty.propose([{ eml: fs.readFileSync(path.join(FIX, file)) }], { type: 'mail', ref: 'c'.repeat(32) });
  const [it, ...rest] = (await call('GET', '/api/cesty-polozky')).filter(i => i.state === 'navrh');
  for (const x of rest) await call('POST', `/api/cesty-polozky/${x.id}/zahodit`);
  return it;
}

test('kontrola návrhu: vynechané povinné pole řekne, co opravit, ne „Něco se pokazilo“ (UUI-1)', { skip }, async t => {
  const it = await onlyProposal('autobus-microdata.eml');
  assert.ok(it, 'návrh z potvrzení');
  // úklid i po selhání: další testy čekají stránku cesty bez otevřeného okna a bez návrhů
  t.after(async () => {
    await clearToasts();
    await p.ev(`import('/js/core/ui.js').then(m=>{m.forgetUnsaved(document);m.closeAllModals();return true})`);
    if ((await call('GET', '/api/cesty-polozky')).find(i => i.id === it.id)?.state === 'navrh') await call('POST', `/api/cesty-polozky/${it.id}/zahodit`);
    await go(`#/cesty/prehled/${tripId}`, 'Program');
  });
  // návrh bez nejistých polí: kontrola přes review se otevře tlačítkem Upravit
  await go('#/cesty/navrhy', 'Upravit');
  await p.clickText('Upravit', '#main');
  await p.wait('.modal .review');
  await p.ev(`document.querySelector('.modal .rv-row[data-name=kind] button.rv-skip').click(); true`);
  // oznámení se tu nemažou: zmizení pruhu oznámení by těsně před klikem posunulo patičku okna
  await p.clickText('Potvrdit a uložit', '.modal');
  await p.wait('#toasts .toast.tone-bad');
  const toasts = await p.ev(`[...document.querySelectorAll('#toasts .toast.tone-bad')].map(t => t.textContent.trim())`);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /Druh, název a začátek vynechat nejde/);
  assert.doesNotMatch(toasts[0], /Něco se pokazilo/);
  assert.equal(await p.count('.modal .review'), 1, 'okno zůstane otevřené');
  assert.equal((await call('GET', '/api/cesty-polozky')).find(i => i.id === it.id).state, 'navrh', 'nic se neuložilo');
});

test('kontrola návrhu: zdroj návrhu a varování bere ze serveru (…/zdroj → proposal, warnings), ne z položky (H2)', { skip }, async () => {
  const it = await onlyProposal('vlak-graph-jsonld.eml');
  assert.notEqual(it.source?.via, 'ai', 'položka sama AI nemá');
  // změnu rezervace připravila AI: zdroj změny se liší od zdroje položky; odpověď serveru podle kontraktu MODULY.md (Cesty)
  const WARN = 'Novější potvrzení mění už potvrzenou položku. Zkontrolujte změněné údaje.';
  const q = await b.page();
  try {
    await q.size(1440, 900);
    await q.fake({ [`/api/cesty-polozky/${it.id}/zdroj`]: { json: { type: 'mail', mailId: null, title: 'Potvrzení', meta: null, at: null, text: 'Text potvrzení rezervace', evidence: null, proposal: { source: 'ai', via: 'ai' }, unsure: [], warnings: [{ code: 'zmena', fields: ['start'], text: WARN }] } } });
    await login(a, q, { hash: '#/cesty/navrhy' });
    await q.waitText('#main', 'Upravit');
    await q.clickText('Upravit', '#main');
    await q.wait('.modal .review');
    assert.equal(await q.ev(`document.querySelector('.modal .review').dataset.proposal`), 'ai');
    assert.equal(await q.ev(`!!document.querySelector('.modal .rv-top .badge.tone-ai')`), true, 'štítek návrh AI');
    assert.equal(await q.ev(`document.querySelector('.modal .rv-notices .notice')?.textContent.trim() ?? null`), WARN);
    assert.ok(await q.ev(`document.querySelector('.modal .rv-notices').compareDocumentPosition(document.querySelector('.modal .rv-cols')) & Node.DOCUMENT_POSITION_FOLLOWING`), 'varování nad kontrolou');
    assert.deepEqual(q.errors, []);
  } finally { await q.close(); await call('POST', `/api/cesty-polozky/${it.id}/zahodit`); }
});

test('ruční položka v cestě a úprava', { skip }, async () => {
  await p.clickText('Přidat položku', '.page-h');
  await p.wait('.modal select[name=kind]');
  await p.ev(`(()=>{const f=document.querySelector('.modal form');const set=(n,v)=>{const e=f.querySelector('[name='+n+']');e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));};set('kind','akce');set('title','Koncert fado');set('startDate','2027-03-06');set('startTime','21:00');})()`);
  await p.clickText('Přidat', '.modal .form-actions');
  await p.gone('.modal');
  await p.waitText('#main', 'Koncert fado');
  assert.match(await text(), /21:00 · Akce: Koncert fado/);
  const it = (await call('GET', '/api/cesty-polozky')).find(i => i.title === 'Koncert fado');
  assert.deepEqual([it.state, it.tripId, it.start.local, it.source.type], ['potvrzeno', tripId, '2027-03-06T21:00', 'rucne']);
});

test('chyba času ze serveru se ukáže u pole Konec', { skip }, async () => {
  // regrese: server vrací field 'end', formulář má endDate → hláška skončila nad formulářem
  await p.clickText('Přidat položku', '.page-h');
  await p.wait('.modal select[name=kind]');
  await setFields('.modal form', { kind: 'ubytovani', title: 'Hotel X', startDate: '2027-03-10', endDate: '2027-03-05' });
  await p.clickText('Přidat', '.modal .form-actions');
  await p.waitText('.modal .field.has-err', 'Konec je před začátkem.');
  assert.equal(await p.ev(`document.querySelector('.modal .field.has-err').dataset.name`), 'endDate');
  assert.equal(await p.ev(`document.querySelector('.modal .form-err').hidden`), true, 'nahoře žádná hláška');
  await p.ev(`[...document.querySelectorAll('.modal .form-actions button')].find(x => x.textContent.includes('Zrušit')).click()`);
  await sleep(150);
  if (await p.count('.modal')) await p.clickText('Zahodit', '.modal');
  await p.gone('.modal');
});

test('položka mimo cestu: přidání do cesty oznámí počet ve správném tvaru', { skip }, async () => {
  await call('POST', '/api/cesty-polozky', { kind: 'akce', title: 'Výlet do Sintry', start: { local: '2027-03-07T09:00' } });
  await go('#/cesty', 'Návrhy spojení do cest');
  await clearToasts();
  await p.clickText('Přidat', '#main .card');
  await p.waitText('#toasts', 'Do cesty přibyla 1\u00a0položka.');
  assert.equal((await call('GET', '/api/cesty-polozky')).find(i => i.title === 'Výlet do Sintry').tripId, tripId);
});

test('proběhlá cesta: přidání i úprava položky ji v cestě nechá', { skip }, async () => {
  // regrese: volba cesty ve formuláři neobsahovala proběhlou cestu, položka se uložila „bez cesty“
  const trip = await call('POST', '/api/cesty', { title: 'Loňský Řím' });
  const hotel = await call('POST', '/api/cesty-polozky', { kind: 'ubytovani', title: 'Hotel Roma', start: { local: '2025-05-01' }, end: { local: '2025-05-04' }, tripId: trip.id });
  await go(`#/cesty/prehled/${trip.id}`, 'Hotel Roma');
  await p.clickText('Přidat položku', '.page-h');
  await p.wait('.modal select[name=tripId]');
  assert.equal(await p.ev(`document.querySelector('.modal select[name=tripId]').value`), trip.id);
  await setFields('.modal form', { kind: 'akce', title: 'Koloseum', startDate: '2025-05-02' });
  await p.clickText('Přidat', '.modal .form-actions');
  await p.gone('.modal');
  await p.waitText('#main', 'Koloseum');
  assert.equal((await call('GET', '/api/cesty-polozky')).find(i => i.title === 'Koloseum').tripId, trip.id);

  await p.ev(`[...document.querySelectorAll('#main button')].find(x => (x.getAttribute('aria-label') || '').includes('Akce: Hotel Roma')).click()`);
  await until(() => p.ev(`!!document.querySelector('[role=menu]:not([hidden]) [role=menuitem]')`), 3000, 'nabídka položky');
  await p.ev(`[...document.querySelectorAll('[role=menu]:not([hidden]) [role=menuitem]')].find(x => x.textContent.trim() === 'Upravit').click()`);
  await p.wait('.modal select[name=tripId]');
  assert.equal(await p.ev(`document.querySelector('.modal select[name=tripId]').value`), trip.id);
  await setFields('.modal form', { note: 'Snídaně v ceně' });
  await p.clickText('Uložit', '.modal .form-actions');
  await p.gone('.modal');
  const after = (await call('GET', '/api/cesty-polozky')).find(i => i.id === hotel.id);
  assert.deepEqual([after.note, after.tripId], ['Snídaně v ceně', trip.id]);
});

test('K potvrzení na telefonu: otevřený originál stránku do šířky neroztáhne', { skip }, async () => {
  // regrese: originál vložený do .row roztáhl #main o 36 px (dlouhé řádky DTSTART…)
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:9001@drahy.example', 'DTSTAMP:20261221T080000Z',
    'DTSTART;TZID=Europe/Prague:20270320T142000', 'DTEND;TZID=Europe/Prague:20270320T165500', 'SUMMARY:Praha hl.n. → Brno hl.n.',
    'LOCATION:Praha hl.n.', 'DESCRIPTION:Kód transakce: XYZ987', 'URL:https://drahy.example/jizdenka/ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const r = await a.app.ctx.api.cesty.propose([{ ics }], { type: 'soubor', ref: 'jizdenka.ics' });
  assert.equal(r.created, 1, JSON.stringify(r));
  assert.equal((await call('GET', '/api/cesty-polozky')).filter(i => i.state === 'navrh' || i.change).length, 1);
  await p.size(360, 740);
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  try {
    await clearToasts();
    await go('#/cesty/navrhy', 'Zobrazit originál');
    await p.clickText('Zobrazit originál', '#main');
    await p.waitText('#main', 'Co aplikace z potvrzení přečetla');
    await sleep(150);
    assert.deepEqual(await overflow(), { doc: 0, main: 0 });
    // kontrola návrhu: na telefonu přepínač mezi údaji a originálem
    await clearToasts();
    await p.clickText('Upravit', '#main .card');
    await p.wait('.modal .review');
    const shown = `[...document.querySelectorAll('.modal .rv-left, .modal .rv-right')].map(s => [s.getAttribute('aria-label'), getComputedStyle(s).display !== 'none'])`;
    assert.deepEqual(await p.ev(shown), [['Navržené údaje', true], ['Originál', false]]);
    await p.clickText('Originál', '.modal [role=radiogroup]');
    await p.waitText('.modal', 'Co aplikace z potvrzení přečetla');
    assert.deepEqual(await p.ev(shown), [['Navržené údaje', false], ['Originál', true]]);
    assert.deepEqual(await overflow(), { doc: 0, main: 0 });
    assert.equal(await p.ev(`(m => m.scrollWidth - m.clientWidth)(document.querySelector('.modal .modal-b'))`), 0, 'okno kontroly do šířky nepřetéká');
    await p.key('Escape');
    await p.gone('.modal');
  } finally {
    await p.size(1440, 900);
    await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  for (const it of (await call('GET', '/api/cesty-polozky')).filter(i => i.state === 'navrh')) await call('POST', `/api/cesty-polozky/${it.id}/zahodit`);
});

test('rozvržení: 360 px s dotykem a 1440 px bez vodorovného posouvání, cíle aspoň 40 px', { skip }, async () => {
  const items = await call('GET', '/api/cesty-polozky');
  const hashes = ['#/cesty', '#/cesty/navrhy', '#/cesty/polozky', `#/cesty/prehled/${tripId}`, `#/cesty/polozky/${items[0].id}`];
  const bad = [], small = [];
  for (const [w, hgt, touch] of [[360, 740, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    for (const hs of hashes) {
      await go(hs);
      await sleep(120);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0) bad.push(`${w}px ${hs} ${JSON.stringify(m)}`);
      if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px ${hs}: ${s}`);
    }
  }
  await p.size(1440, 900);
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
});

test('zamčení: obsah cest zmizí z DOM, po odemčení se vrátí na stejnou cestu', { skip }, async () => {
  await go(`#/cesty/prehled/${tripId}`, 'Program');
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
  await sleep(100);
  assert.equal(await p.count('.page'), 0);
  assert.equal(await p.ev(`document.body.textContent.includes('Lisabon') || document.body.textContent.includes('Cestovní pas')`), false);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('#main', 'Program', 15_000);
  assert.equal(await p.ev('location.hash'), `#/cesty/prehled/${tripId}`);
  assert.deepEqual(p.errors, []);
});
