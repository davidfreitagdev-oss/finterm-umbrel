// Tok 1: lékařská zpráva (PDF i fotka) → Dokumenty → ai.readDocument (OCR + doc.read) → kontrola a potvrzení →
// zdravi.applyReport → událost, výsledky, léky; termín kontroly v ops jen s neutrálním textem; hledání najde zprávu
// i její text. Všechny skutečné moduly z lib/modules.js, falešný AI počítač a ntfy. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import { flowApp, until, assertNoLeak, runScheduler } from './fixtures/toky-a.mjs';
import { taskOf, materialOf } from './fixtures/ai/moduly.mjs';

const pdf = text => Buffer.from(`%PDF-1.7\n% vymyšlená zpráva\n${text}\n%%EOF\n`);
const jpg = n => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, n)]);

const PDF_TEXT = [
  'Poliklinika Vymyšlená, kardiologická ambulance',
  'Lékařská zpráva ze dne 3. 12. 2026',
  'Ošetřující lékař: MUDr. Jana Ukázková',
  'Diagnóza: I10 Esenciální hypertenze',
  'Provedena echokardiografie bez nálezu.',
  'Laboratoř: Glukóza 6,1 mmol/l (3,9–5,6)',
  'Medikace: Tensiprilan 5 mg 1-0-0',
  'Doporučení: omezit sůl.',
  'Kontrola 3. 3. 2027.',
].join('\n');
const PDF_AI = {
  kind: 'zdravotni', title: 'Kardiologie – kontrola tlaku', date: '2026-12-03', issuer: 'Poliklinika Vymyšlená', summary: 'Kontrola tlaku, echokardiografie bez nálezu.',
  invoice: null, validTo: null, deadlines: [{ date: '2027-03-03', text: 'Kontrola na kardiologii' }],
  health: {
    visitDate: '2026-12-03', doctor: 'MUDr. Jana Ukázková', facility: 'Poliklinika Vymyšlená', specialty: 'kardiologie',
    diagnoses: [{ code: 'I10', name: 'Esenciální hypertenze' }], meds: [{ name: 'Tensiprilan', dose: '5 mg', schedule: '1-0-0' }],
    labs: [{ name: 'Glukóza', value: 6.1, valueText: null, unit: 'mmol/l', lo: 3.9, hi: 5.6, refText: '3,9–5,6', flag: 'H' }],
    recommendations: ['omezit sůl'], followUp: { date: '2027-03-03', text: 'kontrola tlaku' },
  },
};
const PHOTO_TEXT = 'Ordinace praktického lékaře Vzorová\nZpráva ze dne 10. 12. 2026\nMUDr. Petr Vzorový\nDiagnóza: J06 Akutní zánět horních cest dýchacích\nNasazen Sinupretol 3x denně\nKontrola 7. 1. 2027.';
const PHOTO_AI = {
  kind: 'zdravotni', title: 'Zánět horních cest dýchacích', date: '2026-12-10', issuer: 'Ordinace praktického lékaře Vzorová', summary: 'Akutní zánět horních cest dýchacích.',
  invoice: null, validTo: null, deadlines: [],
  health: {
    visitDate: '2026-12-10', doctor: 'MUDr. Petr Vzorový', facility: 'Ordinace praktického lékaře Vzorová', specialty: null,
    diagnoses: [{ code: 'J06', name: 'Akutní zánět horních cest dýchacích' }], meds: [{ name: 'Sinupretol', dose: null, schedule: '3x denně' }],
    labs: [], recommendations: [], followUp: { date: '2027-01-07', text: 'kontrola' },
  },
};
// co nesmí do části ops, upozornění, logu ani auditu
const PRIVATE = ['Ukázková', 'Vzorový', 'hypertenze', 'kardiolog', 'echokardiografie', 'Glukóza', 'Tensiprilan', 'Sinupretol', 'zánět', 'Poliklinika', 'I10', 'J06'];

test('tok 1: lékařská zpráva PDF i fotka → AI návrh → potvrzení → Zdraví; termín kontroly neutrálně; hledání (toky)', async t => {
  const ocrAsked = [];
  const env = await flowApp(t, {
    worker: {
      ocr: async (input, bytes) => {
        ocrAsked.push(input.mime);
        return { pages: [{ n: 1, text: bytes.subarray(0, 4).toString('latin1') === '%PDF' ? PDF_TEXT : PHOTO_TEXT, source: 'ocr', conf: 0.92 }], truncated: false };
      },
      llm: async input => {
        assert.equal(taskOf(input), 'doc');
        return JSON.stringify(materialOf(input).text.includes('Poliklinika') ? PDF_AI : PHOTO_AI);
      },
    },
  });
  const { a, ctx } = env;

  // 1) nahrání zprávy jako PDF a jako fotky; čtení se zařadí samo (AI počítač je připojený)
  const add = async (buf, name) => {
    const f = (await a.upload(buf, { comp: 'private', name })).json;
    const r = await a.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }] });
    assert.equal(r.status, 200, r.text);
    return r.json.items[0].id;
  };
  const pdfId = await add(pdf('zpráva kardiologie'), 'zprava-kardiologie.pdf');
  const photoId = await add(jpg(7), 'IMG_2041.jpg');
  const proposal = id => until(async () => { const d = (await a.get(`/api/dokumenty/${id}`)).json; return d.ai?.status === 'hotovo' ? d : null; }, `návrh AI ${id}`);
  const [docPdf, docPhoto] = [await proposal(pdfId), await proposal(photoId)];
  assert.deepEqual(ocrAsked.sort(), ['application/pdf', 'image/jpeg']);
  for (const d of [docPdf, docPhoto]) assert.deepEqual([d.state, d.textState], ['navrh', 'hotovo'], 'návrh AI čeká na potvrzení');
  assert.equal(docPdf.ai.data.kind, 'zdravotni');
  assert.deepEqual(docPdf.ai.data.health.labs.map(l => [l.name, l.value, l.lo, l.hi]), [['Glukóza', 6.1, 3.9, 5.6]]);
  assert.equal(ctx.col('healthEvents').count(), 0, 'návrh AI se do Zdraví sám nepropíše');
  assert.equal(ctx.col('labs').count(), 0);
  assert.deepEqual((await a.get('/api/dokumenty/pocet')).json, { navrh: 2, ceka: 0, chyba: 0 });

  // 2) kontrola a potvrzení (uživatel u fotky opraví dávkování)
  const ok1 = await a.post(`/api/dokumenty/${pdfId}/potvrdit`, { data: docPdf.ai.data });
  assert.equal(ok1.status, 200, ok1.text);
  assert.deepEqual(ok1.json.skipped, []);
  const fixed = { ...docPhoto.ai.data, health: { ...docPhoto.ai.data.health, meds: [{ name: 'Sinupretol', dose: '2 tablety', schedule: '3x denně' }] } };
  const ok2 = await a.post(`/api/dokumenty/${photoId}/potvrdit`, { data: fixed });
  assert.equal(ok2.status, 200, ok2.text);

  // 3) Zdraví: událost, výsledky a léky s původem v dokumentu
  const ev = ctx.col('healthEvents').get(`doc-${pdfId}`);
  assert.ok(ev, 'událost ze zprávy');
  assert.deepEqual([ev.date, ev.doctor, ev.specialty, ev.diagnoses], ['2026-12-03', 'MUDr. Jana Ukázková', 'kardiologie', [{ code: 'I10', name: 'Esenciální hypertenze' }]]);
  assert.deepEqual(ev.followUp, { date: '2027-03-03', text: 'kontrola tlaku' });
  assert.deepEqual(ev.source, { type: 'dokument', ref: pdfId });
  const labs = ctx.col('labs').list(l => l.docId === pdfId);
  assert.deepEqual(labs.map(l => [l.name, l.value, l.unit, l.lo, l.hi, l.eventId]), [['Glukóza', 6.1, 'mmol/l', 3.9, 5.6, `doc-${pdfId}`]]);
  const meds = ctx.col('meds').list().map(m => [m.name, m.dose, m.source?.ref]).sort();
  assert.deepEqual(meds, [['Sinupretol', '2 tablety', photoId], ['Tensiprilan', '5 mg', pdfId]], 'čerstvá zpráva doplní užívané léky');
  assert.equal(ctx.col('healthEvents').get(`doc-${photoId}`).diagnoses[0].code, 'J06');
  for (const id of [pdfId, photoId]) {
    const d = ctx.col('documents').get(id);
    assert.equal(d.state, 'potvrzeno');
    assert.ok(d.links.some(l => l.col === 'healthEvents' && l.id === `doc-${id}`), 'dokument odkazuje na událost');
  }
  // opakované potvrzení nic nezdvojí
  assert.equal((await a.post(`/api/dokumenty/${pdfId}/potvrdit`, { data: docPdf.ai.data })).status, 200);
  assert.equal(ctx.col('labs').list(l => l.docId === pdfId).length, 1);
  assert.equal(ctx.col('meds').count(), 2);

  // 4) termíny: kontrola ze Zdraví a lhůta z dokumentu, v ops jen obecné názvy
  const dl = await until(() => {
    const all = ctx.col('deadlines').list();
    return all.some(d => d.sourceKey === `kontrola:doc-${pdfId}`) && all.some(d => d.sourceKey === `kontrola:doc-${photoId}`) ? all : null;
  }, 'termíny kontrol');
  const kontrola = dl.find(d => d.sourceKey === `kontrola:doc-${pdfId}`);
  assert.deepEqual([kontrola.title, kontrola.kind, kontrola.date], ['Kontrola u lékaře', 'zdravi', '2027-03-03']);
  const lhuta = dl.find(d => d.sourceKey === `doklad:${pdfId}:1`);
  assert.deepEqual([lhuta.title, lhuta.kind, lhuta.date], ['Lhůta z dokumentu', 'zdravi', '2027-03-03']);
  for (const d of dl.filter(x => x.kind === 'zdravi')) assert.ok(d.neutral && !/kardio|tlak|Ukázk|Vzorov|zánět/i.test(`${d.title} ${d.neutral}`), `termín ${d.sourceKey}: ${d.title} / ${d.neutral}`);

  // 5) hledání: zprávu najde podle textu z OCR (slovo jen v originálu), událost podle diagnózy
  const search = async q => (await a.get(`/api/hledat?q=${encodeURIComponent(q)}`)).json.items;
  const byText = await until(async () => (await search('echokardiografie')).find(i => i.link === `#/dokumenty/vse/${pdfId}`), 'hledání v textu zprávy');
  assert.equal(byText.kind, 'dokument');
  const byDiag = await until(async () => (await search('hypertenze')).find(i => i.link === `#/zdravi/osa/doc-${pdfId}`), 'hledání události');
  assert.equal(byDiag.kind, 'zdravi');
  assert.ok(await until(async () => (await search('Sinupretol')).some(i => i.kind === 'zdravi'), 'hledání léku z fotky'));

  // 6) upozornění na kontrolu: 14 dní předem, text jen obecný
  await runScheduler(a, Date.parse('2027-02-17T08:00:00.000Z') - a.clock());
  if ((await a.get('/api/nastaveni')).status === 401) assert.equal((await a.unlock()).status, 200);
  await runScheduler(a, 60_000);
  const sent = await until(() => env.notes.find(n => n.kind === 'termin'), 'upozornění na kontrolu');
  assert.ok(env.ntfy.length >= 1, 'upozornění odešlo přes ntfy');
  assert.match(sent.body, /za 14 dní/);
  assert.doesNotMatch(`${sent.title} ${sent.body} ${sent.detail}`, /kardio|tlak|Ukázk|hypertenze/i);
  assert.ok(env.ntfy.every(m => !/kardio|tlak|Ukázk|hypertenze/i.test(m.title + m.body)));

  await assertNoLeak(assert, env, PRIVATE);

  // 7) po restartu: hledání v textu zprávy i v Zdraví funguje dál, termíny ani upozornění se nezdvojí
  const sentBefore = env.ntfy.length;
  await a.restart();
  assert.equal((await a.unlock()).status, 200);
  assert.ok(await until(async () => (await search('echokardiografie')).some(i => i.link === `#/dokumenty/vse/${pdfId}`), 'hledání v textu po restartu'));
  assert.ok(await until(async () => (await search('hypertenze')).some(i => i.link === `#/zdravi/osa/doc-${pdfId}`), 'hledání události po restartu'));
  await new Promise(r => { setTimeout(r, 1800); }); // synchronizace termínů Zdraví po otevření části
  await runScheduler(a, 60_000);
  assert.equal(a.ctx.col('deadlines').list(d => d.sourceKey === `kontrola:doc-${pdfId}`).length, 1);
  assert.equal(env.ntfy.length, sentBefore, 'upozornění na kontrolu se po restartu neopakuje');
});
