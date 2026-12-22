// Jádro: ctx.offload – rozbor ve worker_threads s časovým a paměťovým stropem, frontou a cestou jen uvnitř povolené složky.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OffloadError, createOffload } from '../../finterm-terminal/hooks/moje/lib/offload.js';
import { createTestApp } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'jadro');
const SPEC = name => `offload-ukoly.js#${name}`;

function offloader(t, opts = {}) {
  const logs = [];
  const o = createOffload({ root: ROOT, log: m => logs.push(m), ...opts });
  t.after(() => o.stop());
  return { ...o, logs };
}

test('offload: výsledek funkce, průběžné dávky a přenesené bajty', async t => {
  const o = offloader(t);
  assert.deepEqual(await o.offload(SPEC('echo'), { n: 21, text: 'Žluťoučký kůň' }), { got: { n: 21, text: 'Žluťoučký kůň' }, double: 42 });
  const parts = [];
  assert.deepEqual(await o.offload(SPEC('chunks'), { count: 25 }, { onChunk: c => parts.push(...c) }), { done: true });
  assert.deepEqual(parts, Array.from({ length: 25 }, (_, i) => i));
  const buf = new Uint8Array(1000);
  assert.equal(await o.offload(SPEC('bytes'), buf, { transfer: [buf.buffer] }), 1000);
  assert.deepEqual(o.status(), { running: 0, waiting: 0 });
});

test('offload: časový a paměťový strop, chyba jen jako kód', async t => {
  const o = offloader(t);
  await assert.rejects(o.offload(SPEC('spin'), null, { timeoutMs: 300 }), e => e instanceof OffloadError && e.code === 'TIMEOUT');
  await assert.rejects(o.offload(SPEC('hog'), null, { maxOldGenMb: 32, timeoutMs: 30_000 }), e => e.code === 'MEMORY');
  await assert.rejects(o.offload(SPEC('fail'), null), e => e.code === 'NOT_ICS' && !e.message.includes('Jana'));
  await assert.rejects(o.offload(SPEC('failPlain'), null), e => e.code === 'FAILED' && !e.message.includes('Jana'));
  assert.ok(!o.logs.join('\n').includes('Jana'));
  for (const opts of [{ timeoutMs: 0 }, { timeoutMs: 11 * 60_000 }, { maxOldGenMb: 4096 }, { maxOldGenMb: 1.5 }, { onChunk: 'x' }]) {
    await assert.rejects(o.offload(SPEC('echo'), { n: 1 }, opts), TypeError, JSON.stringify(opts));
  }
});

test('offload: jen exportovaná funkce modulu uvnitř povolené složky', async t => {
  const o = offloader(t);
  for (const spec of ['../helpers.js#tempDir', '/etc/passwd#x', 'C:/Windows/x.js#y', 'offload-ukoly.js', 'offload-ukoly#echo', './offload-ukoly.js#echo', 'neexistuje.js#x', 'offload-ukoly.js#a.b', 42]) {
    await assert.rejects(o.offload(spec, null), e => e.code === 'SPEC', String(spec));
  }
  await assert.rejects(o.offload(SPEC('notFunction'), null), e => e.code === 'SPEC');
  await assert.rejects(o.offload(SPEC('chybi'), null), e => e.code === 'SPEC');
});

test('offload: fronta po jednom, omezená délka, zrušení a zastavení', async t => {
  const o = offloader(t, { maxQueue: 2 });
  const slow = o.offload(SPEC('spin'), null, { timeoutMs: 400 });
  const queued = o.offload(SPEC('echo'), { n: 1 });
  const ac = new AbortController();
  const cancelled = o.offload(SPEC('echo'), { n: 2 }, { signal: ac.signal });
  await assert.rejects(o.offload(SPEC('echo'), { n: 3 }), e => e.code === 'BUSY');
  assert.deepEqual(o.status(), { running: 1, waiting: 2 });
  ac.abort();
  // zrušená čekající úloha se zamítne hned, ne až po doběhnutí běžící
  await assert.rejects(cancelled, e => e.code === 'ABORTED');
  assert.deepEqual(o.status(), { running: 1, waiting: 1 });
  await assert.rejects(slow, e => e.code === 'TIMEOUT');
  assert.equal((await queued).double, 2, 'čekající běží po skončení předchozího');

  const running = o.offload(SPEC('spin'), null, { timeoutMs: 60_000 });
  const waiting = o.offload(SPEC('echo'), { n: 1 });
  o.stop();
  await assert.rejects(running, e => e.code === 'ABORTED');
  await assert.rejects(waiting, e => e.code === 'ABORTED');
  await assert.rejects(o.offload(SPEC('echo'), { n: 1 }), e => e.code === 'ABORTED');
});

test('ctx.offload v aplikaci: kořen je hooks/moje/lib', async t => {
  const app = await createTestApp();
  t.after(() => app.close());
  assert.equal(await app.ctx.offload('util.js#normText', 'Žluťoučký KŮŇ'), 'zlutoucky kun');
  await assert.rejects(app.ctx.offload('../server.js#createApp', null), e => e.code === 'SPEC');
});
