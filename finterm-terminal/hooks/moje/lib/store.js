import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ConflictError, HttpError, ID_RE, LockedError, TMP_RE, appendDurable, ensureDir, newId, writeFileAtomic } from './util.js';
import { assertSchema, validate } from './schema.js';
import { SEALED_NOTIFY } from './notify.js';

const COMPS = ['ops', 'private'];
const NAME = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;
const SYSTEM = ['id', 'rev', 'createdAt', 'updatedAt', 'deletedAt'];
const SYSTEM_PROPS = {
  id: { type: 'string', format: 'id' },
  rev: { type: 'integer', minimum: 1 },
  createdAt: { type: 'string', format: 'datetime' },
  updatedAt: { type: 'string', format: 'datetime' },
  deletedAt: { type: 'string', format: 'datetime' },
};
const DEAD_LINES = 200;
const BATCH_YIELD = 500;
const DAY_MS = 86_400_000;
const BLOB_REF = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/g;
const BLOB_ID = /^[0-9a-f]{32}$/;
// Druhy zapečetěných položek, které na bloby nikdy neodkazují (úklid blobů na ně nečeká).
const BLOB_FREE_SEALS = [SEALED_NOTIFY];
// Smazání bez koše: deník se zhustí po chvíli klidu (série mazání = jedno zhuštění), nejpozději po ERASE_MAX_MS.
const ERASE_DELAY_MS = 1_000;
const ERASE_MAX_MS = 10_000;
// Opakované pokusy o zhuštění (záloha drží použité zapečetěné položky): prodlužují se až na ERASE_RETRY_MAX_MS.
const ERASE_RETRY_MAX_MS = 300_000;

const breathe = () => new Promise(resolve => { setImmediate(resolve); });

/** Zmrazí záznam i vnořené objekty. Úložiště uložený záznam nikdy nemění, takže zmrazit ho jde natrvalo. */
function freeze(v) {
  if (v === null || typeof v !== 'object' || Object.isFrozen(v)) return v;
  for (const x of Object.values(v)) freeze(x);
  return Object.freeze(v);
}

/** Výběr polí záznamu (kopie jen vybraných hodnot). */
function pick(rec, fields) {
  const out = {};
  for (const f of fields) if (Object.hasOwn(rec, f)) out[f] = clone(rec[f]);
  return out;
}
const notFound = () => new HttpError(404, 'Záznam neexistuje.', { code: 'NOT_FOUND' });
const readOnly = () => new HttpError(503, 'Soubor s těmito daty je poškozený, proto je jen pro čtení. Obnovte ho ze zálohy.', { code: 'READONLY' });
const unreadable = () => new HttpError(503, 'Soubor s těmito daty nejde z disku přečíst.', { code: 'UNREADABLE' });
const diskFull = cause => new HttpError(507, 'Na disku není dost místa, změna se neuložila.', { code: 'DISK_FULL', cause });

function clone(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(clone);
  const out = {};
  for (const k of Object.keys(v)) if (k !== '__proto__') out[k] = clone(v[k]);
  return out;
}

function fieldsOf(obj) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new HttpError(422, 'Očekává se objekt', { code: 'INVALID' });
  const out = { ...obj };
  for (const k of SYSTEM) delete out[k];
  return out;
}

/**
 * Šifrované kolekce nad trezorem. `emit(name, data)` dostává `change:<kolekce>` a `store:warning`.
 * Otevření a zavření části (`open:*`, `close:*`) oznamuje ten, kdo je řídí.
 */
export function createStore({ vault, dir, clock = () => Date.now(), log, emit = () => {}, eraseDelayMs = ERASE_DELAY_MS }) {
  const dbDir = path.join(dir, 'db');
  const cols = new Map();
  const blobRefs = new Map();
  const warnings = new Map();
  // epoch = kolikrát se část zavřela; rozdělaná práce podle ní pozná, že už nesmí nic dát do paměti.
  const comps = Object.fromEntries(COMPS.map(c => [c, { state: 'closed', epoch: 0, queue: Promise.resolve(), events: null }]));
  const say = msg => { typeof log === 'function' ? log(msg) : log?.info?.(msg); };

  for (const n of listDir()) if (TMP_RE.test(n)) try { fs.unlinkSync(path.join(dbDir, n)); } catch (e) { say(`store: úklid ${e.code}`); }

  // Klíč může smazat i přihlášení nebo ukončení serveru; otevřená data musí z paměti zmizet zároveň s ním.
  vault.onClose?.(shut);

  function listDir() {
    try { return fs.readdirSync(dbDir); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  }

  /** Zápisy, otevření i zhuštění jedné části běží po jednom a v pořadí volání. */
  function enqueue(comp, task) {
    const run = comps[comp].queue.then(task);
    comps[comp].queue = run.then(() => {}, () => {});
    return run;
  }

  function assertComp(comp) {
    if (!COMPS.includes(comp)) throw new TypeError('Neznámá část trezoru');
  }

  /* ---------- upozornění a události ---------- */

  function warn(code, comp, collection, count, message) {
    const w = { code, comp, collection, count, message, at: new Date(clock()).toISOString() };
    warnings.set(`${comp}|${code}|${collection}`, w);
    say(`store: ${code} ${collection ?? comp} ${count}`);
    send(comp, 'store:warning', w);
  }

  function deliver(name, data) {
    // Chyba posluchače nesmí shodit zápis, který už je na disku.
    try { Promise.resolve(emit(name, data)).catch(e => say(`store: posluchač ${e?.code ?? e?.name}`)); } catch (e) { say(`store: posluchač ${e?.code ?? e?.name}`); }
  }

  /** Události při otevírání počkají, až půjde z části číst. */
  function send(comp, name, data) {
    if (comps[comp].events) comps[comp].events.push([name, data]);
    else deliver(name, data);
  }

  /* ---------- stav kolekce v paměti ---------- */

  const emptyState = col => ({
    recs: new Map(), tombs: new Map(), index: new Map(Object.keys(col.index).map(f => [f, new Map()])),
    lines: 0, purged: 0, applied: new Set(), readonly: false, unreadable: false, pending: null, blocked: null, compactAfter: 0, compacting: false,
    erase: null, scrub: null, scrubSeq: 0,
  });

  function reindex(st, before, after) {
    for (const [field, byValue] of st.index) {
      for (const v of before ? [before[field]].flat() : []) {
        const ids = byValue.get(v);
        if (ids?.delete(before.id) && !ids.size) byValue.delete(v);
      }
      for (const v of after ? [after[field]].flat() : []) {
        if (v === undefined || v === null || typeof v === 'object') continue;
        if (!byValue.has(v)) byValue.set(v, new Set());
        byValue.get(v).add(after.id);
      }
    }
  }

  function remember(col, st, { id, rev, after, erase }) {
    reindex(st, st.recs.get(id), after);
    st.lines++;
    // Úprava s erase (zkrácení textu): odstraněný obsah zůstává ve starších řádcích stejně jako po smazání; značka je
    // v řádku samém, takže zhuštění naplánuje i otevření po pádu, kdy časovač scheduleErase v paměti nedoběhl.
    if (erase) st.purged++;
    // smazaná a vymazaná id: po zhuštění se stejný obsah vyčistí i ze snímků (backup, událost store:erased)
    if (erase || !after) (st.erased ??= new Set()).add(id);
    if (after) { st.recs.set(id, after); st.tombs.delete(id); } else {
      st.recs.delete(id);
      st.tombs.set(id, rev);
      // i bez koše: smazaný obsah zůstává ve starších řádcích, při otevření se proto zhustí
      st.purged++;
    }
  }

  /* ---------- deník ---------- */

  // ID záznamu bývá významové (kód programu prevence, den, kategorie), proto v otevřené části řádku stojí jen
  // štítek: HMAC klíčem části nad „kolekce|id“. Skutečné ID je jen v zašifrovaném těle (rec.id, u smazání id).
  const aad = (col, tag, rev) => `store|${col.name}|${tag}|${rev}`;
  const tagOf = (col, id) => vault.tag(col.comp, `${col.name}|${id}`);
  const TAG_RE = /^[A-Za-z0-9_-]{32}$/;

  function encodeLine(col, id, rev, body) {
    const t = tagOf(col, id);
    const plain = Buffer.from(JSON.stringify(body));
    const { n, c } = vault.encrypt(col.comp, aad(col, t, rev), plain);
    plain.fill(0);
    return Buffer.from(`{"t":"${t}","r":${rev},"n":"${n}","c":"${c}"}\n`);
  }

  /** null = poškozený řádek. Zamčení uprostřed čtení se nesmí zaměnit za poškození. */
  function decodeLine(col, bytes) {
    let line, body;
    try { line = JSON.parse(bytes.toString('utf8')); } catch { return null; }
    if (typeof line?.t !== 'string' || !TAG_RE.test(line.t) || !Number.isInteger(line.r) || line.r < 1) return null;
    let plain;
    try { plain = vault.decrypt(col.comp, aad(col, line.t, line.r), line); } catch (e) {
      if (e instanceof LockedError) throw e;
      return null;
    }
    try { body = JSON.parse(plain.toString('utf8')); } catch { return null; } finally { plain.fill(0); }
    const id = body?.op === 'put' ? body.rec?.id : body?.op === 'del' ? body.id : undefined;
    if (typeof id !== 'string' || !ID_RE.test(id) || (body.op === 'put' && body.rec.rev !== line.r)) return null;
    // Štítek musí patřit ID v těle: jinak by šlo řádek vydávat za jiný záznam téže kolekce.
    if (tagOf(col, id) !== line.t) return null;
    return { id, rev: line.r, after: body.op === 'put' ? body.rec : null, batch: body.b ?? [0, 1], seal: body.s ?? null, erase: body.e === 1 };
  }

  /**
   * Celý řádek, za kterým místo konce řádku stojí jiné bajty. Přerušený zápis nechá jen začátek řádku,
   * tohle je tedy poškození a potvrzená data se nesmí oříznout. Platný řádek má jediné „}“, na konci.
   */
  function wholeLine(col, buf, start, end) {
    const close = buf.indexOf(0x7d, start);
    return close !== -1 && close < end - 1 ? decodeLine(col, buf.subarray(start, close + 1)) : null;
  }

  async function load(col, alive) {
    const st = emptyState(col);
    let buf;
    try { buf = await fsp.readFile(col.file); } catch (e) {
      if (e.code === 'ENOENT') return st;
      st.readonly = st.unreadable = true;
      warn('UNREADABLE', col.comp, col.name, 1, `Data „${col.name}“ nejdou z disku přečíst.`);
      say(`store: čtení ${e.code}`);
      return st;
    }
    alive();

    let bad = 0, skipping = false, batch = [], cut = null, addNewline = false;
    const accept = e => {
      const known = st.recs.get(e.id)?.rev ?? st.tombs.get(e.id);
      // Verze jednoho záznamu jdou v deníku po jedné; jinak řádek chybí, opakuje se nebo změnil místo.
      if (known !== undefined && e.rev !== known + 1) {
        bad++;
        if (e.rev <= known) return;
      }
      remember(col, st, e);
      if (e.seal) st.applied.add(e.seal);
    };
    const flush = () => { batch.forEach(accept); batch = []; };

    for (let start = 0, n = 0; start < buf.length; n++) {
      if (n % BATCH_YIELD === BATCH_YIELD - 1) { await breathe(); alive(); }
      const nl = buf.indexOf(10, start);
      const end = nl === -1 ? buf.length : nl;
      let e = decodeLine(col, buf.subarray(start, end));
      if (!e && nl === -1 && (e = wholeLine(col, buf, start, end))) bad++;
      if (!e) {
        if (nl === -1) { cut = batch[0]?.start ?? start; batch = []; break; }
        bad++;
        skipping = true;
        flush();
      } else {
        e.start = start;
        const [k, size] = e.batch;
        if (k === batch.length && (k === 0 || size === batch[0].batch[1])) {
          skipping = false;
          batch.push(e);
          if (k === size - 1) flush();
        } else {
          if (!skipping) bad++;
          flush();
          if (k === 0 && size > 1) { skipping = false; batch.push(e); } else accept(e);
        }
        if (nl === -1) addNewline = true;
      }
      start = end + 1;
    }
    // Dávka platí celá, nebo vůbec: zbytek nedokončeného putMany se zahodí jako jeden neúplný konec.
    if (batch.length) { cut = batch[0].start; addNewline = false; }

    if (bad) {
      st.readonly = true;
      warn('DAMAGED', col.comp, col.name, bad, `Soubor s daty „${col.name}“ je poškozený. Zobrazují se jen čitelné záznamy a nejde do něj zapisovat. Obnovte ho ze zálohy.`);
      return st;
    }
    try {
      if (cut !== null) {
        const fh = await fsp.open(col.file, 'r+');
        try { await fh.truncate(cut); await fh.datasync(); } finally { await fh.close(); }
        say(`store: ${col.name} neúplný konec, zahozeno ${buf.length - cut} B`);
      } else if (addNewline) await appendDurable(col.file, '\n');
    } catch (e) {
      // Za neopravený konec se nesmí psát, vznikl by poškozený řádek uprostřed.
      st.readonly = true;
      warn('UNWRITABLE', col.comp, col.name, 1, `Do dat „${col.name}“ nejde zapisovat.`);
      say(`store: oprava konce ${e.code}`);
    }
    st.scrub = await readScrub(col);
    return st;
  }

  /** `ops` = [{id, rev, before, after, erase?}], `after: null` maže. Vrátí se až po zápisu na disk. */
  async function commit(col, st, ops, sealId) {
    const data = Buffer.concat(ops.map(({ id, rev, after, erase }, k) => encodeLine(col, id, rev, {
      ...(after ? { op: 'put', rec: after } : { op: 'del', id }),
      ...(erase ? { e: 1 } : {}),
      ...(ops.length > 1 ? { b: [k, ops.length] } : {}),
      ...(sealId && k === ops.length - 1 ? { s: sealId } : {}),
    })));
    await ensureDir(dbDir);
    try { await appendDurable(col.file, data); } catch (e) {
      if (e.torn && col.st === st) {
        st.readonly = true;
        warn('UNWRITABLE', col.comp, col.name, 1, `Do dat „${col.name}“ nejde zapisovat.`);
      }
      throw e.code === 'ENOSPC' || e.code === 'EDQUOT' ? diskFull(e) : e;
    }
    if (col.st !== st) return; // část se mezitím zavřela; zápis platí, do paměti už nepatří
    if (sealId) st.applied.add(sealId);
    for (const op of ops) remember(col, st, op);
    for (const { id, before, after } of ops) send(col.comp, `change:${col.name}`, { id, before: clone(before ?? null), after: clone(after) });
    if (wantsCompaction(col, st)) scheduleCompaction(col, st);
  }

  /* ---------- zhuštění ---------- */

  // Na každý smazaný záznam zůstává řádek s jeho poslední verzí, aby nové vložení stejného ID nezačalo od 1.
  const deadLines = st => st.lines - st.recs.size - st.tombs.size;
  const wantsCompaction = (col, st) => st.lines >= st.compactAfter && deadLines(st) > DEAD_LINES && deadLines(st) * 2 > st.lines;

  function scheduleCompaction(col, st) {
    if (st.compacting) return;
    st.compacting = true;
    enqueue(col.comp, () => compact(col)).catch(e => {
      say(`store: zhuštění ${col.name} ${e?.code ?? e?.name}`);
      // smazaný obsah po otevření části: zkusit znovu jako zhuštění po mazání (odstup, flushErase při ukončení)
      if (col.st === st && st.purged && !st.readonly && deadLines(st)) scheduleErase(col, st);
    }).finally(() => { st.compacting = false; });
  }

  /**
   * Po smazání v kolekci bez koše zůstane obsah čitelný ve starších řádcích deníku; zhustí se po chvíli klidu.
   * Každé další smazání čekání prodlouží, nejvýš na ERASE_MAX_MS od prvního. Zhuštění, které nešlo spustit
   * (čekající zapečetěné zápisy, značka položky, kterou ještě čte záloha), se zkouší znovu s prodlužujícím
   * se odstupem, dokud je část otevřená; po zavření části ho udělá příští otevření.
   */
  function scheduleErase(col, st) {
    const now = Date.now();
    const e = st.erase ??= { timer: null, deadline: now + Math.max(eraseDelayMs, ERASE_MAX_MS), tries: 0 };
    clearTimeout(e.timer);
    e.timer = setTimeout(() => runErase(col, st), Math.max(0, Math.min(eraseDelayMs, e.deadline - now)));
    e.timer.unref?.();
  }

  function runErase(col, st) {
    const e = st.erase;
    if (!e) return Promise.resolve();
    clearTimeout(e.timer);
    st.erase = null;
    if (col.st !== st) return Promise.resolve();
    return enqueue(col.comp, async () => {
      if (col.st !== st || !deadLines(st)) return;
      // Značky použitých položek se jinak vyprázdní až při příštím přehrání, a to bez čekajících zápisů nepřijde.
      if (st.applied.size && !st.pending) {
        try { await replay(col.comp); } catch (err) { if (!(err instanceof LockedError)) throw err; }
      }
      if (col.st !== st) return;
      // Selhání zápisu (EPERM, když na Windows záloha drží deník otevřený; ENOSPC, EIO) se zkouší znovu stejně jako
      // čekající zápisy: jinak by smazaný obsah zůstal v deníku až do dalšího smazání nebo otevření části.
      let done = false, failed = false;
      try { done = await compact(col); } catch (err) { failed = true; say(`store: zhuštění ${col.name} ${err?.code ?? err?.name}`); }
      if (!done && col.st === st && !st.erase && !st.readonly && deadLines(st) && (failed || st.purged || st.applied.size || st.pending)) {
        const tries = e.tries + 1, wait = Math.min(ERASE_MAX_MS * 2 ** (tries - 1), ERASE_RETRY_MAX_MS);
        if (tries === 5 && !failed) say(`store: zhuštění ${col.name} čeká na zapečetěné zápisy`);
        st.erase = { timer: null, deadline: Date.now() + wait, tries };
        st.erase.timer = setTimeout(() => runErase(col, st), wait);
        st.erase.timer.unref?.();
      }
    }).catch(err => say(`store: zhuštění ${col.name} ${err?.code ?? err?.name}`));
  }

  /** Hned provede naplánovaná zhuštění po mazání (ukončení serveru). */
  function flushErase() {
    // i kolekce, jejichž zhuštění dřív selhalo nebo se po smazání ještě nenaplánovalo (smazaný obsah v deníku)
    const due = [...cols.values()].filter(c => c.st && (c.st.erase || (c.st.purged && !c.st.readonly && deadLines(c.st))));
    for (const c of due) c.st.erase ??= { timer: null, deadline: 0, tries: 0 };
    return Promise.all(due.map(c => runErase(c, c.st)));
  }

  // Id, jejichž starý obsah může ještě být ve snímcích (db/<kolekce>.cistit, zašifrované klíčem části). Zhuštění z deníku
  // odstraní i značky, podle kterých se poznají, proto se seznam uloží před ním a zmizí, až když jsou snímky vyčištěné;
  // čištění přerušené zamčením nebo restartem tak zopakuje příští otevření části. Do snímků ani do zálohy nepatří.
  const scrubFile = col => path.join(dbDir, `${col.name}.cistit`);
  const scrubAad = col => `store|${col.name}|cistit`;

  async function readScrub(col) {
    let text;
    try { text = await fsp.readFile(scrubFile(col), 'utf8'); } catch (e) {
      if (e.code !== 'ENOENT') say(`store: seznam k vyčištění ${col.name} ${e.code}`);
      return null;
    }
    let plain = null;
    try {
      plain = vault.decrypt(col.comp, scrubAad(col), JSON.parse(text));
      return new Set(JSON.parse(plain.toString('utf8')));
    } catch (e) {
      if (e instanceof LockedError) throw e;
      say(`store: seznam k vyčištění ${col.name} je nečitelný`);
      return null;
    } finally { plain?.fill(0); }
  }

  async function keepScrub(col, st) {
    const ids = new Set([...(st.scrub ?? []), ...st.erased]);
    const plain = Buffer.from(JSON.stringify([...ids]));
    const sealed = vault.encrypt(col.comp, scrubAad(col), plain);
    plain.fill(0);
    try { await writeFileAtomic(scrubFile(col), JSON.stringify(sealed)); } catch (e) {
      if (!e.renamed) throw e;
      say(`store: nepotvrzený zápis složky ${e.code}`);
    }
    st.scrub = ids;
  }

  /** Ohlásí všechna dosud nevyčištěná id; posluchač po vyčištění všech snímků zavolá done(). */
  function askScrub(col, st) {
    // z poškozeného deníku nejde poznat živý záznam od smazaného, čištění by ho ze snímků odstranilo
    if (!st.scrub?.size || st.readonly) return;
    const ids = [...st.scrub], seq = ++st.scrubSeq;
    const done = () => enqueue(col.comp, async () => {
      if (col.st !== st || st.scrubSeq !== seq) return; // zavřená část, nebo novější seznam, který tenhle obsahuje
      await fsp.rm(scrubFile(col), { force: true });
      st.scrub = null;
    });
    send(col.comp, 'store:erased', { collection: col.name, comp: col.comp, ids, scrub: file => scrubCopy(col, file, ids), done });
  }

  /**
   * Přepíše deník živými záznamy a značkami smazaných (bez obsahu). Dokud ve schránce leží už použitá
   * zapečetěná položka, nesmí se spustit: značka o jejím použití je právě v řádku, který by zmizel.
   */
  async function compact(col) {
    const st = col.st;
    if (!st || st.readonly || st.pending || st.applied.size || !deadLines(st)) return false;
    const parts = [];
    const lines = [...[...st.recs.values()].map(rec => [rec.id, rec.rev, { op: 'put', rec }]), ...[...st.tombs].map(([id, rev]) => [id, rev, { op: 'del', id }])];
    for (const [id, rev, body] of lines) {
      parts.push(encodeLine(col, id, rev, body));
      if (parts.length % BATCH_YIELD === 0) {
        await breathe();
        if (col.st !== st) return false;
      }
    }
    try {
      if (st.erased?.size) await keepScrub(col, st);
      await writeFileAtomic(col.file, Buffer.concat(parts));
    } catch (e) {
      if (!e.renamed) {
        st.compactAfter = st.lines + DEAD_LINES;
        // samokontrola hlásí selhávající zhuštění (smazaný obsah zůstává v deníku); jen název kolekce, bez obsahu
        if (!st.compactFailed) { st.compactFailed = true; send(col.comp, 'store:compaction', { collection: col.name, ok: false }); }
        throw e;
      }
      say(`store: nepotvrzený zápis složky ${e.code}`);
    }
    st.lines = lines.length;
    st.purged = 0;
    if (st.compactFailed) { st.compactFailed = false; send(col.comp, 'store:compaction', { collection: col.name, ok: true }); }
    if (st.erased?.size) {
      st.erased = null;
      askScrub(col, st);
    }
    return true;
  }

  /**
   * Vyčistí kopii deníku (snímek) od obsahu smazaných a vymazaných záznamů: smazaný dostane jen značku, vymazaný
   * (patchMany s erase) aktuální verzi. Kopie se přepíše zhuštěná, bez dávek, takže zůstane čitelná pro obnovu.
   * Kopii, která nejde celá přečíst (jiný trezor, poškození), nechá být. → true = přepsáno. Dokud nejsou živá data
   * celá v paměti (zamčená, teprve se načítající nebo poškozená kolekce), skončí LockedError a kopii nezmění.
   */
  async function scrubCopy(col, file, ids) {
    const want = new Set(ids);
    let buf;
    try { buf = await fsp.readFile(file); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
    const state = new Map(), order = [], count = new Map();
    let batch = [];
    const take = e => { if (!state.has(e.id)) order.push(e.id); state.set(e.id, e); count.set(e.id, (count.get(e.id) ?? 0) + 1); };
    for (let start = 0, n = 0; start < buf.length; n++) {
      if (n % BATCH_YIELD === BATCH_YIELD - 1) await breathe();
      const nl = buf.indexOf(10, start);
      const end = nl === -1 ? buf.length : nl;
      if (end > start) {
        const e = decodeLine(col, buf.subarray(start, end));
        if (!e) return false;
        const [k, size] = e.batch;
        if (k !== batch.length || (k > 0 && size !== batch[0].batch[1])) return false;
        batch.push(e);
        if (k === size - 1) { batch.forEach(take); batch = []; }
      }
      start = end + 1;
    }
    const st = col.st, parts = [];
    if (!st || st.readonly) throw new LockedError(col.comp);
    // přepisuje se, jen když kopie drží obsah, který už v živých datech není: starší řádky záznamu (nezhuštěná kopie)
    // nebo jinou verzi, než je živá (značka smazání po zhuštění v kopii být může)
    if (!ids.some(id => count.get(id) > 1 || (state.get(id)?.after && st.recs.get(id)?.rev !== state.get(id).rev))) return false;
    for (const id of order) {
      const e = state.get(id);
      let rev = e.rev, body = e.after ? { op: 'put', rec: e.after } : { op: 'del', id };
      if (want.has(id)) {
        const live = st.recs.get(id);
        if (live) { rev = live.rev; body = { op: 'put', rec: live }; } else { rev = Math.max(rev, st.tombs.get(id) ?? 0); body = { op: 'del', id }; }
      }
      parts.push(encodeLine(col, id, rev, body));
    }
    await writeFileAtomic(file, Buffer.concat(parts));
    return true;
  }

  /* ---------- změny ---------- */

  function check(schema, value, prefix = '') {
    const { ok, errors } = validate(schema, value);
    if (ok) return;
    const at = errors.map(e => ({ ...e, path: prefix && e.path ? `${prefix}.${e.path}` : prefix || e.path }));
    throw Object.assign(new HttpError(422, at[0].message, { code: 'INVALID', field: at[0].path || null }), { errors: at });
  }

  /** Doplní systémová pole, aby šlo ověřit celý záznam ještě před zařazením do fronty. */
  function checkRecord(col, id, fields, prefix) {
    const now = new Date(clock()).toISOString();
    check(col.schema, { ...fields, id, rev: 1, createdAt: now, updatedAt: now }, prefix);
  }

  const expectRev = (cur, rev) => { if (rev !== undefined && rev !== null && (cur?.rev ?? 0) !== rev) throw new ConflictError(); };

  function nextRecord(st, cur, id, fields, at) {
    const rec = { id, rev: (cur?.rev ?? st.tombs.get(id) ?? 0) + 1, createdAt: cur?.createdAt ?? at, updatedAt: at, ...fields };
    if (cur?.deletedAt) rec.deletedAt = cur.deletedAt; // z koše vrací jen restore, ne synchronizace stejného záznamu
    return rec;
  }

  async function applyPut(col, st, items, { rev, at, sealId }) {
    const latest = new Map(), ops = [];
    for (const { id, fields } of items) {
      const before = latest.get(id) ?? st.recs.get(id);
      expectRev(before, rev);
      const after = nextRecord(st, before, id, fields, at);
      latest.set(id, after);
      ops.push({ id, rev: after.rev, before, after });
    }
    await commit(col, st, ops, sealId);
    return ops.map(o => clone(o.after));
  }

  async function applyPatch(col, st, id, fields, { rev, at, sealId }) {
    const before = st.recs.get(id);
    if (!before) throw notFound();
    expectRev(before, rev);
    const merged = { ...fieldsOf(before), ...fields };
    checkRecord(col, id, merged);
    const after = nextRecord(st, before, id, merged, at);
    await commit(col, st, [{ id, rev: after.rev, before, after }], sealId);
    return clone(after);
  }

  /** Dávka úprav jedním zápisem. Položka bez záznamu nebo se změněnou verzí se přeskočí, ostatní platí. */
  async function applyPatchMany(col, st, items, at, erase = false) {
    const latest = new Map(), ops = [], applied = [], conflicts = [];
    for (const [i, { id, fields, rev }] of items.entries()) {
      const before = latest.get(id) ?? st.recs.get(id);
      if (!before || (rev !== undefined && rev !== null && before.rev !== rev)) { conflicts.push(id); continue; }
      const merged = { ...fieldsOf(before), ...fields };
      checkRecord(col, id, merged, `[${i}]`);
      const after = nextRecord(st, before, id, merged, at);
      latest.set(id, after);
      ops.push({ id, rev: after.rev, before, after, ...(erase ? { erase: true } : {}) });
      applied.push(id);
    }
    if (ops.length) await commit(col, st, ops);
    return { applied, conflicts };
  }

  /**
   * Jedna změna ve frontě části. `sealed` se použije, když je část zavřená; bez něj změna skončí LockedError.
   */
  function change(col, direct, sealed) {
    return enqueue(col.comp, async () => {
      if (col.st?.pending) { // starší zapečetěné zápisy musí předejít tomuto
        try { await replay(col.comp); } catch (e) { if (!(e instanceof LockedError)) throw e; }
      }
      const st = col.st;
      if (!st) {
        if (!sealed) throw new LockedError(col.comp);
        return sealed();
      }
      if (st.unreadable) throw unreadable();
      if (st.readonly) throw readOnly();
      if (st.pending) throw st.pending;
      return direct(st);
    });
  }

  const now = () => new Date(clock()).toISOString();
  // Číslo verze se u zapečetěného zápisu pozná až po otevření části.
  const unopened = (id, fields) => ({ id, rev: null, ...fields });

  /* ---------- přehrání schránky ---------- */

  async function applySealed(col, st, item, sealId, at) {
    const opts = { rev: item.rev, at: new Date(at).toISOString(), sealId };
    if (item.op === 'put') {
      for (const { id, fields } of item.items) checkRecord(col, id, fields); // schéma se mohlo mezitím změnit aktualizací
      await applyPut(col, st, item.items, opts);
    } else if (item.op === 'patch') await applyPatch(col, st, item.id, item.fields, opts);
    else throw new TypeError('Neznámá zapečetěná změna');
  }

  /**
   * Použije zapečetěné zápisy v pořadí, každý právě jednou: ID položky se zapíše do stejného řádku deníku
   * jako změna, takže po pádu mezi zápisem a smazáním souboru se položka už jen smaže.
   * Přechodná chyba (plný disk) pozdrží jen dotčenou kolekci.
   */
  async function replay(comp) {
    const mine = () => [...cols.values()].filter(c => c.comp === comp && c.st);
    for (const c of mine()) c.st.blocked = null;
    let failure = null, result = null;
    try {
      result = await vault.drainInbox(comp, async (type, item, { id, at }) => {
        if (typeof item?.col !== 'string') throw new TypeError('Zapečetěná změna bez kolekce');
        const col = cols.get(item.col);
        if (!col || col.comp !== comp) { say('store: zapečetěný zápis do neznámé kolekce čeká'); return false; }
        const st = col.st;
        if (!st) {
          if (comps[comp].state === 'closed') throw new LockedError(comp);
          return false;
        }
        if (st.applied.has(id)) return true;
        if (st.readonly || st.blocked) return false;
        try { await applySealed(col, st, item, id, at); } catch (e) {
          if (e instanceof TypeError || (e instanceof HttpError && e.status < 500)) throw e;
          st.blocked = e;
          return false;
        }
        return true;
      }, { types: ['store'] });
    } catch (e) {
      if (e instanceof LockedError) throw e;
      failure = e;
      say(`store: schránka ${e?.code ?? e?.name}`);
    }
    for (const c of mine()) {
      c.st.pending = c.st.blocked ?? failure;
      // Položka, kterou ještě čte záloha, leží na disku dál; značka v deníku ji musí dál rozpoznat.
      if (!failure && !result.stuck && !result.deferred) c.st.applied.clear();
    }
    if (result?.rejected.length) {
      warn('SEALED_REJECTED', comp, null, result.rejected.length, 'Některé zápisy přijaté při zamčení nešlo použít. Zůstaly odložené stranou, nic se nesmazalo.');
    }
    if (mine().some(c => c.st.pending)) warn('SEALED_PENDING', comp, null, 1, 'Zápisy přijaté při zamčení se zatím nepodařilo uložit. Zkontrolujte volné místo na disku.');
    else warnings.delete(`${comp}|SEALED_PENDING|null`);
    return { done: result?.done ?? 0, rejected: result?.rejected.length ?? 0 };
  }

  /* ---------- otevření a zavření části ---------- */

  const forgetWarnings = (comp, name) => {
    for (const [k, w] of warnings) if (w.comp === comp && w.collection !== null && (!name || w.collection === name)) warnings.delete(k);
  };

  /**
   * Načte deníky a použije zapečetěné zápisy. Trezor už musí být odemčený.
   * Vrací {replayed, rejected, warnings}.
   */
  function openComp(comp) {
    assertComp(comp);
    return enqueue(comp, async () => {
      const c = comps[comp];
      const listed = () => [...warnings.values()].filter(w => w.comp === comp).map(w => ({ ...w }));
      if (c.state === 'open') return { replayed: 0, rejected: 0, warnings: listed() };
      if (vault.info()[comp] !== 'open') throw new LockedError(comp);
      const epoch = c.epoch;
      const alive = () => { if (c.epoch !== epoch) throw new LockedError(comp); };
      const mine = [...cols.values()].filter(x => x.comp === comp);
      forgetWarnings(comp);
      c.state = 'opening';
      const events = c.events = [];
      let result;
      try {
        for (const col of mine) {
          const st = await load(col, alive);
          alive();
          col.st = st;
        }
        result = await replay(comp);
        alive();
      } catch (e) {
        if (c.epoch === epoch) shut(comp);
        throw e;
      }
      c.state = 'open';
      c.events = null;
      for (const [name, data] of events) deliver(name, data);
      for (const col of mine) if (col.st) askScrub(col, col.st);
      for (const col of mine) if (col.st && (wantsCompaction(col, col.st) || col.st.purged)) scheduleCompaction(col, col.st);
      return { replayed: result.done, rejected: result.rejected, warnings: listed() };
    });
  }

  function shut(comp) {
    const c = comps[comp];
    c.epoch++;
    c.state = 'closed';
    c.events = null;
    for (const col of cols.values()) {
      if (col.comp !== comp) continue;
      clearTimeout(col.st?.erase?.timer);
      col.st = null;
    }
  }

  /**
   * Data zmizí z paměti hned, slib se splní po dokončení rozepsaných zápisů. Zápisy čekající ve frontě se
   * zapečetí. Klíč v trezoru nemaže, to dělá `vault.close`.
   */
  async function closeComp(comp = 'all') {
    if (comp !== 'all') assertComp(comp);
    const which = comp === 'all' ? COMPS : [comp];
    which.forEach(shut);
    await Promise.all(which.map(c => enqueue(c, () => {})));
  }

  /* ---------- bloby ---------- */

  /** Bloby, na které odkazuje kterýkoli záznam; null, když některá data teď nejdou přečíst. */
  async function blobsInUse() {
    for (const comp of COMPS) {
      // Odložená upozornění (notify.deferred) na bloby neodkazují; čekat na ně by zastavilo mazání do rána.
      if (comps[comp].state !== 'open' || await vault.pending(comp, { ignore: BLOB_FREE_SEALS })) return null;
    }
    // Deník bez zaregistrované kolekce (vypnutý modul) může na bloby také odkazovat.
    if (listDir().some(n => n.endsWith('.log') && !cols.has(n.slice(0, -4)))) return null;
    const used = new Set();
    for (const col of cols.values()) {
      if (!col.st || col.st.readonly || col.st.pending) return null;
      const refs = blobRefs.get(col.name);
      for (const rec of col.st.recs.values()) {
        // Vedle hlášených odkazů se hledá i v textu záznamu: zapomenuté blobRefs nesmí smazat dokument.
        for (const [id] of JSON.stringify(rec).matchAll(BLOB_REF)) used.add(id);
        for (const id of refs?.(freeze(rec)) ?? []) used.add(id);
      }
    }
    return used;
  }

  async function removeBlobs(ids) {
    if (!ids.length) return 0;
    const used = await blobsInUse();
    if (!used) { say(`store: ${ids.length} blobů počká na úklid`); return 0; }
    let removed = 0;
    for (const id of new Set(ids)) {
      if (used.has(id)) continue;
      try { if (await vault.deleteBlob(id)) removed++; } catch (e) { say(`store: smazání blobu ${e?.code ?? e?.name}`); }
    }
    return removed;
  }

  /** Smazání jedním zápisem: s košem označí, bez koše smaže a naplánuje zhuštění deníku. */
  async function removeRecords(col, st, recs) {
    if (!recs.length) return;
    const at = now();
    await commit(col, st, recs.map(before => ({ id: before.id, rev: before.rev + 1, before, after: col.trash ? { ...before, rev: before.rev + 1, updatedAt: at, deletedAt: at } : null })));
    if (!col.trash && col.st === st) scheduleErase(col, st);
  }

  async function restoreRecords(col, st, recs) {
    if (!recs.length) return [];
    const at = now();
    const ops = recs.map(before => {
      const { deletedAt, ...rest } = before;
      const after = { ...rest, rev: before.rev + 1, updatedAt: at };
      return { id: before.id, rev: after.rev, before, after };
    });
    await commit(col, st, ops);
    return ops.map(o => o.after);
  }

  /** Nejdřív trvale zmizí záznam, pak bloby: po pádu zůstane nejvýš blob bez odkazu, který smaže úklid. */
  async function purgeRecords(col, st, ids) {
    const gone = ids.map(id => st.recs.get(id)).filter(Boolean);
    if (!gone.length) return 0;
    const refs = gone.flatMap(rec => [...(blobRefs.get(col.name)?.(clone(rec)) ?? [])]);
    await commit(col, st, gone.map(before => ({ id: before.id, rev: before.rev + 1, before, after: null })));
    // Starší verze by v deníku zůstaly dál čitelné, proto se hned zhustí; když to teď nejde, zkusí se to znovu.
    let done = false;
    try { done = await compact(col); } catch (e) { say(`store: zhuštění ${col.name} ${e?.code ?? e?.name}`); }
    if (!done && col.st === st && deadLines(st)) scheduleErase(col, st);
    await removeBlobs(refs);
    return gone.length;
  }

  /** Vyprázdní z koše záznamy smazané před více než `days` dny; vrací jejich počet. */
  async function purgeExpired({ days = 30 } = {}) {
    let total = 0;
    for (const col of cols.values()) {
      if (!col.trash || comps[col.comp].state !== 'open') continue;
      try {
        total += await change(col, st => {
          const limit = new Date(clock() - days * DAY_MS).toISOString();
          return purgeRecords(col, st, [...st.recs.values()].filter(r => r.deletedAt && r.deletedAt < limit).map(r => r.id));
        });
      } catch (e) { say(`store: koš ${col.name} ${e?.code ?? e?.name}`); }
    }
    return total;
  }

  /** Smaže bloby bez odkazu starší než `olderMs`. Když nejde ověřit všechna data, nesmaže nic a vrací null. */
  function sweepBlobs({ olderMs = DAY_MS } = {}) {
    // Obě fronty zaráz, aby během úklidu nepřibyl odkaz na právě mazaný blob.
    return enqueue('ops', () => enqueue('private', async () => {
      const old = (await vault.listBlobs()).filter(b => clock() - b.mtimeMs > olderMs).map(b => b.id);
      if (!await blobsInUse()) return null;
      return removeBlobs(old);
    }));
  }

  /**
   * Smaže blob hned, když na něj nic neodkazuje. false = odkaz existuje, blob neexistuje nebo teď nejde ověřit
   * všechna data (zavřená část); takový blob smaže později úklid bez odkazu.
   */
  function releaseBlob(id) {
    if (typeof id !== 'string' || !BLOB_ID.test(id)) return Promise.resolve(false);
    return enqueue('ops', () => enqueue('private', async () => {
      const used = await blobsInUse();
      if (!used || used.has(id)) return false;
      try { return await vault.deleteBlob(id); } catch (e) {
        if (e?.status === 404) return false;
        throw e;
      }
    }));
  }

  /* ---------- kolekce ---------- */

  function collection(name, { comp, schema, index = {}, trash = false } = {}) {
    if (typeof name !== 'string' || !NAME.test(name) || name.length > 64) throw new TypeError('Neplatný název kolekce');
    assertComp(comp);
    // Bez rozlišení velikosti písmen by na Windows dvě kolekce sdílely jeden soubor.
    if ([...cols.keys()].some(k => k.toLowerCase() === name.toLowerCase())) throw new Error(`Kolekce ${name} už existuje`);
    assertSchema(schema, name);
    const full = assertSchema({ ...schema, properties: { ...SYSTEM_PROPS, ...schema.properties } }, name);
    const col = {
      name, comp, trash: !!trash, index: Object.fromEntries(Object.entries(index).filter(([, on]) => on)),
      schema: full, partial: { ...full, required: [] }, file: path.join(dbDir, `${name}.log`), st: null,
    };

    const read = () => {
      if (comps[comp].state !== 'open' || !col.st) throw new LockedError(comp);
      if (col.st.unreadable) throw unreadable();
      return col.st;
    };
    const idOf = obj => {
      if (obj?.id === undefined || obj?.id === null) return newId();
      if (typeof obj.id !== 'string' || !ID_RE.test(obj.id)) throw new HttpError(422, 'Neplatný identifikátor', { code: 'INVALID', field: 'id' });
      return obj.id;
    };
    const known = id => typeof id === 'string' && ID_RE.test(id);

    async function putAll(list, rev, prefix) {
      const items = list.map((obj, i) => {
        const fields = fieldsOf(obj), id = idOf(obj);
        checkRecord(col, id, fields, prefix ? `[${i}]` : '');
        return { id, fields: JSON.parse(JSON.stringify(fields)) };
      });
      if (!items.length) return [];
      return change(col, st => applyPut(col, st, items, { rev, at: now() }), async () => {
        await vault.seal(comp, 'store', { col: name, op: 'put', items, rev });
        return items.map(({ id, fields }) => unopened(id, fields));
      });
    }

    /**
     * Jak vydat záznam: výchozí je hluboká kopie. `{clone:false}` vrátí uložený záznam zmrazený (jen ke čtení,
     * zápis do něj vyhodí TypeError); `{fields:[…]}` kopii jen vybraných polí. Pro velké kolekce, kde je kopie drahá.
     */
    const outOf = opts => {
      const fields = opts?.fields;
      if (fields !== undefined) {
        if (!Array.isArray(fields) || fields.some(f => typeof f !== 'string')) throw new TypeError('fields musí být seznam názvů polí');
        return rec => pick(rec, fields);
      }
      return opts?.clone === false ? freeze : clone;
    };
    const ids = list => {
      if (!Array.isArray(list)) throw new TypeError('Očekává se seznam ID');
      return [...new Set(list)].filter(known);
    };

    col.api = {
      name, comp, trash: col.trash,
      get: (id, opts) => {
        const rec = read().recs.get(id);
        return rec ? outOf(opts)(rec) : null;
      },
      list(filter, opts) {
        if (filter !== null && typeof filter === 'object') [filter, opts] = [undefined, filter];
        const deleted = !!opts?.deleted, out = [], give = outOf(opts);
        // Filtr dostane uložený záznam vždy zmrazený: zápis do něj vyhodí TypeError, ať záznam předtím četl kdokoli.
        for (const rec of read().recs.values()) if (!!rec.deletedAt === deleted && (!filter || filter(freeze(rec)))) out.push(give(rec));
        return out;
      },
      /** Záznamy podle indexovaného pole; u seznamu stačí shoda jedné položky. */
      by(field, value, { deleted = false, ...opts } = {}) {
        const st = read();
        if (!st.index.has(field)) throw new TypeError(`Pole ${field} nemá index`);
        return [...(st.index.get(field).get(value) ?? [])].map(id => st.recs.get(id)).filter(r => !!r.deletedAt === !!deleted).map(outOf(opts));
      },
      count() {
        let n = 0;
        for (const rec of read().recs.values()) if (!rec.deletedAt) n++;
        return n;
      },
      put: async (obj, { rev } = {}) => (await putAll([obj], rev))[0],
      putMany: async list => putAll([...list], undefined, true),
      async patch(id, partial, { rev } = {}) {
        if (!known(id)) throw notFound();
        const fields = fieldsOf(partial);
        check(col.partial, { ...fields, id });
        const data = JSON.parse(JSON.stringify(fields));
        return change(col, st => applyPatch(col, st, id, data, { rev, at: now() }), async () => {
          await vault.seal(comp, 'store', { col: name, op: 'patch', id, fields: data, rev });
          return unopened(id, data);
        });
      },
      /** S košem jen označí, bez koše smaže (a naplánuje zhuštění deníku). false = záznam není nebo už v koši je. */
      del: async (id, { rev } = {}) => change(col, async st => {
        const before = st.recs.get(id);
        if (!before || before.deletedAt) return false;
        expectRev(before, rev);
        await removeRecords(col, st, [before]);
        return true;
      }),
      /** Smaže víc záznamů jedním zápisem; vrací ID, která se opravdu smazala (chybějící a už smazané se přeskočí). */
      delMany: async list => {
        const wanted = ids(list);
        if (!wanted.length) return [];
        return change(col, async st => {
          const gone = wanted.map(id => st.recs.get(id)).filter(r => r && !r.deletedAt);
          await removeRecords(col, st, gone);
          return gone.map(r => r.id);
        });
      },
      restore: async id => change(col, async st => {
        const before = st.recs.get(id);
        if (!before) throw notFound();
        if (!before.deletedAt) return clone(before);
        const [after] = await restoreRecords(col, st, [before]);
        return clone(after);
      }),
      /** Obnoví víc záznamů z koše jedním zápisem; vrací obnovené záznamy. Chybějící a nesmazané se přeskočí. */
      restoreMany: async list => {
        const wanted = ids(list);
        if (!wanted.length) return [];
        return change(col, async st => (await restoreRecords(col, st, wanted.map(id => st.recs.get(id)).filter(r => r?.deletedAt))).map(clone));
      },
      purge: async id => change(col, async st => (await purgeRecords(col, st, [id])) > 0),
      /** Trvale smaže víc záznamů jedním zápisem a jedním zhuštěním; vrací jejich ID. */
      purgeMany: async list => {
        const wanted = ids(list);
        if (!wanted.length) return [];
        return change(col, async st => {
          const present = wanted.filter(id => st.recs.has(id));
          await purgeRecords(col, st, present);
          return present;
        });
      },
      /**
       * Dávka úprav [{id, fields, rev?}] jedním zápisem → {applied:[id], conflicts:[id]}. Položka, jejíž záznam chybí
       * nebo má jinou verzi než `rev`, se přeskočí (conflicts); neplatná pole odmítnou celou dávku (422).
       * `{erase:true}`: úprava odstraňuje obsah (zkrácení textu), takže starší verze záznamů se z deníku zhustí stejně
       * jako po smazání bez koše (po chvíli klidu, nejvýš po ERASE_MAX_MS). Řádky úprav nesou značku, takže když proces
       * skončí dřív, než zhuštění proběhne, udělá ho příští otevření části. Jen pro otevřenou část, zavřená vyhodí LockedError.
       */
      async patchMany(list, { erase = false } = {}) {
        if (!Array.isArray(list)) throw new TypeError('patchMany: očekává se seznam');
        const items = list.map((item, i) => {
          if (item === null || typeof item !== 'object') throw new HttpError(422, 'Očekává se objekt', { code: 'INVALID', field: `[${i}]` });
          const fields = fieldsOf(item.fields);
          if (!known(item.id)) return { id: item.id, fields: null };
          check(col.partial, { ...fields, id: item.id }, `[${i}]`);
          return { id: item.id, fields: JSON.parse(JSON.stringify(fields)), rev: item.rev };
        });
        const bad = items.filter(x => x.fields === null).map(x => x.id);
        const good = items.filter(x => x.fields !== null);
        if (!good.length) return { applied: [], conflicts: bad };
        const out = await change(col, async st => {
          const r = await applyPatchMany(col, st, good, now(), erase === true);
          if (erase === true && r.applied.length && col.st === st) scheduleErase(col, st);
          return r;
        });
        return { applied: out.applied, conflicts: [...bad, ...out.conflicts] };
      },
    };
    cols.set(name, col);

    if (comps[comp].state !== 'closed') {
      enqueue(comp, async () => {
        const c = comps[comp], epoch = c.epoch;
        if (c.state !== 'open' || col.st) return;
        const st = await load(col, () => { if (c.epoch !== epoch) throw new LockedError(comp); });
        if (c.epoch !== epoch) return;
        col.st = st;
        askScrub(col, st);
        await replay(comp);
      }).catch(e => say(`store: načtení ${name} ${e?.code ?? e?.name}`));
    }
    return col.api;
  }

  return {
    collection,
    col: name => cols.get(name)?.api,
    openComp, closeComp,
    blobRefs(name, fn) { blobRefs.set(name, fn); },
    warnings: () => [...warnings.values()].map(w => ({ ...w })),
    purgeExpired, sweepBlobs, releaseBlob, flushErase,
  };
}
