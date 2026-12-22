// Převzetí API jádra v Poště: odpojení zdroje a roční úklid jdou dávkou (col.delMany / col.patchMany), takže stovky
// zpráv = jeden zápis do deníku a jedno zhuštění, ne stovky zápisů po jedné zprávě. Žádná síť, falešné hodiny.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { createTestApp, fakeClock } from './helpers.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';

const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42';
const T0 = Date.parse('2026-12-21T09:00:00.000Z');
const DAY = 86_400_000;

const stubs = {
  name: 'nahrady',
  init(ctx) {
    ctx.api.ai = { enabled: () => false, triage: async () => {}, replies: async () => {} };
    ctx.api.terminy = { upsert: async () => ({ id: 't1' }), remove: async () => {} };
  },
};

/** Počítá zápisy (otevření k připsání) do deníku kolekce. */
function countAppends(t, name) {
  const original = fsp.open;
  const counter = { n: 0 };
  fsp.open = async (file, flags, ...rest) => {
    if (String(file).endsWith(`${name}.log`) && (flags === 'r+' || flags === 'wx+')) counter.n++;
    return original(file, flags, ...rest);
  };
  t.after(() => { fsp.open = original; });
  return counter;
}

/** Aplikace s jedním zdrojem IMAP a `n` vymyšlenými zprávami tohoto zdroje (kopie jedné stažené zprávy). */
async function setup(t, ages) {
  const srv = await startImapServer({ user: USER, pass: PASS, boxes: { INBOX: box(7, [{ uid: 1, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg: mailMessage({ from: 'Jana Nováková <jana@example.org>', subject: 'Vymyšlená zpráva', text: 'Dobrý den, posílám vymyšlený text.', messageId: '<v1@example.org>' }) }]) } });
  const clock = fakeClock(T0);
  const a = await createTestApp({ clock, modules: [stubs, createPosta({ connect: () => srv.connect(), timeout: 3000 })] });
  t.after(async () => { await a.close(); await srv.close(); });
  await a.setup();
  await a.sudo(); const src = (await a.post('/api/posta/zdroje', { kind: 'imap', name: 'Seznam', address: USER, host: 'imap.seznam.cz', port: 993, password: PASS })).json;
  await a.post('/api/posta/nacist');
  const mails = a.ctx.col('mails');
  const [tpl] = mails.list();
  assert.ok(tpl, 'zpráva se stáhla');
  const { id: _id, rev: _rev, created: _c, updated: _u, deletedAt: _d, ...base } = tpl;
  const recs = ages.map((age, i) => ({
    ...base, id: crypto.randomBytes(12).toString('hex'), sourceId: src.id, remoteId: `INBOX:7:${1000 + i}`, messageId: `<k${i}@example.org>`, at: new Date(T0 - age).toISOString(),
  }));
  await mails.putMany(recs);
  return { a, clock, src, mails };
}

test('odpojení zdroje se stovkami zpráv: jedno smazání dávkou, ne zápis po každé zprávě (převzetí)', async t => {
  const N = 600;
  const { a, src, mails } = await setup(t, Array.from({ length: N }, (_, i) => (i % 30) * DAY));
  assert.equal(mails.count(), N + 1);
  assert.equal((await a.sudo()).status, 200);
  const writes = countAppends(t, 'mails');
  const t0 = performance.now();
  const r = await a.del(`/api/posta/zdroje/${src.id}`);
  const ms = Math.round(performance.now() - t0);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.removed, N + 1);
  assert.equal(mails.count(), 0);
  assert.equal((await a.get('/api/posta/zpravy')).json.total, 0);
  t.diagnostic(`odpojení ${N + 1} zpráv: ${writes.n} zápisů do deníku, ${ms} ms`);
  assert.ok(writes.n <= 2, `zápisů do deníku: ${writes.n}`);
});

test('roční úklid: staré zprávy zmizí jedním smazáním, zkrácení textu jedním zápisem (převzetí)', async t => {
  const OLD = 400, HALF = 300;
  const ages = [...Array.from({ length: OLD }, () => 400 * DAY), ...Array.from({ length: HALF }, () => 200 * DAY)];
  const { a, clock, mails } = await setup(t, ages);
  const writes = countAppends(t, 'mails');
  clock.set(Date.parse('2026-12-22T02:45:00.000Z')); // 03:45 v Praze, po čase úklidu
  const t0 = performance.now();
  a.app.scheduler.tick();
  await a.app.scheduler.idle();
  const ms = Math.round(performance.now() - t0);
  assert.equal((await a.unlock()).status, 200);
  const left = mails.list();
  assert.equal(left.length, HALF + 1, 'zprávy starší než rok jsou pryč');
  const cut = left.filter(m => m.textRemoved);
  assert.equal(cut.length, HALF, 'po 180 dnech zůstane jen hlavička');
  assert.ok(cut.every(m => m.text === null && m.quote === null && m.links.length === 0));
  t.diagnostic(`úklid ${OLD} smazaných a ${HALF} zkrácených zpráv: ${writes.n} zápisů do deníku, ${ms} ms`);
  assert.ok(writes.n <= 3, `zápisů do deníku: ${writes.n}`);
});
