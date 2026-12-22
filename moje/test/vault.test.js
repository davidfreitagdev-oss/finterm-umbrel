import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createVault, BLOB_LIMIT } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { HttpError, LockedError } from '../../finterm-terminal/hooks/moje/lib/util.js';

const PW = 'ukázkové heslo číslo 1', PW2 = 'jiné ukázkové heslo 2';
const FAST = { N: 1 << 14, r: 8, p: 1 };
const CHUNK = 65536;
const posix = process.platform !== 'win32';
const code = c => e => { assert.equal(e.code, c); return true; };
const crash = () => Object.assign(new Error('pád'), { code: 'EIO' });

function setup(t, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-vault-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const time = { now: Date.parse('2026-12-21T19:00:00.000Z') }, logs = [];
  const make = () => createVault({ dir, clock: () => time.now, log: m => logs.push(m), kdf: FAST, ...over });
  return { dir, time, logs, make, vault: make(), p: (...a) => path.join(dir, ...a) };
}
async function created(t, over) {
  const s = setup(t, over);
  const { recoveryKey } = await s.vault.create(PW);
  return { ...s, recoveryKey };
}
const inbox = (s, comp) => { try { return fs.readdirSync(s.p('inbox', comp)).sort(); } catch { return []; } };
const editJson = (f, fn) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); fn(j); fs.writeFileSync(f, JSON.stringify(j)); };
const flip = (f, at) => { const b = fs.readFileSync(f); b[at < 0 ? b.length + at : at] ^= 1; fs.writeFileSync(f, b); };

/* ---------- soubor trezoru ---------- */

test('založení: soubor podle specifikace, klíč ani heslo nikde otevřeně', async t => {
  const s = await created(t, { kdf: undefined });
  const text = fs.readFileSync(s.p('vault.json'), 'utf8'), m = JSON.parse(text);
  assert.match(m.vaultId, /^[0-9a-f]{32}$/);
  assert.deepEqual([m.v, m.createdAt, m.kdf.name, m.kdf.N, m.kdf.r, m.kdf.p], [1, '2026-12-21T19:00:00.000Z', 'scrypt', 131072, 8, 1]);
  assert.equal(Buffer.from(m.kdf.salt, 'base64').length, 32);
  assert.deepEqual([Object.keys(m.pub), Object.keys(m.sk), Object.keys(m.wraps)], [['ops', 'private'], ['ops', 'private'], ['password', 'recovery']]);
  assert.match(s.recoveryKey, /^([0-9A-HJKMNP-TV-Z]{4}-){8}[0-9A-HJKMNP-TV-Z]{2}$/);
  assert.ok(!text.includes(PW) && !text.includes(s.recoveryKey) && !s.logs.join().includes(PW));
  assert.deepEqual(s.vault.info(), { exists: true, ops: 'open', private: 'open' });
  if (posix) {
    assert.equal(fs.statSync(s.p('vault.json')).mode & 0o777, 0o600);
    for (const d of ['blobs', 'inbox', 'inbox/ops', 'inbox/private']) assert.equal(fs.statSync(s.p(d)).mode & 0o777, 0o700, d);
  }
  const again = createVault({ dir: s.dir });
  assert.deepEqual(again.info(), { exists: true, ops: 'closed', private: 'closed' });
  await again.unlock({ password: PW });
  assert.deepEqual(again.info(), { exists: true, ops: 'open', private: 'open' });
});

test('podruhé trezor nezaložit, ani když chybí jen hlavní soubor nebo zbyla data', async t => {
  const s = await created(t);
  await assert.rejects(s.vault.create(PW2), code('VAULT_EXISTS'));
  await s.vault.changePassword({ password: PW, next: PW2 });
  fs.rmSync(s.p('vault.json'));
  const v = s.make();
  assert.equal(v.exists(), true);
  await assert.rejects(v.create(PW2), code('VAULT_EXISTS'));
  fs.rmSync(s.p('vault.json.bak'));
  fs.mkdirSync(s.p('db'));
  fs.writeFileSync(s.p('db', 'zaznamy.log'), 'x');
  await assert.rejects(s.make().create(PW2), code('VAULT_ORPHAN'));
});

test('dvě souběžná založení: jen jedno uspěje a jeho klíč platí', async t => {
  const s = setup(t);
  const r = await Promise.allSettled([s.vault.create(PW), s.vault.create(PW2)]);
  assert.deepEqual(r.map(x => x.status), ['fulfilled', 'rejected']);
  await s.make().unlock({ recoveryKey: r[0].value.recoveryKey });
});

test('neexistující trezor', async t => {
  const s = setup(t);
  assert.deepEqual(s.vault.info(), { exists: false, ops: 'closed', private: 'closed' });
  await assert.rejects(s.vault.unlock({ password: PW }), code('NO_VAULT'));
  await assert.rejects(s.vault.seal('ops', 'x', {}), code('NO_VAULT'));
  await assert.rejects(s.vault.writeBlob('ops', Buffer.from('a')), code('NO_VAULT'));
});

test('heslo: špatné, jinak zapsaná diakritika, prázdné', async t => {
  const s = await created(t);
  const v = s.make();
  await assert.rejects(v.unlock({ password: PW2 }), code('BAD_SECRET'));
  await assert.rejects(v.unlock({ password: '' }), code('BAD_SECRET'));
  await assert.rejects(v.unlock({}), TypeError);
  assert.equal(v.info().private, 'closed');
  await v.unlock({ password: PW.normalize('NFD') });
  assert.equal(v.info().private, 'open');
});

test('záchranný klíč toleruje způsob zápisu, překlep se pozná', async t => {
  const s = await created(t);
  await s.make().unlock({ recoveryKey: ` ${s.recoveryKey.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l')} ` });
  await s.make().unlock({ recoveryKey: s.recoveryKey.replace(/-/g, '–') });
  const typo = (s.recoveryKey[0] === 'A' ? 'B' : 'A') + s.recoveryKey.slice(1);
  for (const bad of [typo, s.recoveryKey.slice(0, -1), '', 'U'.repeat(34)]) await assert.rejects(s.make().unlock({ recoveryKey: bad }), code('BAD_SECRET'));
});

test('souběžná odemčení mají každé svůj výsledek a klíče zůstanou platné', async t => {
  const s = await created(t);
  const v = s.make();
  const outcome = p => p.then(() => 'ok', e => e.code);
  const r = await Promise.all([PW, PW2, PW, PW2, PW].map(password => outcome(v.unlock({ password }))));
  assert.deepEqual(r, ['ok', 'BAD_SECRET', 'ok', 'BAD_SECRET', 'ok']);
  const box = v.encrypt('ops', 'a', Buffer.from('x'));
  await v.unlock({ password: PW });
  assert.equal(v.decrypt('ops', 'a', box).toString(), 'x');
});

test('změna hesla a záchranného klíče', async t => {
  const s = await created(t);
  const box = s.vault.encrypt('private', 'a', Buffer.from('ahoj'));
  await assert.rejects(s.vault.changePassword({ password: PW2, next: 'x' }), code('BAD_SECRET'));
  await assert.rejects(s.vault.changePassword({ password: PW }), TypeError);
  await s.vault.changePassword({ password: PW, next: PW2 });
  // vyřazené heslo neotevře ani předchozí verzi souboru
  assert.equal(fs.readFileSync(s.p('vault.json.bak'), 'utf8'), fs.readFileSync(s.p('vault.json'), 'utf8'));
  let v = s.make();
  await assert.rejects(v.unlock({ password: PW }), code('BAD_SECRET'));
  await v.unlock({ password: PW2 });
  assert.equal(v.decrypt('private', 'a', box).toString(), 'ahoj');
  await v.changePassword({ recoveryKey: s.recoveryKey, next: PW });
  const next = await v.newRecoveryKey({ password: PW });
  assert.notEqual(next, s.recoveryKey);
  v = s.make();
  await assert.rejects(v.unlock({ recoveryKey: s.recoveryKey }), code('BAD_SECRET'));
  await v.unlock({ recoveryKey: next });
  assert.equal(v.decrypt('private', 'a', box).toString(), 'ahoj');
});

test('změna hesla nemění, co je otevřené', async t => {
  const s = await created(t);
  s.vault.close('all');
  await s.vault.changePassword({ password: PW, next: PW2 });
  assert.deepEqual(s.vault.info(), { exists: true, ops: 'closed', private: 'closed' });
});

test('pád při změně hesla: platí celé staré heslo', async t => {
  for (const failAt of [1, 2]) {
    const s = await created(t);
    const rename = fsp.rename;
    let n = 0;
    const m = t.mock.method(fsp, 'rename', async (...a) => { if (++n === failAt) throw crash(); return rename(...a); });
    await assert.rejects(s.vault.changePassword({ password: PW, next: PW2 }), /pád/);
    m.mock.restore();
    await s.make().unlock({ password: PW });
    await assert.rejects(s.make().unlock({ password: PW2 }), code('BAD_SECRET'));
  }
});

test('poškozený soubor se odliší od špatného hesla', async t => {
  const breakers = [
    f => fs.writeFileSync(f, fs.readFileSync(f).subarray(0, 200)),
    f => fs.writeFileSync(f, ''),
    f => fs.writeFileSync(f, 'null'),
    f => editJson(f, j => { j.wraps.password.c = `${j.wraps.password.c[0] === 'A' ? 'B' : 'A'}${j.wraps.password.c.slice(1)}`; }),
    f => editJson(f, j => { delete j.sk.private; }),
    f => editJson(f, j => { j.kdf.N = 1000; delete j.sum; }),
    f => editJson(f, j => { j.kdf.N = 2 ** 30; delete j.sum; }),
    f => editJson(f, j => { j.pub.ops = 'xx'; delete j.sum; }),
  ];
  for (const [i, damage] of breakers.entries()) {
    const s = await created(t);
    damage(s.p('vault.json'));
    await assert.rejects(s.make().unlock({ password: PW }), code('VAULT_DAMAGED'), String(i));
    await assert.rejects(s.make().unlock({ password: PW2 }), code('VAULT_DAMAGED'), String(i));
  }
  const s = await created(t);
  editJson(s.p('vault.json'), j => { j.v = 2; });
  await assert.rejects(s.make().unlock({ password: PW }), code('VAULT_VERSION'));
});

test('podvržený veřejný klíč se při odemčení pozná', async t => {
  const s = await created(t);
  const evil = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
  editJson(s.p('vault.json'), j => { j.pub.private = evil; delete j.sum; });
  const v = s.make();
  await assert.rejects(v.unlock({ password: PW }), code('VAULT_DAMAGED'));
  assert.equal(v.info().ops, 'closed');
});

test('poškozený nebo chybějící vault.json se obnoví z předchozí verze', async t => {
  for (const damage of [f => fs.rmSync(f), f => fs.writeFileSync(f, '{')]) {
    const s = await created(t);
    await s.vault.changePassword({ password: PW, next: PW2 });
    damage(s.p('vault.json'));
    // Chybné heslo je chybný pokus i proti předchozí verzi (jinak by se nepočítal do limitu); hláška řekne, proti čemu se ověřovalo.
    await assert.rejects(s.make().unlock({ password: PW }), e => e.code === 'BAD_SECRET' && /předchozí verzi/.test(e.message));
    await s.make().unlock({ password: PW2 });
    assert.equal(fs.readFileSync(s.p('vault.json'), 'utf8'), fs.readFileSync(s.p('vault.json.bak'), 'utf8'));
  }
});

/** Trezor složený jen z kopie předchozí verze, jak ji najde ten, kdo má disk. */
async function openFromBackup(t, s, secret) {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-vault-bak-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  if (!fs.existsSync(s.p('vault.json.bak'))) return 'NO_BACKUP';
  fs.copyFileSync(s.p('vault.json.bak'), path.join(other, 'vault.json'));
  return createVault({ dir: other, kdf: FAST }).unlock(secret).then(() => 'OPEN', e => e.code);
}

test('vyřazené heslo ani záchranný klíč neotevřou předchozí verzi souboru', async t => {
  const s = await created(t);
  await s.vault.changePassword({ password: PW, next: PW2 });
  assert.equal(await openFromBackup(t, s, { password: PW }), 'BAD_SECRET');
  assert.equal(await openFromBackup(t, s, { password: PW2 }), 'OPEN');
  await s.vault.newRecoveryKey({ password: PW2 });
  assert.equal(await openFromBackup(t, s, { recoveryKey: s.recoveryKey }), 'BAD_SECRET');
  await s.vault.changePassword({ recoveryKey: await s.vault.newRecoveryKey({ password: PW2 }), next: PW });
  assert.equal(await openFromBackup(t, s, { password: PW2 }), 'BAD_SECRET');
});

test('přepis předchozí verze selže nebo ho přeruší pád: staré heslo přesto přestane platit', async t => {
  // 3. přejmenování = nová verze místo předchozí; když selže, předchozí verze se smaže
  const s = await created(t);
  const rename = fsp.rename;
  let n = 0;
  const m = t.mock.method(fsp, 'rename', async (...a) => { if (++n === 3) throw crash(); return rename(...a); });
  await s.vault.changePassword({ password: PW, next: PW2 });
  m.mock.restore();
  assert.equal(await openFromBackup(t, s, { password: PW }), 'NO_BACKUP');
  await s.make().unlock({ password: PW2 });

  // pád mezi zápisem nové verze a přepisem předchozí: vyřadí ji nejbližší odemčení
  const p = await created(t);
  const old = fs.readFileSync(p.p('vault.json'), 'utf8');
  await p.vault.changePassword({ password: PW, next: PW2 });
  fs.writeFileSync(p.p('vault.json.bak'), old);
  assert.equal(await openFromBackup(t, p, { password: PW }), 'OPEN');
  await p.make().unlock({ password: PW2 });
  assert.equal(await openFromBackup(t, p, { password: PW }), 'BAD_SECRET');
  assert.equal(fs.readFileSync(p.p('vault.json.bak'), 'utf8'), fs.readFileSync(p.p('vault.json'), 'utf8'));
});

test('zavření části smaže klíče a ohlásí se', async t => {
  const s = await created(t);
  const box = s.vault.encrypt('ops', 'a', Buffer.from('x'));
  const closed = [];
  s.vault.onClose(c => { closed.push(c); assert.equal(s.vault.info()[c], 'closed'); });
  s.vault.onClose(() => { throw new Error('posluchač'); });
  const wiped = [], fill = Buffer.prototype.fill;
  const m = t.mock.method(Buffer.prototype, 'fill', function (...a) { wiped.push([this.length, a[0]]); return fill.apply(this, a); });
  s.vault.close('private');
  m.mock.restore();
  // klíč záznamů, klíč štítků a soukromý klíč zapečetění
  assert.deepEqual(wiped, [[32, 0], [32, 0], [32, 0]]);
  assert.deepEqual(s.vault.info(), { exists: true, ops: 'open', private: 'closed' });
  assert.throws(() => s.vault.encrypt('private', 'a', Buffer.from('x')), LockedError);
  assert.throws(() => s.vault.tag('private', 'a'), LockedError);
  assert.equal(s.vault.decrypt('ops', 'a', box).toString(), 'x');
  s.vault.close('all');
  s.vault.close('all');
  assert.deepEqual(closed, ['private', 'ops']);
  assert.throws(() => s.vault.decrypt('ops', 'a', box), LockedError);
  assert.throws(() => s.vault.close('jina'), TypeError);
});

test('šifra je vázaná na část, účel i trezor', async t => {
  const s = await created(t), other = await created(t);
  const box = s.vault.encrypt('ops', 'store|a|1|1', Buffer.from('x'));
  assert.equal(Buffer.from(box.n, 'base64').length, 12);
  for (const attempt of [
    () => s.vault.decrypt('private', 'store|a|1|1', box),
    () => s.vault.decrypt('ops', 'store|a|1|2', box),
    () => other.vault.decrypt('ops', 'store|a|1|1', box),
    () => s.vault.decrypt('ops', 'store|a|1|1', { n: box.n, c: box.c.slice(4) }),
    () => s.vault.decrypt('ops', 'store|a|1|1', { n: box.n, c: 'AA==' }),
    () => s.vault.decrypt('ops', 'store|a|1|1', null),
  ]) assert.throws(attempt, code('DECRYPT'));
});

test('zbytky přerušených zápisů se při startu uklidí', async t => {
  const s = await created(t);
  const left = `.${'a'.repeat(32)}.tmp`;
  const files = [s.p(`vault.json${left}`), s.p('blobs', `x${left}`), s.p('inbox', 'ops', `1${left}`)];
  for (const f of files) fs.writeFileSync(f, 'x');
  fs.writeFileSync(s.p(`jine${left}`), 'x');
  await s.make().unlock({ password: PW });
  assert.deepEqual(files.map(f => fs.existsSync(f)), [false, false, false]);
  assert.equal(fs.existsSync(s.p(`jine${left}`)), true);
});

/* ---------- schránka ---------- */

test('zapečetění do zavřené části a zpracování v pořadí', async t => {
  const s = await created(t);
  s.vault.close('all');
  const v = s.make();
  s.time.now += 1000;
  await Promise.all(Array.from({ length: 12 }, (_, i) => v.seal('private', 'job', { i, text: 'tajemství' })));
  s.time.now -= 60_000; // posun hodin zpět nesmí změnit pořadí ani po restartu
  const v2 = s.make();
  await v2.seal('private', 'job', { i: 12 });
  const names = inbox(s, 'private');
  assert.equal(names.length, 13);
  assert.equal(await v2.pending('private'), 13);
  for (const n of names) {
    assert.match(n, /^\d+-[0-9a-f]{32}\.json$/);
    assert.ok(!fs.readFileSync(s.p('inbox', 'private', n), 'utf8').includes('tajem'));
  }
  await assert.rejects(v2.drainInbox('private', async () => {}), LockedError);
  await v2.unlock({ password: PW });
  const got = [], times = [];
  const r = await v2.drainInbox('private', async (type, obj, { id, at }) => { got.push([type, obj.i]); times.push(at); assert.match(id, /^[0-9a-f]{32}$/); });
  assert.deepEqual(got, Array.from({ length: 13 }, (_, i) => ['job', i]));
  assert.equal(times.at(-1), s.time.now);
  assert.deepEqual([r.done, r.kept, r.stuck, r.rejected], [13, 0, 0, []]);
  assert.deepEqual(inbox(s, 'private'), []);
});

test('drainInbox: chyba zpracování zastaví, false nechá, neopravitelné se odloží', async t => {
  const s = await created(t);
  for (const i of [1, 2, 3, 4]) await s.vault.seal('ops', 'job', { i });
  const seen = [];
  await assert.rejects(s.vault.drainInbox('ops', async (_, { i }) => {
    seen.push(i);
    if (i === 2) throw Object.assign(new Error('plno'), { code: 'ENOSPC' });
  }), code('ENOSPC'));
  assert.deepEqual(seen, [1, 2]);
  assert.equal(inbox(s, 'ops').length, 3);
  const r = await s.vault.drainInbox('ops', async (_, { i }) => {
    if (i === 2) throw new HttpError(422, 'neplatné', { code: 'INVALID' });
    return i !== 3;
  });
  assert.deepEqual([r.done, r.kept, r.rejected.map(x => x.reason)], [1, 1, ['INVALID']]);
  assert.equal(inbox(s, 'ops').length, 1);
  assert.equal(inbox(s, 'chybne').length, 1);
});

test('nečitelná, přejmenovaná a cizí položka jde do chybných, ostatní projdou', async t => {
  const s = await created(t);
  for (const i of [1, 2, 3, 4]) await s.vault.seal('ops', 'job', { i });
  await s.vault.seal('private', 'job', { i: 9 });
  const names = inbox(s, 'ops'), dir = s.p('inbox', 'ops');
  editJson(path.join(dir, names[0]), j => { j.c = `${j.c[0] === 'A' ? 'B' : 'A'}${j.c.slice(1)}`; });
  fs.writeFileSync(path.join(dir, names[1]), '{"t":');
  // tatáž položka podruhé pod jiným časem
  fs.copyFileSync(path.join(dir, names[2]), path.join(dir, names[2].replace(/^\d+/, d => String(+d + 50_000))));
  const foreign = inbox(s, 'private')[0];
  fs.copyFileSync(s.p('inbox', 'private', foreign), path.join(dir, foreign));
  fs.writeFileSync(path.join(dir, 'poznamka.txt'), 'x');
  const got = [];
  const r = await s.vault.drainInbox('ops', async (_, o) => { got.push(o.i); });
  assert.deepEqual(got, [3, 4]);
  assert.deepEqual(r.rejected.map(x => x.reason), Array(4).fill('UNREADABLE'));
  assert.equal(inbox(s, 'chybne').length, 4);
  assert.deepEqual(inbox(s, 'ops'), ['poznamka.txt']);
});

test('drainInbox: vyhrazený druh ostatní nevidí, změna druhu položky se pozná', async t => {
  const s = await created(t);
  await s.vault.seal('ops', 'store', { i: 1 });
  await s.vault.seal('ops', 'job', { i: 2 });
  const mine = [], other = [];
  await s.vault.drainInbox('ops', async (type, o) => { mine.push([type, o.i]); return false; }, { types: ['store'] });
  await s.vault.drainInbox('ops', async (type, o) => { other.push([type, o.i]); });
  assert.deepEqual([mine, other], [[['store', 1]], [['job', 2]]]);
  assert.equal(inbox(s, 'ops').length, 1);
  editJson(s.p('inbox', 'ops', inbox(s, 'ops')[0]), j => { j.t = 'job'; });
  const r = await s.vault.drainInbox('ops', async () => assert.fail('nemá se předat'));
  assert.equal(r.rejected.length, 1);
});

test('zavření uprostřed zpracování schránky nic neztratí', async t => {
  const s = await created(t);
  for (const i of [1, 2, 3]) await s.vault.seal('private', 'job', { i });
  const got = [];
  await assert.rejects(s.vault.drainInbox('private', async (_, o) => { got.push(o.i); s.vault.close('private'); }), LockedError);
  assert.deepEqual(got, [1]);
  assert.equal(inbox(s, 'private').length, 2);
  await s.vault.unlock({ password: PW });
  await s.vault.drainInbox('private', async (_, o) => { got.push(o.i); });
  assert.deepEqual(got, [1, 2, 3]);
});

/* ---------- bloby ---------- */

test('bloby: velikosti kolem hranice bloku, zápis do zavřené části', async t => {
  const s = await created(t);
  for (const size of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 7]) {
    const data = crypto.randomBytes(size);
    const r = await s.vault.writeBlob('private', data);
    assert.deepEqual([r.size, /^[0-9a-f]{32}$/.test(r.id)], [size, true]);
    assert.ok((await s.vault.readBlob(r.id)).equals(data), String(size));
    const info = await s.vault.blobInfo(r.id);
    assert.deepEqual([info.id, info.comp, info.size], [r.id, 'private', size]);
  }
  s.vault.close('private');
  const { id } = await s.vault.writeBlob('private', Buffer.from('výsledek vyšetření'));
  assert.ok(!fs.readFileSync(s.p('blobs', id)).includes('vyšet'));
  await assert.rejects(s.vault.readBlob(id), LockedError);
  await assert.rejects((async () => { for await (const _ of s.vault.streamBlob(id)); })(), LockedError);
  await s.vault.unlock({ password: PW });
  assert.equal((await s.vault.readBlob(id)).toString(), 'výsledek vyšetření');
  assert.equal((await s.vault.listBlobs()).length, 7);
  assert.equal(await s.vault.deleteBlob(id), true);
  assert.equal(await s.vault.deleteBlob(id), false);
  await assert.rejects(s.vault.readBlob(id), code('NOT_FOUND'));
  for (const bad of ['../vault.json', '', null, 'A'.repeat(32), `${id}/..`]) await assert.rejects(s.vault.readBlob(bad), code('NOT_FOUND'));
  await assert.rejects(s.vault.writeBlob('ops', Buffer.alloc(BLOB_LIMIT + 1)), code('TOO_LARGE'));
  await assert.rejects(s.vault.writeBlob('ops', 'text'), TypeError);
});

test('bloby: useknutí, přehození, záměna a úprava vždy selžou', async t => {
  const s = await created(t);
  const data = crypto.randomBytes(3 * CHUNK + 100);
  const { id } = await s.vault.writeBlob('private', data);
  const { id: id2 } = await s.vault.writeBlob('private', crypto.randomBytes(3 * CHUNK + 100));
  const { id: opsId } = await s.vault.writeBlob('ops', data);
  const f = s.p('blobs', id), good = fs.readFileSync(f), start = 10 + good.readUInt32BE(6), full = CHUNK + 16;
  const second = fs.readFileSync(s.p('blobs', id2)), start2 = 10 + second.readUInt32BE(6);
  const withHeader = (fn, body) => {
    const h = JSON.parse(good.subarray(10, start));
    fn(h);
    const text = Buffer.from(JSON.stringify(h)), length = Buffer.alloc(4);
    length.writeUInt32BE(text.length);
    return Buffer.concat([good.subarray(0, 6), length, text, body]);
  };
  const cutTo = n => withHeader(h => { h.size = n * CHUNK; }, good.subarray(start, start + n * full));
  const chunk = i => good.subarray(start + i * full, start + (i + 1) * full);
  const broken = {
    'useknutý konec': good.subarray(0, good.length - 1),
    'chybí poslední blok': good.subarray(0, start + 3 * full),
    'chybí poslední blok a upravená velikost': cutTo(3),
    'jen první blok a upravená velikost': cutTo(1),
    'přehozené bloky': Buffer.concat([good.subarray(0, start), chunk(1), chunk(0), good.subarray(start + 2 * full)]),
    'blok z jiného blobu': Buffer.concat([good.subarray(0, start), second.subarray(start2, start2 + full), good.subarray(start + full)]),
    'přidaný bajt': Buffer.concat([good, Buffer.from([0])]),
    'jiná část v hlavičce': withHeader(h => { h.comp = 'ops'; }, good.subarray(start)),
    'prázdný soubor': Buffer.alloc(0),
    'jiné magic': Buffer.concat([Buffer.from('MOJB2\n'), good.subarray(6)]),
    'obrovská hlavička': Buffer.concat([good.subarray(0, 6), Buffer.from([255, 255, 255, 255]), good.subarray(10)]),
  };
  for (const [name, bytes] of Object.entries(broken)) {
    fs.writeFileSync(f, bytes);
    await assert.rejects(s.vault.readBlob(id), code('BLOB_DAMAGED'), name);
  }
  for (const at of [start + 5, start + full + 5, good.length - 1]) {
    fs.writeFileSync(f, good);
    flip(f, at);
    await assert.rejects(s.vault.readBlob(id), code('BLOB_DAMAGED'), `bajt ${at}`);
  }
  fs.writeFileSync(f, second);
  await assert.rejects(s.vault.readBlob(id), code('BLOB_DAMAGED'), 'záměna celých blobů');
  fs.copyFileSync(s.p('blobs', opsId), f);
  await assert.rejects(s.vault.readBlob(id), code('BLOB_DAMAGED'), 'blob z jiné části');
  fs.writeFileSync(f, good);
  assert.ok((await s.vault.readBlob(id)).equals(data));
});

test('streamBlob: po částech, po zamčení skončí, předčasný konec zavře soubor', async t => {
  const s = await created(t);
  const data = crypto.randomBytes(5 * CHUNK);
  const { id } = await s.vault.writeBlob('private', data);
  const parts = [];
  for await (const p of s.vault.streamBlob(id)) parts.push(p);
  assert.equal(parts.length, 5);
  assert.ok(Buffer.concat(parts).equals(data));
  for await (const _ of s.vault.streamBlob(id)) break;
  let n = 0;
  await assert.rejects((async () => { for await (const _ of s.vault.streamBlob(id)) if (++n === 2) s.vault.close('private'); })(), LockedError);
  assert.equal(n, 2);
  assert.equal(await s.vault.deleteBlob(id), true);
});

test('pád při zápisu blobu nenechá neúplný soubor', async t => {
  const s = await created(t);
  const m = t.mock.method(fsp, 'rename', async () => { throw crash(); });
  await assert.rejects(s.vault.writeBlob('ops', Buffer.from('a')), /pád/);
  m.mock.restore();
  assert.deepEqual(fs.readdirSync(s.p('blobs')), []);
});
