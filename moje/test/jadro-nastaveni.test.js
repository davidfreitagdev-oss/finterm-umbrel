// Jádro: oddíly nastavení přidané moduly. Tajný údaj a adresa služby se obecným PUT /api/nastaveni nesmí
// přepsat ani smazat bez potvrzení heslem a změna se zapíše do auditu (bez hodnot).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers.js';

const KEY = 'ukazkovy-klic-0123456789';
const KEY2 = 'jiny-ukazkovy-klic-987654';

// Oddíl jako u přehledů: klíč pojmenovaný …Key bez značky secret, adresa …Url, seznam účtů s hostitelem a tokenem.
const SECTION = {
  type: 'object',
  properties: {
    serverUrl: { type: 'string', maxLength: 300 },
    fintermKey: { type: 'string', maxLength: 200 },
    region: { type: 'string', maxLength: 20 },
    monthly: { type: 'boolean' },
    monkey: { type: 'string', maxLength: 20 },
    sortKey: { type: 'string', maxLength: 20 },
    accounts: { type: 'array', maxItems: 5, items: { type: 'object', properties: { id: { type: 'string' }, host: { type: 'string' }, token: { type: 'string' } }, required: ['id'] } },
  },
};
const DEFAULTS = { serverUrl: 'http://192.168.1.20:8420/api', fintermKey: '', region: 'cz', monthly: false, monkey: 'opice', sortKey: 'datum', accounts: [] };

async function ready(t, { options = { sudo: ['region'] }, section = 'sluzba' } = {}) {
  const app = await createTestApp({ modules: [{ name: 'sluzba', init(ctx) { ctx.settings.extend(section, SECTION, DEFAULTS, options); } }] });
  t.after(() => app.close());
  await app.setup();
  return app;
}

const audits = async app => (await app.get('/api/audit')).json.filter(a => a.kind.startsWith('sluzba.') || a.kind === 'nastaveni.zmena');

test('název …Key se skryje i bez značky secret; monkey a sortKey ne', async t => {
  const app = await ready(t);
  const r = await app.put('/api/nastaveni', { sluzba: { fintermKey: KEY } });
  assert.equal(r.status, 200, r.text);
  assert.ok(!r.text.includes(KEY));
  const s = (await app.get('/api/nastaveni')).json.sluzba;
  assert.deepEqual(s.fintermKey, { set: true });
  assert.equal(s.monkey, 'opice');
  assert.equal(s.sortKey, 'datum');
  assert.equal(app.ctx.settings.get().sluzba.fintermKey, KEY);
});

test('první vyplnění klíče jde bez hesla, přepsání a smazání chce sudo; audit bez hodnot', async t => {
  const app = await ready(t);
  assert.equal((await app.put('/api/nastaveni', { sluzba: { fintermKey: KEY } })).status, 200);

  for (const body of [{ fintermKey: KEY2 }, { fintermKey: '' }, { fintermKey: { set: false } }]) {
    const r = await app.put('/api/nastaveni', { sluzba: body });
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.json.code, 'SUDO');
    assert.equal(app.ctx.settings.get().sluzba.fintermKey, KEY, 'uložený klíč zůstal');
  }
  // vrácená maska {set:true} klíč nemění a heslo nechce
  assert.equal((await app.put('/api/nastaveni', { sluzba: { fintermKey: { set: true }, monthly: true } })).status, 200);
  assert.equal(app.ctx.settings.get().sluzba.fintermKey, KEY);

  await app.sudo();
  assert.equal((await app.put('/api/nastaveni', { sluzba: { fintermKey: '' } })).status, 200);
  assert.equal(app.ctx.settings.get().sluzba.fintermKey, '');

  const list = await audits(app);
  assert.deepEqual(list.map(a => [a.kind, a.info.field, a.info.change]).reverse(), [
    ['nastaveni.zmena', 'fintermKey', 'nastaveno'],
    ['nastaveni.zmena', 'fintermKey', 'smazano'],
  ]);
  const text = JSON.stringify((await app.get('/api/audit')).json);
  assert.ok(!text.includes(KEY) && !text.includes('192.168'), 'v auditu nejsou hodnoty');
});

test('změna adresy služby chce sudo; s ním se klíč dál zahodí a obojí je v auditu', async t => {
  const app = await ready(t);
  await app.put('/api/nastaveni', { sluzba: { fintermKey: KEY } });
  const moved = { sluzba: { serverUrl: 'http://192.168.1.99:8420/api', fintermKey: { set: true } } };
  let r = await app.put('/api/nastaveni', moved);
  assert.equal(r.json.code, 'SUDO');
  assert.equal(r.json.field, 'sluzba.serverUrl');
  assert.deepEqual([app.ctx.settings.get().sluzba.serverUrl, app.ctx.settings.get().sluzba.fintermKey], [DEFAULTS.serverUrl, KEY]);

  await app.sudo();
  r = await app.put('/api/nastaveni', moved);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.sluzba.fintermKey, { set: false }, 'klíč patří adrese, změnou adresy se zahodí');
  const list = (await audits(app)).map(a => `${a.kind}:${a.info.field}:${a.info.change}`).sort();
  assert.deepEqual(list, ['nastaveni.zmena:fintermKey:nastaveno', 'nastaveni.zmena:fintermKey:smazano', 'nastaveni.zmena:serverUrl:zmeneno']);
});

test('seznam účtů: hostitel i token položky jsou chráněné; výslovné pole sudo také', async t => {
  const app = await ready(t);
  const acc = { id: 'a1', host: 'imap.example.test', token: 'tajny-token-1' };
  assert.equal((await app.put('/api/nastaveni', { sluzba: { accounts: [acc] } })).status, 200, 'nový účet = připojení');
  assert.equal((await app.put('/api/nastaveni', { sluzba: { accounts: [{ ...acc, token: { set: true }, host: 'imap.jinde.test' }] } })).json.code, 'SUDO');
  assert.equal((await app.put('/api/nastaveni', { sluzba: { accounts: [] } })).json.code, 'SUDO', 'odebrání účtu maže jeho token');
  assert.equal((await app.put('/api/nastaveni', { sluzba: { region: 'sk' } })).json.code, 'SUDO', 'pole z volby sudo');
  assert.equal((await app.put('/api/nastaveni', { sluzba: { monthly: true } })).status, 200, 'ostatní pole heslo nechtějí');
  assert.equal(app.ctx.settings.get().sluzba.accounts[0].token, 'tajny-token-1');
});

test('volba audit: pojmenovaná služba se zapíše jako připojení a odpojení', async t => {
  const app = await ready(t, { options: { audit: 'ukazka' } });
  await app.put('/api/nastaveni', { sluzba: { fintermKey: KEY } });
  await app.sudo();
  await app.put('/api/nastaveni', { sluzba: { fintermKey: '' } });
  const list = (await audits(app)).map(a => [a.kind, a.info.service ?? null]).reverse();
  assert.deepEqual(list, [['sluzba.pripojena', 'ukazka'], ['sluzba.odpojena', 'ukazka']]);
});

test('oddíl home bez modulu: adresa a token v něm jsou chráněné stejně', async t => {
  const app = await createTestApp({ modules: [] });
  t.after(() => app.close());
  await app.setup();
  assert.equal((await app.put('/api/nastaveni', { home: { url: 'http://10.0.0.8:8123', token: 'ha-token' } })).status, 200);
  assert.equal((await app.put('/api/nastaveni', { home: { token: '' } })).json.code, 'SUDO');
  assert.equal((await app.put('/api/nastaveni', { home: { url: 'http://10.0.0.9:8123' } })).json.code, 'SUDO');
  assert.equal(app.ctx.settings.get().home.token, 'ha-token');
});

test('extend: neplatná volba sudo nebo audit se odmítne', async t => {
  const errors = [];
  const app = await createTestApp({ modules: [{ name: 'x', init(ctx) {
    for (const [i, opts] of [{ sudo: 'fintermKey' }, { sudo: ['../x'] }, { audit: 'Velká Písmena' }, { audit: 5 }].entries()) {
      try { ctx.settings.extend(`zkouska${i}`, SECTION, DEFAULTS, opts); } catch (e) { errors.push(e.message); }
    }
  } }] });
  t.after(() => app.close());
  assert.equal(errors.length, 4);
});
