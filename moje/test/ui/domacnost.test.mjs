// Domácnost a Nastavení → Domácnost v bezhlavém Edge/Chrome nad skutečným serverem s falešným Home Assistantem:
// vypnutý stav, připojení s heslem, zkouška spojení, výběr entit, dlaždice, výpadek, rozvržení 360/1440 px a zamčení.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import { fakeFetch } from '../helpers.js';
import domacnost from '../../../finterm-terminal/hooks/moje/lib/mod/domacnost.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const HA = 'http://10.21.0.1:8123';
const TOKEN = 'eyJ0eXAiOiJKV1QifQ.vymysleny.token';
const recent = min => new Date(Date.now() - min * 60_000).toISOString();
const STATES = [
  { entity_id: 'sensor.obyvak_teplota', state: '21.5', attributes: { friendly_name: 'Obývák teplota', unit_of_measurement: '°C', device_class: 'temperature' }, last_changed: recent(30), last_updated: recent(5) },
  { entity_id: 'sensor.obyvak_vlhkost', state: '44', attributes: { friendly_name: 'Obývák vlhkost', unit_of_measurement: '%', device_class: 'humidity' }, last_changed: recent(30), last_updated: recent(5) },
  { entity_id: 'binary_sensor.vchodove_dvere', state: 'off', attributes: { friendly_name: 'Vchodové dveře', device_class: 'door' }, last_changed: recent(120), last_updated: recent(120) },
  { entity_id: 'sensor.sklep_baterie', state: 'unavailable', attributes: { friendly_name: 'Sklep – baterie čidla s velmi dlouhým názvem, který se musí zalomit', unit_of_measurement: '%' }, last_changed: recent(300), last_updated: recent(300) },
  { entity_id: 'light.kuchyn', state: 'on', attributes: { friendly_name: 'Kuchyň světlo' }, last_changed: recent(10), last_updated: recent(10) },
  { entity_id: 'sun.sun', state: 'below_horizon', attributes: { friendly_name: 'Slunce' }, last_changed: recent(60), last_updated: recent(60) },
];

const ha = { down: false };
const fetchImpl = fakeFetch((url, init) => {
  if (ha.down) throw new TypeError('fetch failed');
  if (init.headers?.authorization !== `Bearer ${TOKEN}`) return new Response('401: Unauthorized', { status: 401 });
  if (url === `${HA}/api/`) return { message: 'API running.' };
  if (url === `${HA}/api/states`) return STATES;
  return null;
});

let a, b, p;
before(async () => {
  if (skip) return;
  // izolovaná kopie public/ jen s jádrem a stránkami Domácnosti: rozpracované stránky jiných modulů test neovlivní
  a = await startApp({ modules: [domacnost], pages: ['domacnost', 'nastaveni-domacnost'], fetchImpl });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await login(a, p);
});
after(async () => { await b?.stop(); await a?.stop(); });

const go = async (hash, ready) => {
  await p.ev(`location.hash=${JSON.stringify(hash)}`);
  await until(() => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 8000, hash);
  if (ready) await p.waitText('#main', ready);
};
const text = () => p.ev(`document.querySelector('#main').textContent`);
const clearToasts = () => p.ev(`document.getElementById('toasts').replaceChildren()`);

test('bez Home Assistantu: vysvětlení, co přibude, a cesta do nastavení s výchozí adresou', { skip }, async () => {
  await go('#/domacnost', 'Home Assistant není připojený');
  assert.match(await text(), /nic nezapíná ani nevypíná/);
  await p.clickText('Připojit Home Assistant', '#main');
  await until(() => p.ev(`location.hash === '#/nastaveni/domacnost'`), 5000, 'nastavení');
  await p.waitText('#main', 'Jak získat token');
  assert.equal(await p.ev(`document.querySelector('#main input[name=url]').value`), HA);
  assert.match(await text(), /Long-lived access tokens/);
  assert.match(await text(), /Nejdřív připojte Home Assistant/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('připojení s potvrzením heslem, token se pak nezobrazí, zkouška spojení', { skip }, async () => {
  await p.click('#main input[name=token]');
  await p.type(TOKEN);
  await clearToasts();
  await p.clickText('Připojit', '#main .form-actions');
  await p.waitText('.modal h2', 'Potvrďte heslem');
  await p.fill('.modal input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('#toasts', 'Spojení funguje. Home Assistant hlásí 6 entit.', 10_000);
  await p.waitText('#main', 'připojeno');
  assert.equal(await p.ev(`document.querySelector('#main input[name=token]').value`), '', 'token se zpět nezobrazí');
  assert.equal(await p.ev(`document.body.innerText.includes(${JSON.stringify(TOKEN)})`), false);
  await clearToasts();
  await p.clickText('Vyzkoušet spojení', '#main');
  await p.waitText('#main [role=status]', 'Spojení funguje');
});

test('výběr entit a dlaždice s hodnotou, jednotkou a stářím', { skip }, async () => {
  await p.waitText('#main', 'Obývák teplota');
  await p.click('#main .searchf input, #main input[type=search]');
  await p.type('obývák');
  await until(async () => (await p.count('#main label.chk')) === 2, 5000, 'filtr');
  for (const id of ['sensor.obyvak_teplota', 'sensor.obyvak_vlhkost']) await p.ev(`[...document.querySelectorAll('#main label.chk')].find(l => l.textContent.includes(${JSON.stringify(id)})).querySelector('input').click()`);
  await p.fill('#main .searchf input, #main input[type=search]', 'e');
  for (const id of ['binary_sensor.vchodove_dvere', 'sensor.sklep_baterie']) {
    await until(() => p.ev(`[...document.querySelectorAll('#main label.chk')].some(l => l.textContent.includes(${JSON.stringify(id)}))`), 5000, id);
    await p.ev(`[...document.querySelectorAll('#main label.chk')].find(l => l.textContent.includes(${JSON.stringify(id)})).querySelector('input').click()`);
  }
  assert.match(await text(), /Vybráno 4 z nejvýš 60/);
  await clearToasts();
  await p.clickText('Uložit výběr', '#main');
  await p.waitText('#toasts', 'Výběr je uložený');
  await go('#/domacnost', 'Obývák teplota');
  assert.equal(await p.count('#main .stat'), 4);
  const tiles = await p.ev(`[...document.querySelectorAll('#main .stat')].map(s => s.textContent)`);
  assert.match(tiles[0], /Obývák teplota21,5\s°Caktualizováno před 5\smin/);
  assert.match(tiles[1], /44\s%/);
  assert.match(tiles[2], /Vchodové dveřezavřenozměna (před 2\sh|včera)/);
  assert.match(tiles[3], /nedostupné/);
  assert.equal(await p.count('#main .stat.tone-warn'), 1);
  assert.ok(fetchImpl.calls.every(c => c.method === 'GET' && [`${HA}/api/`, `${HA}/api/states`].includes(c.url)), 'jen čtení dvou adres');
});

test('výpadek Home Assistantu: hláška a poslední známé hodnoty', { skip }, async () => {
  ha.down = true;
  await clearToasts();
  await p.clickText('Obnovit', '.page-h');
  await p.waitText('#main', 'Home Assistant neodpovídá.');
  assert.match(await text(), /Ukazuji poslední známé hodnoty/);
  assert.equal(await p.count('#main .stat'), 4);
  assert.doesNotMatch(await text(), /10\.21\.0\.1|token/i);
  ha.down = false;
});

test('rozvržení: 360 px s dotykem a 1440 px bez vodorovného posouvání, cíle aspoň 40 px', { skip }, async () => {
  const bad = [], small = [];
  for (const [w, hgt, touch] of [[360, 740, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    for (const hs of ['#/domacnost', '#/nastaveni/domacnost']) {
      await go(hs);
      await sleep(150);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0) bad.push(`${w}px ${hs} ${JSON.stringify(m)}`);
      if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px ${hs}: ${s}`);
    }
  }
  await p.size(1440, 900);
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
});

test('zamčení: dlaždice zmizí z DOM a obnovování se zastaví; po odemčení zpět', { skip }, async () => {
  await go('#/domacnost', 'Obývák teplota');
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
  await sleep(100);
  assert.equal(await p.count('.stat'), 0);
  assert.equal(await p.ev(`document.body.textContent.includes('Obývák')`), false);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('#main', 'Obývák teplota', 15_000);
  assert.equal(await p.ev('location.hash'), '#/domacnost');
  assert.deepEqual(p.errors, []);
});
