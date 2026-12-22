// Přihlášení: heslo otevírá trezor, relace žijí jen v paměti, chybné pokusy se počítají i přes restart.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, LockedError, newId, normText, sha256hex, writeFileAtomic } from './util.js';

const MINUTE = 60_000;
const ABSOLUTE_MS = 12 * 60 * MINUTE;
const SUDO_MS = 5 * MINUTE;
const SWEEP_MS = 5_000;
const FREE_TRIES = 5;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 15 * MINUTE;
const MAX_QUEUE = 4;
const DEFAULT_MINUTES = 15;
const CLOCK_SLIP_MS = MINUTE;
const BODY_LIMIT = 8 * 1024;
const LAPSED_MAX = 50;
const LAPSED_MIN_MS = 60 * MINUTE;
const KEY_COL = 'zabezpeceni';
const KEY_ID = 'klic';
const BEARER = /^Bearer ([0-9a-f]{64})$/;

// ───────────── pravidla hesla ─────────────

const COMMON = ['password', 'passw', 'pass', 'heslo', 'mojeheslo', 'tajneheslo', 'tajne', 'admin', 'administrator', 'root', 'user', 'uzivatel', 'login', 'welcome',
  'letmein', 'iloveyou', 'miluju', 'milujute', 'qwerty', 'qwertz', 'monkey', 'dragon', 'football', 'baseball', 'fotbal', 'hokej', 'sunshine', 'princess', 'princezna',
  'master', 'shadow', 'superman', 'batman', 'ahoj', 'nevim', 'sparta', 'slavia', 'praha', 'brno', 'ostrava', 'cesko', 'ceskarepublika', 'moje', 'zdravi', 'server',
  'nas', 'home', 'domov', 'finterm', 'umbrel', 'abc', 'abcd', 'test', 'demo', 'changeme', 'default', 'secret'];
const ROWS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'qwertzuiop', 'asdfghjkl', 'yxcvbnm', 'zxcvbnm', '+ěščřžýáíé'];
const RUNS = [...ROWS, ...ROWS.map(r => [...r].reverse().join(''))];

/** Kolik znaků zbude, když se vynechají řady z abecedy, číslic nebo klávesnice o délce aspoň 3. */
function outsideRuns(s) {
  let left = 0;
  for (let i = 0; i < s.length;) {
    let n = 0;
    for (const r of RUNS) {
      let k = Math.min(r.length, s.length - i);
      while (k >= 3 && !r.includes(s.slice(i, i + k))) k--;
      if (k >= 3) n = Math.max(n, k);
    }
    if (n) i += n;
    else { left++; i++; }
  }
  return left;
}

/** Nejmenší počet běžných slov, ze kterých jde text složit; nejde = Infinity. */
function commonWords(s) {
  const best = [0, ...Array(s.length).fill(Infinity)];
  for (let i = 1; i <= s.length; i++) {
    for (const w of COMMON) if (i >= w.length && best[i - w.length] + 1 < best[i] && s.startsWith(w, i - w.length)) best[i] = best[i - w.length] + 1;
  }
  return best[s.length];
}

/** Důvod, proč heslo nejde použít, nebo null. */
export function passwordProblem(password) {
  if (typeof password !== 'string') return 'Zadejte heslo.';
  const s = password.normalize('NFKC');
  const chars = [...s];
  if (chars.length < 12) return 'Heslo musí mít aspoň 12 znaků.';
  if (chars.length > 256) return 'Heslo může mít nejvýš 256 znaků.';
  const low = s.toLowerCase();
  if (new Set(low).size < 5) return 'Heslo se skládá jen z několika opakovaných znaků.';
  for (let p = 1; p <= 6; p++) if ([...low].every((c, i) => c === low[i % p])) return 'Heslo je jen opakování stejného kousku.';
  if (outsideRuns(low) < 4) return 'Heslo je jen řada znaků z klávesnice nebo abecedy.';
  const words = normText(s).replace(/[^a-z]/g, '');
  if (words && commonWords(words) <= 2) return 'Heslo se skládá jen z běžného slova. Zvolte delší větu nebo několik nesouvisejících slov.';
  return null;
}

export function assertPassword(password, field) {
  const problem = passwordProblem(password);
  if (problem) throw new HttpError(422, problem, { code: 'WEAK_PASSWORD', field });
}

// ───────────── přihlášení ─────────────

const waitFor = fails => (fails < FREE_TRIES ? 0 : Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (fails - FREE_TRIES)));

/**
 * openParts() načte kolekce po odemčení trezoru. Všechna ověření hesla jdou jedno po druhém přes `verify`.
 */
export function createAuth(ctx, { openParts, sweepMs = SWEEP_MS }) {
  const { vault, clock, log } = ctx;
  const file = join(ctx.dataDir, 'attempts.json');
  const sessions = new Map(); // sha256(token) → relace; samotný token server nedrží
  // sha256(tokenu) relací, které vypršely samy (nečinnost, 12 h) → do kdy smí jednou zamknout vše; zrušené záměrně sem nepatří
  const lapsed = new Map();
  let { main: attempts, recovery: recoveryAttempts } = loadAttempts();
  let queue = Promise.resolve(), waiting = 0, busy = 0;

  // ---------- pokusy ----------

  /** {main, recovery}: chybná hesla a chybné záchranné klíče se počítají zvlášť, obojí přežije restart. */
  function loadAttempts() {
    const valid = a => a !== null && typeof a === 'object' && Number.isInteger(a.fails) && a.fails >= 0 && Number.isFinite(a.until);
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      // soubor starší verze počítadlo záchranného klíče nemá
      if (valid(j) && (j.recovery === undefined || valid(j.recovery))) {
        return { main: { fails: j.fails, until: j.until }, recovery: j.recovery ? { fails: j.recovery.fails, until: j.recovery.until } : { fails: 0, until: 0 } };
      }
    } catch (e) {
      if (e.code === 'ENOENT') return { main: { fails: 0, until: 0 }, recovery: { fails: 0, until: 0 } };
    }
    // poškozený nebo nečitelný soubor nesmí počítadlo vynulovat
    log('auth: attempts.json nejde přečíst, platí čekání');
    return { main: { fails: FREE_TRIES, until: clock() + FIRST_WAIT_MS }, recovery: { fails: FREE_TRIES, until: clock() + FIRST_WAIT_MS } };
  }

  async function saveAttempts() {
    try { await writeFileAtomic(file, `${JSON.stringify({ v: 1, ...attempts, recovery: recoveryAttempts })}\n`); } catch (e) { log(`auth: attempts.json ${e.code ?? 'ERR'}`); }
  }

  function waitLeft(a) {
    const left = a.until - clock();
    if (left <= 0) return 0;
    // hodiny se mohly po startu vrátit; čekání nikdy nesmí být delší než jeho délka
    const cap = waitFor(a.fails) || FIRST_WAIT_MS;
    if (left > cap) a.until = clock() + cap;
    return Math.ceil(Math.min(left, cap) / 1000);
  }
  const retryIn = () => waitLeft(attempts);

  // Přihlášení počítá pokusy globálně. Ověření hesla v přihlášené relaci má vlastní počítadlo té relace:
  // kdo relaci nemá, ho nevyčerpá, takže majitele nezablokuje ani při trvalém zkoušení hesel na přihlášení.
  // `kind` = druh záznamu v deníku: chybné heslo v odemčené aplikaci se nesmí tvářit jako pokus o odemčení.
  const globalBudget = { kind: 'trezor.chybny-pokus', get: () => attempts, set: async next => { attempts = next; await saveAttempts(); } };
  // Záchranný klíč (160 bitů) uhodnout nejde; vlastní počítadlo zajistí, že chybná hesla od kohokoli majiteli
  // nezablokují jedinou cestu dovnitř, když heslo zapomněl.
  const recoveryBudget = { kind: 'trezor.chybny-pokus', get: () => recoveryAttempts, set: async next => { recoveryAttempts = next; await saveAttempts(); } };
  function sessionBudget(id) {
    const s = byId(id);
    if (!s) throw new HttpError(401, 'Přihlaste se znovu.', { code: 'SESSION' });
    return { kind: 'trezor.chybne-potvrzeni', get: () => s.attempts, set: async next => { s.attempts = next; } };
  }

  const tooMany = seconds => Object.assign(new HttpError(429, `Příliš mnoho chybných pokusů. Zkuste to znovu za ${seconds} s.`, { code: 'WAIT' }), { extra: { retryIn: seconds } });

  function serial(fn) {
    if (waiting >= MAX_QUEUE) throw tooMany(1);
    waiting++;
    const run = queue.then(async () => {
      waiting--;
      busy++;
      try { return await fn(); } finally { busy--; settle(); }
    });
    queue = run.then(() => {}, () => {});
    return run;
  }

  /** Spustí ověření tajemství. Pokus se zapíše předem, takže ho nesmaže ani vypnutí uprostřed výpočtu. */
  async function verify(field, fn, budget = globalBudget) {
    const wait = waitLeft(budget.get());
    if (wait) throw tooMany(wait);
    const before = budget.get();
    const fails = before.fails + 1;
    await budget.set({ fails, until: waitFor(fails) ? clock() + waitFor(fails) : 0 });
    let out;
    try { out = await fn(); } catch (e) {
      if (e?.code === 'BAD_SECRET') {
        // výpočet chvíli trval, čekání běží až od jeho konce
        if (waitFor(fails)) await budget.set({ fails, until: clock() + waitFor(fails) });
        log(`auth: chybný pokus č. ${fails}`);
        await ctx.audit(budget.kind, { count: fails });
        const seconds = waitLeft(budget.get());
        throw Object.assign(new HttpError(403, e.message, { code: 'BAD_SECRET', field }), seconds ? { extra: { retryIn: seconds } } : {});
      }
      await budget.set(before);
      throw e;
    }
    await budget.set({ fails: 0, until: 0 });
    return out;
  }

  // ---------- relace ----------

  const minutes = () => ctx.settings.peek()?.lockMinutes ?? DEFAULT_MINUTES;

  function expired(s, now) {
    // hodiny vrácené zpět by jinak relaci prodloužily
    if (now < s.lastAt - CLOCK_SLIP_MS) return true;
    return now - s.lastAt >= minutes() * MINUTE || now - s.createdAt >= ABSOLUTE_MS;
  }

  function openSession() {
    const token = randomBytes(32).toString('hex');
    const now = clock();
    sessions.set(sha256hex(token), { id: newId(), createdAt: now, lastAt: now, sudoUntil: 0, attempts: { fails: 0, until: 0 } });
    const m = minutes();
    return { token, minutes: m, idleLeft: Math.floor(Math.min(m * MINUTE, ABSOLUTE_MS) / 1000) };
  }

  /** Relace vypršela sama: její token smí ještě jednou zamknout vše (POST /api/lock {full:true}). */
  function bury(key, s, now) {
    lapsed.delete(key);
    lapsed.set(key, Math.max(s.createdAt + ABSOLUTE_MS, now + LAPSED_MIN_MS));
    while (lapsed.size > LAPSED_MAX) lapsed.delete(lapsed.keys().next().value);
  }

  function dropSessions(keepId = null) {
    for (const [k, s] of sessions) if (s.id !== keepId) sessions.delete(k);
  }

  /** Bez relace nesmí zůstat klíč soukromé části v paměti, v přísném režimu ani provozní. Vypršelá relace se nepočítá. */
  function settle() {
    if (busy) return;
    const now = clock();
    for (const [k, s] of sessions) if (expired(s, now)) { sessions.delete(k); bury(k, s, now); }
    if (sessions.size) return;
    const parts = vault.info();
    if (parts.ops === 'open' && (ctx.settings.peek()?.strict ?? true)) vault.close('all');
    else if (parts.private === 'open') vault.close('private');
  }

  const sweep = () => settle();

  /** Relace podle tokenu, nebo null. Požadavek na pozadí její čas neprodlouží. */
  function authenticate(token, { background = false } = {}) {
    if (!/^[0-9a-f]{64}$/.test(token)) return null;
    const key = sha256hex(token);
    const s = sessions.get(key);
    if (!s) return null;
    const now = clock();
    if (expired(s, now)) { sessions.delete(key); bury(key, s, now); settle(); return null; }
    if (!background) s.lastAt = Math.max(s.lastAt, now);
    return Object.freeze({ id: s.id, sudo: s.sudoUntil > now });
  }

  const byId = id => [...sessions.values()].find(s => s.id === id);

  // ---------- trasy ----------

  function secretOf(body, name, message) {
    const v = body[name];
    if (typeof v !== 'string' || !v || v.length > 1024) throw new HttpError(422, message, { code: 'INVALID', field: name });
    return v;
  }
  const passwordOf = body => secretOf(body, 'password', 'Zadejte heslo.');

  // ---------- nepotvrzený záchranný klíč (jen příznak v provozní části, nic odvozeného z klíče) ----------

  ctx.collection(KEY_COL, { comp: 'ops', schema: { type: 'object', additionalProperties: false, properties: { pending: { type: 'boolean' }, since: { type: ['string', 'null'], maxLength: 40 } }, required: ['pending'] } });

  function keyState() {
    try { return ctx.col(KEY_COL).get(KEY_ID) ?? null; } catch (e) { if (!(e instanceof LockedError)) log(`auth: příznak záchranného klíče ${e.code ?? 'ERR'}`); return null; }
  }
  async function markKey(pending) {
    try { await ctx.col(KEY_COL).put({ id: KEY_ID, pending, since: pending ? new Date(clock()).toISOString() : null }); } catch (e) { log(`auth: příznak záchranného klíče ${e.code ?? 'ERR'}`); }
  }

  async function open() {
    try { await openParts(); } catch (e) {
      vault.close('all');
      dropSessions();
      throw e;
    }
  }

  ctx.route('GET', '/api/stav', async () => {
    const v = vault.info();
    // na nepovolené adrese se odpověď nedostane vůbec, proto je hostOk vždy true
    return { app: 'moje', version: ctx.version, setup: v.exists, ops: v.ops, private: v.private, hostOk: true, retryIn: retryIn() };
  }, { auth: false });

  ctx.route('POST', '/api/setup', req => {
    const exists = () => new HttpError(409, 'Trezor už je založený. Odemkněte ho heslem.', { code: 'VAULT_EXISTS' });
    if (vault.exists()) throw exists();
    const password = passwordOf(req.body);
    assertPassword(password, 'password');
    return serial(async () => {
      if (vault.exists()) throw exists();
      const { recoveryKey } = await vault.create(password);
      await open();
      await markKey(true);
      await ctx.audit('trezor.zalozen');
      return { recoveryKey, ...openSession() };
    });
  }, { auth: false, limit: BODY_LIMIT });

  ctx.route('POST', '/api/unlock', req => {
    if (!vault.exists()) throw new HttpError(409, 'Trezor ještě není založený.', { code: 'NO_VAULT' });
    const recovery = req.body.recoveryKey !== undefined;
    if (!recovery) {
      const password = passwordOf(req.body);
      return serial(async () => {
        await verify('password', () => vault.unlock({ password }));
        await open();
        await ctx.audit('trezor.odemcen');
        // rozhraní upozorní hned při prvním vykreslení, i na jiném zařízení než tom, kde klíč vznikl
        return { ...openSession(), keyPending: keyState()?.pending === true };
      });
    }
    const recoveryKey = secretOf(req.body, 'recoveryKey', 'Zadejte záchranný klíč.');
    const next = req.body.next;
    assertPassword(next, 'next');
    return serial(async () => {
      await verify('recoveryKey', () => vault.changePassword({ recoveryKey, next }), recoveryBudget);
      dropSessions();
      // hned po změně: když otevření selže, snímky už starým heslem nepůjdou otevřít
      await ctx.emit('rekey');
      await vault.unlock({ password: next });
      await open();
      await ctx.audit('heslo.obnoveno');
      return { ...openSession(), keyPending: keyState()?.pending === true };
    });
  }, { auth: false, limit: BODY_LIMIT });

  // Token si trasa ověřuje sama: úplné zamčení přijme jednou i token relace, která vypršela sama (nečinnost, 12 h),
  // aby majitel nemusel kvůli zamčení všeho zadávat heslo. Neznámý, odhlášený nebo odvolaný token dostane 401.
  ctx.route('POST', '/api/lock', async req => {
    if (req.body.full !== undefined && typeof req.body.full !== 'boolean') throw new HttpError(422, 'Neplatný požadavek.', { code: 'INVALID', field: 'full' });
    const token = BEARER.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const session = token ? authenticate(token, { background: true }) : null;
    if (!session) {
      const until = token ? lapsed.get(sha256hex(token)) : undefined;
      if (!req.body.full || !until || until <= clock()) throw new HttpError(401, 'Přihlaste se znovu.', { code: 'SESSION' });
    }
    if (req.body.full) {
      lapsed.clear();
      await ctx.audit('trezor.zamcen');
      dropSessions();
      vault.close('all');
    } else {
      for (const [k, s] of sessions) if (s.id === session.id) sessions.delete(k);
      settle();
    }
    return { ok: true };
  }, { auth: false, limit: BODY_LIMIT });

  ctx.route('POST', '/api/heslo', req => {
    const password = passwordOf(req.body);
    const { next } = req.body;
    assertPassword(next, 'next');
    if (next.normalize('NFKC') === password.normalize('NFKC')) throw new HttpError(422, 'Nové heslo musí být jiné než současné.', { code: 'INVALID', field: 'next' });
    return serial(async () => {
      await verify('password', () => vault.changePassword({ password, next }), sessionBudget(req.session.id));
      dropSessions(req.session.id);
      await ctx.emit('rekey');
      await ctx.audit('heslo.zmeneno');
      return { ok: true };
    });
  }, { limit: BODY_LIMIT });

  ctx.route('POST', '/api/zachranny-klic', req => {
    const password = passwordOf(req.body);
    return serial(async () => {
      // příznak se zapíše před výměnou klíče: po pádu uprostřed zůstane upozornění, ne tichý nepotvrzený klíč
      const was = keyState()?.pending === true;
      await markKey(true);
      let recoveryKey;
      try { recoveryKey = await verify('password', () => vault.newRecoveryKey({ password }), sessionBudget(req.session.id)); } catch (e) {
        if (!was) await markKey(false);
        throw e;
      }
      dropSessions(req.session.id);
      await ctx.emit('rekey');
      await ctx.audit('klic.novy');
      return { recoveryKey };
    });
  }, { limit: BODY_LIMIT });

  /** Nepotvrzený záchranný klíč pro všechna zařízení: {pending, since}. Jen pro přihlášené, /api/stav ho neprozrazuje. */
  ctx.route('GET', '/api/zachranny-klic', async () => {
    const k = keyState();
    return { pending: k?.pending === true, since: k?.pending ? k.since ?? null : null };
  }, { comp: 'ops' });

  // Rozhraní zkontrolovalo dvě opsané skupiny; server klíč nezná, takže to jen zaznamená.
  ctx.route('POST', '/api/zachranny-klic/potvrzeno', async () => {
    await markKey(false);
    return { ok: true };
  }, { comp: 'ops', limit: BODY_LIMIT });

  ctx.route('POST', '/api/potvrdit', req => {
    const password = passwordOf(req.body);
    return serial(async () => {
      await verify('password', () => vault.unlock({ password }), sessionBudget(req.session.id));
      const s = byId(req.session.id);
      if (!s) throw new HttpError(401, 'Přihlaste se znovu.', { code: 'SESSION' });
      s.sudoUntil = clock() + SUDO_MS;
      return { ok: true, sudoLeft: SUDO_MS / 1000 };
    });
  }, { limit: BODY_LIMIT });

  const timer = setInterval(sweep, sweepMs);
  timer.unref();

  return {
    authenticate, sweep, retryIn,
    /** Spustí funkci ve frontě s odemykáním, takže se s ním nikdy nepotká. */
    exclusive: async fn => serial(fn),
    get sessions() { return sessions.size; },
    async stop() { clearInterval(timer); await queue; dropSessions(); lapsed.clear(); },
  };
}
