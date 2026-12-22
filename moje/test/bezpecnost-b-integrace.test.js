// Bezpečnostní opravy B – integrace (B4-INT-1 až 5): klient IMAP proti zlému serveru a trasy, které bez hesla
// aplikace přesměrovávaly služby nebo sahaly do vnitřní sítě. Žádná skutečná síť: falešný socket, port 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Imap } from '../../finterm-terminal/hooks/moje/lib/mail/imap.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import google from '../../finterm-terminal/hooks/moje/lib/mod/google.js';
import domacnost from '../../finterm-terminal/hooks/moje/lib/mod/domacnost.js';
import { createTestApp, fakeFetch } from './helpers.js';

/** Falešné spojení: onCommand(řádek, odpověz) dostane každý příkaz klienta. */
class FakeSock extends EventEmitter {
  constructor(onCommand) { super(); this.onCommand = onCommand; this.destroyed = false; }
  write(buf) { if (!this.destroyed) for (const line of String(buf).split('\r\n').filter(Boolean)) this.onCommand(line, s => { if (!this.destroyed) this.emit('data', Buffer.from(s, 'latin1')); }); return true; }
  destroy() { this.destroyed = true; }
}
const greet = sock => setImmediate(() => sock.emit('data', Buffer.from('* OK [CAPABILITY IMAP4rev1] pripraveno\r\n')));
const guard = (ms, what) => new Promise((_, rej) => { const t = setTimeout(() => rej(new Error(`${what}: příkaz po ${ms} ms pořád běží`)), ms); t.unref(); });

test('B4-INT-1: zaplavení necílenými odpověďmi na LIST skončí TOO_LARGE podle stropu odpovědi', async () => {
  let sent = 0;
  const sock = new FakeSock((line, reply) => {
    const tag = line.split(' ')[0];
    if (!/ LIST /.test(line)) return;
    // 2 MB odpovědí po ~60 B, strop odpovědi 256 KiB; framer každou jednotlivou odpověď pustí
    const one = '* LIST (\\HasNoChildren) "/" "Slozka-' + 'x'.repeat(30) + '"\r\n';
    for (let i = 0; i < 35_000 && !sock.destroyed; i += 500) { reply(one.repeat(500)); sent += 500; }
    reply(`${tag} OK hotovo\r\n`);
  });
  const imap = new Imap({ host: 'imap.example.com', user: 'u', pass: 'p', socket: sock, timeout: 2000, limits: { maxResponse: 256 * 1024 } });
  greet(sock);
  await imap.connect();
  await assert.rejects(Promise.race([imap.list(), guard(5000, 'LIST')]), { code: 'TOO_LARGE' });
  assert.ok(sent < 35_000, 'spojení se mělo ukončit dřív, než server dopsal');
});

test('B4-INT-1: kapání „* 1 EXISTS“ neprodlužuje příkaz donekonečna (pevný termín celého příkazu)', async () => {
  let timer = null;
  const sock = new FakeSock((line, reply) => {
    if (!/UID SEARCH/.test(line)) return;
    timer = setInterval(() => reply('* 1 EXISTS\r\n'), 30);
  });
  const imap = new Imap({ host: 'imap.example.com', user: 'u', pass: 'p', socket: sock, timeout: 100 });
  greet(sock);
  await imap.connect();
  try {
    const t0 = Date.now();
    await assert.rejects(Promise.race([imap.search('ALL'), guard(4000, 'UID SEARCH')]), { code: 'TIMEOUT' });
    assert.ok(Date.now() - t0 < 3000);
  } finally { clearInterval(timer); }
});

const STUB = { name: 'nahrady', init(ctx) {
  ctx.api.ai = { enabled: () => false, triage: async () => {}, replies: async () => {} };
  ctx.api.dokumenty = { add: async () => ({ id: 'd'.padEnd(32, '0'), duplicate: false }) };
  ctx.api.terminy = { upsert: async () => ({ id: 't1' }), remove: async () => {} };
} };

test('B4-INT-2: přidat vlastní server IMAP jde jen s heslem aplikace; bez něj se server ani nekontaktuje', async t => {
  let connects = 0;
  const app = await createTestApp({ modules: [STUB, createPosta({ connect: () => { connects++; throw Object.assign(new Error('nepřipojovat'), { code: 'ECONNREFUSED' }); }, timeout: 500 })] });
  t.after(() => app.close());
  await app.setup();
  const body = { kind: 'imap', name: 'Cizí', address: 'jan@example.com', host: '10.21.0.7', port: 993, password: 'heslo-42' };
  const r = await app.post('/api/posta/zdroje', body);
  assert.deepEqual([r.status, r.json.code], [403, 'SUDO']);
  assert.equal(connects, 0);
  assert.equal((await app.get('/api/posta/zdroje')).json.length, 0);
  assert.equal((await app.sudo()).status, 200);
  const ok = await app.post('/api/posta/zdroje', body);
  assert.notEqual(ok.status, 403, 'se sudo se přidání zkusí');
  assert.equal(connects, 1);
});

test('B4-INT-3: dokončení připojení Google chce heslo aplikace, žádost o souhlas zůstane platná', async t => {
  const app = await createTestApp({ modules: [google], fetchImpl: fakeFetch(() => null) });
  t.after(() => app.close());
  await app.setup();
  const start = await app.post('/api/google/mail/zacit', { clientId: '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com', clientSecret: 'GOCSPX-ukazkovyTajnyKlic000000000' });
  assert.equal(start.status, 200, start.text);
  const state = new URL(start.json.url).searchParams.get('state');
  const r = await app.post('/api/google/mail/dokoncit', { url: `http://127.0.0.1:8421/?state=${state}&code=4/utocnik` });
  assert.deepEqual([r.status, r.json.code], [403, 'SUDO']);
  // po zadání hesla dokončení pokračuje (tady k výměně kódu u falešného Googlu, který neodpovídá)
  await app.sudo();
  const again = await app.post('/api/google/mail/dokoncit', { url: `http://127.0.0.1:8421/?state=${state}&code=4/utocnik` });
  assert.notEqual(again.json.code, 'EXPIRED', 'žádost o souhlas se odmítnutím bez sudo nesmí spotřebovat');
  assert.notEqual(again.status, 403);
});

test('B4-INT-4: zkouška Home Assistantu na neuložené adrese chce heslo, uložená adresa jde bez něj', async t => {
  const calls = [];
  const app = await createTestApp({ modules: [domacnost], fetchImpl: fakeFetch(req => { calls.push(String(req.url ?? req)); return null; }) });
  t.after(() => app.close());
  await app.setup();
  const r = await app.post('/api/domacnost/zkouska', { url: 'http://127.0.0.1:9/interni/admin', token: 'cokoli' });
  assert.deepEqual([r.status, r.json.code], [403, 'SUDO']);
  assert.equal(calls.length, 0, 'bez hesla nesmí odejít žádný požadavek');
  // uložená adresa (uložení chce sudo) se zkouší bez hesla dál
  await app.sudo();
  assert.equal((await app.put('/api/domacnost/pripojeni', { url: 'http://10.21.0.1:8123', token: 'dlouhodoby-token' })).status, 200);
});

test('B4-INT-5: čekající AI počítač nová žádost nepřepíše a karta ukáže otisk tokenu z párování', async t => {
  const app = await createTestApp();
  t.after(() => app.close());
  await app.setup();
  const code = (await app.post('/api/worker/kod')).json.code;
  const paired = await app.post('/worker/pair', { code, name: 'Muj-PC', version: '1.0' }, { token: null });
  assert.equal(paired.status, 200, paired.text);
  assert.match(paired.json.fingerprint, /^[0-9A-F]{4}-[0-9A-F]{4}$/);
  const again = await app.post('/api/worker/kod');
  assert.deepEqual([again.status, again.json.code], [409, 'WORKER_PENDING']);
  const view = (await app.get('/api/worker')).json;
  assert.equal(view.pending.fingerprint, paired.json.fingerprint);
  // skutečný stroj dál platí (útočník nemá kód, kterým by ho nahradil)
  const next = await app.post('/worker/next', {}, { token: paired.json.token, timeout: 3000 });
  assert.notEqual(next.status, 401);
});
