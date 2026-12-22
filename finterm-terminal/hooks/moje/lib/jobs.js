// Fronta úloh pro AI počítač a protokol /worker/*. Fronta je jen v paměti, obsah úloh se nikdy nezapisuje ani neloguje.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';
import { HttpError, LockedError, newId, safeEqual, sha256hex, writeFileAtomic } from './util.js';

export const SEALED_JOB = 'job';

const LEASE_MS = 120_000;
const POLL_MS = 25_000;
const MAX_ATTEMPTS = 3;
const ENV_PAUSE_MS = 5 * 60_000;
const ONLINE_MS = 90_000;
const SEEN_SAVE_MS = 15 * 60_000;

const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_TTL_MS = 10 * 60_000;
const PAIR_TRIES = 5;

const KINDS = ['ocr', 'llm', 'stt'];
const COMPS = ['ops', 'private'];
const MAX_WAITING = 2000;
const MAX_WAITING_BYTES = 64 * 1024 * 1024;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_META_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
// Tělo požadavku bývá větší než samotný výsledek: Python zapisuje diakritiku jako \uXXXX.
const MAX_RESULT_BODY = 8 * 1024 * 1024;
const PAIR_BODY = 8 * 1024;
const MAX_PAGE_CHARS = 200_000;
const MAX_PAGES = 1000;
const MAX_SETTLED = 100;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isLocked = (err) => err instanceof LockedError || err?.code === 'LOCKED';
const isEnv = (code) => code === 'ENV' || code.startsWith('ENV_');
const iso = (ts) => (ts ? new Date(ts).toISOString() : null);
const short = (id) => String(id).slice(0, 8);
const cleanLine = (v, max) => (typeof v === 'string' ? v.slice(0, max * 4).replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, max) : '');
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);

const unauthorized = () => new HttpError(401, 'Neplatný token AI počítače.', { code: 'UNAUTHORIZED' });
const notApproved = () => new HttpError(403, 'AI počítač čeká na schválení v aplikaci.', { code: 'NOT_APPROVED' });
const badCode = () => new HttpError(403, 'Párovací kód neplatí. Vytvořte v aplikaci nový.', { code: 'BAD_CODE' });
const leaseGone = () => new HttpError(409, 'Zápůjčka úlohy už neplatí.', { code: 'LEASE_EXPIRED' });

function newPairCode() {
  let s = '';
  for (let i = 0; i < 8; i++) s += PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
const hashCode = (code) => sha256hex(Buffer.from(String(code ?? '').slice(0, 64).toUpperCase().replace(/[^A-Z0-9]/g, '')));

function cleanCaps(caps) {
  return Object.fromEntries(KINDS.map((k) => [k, isObject(caps) && Boolean(caps[k])]));
}

function cleanError(error) {
  const code = cleanLine(error?.code, 40).toUpperCase().replace(/[^A-Z0-9_]/g, '') || 'WORKER';
  return { code, message: cleanLine(error?.message, 300) || 'AI počítač úlohu nezpracoval.' };
}

// Převezme jen pole ze specifikace, vše navíc zahodí. Vrací {value} nebo {problem}.
function cleanResult(kind, result) {
  if (!isObject(result)) return { problem: 'chybí výsledek' };
  let value;
  if (kind === 'ocr') {
    if (!Array.isArray(result.pages) || result.pages.length > MAX_PAGES) return { problem: 'neplatný seznam stran' };
    const pages = [];
    for (const p of result.pages) {
      if (!isObject(p) || !Number.isSafeInteger(p.n) || p.n < 1 || typeof p.text !== 'string') return { problem: 'neplatná strana' };
      if (p.text.length > MAX_PAGE_CHARS) return { problem: 'příliš dlouhý text strany' };
      if (p.source !== 'text' && p.source !== 'ocr') return { problem: 'neplatný zdroj strany' };
      pages.push({ n: p.n, text: p.text, source: p.source, conf: Number.isFinite(p.conf) ? p.conf : null });
    }
    value = { pages, truncated: result.truncated === true };
  } else if (kind === 'llm') {
    if (typeof result.text !== 'string') return { problem: 'chybí text' };
    value = {
      text: result.text,
      model: cleanLine(result.model, 200) || null,
      promptTokens: count(result.promptTokens),
      outTokens: count(result.outTokens),
      truncated: result.truncated === true,
    };
  } else {
    if (typeof result.text !== 'string') return { problem: 'chybí text' };
    value = { text: result.text };
  }
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_RESULT_BYTES) return { problem: 'příliš velký výsledek' };
  return { value };
}

// Ověří zadání od modulu a udělá z něj neměnný snímek. TypeError = chyba modulu, její text neobsahuje data.
function prepare({ key, kind, comp, input, limits = {}, prio = 5, handler, meta = null } = {}) {
  const need = (ok, what) => { if (!ok) throw new TypeError(`jobs.enqueue: neplatné pole ${what}`); };
  need(typeof key === 'string' && key.length >= 1 && key.length <= 300, 'key');
  need(KINDS.includes(kind), 'kind');
  need(COMPS.includes(comp), 'comp');
  need(typeof handler === 'string' && handler.length >= 1 && handler.length <= 100, 'handler');
  need(Number.isInteger(prio) && prio >= 0 && prio <= 9, 'prio');
  need(isObject(input), 'input');
  need(isObject(limits), 'limits');

  const { blobId = null, data = null, ...rest } = input;
  need(data === null || data instanceof Uint8Array, 'input.data');
  need(blobId === null || (typeof blobId === 'string' && blobId !== ''), 'input.blobId');
  need(kind === 'llm' ? !blobId && !data : Boolean(blobId) !== Boolean(data), 'input (soubor)');

  const inputJson = JSON.stringify(rest);
  const metaJson = JSON.stringify(meta ?? null);
  need(typeof metaJson === 'string' && Buffer.byteLength(metaJson) <= MAX_META_BYTES, 'meta');
  if (Buffer.byteLength(inputJson) > MAX_INPUT_BYTES) {
    throw new HttpError(413, 'Vstup pro AI počítač je příliš velký.', { code: 'INPUT_TOO_LARGE' });
  }
  const file = data ? Buffer.from(data) : null;
  const print = sha256hex(Buffer.from(JSON.stringify([kind, comp, inputJson, limits, handler, metaJson, blobId, file && sha256hex(file)])));
  return {
    key, kind, comp, prio, handler, blobId, inputJson, print,
    limits: structuredClone(limits),
    meta: JSON.parse(metaJson),
    data: file,
    bytes: Buffer.byteLength(inputJson) + metaJson.length + (file?.length ?? 0),
    attempts: 0,
    seq: 0,
  };
}

export function createJobs(ctx, { pollMs = POLL_MS } = {}) {
  const { clock, vault } = ctx;
  const file = join(ctx.dataDir, 'workers.json');

  let workers = loadWorkers();
  let saving = Promise.resolve();
  let seenSavedAt = 0;
  let pairing = null;

  const waiting = new Map();
  const settled = new Map();
  const handlers = new Map();
  const failHandlers = new Map();
  const leaseHandlers = new Map();
  const background = new Set();
  const counters = Object.fromEntries(KINDS.map((k) => [k, { done: 0, failed: 0, avgS: null }]));
  const speed = { llm: null, ocr: null };
  let seq = 0;
  let lease = null;
  let waiter = null;
  let alarm = null;
  let paused = false;
  let envPause = null;
  let info = { caps: null, models: [], load: null, version: null };
  let stopped = false;

  const isOpen = (comp) => vault.info()[comp] === 'open';
  const approved = () => workers.find((w) => w.approvedAt) ?? null;
  const pending = () => workers.find((w) => !w.approvedAt) ?? null;

  function audit(event, data) {
    try {
      Promise.resolve(ctx.audit(event, data)).catch((err) => ctx.log(`jobs: audit ${err?.code ?? 'ERR'}`));
    } catch (err) {
      ctx.log(`jobs: audit ${err?.code ?? 'ERR'}`);
    }
  }

  // ---------- spárované počítače ----------

  function loadWorkers() {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') ctx.log(`jobs: workers.json ${err.code}`);
      return [];
    }
    try {
      const list = JSON.parse(raw).filter((w) => isObject(w) && /^[0-9a-f]{32}$/.test(w.id) && /^[0-9a-f]{64}$/.test(w.tokenHash));
      const time = (v) => (Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
      const all = list.map((w) => ({
        id: w.id, name: cleanLine(w.name, 60) || 'AI počítač', tokenHash: w.tokenHash, approvedAt: time(w.approvedAt), lastSeen: time(w.lastSeen),
      }));
      return [all.find((w) => w.approvedAt), all.find((w) => !w.approvedAt)].filter(Boolean);
    } catch {
      ctx.log('jobs: workers.json je poškozený, AI počítač je potřeba spárovat znovu');
      return [];
    }
  }

  function saveWorkers() {
    const write = () => writeFileAtomic(file, `${JSON.stringify(workers.map((w) => ({
      id: w.id, name: w.name, tokenHash: w.tokenHash, approvedAt: iso(w.approvedAt), lastSeen: iso(w.lastSeen),
    })), null, 1)}\n`, { mode: 0o600 });
    seenSavedAt = clock();
    saving = saving.then(write, write);
    return saving;
  }

  function touch(worker) {
    worker.lastSeen = clock();
    if (Math.abs(clock() - seenSavedAt) >= SEEN_SAVE_MS) saveWorkers().catch((err) => ctx.log(`jobs: workers.json ${err?.code ?? 'ERR'}`));
  }

  function authenticate(req) {
    const token = /^Bearer ([0-9a-f]{64})$/i.exec(req.headers?.authorization ?? '')?.[1];
    if (!token) throw unauthorized();
    const hash = sha256hex(Buffer.from(token.toLowerCase()));
    let found = null;
    for (const w of workers) if (safeEqual(hash, w.tokenHash)) found = w;
    if (!found) throw unauthorized();
    touch(found);
    if (!found.approvedAt) throw notApproved();
    return found;
  }

  async function pair(req) {
    const body = isObject(req.body) ? req.body : {};
    if (pairing && clock() >= pairing.expiresAt) pairing = null;
    if (!pairing || pairing.triesLeft <= 0) throw badCode();
    if (!safeEqual(hashCode(body.code), pairing.hash)) {
      pairing.triesLeft -= 1;
      ctx.log(`jobs: chybný párovací kód, zbývá pokusů ${pairing.triesLeft}`);
      throw badCode();
    }
    if (pending()) throw pendingTaken();
    pairing = null;

    const token = randomBytes(32).toString('hex');
    const worker = {
      id: newId(), name: cleanLine(body.name, 60) || 'AI počítač', tokenHash: sha256hex(Buffer.from(token)), approvedAt: null, lastSeen: clock(),
      version: cleanLine(body.version, 40) || null, caps: cleanCaps(body.caps),
    };
    workers = [approved(), worker].filter(Boolean);
    try {
      await saveWorkers();
    } catch (err) {
      workers = workers.filter((w) => w !== worker);
      throw err;
    }
    audit('worker.sparovan', { workerId: short(worker.id) });
    return { workerId: worker.id, token, fingerprint: fingerprint(worker) };
  }

  async function approve(req) {
    const id = req.body?.workerId;
    const worker = workers.find((w) => w.id === id);
    if (!worker) throw new HttpError(404, 'Tento AI počítač na schválení nečeká.', { code: 'NOT_FOUND' });
    if (!worker.approvedAt) {
      if (approved()) {
        throw new HttpError(409, 'Schválený může být jen jeden AI počítač. Nejdřív odvolejte ten současný.', { code: 'WORKER_EXISTS' });
      }
      worker.approvedAt = clock();
      try {
        await saveWorkers();
      } catch (err) {
        worker.approvedAt = null;
        throw err;
      }
      info = { caps: worker.caps ?? null, models: [], load: null, version: worker.version ?? null };
      audit('worker.schvalen', { workerId: short(worker.id) });
    }
    return overview();
  }

  async function revoke(req) {
    const id = req.body?.workerId ?? null;
    const gone = workers.filter((w) => id === null || w.id === id);
    if (id !== null && !gone.length) throw new HttpError(404, 'Tento AI počítač není spárovaný.', { code: 'NOT_FOUND' });
    // Nejdřív v paměti: token nesmí platit ani po dobu zápisu, ani když zápis selže.
    workers = workers.filter((w) => !gone.includes(w));
    if (gone.some((w) => w.approvedAt)) {
      const l = endLease();
      if (l && !l.settling) giveBack(l, null, { counted: false });
      waiter?.finish(null);
      info = { caps: null, models: [], load: null, version: null };
    }
    for (const w of gone) audit('worker.odvolan', { workerId: short(w.id) });
    // Zapsat vždy: předchozí odvolání mohlo selhat až při zápisu a po restartu by token zase platil.
    await saveWorkers();
    return overview();
  }

  // Čekající stroj nová žádost nepřepíše: ukradená relace by jinak podstrčila svůj stroj se stejným jménem a skutečný
  // worker by po 401 smazal svůj token. Napřed ho uživatel musí schválit nebo odmítnout.
  const pendingTaken = () => new HttpError(409, 'Na schválení už čeká jiný AI počítač. Nejdřív ho schvalte, nebo odmítněte.', { code: 'WORKER_PENDING' });
  // Otisk tokenu k porovnání: příkaz spoj ho vypíše, dialog schválení ukáže (sha256 tokenu, prvních 8 znaků)
  const fingerprint = (w) => (w?.tokenHash ? `${w.tokenHash.slice(0, 4)}-${w.tokenHash.slice(4, 8)}`.toUpperCase() : null);

  function createCode() {
    if (pending()) throw pendingTaken();
    const code = newPairCode();
    pairing = { hash: hashCode(code), expiresAt: clock() + PAIR_TTL_MS, triesLeft: PAIR_TRIES };
    audit('worker.kod', {});
    return { code, expiresAt: iso(pairing.expiresAt) };
  }

  // ---------- fronta ----------

  function enqueue(spec) {
    const job = prepare(spec);
    if (stopped || !isOpen(job.comp)) return false;

    const running = lease && !lease.dropped && !lease.settling && lease.job.key === job.key ? lease : null;
    if (running && running.job.print === job.print) return true;

    const old = waiting.get(job.key);
    if (old && old.print === job.print) {
      old.prio = job.prio;
      return true;
    }
    let bytes = job.bytes - (old?.bytes ?? 0);
    for (const j of waiting.values()) bytes += j.bytes;
    if (waiting.size + (old ? 0 : 1) > MAX_WAITING || bytes > MAX_WAITING_BYTES) {
      throw new HttpError(503, 'Fronta pro AI počítač je plná.', { code: 'QUEUE_FULL' });
    }
    if (running) dropLease(running);
    job.seq = old?.seq ?? ++seq;
    waiting.set(job.key, job);
    wake();
    return true;
  }

  function cancel(prefix) {
    if (typeof prefix !== 'string' || prefix === '') throw new TypeError('jobs.cancel: chybí předpona klíče');
    let n = 0;
    for (const key of waiting.keys()) if (key.startsWith(prefix) && waiting.delete(key)) n += 1;
    if (lease && !lease.dropped && !lease.settling && lease.job.key.startsWith(prefix)) {
      dropLease(lease);
      n += 1;
    }
    return n;
  }

  // Zápůjčka zůstane obsazená, dokud se o zrušení nedozví worker, ale obsah úlohy se uvolní hned.
  function dropLease(l) {
    l.dropped = true;
    l.data = null;
    l.job.data = null;
    l.job.inputJson = '{}';
  }

  // Čekající úlohy obsahují otevřený text, po zavření části proto nesmí zůstat v paměti.
  function dropWaiting(comp) {
    for (const [key, job] of waiting) if (comp === 'all' || job.comp === comp) waiting.delete(key);
  }

  function canLease() {
    return !stopped && !paused && !lease && !(envPause && clock() < envPause.until);
  }

  function tryLease(worker, caps) {
    if (!canLease()) return null;
    let best = null;
    for (const job of waiting.values()) {
      if (!caps[job.kind] || !isOpen(job.comp)) continue;
      if (!best || job.prio > best.prio || (job.prio === best.prio && job.seq < best.seq)) best = job;
    }
    if (!best) return null;
    waiting.delete(best.key);
    best.attempts += 1;
    lease = {
      id: newId(), workerId: worker.id, job: best, data: best.data, startedAt: clock(), until: clock() + LEASE_MS, progress: null, dropped: false, settling: false,
    };
    arm();
    return lease;
  }

  function endLease() {
    const l = lease;
    lease = null;
    if (l) l.data = null;
    arm();
    return l;
  }

  function giveBack({ job, dropped }, error, { counted = true } = {}) {
    if (dropped) return;
    if (!counted) job.attempts -= 1;
    else if (job.attempts >= MAX_ATTEMPTS) {
      fail(job, error);
      return;
    }
    // Do zavřené části se úloha nevrací; po otevření ji modul zařadí znovu podle stavu záznamu.
    if (!isOpen(job.comp)) return;
    if (counted) job.seq = ++seq;
    waiting.set(job.key, job);
    wake();
  }

  function fail(job, error) {
    counters[job.kind].failed += 1;
    ctx.log(`jobs: ${job.kind} selhalo, ${error.code}`);
    inBackground(deliver(job, { error }));
  }

  function wake() {
    if (!waiter) return;
    const l = tryLease(waiter.worker, waiter.caps);
    if (l) waiter.finish(l);
  }

  function sweep() {
    if (envPause && clock() >= envPause.until) envPause = null;
    if (lease && !lease.settling && clock() >= lease.until) {
      ctx.log(`jobs: zápůjčka ${short(lease.id)} vypršela`);
      giveBack(endLease(), { code: 'TIMEOUT', message: 'AI počítač úlohu nedokončil včas.' });
    }
    wake();
    arm();
  }

  function arm() {
    clearTimeout(alarm);
    alarm = null;
    if (stopped) return;
    const due = [];
    if (lease && !lease.settling) due.push(lease.until);
    if (envPause) due.push(envPause.until);
    if (!due.length) return;
    alarm = setTimeout(sweep, Math.max(1000, Math.min(...due) - clock()));
    alarm.unref?.();
  }

  // ---------- předání výsledku modulu ----------

  function inBackground(promise) {
    const p = promise.catch((err) => ctx.log(`jobs: předání výsledku ${err?.code ?? err?.name ?? 'ERR'}`)).finally(() => background.delete(p));
    background.add(p);
  }

  // outcome = {result} nebo {error}. Do zavřené části se předání zapečetí a zopakuje po otevření.
  async function deliver({ comp, handler, meta }, outcome, { replay = false } = {}) {
    const seal = () => vault.seal(comp, SEALED_JOB, { handler, meta, ...outcome });
    if (!replay && !isOpen(comp)) {
      await seal();
      return;
    }
    const fn = (outcome.error ? failHandlers : handlers).get(handler);
    if (!fn) {
      ctx.log(`jobs: chybí obsluha ${outcome.error ? 'chyby' : 'výsledku'}`);
      return;
    }
    try {
      await fn(outcome.error ?? outcome.result, meta);
    } catch (err) {
      if (isLocked(err)) {
        if (replay) throw err;
        await seal();
        return;
      }
      ctx.log(`jobs: obsluha skončila chybou ${err?.code ?? err?.name ?? 'ERR'}`);
      if (outcome.error) return;
      await deliver({ comp, handler, meta }, { error: { code: 'HANDLER', message: 'Výsledek se nepodařilo zpracovat.' } }, { replay });
    }
  }

  async function replay(sealed) {
    if (!isObject(sealed) || typeof sealed.handler !== 'string' || !(isObject(sealed.result) || isObject(sealed.error))) {
      throw new TypeError('jobs.replay: neplatná zapečetěná položka');
    }
    const outcome = sealed.error ? { error: sealed.error } : { result: sealed.result };
    await deliver({ handler: sealed.handler, meta: sealed.meta ?? null }, outcome, { replay: true });
  }

  /**
   * Úloha právě odchází workeru: modul si může nastavit stav 'bezi'. Posluchači běží na pozadí a odpověď workeru
   * nezdrží; chyba posluchače se jen zapíše do logu (zavřená část ne). Obsah úlohy se nepředává, jen klíč a meta.
   */
  function announceLease(l) {
    const info = () => ({ id: l.id, key: l.job.key, kind: l.job.kind, handler: l.job.handler, comp: l.job.comp, meta: structuredClone(l.job.meta) });
    const failed = (err) => { if (!isLocked(err)) ctx.log(`jobs: posluchač zapůjčení ${err?.code ?? err?.name ?? 'ERR'}`); };
    for (const fn of leaseHandlers.get(l.job.handler) ?? []) {
      const i = info();
      inBackground(Promise.resolve().then(() => fn(i.meta, i)).catch(failed));
    }
    if (typeof ctx.emit === 'function') inBackground(Promise.resolve().then(() => ctx.emit('job:lease', info())).catch(failed));
  }

  // ---------- protokol ----------

  function waitForLease(worker, caps, signal, ms) {
    if (signal?.aborted || stopped) return Promise.resolve(null);
    const now = tryLease(worker, caps);
    if (now || ms <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      const quit = () => me.finish(null);
      const timer = setTimeout(quit, ms);
      const me = {
        worker,
        caps,
        finish(value) {
          if (waiter === me) waiter = null;
          clearTimeout(timer);
          signal?.removeEventListener('abort', quit);
          resolve(value);
        },
      };
      signal?.addEventListener('abort', quit, { once: true });
      waiter?.finish(null);
      waiter = me;
    });
  }

  // Číslo instance, kterou worker zvolil při startu (B4-INT-7): workerId → { id, seen }. Jen v paměti.
  const instances = new Map();
  const RE_INSTANCE = /^[0-9a-f]{16,64}$/;
  const duplicate = () => new HttpError(409, 'S tímto tokenem se už ptá jiný AI počítač (jiný kontejner nebo počítač). Zastavte ho, nebo tento spárujte znovu.', { code: 'DUPLICATE' });

  /**
   * Druhá instance se stejným tokenem dostane 409 a nesmí opustit zápůjčku té první. Za živou se instance považuje, jen
   * když právě čeká v dotazu, nebo drží úlohu a ozvala se do ONLINE_MS: řádně ukončený běh (i `--jednou`) ani
   * spojení spadlé s procesem nový běh neblokují, pád uprostřed úlohy nejvýš na ONLINE_MS od posledního tepu.
   */
  function claimInstance(worker, body) {
    const id = typeof body?.instance === 'string' && RE_INSTANCE.test(body.instance) ? body.instance : null;
    if (!id) return null; // starší worker číslo instance neposílá
    const cur = instances.get(worker.id);
    const working = lease && lease.workerId === worker.id && !lease.settling;
    if (cur && cur.id !== id && clock() - cur.seen < ONLINE_MS && (cur.polling > 0 || working)) throw duplicate();
    const mine = cur?.id === id ? cur : { id, seen: 0, polling: 0 };
    mine.seen = clock();
    mine.polling++;
    instances.set(worker.id, mine);
    return mine;
  }

  async function next(req) {
    const worker = authenticate(req);
    const mine = claimInstance(worker, req.body);
    try {
      return await poll(req, worker);
    } finally {
      if (mine) { mine.seen = clock(); mine.polling--; }
    }
  }

  async function poll(req, worker) {
    const body = isObject(req.body) ? req.body : {};
    const caps = cleanCaps(body.caps);
    info = {
      caps,
      models: (Array.isArray(body.models) ? body.models : []).slice(0, 50).map((m) => cleanLine(isObject(m) ? m.name : m, 100)).filter(Boolean),
      load: Number.isFinite(body.load) ? body.load : null,
      version: info.version ?? worker.version ?? null,
    };
    // Nový dotaz znamená, že worker předchozí dotaz ani předchozí úlohu nedrží (restart, ztracená odpověď).
    waiter?.finish(null);
    if (lease?.settling) await settled.get(`${lease.workerId}:${lease.id}`)?.catch(() => {});
    sweep();
    if (lease && !lease.settling) giveBack(endLease(), { code: 'ABANDONED', message: 'AI počítač úlohu opakovaně nedokončil.' });

    const started = performance.now();
    for (;;) {
      const l = await waitForLease(worker, caps, req.signal, pollMs - (performance.now() - started));
      if (!workers.includes(worker)) {
        if (l && lease === l) giveBack(endLease(), null, { counted: false });
        throw unauthorized();
      }
      if (!l) return ctx.reply(204);
      const { job } = l;
      let problem = null;
      if (job.blobId) {
        try {
          const bytes = await vault.readBlob(job.blobId);
          if (lease === l && !l.dropped) l.data = bytes;
        } catch (err) {
          problem = err;
        }
      }
      if (lease !== l) {
        if (!workers.includes(worker)) throw unauthorized();
        return ctx.reply(204);
      }
      if (l.dropped) {
        endLease();
        continue;
      }
      if (problem) {
        endLease();
        if (!isLocked(problem)) fail(job, { code: 'BLOB', message: 'Soubor pro AI počítač se nepodařilo přečíst.' });
        continue;
      }
      if (req.signal?.aborted) {
        giveBack(endLease(), null, { counted: false });
        return ctx.reply(204);
      }
      l.startedAt = clock();
      l.until = clock() + LEASE_MS;
      arm();
      // Spojení spadlo dřív, než odpověď celá odešla: worker úlohu nemá, není proč čekat na vypršení.
      req.signal?.addEventListener('abort', () => {
        if (lease === l && !l.settling) giveBack(endLease(), null, { counted: false });
      }, { once: true });
      announceLease(l);
      return { id: l.id, kind: job.kind, input: JSON.parse(job.inputJson), limits: job.limits, leaseS: LEASE_MS / 1000 };
    }
  }

  function heldLease(worker, id) {
    sweep();
    return lease && typeof id === 'string' && lease.id === id && lease.workerId === worker.id ? lease : null;
  }

  function blob(req) {
    const worker = authenticate(req);
    const l = heldLease(worker, req.params?.jobId);
    if (!l || l.dropped) throw leaseGone();
    if (!l.data) throw new HttpError(404, 'Tato úloha nemá soubor.', { code: 'NOT_FOUND' });
    return ctx.file({ body: l.data, mime: 'application/octet-stream', name: 'vstup' });
  }

  function beat(req) {
    const worker = authenticate(req);
    const l = heldLease(worker, req.body?.id);
    if (!l || l.dropped) return { cancel: true };
    const cur = instances.get(worker.id);
    if (cur && cur.id === req.body?.instance) cur.seen = clock();
    l.until = clock() + LEASE_MS;
    const p = req.body.progress;
    if (Number.isFinite(p)) l.progress = Math.min(1, Math.max(0, p));
    arm();
    return { ok: true, leaseS: LEASE_MS / 1000 };
  }

  async function result(req) {
    const worker = authenticate(req);
    const body = isObject(req.body) ? req.body : {};
    if (typeof body.id !== 'string') throw new HttpError(422, 'Chybí číslo úlohy.', { code: 'INVALID', field: 'id' });
    const id = `${worker.id}:${body.id}`;
    if (settled.has(id)) return settled.get(id);
    const l = heldLease(worker, body.id);
    if (!l) throw leaseGone();
    const answer = settle(l, body);
    settled.set(id, answer);
    if (settled.size > MAX_SETTLED) settled.delete(settled.keys().next().value);
    try {
      return await answer;
    } catch (err) {
      settled.delete(id);
      throw err;
    }
  }

  async function settle(l, body) {
    const { job } = l;
    if (l.dropped) {
      endLease();
      wake();
      return { ok: true };
    }
    if (body.ok !== true) {
      const error = cleanError(body.error);
      endLease();
      if (isEnv(error.code)) {
        envPause = { until: clock() + ENV_PAUSE_MS, message: error.message };
        ctx.log('jobs: chyba prostředí AI počítače, fronta na 5 minut stojí');
        giveBack(l, error, { counted: false });
      } else {
        giveBack(l, error);
      }
      arm();
      return { ok: true };
    }
    const { value, problem } = cleanResult(job.kind, body.result);
    if (problem) {
      endLease();
      giveBack(l, { code: 'BAD_RESULT', message: 'AI počítač vrátil neplatný výsledek.' });
      throw new HttpError(422, `Neplatný výsledek: ${problem}.`, { code: 'BAD_RESULT' });
    }
    if (isOpen(job.comp)) {
      endLease();
      inBackground(deliver(job, { result: value }));
    } else {
      // Výsledek se potvrdí až po zapečetění; do té doby zápůjčka platí a worker může odeslání zopakovat.
      l.settling = true;
      try {
        await deliver(job, { result: value });
      } catch (err) {
        ctx.log(`jobs: zapečetění výsledku ${err?.code ?? 'ERR'}`);
        l.settling = false;
        l.until = clock() + LEASE_MS;
        arm();
        throw new HttpError(503, 'Výsledek se nepodařilo uložit, zopakujte odeslání.', { code: 'RETRY' });
      }
      if (lease === l) endLease();
    }
    measure(job, value, clock() - l.startedAt);
    wake();
    return { ok: true };
  }

  function measure({ kind }, value, ms) {
    const c = counters[kind];
    const mix = (old, v) => (old === null ? v : old * 0.7 + v * 0.3);
    c.done += 1;
    if (!(ms > 0)) return;
    c.avgS = mix(c.avgS, ms / 1000);
    if (kind === 'llm' && value.outTokens) speed.llm = mix(speed.llm, value.outTokens / (ms / 1000));
    if (kind === 'ocr' && value.pages.length) speed.ocr = mix(speed.ocr, value.pages.length / (ms / 60_000));
  }

  // ---------- stav ----------

  const round = (v) => (v === null ? null : Math.round(v * 10) / 10);

  function status() {
    sweep();
    const w = approved();
    const perKind = Object.fromEntries(KINDS.map((k) => [k, {
      waiting: 0, running: lease?.job.kind === k ? 1 : 0, done: counters[k].done, failed: counters[k].failed, avgS: round(counters[k].avgS),
    }]));
    for (const job of waiting.values()) perKind[job.kind].waiting += 1;
    return {
      paired: Boolean(w),
      online: Boolean(w && (waiter || (w.lastSeen && clock() - w.lastSeen < ONLINE_MS))),
      lastSeen: iso(w?.lastSeen),
      name: w?.name ?? null,
      waiting: waiting.size,
      running: lease ? 1 : 0,
      perKind,
      speed: { llm: round(speed.llm), ocr: round(speed.ocr) },
      paused,
      problem: envPause ? { message: envPause.message, until: iso(envPause.until) } : null,
    };
  }

  function overview() {
    const w = approved();
    const p = pending();
    if (pairing && clock() >= pairing.expiresAt) pairing = null;
    return {
      ...status(),
      workerId: w?.id ?? null,
      approvedAt: iso(w?.approvedAt),
      version: w ? info.version : null,
      caps: w ? info.caps : null,
      models: w ? info.models : [],
      load: w ? info.load : null,
      current: lease ? { kind: lease.job.kind, since: iso(lease.startedAt), progress: lease.progress } : null,
      pending: p ? { workerId: p.id, name: p.name, version: p.version ?? null, lastSeen: iso(p.lastSeen), fingerprint: fingerprint(p) } : null,
      pairing: pairing ? { expiresAt: iso(pairing.expiresAt), triesLeft: pairing.triesLeft } : null,
    };
  }

  function setPaused(req) {
    if (typeof req.body?.paused !== 'boolean') throw new HttpError(422, 'Uveďte, zda se má fronta pozastavit.', { code: 'INVALID', field: 'paused' });
    paused = req.body.paused;
    // Ruční spuštění ruší i čekání po chybě prostředí: uživatel ji nejspíš právě opravil.
    if (!paused) envPause = null;
    sweep();
    return overview();
  }

  async function stop() {
    stopped = true;
    clearTimeout(alarm);
    alarm = null;
    waiter?.finish(null);
    waiting.clear();
    if (lease && !lease.settling) endLease();
    await Promise.allSettled([...background, ...settled.values()]);
    if (workers.length) await saveWorkers().catch((err) => ctx.log(`jobs: workers.json ${err?.code ?? 'ERR'}`));
  }

  for (const comp of [...COMPS, 'all']) ctx.on(`close:${comp}`, () => dropWaiting(comp));

  // Token se ověří dřív, než server začne číst tělo: klient bez něj nesmí poslat megabajty k rozboru.
  // Trasa ho ověřuje znovu, protože worker mohl být během přenosu těla odvolán.
  const machine = { auth: (_token, req) => authenticate(req) };
  ctx.machineRoute('POST', '/worker/pair', pair, { limit: PAIR_BODY });
  ctx.machineRoute('POST', '/worker/next', next, machine);
  ctx.machineRoute('GET', '/worker/blob/:jobId', blob, machine);
  ctx.machineRoute('POST', '/worker/beat', beat, machine);
  ctx.machineRoute('POST', '/worker/result', result, { ...machine, limit: MAX_RESULT_BODY });

  ctx.route('GET', '/api/worker', overview, { auth: true });
  ctx.route('POST', '/api/worker/kod', createCode, { auth: true });
  // Schválení dává stroji přístup k obsahu úloh, proto chce heslo; odvolání ochranu jen zesiluje a musí jít vždy.
  ctx.route('POST', '/api/worker/schvalit', approve, { auth: true, sudo: true });
  ctx.route('POST', '/api/worker/odvolat', revoke, { auth: true });
  ctx.route('POST', '/api/worker/pozastavit', setPaused, { auth: true });

  return {
    enqueue,
    cancel,
    status,
    handler: (name, fn) => { handlers.set(name, fn); },
    failed: (name, fn) => { failHandlers.set(name, fn); },
    /** fn(meta, {id, key, kind, handler, comp}) při zapůjčení úlohy s obsluhou `name` workeru. Vrací funkci pro odhlášení. */
    onLease: (name, fn) => {
      if (typeof name !== 'string' || !name || typeof fn !== 'function') throw new TypeError('jobs.onLease: chybí obsluha nebo funkce');
      if (!leaseHandlers.has(name)) leaseHandlers.set(name, new Set());
      leaseHandlers.get(name).add(fn);
      return () => leaseHandlers.get(name)?.delete(fn);
    },
    replay,
    idle: async () => { while (background.size) await Promise.all(background); },
    stop,
  };
}
