// Tok 6 (toky): datová zpráva ZFO → přílohy do Dokumentů (AI je přečte, návrh čeká) → lhůta zvolená uživatelem →
// termín v ops s neutrálním textem → upozornění bez předmětu a odesílatele; Obálka pro blízké převezme kontakty
// ze zdravotního profilu. Všechny skutečné moduly, falešný AI počítač, vymyšlená data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flowApp, until, assertNoLeak, runScheduler } from './fixtures/toky-a.mjs';
import { taskOf } from './fixtures/ai/moduly.mjs';
import { fakeClock } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ZFO = fs.readFileSync(path.join(HERE, 'fixtures', 'datovka', 'prijata-isds-ber.zfo'));
// den po doručení (3. 12. 2026), 10:00 v Praze
const T_START = Date.parse('2026-12-04T09:00:00.000Z');
const DOC_AI = {
  kind: 'datovka', title: 'Rozhodnutí o místním poplatku', date: '2026-12-03', issuer: 'Městský úřad', summary: 'Rozhodnutí o místním poplatku.',
  health: null, invoice: null, validTo: null, deadlines: [],
};
const PROFILE = {
  sex: 'F',
  contacts: [{ name: 'Marie Příkladová', relation: 'sestra', phone: '+420 601 111 222' }],
  gp: { name: 'MUDr. Karel Ukázka', phone: '+420 222 333 444', address: null },
  dentist: { name: 'MUDr. Eva Zubná', phone: '+420 222 555 666', address: null },
  gyn: { name: 'MUDr. Lenka Vzorná', phone: '+420 222 777 888', address: null },
};
// co nesmí do části ops, upozornění, logu ani auditu: obsah zprávy a kontakty ze Zdraví
const PRIVATE = ['poplatk', 'Rozhodnut', 'MUVZ', 'příloha.txt', 'Příkladová', '601 111 222', 'Ukázka', 'Zubná', 'Vzorná', '222 777 888'];

test('tok 6: ZFO → přílohy do Dokumentů → lhůta do termínů → neutrální upozornění; obálka převezme kontakty ze Zdraví (toky)', async t => {
  const env = await flowApp(t, {
    clock: fakeClock(T_START),
    worker: {
      ocr: async () => ({ pages: [{ n: 1, text: 'Rozhodnutí o místním poplatku č. 1/2026. Poučení: odvolání do 15 dnů.', source: 'ocr', conf: 0.9 }] }),
      llm: async input => {
        assert.equal(taskOf(input), 'doc');
        return JSON.stringify(DOC_AI);
      },
    },
  });
  const { a, ctx } = env;

  // 1) nahrání ZFO: zpráva v Datovce, obě přílohy jako dokumenty s odkazem zpět na zprávu
  const f = (await a.upload(ZFO, { comp: 'private', name: 'zprava.zfo' })).json;
  const up = await a.post('/api/datovka/nahrat', { files: [{ blobId: f.blobId, name: 'zprava.zfo' }] });
  assert.equal(up.status, 200, up.text);
  const [res] = up.json.results;
  assert.deepEqual([res.ok, res.status, res.subject], [true, 'new', 'Rozhodnutí o místním poplatku č. 1/2026']);
  const msg = ctx.col('dataBox').get(res.id);
  assert.deepEqual(msg.files.map(x => [x.name, typeof x.docId]), [['Rozhodnutí č.j. 1-2026.pdf', 'string'], ['příloha.txt', 'string']]);
  for (const file of msg.files) {
    const d = ctx.col('documents').get(file.docId);
    assert.ok(d, `dokument pro ${file.name}`);
    assert.deepEqual([d.kind, d.date, d.source], ['datovka', '2026-12-03', { type: 'datovka', ref: res.id }]);
    assert.ok(d.links.some(l => l.col === 'dataBox' && l.id === res.id), 'dokument odkazuje na datovou zprávu');
  }
  // AI přílohu přečte, ale výsledek je jen návrh
  const pdfDoc = msg.files[0].docId;
  const read = await until(async () => { const d = (await a.get(`/api/dokumenty/${pdfDoc}`)).json; return d.ai?.status === 'hotovo' ? d : null; }, 'návrh AI k příloze');
  assert.equal(read.state, 'navrh');
  // opakované nahrání téže zprávy nic nezdvojí
  const again = await a.post('/api/datovka/nahrat', { files: [{ blobId: (await a.upload(ZFO, { comp: 'private', name: 'znovu.zfo' })).json.blobId, name: 'znovu.zfo' }] });
  assert.equal(again.json.results[0].status, 'duplicate');
  assert.equal(ctx.col('documents').list(d => d.source?.ref === res.id).length, 2);

  // 2) termíny v ops: přerazítkování hned, lhůta až po volbě uživatele (nikdy se neodhaduje)
  const term = key => ctx.col('deadlines').list().find(d => d.sourceKey === key && d.state === 'aktivni');
  const restamp = await until(() => term(`datovka:${res.id}:razitko`), 'termín přerazítkování');
  // pečeť ukázkového souboru je mladší než den nahrání v testu, proto se 5 let počítá od nahrání (4. 12. 2026)
  assert.deepEqual([restamp.title, restamp.date, restamp.kind], ['Přerazítkovat datovou zprávu', '2031-12-04', 'datovka']);
  assert.equal(term(`datovka:${res.id}:lhuta`), undefined);
  const set = await a.post(`/api/datovka/${res.id}/lhuta`, { preset: 'odvolani' });
  assert.equal(set.status, 200, set.text);
  assert.deepEqual([set.json.deadline, set.json.deadlineBase], ['2026-12-18', '2026-12-03']);
  const lhuta = await until(() => term(`datovka:${res.id}:lhuta`), 'termín lhůty');
  assert.deepEqual([lhuta.title, lhuta.neutral, lhuta.date, lhuta.kind, lhuta.link], ['Lhůta u datové zprávy', 'Blíží se lhůta u datové zprávy', '2026-12-18', 'datovka', `#/datovka/zpravy/${res.id}`]);
  const dnes = (await a.get('/api/dnes')).json.items;
  // s modulem Úkoly ukazuje lhůtu v Dnes hlídač termínů (Datovka vlastní položku nepřidává, aby nebyla dvakrát)
  assert.ok(dnes.some(i => i.id === `termin:${lhuta.id}` && i.title === 'Lhůta u datové zprávy'), 'lhůta v Dnes');
  assert.ok(!dnes.some(i => i.id === `datovka:lhuta:${res.id}`), 'lhůta v Dnes jen jednou');

  // 3) týden před koncem lhůty: upozornění jen s neutrálním textem
  await runScheduler(a, Date.parse('2026-12-11T08:00:00.000Z') - a.clock());
  if ((await a.get('/api/nastaveni')).status === 401) assert.equal((await a.unlock()).status, 200);
  await runScheduler(a, 60_000);
  const note = await until(() => env.notes.find(n => n.kind === 'termin'), 'upozornění na lhůtu');
  assert.equal(note.body, 'Blíží se lhůta u datové zprávy: za 7 dní');
  await until(() => env.ntfy.length >= 1, 'odeslání na ntfy');

  // 4) Obálka pro blízké: kontakty ze zdravotního profilu (nouzový kontakt i všichni lékaři) jako předvyplnění
  const prof = await a.put('/api/zdravi/profil', PROFILE);
  assert.equal(prof.status, 200, prof.text);
  assert.equal((await a.get('/api/obalka')).status, 403, 'obálka chce potvrzení heslem');
  assert.equal((await a.sudo()).status, 200);
  const env1 = (await a.get('/api/obalka')).json;
  assert.deepEqual(env1.suggestions.kontakty, [
    'Marie Příkladová (sestra): +420 601 111 222',
    'MUDr. Karel Ukázka (praktický lékař): +420 222 333 444',
    'MUDr. Eva Zubná (zubař): +420 222 555 666',
    'MUDr. Lenka Vzorná (gynekolog): +420 222 777 888',
  ]);
  const save = await a.put('/api/obalka', { sections: { kontakty: env1.suggestions.kontakty.join('\n'), klic: 'Záchranný klíč je v bankovní schránce.' } });
  assert.equal(save.status, 200, save.text);
  assert.match(save.json.data.sections.kontakty, /MUDr\. Lenka Vzorná \(gynekolog\)/);
  const review = await until(() => term('obalka:revize'), 'připomínka revize obálky');
  assert.deepEqual([review.title, review.kind], ['Zkontrolovat obálku pro blízké', 'jine']);

  // 5) obsah zprávy ani kontakty nejsou v ops, v upozorněních, v logu ani v auditu
  await assertNoLeak(assert, env, PRIVATE);
});
