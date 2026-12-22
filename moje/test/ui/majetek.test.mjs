// Stránka Majetek v bezhlavém Edge/Chrome bez modulů Dokumenty a Úkoly: přidání věci, záznam s náklady, doklad u věci, zámek.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login } from './app.mjs';
import majetek from '../../../finterm-terminal/hooks/moje/lib/mod/majetek.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'majetek');
const day = n => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const NAME = 'Škoda Fabia Jana Příkladu';
let a, b, p;

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [majetek] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await login(a, p, { hash: '#/majetek' });
});
after(async () => { await b?.stop(); await a?.stop(); });

const bodyText = () => p.ev("document.body.innerText.replace(/\\s+/g, ' ')");
const textOf = sel => p.ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? '').replace(/\\s+/g, ' ')`);
const waitText = (sel, t, ms = 8000) => until(async () => (await textOf(sel)).includes(t), ms, `text „${t}“ v ${sel}`);
const overflow = () => p.ev('document.documentElement.scrollWidth - document.documentElement.clientWidth');
const myErrors = () => [...p.errors, ...p.logs].filter(e => /majetek/.test(e) && !/Failed to load resource/.test(e));
// Okno (core modal()) dá fokus prvnímu poli až v requestAnimationFrame. Pod zátěží se snímek opozdí a fokus přeskočí
// až ve chvíli, kdy test už klikl do jiného pole a píše: text pak skončí mimo pole a záznam se uloží bez údaje
// (chyběl tachometr „41 200 km“). Test proto před psaním počká, až okno fokus samo nastaví, a hodnotu pole ověří.
const modalFocused = () => until(() => p.ev("!!document.querySelector('.modal')?.contains(document.activeElement)"), 8000, 'fokus v okně');
const fillChecked = async (sel, v) => {
  await p.fill(sel, v);
  assert.equal(await p.ev(`document.querySelector(${JSON.stringify(sel)})?.value ?? null`), v, `hodnota pole ${sel}`);
};
const setValue = (sel, v) => p.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

async function layout(what) {
  for (const [w, hgt] of [[360, 740], [1440, 900]]) {
    await p.size(w, hgt);
    await sleep(250);
    assert.equal(await overflow(), 0, `${what}: vodorovné posouvání při ${w} px`);
    if (w === 360) assert.deepEqual(await p.ev(SMALL_TARGETS), [], `${what}: malé dotykové cíle při 360 px`);
  }
}

test('prázdný majetek: první krok a vysvětlení připomínek bez modulu Úkoly', { skip }, async () => {
  await p.wait('.page-majetek .empty');
  const text = await bodyText();
  assert.match(text, /Zatím žádný majetek/);
  assert.match(text, /Bez Úkolů:/);
  await layout('prázdný majetek');
});

test('přidání auta s hlídanými termíny, záznam se servisem a náklady', { skip }, async () => {
  await p.clickText('Přidat věc', '.page-majetek .empty');
  await p.wait('.modal input[name=name]');
  await modalFocused();
  await fillChecked('.modal input[name=name]', NAME);
  await setValue('.modal select[name=kind]', 'auto');
  await setValue('.modal input[name=bought]', day(-400));
  await setValue('.modal input[name=warrantyTo]', day(20));
  await setValue('.modal input[name=inspectionTo]', day(-3));
  await p.click('.modal button[type=submit]');
  await waitText('#page-title', NAME);
  let text = await bodyText();
  assert.match(text, /STK platí do/);
  assert.match(text, /po termínu/, 'propadlá STK je vidět');
  assert.match(text, /Připomínky ukáže stránka Dnes/);
  assert.match(text, /S modulem Dokumenty se navíc přečte/);

  await p.clickText('Přidat záznam');
  await p.wait('.modal input[name=title]');
  await modalFocused();
  await fillChecked('.modal input[name=title]', 'Servisní prohlídka');
  await fillChecked('.modal input[name=cost]', '2 450,50');
  await fillChecked('.modal input[name=odometer]', '41200');
  await setValue('.modal input[name=next]', day(200));
  await p.click('.modal button[type=submit]');
  await waitText('.page-majetek', 'Servisní prohlídka');
  text = await bodyText();
  assert.match(text, /2 450,50 Kč/);
  assert.match(text, /41 200 km/);
  await layout('detail věci');
});

test('doklad bez modulu Dokumenty zůstane u věci; seznam s blížícími se termíny', { skip }, async () => {
  const { result } = await p.S('Runtime.evaluate', { expression: `document.querySelector('.page-majetek .filedrop input[type=file][multiple]')` });
  await p.S('DOM.setFileInputFiles', { objectId: result.objectId, files: [path.join(FIX, 'uctenka.pdf')] });
  await waitText('.page-majetek', 'uloženo u věci', 15_000);
  assert.match(await bodyText(), /uctenka\.pdf Účtenka · 116 B · uloženo u věci/);

  await p.ev(`location.hash = '#/majetek'`);
  await waitText('.page-majetek', 'Blíží se');
  const text = await bodyText();
  assert.match(text, new RegExp(`Konec záruky: ${NAME}`));
  assert.match(text, new RegExp(`Technická kontrola: ${NAME}`));
  assert.match(text, /Náklady za rok/);
  await layout('seznam majetku');
  assert.deepEqual(myErrors(), []);
});

test('koš: odebraný doklad i smazaná věc jdou z koše vrátit i po zmizení oznámení', { skip }, async () => {
  const car = a.app.ctx.col('assets').list()[0];
  await p.ev(`location.hash = '#/majetek/${car.id}'`);
  await waitText('.page-majetek', 'uloženo u věci');
  await p.clickText('Odebrat', '.page-majetek');
  await p.waitText('.modal', 'Soubor bude 30 dní v koši Majetku');
  await p.clickText('Odebrat', '.modal');
  await until(async () => !(await bodyText()).includes('uloženo u věci'), 8000, 'doklad odebraný');

  // oznámení „Doklad je v koši“ může překrýt tlačítko nabídky; po překreslení se tlačítko vymění, proto klik opakovat
  await until(async () => {
    await p.ev("document.querySelectorAll('#toasts > *').forEach(t => t.remove()); true");
    if (await p.count('.page-majetek .menu-pop:not([hidden])')) return true;
    await p.click('.page-majetek .page-a .menu button[aria-haspopup=menu]');
    await sleep(150);
    return p.count('.page-majetek .menu-pop:not([hidden])');
  }, 8000, 'nabídka akcí s věcí');
  await p.clickText('Přesunout do koše', '.menu-pop:not([hidden])');
  await p.waitText('.modal', 'Přesunout věc do koše?');
  await p.clickText('Přesunout', '.modal');
  await p.wait('.page-majetek .empty');
  // oznámení s „Vrátit“ zmizí; do koše vede odkaz v hlavičce stránky i u prázdného seznamu
  await p.ev("document.querySelectorAll('#toasts > *').forEach(t => t.remove()); true");
  await p.clickText('Koš', '.page-majetek .page-a');
  await waitText('#page-title', 'Koš – Majetek');
  await waitText('.page-majetek', NAME);
  assert.match(await bodyText(), /zůstávají 30 dní/);
  await layout('koš majetku');

  await p.clickText('Obnovit', '.page-majetek');
  await p.waitText('#toasts', 'Věc je zpět v majetku.');
  // po obnovení věci je v koši vidět i doklad, který byl od ní odebraný
  await waitText('.page-majetek', 'uctenka.pdf');
  await p.clickText('Vrátit', '.page-majetek');
  await p.waitText('#toasts', 'Doklad je zpět u věci.');
  await until(async () => (await textOf('.page-majetek')).includes('Žádný odebraný doklad'), 8000, 'koš prázdný');
  await p.ev(`location.hash = '#/majetek/${car.id}'`);
  await waitText('.page-majetek', 'uloženo u věci');
  assert.deepEqual(myErrors(), []);
});

test('zamčení okamžitě odstraní obsah stránky', { skip }, async () => {
  await p.ev(`location.hash = '#/majetek'`);
  await waitText('.page-majetek', NAME);
  await p.ev(`import('./js/core/lock.js').then(m => m.lockNow()).then(() => true)`);
  await p.wait('.lock-card');
  assert.equal(await p.count('.page-majetek'), 0);
  assert.equal((await bodyText()).includes(NAME), false);
});
