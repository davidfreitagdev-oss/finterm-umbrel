// Snímky všech obrazovek pro kontrolu vzhledu: node moje/test/ui/snimky.mjs <složka> [šířky, např. 1440,768,375]
// Projde první nastavení, Dnes, nastavení, zámek, obnovu, výpadky a ukázku prvků s vymyšlenými daty.
import fs from 'node:fs';
import path from 'node:path';
import { startBrowser, until, sleep } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';

const outDir = path.resolve(process.argv[2] ?? 'snimky');
const widths = (process.argv[3] ?? '1440,768,375').split(',').map(Number);
const only = process.argv[4] ? new RegExp(process.argv[4]) : null;
fs.mkdirSync(outDir, { recursive: true });

const day = (n = 0) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = [
  { id: 'a1', kind: 'ucet', title: 'Zaplatit zálohu na elektřinu', sub: 'Elektrárny Příklad · 1 850 Kč', date: day(0), urgency: 3, link: '#/ukazka/tabulky', action: { label: 'Zaplaceno', path: '/testy-hotovo/a1', done: 'Označeno jako zaplacené' } },
  { id: 'a2', kind: 'navrh', title: 'Zkontrolovat přečtenou zprávu z laboratoře', sub: 'Návrh AI čeká na potvrzení', at: new Date(Date.now() - 3600e3).toISOString(), urgency: 3, link: '#/ukazka/kontrola' },
  { id: 'b1', kind: 'schuzka', title: 'Zubní prohlídka', sub: 'Poliklinika Vymyšlená', at: new Date(Date.now() + 2 * 3600e3).toISOString(), urgency: 2, link: '#/ukazka/prvky' },
  { id: 'b2', kind: 'lek', title: 'Lék docházející za 5 dní', sub: 'Objednejte recept', date: day(5), urgency: 2, link: '#/ukazka/prvky' },
  { id: 'c1', kind: 'posta', title: 'Odpovědět na dotaz k výsledkům', sub: 'Poliklinika Vymyšlená', at: new Date(Date.now() - 86400e3).toISOString(), urgency: 1, link: '#/ukazka/cteni' },
  { id: 'c2', kind: 'posta', title: 'Potvrdit termín schůzky výboru', sub: 'Spolek Ukázka', at: new Date(Date.now() - 2 * 86400e3).toISOString(), urgency: 1, link: '#/ukazka/cteni' },
  { id: 'c3', kind: 'posta', title: 'Faktura za internet', sub: 'Poskytovatel Příklad', at: new Date(Date.now() - 2 * 86400e3).toISOString(), urgency: 1, link: '#/ukazka/cteni' },
  { id: 'c4', kind: 'posta', title: 'Dotaz souseda ke společné opravě plotu', sub: 'Soused z čísla 12', at: new Date(Date.now() - 3 * 86400e3).toISOString(), urgency: 1, link: '#/ukazka/cteni' },
  { id: 'c5', kind: 'posta', title: 'Pozvánka na třídní sraz', sub: 'Spolužák', at: new Date(Date.now() - 4 * 86400e3).toISOString(), urgency: 1, link: '#/ukazka/cteni' },
  { id: 'c6', kind: 'termin', title: 'Platnost řidičského průkazu', sub: 'Obnovit do 30 dní', date: day(12), urgency: 1, link: '#/ukazka/prvky' },
  { id: 'd1', kind: 'zarizeni', title: 'Klidový tep je druhý den vyšší než obvykle', sub: 'Souvislost neznamená příčinu', date: day(0), urgency: 0, link: '#/ukazka/grafy' },
];

let n = 0;
async function shot(p, w, name) {
  if (only && !only.test(name)) return;
  await sleep(250);
  const file = path.join(outDir, `${String(++n).padStart(2, '0')}-${name}-${w}.png`);
  fs.writeFileSync(file, await p.shot());
}
/** Snímek toho, co by vyšlo z tiskárny (tisková pravidla CSS na ploše o velikosti A4). */
async function printShot(p, w, name) {
  const [vw, vh] = await p.ev('[innerWidth, innerHeight]');
  await p.size(794, 1123, false);
  await p.S('Emulation.setEmulatedMedia', { media: 'print' });
  await shot(p, w, name);
  await p.S('Emulation.setEmulatedMedia', { media: '' });
  await p.size(vw, vh);
}
const H = { 1440: 900, 768: 1024, 375: 812, 360: 740 };

async function run(w) {
  const a = await startApp({ today: structuredClone(TODAY) });
  const b = await startBrowser();
  try {
    const p = await b.page();
    await p.size(w, H[w] ?? 900);
    await p.goto(`${a.url}?ukazka=1`, `!!document.querySelector('.lock-card')`);
    await shot(p, w, 'vitejte');
    await p.clickText('Založit nový trezor');
    await p.wait('.pw input[type=password]');
    await shot(p, w, 'heslo-prazdne');
    await p.click('.pw input[autocomplete=new-password]');
    await p.type('heslo12345678');
    await sleep(300);
    await shot(p, w, 'heslo-slabe');
    await p.fill('.pw .field:first-child input', 'Nejneobhospodařovávatelnějšími');
    await sleep(300);
    await shot(p, w, 'heslo-jedno-slovo');
    await p.fill('.pw .field:first-child input', PASSWORD);
    await p.click('.pw .field:nth-child(2) input');
    await p.type(PASSWORD);
    await sleep(300);
    await shot(p, w, 'heslo-silne');
    await p.clickText('Pokračovat');
    await p.wait('.keybox');
    await shot(p, w, 'klic');
    const key = await p.ev(`[...document.querySelectorAll('.keyg')].map(e=>e.lastChild.textContent).join('-')`);
    await p.ev(`window.print = () => {}; true`);
    await p.clickText('Vytisknout');
    await printShot(p, w, 'tisk-klic');
    await p.ev(`import('/js/core/ui.js').then(m=>{m.clearPrint();return true})`);
    await p.clickText('Mám ho uložený');
    await p.wait('.key-check');
    await p.click('.key-check .field:first-child input');
    await p.type('ZZZZ');
    await p.key('Enter');
    await p.wait('#kc-e:not([hidden])');
    await shot(p, w, 'klic-kontrola-chyba');
    const pick = await p.ev(`[...document.querySelectorAll('.key-check label')].map(l=>parseInt(l.textContent))`);
    const groups = key.split('-');
    await p.fill('.key-check .field:first-child input', groups[pick[0] - 1]);
    await p.fill('.key-check .field:nth-child(2) input', groups[pick[1] - 1]);
    await p.clickText('Potvrdit');
    await p.wait('.dn-group');
    await shot(p, w, 'dnes');
    // AI počítač a hledání
    await p.click('.ai-btn');
    await p.wait('.modal');
    await shot(p, w, 'ai-pocitac');
    await p.key('Escape');
    await p.gone('.modal');
    if (w < 761) { await p.click('#tabbar button.tb-a'); await p.wait('.more'); await shot(p, w, 'vice'); await p.key('Escape'); await p.gone('.modal'); }
    await p.click('.search-btn');
    await p.wait('.search-in');
    await p.type('zabe');
    await sleep(500);
    await shot(p, w, 'hledani');
    await p.key('Escape');
    await p.gone('.modal');
    // nastavení
    await p.ev(`location.hash='#/nastaveni'`);
    await sleep(400);
    await shot(p, w, 'nastaveni');
    await p.ev(`location.hash='#/nastaveni/zabezpeceni'`);
    await p.wait('.tbl');
    await shot(p, w, 'zabezpeceni');
    await p.clickText('Změnit heslo', '.page');
    await p.wait('.modal .pw');
    await shot(p, w, 'zmena-hesla');
    await p.key('Escape');
    await p.gone('.modal');
    // nový záchranný klíč: okno zůstane i při přechodu jinam a Dnes upozorní, dokud ho nepotvrdíte
    await p.clickText('Vytvořit nový klíč', '.page');
    await p.wait('.modal input[type=password]');
    await p.click('.modal input[type=password]');
    await p.type(PASSWORD);
    await p.key('Enter');
    await p.wait('.modal .keybox');
    await shot(p, w, 'novy-klic');
    const key2 = await p.ev(`[...document.querySelectorAll('.keyg')].map(e=>e.lastChild.textContent).join('-')`);
    await p.ev(`location.hash='#/dnes'`);
    await p.wait('#main .key-pending');
    await p.clickText('Mám ho uložený', '.modal');
    await p.wait('.modal .key-check');
    await shot(p, w, 'novy-klic-kontrola');
    const pick2 = await p.ev(`[...document.querySelectorAll('.modal .key-check label')].map(l=>parseInt(l.textContent))`);
    await p.fill('.modal .key-check .field:first-child input', key2.split('-')[pick2[0] - 1]);
    await p.fill('.modal .key-check .field:nth-child(2) input', key2.split('-')[pick2[1] - 1]);
    await p.clickText('Potvrdit', '.modal');
    await p.gone('.modal');
    await p.ev(`sessionStorage.setItem('moje.keyPending', '1'); location.hash='#/test-neni'; true`);
    await sleep(200);
    await p.ev(`location.hash='#/dnes'`);
    await p.wait('#main .key-pending');
    await shot(p, w, 'dnes-klic-nepotvrzen');
    await p.ev(`import('/js/core/lock.js').then(m=>{m.clearKeyPending();return true})`);
    await p.ev(`location.hash='#/nastaveni/zabezpeceni'`);
    await p.wait('.tbl');
    await p.ev(`location.hash='#/nastaveni/zalohy'`);
    await p.waitText('.page', 'Místní snímky');
    await shot(p, w, 'zalohy');
    await p.clickText('Stáhnout zálohu', '.page');
    await p.wait('.modal input[type=password]');
    await shot(p, w, 'potvrzeni-heslem');
    await p.key('Escape');
    await p.ev(`location.hash='#/nastaveni/o-aplikaci'`);
    await p.waitText('.page', 'Zásady');
    await shot(p, w, 'o-aplikaci');
    await printShot(p, w, 'tisk-bez-listu');
    // ukázka prvků
    for (const sub of ['prvky', 'formulare', 'tabulky', 'grafy', 'cteni', 'kontrola', 'tisk', 'okna']) {
      await p.ev(`location.hash='#/ukazka/${sub}'`);
      await p.wait(`.page-ukazka .tab.active[data-id="${sub}"]`);
      await sleep(300);
      if (sub === 'formulare') {
        await p.click('#main form button[type=submit]');
        await sleep(200);
        await shot(p, w, 'ukazka-formular-povinne');
        await p.click('#main form input[name=vendor]');
        await p.type('Vodárny Ukázkov');
        await p.click('#main form .money input');
        await p.type('250000');
        await p.ev(`document.querySelector('#main form input[type=date]').value='${day(7)}'`);
        await p.click('#main form button[type=submit]');
        await p.wait('#main .has-err');
        await sleep(200);
      }
      if (sub === 'grafy') { await p.click('.chart-plot'); await p.key('ArrowLeft'); }
      if (sub === 'kontrola') { await p.ev(`document.querySelector('.rv-row.is-unsure .rv-ok')?.click()`); }
      await shot(p, w, `ukazka-${sub}`);
      await p.ev(`document.querySelectorAll('form.form').forEach(f=>{f.dirty=false});document.querySelectorAll('[data-unsaved]').forEach(x=>delete x.dataset.unsaved)`);
    }
    await p.ev(`location.hash='#/ukazka/okna'`);
    await p.clickText('Okno s formulářem');
    await p.wait('.modal form');
    await p.click('.modal form input');
    await p.type('Rozepsaný úkol');
    await p.key('Escape');
    await p.wait('.modal-x');
    await shot(p, w, 'okno-zahodit');
    await p.clickText('Zpět k úpravám');
    await p.key('Escape');
    await p.clickText('Zahodit změny');
    // varování před zamčením
    await p.ev(`(()=>{const real=Date.now.bind(Date);const off=(window.__lockMin||15)*60e3-45e3;Date.now=()=>real()+off;})()`);
    await p.wait('.lock-btn.is-warn', 5000);
    await shot(p, w, 'varovani-zamceni');
    await p.ev(`location.reload()`);
    await sleep(1500);
    await p.wait('#nav, #tabbar');
    // zámek
    await p.click('.lock-btn');
    await p.wait('.lock-card input[type=password]');
    await shot(p, w, 'zamceno');
    await p.click('.lock-card input[type=password]');
    await p.type('spatne heslo 1');
    await p.key('Enter');
    await p.wait('.lock-card .field-err:not([hidden])');
    await shot(p, w, 'spatne-heslo');
    for (let i = 0; i < 4; i++) { await p.fill('.lock-card input[type=password]', `spatne heslo ${i + 2}`); await p.key('Enter'); await sleep(250); }
    await p.wait('.lock-wait:not([hidden])');
    await shot(p, w, 'cekani');
    await p.clickText('Zapomněli jste heslo?');
    await p.wait('.key-in');
    await shot(p, w, 'obnova-hesla');
    await p.ev(`import('/js/core/lock.js').then(m=>m.showHost())`);
    await p.waitText('.lock-card', 'Tailscale');
    await shot(p, w, 'tailscale');
    // skutečná cesta start(): server se neozve (síť odmítnutá přímo ve stránce) a pak přihlášení cizí proxy
    await p.ev(`window.__realFetch = window.fetch; window.fetch = () => Promise.reject(new TypeError('Failed to fetch')); import('/js/core/lock.js').then(m=>{m.start();return true})`);
    await p.waitText('.lock-card', 'Aplikace neodpovídá');
    await shot(p, w, 'offline');
    await p.ev(`window.fetch = window.__realFetch; import('/js/core/lock.js').then(m=>{m.showReauth();return true})`);
    await p.waitText('.lock-card', 'Před Moje je další přihlášení');
    await shot(p, w, 'cizi-prihlaseni');
    // vstup přes FinTerm: bez propustky a s už použitým lístkem
    await p.fake({ '/api/stav': { status: 403, json: { error: 'Otevřete Moje přes FinTerm.', code: 'VSTUP' } }, '/api/vstup': { status: 403, json: { error: 'x', code: 'LISTEK' } } });
    await p.goto(`${a.url}?vstup=1`, `!!document.querySelector('.is-entry')`);
    await shot(p, w, 'vstup');
    await p.goto(`${a.url}?vstup=2#vstup=pouzity`, `!!document.querySelector('.is-entry .notice')`);
    await shot(p, w, 'vstup-pouzity-listek');
  } finally {
    await b.stop();
    await a.stop();
  }
  // obnova ze zálohy: jen čistá instalace
  const a2 = await startApp();
  const b2 = await startBrowser();
  try {
    const p = await b2.page();
    await p.size(w, H[w] ?? 900);
    await p.goto(a2.url, `!!document.querySelector('.lock-card')`);
    await p.clickText('Obnovit ze zálohy');
    await p.waitText('.lock-card', '.mojezaloha');
    await shot(p, w, 'obnova-zalohy');
  } finally { await b2.stop(); await a2.stop(); }
}

for (const w of widths) { n = 0; await run(w); console.log(`${w}: hotovo`); }
