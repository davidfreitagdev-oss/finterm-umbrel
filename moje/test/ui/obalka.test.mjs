// Stránka Obálka pro blízké v bezhlavém Edge/Chrome: potvrzení heslem, předvyplnění, varování před heslem, tisk, zámek.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS, HOST } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import { request } from '../helpers.js';
import obalka from '../../../finterm-terminal/hooks/moje/lib/mod/obalka.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const ANY = { type: 'object', properties: {}, additionalProperties: true };
// náhrada modulů Zdraví a Dokumenty: jen jejich kolekce s vymyšlenými daty
const stub = { name: 'nahrady', init(ctx) { ctx.collection('healthProfile', { comp: 'private', schema: ANY }); ctx.collection('documents', { comp: 'private', schema: ANY, trash: true }); } };
let a, b, p, recoveryKey;

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [stub, obalka] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  const r = await request(a.port, 'POST', '/api/setup', { host: `${HOST}:${a.port}`, json: { password: PASSWORD } });
  recoveryKey = r.json.recoveryKey;
  await a.app.ctx.col('healthProfile').put({ id: 'me', contacts: [{ name: 'Jana Příkladová', relation: 'manželka', phone: '+420 600 000 001' }], gp: { name: 'MUDr. Ukázka', phone: '600 000 003' } });
  await a.app.ctx.col('documents').put({ title: 'Nájemní smlouva', kind: 'smlouva', state: 'potvrzeno' });
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  await p.ev(`sessionStorage.setItem('moje.token', ${JSON.stringify(r.json.token)}); location.hash = '#/obalka'; location.reload(); true`);
  await p.wait('#nav', 15_000);
});
after(async () => { await b?.stop(); await a?.stop(); });

const bodyText = () => p.ev("document.body.innerText.replace(/\\s+/g, ' ')");
const textOf = sel => p.ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent ?? '').replace(/\\s+/g, ' ')`);
const waitText = (sel, t, ms = 8000) => until(async () => (await textOf(sel)).includes(t), ms, `text „${t}“ v ${sel}`);
const overflow = () => p.ev('document.documentElement.scrollWidth - document.documentElement.clientWidth');
const myErrors = () => [...p.errors, ...p.logs].filter(e => /obalka/.test(e) && !/Failed to load resource/.test(e));

async function layout(what) {
  for (const [w, hgt] of [[360, 740], [1440, 900]]) {
    await p.size(w, hgt);
    await sleep(250);
    assert.equal(await overflow(), 0, `${what}: vodorovné posouvání při ${w} px`);
    if (w === 360) assert.deepEqual(await p.ev(SMALL_TARGETS), [], `${what}: malé dotykové cíle při 360 px`);
  }
}

test('bez potvrzení heslem je vidět jen vysvětlení a stav, nic z obsahu', { skip }, async () => {
  await waitText('.page-obalka', 'Otevřít obálku');
  const text = await bodyText();
  assert.match(text, /Obálka se zobrazí jen po zadání hesla/);
  assert.match(text, /Hesla, PIN ani záchranný klíč do obálky nepište/);
  assert.equal(await p.count('#obalka-form'), 0);
  await layout('zamčená obálka');
});

test('po potvrzení heslem: předvyplněné kontakty a smlouvy, varování před heslem, uložení', { skip }, async () => {
  await p.clickText('Otevřít obálku');
  await p.wait('.modal input[type=password]');
  await p.fill('.modal input[type=password]', PASSWORD);
  await p.clickText('Potvrdit', '.modal');
  await p.wait('#obalka-form');
  assert.match(await p.ev(`document.querySelector('textarea[name=kontakty]').value`), /Jana Příkladová \(manželka\): \+420 600 000 001\nMUDr\. Ukázka \(praktický lékař\): 600 000 003/);
  assert.match(await p.ev(`document.querySelector('textarea[name=smlouvy]').value`), /Nájemní smlouva – smlouva; originál: \[doplnit, kde je\]/);
  assert.match(await bodyText(), /Předvyplnili jsme kontakty/);

  await p.click('textarea[name=klic]');
  await p.type('Vytištěný klíč je v trezoru v ložnici.');
  await p.click('textarea[name=ucty]');
  await p.type('Banka Ukázka, běžný účet.\nheslo: Kocour2024!');
  await waitText('#obalka-form', 'Část „Účty a pojištění“, 2. řádek: vypadá to jako heslo nebo PIN.');
  await p.clickText('Uložit obálku');
  await p.waitText('.modal', 'Uložit i text, který vypadá jako heslo?');
  await p.clickText('Zrušit', '.modal');
  await waitText('#obalka-form', 'vypadá jako heslo nebo PIN');
  // oprava: místo hesla jen kde je
  await p.ev(`(() => { const t = document.querySelector('textarea[name=ucty]'); t.value = 'Banka Ukázka, běžný účet. Přístup zná manželka.'; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await p.clickText('Uložit obálku');
  await p.waitText('#toasts', 'Obálka je uložená');
  await waitText('.page-obalka', 'Naposledy zkontrolovaná');
  await layout('vyplněná obálka');
});

test('záchranný klíč opsaný přes tři řádky stránka hned označí a server ho neuloží', { skip }, async () => {
  const setKlic = v => p.ev(`(() => { const t = document.querySelector('textarea[name=klic]'); t.value = ${JSON.stringify(v)}; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const saved = await p.ev(`document.querySelector('textarea[name=klic]').value`);
  const g = recoveryKey.replace(/-/g, '').match(/.{1,4}/g);
  await setKlic(`Záchranný klíč:\n${g.slice(0, 3).join(' ')}\n${g.slice(3, 6).join(' ')}\n${g.slice(6).join(' ')}`);
  await waitText('#obalka-form', 'Část „Kde je záchranný klíč“, 2. řádek: vypadá to jako záchranný klíč.');
  await p.clickText('Uložit obálku');
  await waitText('.page-obalka', 'je záchranný klíč. Do obálky ho nepište');
  assert.equal(a.app.ctx.col('obalka').get('obalka').sections.klic, saved, 'na serveru zůstal starý text');
  assert.equal((await bodyText()).includes(g[1]), false, 'klíč se v hlášce neopakuje');
  await setKlic(saved);
  await until(async () => !(await textOf('#obalka-form')).includes('vypadá to jako záchranný klíč'), 8000, 'varování zmizí');
});

test('tisk: uložená verze s datem, bez hesel; zamčení obsah odstraní', { skip }, async () => {
  await p.ev('window.print = () => {}; true');
  await p.clickText('Vytisknout obálku');
  await waitText('#print-root', 'Obálka pro blízké');
  const printed = await textOf('#print-root');
  assert.match(printed, /Vytištěno \d{1,2}\. \d{1,2}\. \d{4}/);
  assert.match(printed, /Vytištěný klíč je v trezoru v ložnici\./);
  assert.match(printed, /Hesla ani záchranný klíč v obálce nejsou/);
  assert.doesNotMatch(printed, /Kocour/);
  assert.deepEqual(myErrors(), []);

  await p.ev(`import('./js/core/lock.js').then(m => m.lockNow()).then(() => true)`);
  await p.wait('.lock-card');
  assert.equal(await p.count('#obalka-form'), 0);
  assert.equal((await bodyText()).includes('trezoru v ložnici'), false);
  assert.equal(await p.ev(`document.getElementById('print-root').textContent.length`), 0, 'zamčení vyprázdní i tiskový list');
});
