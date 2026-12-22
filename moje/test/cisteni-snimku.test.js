// Čištění smazaného obsahu ze snímků musí přežít zamčení i restart mezi zhuštěním deníku a přepsáním snímků.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../../finterm-terminal/hooks/moje/lib/store.js';
import { createVault } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { LockedError, sleep } from '../../finterm-terminal/hooks/moje/lib/util.js';
import { createTestApp } from './helpers.js';

const SECRET = 'TAJNY-SMAZANY-TEXT';
const SCHEMA = { type: 'object', properties: { text: { type: 'string' } } };
const MOD = { name: 'cisteni-test', init(ctx) { ctx.collection('poz', { comp: 'private', schema: SCHEMA }); } };

const bodies = (vault, file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => {
  const o = JSON.parse(l);
  return JSON.parse(vault.decrypt('private', `store|poz|${o.t}|${o.r}`, o).toString());
});
const leaks = (vault, file) => bodies(vault, file).filter(b => JSON.stringify(b).includes(SECRET)).length;
const waitFor = async (cond, what, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(20); }
  assert.fail(`nedočkal jsem se: ${what}`);
};

/** Aplikace se třemi záznamy a jedním snímkem; A se smaže, C zkrátí (patchMany s erase). */
async function erased(t) {
  const app = await createTestApp({ modules: [MOD] });
  t.after(() => app.close());
  await app.setup();
  const c = app.ctx.col('poz');
  await c.put({ id: 'A', text: SECRET });
  await c.put({ id: 'B', text: 'zůstane' });
  await c.put({ id: 'C', text: `${SECRET} dlouhý` });
  const day = await app.app.backup.snapshot();
  const snap = path.join(app.dir, 'snapshots', day, 'db', 'poz.log');
  assert.equal(leaks(app.ctx.vault, snap), 2, 'snímek před mazáním obsah drží');
  const erase = async () => {
    await c.del('A');
    await c.patchMany([{ id: 'C', fields: { text: 'zkráceno' } }], { erase: true });
  };
  return { app, snap, erase, pending: path.join(app.dir, 'db', 'poz.cistit') };
}

const cleaned = (app, snap) => {
  const byId = Object.fromEntries(bodies(app.ctx.vault, snap).map(b => [b.rec?.id ?? b.id, b.rec?.text ?? null]));
  assert.deepEqual(byId, { A: null, B: 'zůstane', C: 'zkráceno' }, 'snímek drží jen živý obsah');
};

test('UL1-R1: smazat a hned restartovat – snímek po odemčení smazaný ani zkrácený text neobsahuje', async t => {
  const { app, snap, erase, pending } = await erased(t);
  await erase();
  await app.restart();
  assert.equal((await app.unlock()).status, 200);
  await waitFor(() => leaks(app.ctx.vault, snap) === 0, 'vyčištění snímku po restartu');
  cleaned(app, snap);
  await waitFor(() => !fs.existsSync(pending), 'úklid seznamu k vyčištění');
});

test('UL1-R1: zamčení mezi zhuštěním a čištěním snímku – čištění dožene příští odemčení, i po restartu', async t => {
  const { app, snap, erase, pending } = await erased(t);
  await erase();
  const off = app.ctx.on('store:erased', () => { app.ctx.vault.close('private'); });
  await app.app.store.flushErase();
  off();
  await waitFor(() => fs.existsSync(pending), 'uložený seznam k vyčištění', 2_000);
  const raw = fs.readFileSync(pending, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['c', 'n'], 'seznam je zašifrovaný');
  await app.restart();
  assert.equal(fs.existsSync(pending), true, 'bez odemčení seznam zůstává');
  assert.equal((await app.unlock()).status, 200);
  await waitFor(() => leaks(app.ctx.vault, snap) === 0, 'vyčištění snímku po odemčení');
  cleaned(app, snap);
  await waitFor(() => !fs.existsSync(pending), 'úklid seznamu k vyčištění');
});

test('UL1-R1: selhání čištění jednoho snímku seznam nezahodí', async t => {
  const { app, snap, erase, pending } = await erased(t);
  await erase();
  const log = fs.readFileSync(snap);
  fs.rmSync(snap);
  fs.mkdirSync(snap); // čtení složky skončí chybou EISDIR
  await app.app.store.flushErase();
  await waitFor(() => app.logs.some(l => l.includes('čištění snímku')), 'zpráva o neúspěšném čištění');
  await app.app.backup.idle();
  assert.equal(fs.existsSync(pending), true);
  fs.rmdirSync(snap);
  fs.writeFileSync(snap, log);
  app.ctx.vault.close('all');
  assert.equal((await app.unlock()).status, 200);
  await waitFor(() => leaks(app.ctx.vault, snap) === 0, 'vyčištění po odstranění překážky');
  cleaned(app, snap);
});

async function bare(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-cisteni-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const vault = createVault({ dir, kdf: { N: 1 << 14, r: 8, p: 1 } });
  const events = [];
  const make = () => {
    const store = createStore({ vault, dir, eraseDelayMs: 20, emit: (name, data) => { events.push([name, data]); } });
    store.collection('poz', { comp: 'private', schema: SCHEMA });
    return store;
  };
  await vault.create('ukázkové heslo číslo 7');
  const store = make();
  await store.openComp('private');
  t.after(() => store.closeComp('all').then(() => vault.close('all')));
  return { dir, vault, store, make, events, col: store.col('poz'), log: path.join(dir, 'db', 'poz.log'), copy: path.join(dir, 'kopie.log') };
}

test('UL1-R2: čištění před načtením kolekce skončí jako zamčené a živé záznamy v kopii nepřepíše', async t => {
  const b = await bare(t);
  await b.col.put({ id: 'B', text: 'dlouhý text' });
  await b.col.put({ id: 'D', text: 'první' });
  fs.copyFileSync(b.log, b.copy);
  await b.col.patchMany([{ id: 'B', fields: { text: 'krátký' } }], { erase: true });
  await b.col.del('D');
  await b.col.put({ id: 'D', text: 'znovu vložený' });
  await b.store.flushErase();
  const ev = b.events.find(([n]) => n === 'store:erased')[1];
  await b.store.closeComp('private'); // trezor je dál odemčený, kolekce nenačtená (stav mezi unlock a openComp)
  const before = fs.readFileSync(b.copy);
  await assert.rejects(ev.scrub(b.copy), e => e instanceof LockedError);
  assert.deepEqual(fs.readFileSync(b.copy), before, 'kopie se nezměnila');
  await b.store.openComp('private');
  assert.equal(await ev.scrub(b.copy), true);
  assert.deepEqual(bodies(b.vault, b.copy).map(x => [x.op, x.rec?.text]), [['put', 'krátký'], ['put', 'znovu vložený']]);
});

test('UL1-R1: poškozený deník snímky nečistí, jinak by z nich zmizely záznamy, které v něm jen nejdou přečíst', async t => {
  const b = await bare(t);
  await b.col.put({ id: 'B', text: 'dlouhý text' });
  await b.col.put({ id: 'Z', text: 'jiný' });
  await b.col.patchMany([{ id: 'B', fields: { text: 'krátký' } }], { erase: true });
  await b.store.flushErase();
  assert.equal(b.events.filter(([n]) => n === 'store:erased').length, 1);
  await b.store.closeComp('private');
  const rows = fs.readFileSync(b.log, 'utf8').split('\n');
  rows[0] = rows[0].replace(/"c":"..../, '"c":"AAAA');
  fs.writeFileSync(b.log, rows.join('\n'));
  await b.store.openComp('private');
  await sleep(50);
  assert.equal(b.store.warnings().some(w => w.code === 'DAMAGED'), true);
  assert.equal(b.events.filter(([n]) => n === 'store:erased').length, 1, 'čištění se nad poškozeným deníkem nespustí');
});
