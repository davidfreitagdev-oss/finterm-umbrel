// Nálezy revize šifrování a úložiště: každý test nejdřív popisuje chybné chování, které už nesmí nastat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackup, tarHeader } from '../../finterm-terminal/hooks/moje/lib/backup.js';
import { createStore } from '../../finterm-terminal/hooks/moje/lib/store.js';
import { createVault, parseMeta } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { ConflictError } from '../../finterm-terminal/hooks/moje/lib/util.js';
import { PASSWORD, createTestApp } from './helpers.js';

const PW = 'ukázkové heslo číslo 1';
const PW2 = 'zelený slon skáče 77';
const FAST = { N: 1 << 14, r: 8, p: 1 };
const NOTE = { type: 'object', properties: { title: { type: 'string' }, blobs: { type: 'array', items: { type: 'string' } } }, required: ['title'] };

function tempDir(t, prefix = 'moje-revize-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** Trezor a úložiště nad složkou; nová instance nad stejnou složkou = restart. */
function boot(dir, logs = []) {
  const clock = () => Date.parse('2026-12-21T19:00:00.000Z');
  const vault = createVault({ dir, clock, log: m => logs.push(m), kdf: FAST });
  const store = createStore({ vault, dir, clock, log: m => logs.push(m), emit: () => {} });
  store.collection('notes', { comp: 'private', schema: NOTE, trash: true });
  store.collection('tasks', { comp: 'ops', schema: NOTE });
  return { dir, vault, store, logs, notes: store.col('notes'), tasks: store.col('tasks') };
}

async function fresh(t) {
  const b = boot(tempDir(t));
  await b.vault.create(PW);
  await b.store.openComp('ops');
  await b.store.openComp('private');
  return b;
}

async function reopen(dir, password = PW) {
  const b = boot(dir);
  await b.vault.unlock({ password });
  b.reports = { ops: await b.store.openComp('ops'), private: await b.store.openComp('private') };
  return b;
}

function backupOf(b, { clock = () => Date.parse('2026-12-21T02:20:00.000Z'), logs = [] } = {}) {
  const ctx = { dataDir: b.dir, clock, log: m => logs.push(m), vault: b.vault, version: '0', route() {}, on() {}, audit: async () => {}, file: x => x };
  return createBackup(ctx, { exclusive: fn => fn() });
}

async function collect(it, parts = []) {
  for (;;) {
    const r = await it.next();
    if (r.done) return Buffer.concat(parts);
    parts.push(r.value);
  }
}

async function restoreInto(t, tar) {
  const b = boot(tempDir(t, 'moje-revize-obnova-'));
  await backupOf(b).restore((async function* () { yield tar; })());
  return b.dir;
}

const sha = buf => createHash('sha256').update(buf).digest('hex');
const pad = buf => Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
/** Záloha s daným obsahem vault.json a správnými součty. */
function tarWith(vaultText) {
  const body = Buffer.from(vaultText);
  const manifest = Buffer.from(JSON.stringify({ v: 1, app: 'finterm-moje', version: '0', createdAt: '2026-12-21T19:00:00.000Z', files: [{ path: 'vault.json', size: body.length, sha256: sha(body) }] }));
  return Buffer.concat([tarHeader('vault.json', body.length, 0), pad(body), tarHeader('manifest.json', manifest.length, 0), pad(manifest), Buffer.alloc(1024)]);
}

// ───────────── trezor: předchozí verze vault.json ─────────────

test('poškozený vault.json: chybné heslo proti předchozí verzi se počítá do limitu pokusů a nic neprozradí', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  assert.equal((await app.post('/api/heslo', { password: PASSWORD, next: PW2 })).status, 200);
  await app.restart();
  fs.writeFileSync(path.join(app.dir, 'vault.json'), '{poškozeno');
  for (let i = 1; i <= 5; i++) {
    const r = await app.unlock(`chybné heslo číslo ${i}`);
    assert.equal(r.status, 403, `pokus ${i}`);
    assert.equal(r.json.code, 'BAD_SECRET');
    assert.match(r.json.error, /předchozí verzi/);
  }
  const blocked = await app.unlock(PW2);
  assert.equal(blocked.status, 429, 'ani správné heslo během čekání neprojde, odpověď nic neprozradí');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app.dir, 'attempts.json'), 'utf8')).fails, 5);
  app.clock.tick(31_000);
  assert.equal((await app.unlock(PW2)).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app.dir, 'attempts.json'), 'utf8')).fails, 0);
});

test('chybný záchranný klíč proti předchozí verzi je také BAD_SECRET', async t => {
  const dir = tempDir(t);
  const v = createVault({ dir, kdf: FAST });
  const { recoveryKey } = await v.create(PW);
  assert.ok(recoveryKey);
  await v.changePassword({ password: PW, next: PW2 });
  fs.rmSync(path.join(dir, 'vault.json'));
  const { recoveryKey: foreign } = await createVault({ dir: tempDir(t), kdf: FAST }).create(PW);
  await assert.rejects(createVault({ dir, kdf: FAST }).changePassword({ recoveryKey: foreign, next: PW }), e => e.code === 'BAD_SECRET' && /předchozí verzi/.test(e.message));
  await createVault({ dir, kdf: FAST }).changePassword({ recoveryKey, next: PW });
});

// ───────────── záloha během přehrání schránky a trvalého smazání ─────────────

test('záloha stahovaná během přehrání schránky obsahuje zapečetěný zápis', async t => {
  const b = await fresh(t);
  await b.tasks.put({ id: 'stary', title: 'starý záznam' });
  b.vault.close('ops');
  await b.tasks.put({ id: 'novy', title: 'zapsáno při zamčení' });
  assert.equal(fs.readdirSync(path.join(b.dir, 'inbox', 'ops')).length, 1);
  const it = backupOf(b).archive()[Symbol.asyncIterator]();
  const parts = [(await it.next()).value]; // deníky jsou zachycené před prvním dílem
  await b.vault.unlock({ password: PW });
  assert.equal((await b.store.openComp('ops')).replayed, 1);
  assert.equal(await b.vault.pending('ops'), 0, 'přehraná položka se už znovu nenabídne');
  const tar = await collect(it, parts);
  assert.deepEqual(fs.readdirSync(path.join(b.dir, 'inbox', 'ops')), [], 'po záloze se smaže');
  const restored = await reopen(await restoreInto(t, tar));
  assert.deepEqual(restored.tasks.list().map(r => r.id).sort(), ['novy', 'stary']);
  assert.deepEqual(restored.reports.ops.warnings, []);
});

test('dvě zálohy přes přehrání schránky a zhuštění: každá obnoví přesně svůj stav', async t => {
  const b = await fresh(t);
  await b.tasks.put({ id: 'x', title: 'první' });
  b.vault.close('ops');
  await b.tasks.patch('x', { title: 'zapečetěná změna' });
  const first = backupOf(b).archive()[Symbol.asyncIterator]();
  const parts = [];
  // první záloha už deníky odeslala a zavřela (jinak na Windows zhuštění nemůže soubor nahradit) a čte schránku
  for (;;) {
    const { value } = await first.next();
    parts.push(value);
    if (value.length === 512 && value.toString('latin1', 0, 6) === 'inbox/') break;
  }
  await b.vault.unlock({ password: PW });
  await b.store.openComp('ops');
  // dost změn na zhuštění: to by smazalo značku o použití položky, která ještě leží ve schránce
  for (let i = 0; i < 250; i++) await b.tasks.put({ id: 'x', title: i === 249 ? 'pozdější změna' : `mezistav ${i}` });
  const second = await collect(backupOf(b).archive()[Symbol.asyncIterator]());
  const early = await collect(first, parts);
  assert.deepEqual(fs.readdirSync(path.join(b.dir, 'inbox', 'ops')), []);
  let restored = await reopen(await restoreInto(t, second));
  assert.deepEqual([restored.tasks.get('x').title, restored.tasks.get('x').rev], ['pozdější změna', 252], 'položka se nepoužije podruhé');
  restored = await reopen(await restoreInto(t, early));
  assert.deepEqual([restored.tasks.get('x').title, restored.tasks.get('x').rev], ['zapečetěná změna', 2]);
});

test('blob trvale smazaný během zálohy v ní zůstane a z disku zmizí až po ní', async t => {
  const b = await fresh(t);
  b.store.blobRefs('notes', r => r.blobs ?? []);
  const id = (await b.vault.writeBlob('private', Buffer.from('obsah dokumentu'))).id;
  await b.notes.put({ id: 'doc', title: 'dokument', blobs: [id] });
  await b.notes.del('doc');
  const it = backupOf(b).archive()[Symbol.asyncIterator]();
  const parts = [(await it.next()).value];
  assert.equal(await b.notes.purge('doc'), true);
  await assert.rejects(b.vault.readBlob(id), e => e.code === 'NOT_FOUND');
  assert.deepEqual((await b.vault.listBlobs()).map(x => x.id), []);
  const tar = await collect(it, parts);
  assert.equal(fs.existsSync(path.join(b.dir, 'blobs', id)), false);
  const restored = await reopen(await restoreInto(t, tar));
  const rec = restored.notes.list(null, { deleted: true })[0];
  assert.equal(rec.id, 'doc');
  assert.equal((await restored.vault.readBlob(rec.blobs[0])).toString(), 'obsah dokumentu');
});

// ───────────── noční snímky a změna hesla ─────────────

async function openSnapshot(t, snapDir, password) {
  const dir = tempDir(t, 'moje-revize-snimek-');
  fs.cpSync(snapDir, dir, { recursive: true });
  try {
    const b = await reopen(dir, password);
    return b.tasks.list().map(r => r.title);
  } catch (e) { return e.code ?? e.message; }
}

test('snímek rozpracovaný během změny hesla dostane novou obálku klíče', async t => {
  const b = await fresh(t);
  await b.tasks.put({ title: 'tajný záznam' });
  const backup = backupOf(b);
  let release, reached;
  const gate = new Promise(r => { release = r; });
  const copying = new Promise(r => { reached = r; });
  const real = fsp.open;
  t.mock.method(fsp, 'open', async (...a) => {
    if (String(a[0]).includes('.tmp-') && String(a[0]).endsWith('.log')) { reached(); await gate; }
    return real(...a);
  });
  const running = backup.snapshot();
  await copying; // vault.json je zkopírovaný, snímek právě kopíruje deník
  await b.vault.changePassword({ password: PW, next: PW2 });
  await backup.rekey();
  release();
  const day = await running;
  t.mock.restoreAll();
  const snap = path.join(b.dir, 'snapshots', day);
  assert.equal(fs.readFileSync(path.join(snap, 'vault.json'), 'utf8'), fs.readFileSync(path.join(b.dir, 'vault.json'), 'utf8'));
  assert.equal(await openSnapshot(t, snap, PW), 'BAD_SECRET');
  assert.deepEqual(await openSnapshot(t, snap, PW2), ['tajný záznam']);
});

test('snímek, který nejde překlíčovat, přijde o obálku vyřazeného hesla', async t => {
  const b = await fresh(t);
  await b.tasks.put({ title: 'tajný záznam' });
  const logs = [];
  const backup = backupOf(b, { logs });
  const day = await backup.snapshot();
  const snap = path.join(b.dir, 'snapshots', day);
  await b.vault.changePassword({ password: PW, next: PW2 });
  const real = fsp.open;
  t.mock.method(fsp, 'open', async (...a) => {
    const p = String(a[0]);
    if (p.startsWith(path.join(b.dir, 'snapshots')) && p.endsWith('.tmp')) throw Object.assign(new Error('plný disk'), { code: 'ENOSPC' });
    return real(...a);
  });
  await backup.rekey();
  t.mock.restoreAll();
  assert.equal(fs.existsSync(path.join(snap, 'vault.json')), false);
  assert.ok(logs.some(m => /nejde překlíčovat ENOSPC/.test(m)), logs.join('\n'));
  assert.equal(await openSnapshot(t, snap, PW), 'NO_VAULT');
  // data snímku dál otevře aktuální vault.json
  fs.copyFileSync(path.join(b.dir, 'vault.json'), path.join(snap, 'vault.json'));
  assert.deepEqual(await openSnapshot(t, snap, PW2), ['tajný záznam']);
});

test('změna hesla přerušená před překlíčováním snímků se dožene při startu', async t => {
  const b = await fresh(t);
  await b.tasks.put({ title: 'tajný záznam' });
  const day = await backupOf(b).snapshot();
  await b.vault.changePassword({ password: PW, next: PW2 }); // pád před ctx.emit('rekey')
  const snap = path.join(b.dir, 'snapshots', day);
  assert.deepEqual(await openSnapshot(t, snap, PW), ['tajný záznam'], 'výchozí stav: snímek otevře staré heslo');
  await backupOf(boot(b.dir)).cleanup();
  assert.equal(await openSnapshot(t, snap, PW), 'BAD_SECRET');
  assert.deepEqual(await openSnapshot(t, snap, PW2), ['tajný záznam']);
});

test('poškozený hlavní vault.json snímky nepřepíše', async t => {
  const b = await fresh(t);
  const day = await backupOf(b).snapshot();
  const before = fs.readFileSync(path.join(b.dir, 'snapshots', day, 'vault.json'), 'utf8');
  fs.writeFileSync(path.join(b.dir, 'vault.json'), '{"v":1,"vaultId":"poškozeno"}');
  await backupOf(b).rekey();
  assert.equal(fs.readFileSync(path.join(b.dir, 'snapshots', day, 'vault.json'), 'utf8'), before);
});

// ───────────── deník ─────────────

test('chyba zavření souboru po zápisu na disk zápis neruší a verze se neopakuje', async t => {
  const b = await fresh(t);
  await b.tasks.put({ id: 'x', title: 'v1' });
  const real = fsp.open;
  let armed = true;
  t.mock.method(fsp, 'open', async (...a) => {
    const fh = await real(...a);
    if (armed && String(a[0]).endsWith('tasks.log')) {
      armed = false;
      const close = fh.close.bind(fh);
      fh.close = async () => { await close(); throw Object.assign(new Error('chyba zavření'), { code: 'EIO' }); };
    }
    return fh;
  });
  const v2 = await b.tasks.put({ id: 'x', title: 'v2' });
  t.mock.restoreAll();
  assert.equal(v2.rev, 2);
  assert.deepEqual([b.tasks.get('x').title, b.tasks.get('x').rev], ['v2', 2]);
  assert.equal((await b.tasks.put({ id: 'x', title: 'v3' })).rev, 3);
  const r = await reopen(b.dir);
  assert.deepEqual([r.tasks.get('x').title, r.tasks.get('x').rev], ['v3', 3]);
  assert.deepEqual(r.reports.ops.warnings, []);
  await r.tasks.put({ id: 'y', title: 'další' });
});

test('poškozený konec posledního řádku není neúplný zápis: deník se neořízne a ohlásí se', async t => {
  for (const flip of [0x01, 0x02, 0x08, 0x20, 0x77]) {
    const b = await fresh(t);
    await b.tasks.put({ id: 'a', title: 'a1' });
    await b.tasks.putMany([{ id: 'b', title: 'b1' }, { id: 'c', title: 'c1' }]);
    await b.tasks.putMany([{ id: 'c', title: 'c2' }, { id: 'd', title: 'd1' }]);
    const file = path.join(b.dir, 'db', 'tasks.log');
    const buf = fs.readFileSync(file);
    buf[buf.length - 1] ^= flip;
    fs.writeFileSync(file, buf);
    const r = await reopen(b.dir);
    assert.deepEqual(r.reports.ops.warnings.map(w => [w.code, w.collection]), [['DAMAGED', 'tasks']], `bajt ^ ${flip}`);
    assert.deepEqual(fs.readFileSync(file), buf, 'deník se nemění');
    assert.deepEqual(r.tasks.list().map(x => `${x.id}:${x.title}@${x.rev}`).sort(), ['a:a1@1', 'b:b1@1', 'c:c2@2', 'd:d1@1']);
    await assert.rejects(r.tasks.put({ id: 'e', title: 'nový' }), e => e.code === 'READONLY');
  }
});

test('useknutý poslední řádek se dál tiše zahodí a chybějící konec řádku doplní', async t => {
  const b = await fresh(t);
  await b.tasks.put({ id: 'a', title: 'a1' });
  await b.tasks.put({ id: 'b', title: 'b1' });
  const file = path.join(b.dir, 'db', 'tasks.log');
  const full = fs.readFileSync(file);
  fs.writeFileSync(file, full.subarray(0, full.length - 1));
  let r = await reopen(b.dir);
  assert.deepEqual([r.reports.ops.warnings, r.tasks.count()], [[], 2]);
  assert.deepEqual(fs.readFileSync(file), full);
  fs.writeFileSync(file, full.subarray(0, full.length - 20));
  r = await reopen(b.dir);
  assert.deepEqual([r.reports.ops.warnings, r.tasks.list().map(x => x.id)], [[], ['a']]);
});

test('zhuštění zachová poslední verzi smazaných záznamů, zastaralá verze dál končí konfliktem', async t => {
  const b = await fresh(t);
  await b.tasks.put({ id: 'stabilni', title: 'v1' });
  for (let i = 0; i < 260; i++) await b.tasks.put({ id: 'pocitadlo', title: `stav ${i}` });
  // smazání bez koše naplánuje vlastní zhuštění; tady se provede hned, aby test nezávisel na čase
  assert.equal(await b.tasks.del('stabilni'), true);
  await b.store.flushErase();
  const rows = fs.readFileSync(path.join(b.dir, 'db', 'tasks.log'), 'utf8').split('\n').slice(0, -1).map(l => JSON.parse(l));
  assert.ok(rows.length < 100, 'deník je zhuštěný');
  assert.deepEqual(rows.filter(l => l.t === b.vault.tag('ops', 'tasks|stabilni')).map(l => l.r), [2]);
  assert.equal((await b.tasks.put({ id: 'stabilni', title: 'znovu' })).rev, 3);
  await assert.rejects(b.tasks.put({ id: 'stabilni', title: 'zastaralá kopie' }, { rev: 1 }), e => e instanceof ConflictError);
  const r = await reopen(b.dir);
  assert.deepEqual(r.reports.ops.warnings, []);
  assert.equal(r.tasks.get('stabilni').rev, 3);
});

test('po trvalém smazání a zhuštění začne stejné ID na další verzi, ne na 1', async t => {
  const b = await fresh(t);
  await b.notes.put({ id: 'doc', title: 'původní' });
  await b.notes.del('doc');
  assert.equal(await b.notes.purge('doc'), true);
  const file = path.join(b.dir, 'db', 'notes.log');
  assert.deepEqual(fs.readFileSync(file, 'utf8').split('\n').slice(0, -1).map(l => JSON.parse(l)).map(l => [l.t, l.r]), [[b.vault.tag('private', 'notes|doc'), 3]]);
  let r = await reopen(b.dir);
  assert.equal((await r.notes.put({ id: 'doc', title: 'nový obsah' })).rev, 4);
  await assert.rejects(r.notes.put({ id: 'doc', title: 'zastaralá kopie' }, { rev: 1 }), e => e instanceof ConflictError);
  r = await reopen(b.dir);
  assert.deepEqual([r.notes.get('doc').title, r.notes.get('doc').rev], ['nový obsah', 4]);
  // otevření naplánovalo zhuštění (značka smazání + nová verze); úklid složky nesmí běžet souběžně s ním
  await r.store.closeComp('all');
});

// ───────────── obnova a parametry scryptu ─────────────

test('parametry scryptu: jen ty, které OpenSSL přijme a nejsou nepřiměřeně drahé', async t => {
  const dir = tempDir(t);
  await createVault({ dir, kdf: FAST }).create(PW);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8'));
  delete meta.sum;
  const withKdf = kdf => JSON.stringify({ ...meta, kdf: { ...meta.kdf, ...kdf } });
  for (const ok of [{ N: 1 << 17, r: 8, p: 1 }, FAST, { N: 1 << 15, r: 1, p: 1 }, { N: 1 << 17, r: 8, p: 4 }]) assert.doesNotThrow(() => parseMeta(withKdf(ok)), JSON.stringify(ok));
  for (const bad of [{ N: 1 << 20, r: 1, p: 1 }, { N: 1 << 16, r: 1, p: 1 }, { N: 1 << 14, r: 127, p: 16 }, { N: 1 << 17, r: 8, p: 5 }, { N: 1 << 18, r: 8, p: 1 }, { N: 1 << 13, r: 8, p: 1 }]) {
    assert.throws(() => parseMeta(withKdf(bad)), e => e.code === 'VAULT_DAMAGED', JSON.stringify(bad));
  }
});

test('obnova odmítne vault.json, který by nešel odemknout, a jde pak zopakovat', async t => {
  const src = await fresh(t);
  await src.tasks.put({ id: 'a', title: 'záznam' });
  const good = fs.readFileSync(path.join(src.dir, 'vault.json'), 'utf8');
  const meta = JSON.parse(good);
  const { sum, sk, pub, ...rest } = meta;
  const variants = {
    'bez sk a pub': JSON.stringify(rest),
    'scrypt N=2^20 r=1': JSON.stringify({ ...rest, sk, pub, kdf: { ...meta.kdf, N: 1 << 20, r: 1 } }),
    'novější verze': JSON.stringify({ ...meta, v: 2 }),
  };
  const target = boot(tempDir(t, 'moje-revize-obnova-'));
  const backup = backupOf(target);
  for (const [name, text] of Object.entries(variants)) {
    await assert.rejects(backup.restore((async function* () { yield tarWith(text); })()), e => e.code === 'BAD_BACKUP', name);
    assert.equal(target.vault.exists(), false, name);
  }
  assert.deepEqual(await backup.restore((async function* () { yield tarWith(good); })()), { ok: true, files: 1 });
  await createVault({ dir: target.dir, kdf: FAST }).unlock({ password: PW });
});
