// Domácnost: Home Assistant jen pro čtení (GET /api/ a /api/states), token tajný a jen na uloženou adresu, sudo u připojení.
import test from 'node:test';
import assert from 'node:assert/strict';
import domacnost from '../../finterm-terminal/hooks/moje/lib/mod/domacnost.js';
import { createTestApp, fakeFetch } from './helpers.js';

const TOKEN = 'eyJ0eXAiOiJKV1QifQ.vymysleny-token.Podpis_123';
const HA = 'http://10.21.0.1:8123';
const at = '2026-12-21T08:55:00+00:00';
const STATES = [
  { entity_id: 'sensor.obyvak_teplota', state: '21.5', attributes: { friendly_name: 'Obývák teplota', unit_of_measurement: '°C', device_class: 'temperature' }, last_changed: '2026-12-21T08:50:00+00:00', last_updated: at },
  { entity_id: 'binary_sensor.vchodove_dvere', state: 'off', attributes: { friendly_name: 'Vchodové dveře', device_class: 'door' }, last_changed: '2026-12-21T07:00:00+00:00', last_updated: at },
  { entity_id: 'binary_sensor.kour_chodba', state: 'on', attributes: { friendly_name: 'Kouřový hlásič', device_class: 'smoke' }, last_changed: at, last_updated: at },
  { entity_id: 'sensor.sklep_vlhkost', state: 'unavailable', attributes: { friendly_name: 'Sklep vlhkost', unit_of_measurement: '%' }, last_changed: at, last_updated: at },
  { entity_id: 'sensor.posledni_prani', state: '2026-12-20T18:00:00+00:00', attributes: { friendly_name: 'Poslední praní', device_class: 'timestamp' }, last_changed: at, last_updated: at },
  { entity_id: 'light.kuchyn', state: 'on', attributes: { friendly_name: '‮Kuchyň <b>světlo</b>' }, last_changed: at, last_updated: at },
  { entity_id: 'Spatne ID', state: 'on', attributes: {} },
  'nesmysl',
];

function homeAssistant() {
  const ha = { states: STATES, fail: null };
  const fetch = fakeFetch((url, init) => {
    if (ha.fail === 'network') throw new TypeError('fetch failed');
    if (init.headers?.authorization !== `Bearer ${TOKEN}`) return new Response('401: Unauthorized', { status: 401 });
    if (url === `${HA}/api/`) return { message: 'API running.' };
    if (url === `${HA}/api/states`) return ha.states;
    return null;
  });
  return { ha, fetch };
}

async function ready(t) {
  const { ha, fetch } = homeAssistant();
  const app = await createTestApp({ modules: [domacnost], fetchImpl: fetch });
  t.after(app.close);
  await app.setup();
  return { app, ha, fetch };
}
const connect = (app, body = { url: HA, token: TOKEN }) => app.put('/api/domacnost/pripojeni', body);
const conn = async app => (await app.get('/api/domacnost/pripojeni')).json;
const onlyReads = fetch => fetch.calls.every(c => c.method === 'GET' && c.body === null && [`${HA}/api/`, `${HA}/api/states`].includes(c.url));

test('výchozí stav: adresa 10.21.0.1:8123, bez tokenu, nic se neposílá', async t => {
  const { app, fetch } = await ready(t);
  assert.deepEqual(await conn(app), { url: HA, token: { set: false }, connected: false, entities: [] });
  assert.deepEqual((await app.get('/api/nastaveni')).json.home, { entities: [] }, 'v obecném nastavení je jen výběr entit');
  const d = (await app.get('/api/domacnost')).json;
  assert.deepEqual([d.connected, d.tiles, d.url], [false, [], HA]);
  assert.equal((await app.get('/api/domacnost/entity')).json.code, 'NOT_CONNECTED');
  assert.deepEqual((await app.get('/api/dnes')).json.items, []);
  assert.equal(fetch.calls.length, 0);
});

test('připojení jen s heslem, token se nikdy nevrací ani neloguje, zkouška spojení jen čte', async t => {
  const { app, fetch } = await ready(t);
  const denied = await connect(app);
  assert.deepEqual([denied.status, denied.json.code], [403, 'SUDO']);
  await app.sudo();
  const ok = await connect(app);
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json, { url: HA, connected: true, entities: [], tokenDropped: false });
  assert.deepEqual((await conn(app)).token, { set: true });

  const test1 = (await app.post('/api/domacnost/zkouska', {})).json;
  assert.deepEqual(test1, { ok: true, code: 'OK', count: 8, message: 'Spojení funguje. Home Assistant hlásí 8 entit.' });
  // uložený token se na jinou adresu neposílá
  const other = (await app.post('/api/domacnost/zkouska', { url: 'http://192.168.1.20:8123' })).json;
  assert.equal(other.code, 'NO_TOKEN');
  assert.ok(onlyReads(fetch), JSON.stringify(fetch.calls.map(c => [c.method, c.url])));
  assert.deepEqual(fetch.calls.map(c => c.url), [`${HA}/api/`, `${HA}/api/states`]);

  const audit = (await app.get('/api/audit')).json;
  assert.ok(audit.some(a => a.kind === 'sluzba.pripojena' && a.info.service === 'homeassistant'));
  const everything = JSON.stringify([audit, app.logs, (await app.get('/api/nastaveni')).json, await conn(app), (await app.get('/api/domacnost')).json]);
  assert.ok(!everything.includes(TOKEN) && !everything.includes('vymysleny-token'), 'token nikde mimo nastavení');

  assert.equal((await app.post('/api/domacnost/zkouska', { url: 'ftp://x' })).json.code, 'BAD_URL');
  assert.equal((await connect(app, { url: 'http://jmeno:heslo@10.21.0.1:8123', token: TOKEN })).json.field, 'url');
  assert.equal((await connect(app, { url: HA, token: 'mezera v tokenu' })).status, 422);
  assert.equal((await connect(app, { url: HA, token: TOKEN, navic: 1 })).status, 422);
});

test('výběr entit a dlaždice: hodnota, jednotka, stáří, texty stavů, Dnes jen s faktem', async t => {
  const { app, ha, fetch } = await ready(t);
  await app.sudo();
  await connect(app);
  const list = (await app.get('/api/domacnost/entity')).json;
  assert.equal(list.total, 8);
  assert.deepEqual(list.items.map(i => i.id), ['binary_sensor.kour_chodba', 'binary_sensor.vchodove_dvere', 'light.kuchyn', 'sensor.obyvak_teplota', 'sensor.posledni_prani', 'sensor.sklep_vlhkost']);
  assert.equal(list.items.find(i => i.id === 'light.kuchyn').name, 'Kuchyň <b>světlo</b>', 'řídicí znaky pryč, text zůstává textem');

  assert.equal((await app.put('/api/domacnost/vyber', { entities: [{ id: 'spatne' }] })).status, 422);
  assert.equal((await app.put('/api/domacnost/vyber', { entities: Array.from({ length: 61 }, (_, i) => ({ id: `sensor.s${i}` })) })).status, 422);
  const pick = ['sensor.obyvak_teplota', 'binary_sensor.vchodove_dvere', 'binary_sensor.kour_chodba', 'sensor.sklep_vlhkost', 'sensor.posledni_prani', 'sensor.zmizela'];
  const saved = await app.put('/api/domacnost/vyber', { entities: [...pick.map(id => ({ id })), { id: 'sensor.obyvak_teplota', label: 'dvakrát' }].map((e, i) => (i === 0 ? { ...e, label: 'Obývák' } : e)) });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.entities.length, 6, 'stejná entita jen jednou');

  const d = (await app.get('/api/domacnost')).json;
  const tile = id => d.tiles.find(x => x.id === id);
  assert.deepEqual([tile('sensor.obyvak_teplota').name, tile('sensor.obyvak_teplota').value, tile('sensor.obyvak_teplota').unit, tile('sensor.obyvak_teplota').text], ['Obývák', 21.5, '°C', null]);
  assert.equal(tile('sensor.obyvak_teplota').lastSeen, '2026-12-21T08:55:00.000Z');
  assert.equal(tile('binary_sensor.vchodove_dvere').text, 'zavřeno');
  assert.equal(tile('binary_sensor.kour_chodba').text, 'kouř');
  assert.deepEqual([tile('sensor.sklep_vlhkost').available, tile('sensor.sklep_vlhkost').text, tile('sensor.sklep_vlhkost').value], [false, 'nedostupné', null]);
  assert.equal(tile('sensor.posledni_prani').time, '2026-12-20T18:00:00.000Z');
  assert.deepEqual([tile('sensor.zmizela').found, tile('sensor.zmizela').value], [false, null]);
  assert.equal(d.error, null);

  const dnes = (await app.get('/api/dnes')).json.items;
  assert.deepEqual(dnes.map(i => [i.id, i.kind, i.urgency, i.title]), [['domacnost:binary_sensor.kour_chodba', 'varovani', 3, 'Kouřový hlásič: kouř']]);

  // výpadek: poslední známé hodnoty zůstanou, chyba bez adresy a tokenu, porucha v Dnes
  ha.fail = 'network';
  const down = (await app.get('/api/domacnost?obnovit=1')).json;
  assert.equal(down.error.code, 'NETWORK');
  assert.equal(down.tiles.length, 6);
  assert.ok(!JSON.stringify(down.error).includes('10.21'));
  assert.ok((await app.get('/api/dnes')).json.items.some(i => i.id === 'domacnost:spojeni' && i.kind === 'pripojeni'));
  ha.fail = null;
  assert.ok(onlyReads(fetch));
});

test('jiná adresa bez nového tokenu token zahodí, odpojení s heslem', async t => {
  const { app, fetch } = await ready(t);
  await app.sudo();
  await connect(app);
  // změna adresy bez tokenu token zahodí, na cizí adresu nic neodejde
  const moved = (await connect(app, { url: 'http://192.168.1.20:8123/api' })).json;
  assert.deepEqual([moved.url, moved.connected, moved.tokenDropped], ['http://192.168.1.20:8123', false, true]);
  assert.deepEqual((await conn(app)).token, { set: false });
  const before = fetch.calls.length;
  assert.equal((await app.post('/api/domacnost/zkouska', {})).json.code, 'NO_TOKEN');
  assert.equal(fetch.calls.length, before);
  // stejná adresa jinak zapsaná token ponechá
  await connect(app);
  assert.equal((await connect(app, { url: `${HA}/` })).json.tokenDropped, false);
  assert.deepEqual((await conn(app)).token, { set: true });

  await connect(app);
  const off = await app.del('/api/domacnost/pripojeni');
  assert.equal(off.status, 200);
  assert.deepEqual((await conn(app)).token, { set: false });
  const audit = (await app.get('/api/audit')).json.filter(a => a.kind === 'sluzba.odpojena');
  assert.ok(audit.length >= 2);
  assert.ok(onlyReads(fetch));
});

test('odpojení i připojení bez potvrzení heslem neprojde; zamčená část 423', async t => {
  const { app } = await ready(t);
  assert.equal((await app.del('/api/domacnost/pripojeni')).json.code, 'SUDO');
  app.ctx.vault.close('all');
  assert.equal((await app.get('/api/domacnost')).status, 423);
});

test('obecná trasa /api/nastaveni adresu ani token Home Assistantu nezmění, ani se sudo; audit jen z vlastních tras', async t => {
  // regrese: dřív šlo bez hesla uložit vlastní token, přesměrovat Domácnost na cizí server nebo token smazat
  const { app, fetch } = await ready(t);
  const kinds = async () => (await app.get('/api/audit')).json.map(a => a.kind);
  const auditBefore = await kinds();
  for (const home of [{ token: TOKEN }, { url: HA, token: TOKEN }, { url: 'http://192.168.1.66:8123', token: 'CIZI' }, { url: `${HA}/?x=1` }, { token: '' }]) {
    const r = await app.put('/api/nastaveni', { home });
    assert.equal(r.status, 422, `${JSON.stringify(Object.keys(home))}: ${r.text}`);
    assert.equal(r.json.code, 'INVALID');
  }
  assert.deepEqual(await conn(app), { url: HA, token: { set: false }, connected: false, entities: [] });
  assert.equal((await app.post('/api/domacnost/zkouska', {})).json.code, 'NO_TOKEN');
  assert.deepEqual(await kinds(), auditBefore, 'nic se nezměnilo, nic do auditu');
  assert.equal(fetch.calls.length, 0);

  // připojeno vlastní trasou se sudo; obecná trasa ho neodpojí ani nepřesměruje, ani když je sudo platné
  await app.sudo();
  await connect(app);
  for (const home of [{ token: '' }, { url: 'http://192.168.1.66:8123' }, { token: { set: false } }]) assert.equal((await app.put('/api/nastaveni', { home })).status, 422);
  assert.deepEqual(await conn(app), { url: HA, token: { set: true }, connected: true, entities: [] });
  const audit = await kinds();
  assert.deepEqual(audit.filter(k => k.startsWith('sluzba.')), ['sluzba.pripojena']);
  // výběr entit přes obecné nastavení dál jde (nic nezeslabuje)
  const pick = await app.put('/api/nastaveni', { home: { entities: [{ id: 'sensor.obyvak_teplota', label: null }] } });
  assert.equal(pick.status, 200, pick.text);
  assert.deepEqual((await conn(app)).entities, [{ id: 'sensor.obyvak_teplota', label: null }]);
  assert.ok(!JSON.stringify((await app.get('/api/nastaveni')).json).includes(TOKEN));
});
