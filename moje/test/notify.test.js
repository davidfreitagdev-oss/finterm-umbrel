import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotify, encodeHeader, inQuietHours, isOwnServer } from '../../finterm-terminal/hooks/moje/lib/notify.js';
import { LockedError } from '../../finterm-terminal/hooks/moje/lib/util.js';

const NTFY = 'http://100.64.0.7:8090/moje-tema';
const TOKEN = '123456:AAfiktivni_token-x';
const MIN = 60_000;
const cleanups = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function setup(settings, { at = '2026-12-21T12:00:00Z' } = {}) {
  const t = { now: Date.parse(at), logs: [], requests: [], settings, answer: () => ({ ok: true, status: 200 }), locked: false };
  const listeners = new Map();
  t.notify = createNotify({
    clock: () => t.now,
    log: (...a) => t.logs.push(a.join(' ')),
    settings: { get: () => { if (t.locked) throw new LockedError('ops'); return structuredClone(t.settings); } },
    fetch: async (url, opts) => {
      t.requests.push({ url, ...opts });
      return t.answer(url, opts);
    },
    on: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
  });
  t.fire = (name) => { for (const fn of listeners.get(name) ?? []) fn({}); };
  cleanups.push(() => t.notify.stop());
  return t;
}
const mail = (extra = {}) => ({ title: 'Faktura od Boženy Vymyšlené', body: '3 e-maily čekají na vyřízení', detail: 'Předmět: Doplatek za byt', ...extra });

test('ntfy: přesný požadavek a jen obecný text', async () => {
  const t = setup({ ntfy: { url: NTFY, token: 'tk_x' } });
  const r = await t.notify('posta', mail());
  assert.deepEqual(r, { sent: true, reason: null, status: 'sent', results: [{ channel: 'ntfy', ok: true, status: 200, error: null }] });
  const [{ signal, ...request }] = t.requests;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(request, {
    url: NTFY, mode: 'configured', method: 'POST', timeout: 10_000, maxBytes: 65_536, body: '3 e-maily čekají na vyřízení',
    headers: { Title: 'Moje', Priority: '3', Tags: 'bell', Authorization: 'Bearer tk_x' },
  });
});

test('Telegram a webhook: přesný požadavek, podrobnosti nikdy', async () => {
  const t = setup({ telegram: { token: TOKEN, chat: 42 }, webhook: { url: 'https://webhook.example/h' }, ntfy: { url: NTFY }, notify: { details: true } });
  const r = await t.notify('posta', mail({ priority: 'high' }));
  assert.equal(r.status, 'sent');
  const by = Object.fromEntries(t.requests.map((q, i) => [r.results[i].channel, q]));
  assert.equal(by.telegram.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(by.telegram.mode, 'public');
  assert.deepEqual(by.telegram.headers, { 'Content-Type': 'application/json' });
  assert.equal(by.telegram.body, '{"chat_id":"42","text":"Moje\\n3 e-maily čekají na vyřízení","disable_web_page_preview":true}');
  assert.equal(by.webhook.url, 'https://webhook.example/h');
  assert.deepEqual(JSON.parse(by.webhook.body), { source: 'moje', title: 'Moje', message: '3 e-maily čekají na vyřízení', ts: t.now });
  assert.equal(by.ntfy.headers.Title, '=?UTF-8?B?RmFrdHVyYSBvZCBCb8W+ZW55IFZ5bXnFoWxlbsOp?=');
  assert.equal(by.ntfy.headers.Priority, '4');
  assert.equal(by.ntfy.headers.Authorization, undefined);
  assert.equal(by.ntfy.body, '3 e-maily čekají na vyřízení\nPředmět: Doplatek za byt');
});

test('podrobnosti jen s volbou a jen na vlastní server', async () => {
  for (const [url, details, expected] of [
    [NTFY, false, false], [NTFY, true, true], [NTFY, 'true', false], ['https://ntfy.sh/tema', true, false], ['https://ntfy.example.com/tema', true, false],
    ['https://ntfy.pokus.ts.net/tema', true, true],
  ]) {
    const t = setup({ ntfy: { url }, notify: { details } });
    await t.notify('posta', mail());
    const sent = JSON.stringify(t.requests);
    assert.equal(sent.includes('Doplatek'), expected, `${url} ${details}`);
    assert.equal(t.requests[0].headers.Title !== 'Moje', expected);
  }
});

test('vlastní server se pozná jen podle neveřejné adresy', () => {
  for (const u of ['http://ntfy_server_1/t', 'http://localhost:80/t', 'http://192.168.1.5/t', 'http://10.21.0.9/t', 'http://[fd7a:115c:a1e0::1]/t', 'http://umbrel.local/t', 'http://2130706433/t']) assert.equal(isOwnServer(u), true, u);
  for (const u of ['https://ntfy.sh/t', 'https://ntfy.sh./t', 'http://8.8.8.8/t', 'https://ts.net.example/t', 'https://100.64.0.1.example.com/t', 'https://uzivatel@umbrel.local/t', 'ftp://umbrel.local/t', '', null]) assert.equal(isOwnServer(u), false, String(u));
});

test('hlavička s diakritikou se kóduje, konec řádku se do ní nedostane', async () => {
  assert.equal(encodeHeader('Ahoj'), 'Ahoj');
  assert.equal(encodeHeader('Žluť'), `=?UTF-8?B?${Buffer.from('Žluť').toString('base64')}?=`);
  const t = setup({ ntfy: { url: NTFY }, notify: { details: true } });
  await t.notify('x', { title: 'A\r\nX-Zlo: 1', body: 'řádek\njeden' });
  assert.equal(t.requests[0].headers.Title, 'A X-Zlo: 1');
  assert.equal(t.requests[0].body, 'řádek jeden');
});

test('nic nastaveného, neplatná adresa nebo token: nic neodejde', async () => {
  for (const s of [{}, { ntfy: { url: '' } }, { ntfy: { url: 'file:///etc/passwd' } }, { ntfy: { url: 'http://a:b@umbrel.local/t' } }, { telegram: { token: TOKEN } }, { telegram: { token: '1:A/../x', chat: '1' } }]) {
    const t = setup(s);
    assert.equal((await t.notify('x', { body: 'a' })).status, 'off');
    assert.equal(t.requests.length, 0);
  }
  const t = setup({ ntfy: { url: NTFY } });
  await assert.rejects(t.notify('x', { title: 'jen titulek' }), TypeError);
  t.locked = true;
  assert.equal((await t.notify('x', { body: 'a' })).status, 'locked');
  assert.equal(t.requests.length, 0);
});

test('chyba jednoho kanálu neovlivní druhý a adresa s tokenem se nikde neobjeví', async () => {
  const t = setup({ telegram: { token: TOKEN, chat: '42' }, webhook: { url: 'https://webhook.example/tajna-cesta' }, ntfy: { url: NTFY, token: 'tk_tajny' } });
  t.answer = (url) => {
    if (url.includes('telegram')) throw Object.assign(new Error(`spojení na ${url} selhalo`), { code: 'NETWORK' });
    return url.includes('webhook') ? { ok: false, status: 302 } : { ok: true, status: 200 };
  };
  const r = await t.notify('posta', mail());
  assert.equal(r.status, 'sent');
  assert.deepEqual(r.results, [
    { channel: 'ntfy', ok: true, status: 200, error: null },
    { channel: 'telegram', ok: false, status: null, error: 'NETWORK' },
    { channel: 'webhook', ok: false, status: 302, error: 'HTTP' },
  ]);
  const out = t.logs.join('\n') + JSON.stringify(r);
  for (const secret of [TOKEN, 'AAfiktivni', 'tajna-cesta', 'tk_tajny', 'e-maily', 'Božen', '100.64']) assert.ok(!out.includes(secret), secret);
});

test('časový limit 10 s platí, i když požadavek na přerušení nereaguje', async (c) => {
  c.mock.timers.enable({ apis: ['setTimeout'] });
  const t = setup({ ntfy: { url: NTFY } });
  t.answer = () => new Promise(() => {});
  const sending = t.notify('x', { body: 'a' });
  await new Promise((r) => { setImmediate(r); });
  c.mock.timers.tick(10_000);
  const r = await sending;
  assert.deepEqual(r.results, [{ channel: 'ntfy', ok: false, status: null, error: 'TIMEOUT' }]);
  assert.equal(t.requests[0].signal.aborted, true);
});

test('stejný klíč se v okně neopakuje, neúspěch se nepočítá', async () => {
  const t = setup({ ntfy: { url: NTFY } });
  t.answer = () => ({ status: 500 });
  assert.equal((await t.notify('posta', { body: 'a', dedupe: 'k' })).status, 'failed');
  t.answer = () => ({ status: 200 });
  const both = await Promise.all([t.notify('posta', { body: 'a', dedupe: 'k' }), t.notify('posta', { body: 'a', dedupe: 'k' })]);
  assert.deepEqual(both.map((r) => r.status), ['sent', 'duplicate']);
  assert.equal((await t.notify('ukoly', { body: 'a', dedupe: 'k' })).status, 'sent', 'klíč platí v rámci druhu');
  assert.equal((await t.notify('posta', { body: 'a' })).status, 'sent', 'bez klíče se nic nehlídá');
  t.now += 12 * 60 * MIN - 1;
  assert.equal((await t.notify('posta', { body: 'a', dedupe: 'k' })).status, 'duplicate');
  t.now += 1;
  assert.equal((await t.notify('posta', { body: 'a', dedupe: 'k' })).status, 'sent');
  assert.equal((await t.notify('posta', { body: 'a', dedupe: 'krátký', dedupeMs: MIN })).status, 'sent');
  t.now += MIN;
  assert.equal((await t.notify('posta', { body: 'a', dedupe: 'krátký', dedupeMs: MIN })).status, 'sent');
});

test('tiché hodiny: přes půlnoc, v rámci dne, hranice, vypnuto', () => {
  const at = (s) => Date.parse(`2026-12-21T${s}Z`);
  const night = { from: '22:00', to: '07:00' };
  assert.equal(inQuietHours(night, at('20:59:59')), false);
  assert.equal(inQuietHours(night, at('21:00:00')), true);
  assert.equal(inQuietHours(night, at('05:59:59')), true);
  assert.equal(inQuietHours(night, at('06:00:00')), false);
  assert.equal(inQuietHours({ from: '13:00', to: '14:00' }, at('12:30:00')), true);
  assert.equal(inQuietHours({ from: '13:00', to: '14:00' }, at('13:00:00')), false);
  assert.equal(inQuietHours(night, Date.parse('2026-07-01T20:00:00Z')), true, 'letní čas');
  for (const q of [null, {}, { from: '', to: '' }, { from: '22:00', to: '22:00' }, { from: '25:00', to: '07:00' }]) assert.equal(inQuietHours(q, at('23:00:00')), false);
});

const QUIET = { ntfy: { url: NTFY }, notify: { quiet: { from: '22:00', to: '07:00' } } };

test('v tichých hodinách se odkládá a ráno odejde jedno sloučené upozornění', async () => {
  const t = setup(QUIET, { at: '2026-12-21T22:00:00Z' });
  assert.equal((await t.notify('posta', { body: '3 e-maily čekají', dedupe: 'posta' })).status, 'deferred');
  assert.equal((await t.notify('ukoly', { body: '2 úkoly mají termín' })).status, 'deferred');
  assert.equal((await t.notify('posta', { body: '5 e-mailů čeká', dedupe: 'posta', priority: 'high' })).status, 'deferred');
  assert.equal((await t.notify('ukoly', { body: '2 úkoly mají termín' })).status, 'deferred');
  await t.notify.flush();
  assert.equal(t.requests.length, 0);
  t.now = Date.parse('2026-12-22T06:00:00Z');
  await Promise.all([t.notify.flush(), t.notify.flush()]);
  assert.equal(t.requests.length, 1);
  assert.equal(t.requests[0].body, '5 e-mailů čeká\n2 úkoly mají termín');
  assert.equal(t.requests[0].headers.Priority, '4');
  assert.equal((await t.notify('posta', { body: 'znovu', dedupe: 'posta' })).status, 'duplicate');
  await t.notify.flush();
  assert.equal(t.requests.length, 1);
});

test('odložená odejdou sama; časovač se po odeslání zruší', async (c) => {
  c.mock.timers.enable({ apis: ['setInterval'] });
  const t = setup(QUIET, { at: '2026-12-22T05:58:30Z' });
  await t.notify('posta', { body: 'a' });
  for (let i = 0; i < 5; i++) {
    t.now += MIN;
    c.mock.timers.tick(MIN);
    await new Promise((r) => { setImmediate(r); });
  }
  assert.equal(t.requests.length, 1);
  assert.equal(t.notify.status().deferred, 0);
});

test('klíč odeslaný před tichými hodinami se na ráno nezařadí', async () => {
  const t = setup(QUIET, { at: '2026-12-21T20:50:00Z' });
  await t.notify('posta', { body: 'a', dedupe: 'k' });
  t.now += 20 * MIN;
  assert.equal((await t.notify('posta', { body: 'a', dedupe: 'k' })).status, 'duplicate');
  assert.equal(t.notify.status().deferred, 0);
});

test('ranní odeslání se při výpadku zopakuje, ale ne donekonečna', async () => {
  const t = setup(QUIET, { at: '2026-12-21T22:00:00Z' });
  await t.notify('posta', { body: 'a', dedupe: 'k' });
  t.now += 9 * 60 * MIN;
  t.answer = () => ({ status: 503 });
  await t.notify.flush();
  assert.equal(t.notify.status().deferred, 1);
  t.answer = () => ({ status: 200 });
  await t.notify.flush();
  assert.equal(t.notify.status().deferred, 0);
  assert.equal(t.requests.length, 2);

  t.now = Date.parse('2026-12-22T22:00:00Z');
  await t.notify('posta', { body: 'b' });
  t.now += 9 * 60 * MIN;
  t.answer = () => ({ status: 503 });
  for (let i = 0; i < 8; i++) await t.notify.flush();
  assert.equal(t.requests.length, 2 + 5);
  assert.equal(t.notify.status().deferred, 0);
});

test('zamčené nastavení odložená nezahodí; po zavření části zmizí podrobnosti', async () => {
  const t = setup({ ...QUIET, notify: { ...QUIET.notify, details: true } }, { at: '2026-12-21T22:00:00Z' });
  await t.notify('posta', mail());
  await t.notify('ukoly', { title: 'Úkoly', body: '1 úkol' });
  t.fire('close:private');
  t.locked = true;
  t.now += 9 * 60 * MIN;
  await t.notify.flush();
  assert.equal(t.notify.status().deferred, 2);
  t.locked = false;
  t.fire('open:ops');
  await t.notify.flush();
  assert.equal(t.requests.length, 1);
  assert.equal(t.requests[0].body, '3 e-maily čekají na vyřízení\n1 úkol');
});

test('sloučení s podrobnostmi, mnoho položek a dlouhý text', async () => {
  const t = setup({ ...QUIET, notify: { ...QUIET.notify, details: true } }, { at: '2026-12-21T22:00:00Z' });
  await t.notify('posta', mail());
  await t.notify('ukoly', { title: 'Úkoly', body: '1 úkol' });
  t.now += 9 * 60 * MIN;
  await t.notify.flush();
  assert.equal(t.requests[0].body, 'Faktura od Boženy Vymyšlené: 3 e-maily čekají na vyřízení\nPředmět: Doplatek za byt\nÚkoly: 1 úkol');

  t.now = Date.parse('2026-12-22T22:00:00Z');
  for (let i = 0; i < 14; i++) await t.notify('x', { body: `upozornění ${i}`, detail: 'ř'.repeat(2000) });
  t.now += 9 * 60 * MIN;
  await t.notify.flush();
  assert.ok(Buffer.byteLength(t.requests[1].body) <= 3900);
  assert.ok(t.requests[1].body.endsWith('…'));

  t.settings.notify.details = false;
  t.now = Date.parse('2026-12-23T22:00:00Z');
  for (let i = 0; i < 14; i++) await t.notify('x', { body: `upozornění ${i}` });
  t.now += 9 * 60 * MIN;
  await t.notify.flush();
  const lines = t.requests[2].body.split('\n');
  assert.equal(lines.length, 11);
  assert.equal(lines[10], 'a další (4)');
});
