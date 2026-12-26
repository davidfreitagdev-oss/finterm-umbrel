// Stránky Kalendář a Nastavení → Kalendáře v bezhlavém Edge/Chrome nad skutečným serverem s modulem kalendar:
// vypnutý stav bez připojení, místní událost, připojení odkazu iCal (falešný fetch), týden a seznam, detail události,
// odpojení s heslem, zamčení, rozvržení 360 a 1440 px s dotykovými cíli a konzole bez chyb.
// Izolovaná kopie public/ jen se stránkami jádra a kalendáře (startApp pages): rozpracované stránky jiných modulů test neovlivní.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import { request, fakeFetch } from '../helpers.js';
import kalendar from '../../../finterm-terminal/hooks/moje/lib/mod/kalendar.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const ICS_URL = 'https://kalendar.example.com/calendar/ical/jan.priklad/private-00112233445566778899aabbccddeeff/basic.ics';
const pragueDay = (ms = Date.now()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(ms);
const TODAY = pragueDay();
const plus = n => pragueDay(Date.parse(`${TODAY}T12:00:00Z`) + n * 86_400_000);
const compact = d => d.replaceAll('-', '');

function ics() {
  const ev = (uid, lines) => ['BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261221T080000Z', ...lines, 'END:VEVENT'].join('\r\n');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:Rodina',
    ev('porada@example.com', [`DTSTART;TZID=Europe/Prague:${compact(TODAY)}T140000`, `DTEND;TZID=Europe/Prague:${compact(TODAY)}T150000`, 'SUMMARY:Porada týmu', 'LOCATION:Zasedačka 2', 'DESCRIPTION:Program:\\n1. rozpočet\\n2. <b>dovolené</b>']),
    ev('dovolena@example.com', [`DTSTART;VALUE=DATE:${compact(plus(1))}`, `DTEND;VALUE=DATE:${compact(plus(4))}`, 'SUMMARY:Dovolená na horách']),
    ev('kurz@example.com', [`DTSTART;TZID=Europe/Prague:${compact(plus(-14))}T180000`, `DTEND;TZID=Europe/Prague:${compact(plus(-14))}T193000`, 'RRULE:FREQ=WEEKLY', 'SUMMARY:Kurz keramiky']),
    'END:VCALENDAR', ''].join('\r\n');
}

/** Náhrada modulu úkolů: jen kolekce a jeden úkol na dnešek. */
const tasksStub = {
  name: 'ukoly-nahrada',
  init(ctx) {
    ctx.collection('tasks', { comp: 'ops', schema: { type: 'object', properties: {}, additionalProperties: true }, trash: true });
    ctx.on('open:ops', async () => { if (!ctx.col('tasks').count()) await ctx.col('tasks').put({ title: 'Zalít květiny', due: TODAY, dueTime: '18:00', done: false }); });
  },
};

let a, b, p, token, fetchImpl;

before(async () => {
  if (skip) return;
  fetchImpl = fakeFetch(url => (url === ICS_URL ? new Response(ics(), { status: 200, headers: { 'content-type': 'text/calendar' } }) : null));
  // hodiny serveru začínají dnes v 9:00 UTC: schůzka 14–15 h je v Dnes, ať test běží v kteroukoli hodinu
  const from = Date.now(), nine = Date.parse(`${TODAY}T09:00:00Z`);
  a = await startApp({ clock: () => nine + (Date.now() - from), modules: [kalendar, tasksStub], fetchImpl, pages: ['kalendar', 'nastaveni-kalendare'] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  token = await login(a, p, { hash: '#/kalendar' });
});
after(async () => {
  await b?.stop();
  await a?.stop();
});

const pageText = () => p.ev(`document.querySelector('#main .page')?.textContent ?? ''`);
const ready = () => until(() => p.ev(`!!document.querySelector('#main .page-b') && !document.querySelector('#main .page-b .loading, #main .deferred > .loading')`), 10_000, 'stránka');
async function go(hash) {
  await p.ev(`location.hash=${JSON.stringify(hash)}`);
  await ready();
  await sleep(80);
}
/** Nastaví hodnotu pole jako uživatel (i pro date a time, kam nejde psát přes insertText). */
const setField = (sel, value) => p.ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);

test('bez připojeného kalendáře: měsíc s mřížkou, vysvětlení co připojení přidá a první krok', { skip }, async () => {
  await go('#/kalendar');
  assert.equal(await p.ev('location.hash'), '#/kalendar');
  assert.match(await p.text('#page-title'), /Kalendář/);
  const text = await pageText();
  assert.match(text, /Zatím bez připojeného kalendáře/);
  assert.match(text, /i v přehledu Dnes/);
  assert.ok(await p.ev(`!!document.querySelector('#main a.btn[href="#/nastaveni/kalendare"]')`), 'odkaz do nastavení');
  const cells = await p.count('#main button[data-day]');
  assert.ok([35, 42, 28].includes(cells), `buněk ${cells}`);
  assert.equal(await p.ev(`document.querySelector('#main button[data-day][aria-pressed="true"]').dataset.day`), TODAY);
  assert.match(await p.ev(`document.querySelector('#main button[data-day="${TODAY}"]').getAttribute('aria-label')`), /, dnes, 1\spoložka$/);
  assert.match(await p.ev(`document.querySelector('#main button[data-day="${plus(1)}"]').getAttribute('aria-label')`), /, nic$/);
  // klávesnice: šipka vpravo vybere další den
  await p.ev(`document.querySelector('#main button[data-day="${TODAY}"]').focus(); true`);
  await p.key('ArrowRight');
  await until(() => p.ev(`document.activeElement?.dataset?.day === ${JSON.stringify(plus(1))}`), 3000, 'fokus na další den');
  assert.equal(await p.ev(`document.querySelector('#main button[data-day][aria-pressed="true"]').dataset.day`), plus(1));
});

test('místní událost: zápis z formuláře, zobrazení v měsíci, týdnu a seznamu, detail a úprava', { skip }, async () => {
  // rychlá akce z Dnes otevře rovnou formulář
  await go('#/kalendar/mesic?nova=1');
  await p.waitText('.modal h2', 'Nová událost');
  await p.key('Escape');
  await p.gone('.modal');
  await go('#/kalendar/mesic');
  await p.clickText('Nová událost', '.page-a');
  await p.wait('.modal form');
  await p.fill('.modal [data-name="title"] input', 'Oběd s Janem Příkladem');
  await setField('.modal [data-name="date"] input', TODAY);
  await setField('.modal [data-name="time"] input', '12:30');
  await setField('.modal [data-name="endTime"] input', '13:45');
  await p.fill('.modal [data-name="location"] input', 'Restaurace Ukázka');
  await p.clickText('Zapsat událost', '.modal');
  await p.waitText('#toasts', 'Událost je zapsaná');
  await p.gone('.modal');
  await p.waitText('#main .card', 'Oběd s Janem Příkladem');
  assert.match(await pageText(), /12:30–13:45 · Restaurace Ukázka · Moje události/);
  assert.match(await p.ev(`document.querySelector('#main button[data-day="${TODAY}"]').textContent`), /12:30 Oběd s Janem/);

  await go('#/kalendar/tyden');
  assert.match(await pageText(), /Oběd s Janem Příkladem/);
  assert.equal(await p.count('#main section h3'), 7, 'sedm dní');
  await go('#/kalendar/seznam');
  assert.match(await pageText(), /Oběd s Janem Příkladem/);

  await p.clickText('Oběd s Janem Příkladem', '#main');
  await p.waitText('.modal', 'Restaurace Ukázka');
  assert.match(await p.text('.modal'), /Moje události/);
  await p.clickText('Upravit', '.modal');
  await p.wait('.modal form');
  assert.equal(await p.ev(`document.querySelector('.modal [data-name="time"] input').value`), '12:30');
  await p.fill('.modal [data-name="title"] input', 'Oběd přesunutý');
  await p.clickText('Uložit změny', '.modal');
  await p.waitText('#toasts', 'Událost je uložená');
  await p.waitText('#main', 'Oběd přesunutý');
});

test('vrstvy: úkol z jiného modulu je v kalendáři, jde skrýt a přepínač drží fokus', { skip }, async () => {
  await go('#/kalendar/mesic');
  await p.wait('#main .chips');
  assert.match(await pageText(), /Zalít květiny/);
  assert.match(await pageText(), /18:00 · Úkoly/);
  await p.clickText('Úkoly', '#main .chips');
  await until(async () => !/Zalít květiny/.test(await pageText()), 3000, 'skrytý úkol');
  assert.equal(await p.ev(`document.activeElement?.closest('.chips') ? document.activeElement.getAttribute('aria-pressed') : 'bez fokusu'`), 'false');
  await p.clickText('Úkoly', '#main .chips');
  await p.waitText('#main', 'Zalít květiny');
  // bez stránky modulu úkolů se položka otevře jako přehled
  await p.clickText('Zalít květiny', '#main .card');
  await p.waitText('.modal', 'Úkoly');
  await p.key('Escape');
  await p.gone('.modal');
});

test('vícedenní událost s koncem o půlnoci: konec „24:00“ posledního dne, ne „0:00“ dne předchozího', { skip }, async () => {
  const dmOf = d => `${Number(d.slice(8))}. ${Number(d.slice(5, 7))}.`;
  const r = await request(a.port, 'POST', '/api/kalendar/udalosti', { token, json: { title: 'Noční přejezd', date: TODAY, time: '20:00', endDate: plus(2), endTime: '00:00' } });
  assert.equal(r.status, 200, r.text);
  try {
    await go('#/kalendar/seznam');
    await p.waitText('#main', 'Noční přejezd');
    const text = await pageText();
    assert.ok(text.includes(`20:00 – ${dmOf(plus(1))} 24:00`), text);
    assert.ok(text.includes('do 24:00'), 'poslední den');
    assert.ok(!/ 0:00/.test(text), 'nikde „0:00“');
    await p.clickText('Noční přejezd', '#main .card');
    await p.waitText('.modal', '24:00');
    await p.key('Escape');
    await p.gone('.modal');
  } finally {
    await request(a.port, 'DELETE', `/api/kalendar/udalosti/${r.json.id}`, { token });
  }
});

test('připojení odkazu iCal v Nastavení: adresa se pak nikde neukáže, události se objeví v kalendáři', { skip }, async () => {
  await go('#/nastaveni/kalendare');
  assert.match(await pageText(), /Tajná adresa ve formátu iCal/);
  assert.match(await pageText(), /Adresa je tajná/);
  await p.fill('.page [data-name="name"] input', 'Rodina');
  await p.fill('.page [data-name="url"] input', ICS_URL);
  await p.clickText('Připojit a načíst', '.page');
  await p.waitText('#toasts', 'je načtený', 20_000);
  await until(async () => /Rodina/.test(await pageText()) && /Načteno/.test(await pageText()), 8000, 'kalendář v seznamu');
  assert.equal(await p.ev(`document.querySelector('.page [data-name="url"] input').value`), '', 'pole s adresou je po uložení prázdné');
  assert.ok(!(await p.ev(`document.documentElement.outerHTML.includes('private-0011')`)), 'tajná adresa není v DOM');
  // Google bez modulu: vysvětlení, ne chyba
  await p.clickText('Google', '.page .seg');
  await p.waitText('.page', 'Připojení ke Googlu v této instalaci chybí');

  await go('#/kalendar/mesic');
  await until(async () => /Porada týmu/.test(await pageText()), 8000, 'událost z iCal');
  assert.doesNotMatch(await pageText(), /Zatím bez připojeného kalendáře/);
  assert.match(await pageText(), /14:00–15:00 · Zasedačka 2 · Rodina/);
  await p.clickText('Porada týmu', '#main .card');
  await p.waitText('.modal', 'Změnit ji můžete jen tam');
  assert.equal(await p.ev(`document.querySelector('.modal').querySelector('b')`), null, 'HTML z popisu se nevykreslí');
  assert.match(await p.text('.modal'), /<b>dovolené<\/b>/);
  await p.key('Escape');
  await p.gone('.modal');

  await go('#/kalendar/tyden');
  assert.match(await pageText(), /Kurz keramiky/);
  // odkaz z Dnes otevře detail události
  const dnes = await request(a.port, 'GET', '/api/dnes', { token });
  const item = dnes.json.items.find(i => i.title === 'Porada týmu');
  assert.ok(item, 'schůzka v Dnes');
  await p.ev(`location.hash=${JSON.stringify(item.link)}`);
  await p.waitText('.modal', 'Zasedačka 2');
  await p.key('Escape');
  await p.gone('.modal');
});

test('rozvržení 360 a 1440 px: bez vodorovného posouvání, dotykové cíle aspoň 40 px', { skip }, async () => {
  const pages = ['kalendar/mesic', 'kalendar/tyden', 'kalendar/seznam', 'nastaveni/kalendare'];
  const bad = [], small = [];
  for (const [w, hgt, touch] of [[360, 740, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    for (const pg of pages) {
      await go(`#/${pg}`);
      await sleep(150);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0) bad.push(`${w}px #/${pg} ${JSON.stringify(m)}`);
      if (touch) {
        for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px #/${pg}: ${s}`);
        // vlastní prvky kalendáře (buňky měsíce, položky týdne) nejsou v seznamu jádra, proto zvlášť
        const own = await p.ev(`[...document.querySelectorAll('#main button[data-day], #main section a, #main section button')].filter(e=>e.offsetParent).map(e=>{const r=e.getBoundingClientRect();return r.width<39.5||r.height<39.5?Math.round(r.width)+'×'+Math.round(r.height):null}).filter(Boolean)`);
        for (const s of own) small.push(`${w}px #/${pg}: vlastní ${s}`);
      }
    }
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(360, 740);
  await go('#/kalendar/mesic');
  assert.ok(await p.ev(`[...document.querySelectorAll('#main button[data-day] .cal-dots .cal-dot')].length > 0`), 'na telefonu tečky místo názvů');
  // rozvržení a barvy jen třídami cal-* z app.css: v měsíci, týdnu ani seznamu žádný vložený styl (revize)
  for (const v of ['mesic', 'seznam', 'tyden']) {
    await go(`#/kalendar/${v}`);
    assert.deepEqual(await p.ev(`[...document.querySelectorAll('#main .page [style]')].map(e => e.tagName + '.' + e.className)`), [], `#/kalendar/${v} bez atributu style`);
  }
  assert.ok(await p.ev(`!!document.querySelector('#main .cal-item.cal-amber, #main .cal-item.cal-accent, #main .cal-item.cal-c1')`), 'barva vrstvy jako třída');
  await p.size(1440, 900);
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
});

test('odpojení chce heslo a kalendář zmizí i s událostmi', { skip }, async () => {
  await go('#/nastaveni/kalendare');
  await p.click('.page button[aria-label="Akce kalendáře Rodina"]');
  await p.clickText('Odpojit', '.menu-pop');
  await p.waitText('.modal', 'Odpojit kalendář?');
  await p.clickText('Odpojit', '.modal .modal-f');
  await p.waitText('.modal h2', 'Potvrďte heslem');
  await p.fill('.modal input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('#toasts', 'Kalendář je odpojený');
  await until(async () => !/Rodina/.test(await p.text('.page .card')), 8000, 'kalendář pryč');
  await go('#/kalendar/mesic');
  await until(async () => !/Porada týmu/.test(await pageText()), 8000, 'události pryč');
  assert.match(await pageText(), /Zatím bez připojeného kalendáře/);
});

test('zamčení odstraní kalendář z obrazovky, odemčení vrátí stejnou stránku', { skip }, async () => {
  await go('#/kalendar/seznam');
  assert.match(await pageText(), /Oběd přesunutý/);
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
  // pole dostane fokus až v dalším snímku; pod zátěží později než za pevnou dobu a heslo by se napsalo mimo
  await until(() => p.ev(`document.activeElement?.type === 'password'`), 5000, 'fokus v poli hesla');
  assert.equal(await p.ev(`!!document.querySelector('.page')`), false);
  assert.equal(await p.ev(`document.body.textContent.includes('Oběd přesunutý')`), false);
  await p.type(PASSWORD);
  await p.key('Enter');
  await ready();
  assert.equal(await p.ev('location.hash'), '#/kalendar/seznam');
  await until(async () => /Oběd přesunutý/.test(await pageText()), 8000, 'obsah po odemčení');
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  const other = p.logs.filter(l => !/Cross-Origin-Opener-Policy|status of (401|403|409|422|429)/.test(l));
  assert.deepEqual(other, []);
  assert.ok(!a.logs.join('\n').includes('private-0011'), 'tajná adresa není v logu serveru');
});
