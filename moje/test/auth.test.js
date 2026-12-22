import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { passwordProblem } from '../../finterm-terminal/hooks/moje/lib/auth.js';
import { PASSWORD, createTestApp } from './helpers.js';

const MIN = 60_000;
const NEXT = 'zelená lampa zpívá 77';
const attemptsFile = app => path.join(app.dir, 'attempts.json');
const wrong = app => app.post('/api/unlock', { password: 'spatne heslo uplne' }, { token: null });
const parts = app => { const { ops, private: priv } = app.ctx.vault.info(); return `${ops}/${priv}`; };

test('pravidla hesla', () => {
  for (const p of [PASSWORD, NEXT, 'Tr7-kolo.vlak.jablko', 'červená řepa a koza', 'moje heslo je velmi dlouhe', 'umbrel stoji na poličce', 'x9$Lm2!vQp7&']) assert.equal(passwordProblem(p), null, p);
  for (const p of ['kratke', '12345678901', 'aaaaaaaaaaaa', 'abababababab', 'abcabcabcabcabc', 'aaaabbbbccccdddd', '123456789012', 'abcdefghijklmnop', 'qwertzuiop123', 'QWERTYUIOPASDFGHJKL', 'mnbvcxy98765',
    'heslo1234567', 'Password2026!', 'finterm-2026-!!', 'umbrel123456', 'UmbrelUmbrel1', 'finterm umbrel 1', 'mojeheslo!!2026', 'x'.repeat(300), undefined, 123456789012]) assert.equal(typeof passwordProblem(p), 'string', String(p));
  // stejné znaky v jiném zápisu Unicode se počítají stejně
  assert.equal(passwordProblem('\uff41'.repeat(12)), passwordProblem('a'.repeat(12)));
});

test('stav před založením a po něm neprozrazuje nic navíc', async t => {
  const app = await createTestApp();
  t.after(app.close);
  assert.deepEqual((await app.get('/api/stav')).json, { app: 'moje', version: app.ctx.version, setup: false, ops: 'closed', private: 'closed', hostOk: true, retryIn: 0 });
  assert.equal((await app.post('/api/unlock', { password: PASSWORD })).status, 409);
  assert.equal(fs.existsSync(attemptsFile(app)), false, 'pokus bez trezoru se nepočítá');
  await app.setup();
  assert.deepEqual(Object.keys((await app.get('/api/stav', { token: null })).json).sort(), ['app', 'hostOk', 'ops', 'private', 'retryIn', 'setup', 'version']);
});

test('založení: slabé heslo, jen jednou, i při dvou současných požadavcích', async t => {
  const app = await createTestApp();
  t.after(app.close);
  const weak = await app.post('/api/setup', { password: 'heslo1234567' });
  assert.equal(weak.status, 422);
  assert.equal(weak.json.field, 'password');
  assert.equal((await app.post('/api/setup', {})).status, 422);
  const [a, b] = await Promise.all([app.post('/api/setup', { password: PASSWORD }), app.post('/api/setup', { password: NEXT })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const ok = a.status === 200 ? a : b;
  assert.match(ok.json.token, /^[0-9a-f]{64}$/);
  assert.equal(ok.json.minutes, 15);
  assert.equal(ok.json.idleLeft, 900);
  assert.ok(ok.json.recoveryKey.length > 30);
  assert.equal((await app.post('/api/setup', { password: PASSWORD })).status, 409);
});

test('odemčení a zamčení: soukromá část jen s relací, provozní zůstává', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const first = app.token;
  assert.equal((await app.unlock()).status, 200);
  assert.notEqual(app.token, first);
  assert.equal((await app.post('/api/lock', {}, { token: first })).status, 200);
  assert.equal(parts(app), 'open/open', 'druhá relace ještě žije');
  assert.equal((await app.get('/api/nastaveni', { token: first })).status, 401);
  assert.equal((await app.post('/api/lock', {})).status, 200);
  assert.equal(parts(app), 'open/closed');
  await app.unlock();
  assert.equal(parts(app), 'open/open');
  await app.unlock();
  assert.equal((await app.post('/api/lock', { full: 'ano' })).status, 422);
  assert.equal((await app.post('/api/lock', { full: true })).status, 200);
  assert.equal(parts(app), 'closed/closed');
  assert.equal((await app.get('/api/nastaveni')).status, 401);
});

test('nečinnost, požadavky na pozadí a pevný konec po 12 hodinách', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const bg = { headers: { 'X-Moje-Pozadi': '1' } };
  app.clock.tick(14 * MIN);
  assert.equal((await app.get('/api/nastaveni', bg)).status, 200);
  app.clock.tick(MIN);
  assert.equal((await app.get('/api/nastaveni', bg)).status, 401, 'pozadí relaci neprodloužilo');
  assert.equal(parts(app), 'open/closed');

  await app.unlock();
  for (let m = 0; m < 12 * 60 - 14; m += 14) { app.clock.tick(14 * MIN); assert.equal((await app.get('/api/nastaveni')).status, 200); }
  app.clock.tick(14 * MIN);
  assert.equal((await app.get('/api/nastaveni')).status, 401, 'po 12 hodinách končí i používaná relace');

  await app.unlock();
  app.clock.tick(15 * MIN);
  app.ctx.auth.sweep();
  assert.equal(parts(app), 'open/closed', 'úklid zavře část i bez dalšího požadavku');

  await app.unlock();
  app.clock.tick(-2 * 60 * MIN);
  assert.equal((await app.get('/api/nastaveni')).status, 401, 'vrácené hodiny relaci neprodlouží');
});

test('délka relace podle nastavení; prodloužení chce heslo', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  assert.equal((await app.put('/api/nastaveni', { lockMinutes: 5 })).status, 200);
  assert.equal((await app.put('/api/nastaveni', { lockMinutes: 60 })).json.code, 'SUDO');
  app.clock.tick(5 * MIN);
  assert.equal((await app.get('/api/nastaveni')).status, 401);
  assert.equal((await app.unlock()).json.minutes, 5);
});

test('přísný režim zavře s poslední relací obě části', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  assert.equal((await app.put('/api/nastaveni', { strict: true })).status, 200);
  await app.post('/api/lock', {});
  assert.equal(parts(app), 'closed/closed');
  await app.unlock();
  app.clock.tick(16 * MIN);
  app.ctx.auth.sweep();
  assert.equal(parts(app), 'closed/closed');
});

test('po pěti chybách čekání 30 s, pak dvojnásobek do 15 minut, i po restartu; úspěch nuluje', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  await app.post('/api/lock', { full: true });
  for (let i = 1; i <= 4; i++) {
    const r = await wrong(app);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'BAD_SECRET');
    assert.equal(r.json.field, 'password');
    assert.equal(r.json.retryIn, undefined);
  }
  const fifth = await wrong(app);
  assert.equal(fifth.status, 403);
  assert.equal(fifth.json.retryIn, 30);

  // během čekání se neověřuje ani správné heslo
  let asked = 0;
  const { vault } = app.ctx, real = vault.unlock;
  vault.unlock = (...a) => { asked++; return real(...a); };
  const blocked = await app.unlock();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.retryIn, 30);
  assert.equal(blocked.headers['retry-after'], '30');
  assert.equal(asked, 0);
  vault.unlock = real;

  app.clock.tick(10_000);
  await app.restart();
  assert.equal((await app.get('/api/stav')).json.retryIn, 20);
  assert.equal((await app.unlock()).status, 429);
  app.clock.tick(20_000);
  for (const wait of [60, 120, 240, 480, 900, 900]) {
    const r = await wrong(app);
    assert.equal(r.json.retryIn, wait);
    app.clock.tick(wait * 1000 - 1);
    assert.equal((await wrong(app)).status, 429);
    app.clock.tick(1);
  }
  assert.equal((await app.unlock()).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(attemptsFile(app), 'utf8')), { v: 1, fails: 0, until: 0, recovery: { fails: 0, until: 0 } });
  assert.equal((await wrong(app)).json.retryIn, undefined);
});

test('pokus se počítá předem, poškozený soubor pokusy nevynuluje a špatné hodiny nezamknou navždy', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const { vault } = app.ctx, real = vault.unlock;
  let seen = null;
  vault.unlock = async secret => { seen = JSON.parse(fs.readFileSync(attemptsFile(app), 'utf8')).fails; return real(secret); };
  await app.unlock();
  assert.equal(seen, 1);

  await app.app.stop();
  fs.writeFileSync(attemptsFile(app), '{"fails":');
  await app.restart();
  assert.equal((await app.unlock()).status, 429);
  app.clock.tick(30_000);
  assert.equal((await app.unlock()).status, 200);

  await app.app.stop();
  fs.writeFileSync(attemptsFile(app), JSON.stringify({ v: 1, fails: 6, until: app.clock() + 365 * 24 * 60 * MIN }));
  await app.restart();
  assert.equal((await app.get('/api/stav')).json.retryIn, 60);
});

test('ověření běží sériově a fronta má strop', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const { vault } = app.ctx, real = vault.unlock;
  let now = 0, most = 0;
  vault.unlock = async s => { most = Math.max(most, ++now); try { await new Promise(r => { setTimeout(r, 30); }); return await real(s); } finally { now--; } };
  const all = await Promise.all(Array.from({ length: 12 }, () => wrong(app)));
  assert.equal(most, 1);
  const codes = all.map(r => r.status);
  assert.ok(codes.filter(c => c === 403).length <= 5, 'nejvýš pět výpočtů, pak čekání');
  assert.ok(codes.includes(429));
  assert.equal(codes.every(c => c === 403 || c === 429), true);
});

test('jiná chyba než špatné heslo se jako pokus nepočítá', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const { vault } = app.ctx, real = vault.unlock;
  vault.unlock = async () => { throw Object.assign(new Error('x'), { code: 'EIO' }); };
  assert.equal((await app.unlock()).status, 500);
  vault.unlock = real;
  assert.equal(JSON.parse(fs.readFileSync(attemptsFile(app), 'utf8')).fails, 0);
});

test('potvrzení heslem platí 5 minut a jen pro svou relaci; špatné heslo relaci nezruší', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const first = app.token;
  await app.unlock();
  assert.equal((await app.sudo('spatne heslo uplne')).json.code, 'BAD_SECRET');
  assert.equal((await app.sudo('spatne heslo uplne')).status, 403);
  assert.equal((await app.sudo()).json.sudoLeft, 300);
  assert.equal((await app.get('/api/zaloha')).status, 200);
  assert.equal((await app.get('/api/zaloha', { token: first })).json.code, 'SUDO');
  app.clock.tick(5 * MIN);
  assert.equal((await app.get('/api/zaloha')).json.code, 'SUDO');
});

test('změna hesla: ostatní relace skončí, staré heslo přestane platit', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const other = app.token;
  await app.unlock();
  assert.equal((await app.post('/api/heslo', { password: 'spatne heslo uplne', next: NEXT })).json.code, 'BAD_SECRET');
  assert.equal((await app.post('/api/heslo', { password: PASSWORD, next: 'heslo1234567' })).json.field, 'next');
  assert.equal((await app.post('/api/heslo', { password: PASSWORD, next: PASSWORD })).status, 422);
  assert.equal((await app.post('/api/heslo', { password: PASSWORD, next: NEXT })).status, 200);
  assert.equal((await app.get('/api/nastaveni', { token: other })).status, 401);
  assert.equal((await app.get('/api/nastaveni')).status, 200);
  await app.restart();
  assert.equal((await app.unlock(PASSWORD)).status, 403);
  assert.equal((await app.unlock(NEXT)).status, 200);
});

test('obnovení záchranným klíčem nastaví nové heslo a zruší relace; nový klíč zneplatní starý', async t => {
  const app = await createTestApp();
  t.after(app.close);
  const { recoveryKey } = await app.setup();
  const old = app.token;
  const send = body => app.post('/api/unlock', body, { token: null });
  assert.equal((await send({ recoveryKey })).json.field, 'next');
  assert.equal((await send({ recoveryKey, next: 'kratke' })).status, 422);
  assert.equal((await send({ recoveryKey: 'AAAA-BBBB', next: NEXT })).json.code, 'BAD_SECRET');
  // chybný záchranný klíč má vlastní počítadlo, chybná hesla ho neblokují
  assert.deepEqual(JSON.parse(fs.readFileSync(attemptsFile(app), 'utf8')).recovery.fails, 1);
  const back = await send({ recoveryKey: recoveryKey.toLowerCase().replaceAll('-', ' '), next: NEXT });
  assert.equal(back.status, 200, back.text);
  assert.equal((await app.get('/api/nastaveni', { token: old })).status, 401);
  app.token = back.json.token;
  assert.equal((await app.get('/api/nastaveni')).status, 200);
  assert.equal((await app.unlock(PASSWORD)).status, 403);

  const fresh = await app.post('/api/zachranny-klic', { password: NEXT });
  assert.notEqual(fresh.json.recoveryKey, recoveryKey);
  assert.equal((await send({ recoveryKey, next: PASSWORD })).status, 403);
  assert.equal((await send({ recoveryKey: fresh.json.recoveryKey, next: PASSWORD })).status, 200);
});

test('audit: chybné pokusy ze zamčené aplikace se po odemčení objeví; bez hesel a tokenů', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  await app.post('/api/lock', { full: true });
  await wrong(app);
  app.clock.tick(1000);
  await app.unlock();
  const { text, json } = await app.get('/api/audit');
  assert.deepEqual(json.map(x => x.kind), ['trezor.odemcen', 'trezor.chybny-pokus', 'trezor.zamcen', 'trezor.zalozen']);
  assert.equal(json[1].label, 'Chybný pokus o odemčení');
  assert.doesNotMatch(text, /spatne|kocour|[0-9a-f]{64}/);
  assert.equal((await app.get('/api/audit?limit=1')).json.length, 1);
  assert.equal((await app.get('/api/audit', { token: null })).status, 401);
  assert.equal(app.logs.some(l => /spatne|kocour|[0-9a-f]{33}/.test(l)), false);
});

test('audit drží posledních 2 000 položek a jeho výpadek nic nezastaví', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const at = new Date(app.clock() - 1e6).toISOString();
  await app.ctx.col('audit').putMany(Array.from({ length: 2060 }, () => ({ at, kind: 'x.y', info: {} })));
  await app.ctx.audit('test.novy', { text: 'a\nb'.repeat(100), objekt: {}, cislo: 1 });
  assert.equal(app.ctx.col('audit').count(), 2000);
  const [last] = app.ctx.audit.list(1);
  assert.equal(last.kind, 'test.novy');
  assert.equal(last.info.text.length, 80);
  assert.deepEqual(Object.keys(last.info), ['text', 'cislo']);
  await app.ctx.audit('NEPLATNÝ DRUH', {});
  assert.match(app.logs.at(-1), /^audit: INVALID/);
});

test('audit rozliší chybné heslo při odemčení a při potvrzení v odemčené aplikaci', async t => {
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const kinds = async () => (await app.get('/api/audit')).json.map(x => x.kind).filter(k => k.startsWith('trezor.chyb'));
  // potvrzení, změna hesla i nový záchranný klíč: heslo zadává někdo v přihlášené relaci
  assert.equal((await app.sudo('spatne heslo 123')).status, 403);
  assert.equal((await app.post('/api/heslo', { password: 'spatne heslo 123', next: 'nové heslo pro kocoura 7' })).status, 403);
  assert.equal((await app.post('/api/zachranny-klic', { password: 'spatne heslo 123' })).status, 403);
  assert.deepEqual(await kinds(), Array(3).fill('trezor.chybne-potvrzeni'));
  assert.equal((await app.get('/api/audit')).json[0].label, 'Chybné heslo při potvrzení v odemčené aplikaci');
  // odemčení heslem i záchranným klíčem: tak vypadá i cizí pokus
  await wrong(app);
  assert.equal((await app.post('/api/unlock', { recoveryKey: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', next: 'nové heslo pro kocoura 7' }, { token: null })).status, 403);
  assert.deepEqual(await kinds(), ['trezor.chybny-pokus', 'trezor.chybny-pokus', ...Array(3).fill('trezor.chybne-potvrzeni')]);
});
