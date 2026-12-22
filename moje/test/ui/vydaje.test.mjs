// Stránka Výdaje v bezhlavém Edge/Chrome nad skutečným serverem (moduly vydaje a ucty): prázdné stavy bez AI,
// import s náhledem a kontrolou zůstatků, neznámé CSV, PDF bez AI, měsíc, pohyby, účty k úhradě s jiným číslem účtu,
// rozvržení 360 a 1440 px s dotykovými cíli a zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import vydaje from '../../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import ucty from '../../../finterm-terminal/hooks/moje/lib/mod/ucty.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'bank');
let a, b, p;

const clearToasts = () => p.ev(`document.querySelectorAll('#toasts .toast').forEach(t=>t.remove());true`);
const settled = () => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`);
async function goto(hash) {
  await clearToasts();
  // rozepsaný formulář z minulého kroku by přechod zastavil dotazem
  await p.ev(`import('/js/core/ui.js').then(m=>{document.querySelectorAll('form.form').forEach(f=>{f.dirty=false});document.querySelectorAll('[data-unsaved]').forEach(x=>delete x.dataset.unsaved);m.closeAllModals();return true})`);
  // stará stránka se označí, aby se nečekalo na obsah, který vzápětí nahradí nové vykreslení
  await p.ev(`(()=>{const b=document.querySelector('#main .page-b');if(b)b.dataset.stara='1';return true})()`);
  await p.ev(`import('/js/core/router.js').then(m=>{m.go(${JSON.stringify(hash)});return true})`);
  await until(async () => (await p.ev('location.hash')) === hash && (await p.ev(`!document.querySelector('#main .page-b')?.dataset.stara`)) && settled(), 8000, hash);
  await sleep(80);
}
/** Soubor do pole pro přetažení (stejně jako myší). */
async function drop(name, buf) {
  await p.ev(`(()=>{const bin=atob(${JSON.stringify(buf.toString('base64'))});const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);
    const dt=new DataTransfer();dt.items.add(new File([u],${JSON.stringify(name)}));
    document.querySelector('#main .drop').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return true})()`);
}
const mainText = () => p.text('#main');
const select = (sel, value) => p.ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [vydaje, ucty] });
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

test('bez dat a bez AI: prázdné stavy s prvním krokem a vysvětlením, co AI přidá', { skip }, async () => {
  await goto('#/vydaje/mesic');
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('#main .page-tabs a')].map(x=>x.textContent)`), ['Měsíc', 'Pohyby', 'Účty k úhradě', 'Předplatná a zálohy', 'Import']);
  const t = await mainText();
  assert.match(t, /Zatím žádné pohyby/);
  assert.match(t, /Bez AI počítače funguje všechno kromě čtení výpisů v PDF/);
  assert.equal(await p.ev(`document.querySelector('#main .empty a.btn')?.getAttribute('href')`), '#/vydaje/import');
  await goto('#/vydaje/ucty');
  assert.match(await mainText(), /Zatím žádné účty k úhradě/);
  assert.match(await mainText(), /nic neplatí ani nevytváří platební příkaz/);
  await goto('#/vydaje/predplatne');
  assert.match(await mainText(), /Zatím žádné pohyby/);
  // PDF bez AI: vysvětlení a doporučení jiného formátu, nic se neodešle
  await goto('#/vydaje/import');
  await drop('vypis.pdf', Buffer.from('%PDF-1.7\nvymyšlený výpis'));
  await p.waitText('#main', 'PDF výpis umí přečíst jen AI počítač');
});

test('import: náhled s kontrolou zůstatků, uložení, opakovaný soubor a výpis, který nesedí', { skip }, async () => {
  await goto('#/vydaje/import');
  await drop('Vypis_6_2026.csv', fs.readFileSync(path.join(FIX, 'fio-vypis.csv')));
  await p.waitText('#main', 'Náhled: Vypis_6_2026.csv');
  const t = await mainText();
  assert.match(t, /10\snových pohybů/);
  assert.match(t, /Zůstatky sedí/);
  assert.match(t, /Fio banka/);
  assert.equal(await p.ev(`document.querySelector('#main .field[data-name="acc0"] select').value`), 'new');
  await p.fill('#main .field[data-name="name0"] input', 'Fio běžný');
  await p.clickText('Uložit pohyby', '#main');
  await p.waitText('#main', 'Výpis je uložený');
  assert.match(await mainText(), /Přidáno 10\snových pohybů, už nahraných 0/);

  // stejný soubor znovu: všechno už je nahrané, účet se vybere sám
  await drop('Vypis_6_2026.csv', fs.readFileSync(path.join(FIX, 'fio-vypis.csv')));
  await p.waitText('#main', 'už nahrané 10');
  assert.match(await mainText(), /Stejný soubor už jste nahráli/);
  assert.notEqual(await p.ev(`document.querySelector('#main .field[data-name="acc0"] select').value`), 'new');

  // druhý účet (RB) s převodem z Fio
  await drop('Pohyby_RB.csv', fs.readFileSync(path.join(FIX, 'rb-pohyby.csv')));
  await p.waitText('#main', 'Náhled: Pohyby_RB.csv');
  assert.match(await mainText(), /Soubor zůstatky neuvádí/);
  await p.clickText('Uložit pohyby', '#main');
  await p.waitText('#main', 'Výpis je uložený');

  // zůstatky nesedí: import se zastaví a řekne proč
  const broken = Buffer.from(fs.readFileSync(path.join(FIX, 'fio-vypis.csv'), 'utf8').replace('33213,79', '33213,80'), 'utf8');
  await drop('poskozeny.csv', broken);
  await p.waitText('#main', 'Import se zastaví');
  await clearToasts();
  await p.clickText('Uložit pohyby', '#main');
  await p.waitText('#main .form-err', 'nedávají konečný zůstatek');
});

test('neznámé CSV: přiřazení sloupců a náhled', { skip }, async () => {
  await goto('#/vydaje/import');
  await drop('jina-banka.csv', Buffer.from('Den;Text;Suma;Měna\n03.06.2026;Kavárna U Příkladu;-89,50;CZK\n05.06.2026;Výplata;25 000,00;CZK\n', 'utf8'));
  await p.waitText('#main', 'Přiřazení sloupců: jina-banka.csv');
  assert.equal(await p.ev(`document.querySelector('#main .field[data-name="date"] select').value`), '0', 'návrh: datum');
  assert.equal(await p.ev(`document.querySelector('#main .field[data-name="amount"] select').value`), '2', 'návrh: částka');
  await select('#main .field[data-name="counterName"] select', '1');
  await p.clickText('Přečíst podle přiřazení', '#main');
  await p.waitText('#main', 'Náhled: jina-banka.csv');
  // banku ani číslo účtu soubor neuvádí: název se nehádá (dřív „CZK“), pole je povinné
  assert.equal(await p.ev(`document.querySelector('#main .field[data-name="name0"] input').value`), '');
  assert.match(await mainText(), /2\snové pohyby/);
});

test('měsíc a pohyby: součty bez převodů, neúplnost, změna kategorie s pravidlem', { skip }, async () => {
  await goto('#/vydaje/mesic?m=2026-06');
  const t = await mainText();
  assert.match(t, /Příjmy\s*45\s012\sKč/);
  assert.match(t, /Výdaje\s*16\s907\sKč/);
  assert.match(t, /Kategorie/);
  assert.match(t, /Největší obchodníci/);
  assert.match(t, /Majitel Bytu/);
  // graf se kreslí až po změření šířky (ResizeObserver)
  await until(() => p.ev(`document.querySelector('#main .chart svg') !== null`), 5000, 'graf kategorií');
  // pohyby: filtr Nezařazené a detail
  await goto('#/vydaje/pohyby?m=2026-06&stav=nezarazene');
  assert.match(await mainText(), /Karel Zkušební/);
  const id = await p.ev(`[...document.querySelectorAll('#main a.rowlink')].find(x=>x.textContent.includes('Karel Zkušební')).getAttribute('href')`);
  await goto(id);
  assert.match(await mainText(), /Zařazení/);
  await select('#main .field[data-name="category"] select', 'restaurace');
  await p.click('#main .field[data-name="applyToSimilar"] input');
  await p.clickText('Uložit', '#main .form');
  await p.waitText('#toasts', 'Uloženo');
  await goto('#/vydaje/pohyby?m=2026-06&stav=nezarazene');
  assert.doesNotMatch(await mainText(), /Karel Zkušební/);
});

test('účty k úhradě: ruční účet, jiné číslo účtu než dříve se potvrzuje zvlášť', { skip }, async () => {
  const propose = a.app.ctx.api.ucty.propose;
  await propose({ vendor: 'Vodárny Ukázkov', amount: 860, due: '2026-12-28', vs: '111', account: '19-2000145399/0800', confirmed: true });
  await propose({ vendor: 'Vodárny Ukázkov', amount: 870, due: '2027-01-28', vs: '112', account: '2000145399/0800', source: { type: 'mail', ref: 'x' } });
  await goto('#/vydaje/ucty');
  const t = await mainText();
  assert.match(t, /K potvrzení/);
  assert.match(t, /jiné číslo účtu, než dodavatel používal dříve/);
  assert.match(t, /K úhradě/);
  await clearToasts();
  await p.ev(`[...document.querySelectorAll('#main .card')].find(c=>c.textContent.includes('K potvrzení')).querySelector('.line-e button').click();true`);
  await p.waitText('#modal-root', 'Jiné číslo účtu než dříve');
  await p.clickText('Potvrdit účet', '#modal-root');
  await p.waitText('#modal-root', 'Toto je potřeba potvrdit');
  await p.click('#modal-root .field[data-name="accountVerified"] input');
  await p.clickText('Potvrdit účet', '#modal-root');
  await p.gone('#modal-root .modal');
  await until(async () => !(await mainText()).includes('K potvrzení'), 5000, 'potvrzeno');
  // ruční účet přes formulář
  await clearToasts();
  await p.clickText('Přidat účet', '#main .page-h');
  await p.wait('#modal-root .field[data-name="vendor"] input');
  await p.fill('#modal-root .field[data-name="vendor"] input', 'Školka Příklad');
  await p.fill('#modal-root .field[data-name="amount"] input', '1 200');
  await p.clickText('Přidat účet', '#modal-root');
  await p.gone('#modal-root .modal');
  await p.waitText('#main', 'Školka Příklad');
});

test('detail účtu se vzdálenou splatností: datum se nezdvojí', { skip }, async () => {
  const { id } = await a.app.ctx.api.ucty.propose({ vendor: 'Plynárny Vzorov', amount: 410, due: '2029-03-15', vs: '913', account: '19-2000145399/0800', confirmed: true });
  await goto(`#/vydaje/ucty/${id}`);
  await p.waitText('#main', 'Plynárny Vzorov');
  // fmt.rel u dne za víc než 60 dní vrací samo datum; dřív se zobrazilo „15. 3. 2029 (15. 3. 2029)“
  assert.equal((await p.text('#main .kv')).match(/15\.\s3\.\s2029/g)?.length, 1);
});

test('rozvržení: 360 a 1440 px bez vodorovného posouvání, dotykové cíle aspoň 40 px', { skip }, async () => {
  const pages = ['vydaje/mesic?m=2026-06', 'vydaje/pohyby?m=2026-06', 'vydaje/ucty', 'vydaje/predplatne', 'vydaje/import'];
  const bad = [], small = [];
  for (const [w, hgt, touch] of [[360, 740, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    for (const pg of pages) {
      await goto(`#/${pg}`);
      await sleep(150);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0) bad.push(`${w}px #/${pg} ${JSON.stringify(m)}`);
      if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px #/${pg}: ${s}`);
    }
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900);
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
});

test('zamčení: pohyby z DOM okamžitě zmizí, po odemčení se vrátí na stejné místo', { skip }, async () => {
  await goto('#/vydaje/pohyby?m=2026-06');
  assert.match(await mainText(), /BILLA/);
  await p.ev(`import('/js/core/lock.js').then(m=>m.lockNow()).then(()=>true)`);
  await p.wait('.lock-card input[type=password]');
  assert.equal(await p.ev(`document.body.textContent.includes('BILLA') || document.body.textContent.includes('Majitel Bytu')`), false, 'nic z výpisu nezůstalo v DOM');
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 10_000);
  await until(() => p.ev(`location.hash.startsWith('#/vydaje/pohyby') && document.querySelector('#main')?.textContent.includes('BILLA')`), 8000, 'návrat na pohyby');
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  const other = p.logs.filter(l => !/Cross-Origin-Opener-Policy|status of (401|403|404|409|422|423)|ERR_FILE_NOT_FOUND/.test(l));
  assert.deepEqual(other, []);
});
