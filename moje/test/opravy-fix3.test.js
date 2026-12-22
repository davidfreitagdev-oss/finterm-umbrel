// Opravy nálezů revize posledních oprav (R3-*) a tvrzení ověření M4-Z1. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as G from '../../finterm-terminal/hooks/moje/lib/ai/ground.js';

const sleep = ms => new Promise(r => { setTimeout(r, ms); });
async function waitFor(fn, ms, label) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await fn(); if (v) return v; }
  throw new Error(`nedočkal jsem se: ${label}`);
}
const logRows = (dir, name) => fs.readFileSync(path.join(dir, 'db', `${name}.log`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

/* ---------- R3-R3-1: částka se skupinami tisíců za mezerou ani kód s nulou na začátku nejsou rozpětí ---------- */

test('R3-R3-1: částky výpisu s mezerou mezi tisíci a pomlčkou mezi sloupci zůstanou ukotvené, rozpětí v nálezu dál ne', () => {
  const V = [{ path: 'txns[].amount', kind: 'value' }];
  for (const [src, v] of [
    ['Výplata Příklad s.r.o. 42 000,00 – 57 000,00', 42000],
    ['Výplata Příklad s.r.o. 42 000,00 - 57 000,00', 42000],
    ['Albert Hypermarket 8,40 - 15 000,00', -8.4],
    ['Celkem 1 000 - 1 210', 1000],
    ['Celkem 1 000 - 1 210', 1210],
    ['Platba KS 0308 - 812,40', -812.4],
    ['Počáteční zůstatek 15 000,00 - 2 500,00 = 12 500,00', 15000],
    ['Zůstatek 15 000,00 – 812,40', 812.4],
    ['Vodárny Příklad 120 - 1 210,00', -1210],
    ['VS 1234 -500,00', -500],
  ]) {
    const o = { txns: [{ amount: v }] };
    assert.deepEqual(G.ground(o, V, src, {}), [], `${src} (${v}) → ${G.withoutRanges(src)}`);
    assert.equal(o.txns[0].amount, v);
  }
  // skutečná rozpětí se maskují dál, i za hodnotou bez jednotky („Trombocyty 250 150 - 400“)
  for (const [src, v] of [['Glukóza 6,1 mmol/l 3,9 - 5,6', 5.6], ['Trombocyty 250 150 - 400', 400], ['Kreatinin 85 umol/l (44 – 104)', 104]]) {
    const o = { labs: [{ value: v }] };
    assert.deepEqual(G.ground(o, [{ path: 'labs[].value', kind: 'value' }], src, {}), ['labs[0].value'], src);
  }
  assert.equal(G.withoutRanges('Trombocyty 250 150 - 400').includes('400'), false);
});

/* ---------- R3-M2P2-1: značka erase v deníku přežije pád, zhuštění udělá příští otevření ---------- */

test('R3-M2P2-1: po pádu před zhuštěním (bez flushErase) zhustí deník po patchMany s erase:true příští otevření', async t => {
  const { createStore } = await import('../../finterm-terminal/hooks/moje/lib/store.js');
  const { createVault } = await import('../../finterm-terminal/hooks/moje/lib/vault.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-erase-pad-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const ITEM = { type: 'object', properties: { title: { type: 'string' }, text: { type: ['string', 'null'] } }, required: ['title'] };
  const make = eraseDelayMs => {
    const vault = createVault({ dir, kdf: { N: 1 << 14, r: 8, p: 1 } });
    const store = createStore({ vault, dir, eraseDelayMs });
    store.collection('cut', { comp: 'ops', schema: ITEM });
    store.collection('bin', { comp: 'ops', schema: ITEM, trash: true });
    store.collection('keep', { comp: 'ops', schema: ITEM });
    return { vault, store };
  };
  const PW = 'ukázkové heslo číslo 7';
  const first = make(60_000);
  await first.vault.create(PW);
  await first.store.openComp('ops');
  for (const name of ['cut', 'bin', 'keep']) {
    const c = first.store.col(name);
    const recs = await c.putMany([{ title: 'a', text: 'Vymyšlený soukromý text A' }, { title: 'b', text: 'Vymyšlený soukromý text B' }]);
    await c.patchMany(recs.map(r => ({ id: r.id, fields: { text: null } })), name === 'keep' ? undefined : { erase: true });
  }
  assert.equal(logRows(dir, 'cut').length, 4, 'před „pádem“ se ještě nezhustilo');
  // „pád“: první store se nezavře a jeho časovač nedoběhne; nový proces otevře stejnou složku
  const second = make(60_000);
  await second.vault.unlock({ password: PW });
  await second.store.openComp('ops');
  t.after(() => second.store.closeComp('all').then(() => second.vault.close('all')));
  const readable = name => logRows(dir, name).filter(r => {
    try { return JSON.parse(second.vault.decrypt('ops', `store|${name}|${r.t}|${r.r}`, r).toString()).rec?.text?.includes('soukromý'); } catch { return false; }
  }).length;
  await waitFor(() => logRows(dir, 'cut').length === 2 && logRows(dir, 'bin').length === 2, 3000, 'zhuštění po otevření');
  assert.deepEqual([readable('cut'), readable('bin')], [0, 0]);
  assert.equal(logRows(dir, 'keep').length, 4, 'bez erase se nezhušťuje (kontrola)');
  assert.equal(readable('keep'), 2);
});

/* ---------- M4-Z1: úklid starých importů péče nenechá jméno ani číslo pojištěnce ve starších řádcích deníku ---------- */

test('M4-Z1: úklid importů péče po odemčení zhustí deník healthImports, jméno a číslo pojištěnce v něm nezůstane', async t => {
  const { default: zdravi } = await import('../../finterm-terminal/hooks/moje/lib/mod/zdravi.js');
  const { createTestApp } = await import('./helpers.js');
  const RC = '7501010009'; // vymyšlené, jen jako text
  const app = await createTestApp({ modules: [zdravi] });
  t.after(app.close);
  await app.setup();
  const old = await app.ctx.col('healthImports').put({
    at: '2026-11-02T10:00:00.000Z', insurer: '111', fileName: `vypis_Jan_Vymysleny_${RC}.csv`, blobId: null, format: 'csv',
    columns: ['Jan Vymyšlený', RC, 'x', 'y'], mapping: { headerRow: 0, date: 0, provider: 1 }, rows: 1,
    skipped: { bezData: 0, zvlastni: 0, opravy: 0, duplicity: 0 }, groups: [], state: 'potvrzeno', confirmedAt: null, created: null,
  });
  await app.restart();
  await app.unlock();
  await waitFor(async () => (await app.get(`/api/zdravi/import/${old.id}`)).json.fileName === null, 5000, 'úklid importu');
  const leaks = () => logRows(app.dir, 'healthImports').filter(o => {
    const plain = app.ctx.vault.decrypt('private', `store|healthImports|${o.t}|${o.r}`, o).toString('utf8');
    return plain.includes(RC) || plain.includes('Vymy');
  }).length;
  // bez restartu: zhuštění po erase (ERASE_MAX_MS = 10 s je horní mez, výchozí klid 1 s)
  await waitFor(() => leaks() === 0, 12_000, 'zhuštění deníku healthImports');
  assert.equal(logRows(app.dir, 'healthImports').length, 1);
});

/* ---------- R3-M5S1-1: zahozený tajný objekt {} je prázdný (audit, sudo, odpojení služby) ---------- */

test('R3-M5S1-1: tajný objekt zahozený na {} jde znovu vyplnit bez sudo jako řetězec a seznam, audit hlásí smazáno a odpojení', async t => {
  const { createTestApp } = await import('./helpers.js');
  const mod = {
    name: 'testmod',
    init(ctx) {
      ctx.settings.extend('testx', {
        type: 'object',
        properties: { url: { type: 'string' }, creds: { type: 'object', secret: true, properties: { user: { type: 'string' }, pin: { type: 'string' } } }, token: { type: 'string', secret: true } },
      }, { url: 'https://a.example', token: '' }, { audit: 'testsvc' });
    },
  };
  const app = await createTestApp({ modules: [mod] });
  t.after(app.close);
  await app.setup();
  const audit = async () => ((await app.get('/api/audit')).json.items ?? (await app.get('/api/audit')).json)
    .filter(x => /nastaveni|sluzba/.test(x.kind)).map(x => `${x.kind}:${x.info?.field ?? x.info?.service}:${x.info?.change ?? ''}`);
  // obecný oddíl home: po změně adresy se tajné hodnoty zahodí
  const save = svc => app.put('/api/nastaveni', { home: { svc } });
  assert.equal((await save({ baseURL: 'https://api.example', password: 'heslo1', secret: { user: 'jmeno', pin: '1111' }, token: ['a'] })).status, 200);
  assert.equal((await app.sudo()).status, 200);
  assert.equal((await save({ baseURL: 'https://jinam.example' })).status, 200);
  assert.deepEqual(app.ctx.settings.get().home.svc.secret, {});
  const after = await audit();
  assert.ok(after.includes('nastaveni.zmena:svc.secret:smazano'), JSON.stringify(after));
  assert.equal(after.includes('nastaveni.zmena:svc.secret:zmeneno'), false, JSON.stringify(after));
  assert.equal((await app.unlock()).status, 200); // nová relace bez sudo
  for (const [k, v] of [['password', 'heslo2'], ['token', ['b']], ['secret', { user: 'novy', pin: '2222' }]]) {
    const r = await save({ [k]: v });
    assert.equal(r.status, 200, `${k}: ${r.text}`);
  }
  assert.ok((await audit()).includes('nastaveni.zmena:svc.secret:nastaveno'));
  // oddíl s audit: smazání tajného objektu = odpojení služby, stejně jako u tokenu
  const saveX = testx => app.put('/api/nastaveni', { testx });
  assert.equal((await saveX({ creds: { user: 'jmeno', pin: '1111' } })).status, 200);
  assert.equal((await app.sudo()).status, 200);
  assert.equal((await saveX({ creds: { set: false } })).status, 200);
  assert.deepEqual(app.ctx.settings.get().testx.creds, {});
  const x = await audit();
  assert.deepEqual(x.slice(0, 2), ['sluzba.odpojena:testsvc:', 'sluzba.pripojena:testsvc:'], JSON.stringify(x));
  assert.equal(x.some(e => e.startsWith('nastaveni.zmena:creds')), false, JSON.stringify(x));
});

/* ---------- R3-R2-1: prázdný text během přepisu nedělá z přepisu AI text uživatele ---------- */

test('R3-R2-1: hlasová poznámka s textem smazaným během přepisu dostane přepis jako přepis AI (textBy null)', async t => {
  const { default: ai } = await import('../../finterm-terminal/hooks/moje/lib/mod/ai.js');
  const { default: poznamky } = await import('../../finterm-terminal/hooks/moje/lib/mod/poznamky.js');
  const { createTestApp } = await import('./helpers.js');
  const { connectWorkerSim } = await import('./worker-sim.mjs');
  const { until } = await import('./fixtures/ai/moduly.mjs');
  let release;
  const gate = new Promise(r => { release = r; });
  t.after(() => release());
  const app = await createTestApp({ modules: [poznamky, ai] });
  t.after(app.close);
  await app.setup();
  const sim = await connectWorkerSim(app, { stt: async () => { await gate; return 'Přepis z nahrávky.'; }, llm: async () => JSON.stringify({ kind: 'poznamka', title: 'Poznámka', due: null, symptoms: [] }) });
  t.after(sim.stop);
  const audio = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(64, 1)]);
  const blob = (await app.upload(audio, { comp: 'private', name: 'hlas.m4a' })).json;
  const n = (await app.post('/api/poznamky', { audio: { blobId: blob.blobId, name: 'hlas.m4a' } })).json;
  await until(async () => ((await app.get(`/api/poznamky/${n.id}`)).json.ai.status === 'bezi' ? true : null));
  const r = await app.put(`/api/poznamky/${n.id}`, { rev: n.rev, text: '' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.textBy, null);
  release();
  const done = await until(async () => { const x = (await app.get(`/api/poznamky/${n.id}`)).json; return x.text ? x : null; });
  assert.deepEqual([done.text, done.textBy], ['Přepis z nahrávky.', null]);
});
