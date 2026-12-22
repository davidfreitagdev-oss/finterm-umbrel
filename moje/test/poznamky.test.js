// Poznámky: text i hlas z telefonu, stav bez AI, náhrada modulu ai (ctx.api.ai), potvrzení návrhu na úkol, termín a deník,
// opětovné zařazení po odemčení, Dnes a hledání jen s otevřenou soukromou částí.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import poznamky from '../../finterm-terminal/hooks/moje/lib/mod/poznamky.js';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import { createTestApp, fakeClock } from './helpers.js';
import { connectWorkerSim } from './worker-sim.mjs';

const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A \0\0\0\0M4A isommp42'), Buffer.alloc(64, 7)]);
const pause = (ms = 50) => new Promise(r => setTimeout(r, ms));

/** Náhrada modulu ai: zapisuje stejně jako skutečný modul (ai.status/kind/title/due/symptoms, přepis do `text`). */
function fakeAi(state) {
  return {
    name: 'ai-nahrada',
    init(ctx) {
      ctx.api.ai = {
        enabled: () => state.on,
        async note(id) {
          state.calls.push(id);
          const at = new Date(ctx.clock()).toISOString();
          const n = ctx.col('notes').get(id);
          await ctx.col('notes').patch(id, { ai: { ...n.ai, status: 'ceka', at, error: null } });
          if (!state.answer) return { ok: true, status: 'ceka' };
          if (n.blobId && !n.text) await ctx.col('notes').patch(id, { text: 'Nezapomenout koupit vitamín D v lékárně.' });
          await ctx.col('notes').patch(id, { ai: { status: 'hotovo', model: 'test-model', at, error: null, unsure: ['due'], ...state.answer } });
          return { ok: true, status: 'ceka' };
        },
      };
      if (state.diary) ctx.api.zdravi = { addDiary: async entry => { state.diary.push(entry); return { id: 'denik-1' }; } };
    },
  };
}

async function ready(t, { modules, state } = {}) {
  const app = await createTestApp({ modules: modules ?? [ukoly, poznamky, fakeAi(state)], clock: fakeClock(Date.parse('2026-12-21T09:00:00.000Z')) });
  t.after(app.close);
  await app.setup();
  return app;
}

test('poznámka bez AI: uloží se, je použitelná a vysvětlí stav; schéma, úprava, koš', async t => {
  const state = { on: false, calls: [] };
  const app = await ready(t, { state });
  let r = await app.post('/api/poznamky', { text: '  Zavolat instalatérovi kvůli kohoutku  ' });
  assert.equal(r.status, 200, r.text);
  const n = r.json;
  assert.equal(n.text, 'Zavolat instalatérovi kvůli kohoutku');
  assert.equal(n.ai.status, 'vypnuto');
  assert.equal(n.state, 'nova');
  assert.deepEqual(state.calls, [], 'bez AI se nic nezařazuje');

  assert.equal((await app.post('/api/poznamky', {})).status, 422);
  assert.equal((await app.post('/api/poznamky', { text: '   ' })).status, 422);
  assert.equal((await app.post('/api/poznamky', { text: 'x', ai: { status: 'hotovo' } })).status, 422, 'stav AI z rozhraní nejde podvrhnout');
  assert.equal((await app.post('/api/poznamky', { text: 'x'.repeat(20001) })).status, 422);
  assert.equal((await app.post(`/api/poznamky/${n.id}/ai`)).json.code, 'AI_OFF');

  const list = (await app.get('/api/poznamky')).json;
  assert.deepEqual(list.ai, { enabled: false });
  assert.equal(list.items.length, 1);

  r = await app.put(`/api/poznamky/${n.id}`, { rev: n.rev, text: 'Zavolat instalatérovi v pondělí' });
  assert.equal(r.status, 200, r.text);
  assert.equal((await app.put(`/api/poznamky/${n.id}`, { rev: n.rev, text: 'stará verze' })).status, 409);

  // ruční roztřídění bez AI: poznámka se stane úkolem
  r = await app.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'ukol', title: 'Zavolat instalatérovi', due: '2026-12-22' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, 'potvrzeno');
  const tasks = (await app.get('/api/tasks')).json;
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].source, { type: 'poznamka', ref: n.id, link: `#/ukoly/poznamky/${n.id}` });
  assert.equal(r.json.result.link, `#/ukoly/ukoly/${tasks[0].id}`);
  assert.equal((await app.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'ukol' })).json.code, 'DONE');

  assert.equal((await app.del(`/api/poznamky/${n.id}`)).status, 200);
  assert.equal((await app.get('/api/poznamky')).json.items.length, 0);
  assert.equal((await app.post(`/api/poznamky/${n.id}/obnovit`)).status, 200);
  await app.del(`/api/poznamky/${n.id}`);
  assert.equal((await app.del(`/api/poznamky/${n.id}/natrvalo`)).json.code, 'SUDO');
});

test('hlasová poznámka: soubor ze soukromé části, typ podle obsahu, odkaz na blob drží soubor', async t => {
  const state = { on: false, calls: [] };
  const app = await ready(t, { state });
  const up = (await app.upload(M4A, { name: 'Nahrávka 12.m4a' })).json;
  let r = await app.post('/api/poznamky', { audio: { blobId: up.blobId, name: 'Nahrávka 12.m4a' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.mime, 'audio/mp4');
  assert.equal(r.json.size, M4A.length);
  assert.equal(r.json.fileName, 'Nahrávka 12.m4a');
  assert.equal(r.json.text, null);

  const ops = (await app.upload(M4A, { comp: 'ops' })).json;
  assert.equal((await app.post('/api/poznamky', { audio: { blobId: ops.blobId } })).status, 422, 'nahrávka musí být v soukromé části');
  assert.equal((await app.post('/api/poznamky', { audio: { blobId: '0'.repeat(32) } })).status, 404);
  assert.equal((await app.post('/api/poznamky', { audio: { blobId: '../vault.json' } })).status, 422);
  assert.equal((await app.get(`/api/blobs/${up.blobId}`)).status, 200);
});

test('s AI: návrh k potvrzení v Dnes, potvrzení na úkol, termín a deník, zahození', async t => {
  const state = { on: true, calls: [], answer: { kind: 'ukol', title: 'Koupit vitamín D', due: '2026-12-23' }, diary: [] };
  const app = await ready(t, { state });
  const up = (await app.upload(M4A, { name: 'hlas.m4a' })).json;
  let r = await app.post('/api/poznamky', { audio: { blobId: up.blobId, name: 'hlas.m4a' } });
  const n = r.json;
  assert.deepEqual(state.calls, [n.id]);
  assert.equal(n.ai.status, 'hotovo');
  assert.equal(n.text, 'Nezapomenout koupit vitamín D v lékárně.', 'přepis z AI');
  assert.equal(n.textBy, null, 'přepis není text od uživatele');

  let dnes = (await app.get('/api/dnes')).json;
  const item = dnes.items.find(i => i.kind === 'navrh');
  assert.equal(item.title, 'Návrh z poznámky: Koupit vitamín D');
  assert.match(item.sub, /AI navrhuje úkol na 23\. 12\. 2026 · čeká na potvrzení/);
  assert.equal(item.link, `#/ukoly/poznamky/${n.id}`);
  assert.equal((await app.get('/api/tasks')).json.length, 0, 'návrh se sám nezapíše');

  r = await app.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'ukol', title: 'Koupit vitamín D', due: '2026-12-23' });
  assert.equal(r.json.result.type, 'ukol');
  assert.equal((await app.get('/api/tasks')).json[0].title, 'Koupit vitamín D');
  dnes = (await app.get('/api/dnes')).json;
  assert.ok(!dnes.items.some(i => i.kind === 'navrh'), 'potvrzený návrh z Dnes zmizí');

  // termín: bez data nejde, s datem přes ctx.api.terminy se stálým klíčem
  state.answer = { kind: 'termin', title: 'Prodloužit parkovací kartu', due: null };
  const t2 = (await app.post('/api/poznamky', { text: 'Do konce ledna prodloužit parkovací kartu.' })).json;
  assert.equal((await app.post(`/api/poznamky/${t2.id}/potvrdit`, { kind: 'termin', title: 'Prodloužit parkovací kartu' })).json.field, 'due');
  r = await app.post(`/api/poznamky/${t2.id}/potvrdit`, { kind: 'termin', title: 'Prodloužit parkovací kartu', due: '2027-01-31' });
  assert.equal(r.status, 200, r.text);
  const dl = (await app.get('/api/terminy')).json;
  assert.equal(dl.length, 1);
  assert.equal(dl[0].sourceKey, `poznamka:${t2.id}`);
  assert.equal(r.json.result.link, `#/ukoly/terminy/${dl[0].id}`);

  // deník: jen přes ctx.api.zdravi; příznaky jen ty, které uživatel v kontrole návrhu přijal (přijdou v požadavku)
  state.answer = { kind: 'denik', title: 'Bolest hlavy', due: null, symptoms: [{ name: 'bolest hlavy', severity: 4 }] };
  const t3 = (await app.post('/api/poznamky', { text: 'Odpoledne bolela hlava.' })).json;
  r = await app.post(`/api/poznamky/${t3.id}/potvrdit`, { kind: 'denik', symptoms: [{ name: 'bolest hlavy', severity: 4 }] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(state.diary[0].symptoms, [{ name: 'bolest hlavy', severity: 4 }]);
  assert.equal(state.diary[0].source.ref, t3.id);

  // zahození návrhu a vrácení
  const t4 = (await app.post('/api/poznamky', { text: 'Jen poznámka.' })).json;
  assert.equal((await app.post(`/api/poznamky/${t4.id}/zahodit`)).json.state, 'zahozeno');
  assert.equal((await app.post(`/api/poznamky/${t4.id}/vratit`)).json.state, 'nova');
  assert.equal((await app.post(`/api/poznamky/${t4.id}/potvrdit`, { kind: 'jine' })).status, 422);

  // zavřená soukromá část: návrhy v Dnes chybí, hledání je nenajde
  const found = (await app.get('/api/hledat?q=vitamin')).json.items;
  assert.ok(found.some(i => i.kind === 'poznamka'));
  app.ctx.vault.close('private');
  dnes = (await app.get('/api/dnes')).json;
  assert.ok(dnes.locked >= 1);
  assert.ok(!dnes.items.some(i => i.kind === 'navrh'));
  assert.equal((await app.get('/api/hledat?q=vitamin')).json.items.filter(i => i.kind === 'poznamka').length, 0);
  assert.equal((await app.get('/api/poznamky')).status, 423);
});

test('deník bez modulu zdraví a úkol bez modulu úkolů: srozumitelná chyba, poznámka zůstane', async t => {
  const state = { on: false, calls: [] };
  const app = await ready(t, { state, modules: [poznamky, fakeAi(state)] });
  const n = (await app.post('/api/poznamky', { text: 'Ráno lehká závrať.' })).json;
  let r = await app.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'denik' });
  assert.equal(r.json.code, 'NO_DIARY');
  assert.match(r.json.error, /Zdraví → Deník/);
  r = await app.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'ukol', title: 'x' });
  assert.equal(r.json.code, 'UNAVAILABLE');
  assert.equal((await app.get(`/api/poznamky/${n.id}`)).json.state, 'nova');
});

test('se skutečným modulem ai a falešným AI počítačem: přepis nahrávky, návrh s nejistým polem, potvrzení', async t => {
  const app = await createTestApp({ modules: [ukoly, poznamky, ai] });
  t.after(app.close);
  await app.setup();
  // bez spárovaného AI počítače: poznámka zůstane použitelná se stavem „vypnuto“
  const off = (await app.post('/api/poznamky', { text: 'Koupit žárovky do kuchyně.' })).json;
  assert.equal(off.ai.status, 'vypnuto');
  assert.deepEqual((await app.get('/api/poznamky')).json.ai, { enabled: false });

  const asked = [];
  const sim = await connectWorkerSim(app, {
    stt: async input => { asked.push(['stt', input.mime]); return 'Zítra koupit vitamín D v lékárně.'; },
    llm: async () => { asked.push(['llm']); return JSON.stringify({ kind: 'ukol', title: 'Koupit vitamín D', due: '2026-12-22', symptoms: [] }); },
  });
  t.after(sim.stop);
  const up = (await app.upload(M4A, { name: 'hlas.m4a' })).json;
  const n = (await app.post('/api/poznamky', { audio: { blobId: up.blobId, name: 'hlas.m4a' } })).json;
  assert.equal(n.ai.status, 'ceka');
  await sim.done(2);
  let rec;
  for (let i = 0; i < 100 && rec?.ai?.status !== 'hotovo'; i++) { await pause(50); rec = (await app.get(`/api/poznamky/${n.id}`)).json; }
  assert.equal(rec.ai.status, 'hotovo');
  assert.deepEqual(asked.map(x => x[0]), ['stt', 'llm']);
  assert.equal(rec.text, 'Zítra koupit vitamín D v lékárně.');
  assert.equal(rec.textBy, null);
  assert.equal(rec.ai.kind, 'ukol');
  assert.equal(rec.ai.due, '2026-12-22');
  assert.equal((await app.get('/api/tasks')).json.length, 0, 'návrh AI se sám nezapíše');
  const dnes = (await app.get('/api/dnes')).json.items.find(i => i.kind === 'navrh');
  assert.equal(dnes.title, 'Návrh z poznámky: Koupit vitamín D');
  const r = await app.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'ukol', title: rec.ai.title, due: rec.ai.due });
  assert.equal(r.status, 200, r.text);
  assert.equal((await app.get('/api/tasks')).json[0].due, '2026-12-22');
});

test('chyba při předání AI: poznámka zůstane a stav to řekne', async t => {
  const state = { on: true, calls: [] };
  const app = await ready(t, { state, modules: [ukoly, poznamky, { name: 'ai-vadna', init(ctx) { ctx.api.ai = { enabled: () => true, note: async () => { throw new Error('tajný obsah poznámky'); } }; } }] });
  const n = (await app.post('/api/poznamky', { text: 'Text, který se nesmí dostat do logu.' })).json;
  assert.equal(n.ai.status, 'chyba');
  assert.match(n.ai.error, /AI počítači/);
  assert.equal(app.logs.join('\n').includes('nesmí'), false);
  assert.equal(app.logs.join('\n').includes('tajný'), false);
});
