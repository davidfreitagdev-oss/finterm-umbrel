// HTTP vrstva: kontrola požadavku, dvě oddělené směrovací tabulky, těla, odpovědi, statické soubory.
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import nodePath from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError, LockedError, ConflictError, newId } from './util.js';
import { assertSchema, validate } from './schema.js';
import { aimsAtApi } from './vstup.js';

export const JSON_LIMIT = 1024 * 1024;
export const UPLOAD_LIMIT = 40 * 1024 * 1024;
const MAX_UPLOADS = 2;
const MAX_DEPTH = 64;
const LINGER_BYTES = 64 * 1024 * 1024;
const TOKEN = /^Bearer ([A-Za-z0-9._~+/=-]{16,512})$/i;
const API_KEY = /^[A-Za-z0-9._~+/=-]{16,512}$/;
// průběžné nahrávání: po první minutě čekání na síť musí přicházet aspoň tolik bajtů za sekundu (kapání by drželo obnovu)
const STREAM_MIN_RATE = 1024;

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
});

/**
 * Cross-Origin-Opener-Policy platí jen v zabezpečeném kontextu (https, localhost). Přes http:// na adrese Tailscale ji
 * prohlížeč zahodí a v konzoli to hlásí jako chybu, proto se posílá jen tam, kde účinkuje. Ochranu proti cizímu oknu
 * jinak drží X-Frame-Options, frame-ancestors a relace mimo cookies; X-Forwarded-Proto může jen hlavičku přidat.
 */
export const OPENER_POLICY = Object.freeze({ 'Cross-Origin-Opener-Policy': 'same-origin' });

export function isSecureRequest(req) {
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers?.['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  const host = parseHost(req.headers?.host)?.name;
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

const securityHeaders = req => (isSecureRequest(req) ? { ...SECURITY_HEADERS, ...OPENER_POLICY } : SECURITY_HEADERS);

// ───────────── cesta, tabulka, hostitel ─────────────

const CANON = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/;

/** Vrátí cestu bez dotazu, nebo null. Nic nedekóduje ani neopravuje: každá verze brány Umbrelu čte nekanonické cesty jinak. */
export function canonicalPath(target) {
  if (typeof target !== 'string' || target.length > 2048 || target[0] !== '/') return null;
  const i = target.indexOf('?');
  const p = i < 0 ? target : target.slice(0, i);
  if (!CANON.test(p)) return null;
  for (const s of p.split('/')) if (s === '.' || s === '..') return null;
  return p;
}

export function tableOf(path) {
  const first = path.split('/', 2)[1];
  if (first === 'worker' || first === 'ingest') return 'machine';
  if (first === 'api') return 'api';
  if (path === '/healthz') return 'healthz';
  return 'static';
}

const tailnet = new net.BlockList();
tailnet.addSubnet('100.64.0.0', 10, 'ipv4');
const lan4 = new net.BlockList();
lan4.addSubnet('10.0.0.0', 8, 'ipv4');
lan4.addSubnet('172.16.0.0', 12, 'ipv4');
lan4.addSubnet('192.168.0.0', 16, 'ipv4');
const lan6 = new net.BlockList();
lan6.addSubnet('fc00::', 7, 'ipv6');
lan6.addSubnet('fe80::', 10, 'ipv6');

/** `Host` → {name, v6, port}; null, když tvar neodpovídá. */
export function parseHost(value) {
  const m = /^(?:\[([0-9a-f:.]{2,45})\]|([a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?))(?::(\d{1,5}))?$/i.exec(typeof value === 'string' ? value : '');
  if (!m) return null;
  if (m[3] !== undefined && !(Number(m[3]) >= 1 && Number(m[3]) <= 65535)) return null;
  if (m[1] !== undefined && !net.isIPv6(m[1])) return null;
  return { name: (m[1] ?? m[2]).toLowerCase(), v6: m[1] !== undefined, port: m[3] ? Number(m[3]) : null };
}

export function hostAllowed(value, { machine = false, lan = false } = {}) {
  const h = parseHost(value);
  if (!h) return false;
  if (h.v6) return h.name === '::1' || ((machine || lan) && lan6.check(h.name, 'ipv6'));
  if (net.isIPv4(h.name)) return h.name === '127.0.0.1' || tailnet.check(h.name, 'ipv4') || ((machine || lan) && lan4.check(h.name, 'ipv4'));
  if (/^[0-9.]+$/.test(h.name) || h.name.includes('..')) return false;
  if (h.name === 'localhost' || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(h.name)) return true;
  if (machine && h.name === 'finterm-terminal_moje_1') return true;
  return lan && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local$/.test(h.name);
}

/** `Origin` smí chybět (stroj, navigace); když je, musí to být přesně tahle adresa včetně portu. */
export function originAllowed(origin, host) {
  if (origin === undefined) return true;
  const m = /^(https?):\/\/([^/?#@\s]+)$/i.exec(origin);
  const h = parseHost(host);
  const o = m && parseHost(m[2]);
  if (!h || !o || h.name !== o.name || h.v6 !== o.v6) return false;
  const std = m[1].toLowerCase() === 'https' ? 443 : 80;
  return (h.port ?? std) === (o.port ?? std);
}

// ───────────── zdroj spojení ─────────────

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
const plainAddr = a => (typeof a !== 'string' ? '' : /^::ffff:/i.test(a) && net.isIPv4(a.slice(7)) ? a.slice(7) : a.toLowerCase());
const isLoopback = a => (net.isIPv4(a) ? loopback.check(a, 'ipv4') : net.isIPv6(a) && loopback.check(a, 'ipv6'));

/**
 * Výchozí brány a vlastní podsítě kontejneru z obsahu /proc/net/route. Adresy jsou hex v pořadí little-endian (0100150A =
 * 10.21.0.1), příznak 0x2 = trasa přes bránu. Poškozené řádky se přeskočí. Rozhraní Dockeru v tabulce (docker0, br-…, veth…)
 * znamenají síťový režim host: vlastní podsíť je tam domácí síť majitele, proto se nebere nic.
 */
function readRoutes(text) {
  const gateways = new Set(), subnets = new Set(), nets = new net.BlockList();
  const bytes = hex => (/^[0-9a-f]{8}$/i.test(hex ?? '') ? [...Buffer.from(hex, 'hex')].reverse() : null);
  for (const line of String(text ?? '').slice(0, 65_536).split('\n')) {
    const [iface, dest, gateway, flags, , , , mask] = line.trim().split(/\s+/);
    if (/^(?:docker\d+|br-[0-9a-f]{12}|veth[0-9a-f]+)$/.test(iface)) return { gateways: new Set(), subnets: new Set(), nets: new net.BlockList() };
    const d = bytes(dest), g = bytes(gateway), m = bytes(mask);
    if (!d || !g || !m || !/^[0-9a-f]{1,8}$/i.test(flags)) continue;
    const bits = /^(1*)0*$/.exec(m.map(b => b.toString(2).padStart(8, '0')).join(''))?.[1].length;
    if (parseInt(flags, 16) & 0x2) {
      if (bits === 0 && d.every(b => b === 0) && g[0] !== 0) gateways.add(g.join('.'));
    } else if (bits) { // maska 0.0.0.0 by znamenala celý internet, nesouvislá maska je poškozený řádek
      nets.addSubnet(d.join('.'), bits, 'ipv4');
      subnets.add(`${d.join('.')}/${bits}`);
    }
  }
  return { gateways, subnets, nets };
}

/**
 * Druhá vrstva za propustkou (lib/vstup.js): požadavek na /api/* a stránky přímo z jiného kontejneru na Umbrelu se odmítne.
 * Pozná se podle adresy z vlastní podsítě kontejneru, která není výchozí brána. Port 8421 je publikovaný přes Docker, takže
 * majitel přichází buď se skutečnou adresou (Tailscale, domácí síť), nebo s adresou brány; obojí projde a rozhodne propustka.
 * Stejně tak projde kontejner, který jde oklikou přes adresu hostitele nebo běží v jeho síti: má adresu brány a odlišit ho nejde.
 * Strojová tabulka a /healthz se neomezují. Bez tabulky tras (vývoj) se neodmítá nic; čte se znovu nejvýš jednou za `retryMs`.
 * Do logu jde řádek o síti a nejvýš `maxNotes` odmítnutých adres za běh, adresy ostatních a údaje o požadavku nikdy.
 */
export function createSourceGuard({ routes = () => readFileSync('/proc/net/route', 'utf8'), log = () => {}, clock = Date.now, retryMs = 5_000, maxNotes = 8, remoteOf = req => req.socket?.remoteAddress } = {}) {
  let known = readRoutes(''), lastRead = -Infinity, denied = false;
  const notes = new Set();

  function read() {
    // posun hodin zpět (Umbrel bez zálohovaných hodin po startu) nesmí další pokus odložit
    if (known.subnets.size || Math.abs(clock() - lastRead) < retryMs) return;
    const first = lastRead === -Infinity;
    lastRead = clock();
    let why = 'prázdná tabulka tras';
    try { known = readRoutes(routes()); } catch (e) { why = typeof e?.code === 'string' ? e.code : 'ERR'; }
    if (known.subnets.size) log(`zdroj: vlastní síť ${[...known.subnets].join(', ')}, brána ${[...known.gateways].join(', ') || 'žádná'}`);
    else if (first) log(`zdroj: vlastní síť není známá (${why}), jiné kontejnery se podle adresy nepoznají`);
  }

  return {
    /** Start serveru: zjistí a zapíše vlastní síť. */
    prime: read,
    /** /api/* a stránky → true = pokračovat. */
    check(req) {
      const a = plainAddr(remoteOf(req));
      if (!net.isIP(a)) return false; // spojení mezitím skončilo
      if (isLoopback(a)) return true;
      read();
      if (!net.isIPv4(a) || known.gateways.has(a) || !known.nets.check(a, 'ipv4')) return true;
      denied = true;
      if (notes.size < maxNotes && !notes.has(a)) { notes.add(a); log(`zdroj: ${a} je jiný kontejner na Umbrelu, odmítnuto`); }
      return false;
    },
    /** Odmítl se od startu nějaký kontejner? (varování na Dnes) */
    denied: () => denied,
  };
}

// ───────────── typ obsahu ─────────────

const starts = (b, bytes) => b.length >= bytes.length && bytes.every((x, i) => b[i] === x);
const ascii = (b, from, to) => b.toString('latin1', from, Math.min(to, b.length));
const HEIC = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);
const ZFO = 'application/vnd.software602.filler.form-xml-zip';
const BINARY = 'application/octet-stream';
export const EXTENSIONS = Object.freeze({
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/gif': 'gif',
  'audio/mp4': 'm4a', 'video/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'application/zip': 'zip',
  'application/xml': 'xml', 'text/csv': 'csv', 'text/plain': 'txt', [ZFO]: 'zfo', [BINARY]: 'bin',
});

function sniffXml(text) {
  // rozhoduje kořenový prvek: SVG a XHTML jsou také XML, ale prohlížeč by v nich spustil skript
  const s = text.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE(?:[^<>[\]]|\[[\s\S]*?\])*>/gi, '').trimStart();
  const root = /^<([A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)([^>]*)/.exec(s);
  if (!root || /^(svg|html|script)$/i.test(root[2]) || /www\.w3\.org\/(2000\/svg|1999\/xhtml)/i.test(root[3])) return BINARY;
  // bez deklarace XML jde poznat jen kořen se jmenným prostorem; zbytek může být kus HTML
  return /^\s*<\?xml\s/.test(text) || /\sxmlns[:=]/.test(root[3]) ? 'application/xml' : BINARY;
}

function isCsv(lines) {
  if (lines.length < 2) return false;
  return [';', '\t', ','].some(d => {
    const n = lines.map(l => l.replace(/"[^"]*"/g, '').split(d).length);
    return n[0] > 1 && n.every(x => x === n[0]);
  });
}

/** Typ podle obsahu. Přípona se nebere v úvahu; co se nepozná nebo umí spustit skript, je octet-stream. */
export function sniffMime(buf) {
  if (!buf?.length) return BINARY;
  if (ascii(buf, 0, 1024).includes('%PDF-')) return 'application/pdf';
  if (starts(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (/^GIF8[79]a/.test(ascii(buf, 0, 6))) return 'image/gif';
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 12) === 'WEBP') return 'image/webp';
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(buf, 4, 8) === 'ftyp') {
    const brand = ascii(buf, 8, 12);
    if (HEIC.has(brand)) return 'image/heic';
    return /^M4[AB] /.test(brand) ? 'audio/mp4' : /^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV)/.test(brand) ? 'video/mp4' : BINARY;
  }
  if (ascii(buf, 0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(buf, 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe6) === 0xe2 && (buf[2] & 0xf0) !== 0xf0 && (buf[2] & 0x0c) !== 0x0c)) return 'audio/mpeg';
  if (starts(buf, [0x50, 0x4b, 0x03, 0x04]) || starts(buf, [0x50, 0x4b, 0x05, 0x06])) return 'application/zip';
  // zfo z datové schránky = CMS SignedData se zprávou ISDS uvnitř
  if (buf[0] === 0x30 && buf.subarray(0, 64).includes(Buffer.from('2a864886f70d010702', 'hex')) && buf.subarray(0, 8192).includes('isds.czechpoint.cz')) return ZFO;
  if (starts(buf, [0xff, 0xfe]) || starts(buf, [0xfe, 0xff])) return 'text/plain';
  const head = buf.subarray(0, 65536);
  for (const c of head) if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d && c !== 0x0c) return BINARY;
  const text = head.toString('latin1').replace(/^ï»¿/, '');
  if (/^\s*</.test(text)) return sniffXml(text);
  const lines = text.split(/\r?\n/);
  if (buf.length > head.length) lines.pop(); // poslední řádek ukázky je useknutý
  return isCsv(lines.filter(l => l.trim()).slice(0, 6)) ? 'text/csv' : 'text/plain';
}

// ───────────── odpovědi ─────────────

class Reply { constructor(status, obj) { this.status = status; this.obj = obj; } }
class FileReply { constructor(o) { Object.assign(this, o); } }

export const reply = (status, obj) => new Reply(status, obj);

/**
 * {body: Buffer|AsyncIterable, name, mime, size}. Odejde vždy jako příloha.
 * U AsyncIterable smí být mime funkce prvního bloku a name funkce výsledného typu.
 */
export function file({ body, name = 'soubor', mime = BINARY, size }) {
  const data = body instanceof Uint8Array ? Buffer.from(body.buffer, body.byteOffset, body.byteLength) : null;
  if (!data && typeof body?.[Symbol.asyncIterator] !== 'function') throw new TypeError('ctx.file: body musí být Buffer nebo AsyncIterable');
  return new FileReply({ data, stream: data ? null : body, name, mime, size: data ? data.length : size });
}

const ACTIVE = /html|svg|xml|javascript|ecmascript/i;

function disposition(name) {
  const clean = String(name).toWellFormed().normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f/\\\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '_').slice(0, 180).toWellFormed() || 'soubor';
  const plain = clean.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["%;]/g, '_').trim() || 'soubor';
  const enc = encodeURIComponent(clean).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${plain}"; filename*=UTF-8''${enc}`;
}

const hasBody = req => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] || 0) > 0;


const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

const gzip = promisify(zlib.gzip);
const PACKABLE = new Set(['.html', '.css', '.js', '.mjs', '.json', '.webmanifest', '.svg', '.txt']);
const etagOf = body => createHash('sha256').update(body).digest('base64url').slice(0, 22);
const staticEntry = async (body, ext) => {
  const tag = etagOf(body), gz = body.length > 1024 && PACKABLE.has(ext) ? await gzip(body, { level: 9 }) : null;
  return { body, type: TYPES[ext] ?? BINARY, etag: `"${tag}"`, gz, gzEtag: `"${tag}-gz"` };
};

/**
 * Skripty a styly mají i adresu s otiskem celé sady (/v/<otisk>/js/app.js): prohlížeč si je uloží natrvalo a při dalším
 * otevření se na ně neptá. Relativní importy zůstanou uvnitř stejné verze, po aktualizaci se změní otisk, takže se nikdy
 * nesmíchají staré a nové soubory. Stránka sama se ověřuje vždy (no-cache) a všechny skripty ohlásí předem (modulepreload),
 * aby se stáhly naráz, ne po patrech importů.
 */
async function versioned(files) {
  const page = files.get('/index.html');
  if (!page) return;
  const assets = [...files].filter(([p]) => /\.(?:js|css)$/.test(p));
  const base = `v/${etagOf(Buffer.from(assets.map(([p, f]) => `${p} ${f.etag}`).sort().join('\n'))).slice(0, 16)}`;
  const used = new Set();
  let html = page.body.toString('utf8').replace(/\b(src|href)="([^"/][^"]*\.(?:js|css))"/g, (all, attr, rel) => {
    if (!files.has(`/${rel}`)) return all;
    used.add(`/${rel}`);
    return `${attr}="${base}/${rel}"`;
  });
  if (!used.size) return;
  const preload = assets.map(([p]) => p).filter(p => p.endsWith('.js') && !used.has(p)).map(p => `<link rel="modulepreload" href="${base}${p}">\n`).join('');
  html = html.replace('</head>', () => `${preload}</head>`);
  for (const [p, f] of assets) files.set(`/${base}${p}`, { ...f, immutable: true });
  const entry = await staticEntry(Buffer.from(html), '.html');
  files.set('/index.html', entry);
  files.set('/', entry);
}

/** Načte jen soubory vyjmenované ve files.json; po aktualizaci mohou ve složce zůstat staré soubory. */
export async function loadStatic(dir, log = () => {}) {
  const files = new Map();
  let list, root;
  try {
    root = await fs.realpath(dir);
    list = JSON.parse(await fs.readFile(nodePath.join(root, 'files.json'), 'utf8'));
    if (!Array.isArray(list)) throw new Error('není seznam');
  } catch { log('statika: seznam public/files.json chybí nebo je poškozený'); return files; }
  let missing = 0;
  for (const rel of list) {
    try {
      if (typeof rel !== 'string' || canonicalPath('/' + rel) !== '/' + rel || tableOf('/' + rel) !== 'static') throw new Error('neplatný název');
      const full = nodePath.join(root, rel);
      if (await fs.realpath(full) !== full || !(await fs.stat(full)).isFile()) throw new Error('není soubor');
      const body = await fs.readFile(full);
      const entry = await staticEntry(body, nodePath.extname(rel).toLowerCase());
      files.set('/' + rel, entry);
      if (rel === 'index.html') files.set('/', entry);
    } catch { missing++; }
  }
  if (missing) log(`statika: ${missing} položek ze seznamu nejde načíst`);
  await versioned(files);
  return files;
}

// ───────────── tělo požadavku ─────────────

const tooLarge = () => new HttpError(413, 'Data jsou příliš velká.', { code: 'TOO_LARGE' });
const cutOff = () => new HttpError(400, 'Spojení se přerušilo.', { code: 'ABORTED' });
const tooSlow = () => new HttpError(408, 'Nahrávání trvalo příliš dlouho.', { code: 'TIMEOUT' });

/**
 * Průběžné čtení s limitem. `total` = lhůta na celé tělo, `idle` = nejdelší pauza mezi bloky,
 * `minRate` = po `idle` ms čekání na síť musí přijít aspoň minRate B/s (čas zpracování bloků se nepočítá).
 */
async function* chunks(req, { limit, total, idle, minRate = 0 }) {
  if (Number(req.headers['content-length'] || 0) > limit) throw tooLarge();
  const queue = [];
  let size = 0, ended = false, error = null, wake = null, idleTimer = null, waited = 0;
  const poke = () => { const w = wake; wake = null; w?.(); };
  const fail = e => { error ??= e; poke(); };
  const onData = d => {
    size += d.length;
    if (size > limit) { fail(tooLarge()); return; }
    queue.push(d);
    req.pause();
    poke();
  };
  const onEnd = () => { ended = true; poke(); };
  const onGone = () => { if (!ended) fail(cutOff()); };
  const totalTimer = total ? setTimeout(() => fail(tooSlow()), total) : null;
  req.on('data', onData).on('end', onEnd).on('close', onGone).on('error', onGone);
  try {
    if (req.expectsContinue) { req.expectsContinue = false; req.sendContinue(); }
    if (req.destroyed && !req.complete) throw cutOff();
    for (;;) {
      if (error) throw error;
      if (queue.length) { yield queue.shift(); continue; }
      if (ended) return;
      const next = new Promise(r => { wake = r; });
      if (idle) idleTimer = setTimeout(() => fail(tooSlow()), idle);
      req.resume();
      const t0 = performance.now();
      await next;
      clearTimeout(idleTimer);
      waited += performance.now() - t0;
      if (minRate && !error && !ended && waited > idle && size < (minRate * waited) / 1000) throw tooSlow();
    }
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    req.off('data', onData).off('end', onEnd).off('close', onGone).off('error', onGone);
  }
}

/** Tělo podle schématu trasy; hláška nikdy neobsahuje zadanou hodnotu (lib/schema.js). */
function checkBody(schema, body) {
  const { ok, errors } = validate(schema, body);
  if (ok) return;
  throw Object.assign(new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null }), { errors: errors.slice(0, 10) });
}

function parseJson(buf) {
  if (!buf.length) return {};
  const bad = () => new HttpError(400, 'Požadavek není platný JSON.', { code: 'JSON' });
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)); } catch { throw bad(); }
  if (value === null || typeof value !== 'object') throw bad();
  // hluboké zanoření by shodilo rekurzivní kontroly, klíč __proto__ by při slučování změnil prototyp
  const stack = [[value, 1]];
  while (stack.length) {
    const [v, depth] = stack.pop();
    if (depth > MAX_DEPTH || Object.hasOwn(v, '__proto__')) throw bad();
    for (const x of Array.isArray(v) ? v : Object.values(v)) if (x !== null && typeof x === 'object') stack.push([x, depth + 1]);
  }
  return value;
}

// ───────────── server ─────────────

// stránka pro odmítnutý zdroj: prostý text, protože statické soubory (styl, skript) by cizí adresa také nedostala
const SOURCE_PAGE = Buffer.from(`Moje se otevírá z FinTermu.

Tento požadavek přišel přímo z jiné aplikace nebo kontejneru na Umbrelu, proto ho Moje odmítla.
Otevřete FinTerm a přepněte na Moje.
`);

const segments = p => p.split('/').slice(1);
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
// jediné cesty /api bez relace; obnova běží jen dokud trezor neexistuje
// /api/lock ověřuje token sám: úplné zamčení přijme i token relace, která právě vypršela (lib/auth.js)
const OPEN_API = new Set(['POST /api/vstup', 'GET /api/stav', 'POST /api/setup', 'POST /api/unlock', 'POST /api/obnova', 'POST /api/lock']);
// strojové trasy bez tokenu (párování teprve token vydává) a jejich nejvyšší limit těla; ostatní musí token ověřit funkcí auth
const OPEN_MACHINE = new Map([['POST /worker/pair', 8 * 1024]]);

/**
 * authenticate(token, {background}) → session|null ; isOpen(comp) ; allowLan() ; col(name) → kolekce
 * source = createSourceGuard(…) nebo null (bez omezení zdroje); entrance = createEntrance(…) nebo null (bez propustky, jen testy)
 * timeouts (ms): headers, request (celé tělo), idle (pauza v průběžném nahrávání), linger (dočtení odmítnutého těla), check;
 * minRate (B/s) = nejmenší průměrná rychlost průběžného nahrávání po první lhůtě idle;
 * streamMin, streamMax (ms) a streamRate (B/s) = celková lhůta průběžného nahrávání: délka těla / streamRate, aspoň streamMin
 * a nejvýš streamMax (kapání těsně nad minRate jinak drží trasu i zámek obnovy celé týdny)
 */
export function createHttp({ version, log = () => {}, authenticate, isOpen, allowLan = () => false, col, statics = new Map(), timeouts = {}, source = null, entrance = null }) {
  const T = { headers: 20_000, request: 120_000, idle: 60_000, linger: 10_000, check: 5_000, minRate: STREAM_MIN_RATE, streamMin: 10 * 60_000, streamMax: 12 * 3_600_000, streamRate: 256 * 1024, ...timeouts };
  const tables = { api: [], machine: [] };
  const active = new WeakMap(); // socket → rozpracovaná odpověď
  const running = new Set();
  let uploads = 0, streams = 0, stopping = false;

  /**
   * opts: {auth, comp, sudo, limit, raw, schema}
   *   raw: true = req.body je Buffer; 'stream' = req.stream je AsyncIterable (velké soubory)
   *   schema: tělo JSON se před voláním trasy ověří (lib/schema.js); chyba = 422 {error (česky), code:'INVALID', field}
   *   strojová tabulka: auth musí být async (token, req) → principal (ověří token před čtením těla); bez tokenu jen trasy z OPEN_MACHINE
   */
  function route(method, pattern, handler, opts = {}) {
    const table = tableOf(pattern);
    if (!METHODS.has(method)) throw new Error(`route: neznámá metoda ${method}`);
    if (!/^(?:\/:?[A-Za-z0-9._~-]+)+$/.test(pattern) || (table !== 'api' && table !== 'machine')) throw new Error(`route: neplatná cesta ${pattern}`);
    if (typeof handler !== 'function') throw new Error(`route: chybí funkce pro ${pattern}`);
    if (table === 'api' && opts.auth === false && !OPEN_API.has(`${method} ${pattern}`)) throw new Error(`route: ${method} ${pattern} musí vyžadovat relaci`);
    const parts = segments(pattern);
    const shape = parts.map(s => (s[0] === ':' ? ':' : s)).join('/');
    if (tables[table].some(r => r.method === method && r.shape === shape)) throw new Error(`route: ${method} ${pattern} už existuje`);
    let auth = opts.auth ?? true;
    if (table === 'machine') {
      const key = `${method} ${pattern}`;
      if (OPEN_MACHINE.has(key)) {
        if (opts.auth !== undefined && opts.auth !== false) throw new Error(`route: ${key} je párování bez tokenu`);
        if ((opts.limit ?? JSON_LIMIT) > OPEN_MACHINE.get(key)) throw new Error(`route: ${key} má příliš velký limit`);
        auth = false;
      } else if (typeof opts.auth !== 'function') throw new Error(`route: ${key} musí ověřit token funkcí auth před čtením těla`);
    }
    const raw = opts.raw ?? false;
    if (opts.schema !== undefined && (raw || method === 'GET')) throw new Error(`route: ${method} ${pattern} nemá tělo JSON, schéma nejde použít`);
    const schema = opts.schema === undefined ? null : assertSchema(opts.schema, `route ${method} ${pattern}`);
    tables[table].push({
      method, pattern, parts, shape, handler, table, auth, comp: opts.comp, sudo: !!opts.sudo, raw, schema,
      limit: opts.limit ?? (raw ? UPLOAD_LIMIT : JSON_LIMIT),
      rank: parts.map(p => (p[0] === ':' ? '1' : '0')).join(''),
    });
  }

  function find(table, path) {
    const segs = segments(path);
    // doslovný úsek má přednost před parametrem, nezávisle na pořadí registrace
    const hits = tables[table].filter(r => r.parts.length === segs.length && r.parts.every((p, i) => p[0] === ':' || p === segs[i])).sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
    if (!hits.length) return null;
    const byMethod = new Map();
    for (const r of hits) if (!byMethod.has(r.method)) byMethod.set(r.method, r);
    return { byMethod, params: r => Object.fromEntries(r.parts.flatMap((p, i) => (p[0] === ':' ? [[p.slice(1), segs[i]]] : []))) };
  }

  // Odpověď před přečtením těla: klient ještě posílá a okamžité zavření by mu ji zahodilo (RST).
  // Odpověď proto odejde celá hned, zbytek těla se omezenou dobu zahazuje a teprve pak se spojení zavře.
  function send(req, res, status, headers, body, { close = false } = {}) {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    const unread = hasBody(req) && !req.complete && !req.destroyed;
    const head = { 'Cache-Control': 'no-store', ...securityHeaders(req), ...headers };
    if (unread || close || stopping) head.Connection = 'close';
    if (status !== 204 && status !== 304) head['Content-Length'] = body?.length ?? 0;
    res.writeHead(status, head);
    const out = req.method === 'HEAD' || status === 304 || !body?.length ? undefined : body;
    if (!unread || req.expectsContinue) { res.end(out); return; }
    if (out) res.write(out); else res.flushHeaders();
    let dropped = 0, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off('data', onData);
      res.end();
    };
    const onData = d => { dropped += d.length; if (dropped > LINGER_BYTES) finish(); };
    const timer = setTimeout(finish, T.linger);
    req.on('data', onData).on('end', finish).on('close', finish).on('error', finish);
    req.resume();
  }

  function sendJson(req, res, status, obj, headers, opts) {
    if (status === 204) { send(req, res, status, headers, null, opts); return; }
    send(req, res, status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }, Buffer.from(JSON.stringify(obj === undefined ? { ok: true } : obj)), opts);
  }

  function sendError(req, res, err, where, opts) {
    let status, body, headers;
    if (err instanceof HttpError) {
      status = err.status;
      body = { error: err.message, code: err.code ?? `HTTP_${status}`, ...(err.field ? { field: err.field } : {}), ...(err.extra ?? {}) };
      const wait = err.extra?.retryIn ?? err.extra?.retryAfter;
      if (wait) headers = { 'Retry-After': String(wait) };
      if (err.allow) headers = { Allow: err.allow };
    } else if (err?.code === 'ENOSPC' || err?.code === 'EDQUOT') {
      status = 507;
      body = { error: 'Na disku není místo, změna se neuložila.', code: 'DISK_FULL' };
      log(`chyba ${where} ${err.code}`);
    } else {
      const ref = newId().slice(0, 8);
      status = 500;
      body = { error: `Něco se pokazilo (kód ${ref}).`, code: 'INTERNAL' };
      log(`chyba ${ref} ${where} ${describeError(err)}`);
    }
    if (res.headersSent) { res.destroy(); return; }
    sendJson(req, res, status, body, headers, opts);
  }

  async function sendFile(req, res, f) {
    const headersFor = (mime, name) => ({
      'Content-Type': ACTIVE.test(mime) ? BINARY : mime,
      'Content-Disposition': disposition(name),
      'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
    });
    const named = mime => headersFor(mime, typeof f.name === 'function' ? f.name(mime) : f.name);
    if (f.data) { send(req, res, 200, named(typeof f.mime === 'function' ? f.mime(f.data) : f.mime), f.data); return; }
    // první blok se čte před hlavičkami, aby chyba dešifrování skončila řádnou chybou a ne useknutým souborem
    const it = f.stream[Symbol.asyncIterator]();
    const first = await it.next();
    async function* all() {
      try {
        for (let r = first; !r.done; r = await it.next()) yield r.value;
      } finally { await it.return?.(); }
    }
    if (res.destroyed) { await it.return?.(); return; }
    const headers = named(typeof f.mime === 'function' ? f.mime(first.value ?? Buffer.alloc(0)) : f.mime);
    res.writeHead(200, { 'Cache-Control': 'no-store', ...securityHeaders(req), ...headers, ...(f.size != null ? { 'Content-Length': f.size } : {}), ...(stopping ? { Connection: 'close' } : {}) });
    await pipeline(Readable.from(all(), { objectMode: false }), res);
  }

  const notAllowed = allow => Object.assign(new HttpError(405, 'Tato metoda zde není povolená.', { code: 'METHOD' }), { allow });

  function sendStatic(req, res, path) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw notAllowed('GET, HEAD');
    const f = statics.get(path);
    if (!f) { send(req, res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, Buffer.from('Stránka nenalezena.\n')); return; }
    const packed = !!f.gz && /\bgzip\b(?!\s*;\s*q=0(?:\.0*)?\s*(?:,|$))/i.test(req.headers['accept-encoding'] ?? '');
    const headers = { 'Cache-Control': f.immutable ? 'max-age=31536000, immutable' : 'no-cache', ETag: packed ? f.gzEtag : f.etag, 'Content-Type': f.type, ...(f.gz ? { Vary: 'Accept-Encoding' } : {}) };
    const known = String(req.headers['if-none-match'] ?? '').split(',').map(s => s.trim().replace(/^W\//, ''));
    if (known.includes(headers.ETag) || known.includes('*')) send(req, res, 304, headers, null);
    else if (packed) send(req, res, 200, { ...headers, 'Content-Encoding': 'gzip' }, f.gz);
    else send(req, res, 200, headers, f.body);
  }

  function checkSite(req, table) {
    const site = req.headers['sec-fetch-site'];
    // odkaz z FinTermu nebo návrat z přihlášení Umbrelu je jiný port téhož zařízení (same-site); stránka sama žádná data nenese
    const navigation = table === 'static' && site === 'same-site' && req.headers['sec-fetch-mode'] === 'navigate' && (req.method === 'GET' || req.method === 'HEAD');
    if (!originAllowed(req.headers.origin, req.headers.host) || (site !== undefined && site !== 'same-origin' && site !== 'none' && !navigation)) {
      throw new HttpError(403, 'Požadavek přišel z jiné stránky.', { code: 'ORIGIN' });
    }
  }

  function checkType(req, r) {
    if (r.method === 'GET') {
      if (hasBody(req)) throw new HttpError(400, 'Čtení nesmí mít tělo.', { code: 'BODY' });
      return;
    }
    const type = req.headers['content-type'];
    // bez těla není co kontrolovat; podvržení z cizí stránky brání povinný token v hlavičce
    if (type === undefined && !hasBody(req) && r.auth !== false) return;
    const ok = r.raw ? /^application\/octet-stream$/i.test(type ?? '') : /^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(type ?? '');
    if (!ok || (req.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity') throw new HttpError(415, 'Nepodporovaný typ dat.', { code: 'TYPE' });
  }

  async function runRoute(req, res, r, params, path, signal) {
    // Nahrávací trasa ověří typ těla až po relaci: bez přihlášení odpoví 401, ne 415 (neprozradí, co čeká).
    if (!r.raw) checkType(req, r);
    const background = req.headers['x-moje-pozadi'] === '1';
    const token = TOKEN.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const q = req.url.indexOf('?');
    const rq = { method: r.method, path, route: r.pattern, params, headers: req.headers, query: new URLSearchParams(q < 0 ? '' : req.url.slice(q + 1)), body: undefined, session: null, signal, background };
    if (r.table === 'machine') {
      // strojová tabulka relaci uživatele nikdy nezkoumá, a naopak: token jedné tabulky v druhé neplatí
      // příjem z telefonu: některé aplikace umějí poslat klíč jen v X-Api-Key
      rq.token = token ?? (path.startsWith('/ingest/') && API_KEY.test(req.headers['x-api-key'] ?? '') ? req.headers['x-api-key'] : null);
      if (r.auth !== false && !rq.token) throw new HttpError(401, 'Chybí token.', { code: 'TOKEN' });
      if (typeof r.auth === 'function') {
        rq.principal = await r.auth(rq.token, rq);
        if (!rq.principal) throw new HttpError(401, 'Token neplatí.', { code: 'TOKEN' });
      }
    } else if (r.auth !== false) {
      rq.session = token ? authenticate(token, { background }) : null;
      if (!rq.session) throw new HttpError(401, 'Přihlaste se znovu.', { code: 'SESSION' });
    }
    if (r.raw) checkType(req, r);
    if (r.comp && !isOpen(r.comp)) throw new LockedError(r.comp);
    if (r.sudo && !rq.session?.sudo) throw new HttpError(403, 'Potvrďte akci heslem.', { code: 'SUDO' });

    const uploading = !!r.raw && r.method !== 'GET';
    if (uploading && uploads >= MAX_UPLOADS) throw new HttpError(429, 'Právě se nahrávají jiné soubory. Zkuste to za chvíli.', { code: 'BUSY' });
    if (uploading) uploads++;
    const streaming = uploading && r.raw === 'stream';
    try {
      if (streaming) {
        // velký soubor nesmí narazit na celkovou lhůtu serveru; hlídá se pauza mezi bloky
        if (++streams === 1) server.requestTimeout = 0;
        const declared = Math.min(Number(req.headers['content-length']) || r.limit, r.limit);
        const total = Math.min(T.streamMax, Math.max(T.streamMin, Math.ceil((declared / T.streamRate) * 1000)));
        rq.stream = chunks(req, { limit: r.limit, idle: T.idle, minRate: T.minRate, total });
      } else if (r.method !== 'GET') {
        const parts = [];
        for await (const c of chunks(req, { limit: r.limit, total: T.request })) parts.push(c);
        const buf = Buffer.concat(parts);
        rq.body = r.raw ? buf : parseJson(buf);
        if (r.schema) checkBody(r.schema, rq.body);
        // tělo mohlo jít minuty; mezitím mohla relace skončit (změna hesla, zamčení) nebo se část zavřít
        if (r.table === 'api' && r.auth !== false) {
          const again = authenticate(token, { background: true });
          if (!again || again.id !== rq.session.id) throw new HttpError(401, 'Přihlaste se znovu.', { code: 'SESSION' });
          rq.session = again;
          if (r.sudo && !again.sudo) throw new HttpError(403, 'Potvrďte akci heslem.', { code: 'SUDO' });
        }
        if (r.comp && !isOpen(r.comp)) throw new LockedError(r.comp);
      }
      const out = await r.handler(rq);
      if (res.destroyed) return;
      if (out instanceof FileReply) await sendFile(req, res, out);
      else if (out instanceof Reply) sendJson(req, res, out.status, out.obj);
      else sendJson(req, res, 200, out);
    } finally {
      if (uploading) uploads--;
      if (streaming) {
        await rq.stream.return();
        if (--streams === 0) server.requestTimeout = T.request;
      }
    }
  }

  async function handle(req, res) {
    let where = String(req.method);
    const ac = new AbortController();
    const entry = { ac, table: null };
    active.set(req.socket, res);
    running.add(entry);
    req.on('error', () => {});
    res.on('error', () => {});
    res.on('close', () => { running.delete(entry); if (!res.writableFinished) ac.abort(); });
    try {
      const path = canonicalPath(req.url);
      const table = entry.table = path ? tableOf(path) : null;
      const api = table === 'api' || aimsAtApi(req.url);
      if (source && (api || table === 'static') && !source.check(req)) {
        if (api) sendError(req, res, new HttpError(403, 'Moje nepřijímá požadavky přímo z jiných aplikací na Umbrelu.', { code: 'SOURCE' }), where, { close: true });
        else send(req, res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, SOURCE_PAGE, { close: true });
        return;
      }
      // propustka před vším ostatním: bez ní server neprozradí ani to, která trasa existuje; bez ní jde jen o ni požádat
      if (entrance && api && !(req.method === 'POST' && path === '/api/vstup') && !entrance.passes(req.headers['x-moje-vstup'])) throw entrance.refusal();
      if (!path) { sendError(req, res, new HttpError(400, 'Neplatná adresa.', { code: 'PATH' }), where, { close: true }); return; }
      if (req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'host').length > 1) {
        sendError(req, res, new HttpError(400, 'Neplatný požadavek.', { code: 'HOST' }), where, { close: true });
        return;
      }
      // stránky a statické soubory nenesou data: na cizí adrese se načtou a rozhraní samo ukáže, proč se nepřihlásí
      if (table !== 'static' && !hostAllowed(req.headers.host, { machine: table === 'machine' || table === 'healthz', lan: allowLan() })) {
        throw new HttpError(421, 'Otevřete Moji stránku přes Tailscale.', { code: 'HOST' });
      }
      checkSite(req, table);
      if (table === 'healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw notAllowed('GET, HEAD');
        sendJson(req, res, 200, { ok: true, app: 'finterm-moje', version });
        return;
      }
      if (table === 'static') { sendStatic(req, res, path); return; }
      const hit = find(table, path);
      if (!hit) throw new HttpError(404, 'Tato adresa neexistuje.', { code: 'NOT_FOUND' });
      const r = hit.byMethod.get(req.method);
      if (!r) throw notAllowed([...hit.byMethod.keys()].sort().join(', '));
      where = `${r.method} ${r.pattern}`;
      await runRoute(req, res, r, hit.params(r), path, ac.signal);
    } catch (e) {
      if (res.destroyed || res.writableEnded) return;
      try { sendError(req, res, e, where); } catch { res.destroy(); }
    }
  }

  // connectionsCheckingInterval: jinak by se lhůty hlaviček a těla kontrolovaly jen jednou za 30 s
  const server = http.createServer({
    headersTimeout: Math.min(T.headers, T.request), requestTimeout: T.request, connectionsCheckingInterval: T.check, keepAliveTimeout: 65_000,
    requireHostHeader: false, maxHeaderSize: 16_384,
  }, handle);
  server.on('checkContinue', (req, res) => {
    req.expectsContinue = true;
    req.sendContinue = () => res.writeContinue();
    handle(req, res);
  });

  const securityLines = Object.entries(SECURITY_HEADERS).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  const refuse = (socket, status) => {
    socket.on('error', () => {});
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nCache-Control: no-store\r\n${securityLines}Content-Length: 0\r\n\r\n`, () => socket.destroy());
  };
  server.on('upgrade', (_req, socket) => refuse(socket, 400));
  server.on('clientError', (err, socket) => {
    const res = active.get(socket);
    if (!socket.writable || (res?.headersSent && !res.writableFinished)) { socket.destroy(); return; }
    refuse(socket, err.code === 'HPE_HEADER_OVERFLOW' ? 431 : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400);
  });

  /**
   * CRUD nad kolekcí. Údaje o verzi a čase spravuje úložiště, z těla se neberou.
   * `?smazane=1` u seznamu vrátí koš. Kolekce musí být zaregistrovaná; bez koše nemá trasy pro obnovení a trvalé smazání.
   * sudo:true = celé rozhraní kolekce chce potvrzení heslem.
   */
  function crud(base, name, { list = (_req, items) => items, before = obj => obj, limit, sudo = false } = {}) {
    if (!col(name)) throw new Error(`crud: kolekce ${name} není zaregistrovaná`);
    const { comp, trash } = col(name);
    const opts = { auth: true, comp, limit, sudo };
    const missing = () => new HttpError(404, 'Záznam neexistuje.', { code: 'NOT_FOUND' });
    const live = id => { const r = col(name).get(id); if (!r || r.deletedAt) throw missing(); return r; };
    const binned = id => { if (!col(name).get(id)?.deletedAt) throw missing(); };
    const clean = body => {
      if (Array.isArray(body)) throw new HttpError(422, 'Očekává se jeden záznam.', { code: 'INVALID' });
      const { id: _id, rev: _rev, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = body;
      return rest;
    };
    route('GET', base, async req => {
      const bin = req.query.get('smazane') === '1';
      return list(req, col(name).list(undefined, { deleted: bin }));
    }, opts);
    route('GET', `${base}/:id`, async req => { const r = col(name).get(req.params.id); if (!r) throw missing(); return r; }, opts);
    route('POST', base, async req => col(name).put(await before(clean(req.body), req)), opts);
    route('PUT', `${base}/:id`, async req => {
      const { rev } = req.body;
      if (!Number.isInteger(rev) || rev < 1) throw new HttpError(422, 'Chybí verze záznamu.', { code: 'REV', field: 'rev' });
      const old = live(req.params.id);
      if (old.rev !== rev) throw new ConflictError();
      const obj = await before(clean(req.body), req, old);
      return col(name).put({ ...obj, id: old.id }, { rev });
    }, opts);
    route('DELETE', `${base}/:id`, async req => { live(req.params.id); await col(name).del(req.params.id); return { ok: true }; }, opts);
    if (!trash) return;
    route('POST', `${base}/:id/obnovit`, async req => { binned(req.params.id); return col(name).restore(req.params.id); }, opts);
    route('DELETE', `${base}/:id/natrvalo`, async req => { binned(req.params.id); await col(name).purge(req.params.id); return { ok: true }; }, { ...opts, sudo: true });
  }

  /** Trasa strojové tabulky; token ověřuje funkce opts.auth ještě před čtením těla (jen párování token nemá). */
  const machineRoute = (method, pattern, handler, opts = {}) => {
    if (tableOf(pattern) !== 'machine') throw new Error(`route: ${pattern} nepatří do strojové tabulky`);
    route(method, pattern, handler, opts);
  };

  /** Přestane přijímat, dlouhé dotazy strojů ukončí hned, ostatní nechá doběhnout do lhůty. */
  async function close(graceMs) {
    stopping = true;
    if (!server.listening) return;
    const closed = new Promise(r => { server.close(() => r()); });
    for (const e of running) if (e.table === 'machine') e.ac.abort();
    let timer;
    await Promise.race([closed, new Promise(r => { timer = setTimeout(r, graceMs); })]);
    clearTimeout(timer);
    for (const e of running) e.ac.abort();
    server.closeAllConnections();
    await closed;
  }

  /** Přehled aplikačních tras (test propustky prochází všechny). */
  const routes = () => tables.api.map(r => ({ method: r.method, pattern: r.pattern }));

  return { server, route, machineRoute, routes, crud, reply, file, close };
}

/** Popis výjimky pro log: druh, systémový kód a místo v kódu. Text výjimky může nést data uživatele, proto se vynechává. */
export function describeError(err) {
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(err.code) ? ` ${err.code}` : '';
  const frame = String(err?.stack ?? '').split('\n').find(l => /^\s+at /.test(l));
  const at = frame && /([^/\\()\s]+:\d+:\d+)\)?\s*$/.exec(frame)?.[1];
  return `${/^[A-Za-z]{1,40}$/.test(err?.name ?? '') ? err.name : typeof err}${code}${at ? ` ${at}` : ''}`;
}
