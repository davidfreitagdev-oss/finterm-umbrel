// Odchozí požadavky. Dva režimy:
//   public     – adresa z cizích dat; soukromé adresy se odmítnou i po překladu DNS a spojení jde na ověřenou adresu
//   configured – adresa, kterou zadal uživatel; soukromá síť je v pořádku, přesměrování se nesleduje
// Chybové hlášky neobsahují adresu: v cestě bývá token.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const MAX_REDIRECTS = 4;
const DEFAULT_TIMEOUT = 15_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

const MESSAGES = {
  BAD_URL: 'Adresa není platná. Povolené jsou jen adresy http:// a https:// bez přihlašovacích údajů.',
  BLOCKED: 'Adresa vede do soukromé sítě, požadavek se neodeslal.',
  TIMEOUT: 'Server neodpověděl včas.',
  TOO_LARGE: 'Odpověď serveru je příliš velká.',
  REDIRECTS: 'Server přesměrovává příliš mnohokrát.',
  NETWORK: 'Spojení se serverem se nepodařilo.',
  ABORTED: 'Požadavek byl zrušen.',
  BAD_JSON: 'Server neodpověděl platným JSON.',
};

export class FetchError extends Error {
  constructor(code, detail) {
    super(MESSAGES[code] ?? MESSAGES.NETWORK);
    this.name = 'FetchError';
    this.code = code;
    if (detail) this.detail = detail; // jen systémový kód (ECONNREFUSED…), nikdy adresa
  }
}

function isPrivateV4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

// IPv6 jako 8 čísel (libovolný zápis: „::“, vložená IPv4, zóna); nečitelné = null
function v6Words(ip) {
  let s = String(ip).toLowerCase().replace(/%.*$/, '');
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    if (!net.isIPv4(m[2])) return null;
    const p = m[2].split('.').map(Number);
    s = m[1] + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = h => (h ? h.split(':') : []);
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const words = [...head, ...Array(fill).fill('0'), ...tail].map(w => (/^[0-9a-f]{1,4}$/.test(w) ? parseInt(w, 16) : NaN));
  return words.length === 8 && words.every(Number.isFinite) ? words : null;
}

const v4From = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return isPrivateV4(ip);
  const w = v6Words(ip);
  if (!w) return true; // neznámý tvar se blokuje
  const zero = n => w.slice(0, n).every(x => x === 0);
  if (zero(8)) return true;
  if (zero(5) && w[5] === 0xffff) return isPrivateV4(v4From(w[6], w[7]));                  // ::ffff:a.b.c.d
  if (zero(4) && w[4] === 0xffff && w[5] === 0) return isPrivateV4(v4From(w[6], w[7]));    // ::ffff:0:a.b.c.d
  if (zero(6)) return true;                                                                // ::1, ::a.b.c.d
  if (w[0] === 0x64 && w[1] === 0xff9b) return w[2] !== 0 || w[3] !== 0 || w[4] !== 0 || w[5] !== 0 || isPrivateV4(v4From(w[6], w[7])); // NAT64
  if (w[0] === 0x2002) return isPrivateV4(v4From(w[1], w[2]));                             // 6to4
  if (w[0] === 0x2001 && w[1] === 0) return true;                                          // Teredo
  if (w[0] === 0x2001 && w[1] === 0xdb8) return true;                                      // dokumentační rozsah
  if (w[0] === 0x100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;               // zahazovací rozsah
  return (w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0 || (w[0] & 0xff00) === 0xff00;
}

function parseUrl(u) {
  let url;
  try { url = new URL(u); } catch { throw new FetchError('BAD_URL'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !url.hostname) throw new FetchError('BAD_URL');
  return url;
}

const bareHost = url => url.hostname.replace(/^\[|\]$/g, '');

const defaultLookup = host => dns.lookup(host, { all: true, verbatim: true });

function nodeRequest(url, { method, headers, body, addr, maxBytes, signal }) {
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const opts = { method, headers: { 'accept-encoding': 'gzip, deflate, br', ...headers }, signal };
    // spojení musí jít na adresu, která prošla kontrolou; druhý překlad jména by šel podvrhnout
    if (addr) opts.lookup = (_h, o, cb) => (o && o.all ? cb(null, [addr]) : cb(null, addr.address, addr.family));
    const req = mod.request(url, opts, res => {
      const enc = String(res.headers['content-encoding'] || '').toLowerCase().trim();
      const unzip = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip() : enc === 'deflate' ? zlib.createInflate() : enc === 'br' ? zlib.createBrotliDecompress() : null;
      const src = unzip ? res.pipe(unzip) : res;
      const chunks = [];
      let size = 0;
      const fail = e => { req.destroy(); src.destroy(); reject(e); };
      src.on('data', c => { size += c.length; if (size > maxBytes) fail(new FetchError('TOO_LARGE')); else chunks.push(c); });
      src.on('end', () => {
        const h = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) { try { h.append(res.rawHeaders[i], res.rawHeaders[i + 1]); } catch { /* neplatná hlavička serveru */ } }
        resolve({ status: res.statusCode, headers: h, body: Buffer.concat(chunks) });
      });
      src.on('error', fail);
      res.on('error', fail);
      res.on('close', () => { if (!res.complete) fail(new FetchError('NETWORK', 'ECONNRESET')); });
    });
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}

async function viaFetch(impl, url, { method, headers, body, maxBytes, signal }) {
  const res = await impl(url.href, { method, headers, body: body ?? undefined, redirect: 'manual', signal });
  const chunks = [];
  let size = 0;
  if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    for await (const c of res.body) {
      size += c.length;
      if (size > maxBytes) throw new FetchError('TOO_LARGE');
      chunks.push(Buffer.from(c));
    }
  } else if (typeof res.arrayBuffer === 'function') {
    const b = Buffer.from(await res.arrayBuffer());
    if (b.length > maxBytes) throw new FetchError('TOO_LARGE');
    chunks.push(b);
  }
  const h = res.headers instanceof Headers ? res.headers : new Headers(res.headers ?? {});
  return { status: res.status, headers: h, body: Buffer.concat(chunks) };
}

function toResult({ status, headers, body }) {
  return {
    status, ok: status >= 200 && status < 300, headers, body,
    buffer: async () => body,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    text: async () => body.toString('utf8'),
    json: async () => { try { return JSON.parse(body.toString('utf8')); } catch { throw new FetchError('BAD_JSON'); } },
  };
}

function encodeBody(body, headers) {
  if (body == null || typeof body === 'string' || Buffer.isBuffer(body)) return body;
  if (body instanceof URLSearchParams) {
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded';
    return body.toString();
  }
  if (body instanceof Uint8Array) return Buffer.from(body);
  throw new TypeError('ctx.fetch: tělo musí být text nebo bajty');
}

/**
 * ctx.fetch(url, {mode:'public'|'configured', method, headers, body, timeout, maxBytes, maxRedirects, signal})
 *   → {status, ok, headers:Headers, body:Buffer, text(), json(), buffer(), arrayBuffer()}
 * maxRedirects (jen public, 0–4, výchozí 4; vyšší se sníží na 4): víc přesměrování = FetchError REDIRECTS.
 * Stav 4xx/5xx není výjimka. Výjimka je FetchError s polem code.
 * Podstrčený fetchImpl (testy) nahradí jen přenos; kontrola adres platí dál, jména se bez `lookup` nepřekládají.
 */
export function createFetch({ fetchImpl = globalThis.fetch, lookup, request } = {}) {
  const faked = fetchImpl !== globalThis.fetch;
  const send = request ?? (faked ? (url, o) => viaFetch(fetchImpl, url, o) : nodeRequest);
  const resolve = lookup ?? (faked ? null : defaultLookup);

  async function verified(url) {
    const host = bareHost(url);
    if (net.isIP(host)) {
      if (isPrivateIp(host)) throw new FetchError('BLOCKED');
      return { address: host, family: net.isIP(host) };
    }
    if (/^(localhost|.*\.(localhost|local|internal|ts\.net|home\.arpa))\.?$/i.test(host) || !host.includes('.')) throw new FetchError('BLOCKED');
    if (!resolve) return null;
    let addrs;
    try { addrs = await resolve(host); } catch (e) { throw new FetchError('NETWORK', e?.code); }
    if (!addrs?.length || addrs.some(a => isPrivateIp(a.address))) throw new FetchError('BLOCKED');
    return { address: addrs[0].address, family: addrs[0].family ?? net.isIP(addrs[0].address) };
  }

  return async function ctxFetch(target, opts = {}) {
    const { mode = 'public', timeout = DEFAULT_TIMEOUT, maxBytes = DEFAULT_MAX_BYTES, signal } = opts;
    if (mode !== 'public' && mode !== 'configured') throw new TypeError('ctx.fetch: neznámý režim');
    const { maxRedirects = MAX_REDIRECTS } = opts;
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0) throw new TypeError('ctx.fetch: neplatné maxRedirects');
    const hops = Math.min(maxRedirects, MAX_REDIRECTS);
    const method = String(opts.method ?? 'GET').toUpperCase();
    const headers = { ...opts.headers };
    const body = encodeBody(opts.body, headers);
    let url = parseUrl(target);

    // limit platí pro celý požadavek: časový limit socketu měří jen nečinnost a server posílající bajt za pár sekund by jej obešel
    const ac = new AbortController();
    let why = null;
    const stop = code => { why ??= code; ac.abort(); };
    const timer = setTimeout(() => stop('TIMEOUT'), timeout);
    const onAbort = () => stop('ABORTED');
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    const cut = new Promise((_, reject) => {
      const fail = () => reject(new FetchError(why));
      if (ac.signal.aborted) fail(); else ac.signal.addEventListener('abort', fail, { once: true });
    });
    cut.catch(() => {});

    const run = async () => {
      for (let hop = 0; ; hop++) {
        const addr = mode === 'public' ? await verified(url) : null;
        const res = await send(url, { method, headers, body, addr, maxBytes, signal: ac.signal });
        const location = res.headers.get('location');
        const redirect = [301, 302, 303, 307, 308].includes(res.status) && location;
        if (!redirect || mode === 'configured' || (method !== 'GET' && method !== 'HEAD')) return toResult(res);
        if (hop >= hops) throw new FetchError('REDIRECTS');
        let next;
        try { next = new URL(location, url); } catch { throw new FetchError('BAD_URL'); }
        next = parseUrl(next.href);
        if (url.protocol === 'https:' && next.protocol === 'http:') throw new FetchError('BLOCKED');
        if (next.origin !== url.origin) for (const k of Object.keys(headers)) if (/^(authorization|cookie|proxy-authorization)$|token|key|secret/i.test(k)) delete headers[k];
        url = next;
      }
    };
    try {
      return await Promise.race([run(), cut]);
    } catch (e) {
      if (why) throw new FetchError(why);
      if (e instanceof FetchError) throw e;
      throw new FetchError('NETWORK', typeof e?.code === 'string' ? e.code : typeof e?.cause?.code === 'string' ? e.cause.code : undefined);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!ac.signal.aborted) ac.abort();
    }
  };
}
