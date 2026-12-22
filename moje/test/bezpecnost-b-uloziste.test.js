// Bezpečnostní opravy B – úložiště (B2-BEZP-UL-2, UL-3, KB1–KB3): smazaný obsah nezůstane v deníku po selhání
// zhuštění ani ve snímcích, práva souborů na Linuxu a samokontrola provozu. Vymyšlená data, port 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../../finterm-terminal/hooks/moje/lib/store.js';
import { createVault } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { appendDurable, ensureDir, writeFileAtomic } from '../../finterm-terminal/hooks/moje/lib/util.js';
import { createTestApp } from './helpers.js';

const PW = 'ukázkové heslo číslo 7';
const FAST = { N: 1 << 14, r: 8, p: 1 };
const ITEM = { type: 'object', properties: { title: { type: 'string', maxLength: 200 } }, required: ['title'] };
const SECRET = 'RODNE-CISLO-8001011234';
const LINUX = process.platform !== 'win32';
const tick = () => new Promise(r => { setImmediate(r); });
// čeká skutečný čas (setImmediate, ne setTimeout: ten může být v testu falešný); fsync na Windows trvá desítky ms
// mezi pokusy krátká pauza: čtení deníku v těsné smyčce by na Windows drželo soubor otevřený a přejmenování
// při zhuštění by trvale selhávalo s EPERM (tak test B2-UL-3 náhodně selhával)
const until = async (cond, what, ms = 30_000) => { const end = performance.now() + ms; while (performance.now() < end) { if (await cond()) return; await new Promise(r => { setTimeout(r, 20); }); } assert.fail(`nedočkal jsem se: ${what}`); };
const rows = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const plainOf = (vault, comp, col, row) => JSON.parse(vault.decrypt(comp, `store|${col}|${row.t}|${row.r}`, row).toString());
// řádky deníku nesou místo ID záznamu štítek (HMAC klíčem části nad „kolekce|id“)
const tagOf = (vault, id) => vault.tag('ops', `items|${id}`);
const idOf = (vault, row) => { const p = plainOf(vault, 'ops', 'items', row); return p.op === 'put' ? p.rec.id : p.id; };
const holds = (vault, file, id) => rows(file).filter(r => r.t === tagOf(vault, id)).some(r => JSON.stringify(plainOf(vault, 'ops', 'items', r)).includes(SECRET));

async function fresh(t, { eraseDelayMs = 20 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-bezp-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const logs = [], events = [];
  const vault = createVault({ dir, kdf: FAST });
  const store = createStore({ vault, dir, eraseDelayMs, log: m => logs.push(String(m)), emit: (name, data) => { events.push([name, data]); } });
  store.collection('items', { comp: 'ops', schema: ITEM });
  await vault.create(PW);
  await store.openComp('ops');
  t.after(() => store.closeComp('all').then(() => vault.close('all')));
  return { dir, vault, store, logs, events, items: store.col('items'), log: path.join(dir, 'db', 'items.log') };
}

/** fsp.rename na deník kolekce `times`krát selže (plný disk, na Windows EPERM od zálohy); Infinity = do konce testu. */
function failRename(t, name, { code = 'ENOSPC', times = 1 } = {}) {
  const real = fsp.rename;
  let failed = 0;
  fsp.rename = async (from, to) => {
    if (failed < times && String(to).endsWith(`${name}.log`)) { failed++; throw Object.assign(new Error('chyba disku'), { code }); }
    return real(from, to);
  };
  t.after(() => { fsp.rename = real; });
  return () => failed > 0;
}

test('B2-UL-3: po selhání zhuštění se další pokus naplánuje (odstup ERASE_MAX_MS) a smazaný obsah zmizí', async t => {
  const b = await fresh(t);
  const failed = failRename(t, 'items');
  const rec = await b.items.put({ title: SECRET });
  await b.items.put({ title: 'zůstává' });
  await b.items.del(rec.id);
  await until(() => failed() && b.logs.some(l => /zhuštění items ENOSPC/.test(l)), 'selhání zhuštění', 30_000);
  for (let i = 0; i < 50; i++) await tick();
  assert.ok(holds(b.vault, b.log, rec.id), 'po selhání obsah v deníku ještě je');
  // další pokus po ERASE_MAX_MS (10 s) skutečného času
  await until(() => !holds(b.vault, b.log, rec.id), 'zhuštění po dalším pokusu', 40_000);
  assert.deepEqual(rows(b.log).filter(r => r.t === tagOf(b.vault, rec.id)).map(r => plainOf(b.vault, 'ops', 'items', r)), [{ op: 'del', id: rec.id }]);
});

test('B2-UL-3: ukončení serveru (flushErase) zhustí i kolekci, jejíž zhuštění předtím selhalo', async t => {
  const b = await fresh(t);
  const failed = failRename(t, 'items', { code: 'EIO' });
  const rec = await b.items.put({ title: SECRET });
  await b.items.del(rec.id);
  await until(() => failed() && b.logs.some(l => /zhuštění items/.test(l)), 'selhání zhuštění', 30_000);
  for (let i = 0; i < 50; i++) await tick();
  assert.ok(holds(b.vault, b.log, rec.id));
  await b.store.flushErase();
  assert.equal(holds(b.vault, b.log, rec.id), false, 'po flushErase smazaný obsah v deníku není');
  // samokontrola dostala zprávu o selhání a pak o nápravě
  assert.deepEqual(b.events.filter(([n]) => n === 'store:compaction').map(([, d]) => d), [{ collection: 'items', ok: false }, { collection: 'items', ok: true }]);
});

test('B2-UL-2: po zhuštění kolekce store vyšle store:erased a scrub vyčistí kopii deníku (snímek)', async t => {
  const b = await fresh(t);
  const rec = await b.items.put({ title: SECRET });
  const keep = await b.items.put({ title: 'zůstává' });
  const copy = path.join(b.dir, 'kopie.log');
  fs.copyFileSync(b.log, copy);
  await b.items.del(rec.id);
  await until(() => b.events.some(([n]) => n === 'store:erased'), 'událost store:erased');
  const ev = b.events.find(([n]) => n === 'store:erased')[1];
  assert.equal(ev.collection, 'items');
  assert.ok(ev.ids.includes(rec.id));
  assert.equal(await ev.scrub(copy), true);
  assert.equal(holds(b.vault, copy, rec.id), false);
  assert.deepEqual(rows(copy).map(r => [idOf(b.vault, r), plainOf(b.vault, 'ops', 'items', r).op]).sort(), [[keep.id, 'put'], [rec.id, 'del']].sort());
  assert.equal(await ev.scrub(copy), false, 'vyčištěná kopie se znovu nepřepisuje');
});

const MOD = { name: 'tajne-test', init(ctx) { ctx.collection('items', { comp: 'ops', schema: ITEM }); } };

test('B2-UL-2: smazaný obsah zmizí i z nočních snímků, ne až po 7 dnech', async t => {
  const app = await createTestApp({ modules: [MOD] });
  t.after(() => app.close());
  await app.setup();
  const { store, backup, ctx } = app.app;
  const rec = await store.col('items').put({ title: SECRET });
  const day = await backup.snapshot();
  const snap = path.join(ctx.dataDir, 'snapshots', day, 'db', 'items.log');
  assert.ok(holds(ctx.vault, snap, rec.id), 'snímek obsah zachytil');
  await store.col('items').del(rec.id);
  await store.flushErase();
  await until(() => !holds(ctx.vault, snap, rec.id), 'vyčištění snímku');
  assert.deepEqual(rows(snap).filter(r => r.t === tagOf(ctx.vault, rec.id)).map(r => plainOf(ctx.vault, 'ops', 'items', r)), [{ op: 'del', id: rec.id }]);
});

test('KB3: samokontrola GET /api/nastaveni/bezpecnost jen pro přihlášeného, jen ano/ne bez cest', async t => {
  const app = await createTestApp({ modules: [MOD] });
  t.after(() => app.close());
  await app.setup();
  assert.equal((await app.get('/api/nastaveni/bezpecnost', { token: null })).status, 401);
  const r = await app.get('/api/nastaveni/bezpecnost');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json).sort(), ['checkedAt', 'codeReadOnly', 'compactionOk', 'dataDirPrivate', 'filesPrivate', 'notRoot', 'rootReadOnly'].sort());
  for (const [k, v] of Object.entries(r.json)) if (k !== 'checkedAt') assert.ok(v === true || v === false || v === null, `${k}: ${v}`);
  assert.equal(r.json.compactionOk, true);
  assert.ok(!r.text.includes(app.app.ctx.dataDir.replaceAll('\\', '\\\\')) && !r.text.includes(os.tmpdir().replaceAll('\\', '\\\\')), 'bez cest');
  if (LINUX) { assert.equal(r.json.dataDirPrivate, true); assert.equal(r.json.filesPrivate, true); } else assert.equal(r.json.filesPrivate, null);
  // selhávající zhuštění se v samokontrole ukáže (selhává trvale: na pomalém stroji stihne úklid po mazání proběhnout
  // sám ještě před flushErase a jediné selhání by se opakováním hned napravilo)
  const failed = failRename(t, 'items', { times: Infinity });
  const rec = await app.app.store.col('items').put({ title: SECRET });
  await app.app.store.col('items').del(rec.id);
  await app.app.store.flushErase();
  assert.ok(failed());
  assert.equal((await app.get('/api/nastaveni/bezpecnost')).json.compactionOk, false);
});

test('KB2 (Linux): nové soubory 0600 i při umask 0, dřív založená složka se utáhne na 0700', { skip: !LINUX && 'práva POSIX jen na Linuxu' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-prava-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = process.umask(0);
  try {
    await writeFileAtomic(path.join(dir, 'a.json'), '{}');
    await appendDurable(path.join(dir, 'b.log'), 'x\n');
    fs.mkdirSync(path.join(dir, 'stara'), { mode: 0o755 });
    fs.chmodSync(path.join(dir, 'stara'), 0o755);
    await ensureDir(path.join(dir, 'stara'));
    await ensureDir(path.join(dir, 'nova', 'hluboko'));
  } finally { process.umask(old); }
  const mode = p => fs.statSync(path.join(dir, p)).mode & 0o777;
  assert.equal(mode('a.json'), 0o600);
  assert.equal(mode('b.log'), 0o600);
  assert.equal(mode('stara'), 0o700);
  assert.equal(mode('nova'), 0o700);
  assert.equal(mode('nova/hluboko'), 0o700);
});

test('KB2 (Linux): deníky, snímky a bloby mají 0600, jejich složky 0700', { skip: !LINUX && 'práva POSIX jen na Linuxu' }, async t => {
  const app = await createTestApp({ modules: [MOD] });
  t.after(() => app.close());
  await app.setup();
  await app.app.store.col('items').put({ title: 'něco' });
  assert.equal((await app.upload(Buffer.from('obsah přílohy'), { comp: 'ops' })).status < 300, true);
  await app.app.backup.snapshot();
  const bad = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name), m = fs.statSync(p).mode & 0o777; if (m !== (e.isDirectory() ? 0o700 : 0o600)) bad.push(`${path.relative(app.app.ctx.dataDir, p)} ${m.toString(8)}`); if (e.isDirectory()) walk(p); } };
  walk(app.app.ctx.dataDir);
  assert.deepEqual(bad, []);
});
