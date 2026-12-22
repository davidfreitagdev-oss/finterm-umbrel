// Zálohy: stažení a obnova jednoho souboru (USTAR z už zašifrovaných souborů + součty) a noční místní snímky.
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HttpError, fsyncDir, isDay, localDay, newId, writeFileAtomic } from './util.js';
import { parseMeta } from './vault.js';

const BLOCK = 512;
const PIECE = 256 * 1024;
const MIB = 1024 * 1024;
const KEEP = 7;
const MAX_FILES = 500_000;
export const RESTORE_LIMIT = 64 * 1024 * MIB;
// obnova nesmí zaplnit disk sdílený s ostatními aplikacemi Umbrelu: tolik místa musí zůstat volné
export const RESTORE_RESERVE = 1024 * MIB;
const MANIFEST = 'manifest.json';
const MANIFEST_LIMIT = 128 * MIB;
const PARTS = ['db', 'blobs', 'inbox'];

// Do zálohy patří jen tyto soubory a obnova nepřijme žádný jiný název; proto ani „..“, odkazy a absolutní cesty.
const KNOWN = [
  { re: /^vault\.json$/, max: MIB },
  { re: /^db\/(?=.{1,68}$)[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.log$/, max: 4096 * MIB },
  { re: /^inbox\/(?:ops|private)\/\d{1,16}-[0-9a-f]{32}\.json$/, max: 64 * MIB },
  { re: /^blobs\/[0-9a-f]{32}$/, max: 42 * MIB },
];
const knownMax = name => KNOWN.find(k => k.re.test(name))?.max ?? 0;

const bad = why => new HttpError(422, `Soubor nejde obnovit: ${why}.`, { code: 'BAD_BACKUP' });
const names = async dir => fsp.readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
const paddingOf = size => (BLOCK - (size % BLOCK)) % BLOCK;

// ───────────── USTAR ─────────────

export function tarHeader(name, size, mtimeMs) {
  const h = Buffer.alloc(BLOCK);
  if (!/^[\x21-\x7e]{1,100}$/.test(name)) throw new TypeError('tar: neplatný název');
  if (!(Number.isSafeInteger(size) && size >= 0 && size < 8 ** 11)) throw new TypeError('tar: soubor je příliš velký');
  const octal = (v, len, at) => h.write(`${v.toString(8).padStart(len - 1, '0')}\0`, at, 'latin1');
  h.write(name, 0, 'latin1');
  octal(0o600, 8, 100);
  octal(0, 8, 108);
  octal(0, 8, 116);
  octal(size, 12, 124);
  octal(Math.max(0, Math.floor(mtimeMs / 1000)), 12, 136);
  h.fill(0x20, 148, 156);
  h.write('0', 156, 'latin1');
  h.write('ustar\x0000', 257, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

/** {name, size} nebo null u prázdného (koncového) bloku. Bere jen obyčejné soubory ve formátu, který píše tarHeader. */
export function readTarHeader(h) {
  if (h.every(b => b === 0)) return null;
  const text = (from, to) => {
    const raw = h.toString('latin1', from, to), end = raw.indexOf('\0');
    if (end >= 0 && /[^\0 ]/.test(raw.slice(end))) throw bad('poškozená hlavička');
    return end < 0 ? raw : raw.slice(0, end);
  };
  const octal = (from, to) => {
    const t = text(from, to).trim();
    if (!/^[0-7]{1,12}$/.test(t)) throw bad('poškozená hlavička');
    return parseInt(t, 8);
  };
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
  if (h.toString('latin1', 257, 262) !== 'ustar' || octal(148, 156) !== sum) throw bad('není to záloha této aplikace');
  const type = h[156];
  if (type !== 0x30 && type !== 0) throw bad('obsahuje odkaz nebo jinou nepovolenou položku');
  if (text(157, 257) !== '' || text(345, 500) !== '') throw bad('obsahuje nepovolenou cestu');
  return { name: text(0, 100), size: octal(124, 136) };
}

class ByteReader {
  constructor(iterable) { this.it = iterable[Symbol.asyncIterator](); this.buf = Buffer.alloc(0); this.done = false; }

  async #more() {
    if (this.done) return false;
    const r = await this.it.next();
    if (r.done) { this.done = true; return false; }
    this.buf = this.buf.length ? Buffer.concat([this.buf, r.value]) : r.value;
    return true;
  }

  /** Přesně n bajtů po kouscích. */
  async *pieces(n) {
    while (n > 0) {
      if (!this.buf.length && !(await this.#more())) throw bad('je useknutý');
      const p = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(p.length);
      n -= p.length;
      if (p.length) yield p;
    }
  }

  async take(n) {
    const out = [];
    for await (const p of this.pieces(n)) out.push(p);
    return Buffer.concat(out);
  }

  async restIsZero() {
    do { if (this.buf.some(b => b !== 0)) return false; this.buf = Buffer.alloc(0); } while (await this.#more());
    return true;
  }
}

// ───────────── služba ─────────────

/** statfs a reserve jen pro testy (volné místo pro obnovu). */
export function createBackup(ctx, { exclusive, statfs = p => fsp.statfs(p), reserve = RESTORE_RESERVE }) {
  const { dataDir, clock, log, vault } = ctx;
  const snapshots = path.join(dataDir, 'snapshots');
  let restoring = false;

  // ---------- stažení ----------

  /** Otevře soubor a zapamatuje si jeho délku; co se připíše později, do zálohy nepatří. */
  async function grab(rel) {
    let fh;
    try { fh = await fsp.open(path.join(dataDir, rel), 'r'); } catch (e) {
      if (e.code === 'ENOENT') return null; // smazáno mezi výpisem a čtením
      throw e;
    }
    try { return { rel, fh, size: (await fh.stat()).size }; } catch (e) { await fh.close(); throw e; }
  }

  async function* content({ rel, fh, size }, hash) {
    yield tarHeader(rel, size, clock());
    for (let pos = 0; pos < size;) {
      const { bytesRead, buffer } = await fh.read(Buffer.allocUnsafe(Math.min(PIECE, size - pos)), 0, Math.min(PIECE, size - pos), pos);
      if (!bytesRead) throw new Error('soubor se během zálohy zkrátil');
      const piece = buffer.subarray(0, bytesRead);
      hash.update(piece);
      pos += bytesRead;
      yield piece;
    }
    if (paddingOf(size)) yield Buffer.alloc(paddingOf(size));
  }

  async function* archive() {
    const list = async (dir, re) => (await names(path.join(dataDir, dir))).map(n => `${dir}/${n}`).filter(n => re.test(n)).sort();
    const open = [];
    const manifest = { v: 1, app: 'finterm-moje', version: ctx.version, createdAt: new Date(clock()).toISOString(), files: [] };
    async function* add(f) {
      const hash = createHash('sha256');
      try { yield* content(f, hash); } finally { await f.fh.close(); }
      manifest.files.push({ path: f.rel, size: f.size, sha256: hash.digest('hex') });
    }
    // Deníky se zachytí v jednom okamžiku a dřív než schránky a bloby, na které navazují. Co se od té chvíle
    // smaže (přehraná položka schránky, trvale smazaný blob), zmizí z disku až po záloze, takže v ní nechybí.
    const release = vault.holdRemovals();
    try {
      for (const rel of ['vault.json', ...await list('db', KNOWN[1].re)]) { const f = await grab(rel); if (f) open.push(f); }
      while (open.length) yield* add(open.shift());
      for (const rel of [...await list('inbox/ops', KNOWN[2].re), ...await list('inbox/private', KNOWN[2].re), ...await list('blobs', KNOWN[3].re)]) {
        const f = await grab(rel);
        if (f) yield* add(f);
      }
    } finally {
      for (const f of open) await f.fh.close();
      await release();
    }
    const text = Buffer.from(JSON.stringify(manifest));
    yield tarHeader(MANIFEST, text.length, clock());
    yield Buffer.concat([text, Buffer.alloc(paddingOf(text.length) + 2 * BLOCK)]);
  }

  // ---------- obnova ----------

  /** Před založením a před každým souborem: po zápisu `need` bajtů musí na disku zůstat aspoň `reserve`. */
  async function room(need) {
    let free;
    try { const s = await statfs(dataDir); free = Number(s.bavail) * Number(s.bsize); } catch { return; } // nejde zjistit: neomezovat
    if (Number.isFinite(free) && free < need + reserve) throw new HttpError(507, 'Na disku není dost volného místa pro obnovu zálohy.', { code: 'NO_SPACE' });
  }

  async function unpack(source, dir) {
    const reader = new ByteReader(source);
    const seen = new Map();
    let manifest = null;
    for (const d of ['db', 'blobs', 'inbox', 'inbox/ops', 'inbox/private']) await fsp.mkdir(path.join(dir, d), { recursive: true, mode: 0o700 });
    for (;;) {
      const head = readTarHeader(await reader.take(BLOCK));
      if (!head) break;
      if (manifest) throw bad('má za seznamem souborů další data');
      if (head.name === MANIFEST) {
        if (head.size > MANIFEST_LIMIT) throw bad('seznam souborů je příliš velký');
        try { manifest = JSON.parse((await reader.take(head.size)).toString('utf8')); } catch (e) { if (e instanceof HttpError) throw e; throw bad('seznam souborů je poškozený'); }
      } else {
        const max = knownMax(head.name);
        if (!max || seen.has(head.name) || seen.size >= MAX_FILES) throw bad('obsahuje neznámý soubor');
        if (head.size > max) throw bad('obsahuje příliš velký soubor');
        await room(head.size);
        const hash = createHash('sha256');
        const fh = await fsp.open(path.join(dir, head.name), 'wx', 0o600);
        try {
          for await (const p of reader.pieces(head.size)) { hash.update(p); await fh.writeFile(p); }
          await fh.sync();
        } finally { await fh.close(); }
        seen.set(head.name, { size: head.size, sha256: hash.digest('hex') });
      }
      if ((await reader.take(paddingOf(head.size))).some(b => b !== 0)) throw bad('je poškozený');
    }
    if (!(await reader.restIsZero())) throw bad('má na konci data navíc');
    checkManifest(manifest, seen);
    await checkVaultFile(path.join(dir, 'vault.json'));
    for (const d of ['db', 'blobs', 'inbox/ops', 'inbox/private', 'inbox', '.']) await fsyncDir(path.join(dir, d));
    return seen.size;
  }

  function checkManifest(m, seen) {
    if (!m || m.app !== 'finterm-moje' || !Array.isArray(m.files)) throw bad('chybí seznam souborů');
    if (m.v !== 1) throw bad('vytvořila ho novější verze aplikace');
    if (m.files.length !== seen.size || new Set(m.files.map(f => f?.path)).size !== seen.size) throw bad('neodpovídá seznamu souborů');
    for (const f of m.files) {
      const got = seen.get(f?.path);
      if (!got || got.size !== f.size || got.sha256 !== f.sha256) throw bad('nesouhlasí kontrolní součet');
    }
    if (!seen.has('vault.json')) throw bad('chybí v něm klíče trezoru');
  }

  /** Stejná kontrola jako při odemčení: obnova nesmí založit trezor, který nepůjde otevřít ani znovu obnovit. */
  async function checkVaultFile(file) {
    try { parseMeta(await fsp.readFile(file, 'utf8')); } catch (e) {
      throw e.code === 'VAULT_VERSION' ? bad('vytvořila ho novější verze aplikace') : bad('klíče trezoru jsou poškozené');
    }
  }

  async function hasFiles(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(err => { if (err.code === 'ENOENT') return []; throw err; })) {
      if (!e.isDirectory() || await hasFiles(path.join(dir, e.name))) return true;
    }
    return false;
  }

  /** Přesune ověřené soubory na místo. `vault.json` až nakonec: dokud chybí, trezor neexistuje a obnovu jde zopakovat. */
  async function promote(dir) {
    if (vault.exists()) throw exists();
    const aside = path.join(dataDir, `pred-obnovou-${newId().slice(0, 8)}`);
    for (const p of PARTS) {
      const here = path.join(dataDir, p);
      if (await hasFiles(here)) {
        await fsp.mkdir(aside, { recursive: true, mode: 0o700 });
        await fsp.rename(here, path.join(aside, p));
        log('zaloha: starší data bez klíčů odložena stranou');
      } else await fsp.rm(here, { recursive: true, force: true });
      await fsp.rename(path.join(dir, p), here);
    }
    await fsyncDir(dataDir);
    await fsp.rename(path.join(dir, 'vault.json'), path.join(dataDir, 'vault.json'));
    await fsyncDir(dataDir);
  }

  const exists = () => new HttpError(409, 'Obnovit zálohu jde jen v aplikaci, která ještě nemá založený trezor.', { code: 'VAULT_EXISTS' });

  async function restore(stream, declared = 0) {
    if (vault.exists()) throw exists();
    if (restoring) throw new HttpError(409, 'Obnova už probíhá.', { code: 'BUSY' });
    await room(declared);
    restoring = true;
    const dir = path.join(dataDir, `.obnova-${newId()}`);
    try {
      await fsp.mkdir(dir, { mode: 0o700 });
      const files = await unpack(stream, dir);
      await exclusive(() => promote(dir));
      log(`zaloha: obnoveno ${files} souborů`);
      await ctx.audit('zaloha.obnovena', { files });
      return { ok: true, files };
    } finally {
      restoring = false;
      await fsp.rm(dir, { recursive: true, force: true }).catch(e => log(`zaloha: úklid ${e.code}`));
    }
  }

  // ---------- místní snímky ----------

  async function copyOpen(f, target) {
    try {
      const out = await fsp.open(target, 'wx', 0o600);
      try {
        for (let pos = 0; pos < f.size;) {
          const { bytesRead, buffer } = await f.fh.read(Buffer.allocUnsafe(Math.min(PIECE, f.size - pos)), 0, Math.min(PIECE, f.size - pos), pos);
          if (!bytesRead) throw new Error('soubor se během kopírování zkrátil');
          await out.writeFile(buffer.subarray(0, bytesRead));
          pos += bytesRead;
        }
        await out.sync();
      } finally { await out.close(); }
    } finally { await f.fh.close(); }
  }

  // Dokončení snímku a překlíčování jdou jedno po druhém: překlíčování, které přečetlo starší vault.json,
  // nesmí přepsat novější obálku, a snímek nesmí vzniknout až po překlíčování se starou.
  let snapQueue = Promise.resolve();
  function inSnapQueue(fn) {
    const run = snapQueue.then(fn);
    snapQueue = run.then(() => {}, () => {});
    return run;
  }

  // Smazaný obsah nesmí přežít KEEP dní ve snímcích (a po změně hesla jít otevřít novým heslem, viz rekeyNow): po zhuštění
  // kolekce se stejná id vyčistí i ve všech snímcích. Snímek, který se právě kopíruje, se vyčistí hned po přesunu.
  // Teprve když se povedou všechny, dostane úložiště ev.done() a přestane si id pamatovat; jinak čištění zopakuje po
  // příštím otevření části (zamčení nebo restart uprostřed).
  const copying = new Set(), scrubbing = new Set();
  async function scrubSnapshots(ev, days) {
    let ok = true;
    for (const day of days) {
      try { await ev.scrub(path.join(snapshots, day, 'db', `${ev.collection}.log`)); } catch (e) { ok = false; log(`backup: čištění snímku ${e?.code ?? e?.name}`); }
    }
    return ok;
  }
  function onErased(ev) {
    if (typeof ev?.scrub !== 'function' || !KNOWN[1].re.test(`db/${ev.collection}.log`)) return undefined;
    const parts = [...copying].map(job => { job.erased.push(ev); return job.clean; });
    parts.push(inSnapQueue(async () => scrubSnapshots(ev, (await names(snapshots)).filter(isDay))));
    const run = Promise.all(parts).then(ok => (ok.every(Boolean) ? ev.done?.() : undefined)).finally(() => scrubbing.delete(run));
    scrubbing.add(run);
    return run;
  }
  /** Počká na rozdělané čištění snímků (ukončení serveru). */
  const idle = () => Promise.allSettled([...scrubbing]);

  async function snapshot() {
    if (!vault.exists()) return null;
    const day = localDay(clock());
    const tmp = path.join(snapshots, `.tmp-${newId()}`);
    const { promise: clean, resolve: finished } = Promise.withResolvers();
    const job = { erased: [], clean };
    copying.add(job);
    let ok = true;
    try {
      await fsp.mkdir(path.join(tmp, 'db'), { recursive: true, mode: 0o700 });
      const copy = async rel => { const f = await grab(rel); if (f) await copyOpen(f, path.join(tmp, rel)); };
      for (const rel of (await names(path.join(dataDir, 'db'))).map(n => `db/${n}`).filter(n => KNOWN[1].re.test(n))) await copy(rel);
      await fsyncDir(path.join(tmp, 'db'));
      await inSnapQueue(async () => {
        // Obálka klíče až tady: heslo změněné během kopírování by jinak ve snímku na chvíli (po pádu do příštího startu)
        // nechalo obálku, kterou otevře vyřazené heslo.
        await copy('vault.json');
        await fsyncDir(tmp);
        await fsp.rm(path.join(snapshots, day), { recursive: true, force: true });
        ok = false;
        await fsp.rename(tmp, path.join(snapshots, day));
        await fsyncDir(snapshots);
        copying.delete(job);
        ok = true;
        for (const ev of job.erased) if (!await scrubSnapshots(ev, [day])) ok = false;
        // Heslo se mohlo změnit během kopírování a jeho překlíčování tento snímek ještě nevidělo.
        await rekeyNow();
        const days = (await names(snapshots)).filter(isDay).sort();
        for (const old of days.slice(0, -KEEP)) await fsp.rm(path.join(snapshots, old), { recursive: true, force: true });
      });
    } finally { copying.delete(job); finished(ok); await fsp.rm(tmp, { recursive: true, force: true }); }
    return day;
  }

  /**
   * Snímky dostanou aktuální obálku klíče, jinak by je dál otevíralo vyřazené heslo nebo záchranný klíč.
   * Běží po změně tajemství, po každém snímku a při startu (změnu mohl přerušit pád dřív, než se ohlásila).
   */
  const rekey = () => inSnapQueue(rekeyNow);

  async function rekeyNow() {
    let current, vaultId;
    try {
      current = await fsp.readFile(path.join(dataDir, 'vault.json'), 'utf8');
      ({ vaultId } = parseMeta(current));
    } catch (e) {
      // Poškozený nebo chybějící hlavní soubor nesmí přepsat snímky; zkusí se to znovu s dalším snímkem nebo startem.
      if (e.code !== 'ENOENT') log(`zaloha: snímky nejde překlíčovat ${e.code ?? e.name}`);
      return;
    }
    for (const day of (await names(snapshots)).filter(isDay)) {
      const dir = path.join(snapshots, day), file = path.join(dir, 'vault.json');
      let text;
      try { text = await fsp.readFile(file, 'utf8'); } catch (e) {
        if (e.code !== 'ENOENT') log(`zaloha: snímek ${day} ${e.code ?? e.name}`);
        continue;
      }
      if (text === current) continue;
      let theirs = null;
      try { theirs = JSON.parse(text).vaultId; } catch { /* nečitelný soubor snímek neotevře, není co měnit */ }
      if (theirs !== vaultId) continue;
      try { await writeFileAtomic(file, current); } catch (e) {
        if (e.renamed) continue;
        log(`zaloha: snímek ${day} nejde překlíčovat ${e.code ?? e.name}`);
        await retire(dir, file);
      }
    }
  }

  /** Snímek bez klíčů je lepší než snímek, který otevře vyřazené tajemství; jeho data otevře aktuální vault.json. */
  async function retire(dir, file) {
    try { await fsp.unlink(file); await fsyncDir(dir); } catch (e) {
      log(`zaloha: klíče snímku nejde smazat ${e.code ?? e.name}`);
      await fsp.rm(dir, { recursive: true, force: true }).catch(e2 => log(`zaloha: snímek nejde smazat ${e2.code ?? e2.name}`));
    }
  }

  /** Zbytky přerušené obnovy a snímku a snímky se starou obálkou klíče. Jen při startu. */
  async function cleanup() {
    for (const n of await names(dataDir)) if (/^\.obnova-[0-9a-f]{32}$/.test(n)) await fsp.rm(path.join(dataDir, n), { recursive: true, force: true });
    for (const n of await names(snapshots)) if (/^\.tmp-[0-9a-f]{32}$/.test(n)) await fsp.rm(path.join(snapshots, n), { recursive: true, force: true });
    await rekey().catch(e => log(`zaloha: snímky nejde překlíčovat ${e.code ?? e.name}`));
  }

  ctx.route('GET', '/api/zaloha', async () => {
    if (!vault.exists()) throw new HttpError(409, 'Trezor ještě není založený.', { code: 'NO_VAULT' });
    await ctx.audit('zaloha.stazena');
    return ctx.file({ body: archive(), name: `moje-${localDay(clock())}.mojezaloha`, mime: 'application/octet-stream' });
  }, { sudo: true });

  ctx.route('POST', '/api/obnova', req => restore(req.stream, Math.max(0, Number(req.headers['content-length']) || 0)), { auth: false, raw: 'stream', limit: RESTORE_LIMIT });

  ctx.on('rekey', rekey);
  ctx.on('store:erased', onErased);

  return { archive, restore, snapshot, rekey, cleanup, idle };
}
