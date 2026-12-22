// Stránka Zařízení v bezhlavém Edge/Chrome nad skutečným serverem: prázdné stavy bez připojených služeb, ruční měření,
// přehled, spánek, trendy a souvislosti s vymyšlenými daty, nastavení telefonu s QR kódem a testem, zamčení.
// Šířky 360 a 1440 px bez vodorovného posouvání, dotykové cíle na telefonu.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import { request } from '../helpers.js';
import google from '../../../finterm-terminal/hooks/moje/lib/mod/google.js';
import { createZarizeni } from '../../../finterm-terminal/hooks/moje/lib/mod/zarizeni.js';
import { merge } from '../../../finterm-terminal/hooks/moje/lib/mod/zarizeni/days.js';
import { addDays, localDay } from '../../../finterm-terminal/hooks/moje/lib/util.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const SUBS = ['prehled', 'spanek', 'trendy', 'souvislosti', 'mereni'];
let a, b, p;

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [google, createZarizeni({ historyPauseMs: 0 })] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
});
after(async () => { await b?.stop(); await a?.stop(); });

/** Trezor se založí přes API a token se předá stránce; první spuštění s klíčem testuje jádro. */
async function login() {
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  const ok = await p.ev(`fetch('/api/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:${JSON.stringify(PASSWORD)}})}).then(r=>r.json()).then(j=>{sessionStorage.setItem('moje.token', j.token); return !!j.token})`);
  assert.ok(ok);
  await p.goto(`${a.url}?znovu=1#/zarizeni`, `!!document.querySelector('#nav')`);
}

const show = async (hash, text) => {
  await p.ev(`location.hash=${JSON.stringify(hash)}`);
  await p.waitText('#main', text, 10_000);
  await sleep(150);
};

/** Na šířce bez posouvání do strany; na telefonu navíc dotykové cíle aspoň 40 px. */
async function fits(what, width) {
  const over = await p.ev(`(()=>{const d=document.documentElement,m=document.querySelector('#main');return Math.max(d.scrollWidth-innerWidth, m.scrollWidth-m.clientWidth)})()`);
  assert.equal(over, 0, `${what}: vodorovné posouvání při ${width} px`);
  if (width <= 400) assert.deepEqual(await p.ev(SMALL_TARGETS), [], `${what}: malé dotykové cíle při ${width} px`);
}

async function everyWidth(fn) {
  for (const [w, hgt] of [[360, 760], [1440, 900]]) {
    await p.size(w, hgt);
    await sleep(200);
    await fn(w);
  }
}

test('bez dat a bez připojení: každá podstránka vysvětlí první krok a co připojením přibude', { skip }, async () => {
  await login();
  assert.equal(await p.ev('isSecureContext'), false);
  await p.waitText('#main', 'Zatím žádná data ze zařízení');
  assert.match(await p.text('#main'), /Připojte Google Health.*každých 30 minut/s);
  assert.ok(await p.ev(`[...document.querySelectorAll('#main a')].some(x=>x.getAttribute('href')==='#/nastaveni/google')`), 'odkaz na připojení');
  assert.match(await p.text('#main'), /Proč se kroky liší od aplikace Google/);
  await everyWidth(async w => {
    await show('#/zarizeni/prehled', 'Zatím žádná data ze zařízení');
    await fits('přehled bez dat', w);
    await show('#/zarizeni/spanek', 'Zatím bez dat');
    await fits('spánek bez dat', w);
    await show('#/zarizeni/trendy', 'Zatím bez dat');
    await fits('trendy bez dat', w);
    await show('#/zarizeni/souvislosti', 'Souvislost neznamená příčinu.');
    assert.match(await p.text('#main'), /aspoň 10 dní v každé skupině/);
    await fits('souvislosti bez dat', w);
    await show('#/zarizeni/mereni', 'Zapsat měření');
    await fits('měření bez dat', w);
  });
  assert.deepEqual(p.errors, []);
});

test('ruční měření: formulář podle druhu, uložení, chyba u pole a smazání do koše', { skip }, async () => {
  await show('#/zarizeni/mereni', 'Zapsat měření');
  await p.fill('form [data-name=vaha] input', '80,4');
  await p.clickText('Uložit měření', '#main');
  await p.waitText('#main table, #main .tbl', '80,4 kg', 8000).catch(async () => p.waitText('#main', '80,4 kg'));
  assert.equal(a.app.ctx.col('measures').list()[0].value, 80.4);
  // tlak: jiná pole, mimo rozsah se ukáže u pole
  await p.ev(`(()=>{const s=document.querySelector('form [data-name=kind] select');s.value='tlak';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  await p.wait('form [data-name=sys]:not([hidden]) input');
  await p.fill('form [data-name=sys] input', '128');
  await p.fill('form [data-name=dia] input', '500');
  await p.clickText('Uložit měření', '#main');
  await p.waitText('form [data-name=dia] .field-err', 'Největší možná hodnota');
  await p.fill('form [data-name=dia] input', '84');
  await p.clickText('Uložit měření', '#main');
  await p.waitText('#main', '128/84 mmHg');
  assert.match(await p.text('#main'), /Přehled vašich záznamů, ne lékařské hodnocení\./);
  await p.click('#main button[aria-label^="Smazat měření"]');
  await p.waitText('#toasts', 'Měření je v koši.');
  await until(() => a.app.ctx.col('measures').count() === 1, 5000, 'smazání');
});

/** 120 dní vymyšlených dat: o víkendu delší spánek, klidový tep poslední dva dny výš. */
async function seed() {
  const today = localDay(Date.now());
  const recs = [];
  const sleeps = [];
  for (let i = 119; i >= 0; i--) {
    const day = addDays(today, -i);
    const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
    const weekend = wd === 0 || wd === 6;
    const sleepMin = (weekend ? 490 : 420) + ((i * 7) % 11) - 5;
    const end = Date.parse(`${day}T05:30:00Z`);
    const start = end - (sleepMin + 20) * 60_000;
    recs.push(merge({ day, layers: { google: {
      steps: i === 0 ? 2400 : 7000 + ((i * 37) % 3000), distanceM: 5200, kcal: 2300, activeKcal: 450, azm: 22,
      hrAvg: 68, hrMin: 50, hrMax: 140, rhr: i <= 1 ? 64 : 55 + ((i * 5) % 11) / 5, hrv: 42 + (i % 4), spo2Avg: 95.8, spo2Min: 93, resp: 14.2, skinTempDelta: 0.1,
      sleepMin, inBedMin: sleepMin + 20, sleepStart: new Date(start).toISOString(), sleepEnd: new Date(end).toISOString(), deepMin: 90, remMin: 80, lightMin: sleepMin - 170, awakeMin: 20,
    } } }));
    sleeps.push({ id: `g-${i}`, day, src: 'google', extId: String(i), start, end, main: true, processed: true, sleepMin, inBedMin: sleepMin + 20, deepMin: 90, remMin: 80, lightMin: sleepMin - 170, awakeMin: 20, stages: [] });
  }
  await a.app.ctx.col('daily').putMany(recs);
  await a.app.ctx.col('sleeps').putMany(sleeps);
}

test('s daty: přehled s upozorněním, spánek, trendy a souvislosti na telefonu i počítači', { skip }, async () => {
  await seed();
  await everyWidth(async w => {
    await show('#/zarizeni/prehled', 'Kroky dnes');
    assert.match(await p.text('#main'), /Klidový tep je druhý den vyšší než obvykle/);
    assert.match(await p.text('#main'), /Přehled vašich záznamů, ne lékařské hodnocení/);
    assert.match(await p.text('#main'), /Kroky z Google Health API bývají o 0,3 až 15 % nižší/);
    assert.ok(await p.count('#main svg') > 0, 'graf kroků');
    await fits('přehled', w);
    await show('#/zarizeni/spanek', 'Noc na');
    assert.ok(await p.count('#main .heat') > 0 || await p.count('#main svg') > 1, 'kalendář spánku');
    await fits('spánek', w);
    await show('#/zarizeni/trendy', 'Osobní normál');
    assert.match(await p.text('#main'), /Klidový tep/);
    // osobní normál není laboratorní mez: popis grafu pro čtečky mluví o obvyklém rozpětí
    const labels = await p.ev(`[...document.querySelectorAll('#main [aria-label]')].map(x => x.getAttribute('aria-label')).join(' | ')`);
    assert.match(labels, /obvyklé rozpětí \d/);
    assert.doesNotMatch(labels, /referenční me/);
    await fits('trendy', w);
    await show('#/zarizeni/souvislosti', 'Výrazné souvislosti');
    await p.waitText('#main', 'Délka spánku: o', 20_000);
    assert.match(await p.text('#main'), /o víkendu/);
    assert.match(await p.text('#main'), /Souvislost neznamená příčinu\./);
    await fits('souvislosti', w);
  });
  await show('#/zarizeni/trendy?dni=30', 'Osobní normál');
  await p.click('#main [data-name=alerts] input');
  await p.clickText('Uložit', '#main form');
  await p.waitText('#toasts', 'Uloženo.');
  assert.equal(a.app.ctx.settings.get().zarizeni.alerts, false, 'vypnutá upozornění na odchylky');
  await p.clickText('rok', '#main .toolbar');
  await until(() => p.ev(`location.hash.includes('dni=365')`), 5000, 'volba období');
  assert.deepEqual(p.errors, []);
});

test('telefon: token jen s heslem, QR kód a ruční údaje, test z telefonu dorazí', { skip }, async () => {
  await show('#/zarizeni/prehled', 'Zdroje dat');
  await p.clickText('Nastavit telefon', '#main');
  await p.waitText('.modal', 'HC Webhook');
  assert.match(await p.text('.modal'), /\/ingest\/hc/);
  assert.match(await p.text('.modal'), /Adresa musí mít port 8421/);
  assert.match(await p.text('.modal'), /Nejdřív Add Header, teprve pak Save/);
  await p.clickText('Vytvořit přístup pro telefon', '.modal');
  await until(() => p.ev(`[...document.querySelectorAll('.modal h2')].some(e=>e.textContent.includes('Potvrďte heslem'))`), 8000, 'dotaz na heslo');
  await until(() => p.ev(`document.activeElement?.type === 'password'`), 5000, 'fokus v poli hesla');
  await p.type(PASSWORD);
  await p.key('Enter');
  await until(() => p.ev(`[...document.querySelectorAll('.modal')].some(e=>e.textContent.includes('Token se ukazuje jen teď'))`), 10_000, 'okno s tokenem');
  assert.equal(await p.count('.modal svg.qr'), 1);
  const value = await p.ev(`[...document.querySelectorAll('.modal .mono')].map(e=>e.textContent).find(t=>t.startsWith('Bearer '))`);
  assert.match(value, /^Bearer [A-Za-z0-9_-]{43}$/);
  assert.ok(!(await p.ev(`document.getElementById('live').textContent.includes('Bearer')`)), 'token nikdy do živé oblasti');
  await p.size(360, 760);
  await sleep(200);
  assert.equal(await p.ev(`(()=>{const m=document.querySelector('.modal');return m.scrollWidth-m.clientWidth})()`), 0, 'okno s tokenem na telefonu');
  await p.size(1440, 900);
  const r = await request(a.port, 'POST', '/ingest/hc', { headers: { Authorization: value, 'Content-Type': 'application/json' }, body: JSON.stringify({ timestamp: new Date().toISOString(), app_version: '1.9.36', timezone: 'UTC', test: true, steps: [{ count: 1, start_time: '2026-12-20T00:00:00Z', end_time: '2026-12-20T01:00:00Z' }] }) });
  assert.equal(r.status, 200);
  await p.waitText('.modal', 'Test z telefonu dorazil', 10_000);
  // oznámení z minulého kroku by překrylo tlačítko zavření
  await p.ev(`document.getElementById('toasts').replaceChildren()`);
  await p.click('.modal .modal-h button');
  await p.gone('.modal');
});

test('zamčení: obsah stránky zmizí, po odemčení se vrátí', { skip }, async () => {
  await show('#/zarizeni/prehled', 'Kroky dnes');
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
  assert.equal(await p.ev(`document.querySelector('#app').textContent.includes('Kroky dnes')`), false);
  assert.equal(await p.ev(`document.body.textContent.includes('Bearer')`), false);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('#main', 'Kroky dnes', 10_000);
  assert.deepEqual(p.errors, []);
});
