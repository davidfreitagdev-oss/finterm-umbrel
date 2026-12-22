// Stránka Datová schránka v bezhlavém Edge/Chrome nad skutečným serverem, bez modulů Dokumenty a Úkoly (vypnutý stav).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login } from './app.mjs';
import datovka from '../../../finterm-terminal/hooks/moje/lib/mod/datovka.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'datovka');
const SUBJECT = 'Rozhodnutí o místním poplatku č. 1/2026';
let a, b, p, token;

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [datovka] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  // trezor se založí přes API, relace se předá stránce stejně, jako ji drží jádro (sessionStorage této karty)
  token = await login(a, p, { hash: '#/datovka' });
});
after(async () => { await b?.stop(); await a?.stop(); });

// nedělitelné mezery z fmt (číslo a jednotka, datum) se porovnávají jako obyčejné
const bodyText = () => p.ev("document.body.innerText.replace(/\\s+/g, ' ')");
const textOf = sel => p.ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? '').replace(/\\s+/g, ' ')`);
const waitText = (sel, t, ms = 8000) => until(async () => (await textOf(sel)).includes(t), ms, `text „${t}“ v ${sel}`);
async function setFiles(selector, files) {
  await p.wait(selector);
  const { result } = await p.S('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
  await p.S('DOM.setFileInputFiles', { objectId: result.objectId, files: files.map(f => path.join(FIX, f)) });
}
const overflow = () => p.ev('document.documentElement.scrollWidth - document.documentElement.clientWidth');
const myErrors = () => [...p.errors, ...p.logs].filter(e => /datovka/.test(e) && !/Failed to load resource/.test(e));

async function layout(what) {
  for (const [w, hgt] of [[360, 740], [1440, 900]]) {
    await p.size(w, hgt);
    await sleep(250);
    assert.equal(await overflow(), 0, `${what}: vodorovné posouvání při ${w} px`);
    if (w === 360) assert.deepEqual(await p.ev(SMALL_TARGETS), [], `${what}: malé dotykové cíle při 360 px`);
  }
}

test('prázdný archiv vysvětlí, proč se aplikace nepřihlašuje, a co přibude s dalšími moduly', { skip }, async () => {
  await p.wait('.page-datovka .empty');
  const text = await bodyText();
  assert.match(text, /nikdy nepřihlašuje a přihlašovací údaje od vás nechce/);
  assert.match(text, /Bez Dokumentů:/);
  assert.match(text, /Bez Úkolů:/);
  assert.match(text, /STÁHNOUT ZPRÁVU \(ZFO\)/);
  await layout('prázdný archiv');
});

test('nahrání více ZFO najednou: uložené zprávy, vysvětlení u formuláře Software602', { skip }, async () => {
  await setFiles('.page-datovka .filedrop input[type=file][multiple]', ['prijata-isds-ber.zfo', 'dorucenka-fikce.zfo', 'formular-software602.zfo']);
  await waitText('.dv-results', 'Uloženo: 2 zprávy', 20_000);
  const results = await textOf('.dv-results');
  assert.match(results, /formulář Software602/);
  assert.match(results, new RegExp(SUBJECT));
  await p.clickText('Zobrazit archiv');
  await p.wait('.page-datovka table, .page-datovka .tbl');
  await until(async () => (await bodyText()).includes('Výzva k úhradě'), 8000, 'doručenka v seznamu');
  assert.match(await bodyText(), new RegExp(SUBJECT));
  await layout('seznam zpráv');
});

test('detail: obálka, soubor beze změny (nikdy „ověřeno“), lhůta až po volbě předvolby', { skip }, async () => {
  await p.ev(`[...document.querySelectorAll('.page-datovka a')].find(x => x.textContent.includes(${JSON.stringify(SUBJECT)})).click(); true`);
  await p.wait('#dv-lhuta');
  assert.equal(await textOf('#page-title'), SUBJECT);
  let text = await bodyText();
  assert.match(text, /Městský úřad Vzorov & okolí \(schránka vzorek1\)/);
  assert.match(text, /Soubor je od nahrání beze změny/);
  assert.match(text, /přihlášením do schránky/);
  assert.doesNotMatch(text, /ověřen/i, 'aplikace nikdy netvrdí, že je zpráva ověřená');
  assert.match(await textOf('#dv-lhuta'), /Rozhoduje poučení v dokumentu\./);
  assert.equal(await p.count('#dv-lhuta strong'), 0, 'bez volby žádná lhůta');
  await p.ev(`(() => { const s = document.querySelector('#dv-lhuta select'); s.value = 'odvolani'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await p.clickText('Uložit lhůtu', '#dv-lhuta');
  // „do 18. 12. 2026“ i název předvolby jsou už v nabídce <select>; uloženou lhůtu ukáže až <strong> mimo formulář
  await p.wait('#dv-lhuta strong');
  assert.equal(await p.count('#dv-lhuta select'), 0, 'po uložení zmizí formulář');
  assert.match(await textOf('#dv-lhuta strong'), /^do 18\. 12\. 2026$/);
  text = await textOf('#dv-lhuta');
  assert.match(text, /Rozhodnutí úřadu – odvolání/);
  assert.match(text, /Rozhoduje poučení v dokumentu\./);
  const saved = a.app.ctx.col('dataBox').list().find(r => r.subject === SUBJECT);
  assert.deepEqual([saved.deadline, saved.deadlineType], ['2026-12-18', 'odvolani'], 'lhůta je uložená na serveru');
  // stránka se po uložení překresluje: na přílohy se čeká, ne jen jednou kontroluje
  await waitText('.page-datovka', 'Rozhodnutí č.j. 1-2026.pdf');
  await layout('detail zprávy');
  await p.ev(`location.hash = '#/datovka/jak'`);
  await waitText('.page-datovka', 'Proč se aplikace do schránky nepřihlašuje');
  assert.doesNotMatch(await bodyText(), /ověřen/i);
  await layout('nápověda');
  assert.deepEqual(myErrors(), []);
});

test('štítek lhůty počítá dnešek v Europe/Prague, ne v UTC (půl hodiny po půlnoci je včerejší lhůta uplynulá)', { skip }, async () => {
  // prohlížeč s hodinami 21. 12. 2026 23:30 UTC = 22. 12. 0:30 v Praze; lhůta 21. 12. tedy včera uplynula
  const rec = a.app.ctx.col('dataBox').list().find(r => r.subject === SUBJECT);
  await a.app.ctx.col('dataBox').patch(rec.id, { deadline: '2026-12-21', deadlineType: 'vlastni', deadlineBase: null });
  const q = await b.page();
  try {
    await q.size(1440, 900);
    const fake = Date.parse('2026-12-21T23:30:00.000Z');
    await q.S('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const D = Date, off = ${fake} - D.now(); class F extends D { constructor(...x) { if (x.length) super(...x); else super(D.now() + off); } static now() { return D.now() + off; } } globalThis.Date = F; })();` });
    await q.goto(a.url, `!!document.querySelector('.lock-card, #nav')`);
    await q.ev(`sessionStorage.setItem('moje.token', ${JSON.stringify(token)}); location.hash = '#/datovka'; location.reload(); true`);
    await q.wait('#nav', 15_000);
    assert.equal(await q.ev('new Date().toISOString()').then(x => x.slice(0, 16)), '2026-12-21T23:30', 'hodiny prohlížeče');
    const badge = () => q.ev(`(() => { const b = [...document.querySelectorAll('.page-datovka .badge')].find(x => /21\\.\\s*12\\.\\s*2026/.test(x.textContent)); return b ? [b.className, b.textContent.replace(/\\s+/g, ' ')] : null; })()`);
    const [cls, txt] = await until(badge, 8000, 'štítek lhůty');
    assert.match(txt, /včera/);
    assert.match(cls, /tone-bad/, `štítek „${txt}“ má mít tón bad, má ${cls}`);
  } finally { await q.close(); }
});

test('zamčení okamžitě odstraní obsah stránky', { skip }, async () => {
  await p.ev(`location.hash = '#/datovka'`);
  await waitText('.page-datovka', SUBJECT);
  await p.ev(`import('./js/core/lock.js').then(m => m.lockNow()).then(() => true)`);
  await p.wait('.lock-card');
  assert.equal(await p.count('.page-datovka'), 0);
  assert.equal((await bodyText()).includes(SUBJECT), false);
});
