import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScheduler } from '../../finterm-terminal/hooks/moje/lib/scheduler.js';
import { LockedError } from '../../finterm-terminal/hooks/moje/lib/util.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function setup({ at = '2026-12-21T09:00:00Z', dataDir, random = () => 0.5, open = 'open' } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'moje-plan-'));
  if (!dataDir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const t = { now: Date.parse(at), dir, logs: [], open: { ops: open, private: open } };
  const listeners = new Map();
  const ctx = {
    clock: () => t.now,
    log: (...a) => t.logs.push(a.join(' ')),
    dataDir: dir,
    vault: { info: () => ({ exists: true, ...t.open }) },
    on: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
  };
  t.set = (comp, state) => {
    t.open[comp] = state;
    for (const fn of listeners.get(`${state === 'open' ? 'open' : 'close'}:${comp}`) ?? []) fn({});
  };
  t.s = createScheduler(ctx, { random });
  cleanups.push(() => t.s.stop());
  t.step = async (ms = 0) => { t.now += ms; t.s.tick(); await t.s.idle(); };
  t.task = (name) => t.s.status().find((x) => x.name === name);
  return t;
}

const tick = () => new Promise((r) => { setImmediate(r); });

test('every: poprvé hned, pak po intervalu', async () => {
  const t = setup();
  let runs = 0;
  t.s.every('pošta', 10, () => { runs += 1; }, { comp: 'ops' });
  await t.step();
  assert.equal(runs, 1);
  await t.step(10 * MIN - 1);
  assert.equal(runs, 1);
  await t.step(1);
  assert.equal(runs, 2);
});

test('every: rozptyl nejvýš 10 % na obě strany', async () => {
  for (const [random, minutes] of [[0, 9], [0.999999, 11], [0.5, 10]]) {
    const t = setup({ random: () => random });
    t.s.every('x', 10, () => {}, {});
    await t.step();
    const delta = Date.parse(t.task('x').nextAt) - t.now;
    assert.ok(Math.abs(delta - minutes * MIN) <= 2, `${delta}`);
  }
});

test('zavřená část: neběží, po otevření se dožene jednou', async () => {
  const t = setup({ open: 'closed' });
  let runs = 0;
  t.s.every('zdraví', 5, () => { runs += 1; }, { comp: 'private' });
  t.s.every('bez části', 5, () => {});
  await t.step();
  await t.step(3 * HOUR);
  assert.equal(runs, 0);
  assert.equal(t.task('bez části').runs, 2);
  t.set('ops', 'open');
  await tick();
  assert.equal(runs, 0, 'otevření jiné části nestačí');
  t.set('private', 'open');
  await tick();
  await t.s.idle();
  assert.equal(runs, 1);
  await t.step();
  assert.equal(runs, 1);
});

test('nikdy dva běhy současně, interval se počítá od konce', async () => {
  const t = setup();
  let active = 0;
  let max = 0;
  let release;
  t.s.every('dlouhá', 1, async () => {
    active += 1;
    max = Math.max(max, active);
    await new Promise((r) => { release = r; });
    active -= 1;
  });
  t.s.tick();
  t.now += 10 * MIN;
  t.s.tick();
  t.s.tick();
  assert.equal(t.task('dlouhá').running, true);
  assert.equal(t.task('dlouhá').runs, 1);
  release();
  await t.s.idle();
  t.s.tick();
  assert.equal(t.task('dlouhá').runs, 1);
  t.now += MIN;
  t.s.tick();
  assert.equal(t.task('dlouhá').runs, 2);
  assert.equal(max, 1);
  release();
});

test('chyba jde do stavu, v logu je jen kód, a úloha běží dál', async () => {
  const t = setup();
  let fail = true;
  t.s.every('x', 10, async () => { if (fail) throw Object.assign(new Error('Faktura pro Boženu Vymyšlenou'), { code: 'EIO' }); });
  await t.step();
  assert.equal(t.task('x').lastError.code, 'EIO');
  assert.equal(t.task('x').lastError.message, 'Faktura pro Boženu Vymyšlenou');
  assert.equal(t.task('x').lastOk, null);
  assert.ok(t.logs.join('\n').includes('EIO') && !t.logs.join('\n').includes('Božen'));
  fail = false;
  await t.step(10 * MIN);
  assert.equal(t.task('x').lastError, null);
  assert.ok(t.task('x').lastOk);
});

test('synchronní výjimka neshodí ostatní úlohy', async () => {
  const t = setup();
  let ran = false;
  t.s.every('a', 1, () => { throw new Error('x'); });
  t.s.every('b', 1, () => { ran = true; });
  await t.step();
  assert.equal(ran, true);
});

test('zavření vlastní části za běhu není chyba a po otevření se běh zopakuje', async () => {
  const t = setup();
  for (const [name, plan] of [['e', (fn) => t.s.every('e', 60, fn, { comp: 'private' })], ['d', (fn) => t.s.daily('d', '08:00', fn, { comp: 'private' })]]) {
    let runs = 0;
    plan(async () => {
      runs += 1;
      if (runs > 1) return;
      t.set('private', 'closed');
      t.set('private', 'open');
      t.set('private', 'closed');
      throw new LockedError('private');
    });
    await t.step();
    assert.equal(runs, 1);
    assert.equal(t.task(name).lastError, null);
    await t.step(MIN);
    assert.equal(runs, 1);
    t.set('private', 'open');
    await tick();
    await t.s.idle();
    assert.equal(runs, 2);
    assert.ok(t.task(name).lastOk);
    await t.step(MIN);
    assert.equal(runs, 2);
  }
});

test('odemčený trezor bez načtených záznamů ještě nestačí', async () => {
  const t = setup({ open: 'closed' });
  let runs = 0;
  t.s.daily('d', '08:00', () => { runs += 1; }, { comp: 'ops' });
  t.open.ops = 'open';
  await t.step();
  assert.equal(runs, 0);
  t.set('ops', 'open');
  await tick();
  await t.s.idle();
  assert.equal(runs, 1);
});

test('zavřená cizí část je chyba a denní úloha se kvůli ní netočí dokola', async () => {
  const t = setup();
  let runs = 0;
  t.set('private', 'closed');
  t.s.daily('d', '08:00', () => { runs += 1; throw new LockedError('private'); }, { comp: 'ops' });
  for (let i = 0; i < 5; i++) await t.step(MIN);
  assert.equal(runs, 1);
  assert.equal(t.task('d').lastError.code, 'LOCKED');
});

test('daily: jednou za místní den, v zimě i v létě podle místního času', async () => {
  for (const [day, before, after] of [['2026-12-21', '05:59:59', '06:00:00'], ['2026-07-01', '04:59:59', '05:00:00']]) {
    const t = setup({ at: `${day}T${before}Z` });
    let runs = 0;
    t.s.daily('ráno', '07:00', () => { runs += 1; });
    await t.step();
    assert.equal(runs, 0);
    t.now = Date.parse(`${day}T${after}Z`);
    await t.step();
    await t.step(HOUR);
    await t.step(12 * HOUR);
    assert.equal(runs, 1);
    await t.step(11 * HOUR);
    assert.equal(runs, 2, 'další den znovu');
  }
});

test('daily: po restartu týž den znovu neběží, ani když předchozí běh spadl', async () => {
  const t = setup();
  let runs = 0;
  t.s.daily('ráno', '07:00', () => { runs += 1; });
  await t.step();
  await t.s.stop();
  assert.deepEqual(JSON.parse(readFileSync(join(t.dir, 'scheduler.json'), 'utf8')), { v: 1, daily: { 'ráno': '2026-12-21' } });

  const again = setup({ dataDir: t.dir, at: '2026-12-21T15:00:00Z' });
  again.s.daily('ráno', '07:00', () => { runs += 1; });
  await again.step();
  assert.equal(runs, 1);
  await again.step(15 * HOUR);
  assert.equal(runs, 2);
});

test('daily: den se zapíše ještě před během', async () => {
  const t = setup();
  let onDisk;
  t.s.daily('ráno', '07:00', () => { onDisk = JSON.parse(readFileSync(join(t.dir, 'scheduler.json'), 'utf8')).daily['ráno']; });
  await t.step();
  assert.equal(onDisk, '2026-12-21');
});

test('daily: zmeškaný čas se dožene týž den, zmeškaný den ne', async () => {
  const t = setup({ open: 'closed', at: '2026-12-21T04:00:00Z' });
  const days = [];
  t.s.daily('ráno', '07:00', () => { days.push(new Date(t.now).toISOString()); }, { comp: 'private' });
  await t.step(10 * HOUR);
  t.set('private', 'open');
  await tick();
  await t.s.idle();
  assert.equal(days.length, 1);
  t.set('private', 'closed');
  await t.step(24 * HOUR);
  t.now = Date.parse('2026-12-23T05:00:00Z');
  t.set('private', 'open');
  await tick();
  await t.s.idle();
  assert.equal(days.length, 1, 'v 6 ráno se včerejšek nedohání');
  await t.step(HOUR);
  assert.equal(days.length, 2);
});

test('daily: přeskočená i zdvojená hodina při změně času', async () => {
  const spring = setup({ at: '2026-03-29T00:59:00Z' });
  let runs = 0;
  spring.s.daily('noc', '02:30', () => { runs += 1; });
  await spring.step();
  assert.equal(runs, 0);
  await spring.step(MIN);
  assert.equal(runs, 1, '02:30 neexistuje, běží ve 03:00');

  const autumn = setup({ at: '2026-10-25T00:30:00Z' });
  runs = 0;
  autumn.s.daily('noc', '02:30', () => { runs += 1; });
  await autumn.step();
  await autumn.step(HOUR);
  assert.equal(runs, 1);
});

test('špatné hodiny úlohy nezablokují', async () => {
  const t = setup();
  let every = 0;
  let daily = 0;
  t.s.every('e', 10, () => { every += 1; });
  t.s.daily('d', '07:00', () => { daily += 1; });
  t.now = Date.parse('2031-01-01T12:00:00Z');
  await t.step();
  assert.deepEqual([every, daily], [1, 1]);
  t.now = Date.parse('2026-12-21T12:00:00Z');
  await t.step();
  assert.deepEqual([every, daily], [1, 2]);
  await t.step(10 * MIN);
  assert.equal(every, 2);
});

test('poškozený soubor nebrání startu, chybné zadání se odmítne', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'moje-plan-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'scheduler.json'), '{');
  const t = setup({ dataDir: dir });
  t.s.every('a', 1, () => {});
  assert.throws(() => t.s.every('a', 1, () => {}), TypeError);
  assert.throws(() => t.s.every('b', 0, () => {}), TypeError);
  assert.throws(() => t.s.every('b', 1), TypeError);
  assert.throws(() => t.s.daily('b', '24:00', () => {}), TypeError);
  assert.throws(() => t.s.daily('b', '7:00', () => {}), TypeError);
  assert.throws(() => t.s.daily('b', '07:00', () => {}, { comp: 'jiná' }), TypeError);
});

test('časovač běží sám, stop počká na rozběhnutou úlohu a další nespustí', async (c) => {
  c.mock.timers.enable({ apis: ['setInterval'] });
  const t = setup();
  let runs = 0;
  let release;
  let finished = false;
  t.s.every('x', 1, async () => {
    runs += 1;
    await new Promise((r) => { release = r; });
    finished = true;
  });
  c.mock.timers.tick(15_000);
  assert.equal(runs, 1);
  const stopped = t.s.stop();
  release();
  await stopped;
  assert.equal(finished, true);
  t.now += HOUR;
  c.mock.timers.tick(60_000);
  t.s.tick();
  assert.equal(runs, 1);
});
