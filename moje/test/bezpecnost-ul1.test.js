// UL-1: ID záznamů (kódy programů prevence, dny, kategorie) nesmí v deníku, snímcích ani v záloze stát otevřeně.
// Řádek deníku nese místo ID štítek = HMAC klíčem části nad „kolekce|id“; skutečné ID je jen v zašifrovaném těle.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../../finterm-terminal/hooks/moje/lib/store.js';
import { createVault } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { LockedError, sleep } from '../../finterm-terminal/hooks/moje/lib/util.js';
import { START, createTestApp } from './helpers.js';

const PW = 'ukázkové heslo číslo 1';
const FAST = { N: 1 << 14, r: 8, p: 1 };
const DAY = 86_400_000;
const TAG_RE = /^[A-Za-z0-9_-]{32}$/;
const BYTES = { 'Content-Type': 'application/octet-stream' };
// vymyšlená data: kód programu prevence (prozrazuje pohlaví a věk), den jako ID, smazaný záznam
const NEEDLES = ['PROSTATA', '2025-03-14', 'DEMENCE'];

const PREV = { type: 'object', properties: { code: { type: 'string' }, lastDone: { type: ['string', 'null'] }, note: { type: ['string', 'null'] } }, required: ['code'] };
const DAYS = { type: 'object', properties: { day: { type: 'string' }, v: { type: 'integer' } }, required: ['day'] };
const MOD = {
  name: 'ul1-test',
  init(ctx) {
    ctx.collection('prevention', { comp: 'private', schema: PREV });
    ctx.collection('hrDay', { comp: 'ops', schema: DAYS });
  },
};

const rowsOf = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const waitFor = async (cond, what, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(20); }
  assert.fail(`nedočkal jsem se: ${what}`);
};

/** Všechny výskyty hledaných řetězců v obsahu i názvech souborů pod složkou → [[cesta, řetězec]]. */
function plainHits(dir, needles = NEEDLES) {
  const hits = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(dir, p);
      for (const n of needles) if (rel.includes(n)) hits.push([rel, n]);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const buf = fs.readFileSync(p);
        for (const n of needles) if (buf.includes(Buffer.from(n))) hits.push([rel, n]);
      }
    }
  };
  walk(dir);
  return hits;
}
const bufferHits = (buf, needles = NEEDLES) => needles.filter(n => buf.includes(Buffer.from(n)));

/** Aplikace s daty: zápis, smazání, zapečetěný zápis při zamčení, zhuštění, noční snímky. */
async function filled(t) {
  const app = await createTestApp({ modules: [MOD] });
  t.after(() => app.close());
  await app.setup();
  const prev = app.ctx.col('prevention'), days = app.ctx.col('hrDay');
  await prev.put({ id: 'PROSTATA', code: 'PROSTATA', lastDone: '2024-05-02', note: 'vymyšlený záznam' });
  await prev.put({ id: 'DEMENCE', code: 'DEMENCE', lastDone: null, note: 'záznam, který se smaže' });
  await days.put({ id: '2025-03-14', day: '2025-03-14', v: 61 });
  const stages = { 'po zápisu': plainHits(app.dir) };

  // noční snímek ještě se smazaným záznamem
  const day1 = await app.app.backup.snapshot();
  const snap1 = path.join(app.dir, 'snapshots', day1, 'db', 'prevention.log');
  stages['po prvním snímku'] = plainHits(app.dir);

  app.clock.set(START + DAY);
  await prev.del('DEMENCE');
  await prev.patch('PROSTATA', { note: 'druhá verze' });

  // zapečetěný zápis do schránky zamčené části
  app.ctx.vault.close('private');
  await sleep(30);
  await prev.patch('PROSTATA', { lastDone: '2025-01-10' });
  assert.equal(fs.readdirSync(path.join(app.dir, 'inbox', 'private')).filter(n => n.endsWith('.json')).length, 1, 'zápis čeká ve schránce');
  stages['se zapečetěným zápisem'] = plainHits(app.dir);
  assert.equal((await app.unlock()).status, 200);
  await waitFor(() => { try { return prev.get('PROSTATA')?.lastDone === '2025-01-10'; } catch { return false; } }, 'přehrání schránky');

  // zhuštění po smazání bez koše; událost store:erased vyčistí i první snímek
  const before = fs.readFileSync(snap1);
  await app.app.store.flushErase();
  await waitFor(() => !fs.readFileSync(snap1).equals(before), 'vyčištění snímku');
  stages['po zhuštění'] = plainHits(app.dir);
  await app.app.backup.snapshot();
  stages['po druhém snímku'] = plainHits(app.dir);

  await app.sudo();
  const download = await app.get('/api/zaloha');
  assert.equal(download.status, 200, download.text.slice(0, 200));
  stages['po stažení zálohy'] = plainHits(app.dir);
  return { app, prev, days, stages, backup: download.body };
}

const dataOf = app => ({
  prevention: app.ctx.col('prevention').list().sort((a, b) => (a.id < b.id ? -1 : 1)),
  hrDay: app.ctx.col('hrDay').list(),
});

test('UL-1a: kód prevence, den ani smazané ID nejsou otevřeně v žádném souboru datové složky ani ve stažené záloze', async t => {
  const { app, stages, backup } = await filled(t);
  for (const [stage, hits] of Object.entries(stages)) assert.deepEqual(hits, [], `${stage}: ID v otevřené podobě`);
  assert.deepEqual(bufferHits(backup), [], 'stažená záloha (.mojezaloha) obsahuje ID v otevřené podobě');
  assert.deepEqual(NEEDLES.filter(n => app.logs.some(l => l.includes(n))), [], 'ID v logu');
  // kontrola, že data opravdu existují a smazaný záznam je pryč
  assert.equal(app.ctx.col('prevention').get('PROSTATA').lastDone, '2025-01-10');
  assert.equal(app.ctx.col('prevention').get('DEMENCE'), null);
  assert.equal(app.ctx.col('hrDay').get('2025-03-14').v, 61);
  // řádky deníku mají místo ID štítek
  for (const r of rowsOf(path.join(app.dir, 'db', 'prevention.log'))) {
    assert.deepEqual(Object.keys(r), ['t', 'r', 'n', 'c']);
    assert.match(r.t, TAG_RE);
  }
});

/* ---------- úložiště bez aplikace ---------- */

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-ul1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function boot(dir) {
  const vault = createVault({ dir, kdf: FAST, log: () => {} });
  const store = createStore({ vault, dir, log: () => {}, emit: () => {} });
  store.collection('prevention', { comp: 'private', schema: PREV });
  store.collection('other', { comp: 'private', schema: PREV });
  store.collection('hrDay', { comp: 'ops', schema: DAYS });
  return { dir, vault, store, prev: store.col('prevention'), other: store.col('other'), days: store.col('hrDay'), file: name => path.join(dir, 'db', `${name}.log`) };
}

async function fresh(t) {
  const b = boot(tempDir(t));
  await b.vault.create(PW);
  await b.store.openComp('ops');
  await b.store.openComp('private');
  t.after(() => b.store.closeComp('all').then(() => b.vault.close('all')));
  return b;
}

async function reopen(dir) {
  const b = boot(dir);
  await b.vault.unlock({ password: PW });
  b.reports = { ops: await b.store.openComp('ops'), private: await b.store.openComp('private') };
  return b;
}

test('UL-1b: stejné ID ve dvou trezorech (i ve dvou kolekcích) dá různé štítky; zamčená část štítek nespočítá', async t => {
  const a = await fresh(t), b = await fresh(t);
  for (const s of [a, b]) {
    await s.prev.put({ id: 'PROSTATA', code: 'PROSTATA' });
    await s.other.put({ id: 'PROSTATA', code: 'PROSTATA' });
  }
  const [la] = rowsOf(a.file('prevention')), [lb] = rowsOf(b.file('prevention')), [lo] = rowsOf(a.file('other'));
  for (const l of [la, lb, lo]) {
    assert.match(String(l.t), TAG_RE, 'řádek nese štítek místo ID');
    assert.equal('i' in l, false, 'v řádku není otevřené ID');
  }
  assert.notEqual(la.t, lb.t, 'stejné ID ve dvou trezorech má různé štítky');
  assert.notEqual(la.t, lo.t, 'stejné ID ve dvou kolekcích má různé štítky');
  assert.equal(la.t, a.vault.tag('private', 'prevention|PROSTATA'));
  assert.equal(lb.t, b.vault.tag('private', 'prevention|PROSTATA'));
  assert.notEqual(a.vault.tag('ops', 'prevention|PROSTATA'), la.t, 'každá část má vlastní klíč štítků');
  // štítek je stálý: nové otevření téhož trezoru dá stejný
  const again = await reopen(a.dir);
  t.after(() => again.store.closeComp('all').then(() => again.vault.close('all')));
  assert.equal(again.vault.tag('private', 'prevention|PROSTATA'), la.t);
  assert.equal(again.prev.get('PROSTATA').code, 'PROSTATA');
  a.vault.close('private');
  assert.throws(() => a.vault.tag('private', 'prevention|PROSTATA'), LockedError);
});

test('UL-1c: přesun řádku do jiné kolekce, změna štítku, prohození štítků i nesouhlas štítku s ID v těle = poškozená kolekce jen pro čtení', async t => {
  const b = await fresh(t);
  await b.prev.put({ id: 'PROSTATA', code: 'PROSTATA' });
  await b.prev.put({ id: 'HPV', code: 'HPV' });
  await b.other.put({ id: 'jiny', code: 'X' });
  const good = { prevention: fs.readFileSync(b.file('prevention'), 'utf8'), other: fs.readFileSync(b.file('other'), 'utf8') };
  const [p1, p2] = good.prevention.split('\n').filter(Boolean);
  for (const l of [p1, p2]) assert.match(String(JSON.parse(l).t), TAG_RE, 'řádek nese štítek');
  const withTag = (l, t2) => JSON.stringify({ ...JSON.parse(l), t: t2 });
  // řádek se správným šifrováním (vlastní klíč), jehož štítek patří jinému ID než to v těle
  const forged = (() => {
    const t2 = b.vault.tag('private', 'prevention|PROSTATA');
    const body = { op: 'put', rec: { id: 'HPV', rev: 1, createdAt: '2026-12-21T09:00:00.000Z', updatedAt: '2026-12-21T09:00:00.000Z', code: 'HPV' } };
    const { n, c } = b.vault.encrypt('private', `store|prevention|${t2}|1`, Buffer.from(JSON.stringify(body)));
    return JSON.stringify({ t: t2, r: 1, n, c });
  })();
  // starý tvar řádku s otevřeným ID, platně zašifrovaný
  const oldShape = (() => {
    const body = { op: 'put', rec: { id: 'PROSTATA', rev: 1, createdAt: '2026-12-21T09:00:00.000Z', updatedAt: '2026-12-21T09:00:00.000Z', code: 'PROSTATA' } };
    const { n, c } = b.vault.encrypt('private', 'store|prevention|PROSTATA|1', Buffer.from(JSON.stringify(body)));
    return JSON.stringify({ i: 'PROSTATA', r: 1, n, c });
  })();
  const cases = {
    'přesun řádku do jiné kolekce': { other: `${good.other}${p1}\n` },
    'změněný štítek': { prevention: `${withTag(p1, b.vault.tag('private', 'prevention|DEMENCE'))}\n${p2}\n` },
    'prohozené štítky dvou řádků': { prevention: `${withTag(p1, JSON.parse(p2).t)}\n${withTag(p2, JSON.parse(p1).t)}\n` },
    'štítek nepatří ID v těle': { prevention: `${p1}\n${forged}\n` },
    'starý tvar řádku s otevřeným ID': { prevention: `${oldShape}\n${p2}\n` },
  };
  await b.store.closeComp('all');
  for (const [name, files] of Object.entries(cases)) {
    for (const col of ['prevention', 'other']) fs.writeFileSync(b.file(col), files[col] ?? good[col]);
    const [col] = Object.keys(files);
    const r = await reopen(b.dir);
    assert.deepEqual(r.store.warnings().map(w => [w.code, w.comp, w.collection]), [['DAMAGED', 'private', col]], name);
    await assert.rejects(r.store.col(col).put({ code: 'nový' }), e => e.code === 'READONLY', name);
    assert.equal(fs.readFileSync(b.file(col), 'utf8'), files[col], `${name}: soubor beze změny`);
    // ostatní kolekce dál fungují
    assert.equal((await r.days.put({ day: '2026-12-21' })).rev, 1, name);
    await r.store.closeComp('all');
    r.vault.close('all');
  }
});

test('UL-1d: obnova ze zálohy i nové otevření dají stejná data a štítky dál sedí', async t => {
  const { app, backup } = await filled(t);
  const want = dataOf(app);
  assert.equal(want.prevention.length, 1);

  const restored = await createTestApp({ modules: [MOD] });
  t.after(() => restored.close());
  const r = await restored.request('POST', '/api/obnova', { body: backup, headers: BYTES, token: null });
  assert.equal(r.status, 200, r.text);
  assert.equal((await restored.unlock()).status, 200);
  await waitFor(() => { try { return restored.ctx.col('prevention').count() === 1; } catch { return false; } }, 'otevření obnovených dat');
  assert.deepEqual(dataOf(restored), want);
  assert.deepEqual(restored.app.store.warnings(), []);
  // každý řádek obnovených deníků nese štítek ID ze svého těla (klíč štítků se obnovou nemění)
  for (const [col, comp] of [['prevention', 'private'], ['hrDay', 'ops']]) {
    for (const row of rowsOf(path.join(restored.dir, 'db', `${col}.log`))) {
      assert.match(String(row.t), TAG_RE, `${col}: řádek nese štítek`);
      const body = JSON.parse(restored.ctx.vault.decrypt(comp, `store|${col}|${row.t}|${row.r}`, row).toString());
      assert.equal(row.t, restored.ctx.vault.tag(comp, `${col}|${body.op === 'put' ? body.rec.id : body.id}`), col);
    }
  }
  assert.deepEqual(plainHits(restored.dir), [], 'obnovená složka bez otevřených ID');
  // smazaný záznam si drží verzi i po obnově: nové vložení stejného ID pokračuje, nezačne od 1
  assert.equal((await restored.ctx.col('prevention').put({ id: 'DEMENCE', code: 'DEMENCE' })).rev, 3);

  // nové otevření původní aplikace
  await app.restart();
  assert.equal((await app.unlock()).status, 200);
  await waitFor(() => { try { return app.ctx.col('prevention').count() === 1; } catch { return false; } }, 'otevření po restartu');
  assert.deepEqual(dataOf(app), want);
  assert.deepEqual(app.app.store.warnings(), []);
  assert.equal((await app.ctx.col('prevention').put({ id: 'DEMENCE', code: 'DEMENCE' })).rev, 3);
});
