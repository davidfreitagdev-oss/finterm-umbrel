// Kontrakty mezi moduly se skutečnými moduly (žádné náhrady): Poznámky → Zdraví (zdravi.addDiary) i přes AI (ai.note,
// hlasová poznámka), AI → Zdraví (ai.visit volá zdravi.summary({prepId})), import péče (jen soukromý soubor, uvolnění
// přes ctx.releaseBlob). Falešný AI počítač: test/worker-sim.mjs.
// Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import dokumenty from '../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import poznamky from '../../finterm-terminal/hooks/moje/lib/mod/poznamky.js';
import zdravi from '../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';
import { createTestApp } from './helpers.js';
import { connectWorkerSim } from './worker-sim.mjs';
import { materialOf, until } from './fixtures/ai/moduly.mjs';

const AUDIO = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(64, 1)]);
const isNoteSort = input => Boolean(input.schema?.properties?.symptoms);

async function app(t, modules, worker) {
  const a = await createTestApp({ modules });
  t.after(a.close);
  await a.setup();
  const sim = worker ? await connectWorkerSim(a, worker) : null;
  if (sim) t.after(sim.stop);
  return { a, sim, ctx: a.ctx };
}

test('poznámka → AI navrhne zápis do deníku → potvrzení → záznam v deníku Zdraví s původem a stupněm síly (revize)', async t => {
  const { a, ctx } = await app(t, [zdravi, poznamky, ai], {
    llm: async input => {
      assert.ok(isNoteSort(input));
      return JSON.stringify({ kind: 'denik', title: 'Bolest hlavy', due: null, symptoms: [{ name: 'bolest hlavy', severity: 7 }] });
    },
  });
  const n = (await a.post('/api/poznamky', { text: 'Od rána bolest hlavy, síla asi 7 z 10, a lehce mi bylo zle.' })).json;
  const ready = await until(async () => { const x = (await a.get(`/api/poznamky/${n.id}`)).json; return x.ai?.status === 'hotovo' ? x : null; });
  assert.equal(ready.ai.kind, 'denik');
  assert.equal(ctx.col('diary').count(), 0, 'návrh AI se do deníku sám nepropíše');
  const r = await a.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'denik', note: 'Od rána bolest hlavy.', symptoms: [{ name: 'bolest hlavy', severity: 7 }, { name: 'nevolnost', severity: null }, { name: 'únava', severity: 2 }] });
  assert.equal(r.status, 200, r.text);
  const [entry] = ctx.col('diary').list();
  assert.ok(entry, 'zápis v deníku vznikl');
  assert.deepEqual(r.json.result, { type: 'denik', ref: entry.id, link: `#/zdravi/denik/${entry.id}` });
  assert.equal(entry.date, '2026-12-21');
  assert.equal(entry.note, 'Od rána bolest hlavy.');
  assert.deepEqual(entry.symptoms, [{ name: 'bolest hlavy', severity: 3 }, { name: 'nevolnost', severity: 2 }, { name: 'únava', severity: 1 }]);
  assert.deepEqual(entry.source, { type: 'poznamka', ref: n.id });
  const list = (await a.get('/api/zdravi/denik')).json;
  assert.equal((Array.isArray(list) ? list : list.items).length, 1, 'zápis vidí stránka Deník');
  assert.equal((await a.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'denik' })).json.code, 'DONE', 'druhé potvrzení nic nezdvojí');
  assert.equal(ctx.col('diary').count(), 1);
  // úprava z rozhraní původ nepřepíše
  const put = await a.put(`/api/zdravi/denik/${entry.id}`, { rev: entry.rev, date: entry.date, note: 'Upraveno', source: { type: 'podvrh', ref: 'x' } });
  assert.equal(put.status, 200, put.text);
  assert.deepEqual(ctx.col('diary').get(entry.id).source, { type: 'poznamka', ref: n.id });
});

test('hlasová poznámka: přepis (ai.note, stt) → zápis do deníku s textem přepisu (revize)', async t => {
  const { a, ctx } = await app(t, [zdravi, poznamky, ai], {
    stt: async () => 'Večer mě bolelo v krku a měl jsem teplotu.',
    llm: async () => JSON.stringify({ kind: 'denik', title: 'Bolest v krku', due: null, symptoms: [{ name: 'bolest v krku', severity: 4 }] }),
  });
  const blob = (await a.upload(AUDIO, { comp: 'private', name: 'hlas.m4a' })).json;
  const n = (await a.post('/api/poznamky', { audio: blob.blobId })).json;
  assert.ok(n.id);
  const ready = await until(async () => { const x = (await a.get(`/api/poznamky/${n.id}`)).json; return x.ai?.status === 'hotovo' ? x : null; });
  assert.equal(ready.text, 'Večer mě bolelo v krku a měl jsem teplotu.', 'přepis je v notes.text');
  const r = await a.post(`/api/poznamky/${n.id}/potvrdit`, { kind: 'denik', symptoms: [{ name: 'bolest v krku', severity: 4 }] });
  assert.equal(r.status, 200, r.text);
  const [entry] = ctx.col('diary').list();
  assert.equal(entry.note, 'Večer mě bolelo v krku a měl jsem teplotu.');
  assert.deepEqual(entry.symptoms, [{ name: 'bolest v krku', severity: 2 }]);
});

test('zdravi.addDiary: prázdný zápis odmítne, text a příznaky ořízne podle deníku', async t => {
  const { ctx } = await app(t, [zdravi]);
  await assert.rejects(() => ctx.api.zdravi.addDiary({ note: '   ', symptoms: [] }), TypeError);
  const { id } = await ctx.api.zdravi.addDiary({ date: '2026-12-20', note: 'x'.repeat(5000), symptoms: [{ name: '  Kašel  ', severity: 10 }, { name: 'kašel', severity: 1 }, { name: 'dlouhý '.repeat(30), severity: 5 }], source: { type: 'poznamka', ref: 'n1', link: '#/ukoly/poznamky/n1' } });
  const rec = ctx.col('diary').get(id);
  assert.equal(rec.date, '2026-12-20');
  assert.equal(rec.note.length, 4000);
  assert.deepEqual(rec.symptoms.map(x => [x.name.length, x.severity]), [[5, 3], [80, 2]], 'stejný příznak jednou, název nejvýš 80 znaků');
  assert.deepEqual(rec.source, { type: 'poznamka', ref: 'n1' });
});

test('příprava k lékaři: ai.visit předá zdravi.summary({prepId}) a deník je od poslední návštěvy téže odbornosti, i když čekají dvě přípravy (revize)', async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  const asked = [];
  const { a, ctx } = await app(t, [zdravi, ai], {
    llm: async input => {
      asked.push(input);
      if (asked.length === 1) await gate;
      return JSON.stringify({ questions: ['Je to v pořádku?'], timeline: [] });
    },
  });
  const ev = async (date, title, specialty) => assert.equal((await a.post('/api/zdravi/udalosti', { date, type: 'navsteva', title, specialty })).status, 200);
  await ev('2026-10-01', 'Kontrola u kardiologa', 'kardiologie');
  await ev('2026-12-01', 'Kontrola znaménka', 'dermatologie');
  assert.equal((await a.post('/api/zdravi/denik', { date: '2026-11-15', symptoms: [{ name: 'bušení srdce', severity: 2 }], note: null })).status, 200);
  assert.equal((await a.post('/api/zdravi/denik', { date: '2026-12-10', symptoms: [{ name: 'svědění kůže', severity: 1 }], note: null })).status, 200);
  const derma = (await a.post('/api/zdravi/k-lekari', { reason: 'Kontrola kůže', specialty: 'dermatologie', doctor: 'MUDr. Ukázková' })).json;
  const kardio = (await a.post('/api/zdravi/k-lekari', { reason: 'Bušení srdce', specialty: 'kardiologie', doctor: 'MUDr. Příklad' })).json;
  assert.equal((await a.post(`/api/zdravi/k-lekari/${derma.id}/ai`, {})).status, 200);
  await until(() => asked.length === 1);
  // první příprava stále čeká na AI počítač, druhá se zařadí vedle ní
  assert.equal((await a.post(`/api/zdravi/k-lekari/${kardio.id}/ai`, {})).status, 200);
  release();
  await until(() => ctx.col('visitPreps').get(kardio.id)?.ai?.status === 'hotovo' && ctx.col('visitPreps').get(derma.id)?.ai?.status === 'hotovo');
  const material = asked.map(x => materialOf(x).text);
  const kardioText = material.find(x => x.includes('Bušení srdce'));
  const dermaText = material.find(x => x.includes('Kontrola kůže'));
  assert.ok(kardioText, 'souhrn kardiologické přípravy obsahuje její důvod');
  assert.ok(dermaText, 'souhrn dermatologické přípravy obsahuje její důvod');
  assert.match(kardioText, /since: 2026-10-01/);
  assert.match(kardioText, /bušení srdce/, 'deník od poslední kardiologické návštěvy');
  assert.match(dermaText, /since: 2026-12-01/);
  assert.doesNotMatch(dermaText, /bušení srdce/, 'deník jen od poslední dermatologické návštěvy');
});

/* ---------- import péče: jen soubor nahraný do soukromé části, uvolnění přes ctx.releaseBlob ---------- */

const FIX = name => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'zdravi', name));
const exists = async (a, id) => a.ctx.vault.blobInfo(id).then(() => true, () => false);

test('import péče: soubor z části ops odmítne; nahraný soubor po návrhu uvolní, soubor z Dokumentů nechá (revize)', async t => {
  const { a } = await app(t, [zdravi, dokumenty]);
  assert.equal(typeof a.ctx.releaseBlob, 'function', 'jádro nabízí ctx.releaseBlob');
  const csv = FIX('pece.csv');

  const ops = (await a.upload(csv, { comp: 'ops', name: 'prehled.csv' })).json;
  const bad = await a.post('/api/zdravi/import', { blobId: ops.blobId });
  assert.equal(bad.status, 422);
  assert.deepEqual([bad.json.code, bad.json.field], ['INVALID', 'blobId']);
  assert.equal(await exists(a, ops.blobId), true, 'cizí soubor se nesmaže');

  const up = (await a.upload(csv, { comp: 'private', name: 'prehled.csv' })).json;
  const imp = await a.post('/api/zdravi/import', { blobId: up.blobId, insurer: '111' });
  assert.equal(imp.status, 200, imp.text);
  assert.equal(imp.json.blobId, null);
  assert.equal(await exists(a, up.blobId), false, 'soubor s rodným číslem se po návrhu uvolní hned');

  // soubor, na který odkazuje dokument: import ho přečte, ale neuvolní
  const doc = (await a.upload(csv, { comp: 'private', name: 'prehled-dokument.csv' })).json;
  const d = await a.post('/api/dokumenty', { files: [{ blobId: doc.blobId, name: 'prehled-dokument.csv' }], read: false });
  assert.equal(d.status, 200, d.text);
  const again = await a.post('/api/zdravi/import', { blobId: doc.blobId });
  assert.equal(again.status, 200, again.text);
  assert.equal(await exists(a, doc.blobId), true, 'soubor dokumentu zůstal');
  assert.equal((await a.get(`/api/dokumenty/${d.json.items[0].id}`)).status, 200);
});

test('import péče: při ručním přiřazení sloupců soubor zůstane pro druhý pokus, pak se uvolní', async t => {
  const { a } = await app(t, [zdravi]);
  const up = (await a.upload(FIX('bez-hlavicky.csv'), { comp: 'private', name: 'x.csv' })).json;
  const need = await a.post('/api/zdravi/import', { blobId: up.blobId });
  assert.equal(need.json.code, 'MAPPING');
  assert.equal(await exists(a, up.blobId), true);
  const mapped = await a.post('/api/zdravi/import', { blobId: up.blobId, mapping: { headerRow: -1, date: 0, provider: 1, code: 2, count: 3 } });
  assert.equal(mapped.status, 200, mapped.text);
  assert.equal(await exists(a, up.blobId), false);
});

test('H1: zpráva od lékaře bez AI počítače: Zdraví ji ukáže ke kontrole, ruční potvrzení ji dá na časovou osu', async t => {
  const { a } = await app(t, [dokumenty, zdravi]);
  const up = await a.upload(Buffer.from('Ambulantní zpráva\nKardiologie\nCholesterol 5,1 mmol/l\n'), { name: 'zprava.txt' });
  assert.equal(up.status, 200);
  const r = await a.post('/api/dokumenty', { files: [{ blobId: up.json.id ?? up.json.blobId, name: 'zprava.txt' }], kind: 'zdravotni' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const id = r.json.items[0].id;
  // bez AI zůstane dokument návrhem: na časové ose chybí, Zdraví ho ukáže ke kontrole
  const before = (await a.get('/api/zdravi/prehled')).json;
  assert.deepEqual(before.reports, [{ id, title: r.json.items[0].title, date: before.reports[0].date, ai: 'vypnuto', proposal: false }]);
  const osa = (await a.get('/api/zdravi/osa')).json;
  assert.deepEqual(osa.reports.map(x => x.id), [id]);
  assert.equal(osa.items.some(i => i.ref?.id === id), false);
  // ruční kontrola: POST /api/dokumenty/:id/potvrdit s údaji opsanými uživatelem
  const ok = await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { title: 'Kontrola u kardiologa', kind: 'zdravotni', date: '2026-12-10', issuer: null, summary: 'Kontrola bez nálezu.', validTo: null,
    health: { visitDate: '2026-12-10', doctor: 'MUDr. Vzorová', facility: null, specialty: 'kardiologie', diagnoses: [], meds: [{ name: 'Vzorolol', dose: '5 mg', schedule: '1-0-0' }], recommendations: [], labs: [{ name: 'Cholesterol', value: 5.1, valueText: null, unit: 'mmol/l', lo: null, hi: 5, refText: null, flag: null }], followUp: null } } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const after = (await a.get('/api/zdravi/osa')).json;
  assert.deepEqual(after.reports, []);
  const ev = after.items.find(i => i.kind === 'udalost');
  assert.equal(ev?.title, 'Kontrola u kardiologa');
  assert.deepEqual(ev.docIds, [id]);
  assert.equal((await a.get('/api/zdravi/prehled')).json.reports.length, 0);
});

test('H1: k události jde připojit existující dokument (docIds a zpětný odkaz přes dokumenty.link)', async t => {
  const { a } = await app(t, [dokumenty, zdravi]);
  const up = await a.upload(Buffer.from('Recept na brýle\n'), { name: 'recept.txt' });
  const doc = (await a.post('/api/dokumenty', { files: [{ blobId: up.json.id ?? up.json.blobId, name: 'recept.txt' }], kind: 'zdravotni' })).json.items[0];
  const ev = (await a.post('/api/zdravi/udalosti', { date: '2026-12-15', type: 'navsteva', title: 'Oční vyšetření', diagnoses: [], meds: [], procedures: [], amount: null })).json;
  const r = await a.post(`/api/zdravi/udalosti/${ev.id}/dokumenty`, { docId: doc.id });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.docIds, [doc.id]);
  const again = await a.post(`/api/zdravi/udalosti/${ev.id}/dokumenty`, { docId: doc.id });
  assert.deepEqual(again.json.docIds, [doc.id], 'stejný dokument jen jednou');
  const d = (await a.get(`/api/dokumenty/${doc.id}`)).json;
  assert.ok(d.links.some(l => l.col === 'healthEvents' && l.id === ev.id), JSON.stringify(d.links));
  assert.equal((await a.post(`/api/zdravi/udalosti/${ev.id}/dokumenty`, { docId: 'f'.repeat(32) })).status, 422);
  assert.equal((await a.post(`/api/zdravi/udalosti/${'a'.repeat(32)}/dokumenty`, { docId: doc.id })).status, 404);
  assert.equal((await a.post(`/api/zdravi/udalosti/${ev.id}/dokumenty`, { docId: 'x' })).status, 422);
});

test('RR4: souběžná připojení dokumentů k téže události žádný dokument neztratí', async t => {
  const { a } = await app(t, [dokumenty, zdravi]);
  const ids = [];
  for (const n of [1, 2, 3]) {
    const up = await a.upload(Buffer.from(`Zpráva ${n}\n`), { name: `z${n}.txt` });
    ids.push((await a.post('/api/dokumenty', { files: [{ blobId: up.json.id ?? up.json.blobId, name: `z${n}.txt` }], kind: 'zdravotni' })).json.items[0].id);
  }
  const ev = (await a.post('/api/zdravi/udalosti', { date: '2026-12-15', type: 'navsteva', title: 'Kontrola', diagnoses: [], meds: [], procedures: [], amount: null })).json;
  const rs = await Promise.all(ids.map(docId => a.post(`/api/zdravi/udalosti/${ev.id}/dokumenty`, { docId })));
  assert.deepEqual(rs.map(r => r.status), [200, 200, 200]);
  assert.deepEqual([...a.ctx.col('healthEvents').get(ev.id).docIds].sort(), [...ids].sort());
  const osa = (await a.get('/api/zdravi/osa')).json;
  assert.deepEqual(osa.reports, [], 'připojené zprávy už nečekají na kontrolu');
  assert.deepEqual([...osa.items.find(i => i.kind === 'udalost').docIds].sort(), [...ids].sort());
});
