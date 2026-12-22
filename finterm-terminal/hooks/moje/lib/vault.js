import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { HttpError, LockedError, TMP_RE, ensureDir, fsyncDir, newId, safeEqual, sha256hex, writeFileAtomic } from './util.js';

export const COMPS = ['ops', 'private'];
export const BLOB_LIMIT = 40 * 1024 * 1024;

const scrypt = promisify(crypto.scrypt);
const KDF = { N: 1 << 17, r: 8, p: 1 };
const KDF_MAXMEM = 256 * 1024 * 1024;
// Strop práce N·r·p: čtyřnásobek výchozích parametrů. Víc by z jednoho pokusu o odemčení udělalo desítky sekund.
const KDF_MAX_COST = 4 * KDF.N * KDF.r * KDF.p;
const TAG = 16;
const CHUNK = 64 * 1024;
const MAGIC = Buffer.from('MOJB1\n');
const MAX_HEADER = 4096;
const BLOB_ID = /^[0-9a-f]{32}$/;
const INBOX_FILE = /^(\d{1,16})-([0-9a-f]{32})\.json$/;
const SEAL_TYPE = /^[A-Za-z0-9._:-]{1,64}$/;
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RECOVERY_CHECKS = 30;
const RECOVERY_WINDOW_MS = 60_000;
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');

const fail = (status, code, message) => new HttpError(status, message, { code });
const badSecret = message => fail(403, 'BAD_SECRET', message);
const damaged = () => fail(500, 'VAULT_DAMAGED', 'Soubor trezoru je poškozený. Obnovte ho ze zálohy.');
const spareMismatch = secret => (typeof secret.password === 'string'
  ? 'Heslo nesouhlasí. Soubor trezoru je poškozený a heslo se ověřuje proti jeho předchozí verzi. Pokud jste heslo nedávno změnili, zkuste to předchozí.'
  : 'Záchranný klíč nesouhlasí. Soubor trezoru je poškozený a klíč se ověřuje proti jeho předchozí verzi. Pokud jste klíč nedávno vyměnili, zkuste ten předchozí.');
const undecipherable = () => fail(500, 'DECRYPT', 'Data se nepodařilo dešifrovat, jsou poškozená.');
const badBlob = () => fail(500, 'BLOB_DAMAGED', 'Soubor je poškozený a nejde otevřít.');

const wipe = (...bufs) => { for (const b of bufs) b?.fill(0); };
const wipeKeys = k => { if (k) { wipe(k.store, k.sk, k.tag); k.tags?.clear(); } };
// Štítek = HMAC-SHA256 zkrácený na 32 znaků base64url (192 bitů).
const TAG_CHARS = 32;
// Mezipaměť štítků otevřené části (opakované načtení a zhuštění téhož deníku); větší se vyprázdní.
const TAG_CACHE = 200_000;

function assertComp(comp) {
  if (!COMPS.includes(comp)) throw new TypeError('Neznámá část trezoru');
}

/* ---------- šifry ---------- */

function gcmSeal(key, nonce, aad, plain) {
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
  c.setAAD(Buffer.from(aad));
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

function gcmOpen(key, nonce, aad, sealed) {
  if (nonce.length !== 12 || sealed.length < TAG) throw undecipherable();
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  const plain = d.update(sealed.subarray(0, sealed.length - TAG));
  try { d.final(); } catch { wipe(plain); throw undecipherable(); }
  return plain;
}

const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));
const b64 = buf => Buffer.from(buf).toString('base64');

/** Přesný base64 dané délky, jinak null; Buffer.from by neplatné znaky tiše přeskočil. */
function unb64(s, length) {
  if (typeof s !== 'string') return null;
  const buf = Buffer.from(s, 'base64');
  return buf.toString('base64') === s && (length === undefined || buf.length === length) ? buf : null;
}

function privateKeyFrom(raw) {
  const der = Buffer.concat([PKCS8_X25519, raw]);
  try { return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }); } finally { wipe(der); }
}
const publicKeyFrom = raw => crypto.createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: 'der', type: 'spki' });
const rawPublic = key => key.export({ format: 'der', type: 'spki' }).subarray(SPKI_X25519.length);

/* ---------- záchranný klíč ---------- */

function toBase32(buf) {
  let out = '', acc = 0, bits = 0;
  for (const byte of buf) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(acc >> bits) & 31]; acc &= (1 << bits) - 1; }
  }
  return out;
}

function recoveryCheck(raw) {
  const h = crypto.createHash('sha256').update('moje/v1/recovery-check').update(raw).digest();
  const v = (h[0] << 2) | (h[1] >> 6);
  return B32[v >> 5] + B32[v & 31];
}

const formatRecovery = raw => (toBase32(raw) + recoveryCheck(raw)).match(/.{1,4}/g).join('-');

function parseRecovery(text) {
  const wrong = () => badSecret('Záchranný klíč není opsaný správně. Zkontrolujte ho znak po znaku.');
  if (typeof text !== 'string' || text.length > 200) throw wrong();
  const s = text.normalize('NFKC').toUpperCase().replace(/[\s\p{Pd}]/gu, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== 34 || [...s].some(c => !B32.includes(c))) throw wrong();
  const raw = Buffer.alloc(20);
  let acc = 0, bits = 0, at = 0;
  for (const c of s.slice(0, 32)) {
    acc = (acc << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; raw[at++] = acc >> bits; acc &= (1 << bits) - 1; }
  }
  if (!safeEqual(recoveryCheck(raw), s.slice(32))) { wipe(raw); throw wrong(); }
  return raw;
}

/* ---------- vault.json ---------- */

const metaSum = ({ sum, ...rest }) => sha256hex(JSON.stringify(rest));

/** Parametry, které OpenSSL přijme (N < 2^(16r), paměť podle jeho vzorce) a které nejsou nepřiměřeně drahé. */
function kdfUsable({ N, r, p } = {}) {
  return Number.isInteger(N) && N >= 1 << 14 && Number.isInteger(Math.log2(N)) && Number.isInteger(r) && r > 0 && Number.isInteger(p) && p > 0 && p <= 16
    && N < 2 ** (16 * r) && 128 * r * (N + 2) + 128 * r * p <= KDF_MAXMEM && N * r * p <= KDF_MAX_COST;
}

/** Ověří obsah vault.json; stejně ho kontroluje obnova ze zálohy. Chyba VAULT_DAMAGED nebo VAULT_VERSION. */
export function parseMeta(text) {
  let m;
  try { m = JSON.parse(text); } catch { throw damaged(); }
  if (m !== null && typeof m === 'object' && Number.isInteger(m.v) && m.v > 1) {
    throw fail(500, 'VAULT_VERSION', 'Trezor vytvořila novější verze aplikace. Aktualizujte ji.');
  }
  const box = (o, size) => unb64(o?.n, 12) && unb64(o?.c, size + TAG);
  const ok = m?.v === 1 && BLOB_ID.test(m.vaultId ?? '') && m.kdf?.name === 'scrypt'
    && kdfUsable(m.kdf) && unb64(m.kdf.salt, 32)
    && box(m.wraps?.password, 32) && box(m.wraps?.recovery, 32) && unb64(m.wraps.recovery.salt, 32)
    && COMPS.every(c => unb64(m.pub?.[c], 32) && box(m.sk?.[c], 32))
    && (m.sum === undefined || m.sum === metaSum(m));
  if (!ok) throw damaged();
  return m;
}

/* ---------- trezor ---------- */

export function createVault({ dir, clock = () => Date.now(), log, kdf = KDF }) {
  const file = path.join(dir, 'vault.json');
  const backup = `${file}.bak`;
  const blobDir = path.join(dir, 'blobs');
  const inboxDir = path.join(dir, 'inbox');
  const badDir = path.join(inboxDir, 'chybne');
  const say = msg => { typeof log === 'function' ? log(msg) : log?.info?.(msg); };

  const open = { ops: null, private: null }; // {store, sk} jen u otevřené části
  const closeListeners = new Set();
  let meta = null;

  sweepTemporary();

  /** Zbytky zápisů přerušených pádem. Jen při startu, později by se smazal právě probíhající zápis. */
  function sweepTemporary() {
    for (const d of [dir, blobDir, ...COMPS.map(c => path.join(inboxDir, c))]) {
      let names = [];
      try { names = fs.readdirSync(d); } catch { continue; }
      for (const n of names) {
        if (TMP_RE.test(n) && (d !== dir || n.startsWith('vault.json'))) try { fs.unlinkSync(path.join(d, n)); } catch (e) { say(`vault: úklid ${e.code}`); }
      }
    }
  }

  const locks = new Map();
  function serial(key, fn) {
    const run = (locks.get(key) ?? Promise.resolve()).then(fn);
    locks.set(key, run.then(() => {}, () => {}));
    return run;
  }

  const aadOf = (vaultId, ...parts) => ['moje/v1', vaultId, ...parts].join('|');

  /* --- soubor trezoru --- */

  // Chybějící vault.json vedle existující zálohy je porucha, ne prázdný trezor: jinak by průvodce
  // prvním spuštěním vytvořil nový klíč a stará data by už nikdo neotevřel.
  const exists = () => fs.existsSync(file) || fs.existsSync(backup);

  async function readMetaFile(f) {
    let text;
    try { text = await fsp.readFile(f, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    return { text, meta: parseMeta(text) };
  }

  /** `spare` = hlavní soubor chybí nebo je poškozený a použila se předchozí verze. */
  async function readMeta() {
    let problem = null;
    try {
      const main = await readMetaFile(file);
      if (main) return { ...main, spare: false };
    } catch (e) {
      if (e.code !== 'VAULT_DAMAGED') throw e;
      problem = e;
    }
    try {
      const prev = await readMetaFile(backup);
      if (prev) return { ...prev, spare: true };
    } catch (e) {
      if (e.code !== 'VAULT_DAMAGED') throw e;
      problem = e;
    }
    throw problem ?? fail(409, 'NO_VAULT', 'Trezor ještě není založený.');
  }

  const serialize = m => `${JSON.stringify({ ...m, sum: metaSum(m) }, null, 1)}\n`;

  /**
   * `previousText` se během zápisu drží jako vault.json.bak. Po změně hesla nebo záchranného klíče
   * (`retire`) se pak přepíše novou verzí: obálka vyřazeného tajemství nesmí na disku zůstat.
   */
  async function writeMeta(next, previousText, { retire = false } = {}) {
    if (previousText !== undefined) await writeFileAtomic(backup, previousText);
    const text = serialize(next);
    try { await writeFileAtomic(file, text); } catch (e) {
      // Nový soubor už platí; ohlásit neúspěch by uživatele nechalo se starým heslem, které nefunguje.
      if (!e.renamed) throw e;
      say(`vault: nepotvrzený zápis složky ${e.code}`);
    }
    meta = parseMeta(text);
    if (retire) await retireBackup(text);
  }

  async function retireBackup(text) {
    try { await writeFileAtomic(backup, text); } catch (e) {
      if (e.renamed) return;
      say(`vault: předchozí verzi nejde přepsat ${e.code ?? e.name}`);
      // Bez zálohy je lepší než se zálohou, kterou otevře vyřazené heslo.
      try { await fsp.unlink(backup); await fsyncDir(dir); } catch (e2) { say(`vault: předchozí verzi nejde smazat ${e2.code ?? e2.name}`); }
    }
  }

  async function currentMeta() {
    return (meta ??= (await readMeta()).meta);
  }

  /* --- odvození klíčů --- */

  async function passwordKey(password, { N, r, p, salt }) {
    const secret = Buffer.from(password.normalize('NFKC'));
    try { return await scrypt(secret, Buffer.from(salt, 'base64'), 32, { N, r, p, maxmem: KDF_MAXMEM }); } catch (e) {
      if (e?.code !== 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS') throw e;
      say('vault: parametry scryptu nejdou použít');
      throw damaged();
    } finally { wipe(secret); }
  }

  async function wrapPassword(vaultId, mk, password) {
    const params = { name: 'scrypt', N: kdf.N, r: kdf.r, p: kdf.p, salt: b64(crypto.randomBytes(32)) };
    const kek = await passwordKey(password, params);
    try { return { kdf: params, wrap: box(kek, aadOf(vaultId, 'wrap', 'password'), mk) }; } finally { wipe(kek); }
  }

  function wrapRecovery(vaultId, mk, raw) {
    const salt = crypto.randomBytes(32), kek = hkdf(raw, salt, 'moje/v1/recovery');
    try { return { salt: b64(salt), ...box(kek, aadOf(vaultId, 'wrap', 'recovery'), mk) }; } finally { wipe(kek); }
  }

  function box(key, aad, plain) {
    const n = crypto.randomBytes(12);
    return { n: b64(n), c: b64(gcmSeal(key, n, aad, plain)) };
  }
  const unbox = (key, aad, { n, c }) => gcmOpen(key, Buffer.from(n, 'base64'), aad, Buffer.from(c, 'base64'));

  const compKey = (mk, vaultId, comp, purpose) => hkdf(mk, Buffer.from(vaultId, 'hex'), `moje/v1/${comp}/${purpose}`);

  async function masterKey(m, { password, recoveryKey }) {
    let kek, wrap, name;
    if (typeof password === 'string') {
      [kek, wrap, name] = [await passwordKey(password, m.kdf), m.wraps.password, 'password'];
    } else {
      const raw = parseRecovery(recoveryKey);
      kek = hkdf(raw, Buffer.from(m.wraps.recovery.salt, 'base64'), 'moje/v1/recovery');
      [wrap, name] = [m.wraps.recovery, 'recovery'];
      wipe(raw);
    }
    try { return unbox(kek, aadOf(m.vaultId, 'wrap', name), wrap); } catch {
      throw badSecret(name === 'password' ? 'Heslo nesouhlasí.' : 'Záchranný klíč nesouhlasí.');
    } finally { wipe(kek); }
  }

  /** Ověří tajemství a předá hlavní klíč funkci `use`; potom ho přepíše. */
  async function withMasterKey(secret, use) {
    if (!secret || (typeof secret.password === 'string') === (typeof secret.recoveryKey === 'string')) throw new TypeError('Zadejte heslo, nebo záchranný klíč');
    const read = await readMeta();
    let mk;
    try { mk = await masterKey(read.meta, secret); } catch (e) {
      // Předchozí verze může mít starší tajemství, hláška to musí říct. Kód zůstává BAD_SECRET,
      // jinak by se pokus nezapočítal do limitu a odpověď by prozradila, které heslo platí.
      if (read.spare && e.code === 'BAD_SECRET') throw badSecret(spareMismatch(secret));
      throw e;
    }
    try {
      if (read.spare) {
        await writeFileAtomic(file, read.text);
        say('vault: vault.json obnoven z předchozí verze');
      }
      meta = read.meta;
      return await use(mk, read);
    } finally { wipe(mk); }
  }

  /** Klíče obou částí. Veřejný klíč leží v souboru otevřeně, proto se ověřuje proti soukromému. */
  function deriveComps(mk, m) {
    const out = {};
    try {
      for (const comp of COMPS) {
        const sealKey = compKey(mk, m.vaultId, comp, 'sealkey');
        try {
          out[comp] = { store: compKey(mk, m.vaultId, comp, 'store'), tag: compKey(mk, m.vaultId, comp, 'tag'), tags: new Map() };
          out[comp].sk = unbox(sealKey, aadOf(m.vaultId, 'sk', comp), m.sk[comp]);
        } finally { wipe(sealKey); }
        const pub = rawPublic(crypto.createPublicKey(privateKeyFrom(out[comp].sk)));
        if (!safeEqual(pub, Buffer.from(m.pub[comp], 'base64'))) throw damaged();
      }
      return out;
    } catch (e) {
      for (const k of Object.values(out)) wipeKeys(k);
      throw e.code === 'DECRYPT' ? damaged() : e;
    }
  }

  function openComps(keys) {
    for (const comp of COMPS) {
      if (open[comp]) wipeKeys(keys[comp]);
      else open[comp] = keys[comp];
    }
  }

  /* --- správa --- */

  const isPassword = p => typeof p === 'string' && p.length > 0;

  function create(password) {
    return serial('secret', async () => {
      if (!isPassword(password)) throw new TypeError('Chybí heslo');
      if (exists()) throw fail(409, 'VAULT_EXISTS', 'Trezor už existuje.');
      if (await hasRecords()) throw fail(409, 'VAULT_ORPHAN', 'Ve složce jsou data trezoru, ke kterým chybí soubor s klíči. Obnovte ho ze zálohy.');
      for (const d of [dir, blobDir, ...COMPS.map(c => path.join(inboxDir, c)), badDir]) await ensureDir(d);
      const mk = crypto.randomBytes(32), raw = crypto.randomBytes(20);
      try {
        const vaultId = newId();
        const { kdf: params, wrap } = await wrapPassword(vaultId, mk, password);
        const next = {
          v: 1, vaultId, createdAt: new Date(clock()).toISOString(), kdf: params,
          wraps: { password: wrap, recovery: wrapRecovery(vaultId, mk, raw) }, pub: {}, sk: {},
        };
        for (const comp of COMPS) {
          const pair = crypto.generateKeyPairSync('x25519');
          const der = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
          const sealKey = compKey(mk, vaultId, comp, 'sealkey');
          next.pub[comp] = b64(rawPublic(pair.publicKey));
          next.sk[comp] = box(sealKey, aadOf(vaultId, 'sk', comp), der.subarray(PKCS8_X25519.length));
          wipe(der, sealKey);
        }
        const keys = deriveComps(mk, next);
        try { await writeMeta(next); } catch (e) {
          for (const k of Object.values(keys)) wipeKeys(k);
          throw e;
        }
        openComps(keys);
        return { recoveryKey: formatRecovery(raw) };
      } finally { wipe(mk, raw); }
    });
  }

  async function hasRecords() {
    const names = await fsp.readdir(path.join(dir, 'db')).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    for (const n of names) if (n.endsWith('.log') && (await fsp.stat(path.join(dir, 'db', n))).size > 0) return true;
    return false;
  }

  // Odlišná předchozí verze vedle platného souboru zbyla po změně tajemství přerušené pádem.
  const unlock = secret => serial('secret', () => withMasterKey(secret, async (mk, read) => {
    openComps(deriveComps(mk, read.meta));
    if (read.spare) return;
    let prev = null;
    try { prev = await fsp.readFile(backup, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') say(`vault: předchozí verze ${e.code}`); }
    if (prev !== null && prev !== read.text) await retireBackup(read.text);
  }));

  function changePassword({ password, recoveryKey, next }) {
    return serial('secret', async () => {
      if (!isPassword(next)) throw new TypeError('Chybí nové heslo');
      await withMasterKey({ password, recoveryKey }, async (mk, { meta: m, text }) => {
        const { kdf: params, wrap } = await wrapPassword(m.vaultId, mk, next);
        await writeMeta({ ...m, kdf: params, wraps: { ...m.wraps, password: wrap } }, text, { retire: true });
      });
    });
  }

  // Omezení kontrol záchranného klíče: nejvýš RECOVERY_CHECKS za RECOVERY_WINDOW_MS (klouzavé okno) pro celý trezor.
  const checks = [];

  /**
   * Je `text` (celý, normalizovaný jako při obnově) platný záchranný klíč tohoto trezoru? Pro moduly, které nechtějí
   * klíč uložit do poznámky nebo odeslat. Vždy stejná práce (HKDF + AES-GCM i pro text, který klíčem být nemůže),
   * nic do logu ani auditu. Nad limit četnosti vyhodí 429 RATE_LIMIT, aby nešlo hádat.
   */
  async function isRecoveryKey(text) {
    const now = Date.now();
    while (checks.length && now - checks[0] >= RECOVERY_WINDOW_MS) checks.shift();
    if (checks.length >= RECOVERY_CHECKS) {
      const retryIn = Math.max(1, Math.ceil((RECOVERY_WINDOW_MS - (now - checks[0])) / 1000));
      throw Object.assign(new HttpError(429, 'Příliš mnoho kontrol záchranného klíče. Zkuste to za chvíli.', { code: 'RATE_LIMIT' }), { extra: { retryIn } });
    }
    checks.push(now);
    const m = await currentMeta();
    let raw = null, valid = false;
    try { raw = parseRecovery(text); valid = true; } catch { raw = crypto.randomBytes(20); }
    const kek = hkdf(raw, Buffer.from(m.wraps.recovery.salt, 'base64'), 'moje/v1/recovery');
    let mk = null;
    try { mk = unbox(kek, aadOf(m.vaultId, 'wrap', 'recovery'), m.wraps.recovery); } catch { mk = null; } finally { wipe(raw, kek); }
    const found = valid && mk !== null;
    wipe(mk);
    return found;
  }

  function newRecoveryKey({ password }) {
    return serial('secret', () => withMasterKey({ password }, async (mk, { meta: m, text }) => {
      const raw = crypto.randomBytes(20);
      try {
        await writeMeta({ ...m, wraps: { ...m.wraps, recovery: wrapRecovery(m.vaultId, mk, raw) } }, text, { retire: true });
        return formatRecovery(raw);
      } finally { wipe(raw); }
    }));
  }

  function close(which) {
    if (which !== 'all') assertComp(which);
    for (const comp of which === 'all' ? COMPS : [which]) {
      if (!open[comp]) continue;
      wipeKeys(open[comp]);
      open[comp] = null;
      for (const fn of closeListeners) try { fn(comp); } catch (e) { say(`vault: zavření ${e?.code ?? e?.name}`); }
    }
  }

  const keysOf = comp => {
    assertComp(comp);
    if (!open[comp]) throw new LockedError(comp);
    return open[comp];
  };
  const vaultId = () => meta.vaultId; // otevřená část = načtený vault.json

  /* --- záznamy --- */

  function encrypt(comp, aad, buf) {
    const { store } = keysOf(comp);
    return box(store, aadOf(vaultId(), aad), buf);
  }

  function decrypt(comp, aad, sealed) {
    const { store } = keysOf(comp);
    const n = unb64(sealed?.n, 12), c = unb64(sealed?.c);
    if (!n || !c) throw undecipherable();
    return gcmOpen(store, n, aadOf(vaultId(), aad), c);
  }

  /**
   * Štítek místo významového klíče (ID záznamu) v otevřené části souboru: HMAC-SHA256 vlastním klíčem části,
   * 32 znaků base64url. Stejný text dá v jiném trezoru i jiné části jiný štítek; bez klíče se nedá zpětně zjistit.
   */
  function tag(comp, text) {
    const k = keysOf(comp);
    if (typeof text !== 'string') throw new TypeError('Štítek se počítá z textu');
    let out = k.tags.get(text);
    if (out === undefined) {
      out = crypto.createHmac('sha256', k.tag).update(text).digest('base64url').slice(0, TAG_CHARS);
      if (k.tags.size >= TAG_CACHE) k.tags.clear();
      k.tags.set(text, out);
    }
    return out;
  }

  /* --- zapečetění veřejným klíčem části --- */

  function sealBytes(m, comp, type, plain) {
    const pub = Buffer.from(m.pub[comp], 'base64');
    const pair = crypto.generateKeyPairSync('x25519');
    const epk = Buffer.from(rawPublic(pair.publicKey));
    const shared = crypto.diffieHellman({ privateKey: pair.privateKey, publicKey: publicKeyFrom(pub) });
    const key = hkdf(shared, Buffer.concat([epk, pub]), `moje/v1/seal/${comp}`);
    try { return { epk: b64(epk), ...box(key, aadOf(m.vaultId, 'seal', comp, type), plain) }; } finally { wipe(shared, key); }
  }

  function unsealBytes(comp, type, sealed) {
    const { sk } = keysOf(comp);
    const epk = unb64(sealed?.epk, 32), n = unb64(sealed?.n, 12), c = unb64(sealed?.c);
    if (!epk || !n || !c) throw undecipherable();
    let shared, key;
    try {
      shared = crypto.diffieHellman({ privateKey: privateKeyFrom(sk), publicKey: publicKeyFrom(epk) });
      key = hkdf(shared, Buffer.concat([epk, Buffer.from(meta.pub[comp], 'base64')]), `moje/v1/seal/${comp}`);
      return gcmOpen(key, n, aadOf(vaultId(), 'seal', comp, type), c);
    } catch { throw undecipherable(); } finally { wipe(shared, key); }
  }

  /* --- odložené mazání --- */

  // Záloha čte soubory postupně až po zachycení deníků. Co se od té doby smaže (přehraná položka schránky,
  // trvale smazaný blob), musí v ní ještě být; pro ostatní už soubor neexistuje.
  let holds = 0;
  const doomed = new Set();

  /** true = smazáno, 'deferred' = smaže se po skončení zálohy, false = soubor neexistuje. */
  async function removeFile(file) {
    if (holds) {
      try { await fsp.stat(file); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
      doomed.add(file);
      return 'deferred';
    }
    try { await fsp.unlink(file); return true; } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
  }

  /** Pozdrží mazání souborů schránky a blobů; vrací funkci, která ho uvolní. */
  function holdRemovals() {
    holds++;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      if (--holds) return;
      // Jen to, co čekalo do teď; zálohu, která mezitím začala, se netýká.
      const dirs = new Set();
      for (const file of [...doomed]) {
        try { await fsp.unlink(file); dirs.add(path.dirname(file)); } catch (e) {
          if (e.code !== 'ENOENT') say(`vault: odložené smazání ${e.code}`);
        }
        doomed.delete(file);
      }
      for (const d of dirs) await fsyncDir(d).catch(e => say(`vault: odložené smazání ${e.code}`));
    };
  }

  const lastTs = {};

  async function inboxFiles(comp) {
    const names = await fsp.readdir(path.join(inboxDir, comp)).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    return names.map(name => ({ name, m: INBOX_FILE.exec(name) })).filter(f => f.m && !doomed.has(path.join(inboxDir, comp, f.name)))
      .map(({ name, m }) => ({ name, ts: Number(m[1]), id: m[2] })).sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  }

  /** Uloží objekt do schránky části; jde to i do zavřené. Vrací ID položky. */
  function seal(comp, type, obj) {
    assertComp(comp);
    if (typeof type !== 'string' || !SEAL_TYPE.test(type)) throw new TypeError('Neplatný druh zapečetěné položky');
    const body = JSON.stringify(obj); // hned, aby pozdější úprava objektu volajícím nic nezměnila
    return serial(`seal:${comp}`, async () => {
      const m = await currentMeta();
      await ensureDir(path.join(inboxDir, comp));
      lastTs[comp] ??= (await inboxFiles(comp)).at(-1)?.ts ?? 0;
      // Pořadí nese název souboru, proto musí růst i při posunu hodin a ve stejné milisekundě.
      const at = Math.trunc(clock()), ts = Math.max(at, lastTs[comp] + 1), id = newId();
      lastTs[comp] = ts;
      // Název souboru není ověřený šifrou; kopie uvnitř brání přejmenování a zopakování položky.
      const plain = Buffer.from(`{"id":"${id}","ts":${ts},"at":${at},"obj":${body ?? 'null'}}`);
      try {
        await writeFileAtomic(path.join(inboxDir, comp, `${ts}-${id}.json`), JSON.stringify({ t: type, ...sealBytes(m, comp, type, plain) }));
      } finally { wipe(plain); }
      return id;
    });
  }

  const claimed = new Set();

  /**
   * Předá položky schránky v pořadí funkci `fn(type, obj, {id, at})` a po jejím úspěchu je smaže.
   * - `false` = položku nechat na místě (patří někomu jinému nebo na ni ještě není čas),
   * - chyba 4xx nebo TypeError = položka se nikdy nepodaří, přesune se do `inbox/chybne/`,
   * - jiná chyba (zamčeno, plný disk) zpracování zastaví a položky zůstanou.
   * `types` vyhradí uvedené druhy volajícímu; ostatní volání je už neuvidí.
   * Pád mezi úspěchem a smazáním položku zopakuje; kdo to nesnese, rozpozná ji podle `id`.
   * `deferred` = počet použitých položek, které zatím leží na disku, protože je čte záloha.
   */
  function drainInbox(comp, fn, { types } = {}) {
    assertComp(comp);
    for (const t of types ?? []) claimed.add(t);
    return serial(`drain:${comp}:${types ?? '*'}`, async () => {
      const result = { done: 0, kept: 0, stuck: 0, deferred: 0, rejected: [] };
      const seen = new Set();
      let touched = false;
      const reject = async (f, type, reason) => {
        await ensureDir(badDir);
        try { await fsp.rename(path.join(inboxDir, comp, f.name), path.join(badDir, `${comp}-${f.name}`)); } catch (e) {
          if (e.code === 'ENOENT') return;
          throw e;
        }
        touched = true;
        result.rejected.push({ id: f.id, type, reason });
        say(`vault: položka ${f.id.slice(0, 8)} přesunuta do chybných (${reason})`);
      };
      try {
        for (;;) {
          keysOf(comp);
          const files = (await inboxFiles(comp)).filter(f => !seen.has(f.name));
          if (!files.length) break;
          for (const f of files) {
            seen.add(f.name);
            let text;
            try { text = await fsp.readFile(path.join(inboxDir, comp, f.name), 'utf8'); } catch (e) {
              if (e.code === 'ENOENT') continue;
              throw e;
            }
            let type = null, item;
            try {
              const sealed = JSON.parse(text);
              type = typeof sealed.t === 'string' && SEAL_TYPE.test(sealed.t) ? sealed.t : null;
              if (type === null) throw undecipherable();
              if (types ? !types.includes(type) : claimed.has(type)) continue;
              const plain = unsealBytes(comp, type, sealed);
              try { item = JSON.parse(plain.toString()); } finally { wipe(plain); }
              if (item.id !== f.id || item.ts !== f.ts) throw undecipherable();
            } catch (e) {
              if (e instanceof LockedError) throw e;
              await reject(f, type, 'UNREADABLE');
              continue;
            }
            let verdict;
            try { verdict = await fn(type, item.obj, { id: f.id, at: item.at }); } catch (e) {
              const hopeless = e instanceof TypeError || (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 423);
              if (!hopeless) throw e;
              await reject(f, type, e.code ?? 'INVALID');
              continue;
            }
            if (verdict === false) { result.kept++; continue; }
            result.done++;
            touched = true;
            try { if (await removeFile(path.join(inboxDir, comp, f.name)) === 'deferred') result.deferred++; } catch (e) {
              result.stuck++;
              say(`vault: smazání ze schránky ${e.code}`);
            }
          }
        }
      } finally {
        if (touched) await fsyncDir(path.join(inboxDir, comp));
        if (result.rejected.length) await fsyncDir(badDir);
      }
      return result;
    });
  }

  /* --- bloby --- */

  function blobPath(id) {
    if (typeof id !== 'string' || !BLOB_ID.test(id)) throw fail(404, 'NOT_FOUND', 'Soubor neexistuje.');
    return path.join(blobDir, id);
  }

  function chunkNonce(i, last) {
    const n = Buffer.alloc(12);
    n.writeUInt32BE(last ? 1 : 0, 0);
    n.writeBigUInt64BE(BigInt(i), 4);
    return n;
  }
  const chunkAad = (vid, id, i, last) => aadOf(vid, 'blob', id, i, last ? 1 : 0);
  const chunksOf = size => Math.max(1, Math.ceil(size / CHUNK));

  async function writeBlob(comp, buffer) {
    assertComp(comp);
    if (!(buffer instanceof Uint8Array)) throw new TypeError('Obsah souboru musí být Buffer');
    if (buffer.length > BLOB_LIMIT) throw fail(413, 'TOO_LARGE', 'Soubor je větší než 40 MB.');
    const m = await currentMeta();
    const id = newId(), size = buffer.length, total = chunksOf(size), ck = crypto.randomBytes(32);
    try {
      const { epk, n, c } = sealBytes(m, comp, 'blob', ck);
      const header = Buffer.from(JSON.stringify({ comp, epk, n, ck: c, size, chunk: CHUNK }));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(header.length);
      const parts = [MAGIC, length, header];
      for (let i = 0; i < total; i++) {
        const last = i === total - 1;
        parts.push(gcmSeal(ck, chunkNonce(i, last), chunkAad(m.vaultId, id, i, last), buffer.subarray(i * CHUNK, (i + 1) * CHUNK)));
      }
      await ensureDir(blobDir);
      await writeFileAtomic(blobPath(id), Buffer.concat(parts));
      return { id, size };
    } finally { wipe(ck); }
  }

  async function openBlob(id) {
    if (doomed.has(blobPath(id))) throw fail(404, 'NOT_FOUND', 'Soubor neexistuje.');
    try { return await fsp.open(blobPath(id), 'r'); } catch (e) {
      if (e.code === 'ENOENT') throw fail(404, 'NOT_FOUND', 'Soubor neexistuje.');
      throw e;
    }
  }

  async function readExactly(fh, length, position) {
    const buf = Buffer.allocUnsafe(length);
    for (let off = 0; off < length;) {
      const { bytesRead } = await fh.read(buf, off, length - off, position + off);
      if (!bytesRead) throw badBlob();
      off += bytesRead;
    }
    return buf;
  }

  /** Hlavička není sama ověřená: lež v `size` nebo `comp` odhalí délka souboru a šifra. */
  async function blobHeader(fh) {
    const { size: fileSize, mtimeMs } = await fh.stat();
    if (fileSize < MAGIC.length + 4) throw badBlob();
    const intro = await readExactly(fh, MAGIC.length + 4, 0);
    const length = intro.readUInt32BE(MAGIC.length);
    if (!intro.subarray(0, MAGIC.length).equals(MAGIC) || length > MAX_HEADER || intro.length + length > fileSize) throw badBlob();
    let h;
    try { h = JSON.parse((await readExactly(fh, length, intro.length)).toString()); } catch { throw badBlob(); }
    const start = intro.length + length;
    if (!COMPS.includes(h?.comp) || h.chunk !== CHUNK || !Number.isInteger(h.size) || h.size < 0 || h.size > BLOB_LIMIT
      || fileSize !== start + h.size + chunksOf(h.size) * TAG) throw badBlob();
    return { ...h, start, mtimeMs };
  }

  async function* streamBlob(id) {
    const fh = await openBlob(id);
    let ck;
    try {
      const h = await blobHeader(fh);
      try { ck = unsealBytes(h.comp, 'blob', { epk: h.epk, n: h.n, c: h.ck }); } catch (e) { throw e instanceof LockedError ? e : badBlob(); }
      if (ck.length !== 32) throw badBlob();
      const total = chunksOf(h.size), vid = vaultId();
      for (let i = 0, pos = h.start; i < total; i++) {
        const last = i === total - 1;
        const sealed = await readExactly(fh, Math.min(CHUNK, h.size - i * CHUNK) + TAG, pos);
        pos += sealed.length;
        keysOf(h.comp); // zamčení uprostřed čtení ukončí i rozdělaný přenos
        let plain;
        try { plain = gcmOpen(ck, chunkNonce(i, last), chunkAad(vid, id, i, last), sealed); } catch { throw badBlob(); }
        if (plain.length) yield plain;
      }
    } finally {
      wipe(ck);
      await fh.close();
    }
  }

  async function readBlob(id) {
    const parts = [];
    for await (const part of streamBlob(id)) parts.push(part);
    const out = Buffer.concat(parts);
    wipe(...parts);
    return out;
  }

  async function blobInfo(id) {
    const fh = await openBlob(id);
    try {
      const { comp, size, mtimeMs } = await blobHeader(fh);
      return { id, comp, size, mtimeMs };
    } finally { await fh.close(); }
  }

  /** Vrací false, když blob už neexistuje. */
  async function deleteBlob(id) {
    const done = await removeFile(blobPath(id));
    if (done === true) await fsyncDir(blobDir);
    return done !== false;
  }

  async function listBlobs() {
    const names = await fsp.readdir(blobDir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    const out = [];
    for (const id of names.filter(n => BLOB_ID.test(n) && !doomed.has(path.join(blobDir, n)))) {
      const st = await fsp.stat(path.join(blobDir, id)).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (st) out.push({ id, mtimeMs: st.mtimeMs });
    }
    return out;
  }

  return {
    exists,
    info: () => ({ exists: exists(), ops: open.ops ? 'open' : 'closed', private: open.private ? 'open' : 'closed' }),
    create, unlock, close, changePassword, newRecoveryKey, isRecoveryKey,
    encrypt, decrypt, tag, seal, drainInbox,
    writeBlob, readBlob, streamBlob, deleteBlob, blobInfo, listBlobs, holdRemovals,
    /**
     * Počet položek čekajících ve schránce části. `ignore` = druhy, které se nepočítají (druh je
     * v nešifrované obálce souboru); soubor, jehož druh nejde přečíst, se počítá vždy.
     */
    pending: async (comp, { ignore } = {}) => {
      assertComp(comp);
      const files = await inboxFiles(comp);
      if (!ignore?.length) return files.length;
      let n = 0;
      for (const f of files) {
        let type = null;
        try { type = JSON.parse(await fsp.readFile(path.join(inboxDir, comp, f.name), 'utf8'))?.t; } catch (e) {
          if (e.code === 'ENOENT') continue;
        }
        if (typeof type !== 'string' || !ignore.includes(type)) n++;
      }
      return n;
    },
    /** Zavolá `fn(comp)` hned po smazání klíče, ať část zavřel kdokoli. */
    onClose: fn => { closeListeners.add(fn); return () => closeListeners.delete(fn); },
  };
}
