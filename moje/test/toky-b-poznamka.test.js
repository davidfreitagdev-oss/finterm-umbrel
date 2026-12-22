// Tok 5 (toky): hlasová poznámka → přepis (stt) → AI třídění (note.sort) → kontrola a potvrzení uživatelem →
// zápis do deníku ve Zdraví (zdravi.addDiary) nebo úkol (ukoly.add). Všechny skutečné moduly, falešný AI počítač,
// vymyšlená data. Návrh AI se nikam sám nepropíše; soukromý text poznámky nesmí do ops, upozornění, logu ani auditu.
import test from 'node:test';
import assert from 'node:assert/strict';
import { flowApp, until, assertNoLeak } from './fixtures/toky-a.mjs';
import { taskOf, materialOf } from './fixtures/ai/moduly.mjs';

// m4a podle prvních bajtů (ftyp M4A); obsah je vymyšlený
const m4a = n => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A \0\0\0\0M4A isommp42'), Buffer.alloc(64, n)]);
const SPEECH = {
  1: 'Od rána mě bolí hlava a mám teplotu 38,2. Vzal jsem Paralen.',
  2: 'Zítra zavolat instalatérovi kvůli kapajícímu kohoutku.',
};
const SORT = {
  1: { kind: 'denik', title: 'Bolí mě hlava a mám teplotu', due: null, symptoms: [{ name: 'bolest hlavy', severity: 7 }, { name: 'teplota', severity: null }] },
  2: { kind: 'ukol', title: 'Zavolat instalatérovi', due: '2026-12-22', symptoms: [] },
};
// co nesmí do části ops, upozornění, logu ani auditu
const PRIVATE = ['bolí mě hlava', 'bolest hlavy', 'teplot', 'Paralen', '38,2'];

test('tok 5: hlasová poznámka → stt → note.sort → potvrzení → deník ve Zdraví a úkol; nic se nepropíše samo (toky)', async t => {
  const heard = [];
  const env = await flowApp(t, {
    worker: {
      stt: async (input, bytes) => {
        heard.push([input.mime, input.lang]);
        return SPEECH[bytes.at(-1)];
      },
      llm: async input => {
        assert.equal(taskOf(input), 'note');
        const text = materialOf(input).text;
        return JSON.stringify(text.includes('instalatérovi') ? SORT[2] : SORT[1]);
      },
    },
  });
  const { a, ctx } = env;

  // 1) dvě hlasové poznámky; přepis i třídění se zařadí samy (AI počítač je připojený)
  const add = async (n, name) => {
    const f = (await a.upload(m4a(n), { comp: 'private', name })).json;
    const r = await a.post('/api/poznamky', { audio: { blobId: f.blobId, name } });
    assert.equal(r.status, 200, r.text);
    return r.json.id;
  };
  const diaryNote = await add(1, 'hlas-rano.m4a');
  const taskNote = await add(2, 'hlas-kohoutek.m4a');
  const sorted = id => until(async () => { const n = (await a.get(`/api/poznamky/${id}`)).json; return n.ai?.status === 'hotovo' ? n : null; }, `návrh AI ${id}`);
  const [n1, n2] = [await sorted(diaryNote), await sorted(taskNote)];
  assert.deepEqual(heard, [['audio/mp4', 'cs'], ['audio/mp4', 'cs']], 'přepis dostal typ podle obsahu a češtinu');
  assert.equal(n1.text, SPEECH[1], 'přepis je text poznámky (MODULY.md: přepis do notes.text)');
  assert.deepEqual([n1.state, n1.ai.kind, n1.ai.title, n1.ai.due], ['nova', 'denik', 'Bolí mě hlava a mám teplotu', null]);
  assert.deepEqual(n1.ai.symptoms.map(s => s.name), ['bolest hlavy', 'teplota']);
  assert.deepEqual([n2.state, n2.ai.kind, n2.ai.title, n2.ai.due], ['nova', 'ukol', 'Zavolat instalatérovi', '2026-12-22']);
  assert.ok(!n2.ai.unsure.includes('due'), '„zítra“ v přepisu potvrzuje datum');

  // návrh AI se sám nikam nepropíše
  assert.equal(ctx.col('diary').count(), 0, 'deník zůstává prázdný, dokud uživatel nepotvrdí');
  assert.equal(ctx.col('tasks').count(), 0, 'úkol vznikne až potvrzením');

  // 2) potvrzení do deníku: jen příznak, který uživatel přijal (teplotu z návrhu odebral), síla 7 = silné
  const conf1 = await a.post(`/api/poznamky/${diaryNote}/potvrdit`, { kind: 'denik', note: 'Od rána mě bolí hlava.', symptoms: [{ name: 'bolest hlavy', severity: 7 }] });
  assert.equal(conf1.status, 200, conf1.text);
  assert.equal(conf1.json.state, 'potvrzeno');
  assert.equal(conf1.json.result.type, 'denik');
  const entry = ctx.col('diary').get(conf1.json.result.ref);
  assert.ok(entry, 'zápis v deníku');
  assert.deepEqual([entry.date, entry.note, entry.symptoms], ['2026-12-21', 'Od rána mě bolí hlava.', [{ name: 'bolest hlavy', severity: 3 }]]);
  assert.deepEqual(entry.source, { type: 'poznamka', ref: diaryNote });
  assert.equal(conf1.json.result.link, `#/zdravi/denik/${entry.id}`);
  const diary = (await a.get('/api/zdravi/denik')).json;
  assert.equal((Array.isArray(diary) ? diary : diary.items).length, 1, 'deník ve Zdraví ukazuje jeden zápis');

  // 3) potvrzení jako úkol: dvě souběžná potvrzení (dvojí ťuknutí) založí jediný úkol
  const body = { kind: 'ukol', title: 'Zavolat instalatérovi', due: '2026-12-22', note: null };
  const both = await Promise.all([a.post(`/api/poznamky/${taskNote}/potvrdit`, body), a.post(`/api/poznamky/${taskNote}/potvrdit`, body)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], both.map(r => r.text).join(' | '));
  assert.equal(both.find(r => r.status === 409).json.code, 'DONE');
  const ok = both.find(r => r.status === 200).json;
  const tasks = ctx.col('tasks').list();
  assert.equal(tasks.length, 1, 'jeden úkol');
  assert.deepEqual([tasks[0].title, tasks[0].due, tasks[0].done, tasks[0].source], ['Zavolat instalatérovi', '2026-12-22', false, { type: 'poznamka', ref: taskNote, link: `#/ukoly/poznamky/${taskNote}` }]);
  assert.deepEqual(ok.result, { type: 'ukol', ref: tasks[0].id, link: `#/ukoly/ukoly/${tasks[0].id}` });
  assert.equal(ctx.col('diary').count(), 1, 'úkol do deníku nic nepřidal');
  assert.deepEqual((await a.get('/api/ukoly/pocet')).json.open, 1);
  // ani opakované potvrzení deníku nic nezdvojí
  assert.equal((await a.post(`/api/poznamky/${diaryNote}/potvrdit`, { kind: 'denik', note: 'znovu' })).status, 409);
  assert.equal(ctx.col('diary').count(), 1);

  // 4) obsah poznámek zůstal v soukromé části
  await assertNoLeak(assert, env, PRIVATE);
});
