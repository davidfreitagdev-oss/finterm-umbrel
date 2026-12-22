// Sestavení aplikace: trezor, úložiště, HTTP, přihlášení, služby a moduly spojené přes ctx.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, LockedError, addDays, cleanText, dayStart, ensureDir, isDay, localDay, sha256hex } from './lib/util.js';
import { COMPS, createVault } from './lib/vault.js';
import { createStore } from './lib/store.js';
import { EXTENSIONS, UPLOAD_LIMIT, createHttp, createSourceGuard, describeError, loadStatic, sniffMime } from './lib/http.js';
import { createEntrance, deriveKey } from './lib/vstup.js';
import { createAuth } from './lib/auth.js';
import { createSettings } from './lib/settings.js';
import { createAudit } from './lib/audit.js';
import { createFetch } from './lib/fetch.js';
import { createBackup } from './lib/backup.js';
import { SEALED_JOB, createJobs } from './lib/jobs.js';
import { createScheduler } from './lib/scheduler.js';
import { createNotify } from './lib/notify.js';
import { createSearch } from './lib/search.js';
import { createOffload } from './lib/offload.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8')).version;
const OPEN_WAIT_MS = 1_500;
const PROVIDER_WAIT_MS = 5_000;
const STOP_MS = 9_000;
const HTTP_GRACE_MS = 5_000;
const SCRUB_WAIT_MS = 2_000;

const defaultLog = msg => console.log(`${new Date().toISOString()} ${msg}`);

/** Počká na slib nejvýš `ms`; pak vrátí `late`. */
async function within(promise, ms, late) {
  let timer;
  try { return await Promise.race([promise, new Promise(r => { timer = setTimeout(r, ms, late); })]); } finally { clearTimeout(timer); }
}

function createEvents(log) {
  const listeners = new Map();
  return {
    on(name, fn) {
      if (typeof fn !== 'function') throw new TypeError('ctx.on: chybí funkce');
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => { listeners.get(name).delete(fn); };
    },
    /** Posluchače zavolá hned a v pořadí registrace; chyba jednoho neovlivní ostatní. Slib se splní, až doběhnou všechny. */
    async emit(name, payload) {
      const failed = e => log(`udalost ${name}: ${describeError(e)}`);
      const running = [...(listeners.get(name) ?? [])].map(fn => { try { return Promise.resolve(fn(payload)).catch(failed); } catch (e) { failed(e); return null; } });
      await Promise.all(running);
    },
  };
}

/** Nastavení ve tvaru, který čte lib/notify.js: jen zvolený kanál, u ntfy adresa včetně tématu. */
function notifySettings(all) {
  const { channel, ntfy, telegram, webhook, details, quietFrom, quietTo } = all.notify;
  const topic = ntfy.url && ntfy.topic ? `${ntfy.url.replace(/\/+$/, '')}/${ntfy.topic}` : ntfy.url;
  return {
    notify: { details, quiet: { from: quietFrom, to: quietTo } },
    ntfy: channel === 'ntfy' ? { url: topic, token: ntfy.token } : {},
    telegram: channel === 'telegram' ? { token: telegram.token, chat: telegram.chatId } : {},
    webhook: channel === 'webhook' ? { url: webhook.url } : {},
  };
}

/** Název souboru z hlavičky; jen zobrazovaný text, na disk se nedostane. */
function uploadName(header) {
  if (header === undefined || header === '') return 'soubor';
  let name;
  try { name = decodeURIComponent(header); } catch { throw new HttpError(422, 'Název souboru nejde přečíst.', { code: 'INVALID', field: 'name' }); }
  const clean = name.normalize('NFC').split(/[/\\]/).pop().replace(/[\p{C}\u2028\u2029]/gu, '').trim();
  return [...clean].slice(0, 200).join('') || 'soubor';
}

function registerBlobs(ctx) {
  ctx.route('POST', '/api/blobs', async req => {
    const comp = req.query.get('comp');
    if (!COMPS.includes(comp)) throw new HttpError(422, 'Neznámá část trezoru.', { code: 'INVALID', field: 'comp' });
    const name = uploadName(req.headers['x-file-name']);
    if (!req.body.length) throw new HttpError(422, 'Soubor je prázdný.', { code: 'EMPTY' });
    const { id, size } = await ctx.vault.writeBlob(comp, req.body);
    return { blobId: id, name, size, mime: sniffMime(req.body), sha256: sha256hex(req.body) };
  }, { raw: true, limit: UPLOAD_LIMIT });

  ctx.route('GET', '/api/blobs/:id', async req => {
    const { id } = req.params;
    const { size } = await ctx.vault.blobInfo(id);
    return ctx.file({ body: ctx.vault.streamBlob(id), size, mime: sniffMime, name: mime => `soubor-${id.slice(0, 8)}.${EXTENSIONS[mime]}` });
  });
}

function registerToday(ctx, store) {
  const providers = [];
  const at = i => (typeof i.at === 'string' ? Date.parse(i.at) : Number.isFinite(i.at) ? i.at : isDay(i.date) ? dayStart(i.date) : NaN);
  const valid = i => i !== null && typeof i === 'object' && typeof i.id === 'string' && typeof i.title === 'string' && Number.isInteger(i.urgency) && i.urgency >= 0 && i.urgency <= 3 && (i.link == null || String(i.link).startsWith('#/'));

  ctx.today = fn => {
    if (typeof fn !== 'function') throw new TypeError('ctx.today: chybí funkce');
    providers.push(fn);
  };

  ctx.today(() => store.warnings().map(w => ({ id: `data:${w.code}:${w.collection ?? w.comp}`, kind: 'varovani', title: w.message, sub: null, at: w.at, urgency: 3, link: '#/nastaveni' })));

  // Nejnaléhavější první, uvnitř stejné naléhavosti podle času; bez času až nakonec.
  ctx.route('GET', '/api/dnes', async () => {
    const items = [];
    let failed = 0, locked = 0;
    await Promise.all(providers.map(async fn => {
      try {
        const list = await within(Promise.resolve().then(fn), PROVIDER_WAIT_MS, null);
        if (!Array.isArray(list)) throw new TypeError('dnes: poskytovatel nevrátil seznam včas');
        const good = list.filter(valid);
        if (good.length < list.length) { failed++; ctx.log(`dnes: vynecháno ${list.length - good.length} neplatných položek`); }
        items.push(...good.map(i => ({ ...i, title: cleanText(i.title), sub: i.sub == null ? i.sub : cleanText(String(i.sub)) })));
      } catch (e) {
        if (e instanceof LockedError) { locked++; return; }
        failed++;
        ctx.log(`dnes: ${describeError(e)}`);
      }
    }));
    const key = i => { const t = at(i); return Number.isFinite(t) ? t : Infinity; };
    items.sort((a, b) => b.urgency - a.urgency || (key(a) === key(b) ? (a.id < b.id ? -1 : 1) : key(a) - key(b)));
    const day = localDay(ctx.clock());
    return { day, tomorrow: addDays(day, 1), items, failed, locked };
  }, { comp: 'ops' });
}

function registerSearch(ctx) {
  ctx.route('GET', '/api/hledat', async req => {
    const q = (req.query.get('q') ?? '').trim();
    if (q.length > 200) throw new HttpError(422, 'Hledaný text je příliš dlouhý.', { code: 'INVALID', field: 'q' });
    const comp = req.query.get('comp') || null;
    if (comp && !COMPS.includes(comp)) throw new HttpError(422, 'Neznámá část trezoru.', { code: 'INVALID', field: 'comp' });
    const kinds = (req.query.get('kinds') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const limit = Number(req.query.get('limit') || 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(422, 'Počet výsledků musí být 1 až 100.', { code: 'INVALID', field: 'limit' });
    const found = q ? await ctx.search(q, { limit, comp, kinds: kinds.length ? kinds : null }) : [];
    // Úryvek je {text, marks}: pozice shod platí pro text, který už search.js vyčistil, cleanText ho nemění.
    const snippet = sn => (sn && typeof sn === 'object' ? { text: cleanText(String(sn.text ?? '')), marks: Array.isArray(sn.marks) ? sn.marks : [] } : sn == null ? sn : cleanText(String(sn)));
    return { items: found.map(i => ({ ...i, title: cleanText(i.title), snippet: snippet(i.snippet) })) };
  }, { comp: 'ops' });
}

/** Výměna lístku z FinTermu za propustku; jediná trasa /api/*, kterou server obslouží bez ní. */
function registerEntrance(ctx, entrance) {
  ctx.route('POST', '/api/vstup', async req => entrance.exchange(req.body.listek), { auth: false, limit: 1024 });
}

/**
 * Volby navíc oproti specifikaci jsou jen pro testy: publicDir, timeouts (lhůty HTTP), kdf (levnější scrypt), lookup (překlad jmen),
 * source (ochrana zdroje: routes, remoteOf, retryMs).
 * Seznam modulů (lib/modules.js) se načte, jen když volající `modules` nepředá: chyba v jednom modulu pak neshodí testy jádra.
 */
export async function createApp({ dataDir, env: { FINTERM_SEED: seed, ...env } = process.env, clock = () => Date.now(), fetchImpl = globalThis.fetch, log = defaultLog, modules, publicDir = path.join(HERE, 'public'), timeouts, kdf, lookup, source: sourceOptions, backup: backupOptions }) {
  if (modules === undefined) modules = (await import('./lib/modules.js')).default;
  // ensureDir utáhne na 0700 i dřív založenou složku (na Umbrelu ji obvykle předem založí systém s 0755)
  await ensureDir(dataDir);
  await fsp.access(dataDir, fs.constants.W_OK);

  const events = createEvents(log);
  const vault = createVault({ dir: dataDir, clock, log, ...(kdf ? { kdf } : {}) });
  // úložiště se u trezoru hlásí jako první, takže při zavření zmizí data z paměti dřív než přijde událost
  const store = createStore({ vault, dir: dataDir, clock, log, emit: events.emit });
  const ctx = { dataDir, env, clock, log, version: VERSION, vault, api: {}, fintermKey: deriveKey(seed, 'souhrn')?.toString('base64url') ?? null, on: events.on, emit: events.emit, collection: store.collection, col: store.col, blobRefs: store.blobRefs, releaseBlob: store.releaseBlob };
  ctx.fetch = createFetch({ fetchImpl, lookup });
  const offloader = createOffload({ log });
  ctx.offload = offloader.offload;

  // Část je pro trasy otevřená, až když jsou načtené i její záznamy.
  const loaded = { ops: false, private: false };
  const isOpen = comp => loaded[comp] && vault.info()[comp] === 'open';

  const source = createSourceGuard({ log, clock, ...sourceOptions });
  const entrance = createEntrance({ seed, clock, log });
  const http = createHttp({
    version: VERSION, log, statics: await loadStatic(publicDir, log), timeouts, source, entrance,
    authenticate: (token, o) => ctx.auth.authenticate(token, o),
    isOpen, allowLan: () => ctx.settings.peek()?.allowLan === true, col: store.col,
  });
  Object.assign(ctx, { route: http.route, machineRoute: http.machineRoute, crud: http.crud, reply: http.reply, file: http.file });

  const background = new Set();
  const later = (name, promise) => {
    const p = promise.catch(e => { if (!(e instanceof LockedError)) log(`${name}: ${describeError(e)}`); }).finally(() => background.delete(p));
    background.add(p);
  };

  const closings = { ops: 0, private: 0 };
  vault.onClose(comp => {
    loaded[comp] = false;
    closings[comp]++;
    later('zavreni', events.emit(`close:${comp}`));
  });

  /** Výsledky AI, které přišly do zavřené části. Nečitelné položky skončí v inbox/chybne a v auditu (kap. 4.4). */
  async function replayJobs(comp) {
    const r = await vault.drainInbox(comp, async (_type, sealed) => { await ctx.jobs.replay(sealed); }, { types: [SEALED_JOB] });
    if (r.rejected.length) {
      log(`fronta: ${r.rejected.length} nečitelných výsledků v části ${comp}`);
      await ctx.audit('data.varovani', { code: 'SEALED_REJECTED', comp, collection: SEALED_JOB, count: r.rejected.length });
    }
    if (r.kept || r.stuck) log(`fronta: v části ${comp} čeká ${r.kept + r.stuck} výsledků`);
  }

  /**
   * Po odemčení načte záznamy, předá výsledky AI a oznámí otevření. open:<část> přijde vždy až po předání
   * výsledků, aby moduly podle stavu záznamů znovu nezařadily úlohy, které už jsou spočítané.
   * Odemčení na to čeká jen krátce, zbytek doběhne na pozadí. Když se část mezitím zavřela, otevření se neohlásí.
   */
  async function openParts() {
    const fresh = COMPS.filter(c => !loaded[c]);
    for (const comp of fresh) {
      await store.openComp(comp);
      loaded[comp] = true;
    }
    for (const comp of fresh) {
      const epoch = closings[comp];
      const replayed = replayJobs(comp);
      later('fronta', replayed);
      const opened = replayed.catch(() => {}).then(() => (loaded[comp] && closings[comp] === epoch ? events.emit(`open:${comp}`) : undefined));
      later('otevreni', opened);
      await within(opened, OPEN_WAIT_MS);
    }
  }

  ctx.audit = createAudit(ctx);
  ctx.settings = createSettings(ctx);
  ctx.auth = createAuth(ctx, { openParts });
  const backup = createBackup(ctx, { exclusive: ctx.auth.exclusive, ...backupOptions });
  const scheduler = createScheduler(ctx);
  ctx.every = scheduler.every;
  ctx.daily = scheduler.daily;
  ctx.schedule = scheduler.status;
  ctx.notify = createNotify({ ...ctx, settings: { get: () => notifySettings(ctx.settings.get()) } });
  ctx.jobs = createJobs(ctx);
  const search = createSearch(ctx);
  ctx.searchable = search.searchable;
  ctx.search = search.search;
  ctx.reindex = search.reindex;

  registerEntrance(ctx, entrance);
  registerBlobs(ctx);
  registerToday(ctx, store);
  ctx.today(() => (source.denied() ? [{ id: 'jadro:zdroj', kind: 'varovani', title: 'Jiná aplikace na Umbrelu se zkusila připojit přímo k Moje. Požadavek byl odmítnutý.', sub: null, urgency: 2, link: '#/nastaveni' }] : []));
  registerSearch(ctx);
  ctx.on('store:warning', w => ctx.audit('data.varovani', { code: w.code, collection: w.collection, count: w.count }));

  // Úklid potřebuje otevřené obě části: jinak by nešlo poznat, na co soukromé záznamy odkazují.
  ctx.every('jadro.uklid', 360, async () => {
    await store.purgeExpired();
    await store.sweepBlobs();
  }, { comp: 'private' });
  ctx.daily('jadro.snimek', '03:20', async () => { await backup.snapshot(); });

  await backup.cleanup();

  // Vadný modul nesmí vzít přístup k ostatním datům.
  ctx.modules = [];
  // Které moduly se zavedly: rozhraní podle toho nevolá trasy chybějících modulů. Bez části trezoru, jen pro přihlášené.
  ctx.route('GET', '/api/moduly', async () => ({ modules: ctx.modules.map(m => ({ name: String(m.name), ok: m.ok === true })) }));
  for (const mod of modules) {
    try {
      await mod.init(ctx);
      ctx.modules.push({ name: mod.name, ok: true });
    } catch (e) {
      ctx.modules.push({ name: mod?.name ?? 'neznámý', ok: false, error: e });
      log(`modul ${mod?.name ?? 'neznámý'}: ${describeError(e)}`);
    }
  }

  async function start(port = 8421, host = '0.0.0.0') {
    const local = /^(?:127(?:\.\d{1,3}){3}|::1|localhost)$/i.test(String(host));
    entrance.listen(local);
    // vlastní síť zjistit a zapsat do logu hned při startu; na loopbacku se nikdo jiný nepřipojí, tam se nezjišťuje
    if (!local) source.prime();
    await new Promise((resolve, reject) => {
      http.server.once('error', reject);
      http.server.listen(port, host, () => { http.server.off('error', reject); resolve(); });
    });
    http.server.on('error', e => log(`server: ${e.code ?? 'ERR'}`));
    return http.server.address();
  }

  /** Přestane přijímat, dokončí rozdělané požadavky a zápisy, zavře trezor. */
  let stopped = null;
  const stop = () => (stopped ??= (async () => {
    const began = Date.now();
    await http.close(HTTP_GRACE_MS);
    ctx.notify.stop();
    search.stop();
    offloader.stop();
    await within(Promise.allSettled([events.emit('stop'), scheduler.stop(), ctx.jobs.stop(), ctx.auth.stop()]), STOP_MS - HTTP_GRACE_MS);
    // poslední zápisy proběhnou ještě s klíčem, teprve potom se smaže; smazaný obsah se ještě vyčistí z deníků
    await within(store.flushErase(), 1_000);
    // a ze snímků; co se nestihne, dočistí příští odemčení (seznam id je na disku)
    await within(backup.idle(), Math.min(SCRUB_WAIT_MS, Math.max(0, began + STOP_MS - 1_000 - Date.now())));
    await store.closeComp('all');
    vault.close('all');
    await within(Promise.allSettled([...background]), 500);
  })());

  return { ctx, server: http.server, routes: http.routes, start, stop, store, scheduler, backup, source };
}

async function main() {
  process.umask(0o077);
  const env = { ...process.env };
  delete process.env.FINTERM_SEED; // tajemství zná jen lib/vstup.js, ne moduly ani pracovní vlákna
  const app = await createApp({ dataDir: process.env.DATA_DIR || '/data', env });
  let ending = false;
  const end = async (reason, code) => {
    if (ending) return;
    ending = true;
    defaultLog(`konec: ${reason}`);
    setTimeout(() => process.exit(1), STOP_MS + 500).unref();
    try { await app.stop(); } catch (e) { defaultLog(`konec: ${describeError(e)}`); process.exit(1); }
    process.exit(code);
  };
  process.on('SIGTERM', () => end('SIGTERM', 0));
  process.on('SIGINT', () => end('SIGINT', 0));
  process.on('unhandledRejection', e => defaultLog(`neobsloužená chyba: ${describeError(e)}`));
  process.on('uncaughtException', e => { defaultLog(`neočekávaná chyba: ${describeError(e)}`); end('chyba', 1); });
  const wanted = Number.parseInt(process.env.PORT, 10); // 0 = libovolný volný port (testy)
  const { port } = await app.start(Number.isNaN(wanted) ? 8421 : wanted, process.env.HOST || '0.0.0.0');
  defaultLog(`Moje ${VERSION} běží na portu ${port}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { defaultLog(`start: ${describeError(e)}`); process.exit(1); });
}
