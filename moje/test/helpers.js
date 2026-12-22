// Společné pomůcky testů: aplikace v dočasné složce, falešné hodiny, falešný fetch a malý klient HTTP.
import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../finterm-terminal/hooks/moje/server.js';

export const PASSWORD = 'modrý kocour tančí 42';
export const START = Date.parse('2026-12-21T09:00:00.000Z');
export const FAST_KDF = { N: 16384, r: 8, p: 1 };
export const SEED = 'vymysleny-seed-aplikace-pro-testy-0123456789abcdef';

/** Lístek nebo propustka spočítané nezávisle na lib/vstup.js, stejně jako je vydává FinTerm (kind 'v1') a Moje ('p1'). */
export function proof({ seed = SEED, purpose = 'listek', kind = 'v1', exp, nonce = randomBytes(16).toString('base64url') }) {
  const text = `${kind}.${exp}.${nonce}`;
  const key = Buffer.from(hkdfSync('sha256', seed, '', `finterm/moje/${purpose}/v1`, 32));
  return `${text}.${createHmac('sha256', key).update(text).digest('base64url')}`;
}

export function tempDir(prefix = 'moje-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, remove: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

/** Falešné hodiny: `clock()` vrací čas, `clock.tick(ms)` ho posune, `clock.set(ts)` nastaví. */
export function fakeClock(start = START) {
  let now = start;
  const clock = () => now;
  clock.tick = ms => { now += ms; return now; };
  clock.set = ts => { now = ts; return now; };
  return clock;
}

/** Falešný fetch: `respond(url, init)` vrátí Response, objekt (JSON) nebo null (404). Požadavky zapisuje do `calls`. */
export function fakeFetch(respond = () => null) {
  const impl = async (url, init = {}) => {
    impl.calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ?? null });
    const out = await impl.respond(String(url), init);
    if (out instanceof Response) return out;
    return out === null || out === undefined ? new Response('', { status: 404 }) : new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  impl.calls = [];
  impl.respond = respond;
  return impl;
}

/**
 * Jeden požadavek. `target` jde na drát beze změny, `host` a `origin` jsou volitelné hlavičky.
 * → {status, headers, body:Buffer, text, json}
 */
export function request(port, method, target, { host = `localhost:${port}`, origin, token, headers = {}, body, json, timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = json !== undefined ? Buffer.from(JSON.stringify(json)) : body === undefined ? null : Buffer.from(body);
    const all = { Host: host, ...headers };
    const has = name => Object.keys(all).some(k => k.toLowerCase() === name);
    if (origin !== undefined) all.Origin = origin;
    if (token) all.Authorization = `Bearer ${token}`;
    if (json !== undefined && !has('content-type')) all['Content-Type'] = 'application/json';
    if (data && !has('content-length') && !has('transfer-encoding')) all['Content-Length'] = data.length;
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: all, agent: false, timeout }, res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('error', reject);
      res.on('end', () => resolve(result(res.statusCode, res.headers, Buffer.concat(parts))));
    });
    req.on('timeout', () => req.destroy(new Error('test: požadavek neskončil včas')));
    req.on('error', reject);
    req.end(data ?? undefined);
  });
}

function result(status, headers, body) {
  return { status, headers, body, get text() { return body.toString('utf8'); }, get json() { return JSON.parse(body.toString('utf8')); } };
}

/** Pošle přesně dané bajty a přečte všechno, než server zavře. `more(socket)` smí dál posílat. */
export function rawRequest(port, bytes, { more, timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const parts = [];
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('test: server spojení nezavřel')); }, timeout);
    const finish = error => {
      clearTimeout(timer);
      const text = Buffer.concat(parts).toString('latin1');
      const m = /^HTTP\/1\.1 (\d{3})/.exec(text);
      resolve({ status: m ? Number(m[1]) : null, text, error: error?.code ?? null });
    };
    let error = null;
    socket.on('connect', () => { socket.write(bytes); more?.(socket); });
    socket.on('data', d => parts.push(d));
    socket.on('error', e => { error = e; });
    socket.on('close', () => finish(error));
  });
}

/**
 * Spuštěná aplikace. `restart()` ji zastaví a znovu spustí nad stejnou složkou.
 * Bez `seed` server na loopbacku propustku nechce. Se `seed` si ji pomocník vyžádá sám a posílá ji s každým požadavkem;
 * `pass: null` ji u jednoho požadavku vynechá, `enter: false` ji nevyžádá vůbec.
 */
export async function createTestApp({ seed, enter = true, env = {}, modules = [], clock = fakeClock(), fetchImpl = fakeFetch(), dir, allowBrokenModules = false, ...options } = {}) {
  const temp = dir ? { dir, remove() {} } : tempDir();
  const logs = [];
  const t = { dir: temp.dir, clock, fetch: fetchImpl, logs, token: null, pass: null };

  async function boot() {
    const app = await createApp({ dataDir: temp.dir, env: seed === undefined ? env : { ...env, FINTERM_SEED: seed }, clock, fetchImpl, log: msg => { logs.push(String(msg)); }, modules, kdf: FAST_KDF, publicDir: path.join(temp.dir, 'public'), ...options });
    const broken = app.ctx.modules.find(m => !m.ok);
    if (broken && !allowBrokenModules) { await app.stop(); throw broken.error; }
    const { port } = await app.start(0, '127.0.0.1');
    Object.assign(t, { app, ctx: app.ctx, port });
  }

  t.request = (method, target, { pass = t.pass, ...opts } = {}) => request(t.port, method, target, { token: t.token, ...opts, headers: { ...(pass ? { 'X-Moje-Vstup': pass } : {}), ...opts.headers } });
  /** Čerstvý lístek; hodiny se posunou o 1 ms, protože lístek vydaný ve chvíli startu server odmítá. */
  t.ticket = () => { clock.tick?.(1); return proof({ seed, exp: clock() + 60_000 }); };
  t.enter = async () => {
    const r = await t.post('/api/vstup', { listek: t.ticket() }, { token: null, pass: null });
    if (r.status !== 200) throw new Error(`test: vstup skončil ${r.status}`);
    t.pass = r.json.propustka;
    return r.json;
  };
  t.get = (target, opts) => t.request('GET', target, opts);
  t.post = (target, json = {}, opts = {}) => t.request('POST', target, { json, ...opts });
  t.put = (target, json, opts = {}) => t.request('PUT', target, { json, ...opts });
  t.del = (target, opts) => t.request('DELETE', target, opts);
  t.raw = (bytes, opts) => rawRequest(t.port, bytes, opts);
  t.upload = (body, { comp = 'private', name = 'soubor.bin', ...opts } = {}) => t.request('POST', `/api/blobs?comp=${comp}`, { body, ...opts, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), ...opts.headers } });
  /** Založí trezor a přihlásí se; vrací odpověď se záchranným klíčem. */
  t.setup = async (password = PASSWORD) => {
    const r = await t.post('/api/setup', { password }, { token: null });
    if (r.status !== 200) throw new Error(`test: založení skončilo ${r.status}`);
    t.token = r.json.token;
    return r.json;
  };
  t.unlock = async (password = PASSWORD) => {
    const r = await t.post('/api/unlock', { password }, { token: null });
    if (r.status === 200) t.token = r.json.token;
    return r;
  };
  t.sudo = (password = PASSWORD) => t.post('/api/potvrdit', { password });
  t.restart = async () => { await t.app.stop(); t.token = null; await boot(); };
  t.close = async () => { await t.app.stop(); temp.remove(); };

  try { await boot(); } catch (e) { temp.remove(); throw e; }
  if (seed !== undefined && enter) { try { await t.enter(); } catch (e) { await t.close(); throw e; } }
  return t;
}
