// Nálezy revize serveru a přihlášení: každý test nejdřív popisuje chybné chování, které už nesmí nastat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PASSWORD, createTestApp } from './helpers.js';

const MINUTE = 60_000;
const TAILNET = '100.64.0.1';

/** Spáruje AI počítač; `approve` ho rovnou schválí (s potvrzením heslem). → {workerId, token} */
async function pairWorker(app, { approve = true } = {}) {
  const code = (await app.post('/api/worker/kod', {})).json.code;
  const paired = await app.post('/worker/pair', { code, name: 'Testovací stroj', version: '1', caps: { llm: true } }, { token: null });
  assert.equal(paired.status, 200, paired.text);
  if (approve) {
    assert.equal((await app.sudo()).status, 200);
    assert.equal((await app.post('/api/worker/schvalit', { workerId: paired.json.workerId })).status, 200);
  }
  return paired.json;
}

const wrong = i => ({ password: `nesprávné heslo číslo ${i}` });

// ───────────── pokusy o heslo ─────────────

test('kdo zkouší hesla na přihlášení, nezablokuje přihlášenému majiteli potvrzení heslem ani odvolání AI počítače', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const worker = await pairWorker(app);
  app.clock.tick(6 * MINUTE); // potvrzení heslem z párování vypršelo, relace žije dál
  for (let i = 1; i <= 5; i++) assert.equal((await app.post('/api/unlock', wrong(i), { token: null, host: TAILNET })).status, 403);
  assert.equal((await app.post('/api/unlock', { password: PASSWORD }, { token: null, host: TAILNET })).status, 429);
  assert.ok((await app.get('/api/stav', { token: null })).json.retryIn > 0);

  const revoke = await app.post('/api/worker/odvolat', { workerId: worker.workerId });
  assert.equal(revoke.status, 200, 'odvolání jde vždy a bez hesla');
  assert.equal(revoke.json.paired, false);
  assert.equal((await app.post('/worker/next', { caps: { llm: true } }, { token: worker.token })).status, 401);

  const sudo = await app.sudo();
  assert.equal(sudo.status, 200, 'potvrzení heslem v relaci globální čekání neblokuje');
  assert.ok((await app.get('/api/stav', { token: null })).json.retryIn > 0, 'přihlášení dál čeká');
});

test('ověření hesla v relaci má vlastní počítadlo: po pěti chybách čeká jen ta relace a přihlášení ne', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  for (let i = 1; i <= 5; i++) {
    const r = await app.post('/api/potvrdit', wrong(i));
    assert.equal(r.status, 403, `pokus ${i}`);
    assert.equal(r.json.code, 'BAD_SECRET');
  }
  const blocked = await app.sudo();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.retryIn, 30);
  assert.equal((await app.post('/api/heslo', { password: PASSWORD, next: 'zelený slon skáče 77' })).status, 429, 'změna hesla patří pod stejné počítadlo relace');
  assert.equal((await app.get('/api/stav', { token: null })).json.retryIn, 0);
  const first = app.token;
  assert.equal((await app.unlock()).status, 200, 'přihlášení se chybami v relaci nezablokuje');
  assert.equal((await app.sudo()).status, 200, 'nová relace má své počítadlo');
  app.token = first;
  app.clock.tick(31_000);
  assert.equal((await app.sudo()).status, 200, 'po čekání projde i v první relaci');
});

// ───────────── strojová tabulka: token před tělem ─────────────

function head(path, { token, length, extra = '' } = {}) {
  return Buffer.from(`POST ${path} HTTP/1.1\r\nHost: 192.168.1.50\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n${token ? `Authorization: Bearer ${token}\r\n` : ''}${extra}\r\n`, 'latin1');
}

test('strojová trasa bez platného tokenu odpoví 401 dřív, než přijme tělo, a nepošle 100 Continue', async t => {
  const app = await createTestApp({ timeouts: { linger: 200 } });
  t.after(app.close);
  await app.setup();
  const big = 8 * 1024 * 1024 - 1;
  for (const path of ['/worker/result', '/worker/next', '/worker/beat']) {
    for (const token of [null, 'ab'.repeat(32)]) {
      const expect = await app.raw(head(path, { token, length: big, extra: 'Expect: 100-continue\r\n' }), { timeout: 5_000 });
      assert.equal(expect.status, 401, `${path} ${token ? 'cizí token' : 'bez tokenu'}`);
      assert.doesNotMatch(expect.text, /100 Continue/);
      const partial = await app.raw(Buffer.concat([head(path, { token, length: big }), Buffer.from('[{},{},')]), { timeout: 5_000 });
      assert.equal(partial.status, 401, `${path} bez Expect`);
    }
  }
  const blob = await app.get('/worker/blob/abc', { token: 'ab'.repeat(32) });
  assert.equal(blob.status, 401);
});

test('neschválený stroj dostane 403 před tělem; párování má malý limit těla', async t => {
  const app = await createTestApp({ timeouts: { linger: 200 } });
  t.after(app.close);
  await app.setup();
  const worker = await pairWorker(app, { approve: false });
  const r = await app.raw(head('/worker/result', { token: worker.token, length: 4 * 1024 * 1024, extra: 'Expect: 100-continue\r\n' }), { timeout: 5_000 });
  assert.equal(r.status, 403);
  assert.match(r.text, /NOT_APPROVED/);
  assert.doesNotMatch(r.text, /100 Continue/);
  const large = await app.post('/worker/pair', { code: 'ABCD-EFGH', name: 'x'.repeat(9000) }, { token: null });
  assert.equal(large.status, 413);
  const small = await app.post('/worker/pair', { code: 'ABCD-EFGH', name: 'stroj' }, { token: null });
  assert.equal(small.json.code, 'BAD_CODE');
});

// ───────────── nastavení a schválení ─────────────

test('při zapnutých podrobnostech chce heslo i změna cíle upozornění', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  assert.equal((await app.sudo()).status, 200);
  const on = await app.put('/api/nastaveni', { notify: { channel: 'ntfy', details: true, ntfy: { url: 'http://ntfy.lan', topic: 'moje' } } });
  assert.equal(on.status, 200, on.text);
  app.clock.tick(6 * MINUTE);
  for (const notify of [{ ntfy: { url: 'http://ntfy-jiny.lan' } }, { ntfy: { url: 'http://ntfy.lan/jinde' } }, { ntfy: { topic: 'cizi' } }, { channel: 'webhook' }]) {
    const r = await app.put('/api/nastaveni', { notify });
    assert.equal(r.status, 403, JSON.stringify(notify));
    assert.equal(r.json.code, 'SUDO');
  }
  assert.equal((await app.put('/api/nastaveni', { notify: { ntfy: { url: 'http://ntfy.lan/' } } })).status, 200, 'stejná adresa s lomítkem');
  assert.equal((await app.put('/api/nastaveni', { notify: { quietFrom: '23:00' } })).status, 200);
  assert.equal((await app.put('/api/nastaveni', { notify: { details: false } })).status, 200, 'vypnutí podrobností heslo nechce');
  // i bez podrobností chce změna uložené adresy heslo (cíl upozornění, revize-jadro.test.js G2)
  assert.equal((await app.put('/api/nastaveni', { notify: { ntfy: { url: 'http://ntfy-jiny.lan' } } })).json.code, 'SUDO', 'bez podrobností chce změna adresy také heslo');
  assert.equal((await app.sudo()).status, 200);
  assert.equal((await app.put('/api/nastaveni', { notify: { details: true, ntfy: { url: 'http://ntfy.lan' } } })).status, 200);
  assert.equal((await app.put('/api/nastaveni', { notify: { ntfy: { topic: 'jine' } } })).status, 200, 's potvrzením heslem projde');
});

test('schválení AI počítače chce heslo, odvolání ne', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const worker = await pairWorker(app, { approve: false });
  const denied = await app.post('/api/worker/schvalit', { workerId: worker.workerId });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'SUDO');
  assert.equal((await app.get('/api/worker')).json.paired, false);
  assert.equal((await app.sudo()).status, 200);
  assert.equal((await app.post('/api/worker/schvalit', { workerId: worker.workerId })).json.paired, true);
  app.clock.tick(6 * MINUTE);
  const off = await app.post('/api/worker/odvolat', { workerId: worker.workerId });
  assert.equal(off.status, 200);
  assert.equal(off.json.paired, false);
});

// ───────────── Sec-Fetch-Site ─────────────

test('navigace na stránku smí být same-site (odkaz z FinTermu), cross-site ne', async t => {
  const app = await createTestApp();
  t.after(app.close);
  const nav = site => app.get('/', { headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Mode': 'navigate' } });
  assert.equal((await nav('cross-site')).status, 403);
  assert.notEqual((await nav('same-site')).status, 403);
  assert.notEqual((await nav('none')).status, 403);
  assert.equal((await app.get('/', { headers: { 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'no-cors' } })).status, 403);
  assert.equal((await app.request('POST', '/', { headers: { 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'navigate' } })).status, 403);
});
