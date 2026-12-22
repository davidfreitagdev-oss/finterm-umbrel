import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../../finterm-terminal/hooks/moje/lib/store.js';
import { createVault } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { ConflictError, LockedError, sleep } from '../../finterm-terminal/hooks/moje/lib/util.js';

const PW = 'ukázkové heslo číslo 1';
const FAST = { N: 1 << 14, r: 8, p: 1 };
const DAY = 86_400_000;
const code = c => e => { assert.equal(e.code, c, e.stack); return true; };
const NOTE = {
  type: 'object',
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 }, n: { type: ['integer', 'null'] }, tags: { type: 'array', items: { type: 'string' } },
    blobs: { type: 'array', items: { type: 'string', format: 'id' } }, note: { type: ['string', 'null'] },
  },
  required: ['title'],
};

async function setup(t, { open = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const time = { now: Date.parse('2026-12-21T19:00:00.000Z') };
  const s = { dir, time, p: (...a) => path.join(dir, ...a) };
  /** Nová instance nad stejnou složkou = restart serveru. */
  s.boot = (define = define0) => {
    const events = [], logs = [];
    const vault = createVault({ dir, clock: () => time.now, log: m => logs.push(m), kdf: FAST });
    const store = createStore({ vault, dir, clock: () => time.now, log: m => logs.push(m), emit: (name, data) => { events.push([name, data]); } });
    define(store);
    return { vault, store, events, logs, notes: store.col('notes'), tasks: store.col('tasks') };
  };
  const define0 = store => {
    store.collection('notes', { comp: 'private', schema: NOTE, trash: true, index: { n: true, tags: true } });
    store.collection('tasks', { comp: 'ops', schema: NOTE });
  };
  s.reopen = async define => {
    const b = s.boot(define);
    await b.vault.unlock({ password: PW });
    b.reports = { ops: await b.store.openComp('ops'), private: await b.store.openComp('private') };
    return b;
  };
  Object.assign(s, s.boot());
  await s.vault.create(PW);
  if (open) { await s.store.openComp('ops'); await s.store.openComp('private'); }
  return s;
}
const log = (s, name = 'notes') => s.p('db', `${name}.log`);
const lines = (s, name) => fs.readFileSync(log(s, name), 'utf8').split('\n').slice(0, -1);
const inbox = (s, comp) => { try { return fs.readdirSync(s.p('inbox', comp)); } catch { return []; } };
/** Štítek, který v řádku deníku stojí místo ID záznamu. */
const tagOf = (s, name, id) => s.vault.tag(name === 'tasks' ? 'ops' : 'private', `${name}|${id}`);
const failOnce = (t, fn, errno, when = () => true) => {
  const real = fsp[fn];
  let armed = true;
  return t.mock.method(fsp, fn, async (...a) => {
    if (armed && when(...a)) { armed = false; throw Object.assign(new Error('chyba disku'), { code: errno }); }
    return real(...a);
  });
};

/* ---------- základ ---------- */

test('vložení, čtení, náhrada, úprava, výpis', async t => {
  const s = await setup(t);
  const a = await s.notes.put({ title: 'Léky', n: 1 });
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.deepEqual(a, { id: a.id, rev: 1, createdAt: '2026-12-21T19:00:00.000Z', updatedAt: '2026-12-21T19:00:00.000Z', title: 'Léky', n: 1 });
  s.time.now += 1000;
  const b = await s.notes.put({ id: a.id, title: 'Léky 2' }, { rev: 1 });
  assert.deepEqual(b, { id: a.id, rev: 2, createdAt: a.createdAt, updatedAt: '2026-12-21T19:00:01.000Z', title: 'Léky 2' });
  const c = await s.notes.patch(a.id, { n: null, note: undefined });
  assert.deepEqual([c.rev, c.title, c.n, 'note' in c], [3, 'Léky 2', null, false]);
  assert.deepEqual(s.notes.get(a.id), c);
  await s.notes.put({ id: 'stabilni_ID-1', title: 'druhý' });
  assert.deepEqual(s.notes.list().map(r => r.title), ['Léky 2', 'druhý']);
  assert.deepEqual(s.notes.list(r => r.n === null).map(r => r.id), [a.id]);
  assert.equal(s.notes.count(), 2);
  assert.equal(s.notes.get('neni'), null);
  assert.equal(s.store.col('neni'), undefined);
  assert.equal(s.notes.comp, 'private');
  const again = await s.reopen();
  assert.deepEqual(again.notes.list(), s.notes.list());
});

test('na disku je jen šifra ve tvaru podle specifikace', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: 'krevní tlak' });
  const [line] = lines(s);
  assert.deepEqual(Object.keys(JSON.parse(line)), ['t', 'r', 'n', 'c']);
  assert.ok(!line.includes('tlak') && !s.logs.join().includes('tlak'));
  const j = JSON.parse(line);
  assert.match(j.t, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(j.t, tagOf(s, 'notes', 'a'));
  assert.deepEqual(JSON.parse(s.vault.decrypt('private', `store|notes|${j.t}|1`, j)), { op: 'put', rec: s.notes.get('a') });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(log(s)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(s.p('db')).mode & 0o777, 0o700);
  }
});

test('vrácený ani předaný objekt není napojený na paměť', async t => {
  const s = await setup(t);
  const input = { id: 'a', title: 'x', tags: ['1'] };
  const pending = s.notes.put(input);
  input.title = 'změna po volání';
  input.tags.push('2');
  const out = await pending;
  assert.deepEqual([out.title, out.tags], ['x', ['1']]);
  out.tags.push('3');
  s.notes.get('a').tags.push('4');
  s.notes.list()[0].title = 'y';
  assert.deepEqual([s.notes.get('a').title, s.notes.get('a').tags], ['x', ['1']]);
});

test('kontrola schématu a systémová pole', async t => {
  const s = await setup(t);
  const bad = await s.notes.put({ n: 1 }).catch(e => e);
  assert.deepEqual([bad.status, bad.code, bad.field, bad.message], [422, 'INVALID', 'title', 'Pole je povinné']);
  await assert.rejects(s.notes.put({ title: 'x', cizi: 1 }), code('INVALID'));
  await assert.rejects(s.notes.put({ title: 'x', id: '../../etc' }), code('INVALID'));
  await assert.rejects(s.notes.put(null), code('INVALID'));
  assert.equal((await s.notes.putMany([{ title: 'a' }, { title: '' }]).catch(e => e)).field, '[1].title');
  assert.equal(fs.existsSync(log(s)), false);
  const r = await s.notes.put({ id: 'a', title: 'x', rev: 99, createdAt: 'včera', updatedAt: 1, deletedAt: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual([r.rev, r.createdAt, r.deletedAt], [1, '2026-12-21T19:00:00.000Z', undefined]);
  await assert.rejects(s.notes.patch('a', { title: null }), code('INVALID'));
  await assert.rejects(s.notes.patch('neni', { title: 'x' }), code('NOT_FOUND'));
  assert.equal((await s.notes.patch('a', { rev: 50, id: 'b', title: 'y' })).id, 'a');
});

test('nesouhlasící rev je konflikt a nic nezapíše', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' }, { rev: 0 });
  await assert.rejects(s.notes.put({ id: 'a', title: '2' }, { rev: 0 }), ConflictError);
  await assert.rejects(s.notes.put({ id: 'b', title: '2' }, { rev: 1 }), ConflictError);
  const r = await Promise.allSettled([1, 2, 3].map(n => s.notes.put({ id: 'a', title: String(n) }, { rev: 1 })));
  assert.deepEqual(r.map(x => x.status), ['fulfilled', 'rejected', 'rejected']);
  await assert.rejects(s.notes.patch('a', { n: 1 }, { rev: 1 }), ConflictError);
  assert.equal(lines(s).length, 2);
});

test('souběžné zápisy se seřadí a po restartu souhlasí', async t => {
  const s = await setup(t);
  await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 3 ? s.notes.put({ id: `r${i % 7}`, title: String(i) }) : s.notes.putMany([{ title: `m${i}` }, { title: `n${i}` }]))));
  const before = s.notes.list();
  assert.equal(before.length, 47);
  assert.equal(lines(s).length, 80);
  assert.deepEqual((await s.reopen()).notes.list(), before);
});

test('putMany: jeden zápis, opakované ID a prázdný seznam', async t => {
  const s = await setup(t);
  const r = await s.notes.putMany([{ id: 'a', title: '1' }, { id: 'b', title: '2' }, { id: 'a', title: '3' }]);
  assert.deepEqual(r.map(x => [x.id, x.rev, x.title]), [['a', 1, '1'], ['b', 1, '2'], ['a', 2, '3']]);
  assert.deepEqual(await s.notes.putMany([]), []);
  assert.deepEqual((await s.reopen()).notes.list().map(x => x.title), ['3', '2']);
});

test('index', async t => {
  const s = await setup(t);
  await s.notes.putMany([{ id: 'a', title: '1', n: 5, tags: ['x', 'y'] }, { id: 'b', title: '2', n: 5, tags: ['y'] }, { id: 'c', title: '3' }]);
  await s.notes.patch('a', { n: 6 });
  await s.notes.del('b');
  const check = c => {
    assert.deepEqual(c.by('n', 5).map(r => r.id), []);
    assert.deepEqual(c.by('n', 5, { deleted: true }).map(r => r.id), ['b']);
    assert.deepEqual(c.by('n', 6).map(r => r.id), ['a']);
    assert.deepEqual(c.by('tags', 'y').map(r => r.id), ['a']);
    assert.throws(() => c.by('title', '1'), TypeError);
  };
  check(s.notes);
  check((await s.reopen()).notes);
});

test('registrace kolekce', async t => {
  const s = await setup(t);
  for (const name of ['../x', '', 'a|b', 'a/b', '.a', 'a..b', 5]) assert.throws(() => s.store.collection(name, { comp: 'ops', schema: NOTE }), TypeError, String(name));
  assert.throws(() => s.store.collection('Notes', { comp: 'ops', schema: NOTE }), /už existuje/);
  assert.throws(() => s.store.collection('x', { comp: 'jina', schema: NOTE }), TypeError);
  assert.throws(() => s.store.collection('x', { comp: 'ops' }), TypeError);
  const late = s.store.collection('posta.vlakna', { comp: 'ops', schema: NOTE });
  await late.put({ id: 'a', title: 'x' });
  assert.equal(late.get('a').title, 'x');
});

/* ---------- události ---------- */

test('události po zápisu; chyba posluchače zápis neshodí', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' });
  await s.notes.del('a');
  await s.notes.purge('a');
  // store:erased (čištění snímků po zhuštění) patří záloze, tady jde o události změn
  assert.deepEqual(s.events.filter(([n]) => n !== 'store:erased').map(([n, e]) => [n, e.id, e.before?.title ?? null, e.after?.title ?? null, !!e.after?.deletedAt]), [
    ['change:notes', 'a', null, '1', false], ['change:notes', 'a', '1', '1', true], ['change:notes', 'a', '1', null, false],
  ]);
  const { vault } = s;
  for (const emit of [() => { throw new Error('x'); }, async () => { throw new Error('x'); }]) {
    const store = createStore({ vault, dir: fs.mkdtempSync(s.p('jiny-')), emit });
    const c = store.collection('notes', { comp: 'ops', schema: NOTE });
    await store.openComp('ops');
    assert.equal((await c.put({ title: 'x' })).rev, 1);
  }
});

/* ---------- koš ---------- */

test('koš: smazání, obnovení, synchronizace nevrací smazané, trvalé smazání', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: 'tajné' });
  assert.equal(await s.notes.del('a'), true);
  assert.equal(await s.notes.del('a'), false);
  assert.equal(await s.notes.del('neni'), false);
  assert.deepEqual([s.notes.list().length, s.notes.count(), s.notes.list(null, { deleted: true }).length, s.notes.list({ deleted: true }).length], [0, 0, 1, 1]);
  assert.equal(s.notes.get('a').deletedAt, '2026-12-21T19:00:00.000Z');
  assert.ok((await s.notes.put({ id: 'a', title: 'znovu ze zdroje' })).deletedAt);
  const back = await s.notes.restore('a');
  assert.deepEqual([back.rev, back.deletedAt, back.title], [4, undefined, 'znovu ze zdroje']);
  await assert.rejects(s.notes.restore('neni'), code('NOT_FOUND'));
  await s.notes.put({ id: 'b', title: 'zůstane' });
  assert.equal(await s.notes.purge('a'), true);
  assert.equal(await s.notes.purge('a'), false);
  // starší verze smazaného záznamu v souboru nezůstanou, jen značka jeho poslední verze bez obsahu
  assert.deepEqual(lines(s).map(l => JSON.parse(l)).map(l => [l.t, l.r]).sort(), [[tagOf(s, 'notes', 'a'), 5], [tagOf(s, 'notes', 'b'), 1]].sort());
  assert.deepEqual((await s.reopen()).notes.list().map(r => r.id), ['b']);
});

test('kolekce bez koše maže rovnou', async t => {
  const s = await setup(t);
  await s.tasks.put({ id: 'a', title: 'x' });
  assert.equal(await s.tasks.del('a'), true);
  assert.equal(s.tasks.get('a'), null);
  assert.equal((await s.tasks.put({ id: 'a', title: 'y' })).rev, 3); // verze pokračuje, stará úprava neprojde
  assert.deepEqual((await s.reopen()).tasks.list().map(r => [r.rev, r.title]), [[3, 'y']]);
});

test('purgeExpired po 30 dnech a bloby jen bez dalšího odkazu', async t => {
  const s = await setup(t);
  s.store.blobRefs('notes', r => r.blobs ?? []);
  const blob = async text => (await s.vault.writeBlob('private', Buffer.from(text))).id;
  const [only, shared] = [await blob('jen v koši'), await blob('sdílený')];
  await s.notes.put({ id: 'a', title: 'a', blobs: [only, shared] });
  await s.tasks.put({ id: 'b', title: `příloha ${shared}` });
  await s.notes.put({ id: 'c', title: 'c' });
  await s.notes.del('a');
  s.time.now += 20 * DAY;
  await s.notes.del('c');
  assert.equal(await s.store.purgeExpired(), 0);
  s.time.now += 10 * DAY + 1;
  assert.equal(await s.store.purgeExpired(), 1);
  assert.deepEqual(s.notes.list({ deleted: true }).map(r => r.id), ['c']);
  assert.deepEqual((await s.vault.listBlobs()).map(b => b.id), [shared]);
});

test('sweepBlobs smaže jen staré bloby bez odkazu a jen s ověřenými daty', async t => {
  const s = await setup(t);
  const blob = async age => {
    const { id } = await s.vault.writeBlob('ops', Buffer.from('x'));
    const at = new Date(s.time.now - age);
    fs.utimesSync(s.p('blobs', id), at, at);
    return id;
  };
  const [orphan, fresh, used] = [await blob(2 * DAY), await blob(1000), await blob(2 * DAY)];
  await s.notes.put({ title: 'x', blobs: [used] }); // blobRefs záměrně nezaregistrované
  s.vault.close('private');
  assert.equal(await s.store.sweepBlobs(), null);
  await s.vault.unlock({ password: PW });
  await s.store.openComp('private');
  await s.vault.seal('ops', 'job', { result: orphan });
  assert.equal(await s.store.sweepBlobs(), null);
  await s.vault.drainInbox('ops', async () => {});
  fs.writeFileSync(log(s, 'vypnuty-modul'), 'x');
  assert.equal(await s.store.sweepBlobs(), null);
  fs.rmSync(log(s, 'vypnuty-modul'));
  assert.equal(await s.store.sweepBlobs(), 1);
  assert.deepEqual((await s.vault.listBlobs()).map(b => b.id).sort(), [fresh, used].sort());
});

/* ---------- poškození ---------- */

test('neúplný poslední řádek se zahodí a soubor ořízne', async t => {
  const s = await setup(t);
  await s.notes.putMany([{ id: 'a', title: '1' }]);
  await s.notes.put({ id: 'b', title: '2' });
  const good = fs.readFileSync(log(s));
  const last = Buffer.from(lines(s)[1]);
  for (const tail of [last.subarray(0, 1), last.subarray(0, 60), Buffer.alloc(500), last.subarray(0, last.length - 1)]) {
    fs.writeFileSync(log(s), Buffer.concat([good, tail]));
    const b = await s.reopen();
    assert.equal(b.notes.count(), 2);
    assert.deepEqual(b.store.warnings(), []);
    assert.ok(fs.readFileSync(log(s)).equals(good));
    await b.notes.patch('a', { n: 1 });
    assert.deepEqual((await s.reopen()).notes.get('a').n, 1);
    fs.writeFileSync(log(s), good);
  }
  fs.writeFileSync(log(s), good.subarray(0, 40)); // jediný řádek a ještě neúplný
  assert.equal((await s.reopen()).notes.count(), 0);
  assert.equal(fs.statSync(log(s)).size, 0);
});

test('poslední celý řádek bez konce řádku se zachová', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' });
  await s.notes.put({ id: 'b', title: '2' });
  const good = fs.readFileSync(log(s));
  fs.writeFileSync(log(s), good.subarray(0, good.length - 1));
  const b = await s.reopen();
  assert.equal(b.notes.count(), 2);
  assert.ok(fs.readFileSync(log(s)).equals(good));
});

test('nedokončená dávka putMany se zahodí celá', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' });
  const good = fs.readFileSync(log(s));
  await s.notes.putMany([{ id: 'a', title: '2' }, { id: 'b', title: '3' }, { id: 'c', title: '4' }]);
  const full = fs.readFileSync(log(s));
  const ends = [...full.entries()].filter(([, c]) => c === 10).map(([i]) => i + 1);
  for (const cut of [ends[1], ends[1] + 30, ends[2], full.length - 5]) {
    fs.writeFileSync(log(s), full.subarray(0, cut));
    const b = await s.reopen();
    assert.deepEqual(b.notes.list().map(r => [r.id, r.title]), [['a', '1']], String(cut));
    assert.ok(fs.readFileSync(log(s)).equals(good));
    assert.deepEqual(b.store.warnings(), []);
  }
  fs.writeFileSync(log(s), full);
  assert.equal((await s.reopen()).notes.count(), 3);
});

test('poškozený řádek uprostřed: jen pro čtení, varování, soubor beze změny', async t => {
  const s = await setup(t);
  for (const id of ['a', 'b', 'c']) await s.notes.put({ id, title: id });
  await s.notes.put({ id: 'a', title: 'a2' });
  const good = lines(s);
  const swapTag = (l, other) => JSON.stringify({ ...JSON.parse(l), t: JSON.parse(other).t });
  const oldShape = l => { const { t: _, ...rest } = JSON.parse(l); return JSON.stringify({ i: 'b', ...rest }); };
  const cases = {
    'změněná šifra': [good[0], good[1].replace(/"c":"(.)/, (_, c) => `"c":"${c === 'A' ? 'B' : 'A'}`), good[2], good[3]],
    'nesmysl': [good[0], '{"t":', good[2], good[3]],
    'prázdný řádek': [good[0], '', good[1], good[2]],
    'záměna štítku': [good[0], swapTag(good[1], good[2]), swapTag(good[2], good[1]), good[3]],
    'starý tvar řádku s otevřeným ID': [good[0], oldShape(good[1]), good[2], good[3]],
    'změněné rev': [good[0], good[1].replace('"r":1', '"r":2'), good[2], good[3]],
    'přehozené verze': [good[3], good[1], good[2], good[0]],
    'zopakovaný řádek': [...good, good[0]],
    'poškozený řádek a k tomu neúplný konec': [good[0], 'x', good[2], good[3], good[3].slice(0, 20)],
    'poslední řádek celý, ale nečitelný': [good[0], good[1], good[2], good[3].replace(/"n":"..../, '"n":"AAAA')],
  };
  for (const [name, content] of Object.entries(cases)) {
    const text = content.join('\n') + (name.includes('neúplný') ? '' : '\n');
    fs.writeFileSync(log(s), text);
    const b = await s.reopen();
    assert.deepEqual(b.store.warnings().map(w => [w.code, w.comp, w.collection]), [['DAMAGED', 'private', 'notes']], name);
    assert.deepEqual(b.reports.private.warnings.map(w => w.code), ['DAMAGED']);
    assert.ok(b.events.some(([n, w]) => n === 'store:warning' && w.code === 'DAMAGED'), name);
    assert.ok(b.notes.count() >= 1, name);
    for (const attempt of [() => b.notes.put({ title: 'x' }), () => b.notes.patch('a', { n: 1 }), () => b.notes.del('a'), () => b.notes.purge('a')]) await assert.rejects(attempt(), code('READONLY'), name);
    assert.equal(fs.readFileSync(log(s), 'utf8'), text, name);
    assert.equal((await b.tasks.put({ title: 'jiná kolekce funguje' })).rev, 1);
    assert.equal(await b.store.sweepBlobs(), null);
  }
});

test('řádek z jiné kolekce nebo části se nepřijme', async t => {
  const define = store => {
    store.collection('notes', { comp: 'private', schema: NOTE });
    store.collection('other', { comp: 'private', schema: NOTE });
    store.collection('tasks', { comp: 'ops', schema: NOTE });
  };
  const s = await setup(t);
  const b = await s.reopen(define);
  for (const c of ['notes', 'other', 'tasks']) await b.store.col(c).put({ id: 'a', title: c });
  const own = fs.readFileSync(log(s, 'notes'), 'utf8');
  for (const from of ['other', 'tasks']) {
    fs.writeFileSync(log(s, 'notes'), fs.readFileSync(log(s, from)));
    const x = await s.reopen(define);
    assert.deepEqual([x.store.warnings().map(w => w.collection), x.notes.count()], [['notes'], 0], from);
  }
  fs.writeFileSync(log(s, 'notes'), own);
  assert.deepEqual((await s.reopen(define)).store.warnings(), []);
});

test('nečitelný soubor nezablokuje ostatní kolekce a netváří se jako prázdný', async t => {
  const s = await setup(t);
  await s.notes.put({ title: 'x' });
  const read = fsp.readFile;
  const m = t.mock.method(fsp, 'readFile', async (f, ...a) => { if (String(f).endsWith('notes.log')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return read(f, ...a); });
  const b = await s.reopen();
  m.mock.restore();
  assert.throws(() => b.notes.list(), code('UNREADABLE'));
  await assert.rejects(b.notes.put({ title: 'y' }), code('UNREADABLE'));
  assert.deepEqual(b.tasks.list(), []);
  assert.equal((await s.reopen()).notes.count(), 1);
});

/* ---------- chyby zápisu ---------- */

test('plný disk: změna se neprojeví a další zápis projde', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' });
  const m = failOnce(t, 'open', 'ENOSPC', f => String(f).endsWith('.log'));
  await assert.rejects(s.notes.put({ id: 'a', title: '2' }), code('DISK_FULL'));
  m.mock.restore();
  assert.equal(s.notes.get('a').title, '1');
  assert.equal((await s.notes.put({ id: 'a', title: '3' })).rev, 2);
  assert.equal((await s.reopen()).notes.get('a').title, '3');
});

test('když nejde vrátit ani rozepsaný konec, kolekce se zavře pro zápis', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' });
  const open = fsp.open;
  const m = t.mock.method(fsp, 'open', async (...a) => {
    const fh = await open(...a);
    if (String(a[0]).endsWith('.log')) {
      const write = fh.write.bind(fh);
      let n = 0;
      fh.write = async (b, off, len, pos) => { if (n++) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return write(b, off, Math.min(20, len), pos); };
      fh.truncate = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    }
    return fh;
  });
  await assert.rejects(s.notes.put({ id: 'b', title: '2' }), code('EIO'));
  m.mock.restore();
  await assert.rejects(s.notes.put({ id: 'c', title: '3' }), code('READONLY'));
  assert.deepEqual([s.notes.count(), s.store.warnings().map(w => w.code)], [1, ['UNWRITABLE']]);
  const b = await s.reopen(); // po restartu se neúplný konec ořízne
  assert.deepEqual(b.store.warnings(), []);
  assert.equal((await b.notes.put({ id: 'c', title: '3' })).rev, 1);
});

/* ---------- zhuštění ---------- */

async function churn(s, n) { for (let i = 0; i < n; i += 50) await s.notes.putMany(Array.from({ length: 50 }, (_, k) => ({ id: 'a', title: String(i + k) }))); }

test('zhuštění při více než 200 mrtvých řádcích a více než polovině', async t => {
  const s = await setup(t);
  await s.notes.putMany(Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, title: `k${i}` })));
  await churn(s, 200);
  await s.store.closeComp('ops');
  assert.equal(lines(s).length, 210); // 199 mrtvých ještě nestačí
  await churn(s, 50);
  await s.notes.put({ id: 'z', title: 'z' });
  const before = s.notes.list();
  await s.store.closeComp('private');
  assert.ok(lines(s).length <= 12, String(lines(s).length));
  const b = await s.reopen();
  assert.deepEqual(b.notes.list(), before);
  assert.deepEqual(b.store.warnings(), []);
  assert.equal((await b.notes.put({ id: 'a', title: 'dál' })).rev, 251);
});

test('polovina živých záznamů zhuštění odloží', async t => {
  const s = await setup(t);
  await s.notes.putMany(Array.from({ length: 300 }, (_, i) => ({ id: `k${i}`, title: 'x' })));
  await churn(s, 250);
  await s.store.closeComp('private');
  assert.equal(lines(s).length, 550);
});

test('pád při zhuštění: starý deník zůstane celý a zbytek se uklidí', async t => {
  const s = await setup(t);
  const m = failOnce(t, 'rename', 'EIO', (_, to) => String(to).endsWith('notes.log'));
  await churn(s, 250);
  await s.store.closeComp('private');
  m.mock.restore();
  assert.equal(lines(s).length, 250);
  fs.writeFileSync(s.p('db', `notes.log.${'b'.repeat(32)}.tmp`), 'rozepsané');
  const b = await s.reopen();
  assert.equal(fs.existsSync(s.p('db', `notes.log.${'b'.repeat(32)}.tmp`)), false);
  assert.equal(b.notes.get('a').title, '249');
  await b.store.closeComp('private');
  assert.equal(lines(s).length, 1); // dožene se po otevření
});

/* ---------- zamykání ---------- */

test('zavřená část: čtení i mazání odmítne, zápis zapečetí a použije po otevření', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1', n: 1 });
  s.vault.close('private'); // stačí smazat klíč, úložiště data zahodí samo
  for (const read of [() => s.notes.get('a'), () => s.notes.list(), () => s.notes.count(), () => s.notes.by('n', 1)]) assert.throws(read, LockedError);
  for (const f of ['del', 'restore', 'purge']) await assert.rejects(s.notes[f]('a'), LockedError);
  s.time.now += 5000;
  const put = await s.notes.put({ title: 'nové', n: 2 });
  assert.deepEqual([put.rev, put.title, /^[0-9a-f]{32}$/.test(put.id)], [null, 'nové', true]);
  assert.deepEqual(await s.notes.patch('a', { n: 5 }), { id: 'a', rev: null, n: 5 });
  await s.notes.patch('a', { title: 'po patchi' });
  await s.notes.putMany([{ id: 'x', title: 'x1' }, { id: 'x', title: 'x2' }]);
  await assert.rejects(s.notes.put({ n: 1 }), code('INVALID'));
  await assert.rejects(s.notes.patch('a', { n: 'text' }), code('INVALID'));
  assert.equal(inbox(s, 'private').length, 4);
  assert.equal((await s.tasks.put({ title: 'ops běží dál' })).rev, 1);

  s.time.now += DAY;
  s.events.length = 0;
  await s.vault.unlock({ password: PW });
  const r = await s.store.openComp('private');
  assert.deepEqual([r.replayed, r.rejected, r.warnings], [4, 0, []]);
  const a = s.notes.get('a');
  assert.deepEqual([a.rev, a.title, a.n, a.updatedAt], [3, 'po patchi', 5, '2026-12-21T19:00:05.000Z']);
  assert.deepEqual([s.notes.get(put.id).rev, s.notes.get('x').title, s.notes.get('x').rev], [1, 'x2', 2]);
  assert.deepEqual(s.events.map(([n, e]) => [n, e.id]), [['change:notes', put.id], ['change:notes', 'a'], ['change:notes', 'a'], ['change:notes', 'x'], ['change:notes', 'x']]);
  assert.deepEqual(inbox(s, 'private'), []);
  assert.deepEqual((await s.reopen()).notes.list(), s.notes.list());
});

test('zápis hned po startu před prvním odemčením', async t => {
  const s = await setup(t);
  const cold = s.boot();
  await cold.notes.put({ id: 'a', title: 'přišlo za zamčení' });
  await assert.rejects(cold.store.openComp('private'), LockedError);
  await cold.vault.unlock({ password: PW });
  await cold.notes.put({ id: 'a', title: 'odemčeno, ale ještě nenačteno' });
  await Promise.all([cold.store.openComp('private'), cold.store.openComp('private'), cold.notes.put({ id: 'a', title: 'třetí' })]);
  assert.deepEqual([cold.notes.get('a').rev, cold.notes.get('a').title], [3, 'třetí']);
});

test('zavření během zápisu: potvrzený zápis je na disku, čekající se zapečetí', async t => {
  const s = await setup(t);
  const writes = Array.from({ length: 20 }, (_, i) => s.notes.put({ id: `w${i}`, title: String(i) }));
  await writes[2];
  const done = s.store.closeComp('private');
  s.vault.close('private');
  assert.throws(() => s.notes.list(), LockedError);
  const results = await Promise.all(writes);
  await done;
  assert.ok(results.some(r => r.rev === 1) && results.some(r => r.rev === null));
  await s.vault.unlock({ password: PW });
  await s.store.openComp('private');
  assert.deepEqual(s.notes.list().map(r => r.title).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => String(i)));
  assert.ok(s.notes.list().every(r => r.rev === 1));
});

test('zavření během otevírání nenechá data v paměti a nic nepoškodí', async t => {
  const s = await setup(t);
  await s.notes.putMany(Array.from({ length: 1500 }, (_, i) => ({ id: `k${i}`, title: 'x' })));
  const size = fs.statSync(log(s)).size;
  for (const wait of [0, 1, 5]) {
    const b = s.boot();
    await b.vault.unlock({ password: PW });
    const opening = b.store.openComp('private');
    if (wait) await sleep(wait);
    else await Promise.resolve();
    b.vault.close('private');
    await opening.catch(e => assert.ok(e instanceof LockedError));
    assert.throws(() => b.notes.list(), LockedError);
    assert.equal(fs.statSync(log(s)).size, size);
    await b.vault.unlock({ password: PW });
    await b.store.openComp('private');
    assert.deepEqual([b.notes.count(), b.store.warnings()], [1500, []]);
  }
});

test('zavřít a znovu otevřít bez čekání', async t => {
  const s = await setup(t);
  const w = s.notes.put({ id: 'a', title: '1' });
  s.store.closeComp('private');
  await s.store.openComp('private');
  await w;
  assert.equal(s.notes.get('a').title, '1');
  assert.equal(s.notes.count(), 1);
});

/* ---------- schránka: právě jednou ---------- */

async function sealed(t, n) {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: 'start' });
  s.vault.close('private');
  for (let i = 1; i <= n; i++) await (i % 2 ? s.notes.put({ id: 'a', title: `z${i}`, n: i }) : s.notes.patch('a', { n: i }));
  return s;
}

test('pád mezi zápisem a smazáním položky ji nepoužije dvakrát', async t => {
  const s = await sealed(t, 6);
  const b = s.boot();
  await b.vault.unlock({ password: PW });
  let n = 0;
  const unlink = fsp.unlink;
  // Od třetí položky jako by proces zmizel: zápis proběhl, smazání už ne.
  const m = t.mock.method(fsp, 'unlink', async f => { if (String(f).includes('inbox') && ++n >= 3) { b.vault.close('all'); throw Object.assign(new Error('pád'), { code: 'EIO' }); } return unlink(f); });
  await assert.rejects(b.store.openComp('private'), LockedError);
  m.mock.restore();
  assert.equal(inbox(s, 'private').length, 4);
  assert.equal(lines(s).length, 4);
  const c = await s.reopen();
  const a = c.notes.get('a');
  assert.deepEqual([a.rev, a.title, a.n], [7, 'z5', 6]);
  assert.deepEqual([lines(s).length, inbox(s, 'private').length], [7, 0]);
});

test('dokud ve schránce leží použitá položka, deník se nezhustí', async t => {
  const s = await sealed(t, 1);
  await s.vault.unlock({ password: PW });
  const unlink = fsp.unlink;
  const m = t.mock.method(fsp, 'unlink', async f => { if (String(f).includes('inbox')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return unlink(f); });
  await s.store.openComp('private');
  m.mock.restore();
  assert.equal(inbox(s, 'private').length, 1);
  await churn(s, 300);
  await s.store.closeComp('private');
  assert.equal(lines(s).length, 302);
  const b = await s.reopen();
  assert.deepEqual([b.notes.get('a').title, b.notes.get('a').rev], ['299', 302]); // starší zapečetěný zápis novější data nepřepsal
  assert.equal(inbox(s, 'private').length, 0);
  await b.store.closeComp('private');
  assert.equal(lines(s).length, 1);
});

test('plný disk při přehrávání: data jdou číst, položky počkají a pořadí se zachová', async t => {
  const s = await sealed(t, 3);
  await s.vault.unlock({ password: PW });
  const open = fsp.open;
  let full = true;
  const m = t.mock.method(fsp, 'open', async (f, ...a) => { if (full && String(f).endsWith('notes.log')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return open(f, ...a); });
  const r = await s.store.openComp('private');
  assert.deepEqual([r.replayed, r.warnings.map(w => w.code)], [0, ['SEALED_PENDING']]);
  assert.equal(s.notes.get('a').title, 'start');
  await assert.rejects(s.notes.patch('a', { n: 99 }), code('DISK_FULL'));
  full = false;
  const a = await s.notes.patch('a', { n: 99 });
  m.mock.restore();
  assert.deepEqual([a.rev, a.title, a.n], [5, 'z3', 99]);
  assert.deepEqual(s.store.warnings(), []);
  assert.deepEqual((await s.reopen()).notes.get('a'), a);
});

test('konflikt a neplatná změna ze schránky se odloží stranou s varováním', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' });
  s.vault.close('private');
  await s.notes.put({ id: 'a', title: '2' }, { rev: 1 });
  await s.notes.put({ id: 'a', title: '3' }, { rev: 1 });
  await s.notes.patch('neni', { n: 1 });
  await s.vault.seal('private', 'store', { nesmysl: true });
  await s.vault.seal('private', 'store', { col: 'notes', op: 'put', items: [{ id: 'b', fields: { title: 5 } }] });
  await s.notes.put({ id: 'c', title: '4' });
  await s.vault.unlock({ password: PW });
  const r = await s.store.openComp('private');
  assert.deepEqual([r.replayed, r.rejected, r.warnings.map(w => [w.code, w.count])], [2, 4, [['SEALED_REJECTED', 4]]]);
  assert.deepEqual(s.notes.list().map(x => x.title), ['2', '4']);
  assert.equal(inbox(s, 'chybne').length, 4);
  assert.deepEqual(s.events.filter(([n]) => n === 'store:warning').map(([, w]) => w.code), ['SEALED_REJECTED']);
});

test('zápis do poškozené, vypnuté nebo cizí kolekce ve schránce počká, cizí druhy zůstanou', async t => {
  const s = await setup(t);
  await s.notes.put({ id: 'a', title: '1' });
  await s.notes.put({ id: 'b', title: '2' });
  const good = fs.readFileSync(log(s));
  s.vault.close('private');
  await s.notes.patch('a', { n: 7 });
  await s.vault.seal('private', 'job', { handler: 'x' });
  fs.writeFileSync(log(s), Buffer.concat([Buffer.from('x\n'), good]));
  await s.reopen();
  assert.equal(inbox(s, 'private').length, 2);
  await s.reopen(store => { store.collection('notes2', { comp: 'private', schema: NOTE }); store.collection('notes', { comp: 'ops', schema: NOTE }); });
  assert.equal(inbox(s, 'private').length, 2);
  fs.writeFileSync(log(s), good);
  const b = await s.reopen();
  assert.equal(b.notes.get('a').n, 7);
  assert.equal(inbox(s, 'private').length, 1);
  const jobs = [];
  await b.vault.drainInbox('private', async (type, o) => { jobs.push([type, o.handler]); });
  assert.deepEqual(jobs, [['job', 'x']]);
});

/* ---------- skutečné ukončení procesu ---------- */

const CHILD = `
const [vaultUrl, storeUrl, dir, mode] = process.argv.slice(1);
const { createVault } = await import(vaultUrl);
const { createStore } = await import(storeUrl);
const vault = createVault({ dir });
const store = createStore({ vault, dir });
const c = store.collection('notes', { comp: 'private', schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } });
await vault.unlock({ password: ${JSON.stringify(PW)} });
process.stdout.write('ready\\n');
await store.openComp('private');
process.stdout.write('open\\n');
if (mode === 'write') for (let i = 0; ; i++) {
  if (i % 5) await c.put({ id: 'k' + (i % 40), title: String(i) }); else await c.putMany([{ id: 'm', title: String(i) }, { id: 'n', title: String(i) }]);
  process.stdout.write('ok ' + i + '\\n');
}
`;
const lib = f => new URL(`../../finterm-terminal/hooks/moje/lib/${f}.js`, import.meta.url).href;
const child = (dir, mode) => {
  const p = spawn(process.execPath, ['--input-type=module', '-e', CHILD, lib('vault'), lib('store'), dir, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
  const c = { p, out: '', done: new Promise(r => { p.once('close', r); }) };
  p.stdout.on('data', d => { c.out += d; });
  c.until = async re => { while (!re.test(c.out)) { assert.equal(p.exitCode, null, c.out); await sleep(2); } };
  return c;
};
const defineSmall = store => store.collection('notes', { comp: 'private', schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } });

test('zabití procesu při zápisu: potvrzené zápisy přežijí a deník je zdravý', async t => {
  const s = await setup(t, { open: false });
  s.vault.close('all');
  let last = -1;
  for (let round = 0; round < 3; round++) {
    const c = child(s.dir, 'write');
    await c.until(/ok 3\d\d\n/);
    c.p.kill('SIGKILL');
    await c.done;
    last = Number(c.out.trim().split('\n').filter(l => /^ok \d+$/.test(l)).at(-1).slice(3));
    const b = await s.reopen(defineSmall);
    assert.deepEqual(b.store.warnings(), []);
    const at = id => Number(b.notes.get(id).title);
    for (let i = Math.max(0, last - 30); i <= last; i++) if (i % 5) assert.ok(at(`k${i % 40}`) >= i, `zápis ${i}`);
    assert.equal(at('m'), at('n'));
    assert.ok(at('m') >= last - (last % 5));
    await b.store.closeComp('all');
    b.vault.close('all');
  }
});

test('zabití procesu při přehrávání schránky: každá položka právě jednou', async t => {
  const s = await setup(t, { open: false });
  s.vault.close('all');
  const N = 200;
  for (let i = 1; i <= N; i++) await s.notes.put({ id: 'a', title: String(i) });
  let kills = 0;
  for (const wait of [15, 40, 25, 60, 30]) {
    const c = child(s.dir, 'open');
    await c.until(/ready/);
    await sleep(wait);
    c.p.kill('SIGKILL');
    await c.done;
    if (inbox(s, 'private').length && !c.out.includes('open')) kills++;
  }
  const b = await s.reopen(defineSmall);
  assert.deepEqual([b.notes.get('a').rev, b.notes.get('a').title, b.store.warnings()], [N, String(N), []]);
  assert.deepEqual([inbox(s, 'private').length, inbox(s, 'chybne').length], [0, 0]);
  t.diagnostic(`přerušení uprostřed: ${kills}`);
});
