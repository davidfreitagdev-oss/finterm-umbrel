// Poznámky – regrese z revize: souběžné potvrzení založí jediný úkol, příznaky do deníku jen potvrzené uživatelem,
// hlasová poznámka jen se zvukovým souborem, `audio` jako ID blobu podle ROZHRANI.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import poznamky from '../../finterm-terminal/hooks/moje/lib/mod/poznamky.js';
import { createTestApp, fakeClock } from './helpers.js';

const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A \0\0\0\0M4A isommp42'), Buffer.alloc(64, 7)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, 10]), Buffer.alloc(64, 0)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

/** Náhrada modulu ai (návrh s příznaky) a zdraví (deník). */
function fakes(state) {
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.api.ai = {
        enabled: () => true,
        async note(id) {
          await ctx.col('notes').patch(id, { ai: { status: 'hotovo', model: 'test', at: new Date(ctx.clock()).toISOString(), error: null, unsure: [], ...state.answer } });
          return { ok: true };
        },
      };
      ctx.api.zdravi = { addDiary: async entry => { state.diary.push(entry); return { id: `denik-${state.diary.length}` }; } };
    },
  };
}

async function ready(t, state) {
  const app = await createTestApp({ modules: [ukoly, poznamky, fakes(state)], clock: fakeClock(Date.parse('2026-12-21T09:00:00.000Z')) });
  t.after(app.close);
  await app.setup();
  return app;
}

test('souběžné potvrzení téže poznámky (dvojí ťuknutí, dvě karty) založí jediný úkol', async t => {
  const state = { answer: { kind: 'ukol', title: 'Koupit vitamín D', due: null }, diary: [] };
  const app = await ready(t, state);
  const n = (await app.post('/api/poznamky', { text: 'Koupit vitamín D.' })).json;
  const res = await Promise.all([1, 2, 3].map(() => app.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'ukol', title: 'Koupit vitamín D' })));
  assert.deepEqual(res.map(r => r.status).sort(), [200, 409, 409]);
  assert.equal((await app.get('/api/tasks')).json.length, 1);

  const d = (await app.post('/api/poznamky', { text: 'Ráno bolela hlava.' })).json;
  const both = await Promise.all([1, 2].map(() => app.post(`/api/poznamky/${d.id}/potvrdit`, { kind: 'denik' })));
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  assert.equal(state.diary.length, 1, 'ani deník se nezdvojí');
});

test('deník: příznaky jen ty, které uživatel potvrdil v požadavku, návrh AI se sám nepropíše', async t => {
  const state = { answer: { kind: 'denik', title: 'Bolest hlavy', due: null, symptoms: [{ name: 'migréna', severity: 8 }] }, diary: [] };
  const app = await ready(t, state);
  const a = (await app.post('/api/poznamky', { text: 'Odpoledne trochu bolela hlava.' })).json;
  let r = await app.post(`/api/poznamky/${a.id}/potvrdit`, { kind: 'denik', note: 'Odpoledne trochu bolela hlava.' });
  assert.equal(r.status, 200, r.text);
  assert.equal(state.diary[0].symptoms, null, 'bez potvrzení žádné příznaky z AI');

  const b = (await app.post('/api/poznamky', { text: 'Večer bolest hlavy.' })).json;
  r = await app.post(`/api/poznamky/${b.id}/potvrdit`, { kind: 'denik', symptoms: [{ name: ' bolest hlavy ', severity: 3 }, { name: null, severity: 5 }] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(state.diary[1].symptoms, [{ name: 'bolest hlavy', severity: 3 }], 'upravené uživatelem, vynechané pole se nezapíše');
  const c = (await app.post('/api/poznamky', { text: 'x' })).json;
  assert.equal((await app.post(`/api/poznamky/${c.id}/potvrdit`, { kind: 'denik', symptoms: [{ name: 'x', severity: 11 }] })).status, 422);
  assert.equal((await app.post(`/api/poznamky/${c.id}/potvrdit`, { kind: 'denik', symptoms: [{ name: 'x', navic: 1 }] })).status, 422);
});

test('hlasová poznámka: jen zvukový soubor; audio jde poslat i jako ID blobu', async t => {
  const app = await ready(t, { answer: null, diary: [] });
  const pdf = (await app.upload(PDF, { name: 'faktura.pdf' })).json;
  let r = await app.post('/api/poznamky', { audio: { blobId: pdf.blobId, name: 'faktura.pdf' } });
  assert.equal(r.status, 422);
  assert.equal(r.json.field, 'audio');
  assert.match(r.json.error, /zvuk/);
  assert.equal((await app.get('/api/poznamky')).json.items.length, 0);

  const m4a = (await app.upload(M4A, { name: 'hlas.m4a' })).json;
  r = await app.post('/api/poznamky', { audio: m4a.blobId });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.blobId, r.json.mime, r.json.fileName], [m4a.blobId, 'audio/mp4', null]);
  const mp3 = (await app.upload(MP3, { name: 'hlas.mp3' })).json;
  r = await app.post('/api/poznamky', { audio: { blobId: mp3.blobId, name: 'hlas.mp3' } });
  assert.equal(r.json.mime, 'audio/mpeg');
  assert.equal((await app.post('/api/poznamky', { audio: '../vault.json' })).status, 422);
  assert.equal((await app.post('/api/poznamky', { audio: 42 })).status, 422);
});
