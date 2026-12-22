// Zdraví: regresní testy k nálezům revize. Import péče (pozdější přehled, opravy, koš, pojišťovna, čas FHIR, cizí text,
// původní soubor), zpráva z dokumentu (staré léky, výsledky z koše), trend výsledků, termín z PSA, souhrn pro AI,
// meze se znaménkem a zamčená část. Vše s falešnými hodinami (dnes 21. 12. 2026) a bez sítě.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, fakeClock } from './helpers.js';
import zdravi from '../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';
import { parseRange } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi/labs.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const ok = (r, status = 200) => { assert.equal(r.status, status, r.text); return r.json; };
const BAD_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const texts = v => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(texts) : v && typeof v === 'object' ? Object.values(v).flatMap(texts) : []);
const dirty = v => texts(v).filter(s => BAD_CHARS.test(s));

function fakeTerminy(store) {
  return { name: 'terminy-test', init(ctx) { ctx.api.terminy = { upsert: async v => { store.set(v.sourceKey, structuredClone(v)); }, remove: async k => { store.delete(k); } }; } };
}
function fakeDocs() {
  return {
    name: 'dokumenty-test',
    init(ctx) {
      ctx.collection('documents', { comp: 'private', trash: true, schema: { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string' }, date: { type: ['string', 'null'] }, issuer: { type: ['string', 'null'] }, state: { type: 'string' } }, required: ['title'] } });
      ctx.api.dokumenty = { link: async () => {} };
    },
  };
}
async function ready(t, modules = []) {
  const app = await createTestApp({ modules: [...modules, zdravi], clock: fakeClock() });
  t.after(app.close);
  await app.setup();
  return app;
}
async function importCsv(app, csv, insurer = '111') {
  const up = ok(await app.upload(Buffer.from(csv), { name: 'prehled.csv' }));
  return app.post('/api/zdravi/import', { blobId: up.blobId, insurer });
}
const confirmAll = async (app, imp) => ok(await app.post(`/api/zdravi/import/${imp.id}/potvrdit`, { groups: imp.groups.map(g => g.id) }));

const H = 'Datum;Poskytovatel;IČP;Kód výkonu;Název výkonu;Počet;Body\n';
const VISIT = '03.11.2026;Ordinace Ukázka;12345678;01022;Prohlídka;1;500\n';
const EKG = '03.11.2026;Ordinace Ukázka;12345678;09127;EKG;1;200\n';
const STORNO = '03.11.2026;Ordinace Ukázka;12345678;01022;Prohlídka;-1;-500\n';

test('import péče: pozdější přehled téhož dne doplní jen nové výkony a částku z nich', async t => {
  const app = await ready(t);
  await confirmAll(app, ok(await importCsv(app, H + VISIT)));
  const later = ok(await importCsv(app, H + VISIT + EKG));
  assert.deepEqual(later.groups.map(g => g.already), [false]);
  assert.deepEqual(await confirmAll(app, later), { events: 1, vaccinations: 0, labs: 0, cancelled: 0 });
  const [ev] = ok(await app.get('/api/zdravi/udalosti'));
  assert.deepEqual(ev.procedures.map(p => [p.code, p.count, p.amount]), [['01022', 1, 500], ['09127', 1, 200]]);
  assert.equal(ev.amount, 700);
  // tentýž výkon vykázaný téhož dne podruhé se přičte k počtu, nezdvojí řádek
  const twice = ok(await importCsv(app, H + VISIT + VISIT + EKG));
  await confirmAll(app, twice);
  const [ev2] = ok(await app.get('/api/zdravi/udalosti'));
  assert.deepEqual(ev2.procedures.map(p => [p.code, p.count, p.amount]), [['01022', 2, 1000], ['09127', 1, 200]]);
  assert.equal(ev2.amount, 1200);
  assert.deepEqual(ok(await importCsv(app, H + VISIT + VISIT + EKG)).groups.map(g => g.already), [true]);
});

test('import péče: storno dříve zapsaného výkonu se nabídne jako oprava a po potvrzení návštěvu zruší', async t => {
  const app = await ready(t);
  ok(await app.put('/api/zdravi/profil', { rev: null, birthDate: '1980-06-01', sex: 'M' }));
  await confirmAll(app, ok(await importCsv(app, H + VISIT)));
  assert.equal(ok(await app.get('/api/zdravi/prevence')).items.find(i => i.code === 'VPP').lastDone, '2026-11-03');
  const fix = ok(await importCsv(app, H + VISIT + STORNO));
  assert.equal(fix.groups.length, 1);
  assert.equal(fix.groups[0].already, false);
  assert.equal(fix.groups[0].correction, true);
  assert.deepEqual(await confirmAll(app, fix), { events: 0, vaccinations: 0, labs: 0, cancelled: 1 });
  assert.deepEqual(ok(await app.get('/api/zdravi/udalosti')), [], 'zrušená návštěva je v koši');
  assert.equal(ok(await app.get('/api/zdravi/udalosti?smazane=1')).length, 1);
  assert.equal(ok(await app.get('/api/zdravi/prevence')).items.find(i => i.code === 'VPP').lastDone, null, 'zrušený výkon se nepočítá jako prevence');
  // stejný soubor znovu: oprava už je zapsaná
  assert.deepEqual(ok(await importCsv(app, H + VISIT + STORNO)).groups.map(g => g.already), [true]);
  // výkon i jeho storno v jednom souboru bez dřívějšího zápisu: nic k zapsání
  const app2 = await ready(t);
  assert.equal((await importCsv(app2, H + VISIT + STORNO)).json.code, 'NOTHING');
});

test('import péče: smazaná importovaná návštěva se znovu nenabídne; nový výkon k ní ji vrátí z koše', async t => {
  const app = await ready(t);
  await confirmAll(app, ok(await importCsv(app, H + VISIT)));
  const [ev] = ok(await app.get('/api/zdravi/udalosti'));
  ok(await app.del(`/api/zdravi/udalosti/${ev.id}`));
  const again = ok(await importCsv(app, H + VISIT));
  assert.deepEqual(again.groups.map(g => [g.already, g.trashed]), [[true, true]]);
  assert.deepEqual(await confirmAll(app, again), { events: 0, vaccinations: 0, labs: 0, cancelled: 0 }, 'potvrzení hlásí jen skutečně zapsané');
  assert.deepEqual(ok(await app.get('/api/zdravi/udalosti')), []);
  const more = ok(await importCsv(app, H + VISIT + EKG));
  assert.deepEqual(more.groups.map(g => g.already), [false]);
  assert.deepEqual(await confirmAll(app, more), { events: 1, vaccinations: 0, labs: 0, cancelled: 0 });
  const live = ok(await app.get('/api/zdravi/udalosti'));
  assert.equal(live.length, 1, 'potvrzená událost není v koši');
  assert.deepEqual(live[0].procedures.map(p => p.code), ['01022', '09127']);
});

test('import péče: stejný soubor s pojišťovnou i bez ní se nezdvojí', async t => {
  const app = await ready(t);
  await confirmAll(app, ok(await importCsv(app, H + VISIT, 'VZP (111)')));
  const again = ok(await importCsv(app, H + VISIT, null));
  assert.deepEqual(again.groups.map(g => g.already), [true]);
  assert.equal(ok(await app.get('/api/zdravi/udalosti')).length, 1);
});

test('import péče: den z FHIR v pražském čase, cizí text vyčištěný, původní soubor se nedrží', async t => {
  const app = await ready(t);
  const RLO = '\u202e';
  const fhir = { resourceType: 'Bundle', entry: [
    { resource: { resourceType: 'Encounter', id: 'e1', period: { start: '2026-11-03T23:30:00Z' }, serviceProvider: { display: `Pohotovost${RLO} Ukázka` }, serviceType: { text: `Inter\u0007na` } } },
    { resource: { resourceType: 'Encounter', id: 'e2', period: { start: '2026-06-20T08:30:00+02:00' } } },
    { resource: { resourceType: 'Immunization', id: 'i1', occurrenceDateTime: '2025-04-10', vaccineCode: { text: `Tetavax${RLO}xaveT` }, lotNumber: `L${RLO}1`, protocolApplied: [{ targetDisease: [{ text: `Tetanus${RLO}` }] }] } },
    { resource: { resourceType: 'Observation', id: 'o1', effectiveDateTime: '2026-05-01', code: { text: `Glukóza${RLO}` }, valueString: `neg${RLO}.`, referenceRange: [{ text: `do${RLO} 5` }], interpretation: [{ coding: [{ code: `H${RLO}` }] }] } },
    { resource: { resourceType: 'Observation', id: 'o2', effectiveDateTime: '2026-05-01', code: { text: 'Sodík' }, valueQuantity: { value: 140, unit: `mmol/l${RLO}` } } },
  ] };
  const up = ok(await app.upload(Buffer.from(JSON.stringify(fhir)), { name: 'balicek.json' }));
  const imp = ok(await app.post('/api/zdravi/import', { blobId: up.blobId }));
  assert.deepEqual(imp.groups.filter(g => g.kind === 'udalost').map(g => g.date).sort(), ['2026-06-20', '2026-11-04']);
  assert.equal(imp.blobId, null, 'návrh nedrží původní soubor s údaji pojištěnce');
  assert.equal(ok(await app.get(`/api/zdravi/import/${imp.id}`)).blobId, null);
  await confirmAll(app, imp);
  const csv = `Datum;Poskytovatel;Kód výkonu;Název výkonu;Počet\n03.11.2026;Ordinace${RLO}Ukázka;01022;Prohl${RLO}ídka\u0007;1\n`;
  await confirmAll(app, ok(await importCsv(app, csv)));
  const stored = [
    ok(await app.get('/api/zdravi/udalosti')), ok(await app.get('/api/zdravi/ockovani')), ok(await app.get('/api/zdravi/nalezy')), ok(await app.get('/api/zdravi/osa')),
  ];
  assert.deepEqual(dirty(stored), []);
  assert.ok(texts(stored).includes('TetavaxxaveT'));
  assert.ok(texts(stored).includes('Prohlídka'));
});

test('import péče: chybné sloupce vrací ukázku bez řídicích znaků', async t => {
  const app = await ready(t);
  const r = await importCsv(app, '03.11.2026|Ordinace\u202eUkázka|01022|1\n15.09.2026|Zubní\u0007|00901|1\n');
  assert.equal(r.json.code, 'MAPPING');
  assert.deepEqual(dirty(r.json.preview), []);
});

test('zpráva z dokumentu: léky ze staré zprávy se nezapíšou jako užívané, jde je převzít ručně', async t => {
  const app = await ready(t, [fakeDocs()]);
  const old = await app.ctx.col('documents').put({ title: 'Stará zpráva', kind: 'zdravotni', date: '2019-05-01', issuer: null, state: 'potvrzeno' });
  const r = await app.ctx.api.zdravi.applyReport(old.id, { visitDate: '2019-05-01', meds: [{ name: 'Antibiotikum Ukázka', dose: '500 mg', schedule: '1-0-1 7 dní' }] });
  assert.equal(r.meds, 0);
  assert.deepEqual(ok(await app.get('/api/zdravi/leky')), []);
  assert.deepEqual(ok(await app.get('/api/zdravi/karta')).meds, [], 'na nouzovou kartu se starý lék nedostane');
  const ev = ok(await app.get(`/api/zdravi/udalosti/doc-${old.id}`));
  assert.deepEqual(ev.meds.map(m => m.name), ['Antibiotikum Ukázka'], 'lék zůstává u události');
  // převzetí z události do užívaných je výslovné rozhodnutí uživatele
  const med = ok(await app.post(`/api/zdravi/udalosti/doc-${old.id}/prevzit-lek`, { name: 'Antibiotikum Ukázka' }));
  assert.deepEqual([med.name, med.dose, med.schedule.text, med.source.type, med.source.ref], ['Antibiotikum Ukázka', '500 mg', '1-0-1 7 dní', 'dokument', old.id]);
  assert.deepEqual(ok(await app.get('/api/zdravi/karta')).meds.map(m => m.name), ['Antibiotikum Ukázka']);
  assert.equal((await app.post(`/api/zdravi/udalosti/doc-${old.id}/prevzit-lek`, { name: 'Antibiotikum Ukázka' })).status, 409, 'podruhé ne');
  assert.equal((await app.post(`/api/zdravi/udalosti/doc-${old.id}/prevzit-lek`, { name: 'Jiný' })).status, 404);
  assert.equal((await app.post(`/api/zdravi/udalosti/doc-${old.id}/prevzit-lek`, { name: 'x', navic: 1 })).status, 422);
  // čerstvá zpráva (do 30 dní) léky zapíše jako dosud
  const fresh = await app.ctx.col('documents').put({ title: 'Nová zpráva', kind: 'zdravotni', date: '2026-12-15', issuer: null, state: 'potvrzeno' });
  assert.equal((await app.ctx.api.zdravi.applyReport(fresh.id, { visitDate: '2026-12-15', meds: [{ name: 'Lék Nový' }] })).meds, 1);
  assert.deepEqual(ok(await app.get('/api/zdravi/leky')).map(m => m.name).sort(), ['Antibiotikum Ukázka', 'Lék Nový']);
});

test('zpráva z dokumentu: opakované potvrzení vrátí výsledek z koše', async t => {
  const app = await ready(t, [fakeDocs()]);
  const doc = await app.ctx.col('documents').put({ title: 'Zpráva', kind: 'zdravotni', date: '2026-11-03', issuer: null, state: 'potvrzeno' });
  const labs = [{ name: 'Glukóza', value: 6.1, unit: 'mmol/l', lo: 3.9, hi: 5.6 }, { name: 'Cholesterol', value: 5.2, unit: 'mmol/l' }];
  await app.ctx.api.zdravi.applyReport(doc.id, { labs });
  await app.ctx.api.zdravi.applyReport(doc.id, { labs: labs.slice(0, 1) });
  assert.deepEqual(ok(await app.get('/api/zdravi/nalezy?smazane=1')).map(l => l.name), ['Cholesterol']);
  const r = await app.ctx.api.zdravi.applyReport(doc.id, { labs });
  assert.equal(r.labs, 2);
  assert.deepEqual(ok(await app.get('/api/zdravi/nalezy')).map(l => l.name).sort(), ['Cholesterol', 'Glukóza']);
  assert.deepEqual(ok(await app.get('/api/zdravi/nalezy?smazane=1')), []);
});

test('výsledky: trend v seznamu jen z jedné jednotky i u nerozpoznaného vyšetření', async t => {
  const app = await ready(t);
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-01-01', name: 'Vymyšlený marker', value: 5, unit: 'mg/l' }));
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-06-01', name: 'Vymyšlený marker', value: 0.005, unit: 'g/l' }));
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-09-01', name: 'Vymyšlený marker', value: 7, unit: 'mg/l' }));
  const it = ok(await app.get('/api/zdravi/vysledky')).items.find(i => i.name === 'Vymyšlený marker');
  assert.deepEqual(it.spark, [5, 7]);
  const det = ok(await app.get(`/api/zdravi/vysledky/${it.key}`));
  assert.deepEqual(det.chart.points.map(p => p[1]), it.spark, 'seznam i detail kreslí stejnou řadu');
});

test('termíny: nový výsledek PSA přepočítá termín programu prostaty', async t => {
  const terms = new Map();
  const app = await ready(t, [fakeTerminy(terms)]);
  ok(await app.put('/api/zdravi/profil', { rev: null, birthDate: '1974-03-01', sex: 'M' }));
  ok(await app.put('/api/zdravi/prevence/PROSTATA', { confirmed: true, lastDone: '2024-05-05', result: 2.0 }));
  await app.ctx.api.zdravi.syncDeadlines();
  await sleep(1800); // doběhne srovnání naplánované po uložení
  assert.equal(terms.get('prevence:PROSTATA')?.from, '2026-05-05');
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-12-01', name: 'PSA', value: 0.5, unit: 'µg/l' }));
  assert.equal(ok(await app.get('/api/zdravi/prevence')).items.find(i => i.code === 'PROSTATA').dueFrom, '2030-12-01');
  await sleep(2200);
  assert.equal(terms.get('prevence:PROSTATA')?.from, '2030-12-01', 'hlídač dostane nový termín bez dalšího zásahu');
});

test('souhrn pro AI: summary({prepId}) jako ai.js dostane deník a přípravu té návštěvy, i když čekají dvě; bez prepId bez přípravy', async t => {
  const got = [];
  // náhrada se chová jako skutečný ai.js: nejdřív označí přípravu jako čekající, pak úloha zavolá summary({prepId})
  const fakeAi = { name: 'ai-jako-skutecny', init(ctx) { ctx.api.ai = { enabled: () => true, visit: async id => {
    await ctx.col('visitPreps').patch(id, { ai: { status: 'ceka', at: new Date(ctx.clock()).toISOString(), error: null } });
    got.push(await ctx.api.zdravi.summary({ prepId: id }));
  } }; } };
  const app = await ready(t, [fakeAi]);
  ok(await app.post('/api/zdravi/udalosti', { date: '2026-10-01', type: 'navsteva', title: 'Neurologie', specialty: 'neurologie' }));
  ok(await app.post('/api/zdravi/udalosti', { date: '2026-12-01', type: 'navsteva', title: 'Zubař', specialty: 'stomatologie' }));
  ok(await app.post('/api/zdravi/denik', { date: '2026-11-02', symptoms: [{ name: 'Bolest hlavy', severity: 2 }] }));
  const prep = ok(await app.post('/api/zdravi/k-lekari', { specialty: 'neurologie', reason: 'Bolesti hlavy' }));
  const sheet = ok(await app.get(`/api/zdravi/k-lekari/${prep.id}/podklad`));
  ok(await app.post(`/api/zdravi/k-lekari/${prep.id}/ai`));
  assert.equal(got[0].diary.since, sheet.summary.diary.since);
  assert.equal(got[0].diary.entries, 1);
  assert.equal(got[0].prep?.reason, 'Bolesti hlavy');
  // druhá čekající příprava: každá dostane svou (dřív obejití „jediná čekající příprava“ vrátilo souhrn bez přípravy)
  const prep2 = ok(await app.post('/api/zdravi/k-lekari', { specialty: 'kardiologie', reason: 'Tlak' }));
  ok(await app.post(`/api/zdravi/k-lekari/${prep2.id}/ai`));
  assert.equal(got[1].prep?.reason, 'Tlak');
  assert.equal(app.ctx.api.zdravi.summary().prep, null, 'bez prepId souhrn bez přípravy');
  assert.equal(app.ctx.api.zdravi.summary().diary.since, '2026-12-01', 'bez prepId deník od poslední návštěvy');
});

test('meze ze zprávy se znaménkem a s mezerou mezi tisíci', () => {
  assert.deepEqual(parseRange('-2,5 - 2,5'), { lo: -2.5, hi: 2.5 });
  assert.deepEqual(parseRange('−2,5–2,5'), { lo: -2.5, hi: 2.5 });
  assert.deepEqual(parseRange('-5 - -1'), { lo: -5, hi: -1 });
  assert.deepEqual(parseRange('1 000 - 2 500'), { lo: 1000, hi: 2500 });
  assert.deepEqual(parseRange('1\u00a0000–2\u00a0500'), { lo: 1000, hi: 2500 });
  assert.deepEqual(parseRange('do 1 000'), { lo: null, hi: 1000 });
  assert.deepEqual(parseRange('135 - 145'), { lo: 135, hi: 145 });
  assert.deepEqual(parseRange('3,9-5,6'), { lo: 3.9, hi: 5.6 });
  assert.deepEqual(parseRange('0,005–0,035'), { lo: 0.005, hi: 0.035 });
});

test('zamčená část: zpráva z dokumentu skončí LOCKED a nic nezapíše', async t => {
  const app = await ready(t);
  app.ctx.vault.close('private');
  await assert.rejects(app.ctx.api.zdravi.applyReport('docZamceno1', { labs: [{ name: 'Glukóza', value: 6.1, unit: 'mmol/l' }], meds: [{ name: 'Lék Zámek' }] }), e => e.code === 'LOCKED');
  ok(await app.unlock());
  assert.deepEqual(ok(await app.get('/api/zdravi/udalosti')), []);
  assert.deepEqual(ok(await app.get('/api/zdravi/nalezy')), []);
  assert.deepEqual(ok(await app.get('/api/zdravi/leky')), []);
  assert.equal(app.logs.join('\n').includes('Zámek'), false);
});
