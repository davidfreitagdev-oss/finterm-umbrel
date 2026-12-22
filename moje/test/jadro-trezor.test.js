// Jádro, trezor: ctx.vault.isRecoveryKey – porovnání textu se skutečným záchranným klíčem bez stopy v logu a auditu,
// s omezením četnosti, aby kontrola nesloužila k hádání.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PASSWORD, createTestApp } from './helpers.js';

/** Jiný zápis téhož klíče: malá písmena, mezery místo pomlček, O místo 0 a L místo 1. */
const sloppy = key => key.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'O').replace(/1/g, 'l');

test('isRecoveryKey: pozná skutečný klíč v libovolném zápisu, nic jiného', async t => {
  const app = await createTestApp();
  t.after(() => app.close());
  const { recoveryKey } = await app.setup();
  const check = text => app.ctx.vault.isRecoveryKey(text);
  const auditBefore = (await app.get('/api/audit')).json.length;
  const logsBefore = app.logs.length;

  assert.equal(await check(recoveryKey), true);
  assert.equal(await check(sloppy(recoveryKey)), true);
  assert.equal(await check(` ${recoveryKey}\n`), true);
  // jiný znak uvnitř (kontrolní součet pak nesedí) i klíč jiného trezoru
  const flipped = recoveryKey.replace(/[A-Z2-9]/, c => (c === 'A' ? 'B' : 'A'));
  assert.equal(await check(flipped), false);
  assert.equal(await check('ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789-AB'), false);
  for (const text of ['', 'poznámka bez klíče', `${recoveryKey} navíc`, 'x'.repeat(500), null, 42]) assert.equal(await check(text), false, String(text).slice(0, 20));

  assert.equal((await app.get('/api/audit')).json.length, auditBefore, 'kontrola nic nezapisuje do auditu');
  assert.equal(app.logs.length, logsBefore, 'ani do logu');
  assert.ok(!app.logs.join('\n').includes(recoveryKey));
});

test('isRecoveryKey: po novém záchranném klíči platí jen nový', async t => {
  const app = await createTestApp();
  t.after(() => app.close());
  const { recoveryKey: old } = await app.setup();
  const r = await app.post('/api/zachranny-klic', { password: PASSWORD });
  assert.equal(r.status, 200, r.text);
  await app.unlock();
  assert.equal(await app.ctx.vault.isRecoveryKey(old), false);
  assert.equal(await app.ctx.vault.isRecoveryKey(r.json.recoveryKey), true);
});

test('isRecoveryKey: omezení četnosti, nad limit 429 bez výpočtu', async t => {
  const app = await createTestApp();
  t.after(() => app.close());
  const { recoveryKey } = await app.setup();
  let allowed = 0, error = null;
  for (let i = 0; i < 100 && !error; i++) {
    try { await app.ctx.vault.isRecoveryKey(i % 2 ? recoveryKey : `pokus ${i}`); allowed++; } catch (e) { error = e; }
  }
  assert.ok(allowed >= 10 && allowed <= 30, `povoleno ${allowed}`);
  assert.equal(error?.status, 429);
  assert.equal(error.code, 'RATE_LIMIT');
  assert.ok(error.extra.retryIn >= 1);
  assert.ok(!String(error.message).includes(recoveryKey));
});
