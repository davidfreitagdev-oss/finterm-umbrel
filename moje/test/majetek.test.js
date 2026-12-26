// Majetek: věci, záznamy a náklady za rok, termíny s neutrálním textem, doklady z Dokumentů i bez nich, Dnes a koš.
import test from 'node:test';
import assert from 'node:assert/strict';
import majetek from '../../finterm-terminal/hooks/moje/lib/mod/majetek.js';
import { createTestApp, fakeClock } from './helpers.js';

const ANY = { type: 'object', properties: {}, additionalProperties: true };
const PDF = Buffer.from('%PDF-1.4\nvymyšlená účtenka\n');
const sleep = ms => new Promise(r => { setTimeout(r, ms); });
async function waitFor(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`nedočkal jsem se: ${what}`);
    await sleep(20);
  }
}

function stubs({ docs = true, terms = true } = {}) {
  const calls = { docs: [], links: [], terms: new Map() };
  let n = 0;
  const mod = {
    name: 'nahrady',
    init(ctx) {
      ctx.collection('documents', { comp: 'private', schema: ANY, trash: true });
      if (docs) ctx.api.dokumenty = { add: async o => { const id = `d${++n}`.padEnd(32, '0'); calls.docs.push({ ...o, id }); return { id, duplicate: false }; }, link: async (id, ref) => { calls.links.push([id, ref]); } };
      if (terms) ctx.api.terminy = { upsert: async t => { calls.terms.set(t.sourceKey, t); }, remove: async k => { calls.terms.delete(k); } };
    },
  };
  return { mod, calls };
}

async function ready(t, opts = {}) {
  const s = stubs(opts);
  const app = await createTestApp({ modules: [s.mod, majetek], ...(opts.clock ? { clock: opts.clock } : {}) });
  t.after(app.close);
  await app.setup();
  return { app, ...s };
}

const CAR = { name: 'Škoda Fabia Jana Příkladu', kind: 'auto', bought: '2024-05-02', price: 289900, currency: 'CZK', vendor: 'Autobazar Ukázka', serial: 'TMBXX0000000000001', warrantyTo: '2027-01-10', insuranceTo: '2027-03-31', inspectionTo: '2026-12-30', note: null };

test('věc: termíny záruky, pojištění a STK s neutrálním textem, údržba ze záznamů, koš', async t => {
  const { app, calls } = await ready(t);
  let r = await app.post('/api/majetek', CAR);
  assert.equal(r.status, 200, r.text);
  const car = r.json;
  assert.deepEqual(car.docIds, []);
  await waitFor(() => calls.terms.size === 3, 'tři termíny');
  assert.deepEqual(calls.terms.get(`majetek:${car.id}:zaruka`), { sourceKey: `majetek:${car.id}:zaruka`, title: 'Konec záruky (auto)', neutral: 'Blíží se konec záruky', date: '2027-01-10', kind: 'zaruka', leadDays: [30, 7], link: `#/majetek/${car.id}` });
  assert.equal(calls.terms.get(`majetek:${car.id}:pojisteni`).kind, 'pojisteni');
  assert.deepEqual([calls.terms.get(`majetek:${car.id}:kontrola`).title, calls.terms.get(`majetek:${car.id}:kontrola`).kind], ['Technická kontrola (auto)', 'auto']);
  const ops = JSON.stringify([...calls.terms.values()]);
  for (const secret of ['Fabia', 'Příkladu', 'Autobazar', 'TMBXX']) assert.equal(ops.includes(secret), false, secret);

  r = await app.post('/api/majetek-zaznamy', { assetId: car.id, date: '2026-11-02', title: 'Výměna oleje', cost: 2450.5, currency: 'CZK', odometer: 41200, next: '2027-11-02' });
  assert.equal(r.status, 200, r.text);
  await waitFor(() => calls.terms.get(`majetek:${car.id}:udrzba`)?.date === '2027-11-02', 'údržba');
  assert.equal(calls.terms.get(`majetek:${car.id}:udrzba`).title, 'Plánovaná údržba (auto)');
  assert.equal((await app.post('/api/majetek-zaznamy', { assetId: 'f'.repeat(32), date: '2026-11-02', title: 'x' })).status, 404);
  assert.equal((await app.post('/api/majetek-zaznamy', { assetId: car.id, date: '2026-13-02', title: 'x' })).status, 422);

  // smazání vezme termíny pryč, obnovení je vrátí
  await app.del(`/api/majetek/${car.id}`);
  await waitFor(() => calls.terms.size === 0, 'odebrání termínů');
  await app.post(`/api/majetek/${car.id}/obnovit`, {});
  await waitFor(() => calls.terms.size === 4, 'termíny po obnovení');

  // úprava: bez záruky termín zmizí; doklady a soubory přes formulář nejdou
  const cur = (await app.get(`/api/majetek/${car.id}`)).json;
  r = await app.put(`/api/majetek/${car.id}`, { ...CAR, warrantyTo: null, rev: cur.rev });
  assert.equal(r.status, 200, r.text);
  await waitFor(() => !calls.terms.has(`majetek:${car.id}:zaruka`), 'bez záruky');
  assert.equal((await app.put(`/api/majetek/${car.id}`, { ...CAR, docIds: ['a'.repeat(32)], rev: r.json.rev })).status, 422);
  assert.equal((await app.post('/api/majetek', { kind: 'auto' })).json.field, 'name');
  assert.equal((await app.post('/api/majetek', { ...CAR, kind: 'lod' })).status, 422);
  assert.equal((await app.post('/api/majetek', { ...CAR, price: -1 })).status, 422);
});

test('přehled: náklady za rok po měnách, nákupy, blížící se termíny', async t => {
  const { app } = await ready(t);
  const car = (await app.post('/api/majetek', CAR)).json;
  const tv = (await app.post('/api/majetek', { name: 'Televize', kind: 'elektronika', bought: '2026-03-01', price: 12990, currency: 'CZK', warrantyTo: '2028-03-01' })).json;
  for (const e of [
    { assetId: car.id, date: '2026-02-01', title: 'Pneumatiky', cost: 8000, currency: 'CZK' },
    { assetId: car.id, date: '2026-07-01', title: 'Dálniční známka v Rakousku', cost: 12.4, currency: 'EUR' },
    { assetId: car.id, date: '2025-07-01', title: 'Loňský servis', cost: 5000, currency: 'CZK' },
    { assetId: tv.id, date: '2026-09-09', title: 'Držák na zeď', cost: 1499.9, currency: 'CZK' },
  ]) assert.equal((await app.post('/api/majetek-zaznamy', e)).status, 200);
  const p = (await app.get('/api/majetek/prehled')).json;
  assert.equal(p.year, 2026);
  assert.deepEqual(p.years, [2026, 2025, 2024]);
  assert.deepEqual(p.costs, [{ currency: 'CZK', amount: 9499.9 }, { currency: 'EUR', amount: 12.4 }]);
  assert.deepEqual(p.purchases, [{ currency: 'CZK', amount: 12990 }]);
  assert.deepEqual(p.byAsset.map(x => [x.name, x.costs.length]), [['Škoda Fabia Jana Příkladu', 2], ['Televize', 1]]);
  assert.deepEqual(p.upcoming.map(u => [u.what, u.date, u.days]), [['Technická kontrola', '2026-12-30', 9], ['Konec záruky', '2027-01-10', 20], ['Konec pojištění', '2027-03-31', 100]].filter(x => x[2] <= 90));
  assert.deepEqual((await app.get('/api/majetek/prehled?rok=2025')).json.costs, [{ currency: 'CZK', amount: 5000 }]);
  assert.equal((await app.get('/api/majetek/prehled?rok=abc')).status, 422);
  assert.deepEqual((await app.get(`/api/majetek-zaznamy?vec=${tv.id}`)).json.map(e => e.title), ['Držák na zeď']);
});

test('doklady: z Dokumentů, odkaz zpět, nový doklad do Dokumentů, odpojení', async t => {
  const { app, calls } = await ready(t);
  const car = (await app.post('/api/majetek', CAR)).json;
  const [receipt, other] = await app.ctx.col('documents').putMany([
    { title: 'Účtenka za pneumatiky', kind: 'uctenka', date: '2026-02-01' },
    { title: 'Záruční list', kind: 'zaruka', date: '2024-05-02', links: [{ col: 'assets', id: car.id }] },
  ]);
  const list = (await app.get('/api/majetek/dokumenty')).json;
  assert.equal(list.available, true);
  assert.deepEqual(list.items.map(d => d.title), ['Účtenka za pneumatiky', 'Záruční list']);
  let r = await app.post(`/api/majetek/${car.id}/doklady`, { docId: receipt.id });
  assert.deepEqual(r.json.docIds, [receipt.id]);
  assert.deepEqual(calls.links, [[receipt.id, { col: 'assets', id: car.id }]]);
  assert.equal((await app.post(`/api/majetek/${car.id}/doklady`, { docId: 'e'.repeat(32) })).status, 404);
  let linked = (await app.get(`/api/majetek/${car.id}/doklady`)).json;
  assert.deepEqual(linked.docs.map(d => d.title).sort((a, b) => a.localeCompare(b, 'cs')), ['Účtenka za pneumatiky', 'Záruční list'], 'i dokument, který na věc odkazuje sám');

  const up = (await app.upload(PDF, { name: 'uctenka.pdf' })).json;
  r = await app.post(`/api/majetek/${car.id}/nahrat`, { blobId: up.blobId, name: 'uctenka.pdf', kind: 'uctenka' });
  assert.equal(r.status, 200, r.text);
  assert.equal(calls.docs.length, 1);
  assert.deepEqual({ kind: calls.docs[0].kind, title: calls.docs[0].title, source: calls.docs[0].source, date: calls.docs[0].date }, { kind: 'uctenka', title: 'Účtenka: Škoda Fabia Jana Příkladu', source: { type: 'majetek', ref: car.id }, date: '2024-05-02' });
  assert.ok(calls.docs[0].buffer.equals(PDF));
  assert.equal(r.json.docIds.length, 2);
  assert.deepEqual(r.json.files, []);

  r = await app.del(`/api/majetek/${car.id}/doklady/${receipt.id}`);
  assert.equal(r.json.docIds.includes(receipt.id), false);
  linked = (await app.get(`/api/majetek/${car.id}/doklady`)).json;
  assert.equal(linked.docs.some(d => d.id === other.id), true);
  assert.equal((await app.post(`/api/majetek/${car.id}/nahrat`, { blobId: up.blobId, kind: 'tajne' })).status, 422);
});

test('bez modulů Dokumenty a Úkoly: doklad zůstane u věci, termíny ukáže Dnes jen při odemčení', async t => {
  const { app } = await ready(t, { docs: false, terms: false });
  const car = (await app.post('/api/majetek', CAR)).json;
  const up = (await app.upload(PDF, { name: 'zarucni-list.pdf' })).json;
  let r = await app.post(`/api/majetek/${car.id}/nahrat`, { blobId: up.blobId, name: 'zarucni-list.pdf', kind: 'zaruka' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.files.map(f => [f.name, f.mime, f.size, f.kind]), [['zarucni-list.pdf', 'application/pdf', PDF.length, 'zaruka']]);
  assert.ok((await app.get(`/api/blobs/${up.blobId}`)).body.equals(PDF));
  const opsBlob = (await app.upload(PDF, { name: 'x.pdf', comp: 'ops' })).json;
  assert.equal((await app.post(`/api/majetek/${car.id}/nahrat`, { blobId: opsBlob.blobId, kind: 'zaruka' })).status, 422);

  const items = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'majetek');
  assert.deepEqual(items.map(i => [i.title, i.sub, i.urgency]), [['Technická kontrola: Škoda Fabia Jana Příkladu', '30. 12. 2026', 1], ['Konec záruky: Škoda Fabia Jana Příkladu', '10. 1. 2027', 1]]);
  const found = await waitFor(async () => (await app.get('/api/hledat?q=fabia')).json.items.find(i => i.kind === 'majetek'), 'hledání');
  assert.equal(found.link, `#/majetek/${car.id}`);

  r = await app.del(`/api/majetek/${car.id}/soubory/${up.blobId}`);
  assert.deepEqual(r.json.files, []);
  app.ctx.vault.close('private');
  await sleep(30);
  assert.equal((await app.get('/api/dnes')).json.items.some(i => i.kind === 'majetek'), false);
  assert.equal((await app.get('/api/majetek')).status, 423);
});

test('záruka po uplynutí z hlídače zmizí po dalším odemčení i denní kontrolou', async t => {
  const { app, calls } = await ready(t, { clock: fakeClock(Date.parse('2027-01-01T08:00:00.000Z')) });
  const car = (await app.post('/api/majetek', CAR)).json;
  await waitFor(() => calls.terms.has(`majetek:${car.id}:zaruka`), 'záruka');
  app.clock.set(Date.parse('2027-01-20T08:00:00.000Z'));
  app.ctx.vault.close('private');
  await sleep(30);
  assert.equal((await app.unlock()).status, 200);
  await waitFor(() => !calls.terms.has(`majetek:${car.id}:zaruka`), 'záruka po uplynutí');

  // denní kontrola: údržba naplánovaná na včerejšek zmizí bez zamčení
  await app.post('/api/majetek-zaznamy', { assetId: car.id, date: '2027-01-20', title: 'Servis', next: '2027-01-25' });
  await waitFor(() => calls.terms.has(`majetek:${car.id}:udrzba`), 'údržba');
  app.clock.set(Date.parse('2027-01-26T04:00:00.000Z'));
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
  await waitFor(() => !calls.terms.has(`majetek:${car.id}:udrzba`), 'údržba po termínu');
});

/* ---------- nálezy revize: odpojení dokladu, staré termíny, koš ---------- */

/** Náhrada modulu Dokumenty, která jako skutečný modul zapisuje odkaz na věc do dokumentu (links). */
function realisticDocs() {
  const mod = {
    name: 'nahrady',
    init(ctx) {
      ctx.collection('documents', { comp: 'private', schema: ANY, trash: true });
      const docs = () => ctx.col('documents');
      ctx.api.dokumenty = {
        add: async o => { const rec = await docs().put({ title: o.title, kind: o.kind, date: o.date, links: o.link ? [o.link] : [] }); return { id: rec.id, duplicate: false }; },
        link: async (docId, ref) => { const d = docs().get(docId); await docs().patch(docId, { links: [...(d.links ?? []), ref] }); },
      };
    },
  };
  return mod;
}

test('odpojený doklad zmizí, i když na věc odkazuje sám dokument; znovu připojit jde', async t => {
  const app = await createTestApp({ modules: [realisticDocs(), majetek] });
  t.after(app.close);
  await app.setup();
  const car = (await app.post('/api/majetek', CAR)).json;
  const up = (await app.upload(PDF, { name: 'uctenka.pdf' })).json;
  let r = await app.post(`/api/majetek/${car.id}/nahrat`, { blobId: up.blobId, name: 'uctenka.pdf', kind: 'uctenka' });
  assert.equal(r.status, 200, r.text);
  const [receipt] = r.json.docIds;
  assert.deepEqual(app.ctx.col('documents').get(receipt).links, [{ col: 'assets', id: car.id }], 'dokument odkazuje na věc');
  const docs = async () => (await app.get(`/api/majetek/${car.id}/doklady`)).json.docs.map(d => d.id).sort();

  // 1) doklad nahraný k věci: po odpojení zmizí, dokument v Dokumentech zůstane
  r = await app.del(`/api/majetek/${car.id}/doklady/${receipt}`);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.docIds, r.json.detachedDocIds], [[], [receipt]]);
  assert.deepEqual(await docs(), []);
  assert.ok(app.ctx.col('documents').get(receipt));

  // 2) dokument přiřazený k věci jen v Dokumentech (odkaz v links, ne v docIds) jde odpojit také
  const warranty = await app.ctx.col('documents').put({ title: 'Záruční list', kind: 'zaruka', links: [{ col: 'assets', id: car.id }] });
  assert.deepEqual(await docs(), [warranty.id]);
  r = await app.del(`/api/majetek/${car.id}/doklady/${warranty.id}`);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await docs(), []);
  assert.equal((await app.del(`/api/majetek/${car.id}/doklady/${warranty.id}`)).status, 404, 'podruhé už u věci není');
  assert.equal((await app.del(`/api/majetek/${car.id}/doklady/${'e'.repeat(32)}`)).status, 404);

  // 3) znovu připojit z Dokumentů: doklad je zpět a mezi odpojenými už není
  r = await app.post(`/api/majetek/${car.id}/doklady`, { docId: receipt });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.docIds, r.json.detachedDocIds], [[receipt], [warranty.id]]);
  assert.deepEqual(await docs(), [receipt]);

  // úprava věci formulářem odpojení zachová a pole doklady/soubory/koš z formuláře nepřijme
  const cur = (await app.get(`/api/majetek/${car.id}`)).json;
  r = await app.put(`/api/majetek/${car.id}`, { ...CAR, note: 'Servis u Ukázky', rev: cur.rev });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.docIds, r.json.detachedDocIds], [[receipt], [warranty.id]]);
  for (const k of ['detachedDocIds', 'removedFiles']) assert.equal((await app.put(`/api/majetek/${car.id}`, { ...CAR, [k]: [], rev: r.json.rev })).status, 422, k);
});

test('dávno prošlé pojištění a STK nejsou v „Blíží se“ ani v hlídači; měsíc po termínu ještě ano', async t => {
  const { app, calls } = await ready(t, { clock: fakeClock(Date.parse('2026-12-22T09:00:00.000Z')) });
  const old = (await app.post('/api/majetek', { name: 'Staré auto prodané 2019', kind: 'auto', insuranceTo: '2019-03-31', inspectionTo: '2018-06-30' })).json;
  const late = (await app.post('/api/majetek', { name: 'Kotel', kind: 'dum', inspectionTo: '2026-12-12' })).json;
  await waitFor(() => calls.terms.has(`majetek:${late.id}:kontrola`), 'revize kotle v hlídači');
  await sleep(50);
  assert.deepEqual([...calls.terms.keys()].filter(k => k.includes(old.id)), [], 'staré termíny do hlídače nejdou');
  let p = (await app.get('/api/majetek/prehled')).json;
  assert.deepEqual(p.upcoming.map(u => [u.name, u.what, u.days]), [['Kotel', 'Revize', -10]]);

  // o 32 dní později revize kotle z přehledu i hlídače zmizí (denní kontrola, bez odemčení)
  app.clock.set(Date.parse('2027-01-13T03:00:00.000Z'));
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
  await waitFor(() => !calls.terms.has(`majetek:${late.id}:kontrola`), 'revize po měsíci z hlídače pryč');
  assert.equal((await app.unlock()).status, 200);
  p = (await app.get('/api/majetek/prehled')).json;
  assert.deepEqual(p.upcoming, []);
  // údaj u věci zůstane (detail ukazuje „po termínu“)
  assert.equal((await app.get(`/api/majetek/${late.id}`)).json.inspectionTo, '2026-12-12');
});

test('koš: smazané věci a záznamy jdou najít a obnovit, odebraný soubor 30 dní vrátit, natrvalo jen s heslem', async t => {
  // úklid porovnává hodiny aplikace se skutečným časem souboru na disku, proto test začíná teď, ne pevným datem
  const start = Date.now(), at = new Date(start).toISOString();
  const { app } = await ready(t, { docs: false, terms: false, clock: fakeClock(start) });
  const car = (await app.post('/api/majetek', CAR)).json;
  const entry = (await app.post('/api/majetek-zaznamy', { assetId: car.id, date: '2026-12-01', title: 'Výměna oleje', cost: 2450, currency: 'CZK' })).json;
  assert.equal((await app.del(`/api/majetek-zaznamy/${entry.id}`)).status, 200);
  assert.deepEqual((await app.get('/api/majetek-zaznamy?smazane=1')).json.map(e => e.title), ['Výměna oleje']);
  assert.equal((await app.post(`/api/majetek-zaznamy/${entry.id}/obnovit`, {})).status, 200);

  const up = (await app.upload(PDF, { name: 'zarucni-list.pdf' })).json;
  await app.post(`/api/majetek/${car.id}/nahrat`, { blobId: up.blobId, name: 'zarucni-list.pdf', kind: 'zaruka' });
  let r = await app.del(`/api/majetek/${car.id}/soubory/${up.blobId}`);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.files.length, r.json.removedFiles.map(f => [f.name, f.removedAt])], [0, [['zarucni-list.pdf', at]]]);

  const tick = async ms => {
    app.clock.tick(ms);
    assert.equal((await app.unlock()).status, 200);
    app.app.scheduler.tick();
    await app.app.scheduler.idle();
  };
  // úklid jádra po 25 hodinách soubor nesmaže: je v koši věci
  await tick(25 * 3600_000);
  assert.equal((await app.get(`/api/blobs/${up.blobId}`)).status, 200);
  r = await app.post(`/api/majetek/${car.id}/soubory/${up.blobId}/vratit`, {});
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.files.map(f => f.name), r.json.removedFiles], [['zarucni-list.pdf'], []]);
  assert.equal((await app.post(`/api/majetek/${car.id}/soubory/${up.blobId}/vratit`, {})).status, 404);

  // smazání natrvalo chce heslo
  await app.del(`/api/majetek/${car.id}/soubory/${up.blobId}`);
  assert.equal((await app.del(`/api/majetek/${car.id}/soubory/${up.blobId}/natrvalo`)).json.code, 'SUDO');
  await app.sudo();
  assert.equal((await app.del(`/api/majetek/${car.id}/soubory/${up.blobId}/natrvalo`)).status, 200);
  assert.deepEqual((await app.get(`/api/majetek/${car.id}`)).json.removedFiles, []);
  await tick(25 * 3600_000);
  assert.equal((await app.get(`/api/blobs/${up.blobId}`)).status, 404, 'po smazání natrvalo ho úklid odstraní');

  // bez zásahu se odebraný soubor uvolní po 30 dnech
  const up2 = (await app.upload(PDF, { name: 'uctenka.pdf' })).json;
  await app.post(`/api/majetek/${car.id}/nahrat`, { blobId: up2.blobId, name: 'uctenka.pdf', kind: 'uctenka' });
  await app.del(`/api/majetek/${car.id}/soubory/${up2.blobId}`);
  await tick(29 * 86_400_000);
  assert.equal((await app.get(`/api/majetek/${car.id}`)).json.removedFiles.length, 1, 'po 29 dnech ještě v koši');
  await tick(2 * 86_400_000);
  assert.equal((await app.get(`/api/majetek/${car.id}`)).json.removedFiles.length, 0, 'po 31 dnech pryč');
  await tick(25 * 3600_000);
  assert.equal((await app.get(`/api/blobs/${up2.blobId}`)).status, 404);

  // smazaná věc je v koši (?smazane=1), obnovit ji jde, natrvalo jen s heslem
  await app.del(`/api/majetek/${car.id}`);
  assert.deepEqual((await app.get('/api/majetek')).json, []);
  assert.deepEqual((await app.get('/api/majetek?smazane=1')).json.map(a => a.name), [CAR.name]);
  assert.equal((await app.post(`/api/majetek/${car.id}/obnovit`, {})).status, 200);
});
