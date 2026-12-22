// Kontrakt google.request ↔ Pošta a Kalendář se skutečnými moduly a falešným Googlem (fakeFetch, žádná síť):
// příliš velká odpověď je GoogleError('TOO_LARGE') bez pozastavení připojení; Pošta i Kalendář ji zpracují vlastní
// hláškou. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import google from '../../finterm-terminal/hooks/moje/lib/mod/google.js';
import kalendar from '../../finterm-terminal/hooks/moje/lib/mod/kalendar.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

const T0 = Date.parse('2026-12-21T09:00:00.000Z');
const USER = 'jan.priklad@example.com';
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com', CLIENT_SECRET = 'GOCSPX-ukazkovyTajnyKlic000000000';
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
/** Odpověď o `bytes` bajtech po 1 MB (velký obsah se nedrží v paměti najednou). */
const huge = bytes => {
  const chunk = new Uint8Array(1024 * 1024).fill(0x61);
  let left = bytes;
  return new Response(new ReadableStream({ pull(c) { if (left <= 0) { c.close(); return; } const n = Math.min(left, chunk.length); left -= n; c.enqueue(chunk.subarray(0, n)); } }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const sleep = ms => new Promise(r => { setTimeout(r, ms); });
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`nedočkal jsem se: ${what}`); await sleep(20); }
}

/** Falešný Google: token, Gmail (zpráva m1 má raw nad strop, strom částí malý) a Kalendář (primary nad 40 MB). */
function fakeGoogle(log) {
  const codes = new Map();
  let seq = 0;
  const b64 = s => Buffer.from(s).toString('base64url');
  const impl = fakeFetch(async (url, init) => {
    const u = new URL(url);
    if (u.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(init.body);
      if (body.get('grant_type') === 'authorization_code') return json(200, { access_token: `ya29.x${++seq}`, expires_in: 3599, token_type: 'Bearer', scope: codes.get(body.get('code')), refresh_token: `1//r${seq}` });
      return json(200, { access_token: `ya29.x${++seq}`, expires_in: 3599, token_type: 'Bearer' });
    }
    log.push(u.pathname + u.search);
    if (u.hostname === 'gmail.googleapis.com') {
      const p = u.pathname.replace('/gmail/v1/users/me', '');
      if (p === '/profile') return json(200, { emailAddress: USER });
      if (p === '/messages') return json(200, { messages: [{ id: 'm1', threadId: 't1' }] });
      if (p === '/messages/m1' && u.searchParams.get('format') === 'minimal') return json(200, { id: 'm1', threadId: 't1', labelIds: ['INBOX'], sizeEstimate: 40_000, internalDate: String(T0 - 3600_000) });
      // odhad velikosti nesedí: raw je nad strop Pošty (~5,6 MB), strom částí je malý
      if (p === '/messages/m1' && u.searchParams.get('format') === 'raw') return huge(6 * 1024 * 1024);
      if (p === '/messages/m1' && u.searchParams.get('format') === 'full') {
        return json(200, { id: 'm1', threadId: 't1', payload: { partId: '', mimeType: 'text/plain', headers: [{ name: 'From', value: 'Spolek Příklad <spolek@example.org>' }, { name: 'To', value: USER }, { name: 'Subject', value: 'Fotky z výletu' }, { name: 'Message-ID', value: '<v1@example.org>' }, { name: 'Content-Type', value: 'text/plain; charset=utf-8' }], body: { size: 20, data: b64('Dobrý den, posíláme fotky.') } } });
      }
      return json(404, {});
    }
    if (u.pathname.endsWith('/calendarList/primary')) return json(200, { id: USER, summary: 'Jan Příklad', primary: true });
    if (u.pathname.endsWith('/calendarList')) return json(200, { items: [{ id: USER, summary: 'Jan Příklad', primary: true }, { id: 'rodina@group.calendar.google.com', summary: 'Rodina' }] });
    if (u.pathname.includes('/calendars/primary/events')) return huge(41 * 1024 * 1024);
    if (u.pathname.includes('/calendars/rodina%40group.calendar.google.com/events')) {
      return json(200, { items: [{ id: 'e1', status: 'confirmed', summary: 'Narozeniny babičky', start: { date: '2026-12-28' }, end: { date: '2026-12-29' } }], nextSyncToken: 'sync1' });
    }
    if (u.hostname === 'www.googleapis.com' && u.pathname === '/maly') return json(200, { a: 'x'.repeat(2000) });
    return json(404, {});
  });
  impl.codes = codes;
  return impl;
}

async function connect(t, service, codes) {
  const z = (await t.post(`/api/google/${service}/zacit`, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
  const auth = new URL(z.url), code = `4/0Akod-${service}`;
  codes.set(code, auth.searchParams.get('scope'));
  const back = new URL(auth.searchParams.get('redirect_uri'));
  for (const [k, v] of [['state', auth.searchParams.get('state')], ['code', code], ['scope', auth.searchParams.get('scope')]]) back.searchParams.set(k, v);
  await t.sudo(); const r = await t.post(`/api/google/${service}/dokoncit`, { url: back.href });
  assert.equal(r.status, 200, r.text);
}

async function app(t) {
  const log = [];
  const fetchImpl = fakeGoogle(log);
  const a = await createTestApp({ clock: fakeClock(T0), fetchImpl, modules: [google, createPosta(), kalendar] });
  t.after(a.close);
  await a.setup();
  return { a, log, codes: fetchImpl.codes };
}

test('google.request: odpověď nad maxBytes = GoogleError TOO_LARGE s maxBytes, připojení se nepozastaví (revize)', async t => {
  const { a, codes } = await app(t);
  await connect(a, 'calendar', codes);
  const err = await a.ctx.api.google.request('calendar', 'https://www.googleapis.com/maly', { maxBytes: 1000 }).then(() => null, e => e);
  assert.equal(err?.name, 'GoogleError');
  assert.deepEqual([err.code, err.maxBytes], ['TOO_LARGE', 1000]);
  assert.match(err.message, /větší/);
  const ok = await a.ctx.api.google.request('calendar', 'https://www.googleapis.com/maly');
  assert.equal(ok.status, 200, 'další požadavek hned projde (žádná prodleva TEMP)');
});

test('Pošta (Gmail): raw nad strop → načte se strom částí; zpráva se uloží a nic se nepozastaví (revize)', async t => {
  const { a, codes, log } = await app(t);
  await connect(a, 'mail', codes);
  assert.equal((await a.post('/api/posta/zdroje', { kind: 'gmail' })).status, 200);
  const list = await until(async () => { const r = (await a.get('/api/posta/zpravy')).json; return r.total === 1 ? r : null; }, 'zpráva z Gmailu');
  assert.equal(list.items[0].subject, 'Fotky z výletu');
  assert.ok(log.some(x => x.includes('format=raw')) && log.some(x => x.includes('format=full')));
  const again = (await a.post('/api/posta/nacist')).json;
  assert.equal(again.results[0].error, null, 'zdroj bez chyby, Google nepozastavený');
  assert.ok(!a.logs.some(l => /RATE/.test(l)), a.logs.filter(l => /posta|google/.test(l)).join('; '));
});

test('Kalendář Google: stránka nad 40 MB → vlastní hláška u kalendáře, další kalendář Google se načte hned (revize)', async t => {
  const { a, codes } = await app(t);
  await connect(a, 'calendar', codes);
  const big = (await a.post('/api/kalendar/kalendare', { kind: 'google', name: 'Můj', googleId: 'primary' })).json;
  const calOf = async id => (await a.get('/api/kalendar/kalendare')).json.items.find(x => x.id === id);
  const failed = await until(async () => { const c = await calOf(big.id); return c?.state === 'chyba' ? c : null; }, 'chyba velkého kalendáře', 20_000);
  assert.equal(failed.error.code, 'TOO_LARGE');
  assert.match(failed.error.message, /příliš velkou odpověď/);
  const small = (await a.post('/api/kalendar/kalendare', { kind: 'google', name: 'Rodina', googleId: 'rodina@group.calendar.google.com' })).json;
  const ok = await until(async () => { const c = await calOf(small.id); return c && c.state !== 'ceka' ? c : null; }, 'malý kalendář');
  assert.equal(ok.state, 'ok', JSON.stringify(ok.error));
  assert.equal(ok.count, 1);
});
