// Nálezy z průchodu před vydáním, v bezhlavém Edge/Chrome nad skutečným serverem se všemi moduly: strop přihlášení 12 hodin,
// ztracený rozepsaný text, záložky na telefonu, stav Home Assistantu a Googlu, upozornění, záloha, Koš, zrušené účty, součty po
// měnách, import výpisu, návrat na filtrované pohyby, úlohy, které AI počítač neumí, a odsazení seznamů na telefonu.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import { fakeFetch, request } from '../helpers.js';
import { createWorkerSim } from '../worker-sim.mjs';
import allModules from '../../../finterm-terminal/hooks/moje/lib/modules.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const HA = 'http://10.21.0.1:8123';
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const TODAY = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
const plusDays = n => new Date(Date.now() + n * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
const ha = { ok: false };
const fetchImpl = fakeFetch((url, init) => {
  if (url.startsWith('https://ntfy.example.org/')) return new Response('{}', { status: 403 });
  if (!url.startsWith(HA)) return null;
  if (!ha.ok) return new Response('401: Unauthorized', { status: 401 });
  return url === `${HA}/api/states` ? [{ entity_id: 'sensor.obyvak', state: '21.5', attributes: { friendly_name: 'Obývák' }, last_changed: new Date().toISOString(), last_updated: new Date().toISOString() }] : { message: 'API running.' };
});

let a, b, p, token;
const call = async (method, target, json) => {
  const r = await request(a.port, method, target, { token, ...(json === undefined ? {} : { json }) });
  assert.ok(r.status < 300, `${method} ${target}: ${r.status} ${r.text?.slice(0, 200)}`);
  return r.json;
};
const settled = () => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`);
async function go(hash, ready) {
  await p.ev(`document.getElementById('toasts').replaceChildren()`);
  await p.ev(`import('/js/core/ui.js').then(m=>{document.querySelectorAll('form.form').forEach(f=>{f.dirty=false});document.querySelectorAll('[data-unsaved]').forEach(x=>delete x.dataset.unsaved);m.closeAllModals();return true})`);
  await p.ev(`(()=>{const x=document.querySelector('#main .page-b');if(x)x.dataset.stara='1';return true})()`);
  await p.ev(`Promise.all([import('/js/core/router.js')]).then(([m])=>{location.hash===${JSON.stringify(hash)}?m.refresh():(location.hash=${JSON.stringify(hash)});return true})`);
  await until(async () => (await p.ev(`!document.querySelector('#main .page-b')?.dataset.stara`)) && settled(), 10_000, hash);
  if (ready) await p.waitText('#main', ready, 10_000);
  await sleep(60);
}
const main = () => p.text('#main');
const field = name => `.field[data-name="${name}"]`;
async function drop(name, buf) {
  await p.ev(`(()=>{const bin=atob(${JSON.stringify(buf.toString('base64'))});const u=Uint8Array.from(bin,c=>c.charCodeAt(0));const dt=new DataTransfer();dt.items.add(new File([u],${JSON.stringify(name)}));
    document.querySelector('#main .drop').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return true})()`);
}
const shoot = async name => { if (process.env.SNIMKY) fs.writeFileSync(path.join(process.env.SNIMKY, `${name}.png`), await p.shot()); };

before(async () => {
  if (skip) return;
  a = await startApp({ modules: allModules, fetchImpl });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  token = await login(a, p);
});
after(async () => { await b?.stop(); await a?.stop(); });

test('Dnes bez dat: přímé odkazy na připojení pošty, kalendáře a první úkol', { skip }, async () => {
  await go('#/dnes');
  const links = await p.ev(`[...document.querySelectorAll('#main .empty a')].map(x=>[x.textContent.trim(),x.getAttribute('href')])`);
  assert.deepEqual(links, [['Připojit poštu', '#/nastaveni/posta'], ['Připojit kalendář', '#/nastaveni/kalendare'], ['Zapsat první úkol', '#/ukoly']]);
  await shoot('dnes-prazdne-1440');
});

test('Zdraví bez profilu: dlaždice Prevence neříká „nic k vyřízení“', { skip }, async () => {
  await go('#/zdravi');
  const tile = () => p.ev(`[...document.querySelectorAll('#main .stat')].find(x=>x.textContent.startsWith('Prevence')).textContent`);
  assert.match(await tile(), /chybí údaje.*doplňte datum narození a pohlaví/);
  await call('PUT', '/api/zdravi/profil', { birthDate: '1980-05-10', sex: 'M' });
  await go('#/zdravi');
  assert.match(await tile(), /chybí údaje.*u \d+\sprohlídek chybí datum poslední návštěvy/);
});

test('telefon 390 px: vybraná záložka je po otevření adresy celá vidět', { skip }, async () => {
  await p.size(390, 844);
  for (const hash of ['#/zdravi/denik', '#/zdravi/k-lekari', '#/vydaje/import']) {
    await go(hash);
    await until(() => p.ev(`(()=>{const t=document.querySelector('#main .tabs [aria-selected="true"], #main .tabs [aria-current]');if(!t)return false;const r=t.getBoundingClientRect(),q=t.closest('.tabs').getBoundingClientRect();return r.left>=q.left-1&&r.right<=q.right+1})()`), 3000, `záložka ${hash}`);
  }
  await shoot('zalozky-390');
  await p.size(1440, 900);
});

test('Koš: smazané záznamy jdou v Nastavení obnovit i smazat natrvalo, dialog říká, kde je', { skip }, async () => {
  const t = await call('POST', '/api/tasks', { title: 'Zavolat instalatérovi' });
  const n = await call('POST', '/api/poznamky', { text: 'Heslo k wifi na chatě' });
  await call('DELETE', `/api/tasks/${t.id}`);
  await call('DELETE', `/api/poznamky/${(n.note ?? n).id}`);
  await go('#/nastaveni/kos', 'Zavolat instalatérovi');
  assert.match(await main(), /Heslo k wifi na chatě/);
  await shoot('kos-1440');
  await p.size(390, 844);
  await sleep(100);
  assert.equal(await p.ev(`document.querySelector('#main').scrollWidth-document.querySelector('#main').clientWidth`), 0);
  await shoot('kos-390');
  await p.size(1440, 900);
  await p.ev(`[...document.querySelectorAll('.bin-row')].find(x=>x.textContent.includes('Zavolat')).querySelector('button').click()`);
  await until(async () => (await call('GET', '/api/tasks')).some(x => x.title === 'Zavolat instalatérovi'), 5000, 'obnovený úkol');
  await until(async () => !/Zavolat instalatérovi/.test(await main()), 5000, 'úkol zmizel z koše');
  await p.ev(`[...document.querySelectorAll('.bin-row')].find(x=>x.textContent.includes('wifi')).querySelectorAll('button')[1].click()`);
  await p.waitText('.modal', 'Smazat záznam natrvalo?');
  await p.ev(`[...document.querySelectorAll('.modal button')].find(x=>x.textContent.trim()==='Smazat natrvalo').click()`);
  await until(() => p.ev(`!!document.querySelector('.modal input[type=password]')||document.querySelector('#main').textContent.includes('Koš je prázdný')`), 8000, 'heslo nebo hotovo');
  if (await p.count('.modal input[type=password]')) { await p.fill('.modal input[type=password]', PASSWORD); await p.key('Enter'); }
  await p.waitText('#main', 'Koš je prázdný', 10_000);
  // dialog u smazání řekne, kde záznam najdete
  await go('#/ukoly', 'Zavolat instalatérovi');
  await p.click('#main .line-wrap [aria-haspopup="menu"]');
  await p.clickText('Přesunout do koše', '.menu-pop');
  await p.waitText('#modal-root', 'Nastavení → Koš');
});

test('Koš: všechny druhy záznamů mají čitelný název a jdou obnovit', { skip }, async () => {
  const at = new Date().toISOString();
  const made = [
    ['/api/terminy', { title: 'Konec záruky pračky', date: plusDays(40), kind: 'jine' }, 'Konec záruky pračky'],
    ['/api/ucty', { vendor: 'Kominík Příklad', amount: 890, currency: 'CZK', due: plusDays(9) }, 'Kominík Příklad'],
    ['/api/kalendar/udalosti', { title: 'Oběd s Janem Příkladem', date: plusDays(3), time: '09:30' }, ' 9:30 · Moje události'],
    ['/api/cesty', { title: 'Vídeň na víkend' }, 'Vídeň na víkend'],
    ['/api/cesty-polozky', { kind: 'vlak', title: 'RJ 75 Praha – Vídeň', start: { local: `${plusDays(20)}T08:00`, tz: 'Europe/Prague' } }, 'RJ 75 Praha – Vídeň'],
    ['/api/zdravi/udalosti', { date: TODAY, type: 'navsteva', title: 'Kontrola u oční' }, 'Kontrola u oční'],
    ['/api/zdravi/leky', { name: 'Vzorolan 20 mg' }, 'Vzorolan 20 mg'],
    ['/api/zdravi/lekarnicka', { name: 'Náplasti' }, 'Náplasti'],
    ['/api/zdravi/nalezy', { date: TODAY, name: 'Glukóza', value: 5.4, unit: 'mmol/l' }, '5,4 mmol/l'],
    ['/api/zdravi/ockovani', { date: TODAY, disease: 'tetanus', product: 'Vzorovax' }, 'Vzorovax'],
    ['/api/zdravi/denik', { date: TODAY, mood: 4, note: 'Dobře vyspaný' }, 'Dobře vyspaný'],
    ['/api/zdravi/k-lekari', { reason: 'Bolest kolene při chůzi' }, 'Bolest kolene při chůzi'],
    ['/api/zarizeni/mereni', { kind: 'tlak', at, value: 125, value2: 82 }, 'Krevní tlak 125/82'],
    ['/api/zeptat', { q: 'Kdy končí záruka pračky?' }, 'Kdy končí záruka pračky?'],
  ];
  const ids = [];
  for (const [target, body] of made) {
    const r = await call('POST', target, body), id = r.id ?? r.item?.id ?? r.bill?.id;
    assert.ok(id, `${target}: ${JSON.stringify(r).slice(0, 150)}`);
    ids.push([target, id]);
    await call('DELETE', `${target}/${id}`);
  }
  await go('#/nastaveni/kos', 'Vlastní koš mají');
  const text = (await main()).replace(/\s+/g, ' ');
  for (const [target, , shown] of made) assert.ok(text.includes(shown), `${target}: chybí „${shown}“`);
  assert.match(text, /Kalendář.*Oběd s Janem Příkladem/);
  assert.doesNotMatch(text, /undefined|null|NaN|Invalid|nepodařilo načíst|jde vrátit jen hned/);
  await shoot('kos-vse-1440');
  for (let left = made.length; left > 0; left--) {
    await until(async () => (await p.count('#main .bin-row')) === left, 6000, `zbývá ${left} záznamů`);
    await p.ev(`document.querySelector('#main .bin-row button').click()`);
  }
  await p.waitText('#main', 'Koš je prázdný', 6000);
  // zpátky mezi živými; pro další kroky testu se data uklidí
  for (const [target, id] of ids) await call('DELETE', `${target}/${id}`);
});

test('účty: součet po měnách, zrušený účet je dohledatelný a jde vrátit', { skip }, async () => {
  await call('POST', '/api/ucty', { vendor: 'Elektrárny Příklad', amount: 1500.5, currency: 'CZK', due: plusDays(5), vs: '1001' });
  await call('POST', '/api/ucty', { vendor: 'Hosting Beispiel', amount: 49.9, currency: 'EUR', due: plusDays(6), vs: '1002' });
  await call('POST', '/api/ucty', { vendor: 'Vodárny s velmi dlouhým obchodním názvem a pobočkou v Příkladově', amount: null, currency: 'CZK', due: plusDays(7), vs: '1003' });
  await go('#/vydaje/ucty', 'Hosting Beispiel');
  assert.match(await main(), /celkem 1\s500,50\sKč \+ 49,90\s€ \(1\súčet bez částky\)/);
  await shoot('ucty-1440');
  await p.size(390, 844);
  await sleep(100);
  // název účtu má na telefonu aspoň 60 % šířky řádku, částka a tlačítko jsou pod ním
  const share = await p.ev(`Math.min(...[...document.querySelectorAll('#main .line-wrap')].map(w=>w.querySelector('.line-m').getBoundingClientRect().width/w.getBoundingClientRect().width))`);
  assert.ok(share >= 0.6, `název má jen ${Math.round(share * 100)} % šířky`);
  await shoot('ucty-390');
  await p.size(1440, 900);
  const bill = (await call('GET', '/api/ucty')).find(x => x.vendor === 'Hosting Beispiel');
  await go(`#/vydaje/ucty/${bill.id}`, 'Hosting Beispiel');
  await p.click('#main .menu [aria-haspopup="menu"]');
  await p.clickText('Zrušit (nebudu platit)', '.menu-pop');
  await p.waitText('#toasts', 'Zrušené');
  await go('#/vydaje/ucty', 'Zrušené (1)');
  await p.ev(`(()=>{const d=[...document.querySelectorAll('#main .collapse')].find(x=>x.textContent.includes('Zrušené (1)'));d.open=true;d.querySelector('a[href*="ucty/"]').click();return true})()`);
  await p.waitText('#main', 'Vrátit mezi účty k úhradě');
  await p.clickText('Vrátit mezi účty k úhradě', '#main');
  await until(async () => (await call('GET', '/api/ucty')).some(x => x.vendor === 'Hosting Beispiel' && x.state === 'kuhrade'), 5000, 'účet zpátky k úhradě');
  await p.waitText('#toasts', 'Účet je zpátky mezi účty k úhradě');
  await p.waitText('#main', 'Hosting Beispiel');
  assert.deepEqual((await call('GET', '/api/ucty')).filter(x => x.vendor === 'Hosting Beispiel').map(x => x.id), [bill.id], 'tentýž účet, ne nový');
  assert.deepEqual((await call('GET', '/api/ucty?smazane=1')).filter(x => x.vendor === 'Hosting Beispiel'), [], 'v koši nic nezůstalo');
  await until(async () => !/Vrátit mezi účty k úhradě/.test(await main()), 5000, 'detail po vrácení');
});

test('import výpisu: historie se po uložení ukáže hned, z detailu pohybu se vrátí stejný filtr', { skip }, async () => {
  await go('#/vydaje/import');
  await drop('Vypis.csv', fs.readFileSync(path.join(FIX, 'bank', 'fio-vypis.csv')));
  await p.waitText('#main', 'Náhled: Vypis.csv');
  await p.fill(`#main ${field('name0')} input`, 'Fio běžný');
  await p.clickText('Uložit pohyby', '#main');
  await p.waitText('#main', 'Výpis je uložený');
  await until(() => p.ev(`[...document.querySelectorAll('#main .card')].some(c=>c.textContent.startsWith('Historie importů')&&c.textContent.includes('Vypis.csv'))`), 5000, 'historie s novým importem');
  const txn = (await call('GET', '/api/vydaje/pohyby')).items[0];
  const filter = `#/vydaje/pohyby?m=${txn.date.slice(0, 7)}&stav=nezarazene`;
  await go(filter);
  await p.size(390, 844);
  await sleep(100);
  const gap = await p.ev(`(()=>{const t=document.querySelector('#main .card-b.flush .t tbody tr');if(!t)return null;const c=t.closest('.card').getBoundingClientRect(),x=t.querySelector('.prim');const r=document.createRange();r.selectNodeContents(x);return r.getBoundingClientRect().left-c.left})()`);
  assert.ok(gap === null || gap >= 10, `text řádku je ${gap} px od kraje karty`);
  await shoot('pohyby-390');
  await p.size(1440, 900);
  if (gap === null) return;
  await p.click('#main .t tbody a');
  await p.waitText('.page', 'Zpět na pohyby');
  await p.clickText('Zpět na pohyby', '.page');
  await until(() => p.ev(`location.hash.includes('stav=nezarazene')&&!location.hash.includes('/pohyby/')`), 5000, 'návrat s filtrem');
});

test('Home Assistant: „připojeno“ až po úspěšném spojení, s neplatným tokenem varování', { skip }, async () => {
  await call('POST', '/api/potvrdit', { password: PASSWORD });
  await call('PUT', '/api/domacnost/pripojeni', { url: HA, token: 'neplatny.token.xxxxxxxxxxxxxxxxxxxx' });
  const badges = () => p.ev(`[...document.querySelectorAll('#main .badge')].map(x=>x.textContent.trim())`);
  await go('#/nastaveni/domacnost');
  await until(async () => (await badges()).includes('token uložený, spojení se nepodařilo'), 8000, 'štítek o chybě');
  assert.ok(!(await badges()).includes('připojeno'));
  await go('#/domacnost');
  assert.doesNotMatch(await main(), /je připojený/);
  ha.ok = true;
  await go('#/nastaveni/domacnost');
  await p.clickText('Vyzkoušet spojení', '#main');
  await until(async () => (await badges()).includes('připojeno'), 8000, 'štítek připojeno');
});

test('Google: k rozpracovanému souhlasu se jde vrátit a vložit adresu', { skip }, async () => {
  await call('POST', '/api/potvrdit', { password: PASSWORD });
  await call('POST', '/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: 'GOCSPX-ukazkovyTajnyKlic000000000' });
  await go('#/nastaveni/google', 'Vložit adresu');
  await p.ev(`[...document.querySelectorAll('#google-mail button')].find(x=>x.textContent.trim()==='Vložit adresu').click()`);
  await p.waitText('.modal', 'Připojení už je rozpracované');
  assert.match(await p.ev(`document.querySelector('.modal a.ext').getAttribute('href')`), /^https:\/\/accounts\.google\.com\/.*state=/, 'odkaz na souhlas');
  assert.equal(await p.count('.modal textarea, .modal input:not([type=file])') > 0, true, 'pole pro adresu');
  assert.doesNotMatch(await p.text('.modal'), /Client secret/, 'krok s klientem se přeskočí');
});

test('záznam přístupů: varování před cizími pokusy počítá jen odemčení, chybné potvrzení v odemčené aplikaci zvlášť', { skip }, async () => {
  const add = async (kind, n) => { for (let i = 1; i <= n; i++) await a.app.ctx.audit(kind, { count: i }); };
  const tile = () => p.ev(`[...document.querySelectorAll('#main .stat')].find(x=>x.textContent.startsWith('Chybné pokusy o odemčení'))?.textContent`);
  await add('trezor.chybne-potvrzeni', 6);
  await go('#/nastaveni/zabezpeceni', 'Chybné pokusy o odemčení za 7 dní');
  assert.match(await tile(), /0.*žádné; v odemčené aplikaci 6\schybných potvrzení/);
  assert.match(await main(), /Chybné heslo při potvrzení v odemčené aplikaci/);
  assert.doesNotMatch(await main(), /hodně chybných pokusů/);
  await add('trezor.chybny-pokus', 5);
  await go('#/nastaveni/zabezpeceni', 'V posledních dnech bylo hodně chybných pokusů o odemčení');
  assert.match(await tile(), /5.*zkontrolujte, zda jste to byli vy/);
});

test('upozornění: téma ntfy s mezerou a diakritikou má srozumitelnou hlášku u pole', { skip }, async () => {
  await go('#/nastaveni/upozorneni');
  await p.click(`#main ${field('channel')} input[value="ntfy"]`);
  await p.wait(`#main ${field('ntfyUrl')}:not([hidden])`);
  await p.fill(`#main ${field('ntfyUrl')} input`, 'https://ntfy.example.org');
  await p.fill(`#main ${field('ntfyTopic')} input`, 'moje téma');
  await p.ev(`document.querySelector('#main ${field('ntfyUrl')} input').form.querySelector('button[type=submit]').click(); true`);
  await until(async () => /bez háčků a čárek/.test(await p.text(`#main ${field('ntfyTopic')}`)), 5000, 'hláška u tématu');
});

test('upozornění: neúplný kanál se neuloží mlčky a chyba odeslání je slovy', { skip }, async () => {
  await go('#/nastaveni/upozorneni');
  await p.click(`#main ${field('channel')} input[value="ntfy"]`);
  await p.wait(`#main ${field('ntfyUrl')}:not([hidden])`);
  await p.ev(`document.querySelector('#main ${field('ntfyUrl')} input').form.querySelector('button[type=submit]').click(); true`);
  await until(() => p.ev(`!!document.querySelector('#main ${field('ntfyUrl')} [aria-invalid="true"]')`), 4000, 'chyba u adresy');
  assert.equal((await call('GET', '/api/nastaveni')).notify.channel, 'none');
  await call('POST', '/api/potvrdit', { password: PASSWORD });
  await call('PUT', '/api/nastaveni', { notify: { channel: 'ntfy', ntfy: { url: '', topic: 'moje-tema-42', token: '' } } });
  await go('#/nastaveni/upozorneni');
  assert.match(await main(), /Vybranému kanálu chybí adresa nebo token/);
  await call('PUT', '/api/nastaveni', { notify: { channel: 'ntfy', ntfy: { url: 'https://ntfy.example.org', topic: 'moje-tema-42', token: '' } } });
  await go('#/nastaveni/upozorneni');
  assert.doesNotMatch(await main(), /Vybranému kanálu chybí/);
  await p.clickText('Poslat zkušební', '#main');
  await until(() => p.ev(`document.body.textContent.includes('server odmítl přístup (403)')`), 8000, 'důvod slovy');
  await call('PUT', '/api/nastaveni', { notify: { channel: 'none' } });
});

test('AI počítač bez OCR: čekající dokument říká, co chybí, a stav netvrdí, že AI pracuje', { skip }, async () => {
  await call('POST', '/api/potvrdit', { password: PASSWORD });
  const sim = createWorkerSim({ port: () => a.port, caps: { ocr: false, llm: true, stt: false }, handlers: {} });
  try {
    await sim.pair((await call('POST', '/api/worker/kod', {})).code);
    await call('POST', '/api/worker/schvalit', { workerId: sim.workerId });
    sim.start();
    await until(async () => (await call('GET', '/api/worker')).caps?.ocr === false, 8000, 'schopnosti workeru');
    const up = await request(a.port, 'POST', '/api/blobs?comp=private', { token, body: Buffer.from('%PDF-1.4\n%sken bez textu\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'sken.pdf' } });
    await call('POST', '/api/dokumenty', { files: [{ blobId: up.json.blobId ?? up.json.id, name: 'sken.pdf' }] });
    await until(async () => (await call('GET', '/api/worker')).perKind?.ocr?.waiting >= 1, 8000, 'čekající OCR');
    await p.goto(`${a.url}?ai=1#/dokumenty/potvrdit`, `!!document.querySelector('#nav')`);
    await p.waitText('#main', 'AI počítač neumí číst dokumenty (OCR)', 10_000);
    assert.doesNotMatch(await main(), /právě čte/);
    const [doc] = await call('GET', '/api/dokumenty');
    await go(`#/dokumenty/vse/${doc.id}`, 'AI počítač neumí číst dokumenty (OCR)');
    await go('#/dokumenty/vse', 'AI počítač to neumí');
    await go('#/nastaveni/ai', 'marně');
    assert.doesNotMatch(await main(), /AI počítač pracuje \(/);
  } finally { await sim.stop(); }
});

test('Datová schránka: po prvním nahrání už netvrdí „Zatím žádné datové zprávy“', { skip }, async () => {
  await go('#/datovka', 'Zatím žádné datové zprávy');
  await drop('zprava.zfo', fs.readFileSync(path.join(FIX, 'datovka', 'prijata-isds-ber.zfo')));
  await p.waitText('#main', 'Zobrazit archiv', 15_000);
  assert.doesNotMatch(await main(), /Zatím žádné datové zprávy/);
});

test('strop 12 hodin: varování 5 minut předem s časem konce, po zamčení pravdivý důvod a zmínka o ztraceném textu', { skip }, async () => {
  const at = Date.now() - (12 * 3600e3 - 4 * 60e3);
  await p.ev(`sessionStorage.setItem('moje.session', JSON.stringify({createdAt:${at},minutes:15})); true`);
  await p.goto(`${a.url}?strop=1#/nastaveni/upozorneni`, `!!document.querySelector('#nav')`);
  await p.waitText('#toasts', 'Přihlášení trvá nejvýš 12 hodin a skončí v', 6000);
  await p.wait('#main .field input');
  await p.ev(`(()=>{const f=document.querySelector('#main form.form');f.dirty=true;const i=f.querySelector('input:not([type=radio]):not([type=checkbox])');i.value='x';i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  await p.ev(`(()=>{const real=Date.now.bind(Date);Date.now=()=>real()+4*60e3+2e3;return true})()`);
  await p.waitText('.lock-card .notice', 'Přihlášení trvá nejvýš 12 hodin', 6000);
  const text = await p.text('.lock-card .notice');
  assert.doesNotMatch(text, /nečinnosti/);
  assert.match(text, /Rozepsaný text se neuložil\./);
});

test('texty: návod Home Assistantu, záloha, oprava instalace, pošta, FinTerm a sloupec s mediánem', { skip }, async () => {
  const src = f => fs.readFileSync(path.join(process.env.MOJE_UI_PUBLIC || path.join(FIX, '..', '..', '..', 'finterm-terminal', 'hooks', 'moje', 'public'), 'js', 'pages', f), 'utf8');
  assert.match(src('nastaveni-domacnost.js'), /Create token \(Vytvořit token\)/);
  assert.match(src('nastaveni-upozorneni.js'), /Ukazovat v ranním přehledu denní pohyb portfolia/);
  assert.match(src('nastaveni-o-aplikaci.js'), /Odinstalace ale smaže všechna data FinTermu i části Moje/);
  assert.doesNotMatch(src('posta.js'), /href\('dokumenty', 'datovka'\)|Dokumentů → Datová schránka/);
  assert.doesNotMatch(src('vydaje-mesic.js'), /Medián 6 měsíců/);
  assert.match(src('vydaje-import.js'), /Smažou se \$\{i\.added\} pohyby přidané/);
  assert.doesNotMatch(src('vydaje-predplatne.js'), /'Pravidelná platba zdražila'/);
});

test('telefon 390 px: návod s dlouhou adresou se v okně nemusí posouvat do strany', { skip }, async () => {
  await p.goto(`${a.url}?navod=1`, `!!document.querySelector('.lock-card input[type=password], #nav')`);
  await p.size(390, 844);
  if (!(await p.count('#nav'))) { await p.fill('.lock-card input[type=password]', PASSWORD); await p.key('Enter'); await p.wait('#nav', 15_000); }
  await p.ev(`location.hash='#/zarizeni'`);
  await p.waitText('#main', 'Nastavit telefon', 10_000);
  await p.clickText('Nastavit telefon', '#main');
  await p.wait('.modal .modal-b');
  await until(() => p.ev(`document.querySelectorAll('.modal code').length>0`), 8000, 'adresa v návodu');
  await sleep(200);
  await shoot('telefon-navod-390');
  assert.equal(await p.ev(`(()=>{const m=document.querySelector('.modal .modal-b');return m.scrollWidth-m.clientWidth})()`), 0);
  await p.size(1440, 900);
});

test('bez chyb v konzoli', { skip }, () => {
  assert.deepEqual((p.errors ?? []).filter(e => !/Failed to load resource/.test(e)), []);
});
