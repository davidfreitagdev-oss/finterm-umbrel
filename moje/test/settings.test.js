import test from 'node:test';
import assert from 'node:assert/strict';
import { createFetch, isPrivateIp } from '../../finterm-terminal/hooks/moje/lib/fetch.js';
import { createTestApp, fakeFetch } from './helpers.js';

const ntfy = (url, extra = {}) => ({ notify: { channel: 'ntfy', ntfy: { url, topic: 'moje-zpravy', ...extra } } });

async function ready(t, options) {
  const app = await createTestApp(options);
  t.after(app.close);
  await app.setup();
  return app;
}

test('výchozí hodnoty, částečná změna a trvalost', async t => {
  const app = await ready(t);
  const d = (await app.get('/api/nastaveni')).json;
  assert.equal(d.lockMinutes, 15);
  assert.equal(d.notify.channel, 'none');
  assert.equal(d.notify.details, false);
  assert.deepEqual(d.me, { name: '', signature: '', replyTone: 'vykani' });
  assert.deepEqual(d.home, {});
  const r = await app.put('/api/nastaveni', { me: { name: 'Jana Vzorová' }, weekly: { enabled: true } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.me, { name: 'Jana Vzorová', signature: '', replyTone: 'vykani' });
  assert.deepEqual(r.json.weekly, { enabled: true, day: 7, time: '18:00' });
  await app.restart();
  assert.equal((await app.get('/api/nastaveni')).status, 401);
  assert.throws(() => app.ctx.settings.get(), e => e.code === 'LOCKED');
  assert.equal(app.ctx.settings.peek(), null);
  await app.unlock();
  assert.equal(app.ctx.settings.get().me.name, 'Jana Vzorová');
});

test('neplatné hodnoty nic neuloží a řeknou, které pole', async t => {
  const app = await ready(t);
  for (const [body, field] of [
    [{ lockMinutes: 4 }, 'lockMinutes'], [{ lockMinutes: 121 }, 'lockMinutes'], [{ strict: 'ano' }, 'strict'], [{ neznamy: 1 }, 'neznamy'], [{ me: { replyTone: 'x' } }, 'me.replyTone'], [{ me: null }, 'me'], [{ me: { x: 1 } }, 'me.x'],
    [{ brief: { time: '25:00' } }, 'brief.time'], [{ weekly: { day: 0 } }, 'weekly.day'], [{ notify: { channel: 'email' } }, 'notify.channel'], [{ notify: { quietFrom: '7:00' } }, 'notify.quietFrom'],
    [ntfy('ftp://ntfy.example'), 'notify.ntfy.url'], [ntfy('https://jmeno:heslo@ntfy.example'), 'notify.ntfy.url'], [ntfy('nesmysl'), 'notify.ntfy.url'], [{ notify: { ntfy: { topic: 'a/b' } } }, 'notify.ntfy.topic'],
    [{ notify: { telegram: { token: 'spatny' } } }, 'notify.telegram.token'], [{ notify: { webhook: { url: 'javascript:alert(1)' } } }, 'notify.webhook.url'], [{ home: { x: 'a'.repeat(70_000) } }, 'home'],
  ]) {
    const r = await app.put('/api/nastaveni', body);
    assert.equal(r.status, 422, JSON.stringify(body).slice(0, 80));
    assert.equal(r.json.field, field);
  }
  assert.equal((await app.put('/api/nastaveni', [])).status, 422);
  assert.equal(app.ctx.col('settings').get('settings'), null);
  assert.equal((await app.put('/api/nastaveni', { notify: { quietFrom: null, quietTo: '' } })).status, 200);
});

test('tajné údaje ven jen jako {set:true}; maska zpět je ponechá, prázdná hodnota smaže', async t => {
  const app = await ready(t);
  const r = await app.put('/api/nastaveni', { notify: { channel: 'ntfy', ntfy: { url: 'http://10.0.0.5:8080', topic: 'a', token: 'tk_tajne123' }, telegram: { token: '123:abcDEF', chatId: '42' } } });
  assert.deepEqual(r.json.notify.ntfy.token, { set: true });
  assert.deepEqual(r.json.notify.telegram.token, { set: true });
  assert.doesNotMatch(r.text, /tajne123|abcDEF/);
  const page = (await app.get('/api/nastaveni')).json;
  assert.equal((await app.put('/api/nastaveni', page)).status, 200, 'celá načtená podoba jde uložit zpět');
  assert.equal(app.ctx.settings.get().notify.ntfy.token, 'tk_tajne123');
  await app.sudo(); // přepis uloženého tématu a smazání tokenů chtějí heslo
  await app.put('/api/nastaveni', { notify: { ntfy: { topic: 'b' } } });
  assert.equal(app.ctx.settings.get().notify.ntfy.token, 'tk_tajne123');
  const off = await app.put('/api/nastaveni', { notify: { ntfy: { token: '' }, telegram: { token: null } } });
  assert.deepEqual([off.json.notify.ntfy.token, off.json.notify.telegram.token], [{ set: false }, { set: false }]);
  assert.equal(app.logs.join().includes('tajne123'), false);
});

test('tajný údaj se zahodí, když se změní schéma, host nebo port jeho serveru', async t => {
  const app = await ready(t);
  const token = () => app.ctx.settings.get().notify.ntfy.token;
  await app.sudo(); // změna uložené adresy upozornění chce heslo
  const reset = () => app.put('/api/nastaveni', ntfy('https://ntfy.example:8443/a', { token: 'tajny1' }));
  for (const url of ['https://ntfy.example:8443/jina/cesta', 'HTTPS://NTFY.example:8443']) {
    await reset();
    await app.put('/api/nastaveni', ntfy(url, { token: { set: true } }));
    assert.equal(token(), 'tajny1', url);
  }
  for (const url of ['http://ntfy.example:8443/a', 'https://ntfy.example/a', 'https://ntfy.example:8444/a', 'https://zly.example:8443/a', 'https://ntfy.example.zly.example:8443/a', '']) {
    for (const extra of [{}, { token: { set: true } }]) {
      await reset();
      const r = await app.put('/api/nastaveni', ntfy(url, extra));
      assert.equal(r.status, 200, url);
      assert.equal(token(), '', url);
    }
  }
  await reset();
  await app.put('/api/nastaveni', ntfy('https://novy.example', { token: 'tajny2' }));
  assert.equal(token(), 'tajny2');
});

test('volný oddíl home: názvy tajných polí se skryjí i bez schématu, vnořený údaj patří adrese nad ním', async t => {
  const app = await ready(t);
  const save = home => app.put('/api/nastaveni', { home });
  const r = await save({ ha: { url: 'http://10.0.0.8:8123', auth: { accessToken: 'tajneHA' }, rooms: ['a'] }, cams: [{ id: 'k1', url: 'http://10.0.0.9', password: 'kam1' }, { id: 'k2', url: 'http://10.0.0.10', password: 'kam2' }] });
  assert.doesNotMatch(r.text, /tajneHA|kam1|kam2/);
  assert.deepEqual(r.json.home.ha.auth, { accessToken: { set: true } });
  // přeházené pořadí a změna adresy jedné položky
  const [c1, c2] = r.json.home.cams;
  // změna uložené adresy (a tím zahození hesla) chce potvrzení heslem
  assert.equal((await save({ cams: [c2, { ...c1, url: 'http://10.0.0.99' }] })).json.code, 'SUDO');
  assert.equal(app.ctx.settings.get().home.cams[0].password, 'kam1');
  await app.sudo();
  await save({ cams: [c2, { ...c1, url: 'http://10.0.0.99' }] });
  let home = app.ctx.settings.get().home;
  assert.deepEqual(home.cams.map(c => [c.id, c.password]), [['k2', 'kam2'], ['k1', '']]);
  assert.equal(home.ha.auth.accessToken, 'tajneHA');
  await save({ ha: { url: 'http://10.0.0.7:8123' } });
  home = app.ctx.settings.get().home;
  assert.equal(home.ha.auth.accessToken, '');
  assert.deepEqual(home.ha.rooms, ['a']);
});

test('rozšíření nastavení modulem', async t => {
  const app = await ready(t, { modules: [{
    name: 'dum',
    init(ctx) {
      ctx.settings.extend('home', { type: 'object', properties: { url: { type: 'string', maxLength: 100 }, pin: { type: 'string', maxLength: 10, secret: true } } }, { url: '', pin: '' });
      ctx.settings.extend('posta', { type: 'object', properties: { days: { type: 'integer', minimum: 1 } } }, { days: 30 });
      assert.throws(() => ctx.settings.extend('posta', { type: 'object' }), /nejde přidat/);
      assert.throws(() => ctx.settings.extend('strict', { type: 'object' }), /nejde přidat/);
      assert.throws(() => ctx.settings.extend('spatny', { type: 'object', properties: { a: { type: 'integer' } } }, { a: 'x' }), /výchozí hodnoty/);
      assert.throws(() => ctx.settings.extend('Preklep', { type: 'object' }), /nejde přidat/);
    },
  }] });
  const r = await app.put('/api/nastaveni', { home: { url: 'http://10.0.0.8', pin: '1234' }, posta: { days: 7 } });
  assert.deepEqual(r.json.home, { url: 'http://10.0.0.8', pin: { set: true } });
  assert.equal(app.ctx.settings.get().posta.days, 7);
  assert.equal((await app.put('/api/nastaveni', { posta: { days: 0 } })).json.field, 'posta.days');
  assert.equal((await app.put('/api/nastaveni', { home: { neznam: 1 } })).status, 422);
});

test('zeslabení ochrany chce potvrzení heslem, zpřísnění ne; obojí je v auditu', async t => {
  const app = await ready(t);
  for (const body of [{ allowLan: true }, { lockMinutes: 30 }, { notify: { details: true } }]) assert.equal((await app.put('/api/nastaveni', body)).json.code, 'SUDO', JSON.stringify(body));
  assert.equal((await app.put('/api/nastaveni', { strict: true, lockMinutes: 10 })).status, 200);
  assert.equal((await app.put('/api/nastaveni', { strict: false })).json.code, 'SUDO');
  assert.equal(app.ctx.settings.get().strict, true);
  await app.sudo();
  assert.equal((await app.put('/api/nastaveni', { strict: false, allowLan: true, notify: { details: true } })).status, 200);
  const fields = (await app.get('/api/audit')).json.filter(x => x.kind === 'nastaveni.zabezpeceni').map(x => x.info.field).sort();
  assert.deepEqual(fields, ['allowLan', 'details', 'lockMinutes', 'strict', 'strict']);
});

test('současné změny se neztratí a vrácená kopie nejde pokazit', async t => {
  const app = await ready(t);
  await Promise.all([app.ctx.settings.set({ me: { name: 'A' } }), app.ctx.settings.set({ me: { signature: 'B' } }), app.ctx.settings.set({ home: { x: 1 } })]);
  const s = app.ctx.settings.get();
  assert.deepEqual([s.me.name, s.me.signature, s.home.x], ['A', 'B', 1]);
  s.me.name = 'změna v kopii';
  s.home.x = 2;
  assert.equal(app.ctx.settings.get().me.name, 'A');
  assert.equal(app.ctx.settings.get().home.x, 1);
});

test('upozornění odchází zvoleným kanálem na adresu z nastavení a ve výchozím stavu bez podrobností', async t => {
  const app = await ready(t, { fetchImpl: fakeFetch(() => ({ ok: true })) });
  const send = () => app.ctx.notify('posta', { title: 'Pošta', body: '3 e-maily čekají', detail: 'Od: Jan Vzor' });
  assert.equal((await send()).status, 'off');
  await app.put('/api/nastaveni', { notify: { channel: 'ntfy', ntfy: { url: 'http://10.0.0.5:8080/', topic: 'moje', token: 'tk1' }, telegram: { token: '1:a', chatId: '5' } } });
  assert.equal((await send()).status, 'sent');
  assert.equal(app.fetch.calls.length, 1, 'jen zvolený kanál');
  const [c] = app.fetch.calls;
  assert.equal(c.url, 'http://10.0.0.5:8080/moje');
  assert.equal(c.headers.Authorization, 'Bearer tk1');
  assert.doesNotMatch(String(c.body), /Vzor/);
  await app.sudo(); // přepnutí nastaveného kanálu chce heslo
  assert.equal((await app.put('/api/nastaveni', { notify: { channel: 'telegram' } })).status, 200);
  await send();
  assert.equal(app.fetch.calls[1].url, 'https://api.telegram.org/bot1:a/sendMessage');
  assert.equal(JSON.parse(app.fetch.calls[1].body).chat_id, '5');
});

// ───────────── ctx.fetch ─────────────

test('fetch public: soukromé adresy v jakémkoli zápisu a po překladu jména', async () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '100.64.0.1', '169.254.169.254', '192.168.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', '::ffff:10.0.0.1', '::ffff:a00:1', 'fd00::1', 'fe80::1', '64:ff9b::a00:1', '2002:a00:1::', '2001:0:1::', 'nesmysl']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateIp(ip), false, ip);

  const sent = [];
  const names = { 'verejne.example': [{ address: '93.184.216.34', family: 4 }], 'zrada.example': [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }], 'prazdne.example': [] };
  const f = createFetch({ lookup: async h => names[h] ?? Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' })), request: async (url, o) => { sent.push([url.href, o.addr?.address]); return { status: 200, headers: new Headers(), body: Buffer.from('{"a":1}') }; } });
  const r = await f('https://verejne.example/x');
  assert.deepEqual(await r.json(), { a: 1 });
  assert.deepEqual(sent, [['https://verejne.example/x', '93.184.216.34']], 'spojení jde na ověřenou adresu');
  for (const u of ['http://zrada.example', 'http://prazdne.example', 'http://127.0.0.1:8421/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://localhost/', 'http://umbrel/', 'http://umbrel.local/', 'http://x.ts.net/']) await assert.rejects(f(u), e => e.code === 'BLOCKED', u);
  await assert.rejects(f('http://neni.example'), e => e.code === 'NETWORK' && e.detail === 'ENOTFOUND');
  for (const u of ['ftp://verejne.example', 'http://a:b@verejne.example', 'nesmysl', 'file:///etc/passwd']) await assert.rejects(f(u), e => e.code === 'BAD_URL', u);
  assert.equal(sent.length, 1);
  assert.equal((await f('http://10.0.0.5:8123/api', { mode: 'configured' })).status, 200);
  await assert.rejects(f('https://verejne.example', { mode: 'jiny' }), TypeError);
});

test('fetch: přesměrování se ověřuje znovu, tajné hlavičky na jiný server nejdou, configured nesleduje', async () => {
  const seen = [];
  const f = createFetch({ fetchImpl: async (url, o) => {
    seen.push([url, o.headers.Authorization ?? null]);
    const to = { 'https://a.example/1': 'https://b.example/2', 'https://a.example/priv': 'http://10.0.0.1/', 'https://a.example/down': 'http://a.example/', 'https://a.example/loop': '/loop' }[url];
    return to ? new Response('', { status: 302, headers: { location: to } }) : new Response('konec');
  } });
  assert.equal(await (await f('https://a.example/1', { headers: { Authorization: 'Bearer x' } })).text(), 'konec');
  assert.deepEqual(seen, [['https://a.example/1', 'Bearer x'], ['https://b.example/2', null]]);
  await assert.rejects(f('https://a.example/priv'), e => e.code === 'BLOCKED');
  await assert.rejects(f('https://a.example/down'), e => e.code === 'BLOCKED');
  await assert.rejects(f('https://a.example/loop'), e => e.code === 'REDIRECTS');
  assert.equal((await f('https://a.example/1', { mode: 'configured' })).status, 302);
  assert.equal((await f('https://a.example/1', { method: 'POST', body: 'x' })).status, 302);
});

test('fetch: lhůta, zrušení, velikost, neplatný JSON; hláška neprozradí adresu', async () => {
  const hang = createFetch({ fetchImpl: () => new Promise(() => {}) });
  const started = performance.now();
  await assert.rejects(hang('https://a.example/tajny-token', { timeout: 50 }), e => e.code === 'TIMEOUT' && !e.message.includes('tajny'));
  assert.ok(performance.now() - started < 1000);
  await assert.rejects(hang('https://a.example', { signal: AbortSignal.abort() }), e => e.code === 'ABORTED');
  const big = createFetch({ fetchImpl: async () => new Response('x'.repeat(5000)) });
  await assert.rejects(big('https://a.example', { maxBytes: 1000 }), e => e.code === 'TOO_LARGE');
  await assert.rejects((await big('https://a.example')).json(), e => e.code === 'BAD_JSON');
  const down = createFetch({ fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed https://a.example/tajny'), { cause: { code: 'ECONNREFUSED' } }); } });
  await assert.rejects(down('https://a.example/tajny'), e => e.code === 'NETWORK' && e.detail === 'ECONNREFUSED' && !JSON.stringify([e.message, e.stack]).includes('tajny'));
});

test('fetch skutečným spojením: limit platí i na rozbalená data a na pomalou odpověď', async t => {
  const http = await import('node:http');
  const zlib = await import('node:zlib');
  const server = http.createServer((req, res) => {
    if (req.url === '/bomb') { res.setHeader('Content-Encoding', 'gzip'); res.end(zlib.gzipSync(Buffer.alloc(10_000_000))); return; }
    if (req.url === '/drip') { res.writeHead(200); const i = setInterval(() => res.write('x'), 20); res.on('close', () => clearInterval(i)); return; }
    if (req.url === '/cut') { res.writeHead(200, { 'Content-Length': 100 }); res.write('abc'); setTimeout(() => res.destroy(), 20); return; }
    const parts = [];
    req.on('data', d => parts.push(d)).on('end', () => { res.setHeader('Content-Encoding', 'gzip'); res.end(zlib.gzipSync(`${req.method}:${Buffer.concat(parts)}`)); });
  });
  await new Promise(r => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const f = createFetch();
  assert.equal(await (await f(`${base}/`, { mode: 'configured', method: 'POST', body: 'ahoj' })).text(), 'POST:ahoj');
  await assert.rejects(f(`${base}/bomb`, { mode: 'configured', maxBytes: 100_000 }), e => e.code === 'TOO_LARGE');
  await assert.rejects(f(`${base}/drip`, { mode: 'configured', timeout: 200 }), e => e.code === 'TIMEOUT');
  await assert.rejects(f(`${base}/cut`, { mode: 'configured' }), e => e.code === 'NETWORK');
  await assert.rejects(f(`${base}/`), e => e.code === 'BLOCKED');
});

test('ručně vyplňovaná pole nastavení: hláška říká, co opravit, a neopakuje zadanou hodnotu', async t => {
  const app = await ready(t);
  for (const [body, field, text] of [
    [{ notify: { ntfy: { topic: 'moje téma' } } }, 'notify.ntfy.topic', /písmena bez háčků a čárek, číslice, pomlčku a podtržítko, bez mezer\.$/],
    [{ notify: { ntfy: { token: 'tk_abc def' } } }, 'notify.ntfy.token', /nesmí obsahovat mezery/],
    [{ notify: { telegram: { token: 'spatny' } } }, 'notify.telegram.token', /123456789:ABC-def.*@BotFather\.$/],
    [{ notify: { telegram: { chatId: 'moje skupina' } } }, 'notify.telegram.chatId', /číslo chatu.*se zavináčem/],
    [{ notify: { quietFrom: '7:00' } }, 'notify.quietFrom', /ve tvaru HH:MM/],
    [{ brief: { time: '25:00' } }, 'brief.time', /ve tvaru HH:MM/],
  ]) {
    const r = await app.put('/api/nastaveni', body);
    assert.deepEqual([r.status, r.json.field], [422, field]);
    assert.match(r.json.error, text);
    assert.doesNotMatch(r.text, /téma|abc def|spatny|moje skupina|25:00/);
  }
});
