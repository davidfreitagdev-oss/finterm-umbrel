// Kontrakty Dokumenty ↔ Majetek se skutečnými moduly: „Přiřadit k majetku“ v Dokumentech jde přes majetek.attach
// (kolekci assets zapisuje jen Majetek), odpojení dokladu v Majetku odebere odkaz z dokumentu (dokumenty.unlink).
// Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import dokumenty from '../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import majetek from '../../finterm-terminal/hooks/moje/lib/mod/majetek.js';
import { createTestApp } from './helpers.js';

const pdf = text => Buffer.from(`%PDF-1.7\n% vymyšlená účtenka\n${text}\n%%EOF\n`);
const PRACKA = { name: 'Pračka Příklad 7 kg', kind: 'spotrebic', bought: '2026-03-02', price: 12990, currency: 'CZK', vendor: 'Elektro Ukázka', serial: null, warrantyTo: '2028-03-02', insuranceTo: null, inspectionTo: null, note: null };

async function app(t) {
  const a = await createTestApp({ modules: [dokumenty, majetek] });
  t.after(a.close);
  await a.setup();
  return a;
}

async function addDoc(a, buf, name) {
  const f = (await a.upload(buf, { comp: 'private', name })).json;
  const r = await a.post('/api/dokumenty', { files: [{ blobId: f.blobId, name }], read: false, kind: 'uctenka' });
  assert.equal(r.status, 200, r.text);
  return r.json.items[0].id;
}

test('Dokumenty → „Přiřadit k majetku“ přes majetek.attach; odpojení v Majetku odebere odkaz i z dokumentu; znovu přiřadit jde (revize)', async t => {
  const a = await app(t);
  const asset = (await a.post('/api/majetek', PRACKA)).json;
  const docId = await addDoc(a, pdf('účtenka pračka'), 'uctenka-pracka.pdf');
  const doklady = async () => (await a.get(`/api/majetek/${asset.id}/doklady`)).json.docs.map(d => d.id);
  const doc = () => a.ctx.col('documents').get(docId);

  let r = await a.post(`/api/dokumenty/${docId}/majetek`, { assetId: asset.id });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(a.ctx.col('assets').get(asset.id).docIds, [docId]);
  assert.deepEqual([doc().links, doc().assets], [[{ col: 'assets', id: asset.id }], [asset.id]]);
  assert.deepEqual(await doklady(), [docId]);

  // odpojení v Majetku: odkaz zmizí z obou stran, dokument zůstane
  r = await a.del(`/api/majetek/${asset.id}/doklady/${docId}`);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await doklady(), []);
  assert.deepEqual([doc().links, doc().assets], [[], []], 'v dokumentu nezůstal odkaz na věc');
  assert.equal(doc().deletedAt ?? null, null);

  // znovu přiřadit z Dokumentů: Majetek doklad zase ukáže (dřívější odpojení ho neskryje)
  r = await a.post(`/api/dokumenty/${docId}/majetek`, { assetId: asset.id });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await doklady(), [docId]);
  assert.deepEqual(a.ctx.col('assets').get(asset.id).detachedDocIds ?? [], []);
  assert.deepEqual(doc().links, [{ col: 'assets', id: asset.id }]);

  // neexistující věc
  r = await a.post(`/api/dokumenty/${docId}/majetek`, { assetId: 'neexistuje0000000000000000000000' });
  assert.equal(r.status, 404);
  assert.equal(r.json.field, 'assetId');
});

test('dokumenty.unlink do zavřené části: zapečetí se a po odemčení se odkaz odebere', async t => {
  const a = await app(t);
  const asset = (await a.post('/api/majetek', PRACKA)).json;
  const docId = await addDoc(a, pdf('účtenka 2'), 'uctenka-2.pdf');
  assert.equal((await a.ctx.api.majetek.attach(asset.id, docId)).ok, true);
  assert.deepEqual(a.ctx.col('documents').get(docId).links, [{ col: 'assets', id: asset.id }]);
  assert.deepEqual(await a.ctx.api.majetek.attach('chybi000000000000000000000000000', docId), { ok: false, reason: 'NOT_FOUND' });
  await a.post('/api/lock', { full: false });
  assert.deepEqual(await a.ctx.api.dokumenty.unlink(docId, { col: 'assets', id: asset.id }), { ok: true, pending: true });
  assert.equal((await a.unlock()).status, 200);
  const deadline = Date.now() + 5000;
  while (a.ctx.col('documents').get(docId).links.length && Date.now() < deadline) await new Promise(res => { setTimeout(res, 20); });
  assert.deepEqual(a.ctx.col('documents').get(docId).links, []);
});
