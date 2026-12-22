// Modul google: OAuth Desktop klient s PKCE S256 a ručním vložením adresy, kontrola oprávnění, obnova tokenu,
// invalid_grant → „znovu“, přechodné chyby s prodlevou, povolení hostitelé a metody, odpojení s odvoláním u Googlu.
// Google je falešný (fakeFetch), žádná síť.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestApp, fakeFetch, fakeClock, PASSWORD } from './helpers.js';
// Vlastní server IMAP a dokončení připojení Google chtějí heslo aplikace: vlastní relace se sudo, hlavní relace testu zůstane bez něj
const sudoToken = async t => { const token = (await t.post('/api/unlock', { password: PASSWORD }, { token: null })).json.token; await t.post('/api/potvrdit', { password: PASSWORD }, { token }); return token; };
import google, { SCOPES, REDIRECT_URI } from '../../finterm-terminal/hooks/moje/lib/mod/google.js';

const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-ukazkovyTajnyKlic000000000';
const json = (status, obj, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Falešný Google: autorizační kódy, tokeny, odvolání a pár čtecích adres. */
function fakeGoogle() {
  const g = { codes: new Map(), access: new Set(), dead: new Set(), revoked: [], refreshCalls: 0, seq: 0, api: [], grant: null, expiresIn: null, failApi: null };
  g.fetch = fakeFetch(async (url, init) => {
    const u = new URL(url);
    const body = typeof init.body === 'string' ? new URLSearchParams(init.body) : null;
    if (u.href === 'https://oauth2.googleapis.com/token') {
      assert.equal(init.method, 'POST');
      if (body.get('client_id') !== CLIENT_ID || body.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
      if (body.get('grant_type') === 'authorization_code') {
        const c = g.codes.get(body.get('code'));
        if (!c) return json(400, { error: 'invalid_grant' });
        g.codes.delete(body.get('code'));
        const challenge = createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url');
        if (challenge !== c.challenge || body.get('redirect_uri') !== REDIRECT_URI) return json(400, { error: 'invalid_grant' });
        const access = `ya29.a${++g.seq}`;
        g.access.add(access);
        return json(200, { access_token: access, expires_in: 3599, token_type: 'Bearer', scope: g.grant ?? c.scope, ...(g.noRefresh ? {} : { refresh_token: `1//r${g.seq}` }), ...(g.expiresIn ? { refresh_token_expires_in: g.expiresIn } : {}) });
      }
      if (body.get('grant_type') === 'refresh_token') {
        g.refreshCalls++;
        if (g.delay) await new Promise(r => setTimeout(r, g.delay));
        if (g.down) return json(503, { error: 'backend' });
        if (g.dead.has(body.get('refresh_token'))) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        const access = `ya29.a${++g.seq}`;
        g.access.add(access);
        return json(200, { access_token: access, expires_in: 3599, token_type: 'Bearer' });
      }
    }
    if (u.href === 'https://oauth2.googleapis.com/revoke') { g.revoked.push(body.get('token')); return json(200, {}); }
    const token = /^Bearer (.+)$/.exec(init.headers?.Authorization ?? '')?.[1];
    g.api.push({ url: u.href, method: init.method ?? 'GET', token });
    if (!g.access.has(token)) return json(401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
    if (g.failApi) return g.failApi(u);
    if (u.pathname === '/v4/users/me/identity') return json(200, { name: 'users/me/identity', healthUserId: '111' });
    if (u.pathname === '/gmail/v1/users/me/profile') return json(200, { emailAddress: 'jan.priklad@example.com', historyId: '1' });
    if (u.pathname === '/calendar/v3/users/me/calendarList/primary') return json(200, { id: 'jan.priklad@example.com' });
    return json(200, { ok: true });
  });
  /** Co by udělal prohlížeč: souhlas → adresa 127.0.0.1 s kódem. */
  g.consent = (authUrl, { scope } = {}) => {
    const a = new URL(authUrl);
    const code = `4/0Akod${++g.seq}`;
    g.codes.set(code, { challenge: a.searchParams.get('code_challenge'), scope: scope ?? a.searchParams.get('scope') });
    const back = new URL(a.searchParams.get('redirect_uri'));
    back.searchParams.set('state', a.searchParams.get('state'));
    back.searchParams.set('code', code);
    back.searchParams.set('scope', scope ?? a.searchParams.get('scope'));
    back.searchParams.set('iss', 'https://accounts.google.com');
    return back.href;
  };
  return g;
}

async function ready(t, { clock = fakeClock() } = {}) {
  const g = fakeGoogle();
  const app = await createTestApp({ modules: [google], fetchImpl: g.fetch, clock });
  t.after(app.close);
  await app.setup();
  return { app, g, clock };
}

/** Posune hodiny; po delší nečinnosti relace vyprší, proto se znovu přihlásí. */
async function wait(app, clock, ms) {
  clock.tick(ms);
  if (ms >= 15 * 60_000) assert.equal((await app.unlock()).status, 200);
}

async function connect(app, g, service = 'health', opts = {}) {
  const r = await app.post(`/api/google/${service}/zacit`, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  assert.equal(r.status, 200, r.text);
  const done = await app.post(`/api/google/${service}/dokoncit`, { url: g.consent(r.json.url, opts) }, { token: await sudoToken(app) });
  return done;
}

test('výchozí stav: tři nepřipojené služby, adresa pro návrat a odkazy průvodce', async t => {
  const { app } = await ready(t);
  const r = await app.get('/api/google');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.services.map(s => [s.service, s.state]), [['health', 'nepripojeno'], ['calendar', 'nepripojeno'], ['mail', 'nepripojeno']]);
  assert.equal(r.json.redirectUri, 'http://127.0.0.1:8421/');
  assert.equal(r.json.links.personal, 'https://console.cloud.google.com/auth/overview/personal');
  assert.deepEqual(r.json.services[0].clientSecret, { set: false });
  assert.equal((await app.get('/api/google', { token: null })).status, 401);
});

test('začátek: PKCE S256, state, offline přístup, souhlas a jen čtecí oprávnění dané služby', async t => {
  const { app } = await ready(t);
  assert.equal((await app.post('/api/google/health/zacit', {})).json.field, 'clientId');
  assert.equal((await app.post('/api/google/health/zacit', { clientId: CLIENT_ID })).json.field, 'clientSecret');
  assert.equal((await app.post('/api/google/health/zacit', { clientId: 'neco', clientSecret: CLIENT_SECRET })).status, 422);
  assert.equal((await app.post('/api/google/health/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, navic: 1 })).status, 422);
  assert.equal((await app.post('/api/google/drive/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).status, 404);
  for (const service of ['health', 'calendar', 'mail']) {
    const r = await app.post(`/api/google/${service}/zacit`, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    assert.equal(r.status, 200);
    const u = new URL(r.json.url);
    assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    const q = u.searchParams;
    assert.equal(q.get('client_id'), CLIENT_ID);
    assert.equal(q.get('redirect_uri'), 'http://127.0.0.1:8421/');
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.match(q.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.match(q.get('state'), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(q.get('access_type'), 'offline');
    assert.equal(q.get('prompt'), 'consent');
    assert.equal(q.get('include_granted_scopes'), null);
    assert.deepEqual(q.get('scope').split(' '), SCOPES[service]);
    for (const s of q.get('scope').split(' ')) assert.match(s, /\.readonly$/, 'nikdy oprávnění, které umí měnit nebo odesílat');
    assert.ok(!r.text.includes(CLIENT_SECRET), 'tajný klíč nejde do prohlížeče');
  }
  assert.deepEqual(SCOPES.mail, ['https://www.googleapis.com/auth/gmail.readonly']);
});

test('dokončení: ověření adresy, state, chyby souhlasu a výměna kódu s verifierem', async t => {
  const { app, g } = await ready(t);
  const start = (await app.post('/api/google/health/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
  const good = g.consent(start.url);
  const variant = fn => { const u = new URL(good); fn(u); return u.href; };
  const bad = async (url, code) => { await app.sudo(); const r = await app.post('/api/google/health/dokoncit', { url }); assert.equal(r.status, 422, url); assert.equal(r.json.field, 'url'); if (code) assert.equal(r.json.code, code); return r; };
  await bad('nesmysl');
  await bad(variant(u => { u.port = '9999'; }));
  await bad(variant(u => { u.hostname = 'localhost'; }));
  await bad(variant(u => { u.searchParams.delete('state'); }), 'STATE');
  await bad(variant(u => { u.searchParams.set('state', 'x'.repeat(43)); }), 'STATE');
  await bad(variant(u => { u.searchParams.set('iss', 'https://example.com'); }), 'ISSUER');
  await bad(variant(u => { u.searchParams.delete('code'); }));
  // samotný kód bez adresy nestačí
  await bad(new URL(good).searchParams.get('code'));
  assert.equal(g.refreshCalls + g.api.length, 0, 'nic neodešlo ke Googlu');

  await app.sudo(); const r = await app.post('/api/google/health/dokoncit', { url: good });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, 'pripojeno');
  assert.deepEqual(r.json.missing, []);
  assert.deepEqual(r.json.clientSecret, { set: true });
  // jednorázové: stejnou adresu podruhé už nic nečeká
  await app.sudo(); assert.equal((await app.post('/api/google/health/dokoncit', { url: good })).json.code, 'EXPIRED');

  // odmítnutý souhlas ukončí rozpracované připojení
  const s2 = (await app.post('/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
  const denied = new URL('http://127.0.0.1:8421/');
  denied.searchParams.set('error', 'access_denied');
  denied.searchParams.set('state', new URL(s2.url).searchParams.get('state'));
  await app.sudo(); assert.equal((await app.post('/api/google/mail/dokoncit', { url: denied.href })).json.code, 'DENIED');
  await app.sudo(); assert.equal((await app.post('/api/google/mail/dokoncit', { url: g.consent(s2.url) })).json.code, 'EXPIRED');
});

test('žádost o připojení platí 15 minut', async t => {
  const { app, g, clock } = await ready(t);
  const s = (await app.post('/api/google/calendar/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
  await wait(app, clock, 15 * 60_000 + 1000);
  await app.sudo(); assert.equal((await app.post('/api/google/calendar/dokoncit', { url: g.consent(s.url) })).json.code, 'EXPIRED');
});

test('připojení: tajné údaje se nevrací, účet se ověří, audit bez obsahu', async t => {
  const { app, g } = await ready(t);
  assert.equal((await connect(app, g, 'mail')).status, 200);
  const all = await app.get('/api/google');
  const mail = all.json.services.find(s => s.service === 'mail');
  assert.equal(mail.state, 'pripojeno');
  assert.equal(mail.account, 'jan.priklad@example.com');
  assert.deepEqual(mail.scopes.map(s => s.granted), [true]);
  for (const secret of [CLIENT_SECRET, '1//r', 'ya29.']) assert.ok(!all.text.includes(secret), `odpověď nesmí obsahovat ${secret}`);
  for (const secret of [CLIENT_SECRET, '1//r', 'ya29.', 'Akod']) assert.ok(!app.logs.join('\n').includes(secret), 'nic tajného do logu');
  const audit = (await app.get('/api/audit')).json;
  assert.ok(audit.some(a => a.kind === 'sluzba.pripojena' && a.info.service === 'google.mail'));
  assert.ok(!JSON.stringify(audit).includes('example.com'));
  // druhé připojení ze stejného projektu: tajný klíč se vezme z uloženého klienta
  const r = await app.post('/api/google/calendar/zacit', { clientId: CLIENT_ID, clientSecret: { set: true } });
  assert.equal(r.status, 200);
  await app.sudo(); assert.equal((await app.post('/api/google/calendar/dokoncit', { url: g.consent(r.json.url) })).json.account, 'jan.priklad@example.com');
});

test('vrácená oprávnění: širší se odmítne a odvolá, částečné se ukáže, žádné nestačí', async t => {
  const { app, g } = await ready(t);
  g.grant = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
  const r1 = await connect(app, g, 'mail');
  assert.equal(r1.status, 422);
  assert.equal(r1.json.code, 'SCOPE');
  assert.equal(g.revoked.length, 1, 'token se hned odvolá');
  assert.equal((await app.get('/api/google')).json.services[2].state, 'nepripojeno');

  g.grant = `${SCOPES.health[0]} ${SCOPES.health[2]} openid`;
  const r2 = await connect(app, g, 'health');
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.json.missing, ['Tep, HRV, SpO₂, dech, teplota, váha', 'Náramek: poslední synchronizace a baterie']);
  assert.deepEqual(app.ctx.api.google.status().health.scopes, [SCOPES.health[0], SCOPES.health[2]]);

  g.grant = 'openid email';
  const r3 = await connect(app, g, 'calendar');
  assert.equal(r3.json.code, 'SCOPE');
});

test('omezená platnost obnovovacího tokenu: datum, vysvětlení a položka v Dnes před koncem', async t => {
  const { app, g, clock } = await ready(t);
  g.expiresIn = 604799;
  await connect(app, g, 'health');
  const h = (await app.get('/api/google')).json.services[0];
  assert.equal(h.expiresAt, new Date(clock() + 604799_000).toISOString());
  assert.match(h.expiresNote, /osobním režimu/);
  assert.equal((await app.get('/api/dnes')).json.items.filter(i => i.kind === 'pripojeni').length, 0);
  await wait(app, clock, 5 * 86_400_000);
  const items = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'pripojeni');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Přístup ke Googlu brzy vyprší');
});

test('request: hostitelé, jen čtení, přístupový token v paměti a obnova po vypršení', async t => {
  const { app, g, clock } = await ready(t);
  await connect(app, g, 'health');
  await connect(app, g, 'mail');
  const req = app.ctx.api.google.request;
  const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code; } };
  assert.equal(await code(req('health', 'https://example.com/v4/users/me/identity')), 'HOST');
  assert.equal(await code(req('health', 'http://health.googleapis.com/v4/users/me/identity')), 'HOST');
  assert.equal(await code(req('mail', 'https://health.googleapis.com/v4/users/me/identity')), 'HOST', 'každé připojení jen na svého hostitele');
  assert.equal(await code(req('mail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', body: {} })), 'METHOD');
  assert.equal(await code(req('mail', 'https://gmail.googleapis.com/gmail/v1/users/me/drafts', { method: 'POST', body: {} })), 'METHOD');
  assert.equal(await code(req('health', 'https://health.googleapis.com/v4/users/me/dataTypes/steps/dataPoints', { method: 'POST', body: {} })), 'METHOD');
  assert.equal(await code(req('calendar', 'https://www.googleapis.com/calendar/v3/users/me/calendarList')), 'NOT_CONNECTED');
  const before = g.api.length;
  const r = await req('health', 'https://health.googleapis.com/v4/users/me/dataTypes/steps/dataPoints:dailyRollUp', { method: 'POST', body: { windowSizeDays: 1 } });
  assert.equal(r.status, 200);
  assert.equal(g.api.length, before + 1);
  const refreshes = g.refreshCalls;
  await req('health', 'https://health.googleapis.com/v4/users/me/identity', { query: { pageSize: 10 } });
  assert.equal(g.refreshCalls, refreshes, 'platný přístupový token se znovu nepoužije obnova');
  assert.match(g.api.at(-1).url, /pageSize=10/);
  await wait(app, clock, 3600_000);
  await req('health', 'https://health.googleapis.com/v4/users/me/identity');
  assert.equal(g.refreshCalls, refreshes + 1, 'po hodině nový přístupový token');
  // 401 = jednou obnovit a zopakovat
  g.access.clear();
  const again = await req('health', 'https://health.googleapis.com/v4/users/me/identity');
  assert.equal(again.status, 200);
  assert.equal(g.refreshCalls, refreshes + 2);
});

test('invalid_grant: stav „znovu“, konec pokusů, položka v Dnes, data zůstávají', async t => {
  const { app, g, clock } = await ready(t);
  await connect(app, g, 'health');
  await wait(app, clock, 2 * 3600_000);
  for (let i = 1; i <= g.seq; i++) g.dead.add(`1//r${i}`);
  await assert.rejects(app.ctx.api.google.request('health', 'https://health.googleapis.com/v4/users/me/identity'), { code: 'REAUTH' });
  const calls = g.refreshCalls;
  await assert.rejects(app.ctx.api.google.request('health', 'https://health.googleapis.com/v4/users/me/identity'), { code: 'REAUTH' });
  assert.equal(g.refreshCalls, calls, 'po invalid_grant už se nezkouší');
  const h = (await app.get('/api/google')).json.services[0];
  assert.equal(h.state, 'znovu');
  assert.equal(h.lastError.code, 'invalid_grant');
  const items = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'pripojeni');
  assert.deepEqual(items.map(i => [i.title, i.urgency, i.link]), [['Znovu připojit Google', 2, '#/nastaveni/google']]);
  assert.match(items[0].sub, /Google Health/);
  assert.equal(app.ctx.api.google.status().health.state, 'znovu');
  // znovupřipojení bez zadávání klienta: uložené ID i tajný klíč
  const r = await app.post('/api/google/health/zacit', {});
  assert.equal(r.status, 200);
  await app.sudo(); assert.equal((await app.post('/api/google/health/dokoncit', { url: g.consent(r.json.url) })).json.state, 'pripojeno');
  assert.equal((await app.get('/api/dnes')).json.items.filter(i => i.kind === 'pripojeni').length, 0);
});

test('přechodné chyby (429, 503, limit, síť): prodleva, bez odpojení', async t => {
  const { app, g, clock } = await ready(t);
  await connect(app, g, 'health');
  const req = () => app.ctx.api.google.request('health', 'https://health.googleapis.com/v4/users/me/pairedDevices');
  g.failApi = () => json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, { 'retry-after': '120' });
  const e = await req().catch(x => x);
  assert.equal(e.code, 'TEMP');
  assert.equal(e.retryAt, new Date(clock() + 120_000).toISOString());
  const n = g.api.length;
  assert.equal((await req().catch(x => x)).code, 'TEMP');
  assert.equal(g.api.length, n, 'během prodlevy se nevolá');
  clock.tick(121_000);
  g.failApi = () => json(403, { error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } });
  assert.equal((await req().catch(x => x)).code, 'TEMP');
  await wait(app, clock, 10 * 60_000);
  g.failApi = () => json(403, { error: { code: 403, status: 'PERMISSION_DENIED' } });
  assert.equal((await req()).status, 403, 'jiná 403 jde volajícímu');
  g.failApi = null;
  assert.equal((await req()).status, 200);
  // výpadek tokenového serveru při obnově
  await wait(app, clock, 2 * 3600_000);
  g.down = true;
  assert.equal((await req().catch(x => x)).code, 'TEMP');
  assert.equal((await app.get('/api/google')).json.services[0].state, 'pripojeno', 'přechodná chyba neodpojuje');
});

test('odpojení: jen s heslem, odvolá token u Googlu a smaže ho; druhé připojení téhož projektu je potřeba obnovit', async t => {
  const { app, g } = await ready(t);
  await connect(app, g, 'health');
  await connect(app, g, 'calendar');
  const shared = (await app.get('/api/google')).json.services[0].sharedWith;
  assert.deepEqual(shared, ['calendar']);
  const r = await app.del('/api/google/health');
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'SUDO');
  assert.equal((await app.sudo()).status, 200);
  const d = await app.del('/api/google/health');
  assert.equal(d.status, 200);
  assert.equal(d.json.revoked, true);
  assert.deepEqual(d.json.affected, ['calendar']);
  assert.equal(g.revoked.length, 1);
  assert.match(g.revoked[0], /^1\/\/r/);
  const s = (await app.get('/api/google')).json.services;
  assert.equal(s[0].state, 'nepripojeno');
  assert.equal(s[1].state, 'znovu');
  assert.equal((await app.del('/api/google/health')).status, 404);
  const audit = (await app.get('/api/audit')).json;
  assert.ok(audit.some(a => a.kind === 'sluzba.odpojena' && a.info.service === 'google.health'));
});

test('zamčení části ops: přístupové tokeny zmizí z paměti, trasy chtějí odemčení', async t => {
  const { app, g } = await ready(t);
  await connect(app, g, 'health');
  const refreshes = g.refreshCalls;
  await app.post('/api/lock', { full: true });
  assert.equal((await app.get('/api/google')).status, 401);
  await app.unlock();
  await app.ctx.api.google.request('health', 'https://health.googleapis.com/v4/users/me/identity');
  assert.equal(g.refreshCalls, refreshes + 1, 'po odemčení nový přístupový token');
});

test('zamčení během obnovy přístupového tokenu: token se nezapamatuje a požadavek ke Googlu neodejde', async t => {
  const { app, g, clock } = await ready(t);
  await connect(app, g, 'health');
  await wait(app, clock, 2 * 3600_000);
  g.delay = 300;
  const calls = g.api.length;
  const pending = app.ctx.api.google.request('health', 'https://health.googleapis.com/v4/users/me/identity').then(r => `hotovo ${r.status}`, e => e.code ?? e.name);
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await app.post('/api/lock', { full: true })).status, 200);
  assert.equal(await pending, 'LOCKED');
  assert.equal(g.api.length, calls, 'po zamčení žádné volání API');
  g.delay = 0;
  await app.unlock();
  const refreshes = g.refreshCalls;
  const r = await app.ctx.api.google.request('health', 'https://health.googleapis.com/v4/users/me/identity');
  assert.equal(r.status, 200);
  assert.equal(g.refreshCalls, refreshes + 1, 'po odemčení nový přístupový token, ne ten z doby zamčení');
});

test('odmítnuté druhé připojení téhož projektu: kvůli chybějícím oprávněním se nic neodvolá, širší odvolá a ostatní označí „znovu“', async t => {
  const { app, g } = await ready(t);
  await connect(app, g, 'health');
  const svc = async () => (await app.get('/api/google')).json.services;
  // odvolání u Googlu ruší oprávnění celého projektu, tedy i Google Health
  g.grant = 'openid email';
  const r1 = await connect(app, g, 'calendar');
  assert.deepEqual([r1.status, r1.json.code], [422, 'SCOPE']);
  g.grant = null;
  g.noRefresh = true;
  const r2 = await connect(app, g, 'calendar');
  assert.deepEqual([r2.status, r2.json.code], [422, 'NO_REFRESH']);
  g.noRefresh = false;
  assert.deepEqual(g.revoked, [], 'Google Health zůstává platný');
  assert.deepEqual((await svc()).map(s => s.state), ['pripojeno', 'nepripojeno', 'nepripojeno']);
  // totéž u Gmailu se stejným klientem
  g.grant = 'openid email';
  const r3 = await connect(app, g, 'mail');
  assert.equal(r3.json.code, 'SCOPE');
  assert.equal(g.revoked.length, 0, 'Gmail tu má stejného klienta jako Google Health: neodvolat');
  // širší oprávnění: odvolat vždy, Google Health je pak potřeba připojit znovu a hláška to řekne
  g.grant = `${SCOPES.calendar.join(' ')} https://www.googleapis.com/auth/calendar.events`;
  const r4 = await connect(app, g, 'calendar');
  assert.deepEqual([r4.status, r4.json.code], [422, 'SCOPE']);
  assert.equal(g.revoked.length, 1);
  assert.match(r4.json.error, /Google Health/);
  assert.deepEqual((await svc()).map(s => s.state), ['znovu', 'nepripojeno', 'nepripojeno']);
  assert.ok((await app.get('/api/dnes')).json.items.some(i => i.title === 'Znovu připojit Google'));
});

test('odmítnuté připojení bez jiného připojení téhož projektu: nepoužitelný token se odvolá', async t => {
  const { app, g } = await ready(t);
  g.grant = 'openid email';
  const r = await connect(app, g, 'calendar');
  assert.equal(r.json.code, 'SCOPE');
  assert.equal(g.revoked.length, 1);
  assert.doesNotMatch(r.json.error, /Google Health/);
});

test('účet nepropojený s Google Health: chyba v nastavení i v Dnes, po propojení se sama zruší', async t => {
  const { app, g } = await ready(t);
  g.failApi = u => (u.pathname === '/v4/users/me/identity' ? json(400, { error: { code: 400, status: 'FAILED_PRECONDITION', details: [{ reason: 'ACCOUNT_NOT_LINKED' }] } }) : json(200, {}));
  assert.equal((await connect(app, g, 'health')).status, 200);
  const h = (await app.get('/api/google')).json.services[0];
  assert.equal(h.state, 'chyba');
  assert.match(h.lastError.message, /není propojený s aplikací Google Health/);
  const item = (await app.get('/api/dnes')).json.items.find(i => i.kind === 'pripojeni');
  assert.equal(item.title, 'Připojení Google hlásí chybu');
  g.failApi = null;
  await app.ctx.api.google.request('health', 'https://health.googleapis.com/v4/users/me/identity');
  assert.equal((await app.get('/api/google')).json.services[0].state, 'pripojeno');
  assert.equal((await app.get('/api/dnes')).json.items.filter(i => i.kind === 'pripojeni').length, 0);
});

test('rozpracované připojení: tentýž odkaz a ID klienta bez tajného klíče; nový začátek klíč nechce, state a PKCE má nové', async t => {
  const { app, g } = await ready(t);
  const mail = async () => { const r = await app.get('/api/google'); assert.ok(!r.text.includes(CLIENT_SECRET), 'tajný klíč nikdy'); return r.json.services.find(s => s.service === 'mail'); };
  assert.deepEqual([(await mail()).pending, (await mail()).retryClientId], [null, null]);
  const first = (await app.post('/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
  assert.deepEqual((await mail()).pending, { url: first.url, clientId: CLIENT_ID, expiresAt: first.expiresAt });
  assert.equal((await mail()).retryClientId, CLIENT_ID);

  // klíč patří jen témuž připojení a témuž klientovi
  assert.equal((await app.post('/api/google/calendar/zacit', { clientId: CLIENT_ID })).json.field, 'clientSecret');
  assert.equal((await app.post('/api/google/mail/zacit', { clientId: CLIENT_ID.replace('1234', '9999') })).json.field, 'clientSecret');
  assert.equal((await mail()).pending.url, first.url, 'odmítnutý začátek rozpracovaný pokus nezruší');

  const again = await app.post('/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: { set: true } });
  assert.equal(again.status, 200, again.text);
  assert.ok(!again.text.includes(CLIENT_SECRET));
  const q = u => new URL(u).searchParams;
  for (const k of ['state', 'code_challenge']) assert.notEqual(q(again.json.url).get(k), q(first.url).get(k), `${k} musí být nový`);
  await app.sudo();
  assert.equal((await app.post('/api/google/mail/dokoncit', { url: g.consent(first.url) })).json.code, 'STATE', 'starý odkaz už neplatí');
  // odkaz převzatý ze stavu (okno se zavřelo) připojení dokončí
  assert.equal((await app.post('/api/google/mail/dokoncit', { url: g.consent((await mail()).pending.url) })).json.state, 'pripojeno');
  assert.deepEqual([(await mail()).pending, (await mail()).retryClientId], [null, null], 'po připojení nezůstane nic rozpracovaného');
});

test('nepovedený souhlas: odkaz zanikne, klíč se pro nový začátek pamatuje; nesouhlasící klíč, vypršení a zamčení ho zahodí', async t => {
  const { app, g, clock } = await ready(t);
  const service = async s => (await app.get('/api/google')).json.services.find(x => x.service === s);
  const start = body => app.post('/api/google/health/zacit', body);
  const finish = async url => { await app.sudo(); return app.post('/api/google/health/dokoncit', { url }); };
  const s1 = (await start({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
  assert.equal((await finish(`${REDIRECT_URI}?error=access_denied&state=${new URL(s1.url).searchParams.get('state')}`)).json.code, 'DENIED');
  assert.deepEqual([(await service('health')).pending, (await service('health')).retryClientId], [null, CLIENT_ID]);
  assert.equal((await finish(g.consent(s1.url))).json.code, 'EXPIRED', 'state je jednorázový');
  assert.equal((await start({})).status, 200, 'nový začátek bez údajů vezme klienta z posledního pokusu');

  // Google klíč odmítl: znovu ho nepoužít
  const wrongKey = (await start({ clientId: CLIENT_ID, clientSecret: 'GOCSPX-jinyTajnyKlic0000000000' })).json;
  assert.equal((await finish(g.consent(wrongKey.url))).json.code, 'CLIENT');
  assert.equal((await service('health')).retryClientId, null);
  assert.equal((await start({ clientId: CLIENT_ID })).json.field, 'clientSecret');

  // po 15 minutách zmizí odkaz i klíč
  await start({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  await wait(app, clock, 15 * 60_000);
  assert.deepEqual([(await service('health')).pending, (await service('health')).retryClientId], [null, null]);
  assert.equal((await start({ clientId: CLIENT_ID })).json.field, 'clientSecret');

  // úplné zamčení klíč z paměti zahodí
  await start({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  await app.post('/api/lock', { full: true });
  await app.unlock();
  assert.deepEqual([(await service('health')).pending, (await service('health')).retryClientId], [null, null]);
});

test('neplatné ID klienta a tajný klíč: hláška řekne, jak vypadají a kde je najít', async t => {
  const { app } = await ready(t);
  const id = await app.post('/api/google/mail/zacit', { clientId: 'muj-klient', clientSecret: CLIENT_SECRET });
  assert.deepEqual([id.status, id.json.field], [422, 'clientId']);
  assert.match(id.text, /končí na \.apps\.googleusercontent\.com\. Najdete ho v konzoli Google Cloud/);
  const key = await app.post('/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: 'tajný klíč s mezerou' });
  assert.equal(key.json.field, 'clientSecret');
  assert.match(key.text, /ve staženém souboru JSON jako client_secret/);
  assert.doesNotMatch(id.text + key.text, /muj-klient|s mezerou/);
});
