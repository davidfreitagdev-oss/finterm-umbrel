// Jádro rozhraní v bezhlavém Edge/Chrome nad skutečným createApp (adresa *.ts.net přes http = bez zabezpečeného kontextu).
// Testy na sebe navazují: první nastavení, Dnes, formuláře, 409, potvrzení heslem, Esc, nový záchranný klíč, rozvržení, texty,
// čekání v potvrzení heslem, zámek, odemčení, nečinnost, obnova, čekání po chybách.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';

const NEW_PASSWORD = 'zelený slon skáče 73';
const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const iso = h => new Date(Date.now() + h * 3600e3).toISOString();
const TODAY = [
  { id: 'a1', kind: 'ucet', title: 'Zaplatit zálohu na elektřinu', sub: 'Elektrárny Příklad · 1 850 Kč', date: iso(0).slice(0, 10), urgency: 3, link: '#/test', action: { label: 'Zaplaceno', path: '/testy-hotovo/a1', done: 'Označeno jako zaplacené' } },
  { id: 'a2', kind: 'ucet', title: 'Zaplatit pojistku', sub: 'Pojišťovna Ukázka', date: iso(0).slice(0, 10), urgency: 3, link: '#/test' },
  { id: 'b1', kind: 'schuzka', title: 'Zubní prohlídka', at: iso(2), urgency: 2, link: '#/test' },
  ...[1, 2, 3, 4, 5, 6, 7, 8].map(i => ({ id: `c${i}`, kind: 'posta', title: `Zpráva ${i}`, at: iso(-24 * i), urgency: 1, link: '#/test' })),
  { id: 'd1', kind: 'neznamy', title: 'Odkaz na neexistující stránku', urgency: 0, link: '#/neni-tu' },
  // řídicí znak U+202E by obrátil zobrazení názvu přílohy na „exe.pdf“
  { id: 'd2', kind: 'dokument', title: '‮fdp.exe', sub: 'faktura‮gnp.exe', urgency: 0, link: '#/test' },
];

let a, b, p, key;

before(async () => {
  if (skip) return;
  a = await startApp({ today: structuredClone(TODAY) });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
});
after(async () => { await b?.stop(); await a?.stop(); });

const token = () => p.ev(`sessionStorage.getItem('moje.token')`);
const beforeUnloadBlocked = () => p.ev(`(()=>{const e=new Event('beforeunload',{cancelable:true});window.dispatchEvent(e);return e.defaultPrevented})()`);
const keyFromScreen = () => p.ev(`[...document.querySelectorAll('.keyg')].map(e=>e.lastChild.textContent).join('-')`);
/** Telefon 360 px při přiblížení 125 % (288 px šířky stránky): obrazovka zámku se nesmí posouvat do strany. */
async function fitsNarrow(what) {
  await p.size(288, 640);
  await sleep(150);
  const over = await p.ev(`(()=>{const m=document.querySelector('main.lock');return m.scrollWidth-m.clientWidth})()`);
  await p.size(1440, 900);
  assert.equal(over, 0, `${what} při 288 px`);
}

/** Opíše na obrazovce kontroly požadované dvě skupiny klíče. */
async function confirmKey(k, scope = '') {
  await p.wait(`${scope} .key-check`);
  const pick = await p.ev(`[...document.querySelectorAll('${scope} .key-check label')].map(l=>parseInt(l.textContent))`);
  const groups = k.split('-');
  await p.fill(`${scope} .key-check .field:first-child input`, groups[pick[0] - 1].toLowerCase());
  await p.fill(`${scope} .key-check .field:nth-child(2) input`, groups[pick[1] - 1]);
  await p.clickText('Potvrdit', scope || 'body');
}

test('první spuštění: síla hesla, záchranný klíč jen jednou a kontrola dvou skupin', { skip }, async () => {
  await p.goto(`${a.url}?ukazka=1`, `!!document.querySelector('.lock-card')`);
  assert.equal(await p.ev('isSecureContext'), false, 'test musí běžet bez zabezpečeného kontextu');
  assert.match(await p.text('.lock-foot'), /na vašem Umbrelu/, 'data leží na Umbrelu, ne v telefonu');
  await p.clickText('Založit nový trezor');
  await p.wait('.pw input[type=password]');
  await fitsNarrow('volba hesla');
  await p.click('.pw .field:first-child input');
  await p.type('heslo12345678');
  await p.click('.pw .field:nth-child(2) input');
  await p.type('heslo12345678');
  await p.clickText('Pokračovat');
  await p.waitText('.pw .field-err:not([hidden])', 'běžného slova');
  assert.equal(await p.ev(`fetch('/api/stav').then(r=>r.json()).then(s=>s.setup)`), false, 'slabé heslo nesmí odejít na server');

  // jedno dlouhé slovo ze slovníku je slabé, ať je jakkoli dlouhé
  await p.fill('.pw .field:first-child input', 'Nejneobhospodařovávatelnějšími');
  await until(() => p.ev(`document.querySelector('.pw-v')?.textContent.startsWith('Slabé')`), 3000, 'hodnocení jednoho slova');
  assert.match(await p.text('.pw-v'), /Jedno slovo se hádá snadno/);

  // navržené heslo se nikdy nedostane do živé oblasti pro čtečky
  await p.clickText('Navrhnout heslo');
  const suggested = await p.ev(`document.querySelector('.pw .field:first-child input').value`);
  await until(() => p.ev(`document.getElementById('live').textContent.length > 0`), 2000, 'oznámení návrhu');
  assert.equal(await p.ev(`document.getElementById('live').textContent`), 'Heslo je navržené a zobrazené v poli.');
  assert.ok(!(await p.ev(`document.body.textContent.includes(${JSON.stringify(suggested)})`)), 'navržené heslo je jen v poli, ne v textu stránky');

  await p.fill('.pw .field:first-child input', PASSWORD);
  await p.fill('.pw .field:nth-child(2) input', PASSWORD);
  await until(() => p.ev(`document.querySelector('.pw-v')?.textContent.includes('silné')`), 3000, 'hodnocení hesla');
  assert.doesNotMatch(await p.text('.pw-v'), /déle, než je reálné|za za/);
  await p.clickText('Pokračovat');
  await p.wait('.keybox');
  key = await keyFromScreen();
  assert.match(key, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}-[0-9A-Z]{2}$/);
  await fitsNarrow('záchranný klíč');
  assert.ok(await token(), 'po založení existuje relace');
  assert.equal(await p.ev(`sessionStorage.getItem('moje.keyPending')`), '1', 'klíč je nepotvrzený, dokud se neopíše');
  assert.equal(await beforeUnloadBlocked(), true, 'zavření karty s klíčem na obrazovce se zeptá');

  // vytištěný list: očíslované skupiny jako na obrazovce
  await p.ev(`window.print = () => {}; true`);
  await p.clickText('Vytisknout');
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('#print-root .sheet-keygrid li')].map(li=>li.textContent)`), key.split('-').map((g, i) => `${i + 1}.${g}`));
  assert.ok(await p.ev(`document.querySelector('#print-root .sheet-keyline').textContent.includes(${JSON.stringify(key)})`));

  await p.clickText('Mám ho uložený');
  await p.wait('.key-check');
  await fitsNarrow('kontrola klíče');
  await p.click('.key-check .field:first-child input');
  await p.type('0000');
  await p.key('Enter');
  await p.wait('#kc-e:not([hidden])');
  assert.equal(await p.count('#nav'), 0, 'se špatnou skupinou se dál nepokračuje');
  await confirmKey(key);
  await p.wait('#nav');
  await p.wait('.dn-group');
  assert.equal(await p.ev(`document.documentElement.classList.contains('is-locked')`), false);
  assert.equal(await p.count('.keybox'), 0, 'klíč už není nikde vidět');
  assert.equal(await p.ev(`sessionStorage.getItem('moje.keyPending')`), null);
  assert.equal(await beforeUnloadBlocked(), false);
  assert.equal(await p.count('.key-pending'), 0);
});

test('Dnes: skupiny podle naléhavosti, nejvýš 3 z jednoho zdroje, akce, odkazy a fokus', { skip }, async () => {
  assert.match(await p.text('#page-title'), /^Dobr/);
  const groups = await p.ev(`[...document.querySelectorAll('.dn-gt')].map(e=>e.firstChild.textContent)`);
  assert.deepEqual(groups, ['Vyžaduje pozornost', 'Dnes', 'Brzy', 'Pro přehled']);
  assert.equal(await p.ev(`document.querySelector('.dn-group[data-urgency="1"]').querySelectorAll('.dn-item').length`), 3, 'pošta: tři položky a souhrn');
  assert.match(await p.text('.dn-more'), /Pošta: dalších 5\spoložek/);
  // čtečka dostane celý viditelný obsah položky (i dodavatele a částku) a navíc zdroj
  const link = await p.ev(`(()=>{const a=document.querySelector('.dn-item[data-id="a1"] a.dn-a');return {label:a.getAttribute('aria-label'),text:a.textContent}})()`);
  assert.equal(link.label, null);
  assert.match(link.text, /Zaplatit zálohu na elektřinu.*Elektrárny Příklad · 1 850 Kč.*dnes.*\(Účty\)/);
  // řídicí znaky směru se z cizího textu odstraní
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('.dn-item[data-id="d2"] .dn-t, .dn-item[data-id="d2"] .dn-s')].map(e=>e.textContent)`), ['fdp.exe', 'fakturagnp.exe']);

  await p.click('.dn-more button');
  assert.equal(await p.ev(`document.querySelector('.dn-group[data-urgency="1"]').querySelectorAll('.dn-item').length`), 8);
  assert.equal(await p.ev(`document.activeElement.closest('.dn-item') === document.querySelector('.dn-group[data-urgency="1"]').querySelectorAll('.dn-item')[3]`), true, 'fokus na první odkrytou položku');
  assert.equal(await p.ev(`document.querySelector('.u-0 .dn-a').tagName`), 'DIV', 'odkaz na neexistující stránku se nevykreslí jako odkaz');
  assert.equal(await p.ev(`document.querySelector('.u-3 .dn-a').getAttribute('href')`), '#/test');
  await p.clickText('Zaplaceno');
  await until(() => a.state.done.includes('a1'), 5000, 'akce na serveru');
  await p.gone('.dn-item[data-id="a1"]');
  await p.waitText('#toasts', 'Označeno jako zaplacené');
  await until(() => p.ev(`document.activeElement.closest('.dn-item')?.dataset.id === 'a2'`), 3000, 'fokus na další položku po akci');
});

test('Dnes: odchod během načítání nenechá běžet obnovování ani odběr stavu AI', { skip }, async () => {
  await p.ev(`(()=>{
    const si = window.setInterval, ci = window.clearInterval, live = new Set();
    window.__dnesTimers = live;
    window.setInterval = (fn, ms, ...r) => { const id = si(fn, ms, ...r); if (ms === 300000) live.add(id); return id; };
    window.clearInterval = id => { live.delete(id); ci(id); };
    const f = window.fetch;
    window.__realFetch = f;
    window.fetch = (u, o) => String(u).includes('/api/dnes') ? new Promise(r => setTimeout(r, 400)).then(() => f(u, o)) : f(u, o);
    return true;
  })()`);
  for (let i = 0; i < 4; i++) {
    await p.ev(`location.hash='#/dnes'`);
    await sleep(60);
    await p.ev(`location.hash='#/test'`);
    await p.wait('#test-form');
  }
  await sleep(700);
  assert.equal(await p.ev('window.__dnesTimers.size'), 0, 'žádný časovač po odchodu během načítání');
  await p.ev(`location.hash='#/dnes'`);
  await p.wait('.dn-group');
  await sleep(50);
  assert.equal(await p.ev('window.__dnesTimers.size'), 1);
  await p.ev(`location.hash='#/test'`);
  await p.wait('#test-form');
  assert.equal(await p.ev('window.__dnesTimers.size'), 0);
  await p.ev(`window.fetch = window.__realFetch; true`);
});

test('formulář: chyba ze serveru se ukáže u pole, oprava se uloží', { skip }, async () => {
  await p.ev(`location.hash='#/test'`);
  await p.wait('#test-form');
  await p.click('#test-form input[name=title]');
  await p.type('ab');
  await p.click('#test-form button[type=submit]');
  await p.waitText('.field[data-name=title] .field-err', 'nejméně 3 znaky');
  assert.equal(await p.ev(`document.querySelector('#test-form input[name=title]').getAttribute('aria-invalid')`), 'true');
  assert.equal(await p.ev(`document.activeElement?.name`), 'title', 'fokus jde na chybné pole');
  await p.fill('#test-form input[name=title]', 'Platný záznam');
  await p.fill('#test-form input[name=amount]', '1 234,5');
  await p.click('#test-form button[type=submit]');
  await until(() => p.ev('window.__rec?.rev === 1'), 5000, 'uložený záznam');
  assert.equal(await p.ev('window.__rec.amount'), 1234.5, 'české číslo se převede');
  assert.equal(await p.count('.field-err:not([hidden])'), 0);
});

test('409: změna v jiném okně se nepřepíše', { skip }, async () => {
  const id = await p.ev('window.__rec.id');
  const status = await p.ev(`fetch('/api/testy/${id}',{method:'PUT',headers:{'Content-Type':'application/json',Authorization:'Bearer '+sessionStorage.getItem('moje.token')},body:JSON.stringify({title:'Změněno jinde',rev:1})}).then(r=>r.status)`);
  assert.equal(status, 200);
  await p.fill('#test-form input[name=title]', 'Moje úprava');
  await p.click('#test-form button[type=submit]');
  await p.waitText('#test-form .form-err', 'změnil');
  await p.ev(`document.getElementById('toasts').replaceChildren()`);
  assert.equal(await p.ev(`document.querySelector('#test-form input[name=title]').value`), 'Moje úprava', 'rozepsaná hodnota zůstane');
  await p.clickText('Načíst aktuální verzi');
  await p.clickText('Načíst', '.modal');
  await until(() => p.ev(`document.querySelector('#test-form input[name=title]')?.value === 'Změněno jinde'`), 5000, 'aktuální verze');
});

test('citlivá akce: dotaz na heslo, chybné heslo, pak se požadavek zopakuje', { skip }, async () => {
  await p.click('#sudo-btn');
  await p.waitText('.modal h2', 'Potvrďte heslem');
  // okno dává fokus do pole až v dalším snímku: psát dřív by šlo mimo pole (pod zátěží souběžných testů)
  await until(() => p.ev(`!!document.activeElement?.matches('.modal input[type=password]')`), 3000, 'fokus v poli hesla');
  await p.type('úplně špatně');
  await p.key('Enter');
  await p.waitText('.modal .field-err', 'nesouhlasí');
  await p.fill('.modal input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('#toasts', 'Citlivá akce provedena');
  await p.gone('.modal');
});

test('záloha: stažení (potvrzení heslem z minulého kroku ještě platí) se zapíše do záznamu přístupů', { skip }, async () => {
  await p.S('Page.setDownloadBehavior', { behavior: 'deny' });
  await p.ev(`location.hash='#/nastaveni/zalohy'`);
  await p.waitText('.page', 'Šifrovaná záloha');
  // stažený soubor drží i později smazané položky, snímky se čistí
  assert.match(await p.text('.page'), /co později smažete, v něm zůstane/);
  assert.match(await p.text('.page'), /Co smažete, aplikace vyčistí i ze snímků/);
  await p.ev(`document.getElementById('toasts').replaceChildren()`);
  await p.clickText('Stáhnout zálohu', '.page');
  await p.waitText('#toasts', 'Záloha je připravená', 15_000);
  // http adresu Chrome hlásí jako nezabezpečené stažení a soubor může zahodit: stránka řekne, co zkontrolovat
  assert.match(await p.text('.page'), /soubor ve Stažených.*zvolte Zachovat/s);
  assert.ok(a.app.ctx.audit.list(20).some(r => r.kind === 'zaloha.stazena'));
});

test('Esc a klik mimo okno nezahodí rozepsaný formulář bez dotazu', { skip }, async () => {
  await p.ev(`location.hash='#/ukazka/okna'`);
  await p.clickText('Okno s formulářem');
  await p.wait('.modal form');
  await p.click('.modal form input');
  await p.type('Rozepsáno');
  await p.key('Escape');
  await p.waitText('.overlay:last-child .modal h2', 'Zahodit rozepsané?');
  await until(() => p.ev(`document.activeElement.textContent.trim() === 'Zpět k úpravám'`), 3000, 'fokus na bezpečné volbě u zahození');
  await p.key('Escape');
  await p.gone('.overlay:nth-child(2)');
  assert.equal(await p.ev(`document.querySelector('.modal form input').value`), 'Rozepsáno');
  // fokus zůstává v okně: Tab z posledního prvku jde na první
  const inside = await p.ev(`(()=>{const m=document.querySelector('.modal');return m.contains(document.activeElement)})()`);
  assert.ok(inside);
  await p.ev(`document.querySelector('.overlay').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));document.querySelector('.overlay').click()`);
  await p.clickText('Zahodit změny');
  await p.gone('.modal');

  // ručně složená okna v Zabezpečení se chovají stejně
  await p.ev(`location.hash='#/nastaveni/zabezpeceni'`);
  await p.wait('.set-body .card');
  await p.clickText('Změnit heslo', '.page');
  await p.wait('.modal .pw');
  await p.click('.modal input[autocomplete=current-password]');
  await p.type('něco');
  await p.key('Escape');
  await p.waitText('.overlay:last-child .modal h2', 'Zahodit rozepsané?');
  await p.clickText('Zahodit změny');
  await p.gone('.modal');
});

test('nový záchranný klíč: okno přežije Zpět, Dnes upozorní, potvrzení příznak smaže', { skip }, async () => {
  await p.ev(`location.hash='#/nastaveni/zabezpeceni'`);
  await p.wait('.set-body .card');
  await p.clickText('Vytvořit nový klíč', '.page');
  await p.wait('.modal input[type=password]');
  await p.click('.modal input[type=password]');
  await p.type(PASSWORD);
  await p.key('Enter');
  await p.wait('.modal .keybox');
  const next = await keyFromScreen();
  assert.notEqual(next, key);
  assert.equal(await p.ev(`sessionStorage.getItem('moje.keyPending')`), '1', 'starý klíč neplatí, nový ještě není potvrzený');
  assert.equal(await beforeUnloadBlocked(), true);
  // gesto Zpět na telefonu: stránka se změní, okno s klíčem zůstane
  await p.ev(`history.back(); true`);
  await until(() => p.ev(`location.hash !== '#/nastaveni/zabezpeceni'`), 3000, 'návrat v historii');
  await sleep(300);
  assert.equal(await p.count('.modal .keybox'), 1, 'klíč je pořád vidět');
  await p.ev(`location.hash='#/dnes'`);
  await until(() => p.ev(`!!document.querySelector('#main .key-pending')`), 5000, 'upozornění na Dnes');
  assert.match(await p.text('#main .key-pending'), /nepotvrdili/);
  await p.clickText('Mám ho uložený', '.modal');
  await confirmKey(next, '.modal');
  await p.gone('.modal');
  assert.equal(await p.ev(`sessionStorage.getItem('moje.keyPending')`), null);
  assert.equal(await p.count('.key-pending'), 0, 'upozornění zmizí hned');
  assert.equal(await beforeUnloadBlocked(), false);
  key = next;
});

test('ukázka prvků: sbalitelný blok a třídy kalendáře (barva jen třídou, bez atributu style)', { skip }, async () => {
  await p.ev(`location.hash='#/ukazka/prvky'`);
  await until(() => p.ev(`!!document.querySelector('#main .cal-grid')`), 8000, 'kalendář v ukázce');
  const r = await p.ev(`(()=>{const m=document.querySelector('#main');return {collapse:m.querySelectorAll('details.collapse').length,open:m.querySelectorAll('details.collapse[open]').length,
    wd:m.querySelectorAll('.cal-grid > .cal-wd').length,cells:m.querySelectorAll('.cal-grid > .cal-cell').length,today:m.querySelectorAll('.cal-cell[aria-pressed="true"] .cal-num.is-today').length,
    items:m.querySelectorAll('.cal-week .cal-item').length,toned:[...m.querySelectorAll('.cal-item, .cal-label .cal-dot, .cal-dots .cal-dot')].every(x=>/(^|\\s)cal-(c[1-6]|amber|accent|good|bad|ai|muted)(\\s|$)/.test(x.className)),
    styled:m.querySelectorAll('.cal-grid [style], .cal-week [style], .collapse [style]').length}})()`);
  assert.deepEqual(r, { collapse: 2, open: 1, wd: 7, cells: 14, today: 1, items: 5, toned: true, styled: 0 });
  // sbalený blok se otevře kliknutím na shrnutí
  await p.click('#main details.collapse:not([open]) > summary');
  assert.equal(await p.count('#main details.collapse[open]'), 2);
  assert.deepEqual(p.errors, []);
});

test('rozvržení: bez vodorovného posouvání a s dotykovými cíli aspoň 40 px', { skip }, async () => {
  const pages = ['dnes', 'test', 'nastaveni', 'nastaveni/zabezpeceni', 'nastaveni/zalohy', 'nastaveni/o-aplikaci', ...['prvky', 'formulare', 'tabulky', 'grafy', 'cteni', 'kontrola', 'tisk', 'okna'].map(s => `ukazka/${s}`)];
  const bad = [], small = [];
  // 768 a 1024 jako dotykový tablet: (pointer: coarse) musí zvětšit cíle i nad šířkou telefonu
  for (const [w, hgt, touch] of [[360, 740, true], [375, 812, true], [768, 1024, true], [1024, 768, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    if (touch) assert.equal(await p.ev(`matchMedia('(pointer: coarse)').matches`), true, `${w}: dotyková emulace`);
    for (const pg of pages) {
      await p.ev(`location.hash='#/${pg}'`);
      await until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 8000, pg);
      await sleep(80);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main'),top=document.querySelector('#topbar'),nav=document.querySelector('#nav');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth,top:top.scrollWidth-top.clientWidth,nav:nav.scrollWidth-nav.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0 || m.top > 0 || m.nav > 0) bad.push(`${w}px #/${pg} ${JSON.stringify(m)}`);
      if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px #/${pg}: ${s}`);
    }
    const phone = w < 761;
    assert.equal(await p.ev(`getComputedStyle(document.querySelector('#tabbar')).display !== 'none'`), phone, `${w}: spodní lišta jen na telefonu`);
    assert.equal(await p.ev(`getComputedStyle(document.querySelector('#nav')).display !== 'none'`), !phone, `${w}: boční navigace mimo telefon`);
    if (phone) {
      assert.ok(await p.ev(`document.querySelectorAll('#tabbar li').length`) <= 5);
      assert.notEqual(await p.ev(`getComputedStyle(document.querySelector('.ai-k')).display`), 'none', `${w}: stav AI má i na telefonu viditelný popisek`);
      await p.ev(`location.hash='#/ukazka/formulare'`);
      await p.wait('#main input.in');
      assert.ok(await p.ev(`[...document.querySelectorAll('#main input.in, #main select.in, #main textarea.in')].every(e=>parseFloat(getComputedStyle(e).fontSize)>=16)`), `${w}: pole mají aspoň 16 px`);
    }
    await p.ev(`document.querySelectorAll('form.form').forEach(f=>{f.dirty=false});document.querySelectorAll('[data-unsaved]').forEach(x=>delete x.dataset.unsaved)`);
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);

  // dlouhý název stránky a 125 % přiblížení (telefon 360 px = 288 px šířky stránky) nic neposunou do strany
  await p.size(288, 600);
  await p.ev(`import('/js/core/router.js').then(r=>{r.registerPage({id:'dlouha',label:'Nejneobhospodařovávatelnějšími pomůckami',icon:'star',module:null,render:root=>root.append('Obsah')});return true})`);
  for (const pg of ['dnes', 'dlouha']) {
    await p.ev(`location.hash='#/${pg}'`);
    await until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 || document.querySelector('#main .page-b')?.textContent`), 8000, pg);
    await sleep(100);
    assert.equal(await p.ev(`document.querySelector('#main').scrollWidth - document.querySelector('#main').clientWidth`), 0, `288 px #/${pg}`);
  }
  await p.size(1000, 800);
  assert.equal(await p.ev(`document.querySelector('#nav').scrollWidth - document.querySelector('#nav').clientWidth`), 0, 'dlouhý název v pruhu ikon');
  await p.size(1440, 900);
  assert.equal(await p.ev(`document.querySelector('#nav').scrollWidth - document.querySelector('#nav').clientWidth`), 0, 'dlouhý název v boční navigaci');
});

test('texty a drobnosti: skloňování, popisy grafů, kontrast pásu, odkazy, tisk, nebezpečná adresa', { skip }, async () => {
  await p.ev(`location.hash='#/test'`);
  await p.wait('#test-form');
  const r = await p.ev(`(async()=>{
    const ui = await import('/js/core/ui.js'), dom = await import('/js/core/dom.js'), lock = await import('/js/core/lock.js');
    const box = document.createElement('div');
    document.getElementById('main').append(box);
    const out = {};
    const f = ui.form([1,2,3,4,5].map(i=>({name:'p'+i,label:'Pole '+i,required:true})), {}, {onSubmit: async()=>{}});
    box.append(f); f.requestSubmit(); out.form5 = f.querySelector('.form-err').textContent;
    const rows = n => Array.from({length:n},(_, i)=>({name:'Řádek '+(i+1)}));
    const t6 = ui.table([{key:'name',label:'Název'}], rows(6), {limit:5}); box.append(t6); out.table6 = t6.querySelector('.tbl-more button').textContent;
    const t12 = ui.table([{key:'name',label:'Název'}], rows(12), {limit:5}); box.append(t12); out.table12 = t12.querySelector('.tbl-more button').textContent;
    t12.querySelector('.tbl-more button').click();
    out.tableFocus = document.activeElement.closest('tr')?.textContent;
    const rv = ui.review({fields:[{name:'a',label:'Lékař',value:'MUDr. Příklad'}], source:'Lékař MUDr. Příklad'}); box.append(rv);
    out.review1 = rv.querySelector('.review-sum').textContent;
    out.findLabel = rv.querySelector('.rv-src').getAttribute('aria-label');
    const label = el => el.querySelector('.chart-plot').getAttribute('aria-label');
    out.bar3 = label(ui.barChart({items:[{label:'A',value:1},{label:'B',value:2},{label:'C',value:3}], label:'Tři položky'}));
    out.bar1 = label(ui.barChart({items:[{label:'A',value:1}], label:'Jedna'}));
    out.stacked3 = label(ui.stackedBars({labels:['x','y'], series:[{name:'X',values:[1,2]},{name:'Y',values:[1,2]},{name:'Z',values:[1,2]}], label:'Skládaný'}));
    out.heat2 = label(ui.heatStrip({days:{'2026-12-01':7,'2026-12-02':8}, label:'Dva dny'}));
    const sleep = {}; for (let i = 0; i < 60; i++) sleep['2026-10-' + String(1 + (i % 28)).padStart(2,'0')] = 5.5 + 3 * ((i * 7) % 10) / 10;
    const heat = ui.heatStrip({days: sleep, unit:'h', format: v => String(v)}); box.append(heat);
    // graf se kreslí, až prohlížeč změří místo; pod zátěží to trvá déle než pevná doba
    for (let i = 0; i < 100 && !heat.querySelector('rect'); i++) await new Promise(r => setTimeout(r, 50));
    out.heatLevels = new Set([...heat.querySelectorAll('rect[class^="heat-"]')].map(x=>x.getAttribute('class')).filter(c=>/heat-\\d/.test(c))).size;
    out.heatLegend = [...heat.querySelectorAll('.heat-legend span')].map(s=>s.textContent);
    out.bidi = [dom.h('span', 'x\\u2066y\\u202Ez').textContent, dom.h('span', {title:'a\\u202Eb'}).getAttribute('title')];
    out.safe = [dom.safeUrl('?ukazka=1#/ukazka'), dom.safeUrl('javascript:alert(1)')];
    out.strength = ['Přeformulovávání', 'Nejneobhospodařovávatelnějšími', 'modrý kocour tančí 42', 'Kocourkovsko'].map(x => { const s = lock.strength(x); return [s.label, s.sentence]; });
    box.remove();
    return out;
  })()`);
  assert.equal(r.form5, '5 polí potřebuje opravit.');
  assert.equal(r.table6, 'Zobrazit další 1');
  assert.equal(r.table12, 'Zobrazit dalších 5');
  assert.equal(r.tableFocus, 'Řádek 6', 'fokus na první nově zobrazený řádek');
  assert.equal(r.review1, 'Zkontrolováno 1 z 1 pole.');
  assert.equal(r.findLabel, 'Najít v originálu: Lékař');
  assert.match(r.bar3, /^Tři položky: 3\spoložky, .*3\. Šipkami/);
  assert.match(r.bar1, /1\spoložka/);
  assert.match(r.stacked3, /3\sčásti \(X, Y, Z\)/);
  assert.match(r.heat2, /2\sdny od/);
  for (const l of [r.bar3, r.stacked3, r.heat2]) assert.doesNotMatch(l, /\.\./, 'žádná dvojitá tečka');
  assert.ok(r.heatLevels >= 4, `úzké pásmo hodnot využije odstíny (${r.heatLevels})`);
  assert.deepEqual(r.heatLegend.slice(0, 2), ['5.5 h', '8.2 h']);
  assert.deepEqual(r.bidi, ['xyz', 'ab']);
  assert.deepEqual(r.safe, ['?ukazka=1#/ukazka', '#']);
  assert.deepEqual(r.strength.map(x => x[0]), ['Slabé', 'Slabé', 'Velmi silné', 'Slabé']);
  for (const [, s] of r.strength) assert.match(s, /^Útočník, který by získal kopii dat, by ho zkoušením (uhodl za [^.]+|v dohledné době neuhodl)\.$/);

  // O aplikaci: odkaz na ukázku jen s ?ukazka=1 a vede opravdu na ni
  await p.ev(`location.hash='#/nastaveni/o-aplikaci'`);
  await p.waitText('.page', 'Zásady');
  // samokontrola provozu (GET /api/nastaveni/bezpecnost): ano / ne / nejde zjistit, bez cest
  await p.waitText('.page', 'Samokontrola');
  const check = await p.text('.page');
  for (const label of ['Datová složka jen pro aplikaci', 'Soubory jen pro aplikaci', 'Neběží jako root', 'Kód jen pro čtení', 'Systém jen pro čtení', 'Mazání se dokončuje']) assert.ok(check.includes(label), label);
  assert.doesNotMatch(check, /[A-Z]:\\|\/data|\/app\b/);
  assert.equal(await p.ev(`[...document.querySelectorAll('#main a.btn')].find(a=>a.textContent.includes('ukázku'))?.getAttribute('href')`), '#/ukazka');
  // podvržená adresa nezpůsobí chybu (výjimky hlídá poslední test)
  await p.ev(`location.hash='#/x"]'`);
  await p.waitText('#page-title', 'Stránka nenalezena');
  // Ctrl+P na obyčejné stránce vytiskne vysvětlení, ne prázdný list (list s klíčem z prvního testu se nejdřív uklidí)
  await p.ev(`import('/js/core/ui.js').then(m=>{m.clearPrint();return true})`);
  await p.S('Emulation.setEmulatedMedia', { media: 'print' });
  assert.match(await p.ev(`getComputedStyle(document.getElementById('print-root'), '::after').content`), /netiskne/);
  await p.S('Emulation.setEmulatedMedia', { media: '' });
});

test('obrázek na zamykací obrazovku: PNG v rozlišení telefonu, QR moduly přesně podle qrMatrix, pod hodinami', { skip }, async () => {
  const r = await p.ev(`(async()=>{
    const w = await import('/js/core/wallpaper.js'), q = await import('/js/core/qr.js');
    const text = 'NOUZOVÁ KARTA\\nJana Ukázková\\nKrevní skupina A+';
    const c = document.createElement('canvas');
    c.width = 1170; c.height = 2532;
    const lay = w.drawLockScreen(c, { title: 'NOUZOVÁ KARTA', lines: ['Krevní skupina: A+', 'Alergie: penicilin'], qr: text });
    const m = q.qrMatrix(text, { level: 'Q' });
    const g = c.getContext('2d'), { x, y, cell } = lay.qr;
    let bad = 0;
    for (let row = -4; row < m.size + 4; row++) for (let col = -4; col < m.size + 4; col++) {
      const v = g.getImageData(x + col * cell + (cell >> 1), y + row * cell + (cell >> 1), 1, 1).data[0];
      const dark = row >= 0 && col >= 0 && row < m.size && col < m.size && m.modules[row][col];
      if (v !== (dark ? 0 : 255)) bad++;
    }
    const blob = await w.lockScreenImage({ title: 'X', lines: ['a'], qr: 'b' });
    const head = [...new Uint8Array(await blob.slice(0, 8).arrayBuffer())];
    const bmp = await createImageBitmap(blob);
    let tooLong = null;
    try { w.drawLockScreen(c, { lines: ['slovo '.repeat(4000)], qr: 'x' }); } catch (e) { tooLong = e.name; }
    return { bad, cell, y, type: blob.type, head, size: [bmp.width, bmp.height], tooLong };
  })()`);
  assert.equal(r.bad, 0, 'každý modul i tichá zóna mají správnou barvu');
  assert.ok(r.cell >= 3);
  assert.ok(r.y > 2532 * 0.3, 'QR kód není pod hodinami zamykací obrazovky');
  assert.equal(r.type, 'image/png');
  assert.deepEqual(r.head, [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual(r.size, [1170, 2532]);
  assert.equal(r.tooLong, 'RangeError');
});

test('potvrzení heslem: po pěti chybách odpočet bez tikání pro čtečku a zakázané tlačítko', { skip }, async () => {
  await p.ev(`location.hash='#/ukazka/okna'`);
  await p.clickText('Potvrdit heslem');
  await p.waitText('.modal h2', 'Potvrďte heslem');
  for (let i = 1; i <= 5; i++) {
    await p.fill('.modal input[type=password]', `špatně ${i}`);
    await p.key('Enter');
    await until(() => p.ev(`!document.querySelector('.modal button[type=submit]').classList.contains('is-busy')`), 8000, `pokus ${i}`);
  }
  await p.wait('.modal .field-wait:not([hidden])');
  const read = () => p.ev(`({live:document.querySelector('.modal .wait [role=status]').textContent, visible:document.querySelector('.modal .field-wait').textContent, disabled:document.querySelector('.modal button[type=submit]').disabled, err:document.querySelector('.modal .field-err').hidden})`);
  const first = await read();
  assert.match(first.live, /^Příliš mnoho chybných pokusů\. Další pokus bude možný od \d{1,2}:\d{2}\.$/);
  assert.match(first.visible, /zbývá 0:\d\d/);
  assert.equal(first.disabled, true);
  assert.equal(first.err, true, 'odpočet není v živé oblasti role=alert');
  await sleep(1600);
  const later = await read();
  assert.equal(later.live, first.live, 'text pro čtečku se každou sekundu nemění');
  assert.notEqual(later.visible, first.visible, 'viditelný odpočet běží');
  assert.equal(later.disabled, true);
  await p.ev(`window.__sudo = 0; window.__realFetch = window.fetch; window.fetch = (u, o) => { if (String(u).includes('/api/potvrdit')) window.__sudo++; return window.__realFetch(u, o); }; true`);
  await p.key('Enter');
  await sleep(300);
  assert.equal(await p.ev(`document.querySelector('.modal button[type=submit]').disabled`), true);
  assert.equal(await p.ev('window.__sudo'), 0, 'během odpočtu nic neodejde');
  await p.ev(`window.fetch = window.__realFetch; true`);
  await p.clickText('Zrušit', '.modal');
  await p.gone('.modal');
});

test('zamčení okamžitě odstraní obsah, token, živou oblast i adresy blob:', { skip }, async () => {
  await p.ev(`location.hash='#/test'`);
  await p.wait('#blob-btn');
  await p.click('#blob-btn');
  await until(() => p.ev(`document.querySelector('#test-img')?.src.startsWith('blob:')`), 8000, 'náhled');
  // blob: jde načíst jen jako obrázek (CSP connect-src 'self' nedovolí fetch)
  const readable = `new Promise(r=>{const i=new Image();i.onload=()=>r('čitelné');i.onerror=()=>r('zrušeno');i.src=window.__blobUrl})`;
  assert.equal(await p.ev(readable), 'čitelné');
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
  await sleep(100);
  const after = await p.ev(`({page:!!document.querySelector('.page'),img:!!document.querySelector('#test-img'),nav:!!document.querySelector('#nav'),token:sessionStorage.getItem('moje.token'),modal:document.querySelector('#modal-root').childElementCount,print:document.querySelector('#print-root').childElementCount,live:document.getElementById('live').textContent,title:document.title})`);
  assert.deepEqual(after, { page: false, img: false, nav: false, token: null, modal: 0, print: 0, live: '', title: 'Moje – zamčeno' });
  assert.equal(await p.ev(readable), 'zrušeno');
  assert.equal(await p.ev(`fetch('/api/testy',{headers:{Authorization:'Bearer ${'0'.repeat(64)}'}}).then(r=>r.status)`), 401);
});

test('odemčení vrátí na stejnou stránku; chyba hesla se oznámí a po psaní zmizí', { skip }, async () => {
  await p.type('špatné heslo 0');
  await p.key('Enter');
  await p.wait('.lock-card .field-err:not([hidden])');
  assert.equal(await p.ev(`document.querySelector('.lock-card .field-err').getAttribute('role')`), 'alert');
  assert.equal(await p.ev(`document.querySelector('.lock-card input[type=password]').getAttribute('aria-invalid')`), 'true');
  await p.fill('.lock-card input[type=password]', PASSWORD);
  assert.equal(await p.ev(`document.querySelector('.lock-card input[type=password]').getAttribute('aria-invalid')`), null);
  assert.equal(await p.ev(`document.querySelector('.lock-card .field-err').hidden`), true);
  await p.key('Enter');
  await p.wait('#blob-btn');
  assert.equal(await p.ev('location.hash'), '#/test');
  assert.ok(await token());
});

test('automatické zamčení po nečinnosti s předchozím varováním', { skip }, async () => {
  await p.ev(`(()=>{const real=Date.now.bind(Date);window.__off=15*60e3-50e3;Date.now=()=>real()+window.__off;})()`);
  await p.wait('.lock-btn.is-warn', 4000);
  await p.waitText('#toasts', 'Za minutu se stránka');
  await p.ev(`window.__off=15*60e3+2e3`);
  await p.waitText('.lock-card .notice', 'nečinnosti', 5000);
  assert.equal(await p.count('.page'), 0);
  await p.goto(`${a.url}?ukazka=1#/dnes`, `!!document.querySelector('.lock-card input[type=password]')`);
});

test('zapomenuté heslo: záchranný klíč a nové heslo', { skip }, async () => {
  await p.clickText('Zapomněli jste heslo?');
  await p.wait('.key-in');
  await fitsNarrow('obnova hesla');
  await p.click('.key-in');
  await p.type(key.toLowerCase().replace(/-/g, ' '));
  await p.click('.pw .field:first-child input');
  await p.type(NEW_PASSWORD);
  await p.click('.pw .field:nth-child(2) input');
  await p.type(NEW_PASSWORD);
  await p.clickText('Nastavit nové heslo');
  await p.wait('#nav', 15_000);
  await p.waitText('#toasts', 'Heslo je změněné');
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
});

test('chybné pokusy: po pěti chybách odpočet a zakázané tlačítko; výpadek spojení po odpočtu tlačítko nezablokuje', { skip }, async () => {
  for (let i = 1; i <= 5; i++) {
    await p.fill('.lock-card input[type=password]', `špatné heslo ${i}`);
    await p.key('Enter');
    await until(() => p.ev(`!document.querySelector('.lock-card button[type=submit]').classList.contains('is-busy')`), 8000, `pokus ${i}`);
    await sleep(100);
  }
  await p.wait('.lock-wait:not([hidden])');
  assert.match(await p.text('.lock-wait'), /zbývá 0:[0-5]\d/);
  assert.match(await p.text('.lock-card .wait [role=status]'), /možný od \d{1,2}:\d{2}\.$/);
  assert.equal(await p.ev(`document.querySelector('.lock-card button[type=submit]').disabled`), true);
  // obnovená stránka čekání převezme ze serveru
  await p.goto(a.url, `!!document.querySelector('.lock-wait:not([hidden])')`);
  assert.equal(await p.ev(`document.querySelector('.lock-card button[type=submit]').disabled`), true);

  // odpočet doběhne (posun hodin), pak jeden výpadek spojení: tlačítko musí zůstat použitelné
  await p.ev(`(()=>{const real=Date.now.bind(Date);Date.now=()=>real()+40e3;return true})()`);
  await p.waitText('.lock-wait', 'Můžete to zkusit znovu', 4000);
  assert.equal(await p.ev(`document.querySelector('.lock-card button[type=submit]').disabled`), false);
  await p.ev(`window.__realFetch = window.fetch; window.fetch = () => Promise.reject(new TypeError('Failed to fetch')); true`);
  await p.fill('.lock-card input[type=password]', 'cokoli dalšího');
  await p.key('Enter');
  await p.waitText('.lock-card .field-err', 'Server neodpovídá');
  assert.equal(await p.ev(`document.querySelector('.lock-card button[type=submit]').disabled`), false, 'tlačítko po chybě spojení není zakázané');
  await p.ev(`window.__unlocks = 0; const f = window.__realFetch; window.fetch = (u, o) => { if (String(u).includes('/api/unlock')) window.__unlocks++; return f(u, o); }; true`);
  await p.key('Enter');
  await until(() => p.ev('window.__unlocks === 1'), 3000, 'další pokus odejde na server');
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  // prohlížeč na http adrese upozorní, že hlavičku COOP ignoruje; chybné pokusy dají 403/429
  // ERR_FILE_NOT_FOUND = záměrný pokus načíst zrušenou adresu blob: v testu zamčení
  const other = p.logs.filter(l => !/Cross-Origin-Opener-Policy|status of (401|403|409|422|429)|ERR_FILE_NOT_FOUND/.test(l));
  assert.deepEqual(other, []);
});
