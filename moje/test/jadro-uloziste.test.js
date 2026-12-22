// Jádro, úložiště: zhuštění po smazání bez koše, dávkové operace, čtení bez kopie, okamžité uvolnění blobu.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../../finterm-terminal/hooks/moje/lib/store.js';
import { createVault } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { LockedError } from '../../finterm-terminal/hooks/moje/lib/util.js';

const PW = 'ukázkové heslo číslo 7';
const FAST = { N: 1 << 14, r: 8, p: 1 };
const ITEM = { type: 'object', properties: { title: { type: 'string', maxLength: 200 }, n: { type: 'integer' }, blob: { type: ['string', 'null'] }, tags: { type: 'array', items: { type: 'string' } } }, required: ['title'] };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-jadro-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function fresh(t, { eraseDelayMs = 20 } = {}) {
  const dir = tempDir(t);
  const vault = createVault({ dir, kdf: FAST });
  const store = createStore({ vault, dir, eraseDelayMs });
  store.collection('items', { comp: 'ops', schema: ITEM, index: { tags: true } });
  store.collection('bin', { comp: 'private', schema: ITEM, trash: true });
  await vault.create(PW);
  await store.openComp('ops');
  await store.openComp('private');
  t.after(() => store.closeComp('all').then(() => vault.close('all')));
  return { dir, vault, store, items: store.col('items'), bin: store.col('bin') };
}

const lines = (dir, name) => fs.readFileSync(path.join(dir, 'db', `${name}.log`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const sleep = ms => new Promise(r => { setTimeout(r, ms); });
/** Čeká na podmínku, ne pevnou dobu: na zatíženém stroji trvá zhuštění i sekundy. */
const waitFor = async (cond, what, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return; await sleep(20); }
  assert.fail(`nedočkal jsem se: ${what}`);
};

/** Počítá atomické přepisy (rename) deníku kolekce. */
function countRewrites(t, name) {
  const original = fsp.rename;
  const counter = { n: 0 };
  fsp.rename = async (from, to) => {
    if (String(to).endsWith(`${name}.log`)) counter.n++;
    return original(from, to);
  };
  t.after(() => { fsp.rename = original; });
  return counter;
}

test('smazání bez koše: deník se brzy zhustí a smazaný obsah v něm nezůstane', async t => {
  const b = await fresh(t);
  const rec = await b.items.put({ title: 'Tajná poznámka pro Janu Vymyšlenou' });
  await b.items.put({ title: 'zůstává' });
  assert.equal(await b.items.del(rec.id), true);
  await waitFor(() => lines(b.dir, 'items').length === 2, 'zhuštění po smazání');
  const rows = lines(b.dir, 'items');
  const tag = b.vault.tag('ops', `items|${rec.id}`);
  assert.deepEqual(rows.filter(r => r.t === tag).map(r => r.r), [2], 'po smazání zbyla jen značka bez obsahu');
  assert.equal(rows.length, 2);
  for (const row of rows.filter(r => r.t === tag)) {
    const plain = JSON.parse(b.vault.decrypt('ops', `store|items|${row.t}|${row.r}`, row).toString());
    assert.deepEqual(plain, { op: 'del', id: rec.id });
  }
});

test('série mazání = jedno zhuštění, ne přepis deníku po každém záznamu', async t => {
  const b = await fresh(t, { eraseDelayMs: 1_500 });
  const recs = await b.items.putMany(Array.from({ length: 40 }, (_, i) => ({ title: `položka ${i}` })));
  const rewrites = countRewrites(t, 'items');
  for (const r of recs) await b.items.del(r.id);
  assert.equal(rewrites.n, 0, 'během série se nepřepisuje');
  await waitFor(() => lines(b.dir, 'items').length === 40, 'zhuštění po sérii mazání');
  assert.equal(rewrites.n, 1);
});

test('zavření části před zhuštěním: dožene ho příští otevření', async t => {
  const b = await fresh(t, { eraseDelayMs: 60_000 });
  const rec = await b.items.put({ title: 'smazat' });
  await b.items.del(rec.id);
  assert.equal(lines(b.dir, 'items').length, 2);
  await b.store.closeComp('ops');
  await b.store.openComp('ops');
  await waitFor(() => lines(b.dir, 'items').length === 1, 'zhuštění po otevření části');
});

test('delMany: jeden zápis, vrací smazaná ID, chybějící a už smazané přeskočí', async t => {
  const b = await fresh(t);
  const recs = await b.bin.putMany(Array.from({ length: 5 }, (_, i) => ({ title: `v koši ${i}` })));
  const before = lines(b.dir, 'bin').length;
  const ids = recs.map(r => r.id);
  assert.deepEqual(await b.bin.delMany([...ids.slice(0, 3), ids[0], 'neexistuje', 42]), ids.slice(0, 3));
  const rows = lines(b.dir, 'bin');
  assert.equal(rows.length, before + 3);
  assert.equal(b.bin.count(), 2);
  assert.deepEqual(await b.bin.delMany(ids.slice(0, 3)), [], 'už jsou v koši');
  assert.deepEqual(await b.bin.delMany([]), []);
  // obnova a trvalé smazání dávkou
  const restored = await b.bin.restoreMany([ids[0], ids[4], 'neexistuje']);
  assert.deepEqual(restored.map(r => r.id), [ids[0]]);
  assert.equal(restored[0].deletedAt, undefined);
  const rewrites = countRewrites(t, 'bin');
  assert.deepEqual(await b.bin.purgeMany([ids[1], ids[2], ids[3], 'neexistuje']), [ids[1], ids[2], ids[3]]);
  assert.equal(rewrites.n, 1, 'jedno zhuštění pro celou dávku');
  assert.equal(b.bin.list({ deleted: true }).length, 0);
});

test('delMany ve velké kolekci bez koše je rychlé (5 532 záznamů)', async t => {
  const b = await fresh(t);
  const recs = await b.items.putMany(Array.from({ length: 5532 }, (_, i) => ({ title: `výskyt ${i}`, n: i })));
  const started = performance.now();
  const gone = await b.items.delMany(recs.map(r => r.id));
  const ms = performance.now() - started;
  assert.equal(gone.length, 5532);
  assert.ok(ms < 5_000, `${Math.round(ms)} ms`);
  await b.store.flushErase();
  assert.equal(lines(b.dir, 'items').length, 5532, 'jen značky smazání');
});

test('patchMany: jeden zápis, konflikty a chybějící přeskočí, neplatné pole odmítne celou dávku', async t => {
  const b = await fresh(t);
  const recs = await b.items.putMany(Array.from({ length: 4 }, (_, i) => ({ title: `p${i}`, n: i })));
  await b.items.patch(recs[1].id, { n: 10 });
  const before = lines(b.dir, 'items').length;
  const out = await b.items.patchMany([
    { id: recs[0].id, fields: { n: 100 }, rev: 1 },
    { id: recs[1].id, fields: { n: 101 }, rev: 1 },
    { id: recs[2].id, fields: { title: 'nový' } },
    { id: 'neexistuje', fields: { n: 1 } },
  ]);
  assert.deepEqual(out, { applied: [recs[0].id, recs[2].id], conflicts: [recs[1].id, 'neexistuje'] });
  assert.equal(lines(b.dir, 'items').length, before + 2);
  assert.deepEqual([b.items.get(recs[0].id).n, b.items.get(recs[1].id).n, b.items.get(recs[2].id).title], [100, 10, 'nový']);
  assert.equal(b.items.get(recs[0].id).rev, 2);

  await assert.rejects(b.items.patchMany([{ id: recs[3].id, fields: { n: 1 } }, { id: recs[0].id, fields: { n: 'x' } }]), e => e.status === 422 && e.field === '[1].n');
  assert.equal(b.items.get(recs[3].id).n, 3, 'nic se nezapsalo');
  assert.deepEqual(await b.items.patchMany([]), { applied: [], conflicts: [] });

  const many = await b.items.putMany(Array.from({ length: 1500 }, (_, i) => ({ title: `výdaj ${i}`, n: i })));
  const started = performance.now();
  const r = await b.items.patchMany(many.map(x => ({ id: x.id, fields: { tags: ['jidlo'] }, rev: x.rev })));
  assert.equal(r.applied.length, 1500);
  assert.ok(performance.now() - started < 3_000);
  assert.equal(b.items.by('tags', 'jidlo').length, 1500);

  await b.store.closeComp('ops');
  await assert.rejects(b.items.patchMany([{ id: recs[0].id, fields: { n: 1 } }]), e => e instanceof LockedError);
});

test('čtení bez kopie: zmrazený záznam jen ke čtení, výběr polí', async t => {
  const b = await fresh(t);
  const rec = await b.items.put({ title: 'čtení', n: 1, tags: ['a', 'b'] });
  const frozen = b.items.get(rec.id, { clone: false });
  assert.ok(Object.isFrozen(frozen) && Object.isFrozen(frozen.tags));
  assert.throws(() => { frozen.title = 'změna'; }, TypeError);
  assert.throws(() => { frozen.tags.push('c'); }, TypeError);
  assert.equal(b.items.get(rec.id).title, 'čtení');
  assert.ok(!Object.isFrozen(b.items.get(rec.id)), 'výchozí čtení dál vrací kopii');
  assert.ok(Object.isFrozen(b.items.list({ clone: false })[0]));
  assert.ok(Object.isFrozen(b.items.by('tags', 'a', { clone: false })[0]));
  assert.deepEqual(b.items.list({ fields: ['id', 'n'] }), [{ id: rec.id, n: 1 }]);
  assert.deepEqual(b.items.by('tags', 'b', { fields: ['title'] }), [{ title: 'čtení' }]);
  assert.deepEqual(b.items.get(rec.id, { fields: ['tags'] }), { tags: ['a', 'b'] });
  assert.throws(() => b.items.list({ fields: 'id' }), TypeError);
  // úprava po zmrazení vytvoří novou verzi, stará zůstane netknutá
  await b.items.patch(rec.id, { n: 2 });
  assert.equal(frozen.n, 1);
  assert.equal(b.items.get(rec.id).n, 2);
});

test('releaseBlob: smaže hned jen blob bez odkazu', async t => {
  const b = await fresh(t);
  const used = await b.vault.writeBlob('private', Buffer.from('příloha s odkazem'));
  const free = await b.vault.writeBlob('private', Buffer.from('osiřelá příloha'));
  await b.bin.put({ title: 'doklad', blob: used.id });
  assert.equal(await b.store.releaseBlob(used.id), false);
  assert.equal((await b.vault.readBlob(used.id)).toString(), 'příloha s odkazem');
  assert.equal(await b.store.releaseBlob(free.id), true);
  await assert.rejects(b.vault.readBlob(free.id), e => e.status === 404);
  assert.equal(await b.store.releaseBlob(free.id), false, 'už neexistuje');
  assert.equal(await b.store.releaseBlob('../vault.json'), false);
  // zavřená část: nejde ověřit odkazy, nic se nesmaže
  const other = await b.vault.writeBlob('ops', Buffer.from('další'));
  await b.store.closeComp('private');
  assert.equal(await b.store.releaseBlob(other.id), false);
  assert.equal((await b.vault.readBlob(other.id)).toString(), 'další');
});
