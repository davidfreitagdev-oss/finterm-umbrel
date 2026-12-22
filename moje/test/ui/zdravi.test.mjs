// Stránky Zdraví v bezhlavém Edge/Chrome nad skutečným createApp: všech osm podstránek na 360 px (dotyk) i 1440 px,
// rychlý zápis do deníku, zásoba léku, prevence, nouzová karta s QR a tiskem, K lékaři bez AI a s návrhem AI,
// a zamčení, které obsah odstraní. Bez AI počítače, Dokumentů a Úkolů: stránky musí dávat smysl i tak.
// Izolovaná kopie public/ (startApp({pages})) jen s jádrem a stránkami Zdraví, aby rozpracované stránky jiných modulů test neovlivnily.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import { request } from '../helpers.js';
import zdravi from '../../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const SUBS = ['prehled', 'osa', 'leky', 'vysledky', 'prevence', 'denik', 'k-lekari', 'karta'];
const MINE = ['zdravi', 'zdravi-spolecne', 'zdravi-leky', 'zdravi-vysledky', 'zdravi-prevence', 'zdravi-denik', 'zdravi-lekar'];
const day = n => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

let a, b, p, token, prepId, medId, eventId, markerId;

const call = async (method, target, json) => {
  const r = await request(a.port, method, `/api${target}`, { token, json });
  assert.ok(r.status < 300, `${method} ${target}: ${r.status} ${r.text}`);
  return r.json;
};

before(async () => {
  if (skip) return;
  // izolovaná kopie public/ jen s jádrem (CORE_PAGES v app.mjs) a stránkami Zdraví
  a = await startApp({ modules: [zdravi], pages: MINE });
  const s = await request(a.port, 'POST', '/api/setup', { json: { password: PASSWORD } });
  assert.equal(s.status, 200);
  token = s.json.token;
  // vymyšlená ukázková data
  const prof = await call('PUT', '/zdravi/profil', { rev: null, name: 'Jan Příklad', birthDate: '1975-04-10', sex: 'M', insurer: 'VZP (111)', bloodType: 'A+', bloodTypeSource: 'průkaz dárce', allergies: [{ name: 'Penicilin', reaction: 'otok', severity: 'tezka' }], contacts: [{ name: 'Eva Příkladová', relation: 'manželka', phone: '+420 600 000 000' }], gp: { name: 'MUDr. Ukázka', phone: '+420 500 000 000', address: null } });
  assert.equal(prof.name, 'Jan Příklad');
  medId = (await call('POST', '/zdravi/leky', { name: 'Lék Ukázka 5 mg', dose: '5 mg', schedule: { rano: 1, vecer: 1 }, stock: { count: 6, at: null }, since: '2025-01-01', reason: 'tlak' })).id;
  await call('POST', '/zdravi/leky', { name: 'Vitamín Příklad', schedule: { text: 'podle potřeby' } });
  await call('POST', '/zdravi/lekarnicka', { name: 'Obvaz Ukázka', count: 2, unit: 'ks', expires: day(-10), place: 'koupelna' });
  await call('POST', '/zdravi/nalezy', { date: '2025-05-02', name: 'Glukóza', value: 99, unit: 'mg/dl', refText: '70 - 100', lab: 'Laboratoř Vymyšlená' });
  await call('POST', '/zdravi/nalezy', { date: day(-40), name: 'Glukóza', valueText: '6,1', unit: 'mmol/l', refText: '3,9–5,6', flag: 'H', lab: 'Laboratoř Vymyšlená' });
  await call('POST', '/zdravi/nalezy', { date: day(-40), name: 'Cholesterol', valueText: '5,2', unit: 'mmol/l', lab: 'Laboratoř Vymyšlená' });
  await call('POST', '/zdravi/udalosti', { date: day(-40), type: 'navsteva', title: 'Kontrola u praktika', doctor: 'MUDr. Ukázka', specialty: 'praktický lékař', diagnoses: [], text: 'Kontrola tlaku.' });
  // výsledek s mezemi bez textu (jako z FHIR nebo ze zprávy) a stará zpráva s lékem, který se sám mezi užívané nezapsal
  markerId = (await call('POST', '/zdravi/nalezy', { date: day(-20), name: 'Marker Ukázka', value: 0.012, unit: 'ug/l', lo: 0.005, hi: 0.014 })).id;
  eventId = (await call('POST', '/zdravi/udalosti', { date: '2019-05-01', type: 'navsteva', title: 'Zpráva z interny 2019', diagnoses: [], meds: [{ name: 'Lék Ze Zprávy s dlouhým názvem přípravku 10 mg', dose: '10 mg', schedule: '1-0-0' }] })).id;
  await call('POST', '/zdravi/denik', { date: day(-3), mood: 2, pain: 5, symptoms: [{ name: 'Bolest hlavy', severity: 2 }] });
  await call('POST', '/zdravi/ockovani', { date: '2018-05-01', disease: 'Tetanus', product: 'Tetavax', booster: true });
  await call('PUT', '/zdravi/prevence/ZUB', { lastDone: day(-300) });
  prepId = (await call('POST', '/zdravi/k-lekari', { date: day(5), doctor: 'MUDr. Ukázka', specialty: 'praktický lékař', reason: 'Bolesti hlavy a kontrola tlaku', questions: ['Mám měřit tlak doma?'] })).id;
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await login(a, p);
});

after(async () => {
  await b?.stop();
  await a?.stop();
});

const loaded = sub => until(() => p.ev(`document.querySelector('#main .page-zdravi .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading') && (document.querySelector('.tabs .tab.active')?.dataset.id === ${JSON.stringify(sub)})`), 10_000, `zdraví/${sub}`);
// oznámení z předchozího kroku by mohlo překrýt tlačítko v hlavičce, na které se kliká podle souřadnic
const go = async (hash, sub) => { await p.ev(`document.querySelectorAll('#toasts .toast').forEach(t=>t.remove());location.hash=${JSON.stringify(hash)}`); await loaded(sub); await sleep(80); };
const closeModals = () => p.ev(`document.querySelectorAll('form.form').forEach(f=>{f.dirty=false});[...document.querySelectorAll('#modal-root .modal .modal-h button')].reverse().forEach(b=>b.click());true`);

test('všech osm podstránek bez vodorovného posouvání, s dotykovými cíli aspoň 40 px a bez chyb', { skip }, async () => {
  const bad = [], small = [];
  for (const [w, hgt, touch] of [[360, 740, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    for (const sub of SUBS) {
      await go(`#/zdravi/${sub}`, sub);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0) bad.push(`${w}px ${sub} ${JSON.stringify(m)}`);
      if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px ${sub}: ${s}`);
      await closeModals();
    }
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900);
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
  assert.deepEqual(p.errors, []);
  // hlášku o COOP na http:// píše prohlížeč sám (adresa přes Tailscale není zabezpečený kontext)
  assert.deepEqual(p.logs.filter(l => !/favicon|ERR_NAME_NOT_RESOLVED|Cross-Origin-Opener-Policy/.test(l)), []);
});

test('přehled: co vyžaduje pozornost, profil, vypnuté služby vysvětlené', { skip }, async () => {
  await go('#/zdravi/prehled', 'prehled');
  const text = await p.text('#main');
  assert.match(text, /Vyžaduje pozornost/);
  assert.match(text, /Dochází Lék Ukázka 5 mg/);
  assert.match(text, /V lékárničce jsou prošlé léky/);
  assert.match(text, /Jan Příklad/);
  assert.match(text, /Penicilin/);
  assert.match(text, /Po připojení AI počítače/);
  assert.match(text, /až bude modul Úkoly/);
  assert.match(text, /Rodné číslo ani číslo pojištěnce se do aplikace neukládá/);
  assert.match(text, /nenahrazují lékaře/);
  assert.match(text, /Přehled vašich záznamů, ne lékařské hodnocení/, 'věta u výsledků mimo mez');
  // Dnes ukáže docházející lék i rychlý zápis do deníku
  await p.ev(`location.hash='#/dnes'`);
  await p.waitText('#main', 'Dochází lék Lék Ukázka 5 mg', 10_000);
  assert.ok(await p.ev(`[...document.querySelectorAll('#main a')].some(a=>a.getAttribute('href')==='#/zdravi/denik/novy')`), 'rychlá akce Zapsat do deníku');
});

test('deník: zápis třemi klepnutími', { skip }, async () => {
  await p.size(360, 740);
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await go('#/zdravi/denik/novy', 'denik');
  const t0 = Date.now();
  await p.clickText('Dobře', '#main form');
  await p.clickText('Rýma', '#main form');
  await p.clickText('Uložit zápis', '#main form');
  await p.waitText('#toasts', 'Zapsáno do deníku');
  assert.ok(Date.now() - t0 < 10_000);
  await loaded('denik');
  await p.waitText('#main', 'Rýma (střední)');
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900);
  const entries = await call('GET', '/zdravi/denik');
  assert.ok(entries.some(e => e.mood === 4 && e.symptoms.some(s => s.name === 'Rýma' && s.severity === 2)));
});

test('léky: detail, doplnění zásoby, lékárnička', { skip }, async () => {
  await go(`#/zdravi/leky/${medId}`, 'leky');
  await p.wait('.modal');
  assert.match(await p.text('.modal'), /na\s\d\s(?:dny|den|dní)|spotřebováno/);
  await p.clickText('Doplnit zásobu', '.modal');
  await p.wait('.modal [name=add]');
  await p.fill('.modal [name=add]', '30');
  await p.clickText('Uložit zásobu', '.modal');
  await p.waitText('#toasts', 'Zásoba je uložená');
  await loaded('leky');
  const med = (await call('GET', '/zdravi/leky')).find(m => m.id === medId);
  assert.ok(med.stockState.left >= 30);
  assert.match(await p.text('#lekarnicka'), /Obvaz Ukázka/);
  assert.match(await p.text('#lekarnicka'), /prošlé/);
});

test('výsledky: graf ze stejných jednotek, meze ze zprávy, orientační jen s označením', { skip }, async () => {
  await go('#/zdravi/vysledky', 'vysledky');
  assert.match(await p.text('#main'), /mimo mez/);
  assert.match(await p.text('#main'), /Přehled vašich záznamů, ne lékařské hodnocení/);
  await go('#/zdravi/vysledky/GLC', 'vysledky');
  await p.wait('#main .chart svg');
  assert.match(await p.text('#main'), /převedené na mmol\/l/);
  assert.match(await p.text('#main'), /meze ze zprávy/);
  await go('#/zdravi/vysledky/CHOL', 'vysledky');
  assert.match(await p.text('#main'), /Tato je jen orientační/);
});

test('prevence: doplnění data posledního provedení přepočítá stav', { skip }, async () => {
  await go('#/zdravi/prevence', 'prevence');
  assert.match(await p.text('#main'), /Termín je spočtený z vyhlášky/);
  assert.match(await p.text('#main'), /Doplňte údaje/);
  await p.clickText('Všeobecná preventivní prohlídka', '#main');
  await p.wait('.modal [name=lastDone]');
  await p.ev(`(()=>{const i=document.querySelector('.modal [name=lastDone]');i.value=${JSON.stringify(day(-200))};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await p.clickText('Uložit', '.modal');
  await p.gone('.modal');
  await loaded('prevence');
  const plan = await call('GET', '/zdravi/prevence');
  assert.equal(plan.items.find(i => i.code === 'VPP').status, 'v-terminu');
  assert.match(await p.text('#ockovani'), /Tetanus/);
});

test('nouzová karta: QR jen s textem, tisk, obrázek na zamykací obrazovku, tísňová čísla', { skip }, async () => {
  await go('#/zdravi/karta', 'karta');
  assert.equal(await p.count('#main .sheet-card'), 2);
  assert.equal(await p.count('#main .sheet-card svg.qr, #main .sheet-card .qr'), 1);
  assert.match(await p.text('#main .sheet-card'), /Alergie: Penicilin \(otok\)/);
  assert.match(await p.text('#main'), /Léky: Lék Ukázka 5 mg 5 mg, Vitamín Příklad/);
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('#main a[href^="tel:"]')].map(a=>a.getAttribute('href'))`), ['tel:155', 'tel:112']);
  assert.match(await p.text('#main'), /Tato stránka pomoc nepřivolá/);
  // QR kód nesmí obsahovat adresu: jen text karty
  assert.equal(await p.ev(`document.querySelector('#main').textContent.includes('http')`), false);
  await p.click('#main form [name=qr]');
  await until(() => p.ev(`!document.querySelector('#main .sheet-card .qr')`), 3000, 'QR zmizí');
  await p.click('#main form [name=qr]');
  await p.ev(`window.print = () => {}; true`);
  await p.clickText('Vytisknout kartu', '#main');
  assert.equal(await p.count('#print-root .sheet-card'), 2);
  await p.clickText('Ukázat náhled', '#main');
  await until(() => p.ev(`document.querySelector('#main .lockimg img')?.src.startsWith('blob:')`), 8000, 'náhled obrázku');
});

test('k lékaři: list A4 bez AI, otázky, návrh AI jako návrh s převzetím', { skip }, async () => {
  await go(`#/zdravi/k-lekari/${prepId}`, 'k-lekari');
  assert.equal(await p.count('#main .sheet-a4'), 1);
  const sheet = await p.text('#main .sheet-a4');
  assert.match(sheet, /Bolesti hlavy a kontrola tlaku/);
  assert.match(sheet, /Penicilin/);
  assert.match(sheet, /Lék Ukázka 5 mg/);
  assert.match(sheet, /Mám měřit tlak doma\?/);
  assert.match(await p.text('#main'), /Po připojení AI počítače/);
  await p.fill('#main [name=q]', 'Kdy přijít na kontrolu?');
  await p.clickText('Přidat otázku', '#main');
  await loaded('k-lekari');
  await p.waitText('#main .sheet-a4', 'Kdy přijít na kontrolu?');
  // výsledek, jaký zapíše modul ai: návrh se jen ukáže a převezme se klepnutím
  await a.app.ctx.col('visitPreps').patch(prepId, { ai: { status: 'hotovo', model: 'test', at: new Date().toISOString(), unsure: [], questions: ['Je potřeba upravit dávku?'], timeline: [] } });
  await p.ev(`dispatchEvent(new Event('moje:refresh'));true`);
  await p.waitText('#main', 'návrh AI');
  assert.match(await p.text('#main'), /může obsahovat chyby/);
  assert.doesNotMatch(await p.text('#main .sheet-a4'), /upravit dávku/);
  await p.clickText('Převzít', '#main');
  await p.waitText('#main .sheet-a4', 'Je potřeba upravit dávku?', 8000);
});

test('časová osa: události, výsledky, očkování a změny léků, filtr', { skip }, async () => {
  await go('#/zdravi/osa', 'osa');
  const text = await p.text('#main');
  assert.match(text, /Kontrola u praktika/);
  assert.match(text, /Výsledky \(2\)/);
  assert.match(text, /Očkování: Tetanus/);
  assert.match(text, /Začátek užívání: Lék Ukázka/);
  assert.match(text, /Přehled vašich záznamů, ne lékařské hodnocení/, 'věta u výsledků na časové ose');
  await p.clickText('Očkování', '#main .chips');
  await until(() => p.ev(`!document.querySelector('#main').textContent.includes('Kontrola u praktika')`), 3000, 'filtr');
  await p.clickText('Import péče', '#main');
  await p.waitText('#main', 'Nahrát přehled vykázané péče');
  assert.match(await p.text('#main'), /CSV nebo JSON/);
});

test('výsledky: přidání ve formuláři, úprava beze změny nechá meze ze zprávy', { skip }, async () => {
  p.errors.length = 0;
  await go('#/zdravi/vysledky', 'vysledky');
  await p.clickText('Přidat výsledek', '#main');
  await p.wait('.modal form [name=hodnota]');
  await p.fill('.modal form [name=name]', 'Marker Formulář');
  await p.fill('.modal form [name=hodnota]', '1 234,5');
  await p.fill('.modal form [name=unit]', 'mg/l');
  await p.fill('.modal form [name=refText]', '1 000–2 500');
  await p.clickText('Přidat výsledek', '.modal');
  await p.gone('.modal');
  const added = (await call('GET', '/zdravi/nalezy')).find(l => l.name === 'Marker Formulář');
  assert.deepEqual([added?.value, added?.lo, added?.hi], [1234.5, 1000, 2500]);
  // úprava výsledku s mezemi bez textu: formulář je ukáže přesně a beze změny je nepřepíše zaokrouhlené
  const key = (await call('GET', '/zdravi/vysledky')).items.find(i => i.name === 'Marker Ukázka').key;
  await go(`#/zdravi/vysledky/${key}`, 'vysledky');
  assert.match(await p.text('#main'), /0,005–0,014/);
  await p.click('#main button.rowlink');
  await p.wait('.modal form [name=refText]');
  assert.equal(await p.ev(`document.querySelector('.modal form [name=refText]').value`), '0,005–0,014');
  assert.equal(await p.ev(`document.querySelector('.modal form [name=hodnota]').value`), '0,012');
  await p.clickText('Uložit', '.modal');
  await p.gone('.modal');
  const after = await call('GET', `/zdravi/nalezy/${markerId}`);
  assert.deepEqual([after.value, after.lo, after.hi, after.refText], [0.012, 0.005, 0.014, null]);
  assert.deepEqual(p.errors, []);
});

test('deník: štítek z vlastního vstupu se uloží a příště se nabídne', { skip }, async () => {
  await go('#/zdravi/denik/novy', 'denik');
  assert.match(await p.text('#main form'), /Štítky/);
  await p.clickText('Průměrně', '#main form');
  await p.fill('#main form input[placeholder="nový štítek"]', 'po sportu');
  await p.clickText('Přidat štítek', '#main form');
  await p.clickText('Uložit zápis', '#main form');
  await p.waitText('#toasts', 'Zapsáno do deníku');
  await loaded('denik');
  const entries = await call('GET', '/zdravi/denik');
  assert.ok(entries.some(e => e.mood === 3 && e.tags.includes('po sportu')));
  await p.waitText('#main form', 'po sportu');
  assert.match(await p.text('#main'), /štítky: po sportu/);
});

test('časová osa: lék ze staré zprávy jde převzít do užívaných, okno se vejde na 360 px', { skip }, async () => {
  await p.size(360, 740);
  await go(`#/zdravi/osa/${eventId}`, 'osa');
  await p.wait('.modal');
  assert.match(await p.text('.modal'), /Léky ze zprávy, které nemáte mezi užívanými/);
  assert.equal(await p.ev(`(()=>{const b=document.querySelector('#modal-root .modal .modal-b')||document.querySelector('#modal-root .modal');return b.scrollWidth-b.clientWidth})()`), 0);
  await p.clickText('Převzít', '.modal');
  await p.waitText('#toasts', 'Lék je mezi užívanými');
  await p.size(1440, 900);
  const meds = await call('GET', '/zdravi/leky');
  const taken = meds.find(m => m.name.startsWith('Lék Ze Zprávy'));
  assert.deepEqual([taken?.active, taken?.since, taken?.source?.type], [true, '2019-05-01', 'udalost']);
  await go(`#/zdravi/osa/${eventId}`, 'osa');
  await p.wait('.modal');
  assert.doesNotMatch(await p.text('.modal'), /které nemáte mezi užívanými/);
  await closeModals();
});

test('zamčení okamžitě odstraní zdravotní obsah, tiskový list i náhledy', { skip }, async () => {
  await go('#/zdravi/karta', 'karta');
  await p.ev(`window.print = () => {}; true`);
  await p.clickText('Vytisknout kartu', '#main');
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
  await sleep(150);
  const after = await p.ev(`({page:!!document.querySelector('.page-zdravi'),print:document.querySelector('#print-root').childElementCount,modal:document.querySelector('#modal-root').childElementCount,text:document.body.textContent.includes('Penicilin')||document.body.textContent.includes('Lék Ukázka')})`);
  assert.deepEqual(after, { page: false, print: 0, modal: 0, text: false });
});
