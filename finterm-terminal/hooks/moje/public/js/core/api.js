// Spojení se serverem. Relace je token v sessionStorage posílaný v hlavičce Authorization; cookies se nepoužívají.
// 401 a 423 zamknou stránku, 403 SUDO se zeptá na heslo a požadavek zopakuje, 409 je ConflictError, 421 HOST vysvětlí Tailscale.
// Každé volání nese i propustku z FinTermu (core/vstup.js); 403 VSTUP znamená, že chybí nebo prošla, a řeší ho lock.js.
// Přesměrování (před Moje stojí ještě cizí brána a chce přihlášení) je chyba REAUTH, ne výpadek spojení.
import { currentPass, passHeaders } from './vstup.js';

const BASE = '/api';
/** Klíč tokenu relace v sessionStorage (testy ho vkládají stejně jako jádro). */
export const TOKEN_KEY = 'moje.token';
const TIMEOUT_MS = 30_000;
export const UPLOAD_LIMIT = 40 * 1024 * 1024;

export class ApiError extends Error {
  /** status: HTTP stav (0 = bez spojení), code: kód ze serveru, field: pole formuláře, retryIn: sekundy čekání, data: celé tělo odpovědi */
  constructor(message, { status = 0, code = 'ERROR', field = null, retryIn = null, data = null } = {}) {
    super(message);
    this.name = 'ApiError';
    Object.assign(this, { status, code, field, retryIn, data });
  }
}
export class ConflictError extends ApiError {
  constructor(message = 'Záznam se mezitím změnil v jiném okně nebo zařízení.', o = {}) { super(message, { status: 409, code: 'CONFLICT', ...o }); this.name = 'ConflictError'; }
}

const OFFLINE_TEXT = 'Server neodpovídá. Zkontrolujte připojení přes Tailscale a zkuste to znovu.';
export const REAUTH_TEXT = 'Před Moje je další přihlášení (například vlastní proxy) a odpověď nepropustilo. Obnovte stránku a přihlaste se.';
export const VSTUP_TEXT = 'Vstup do části Moje vypršel. Obnovte ho přes FinTerm a zkuste to znovu.';
const vstupError = () => new ApiError(VSTUP_TEXT, { status: 403, code: 'VSTUP' });
const reauthError = () => new ApiError(REAUTH_TEXT, { code: 'REAUTH' });

/** Chyby, které se uživateli neukazují: zrušení při odchodu ze stránky, zamčení, odmítnuté potvrzení heslem. */
export const isQuiet = e => e?.name === 'AbortError' || ['ABORTED', 'LOCKED', 'CANCELLED'].includes(e?.code);

// ───────────── relace ─────────────

const hooks = { locked: () => {}, sudo: async () => false, host: () => {}, activity: () => {}, reauth: () => {}, vstup: () => {} };
let session = new AbortController();
const urls = new Set();

/** Jen pro jádro (lock.js, shell.js): kam hlásit zamčení, žádost o heslo, cizí adresu, aktivitu a chybějící propustku ({background, text}). */
export function configure(h) { Object.assign(hooks, h); }

export const token = {
  get: () => { try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; } },
  set: t => { try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* soukromý režim bez úložiště: relace vydrží do obnovení stránky */ memory = t; } },
  clear: () => { memory = null; try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* nic */ } },
};
let memory = null;
/** Token relace: ze sessionStorage, a když ho prohlížeč nedovolí, z paměti stránky. Jediná správná cesta k tokenu. */
export const currentToken = () => token.get() ?? memory;

/** Zruší všechny běžící požadavky a uvolní adresy blob:. Volá ho zamčení. */
export function endSession() {
  session.abort(new DOMException('Zamčeno', 'AbortError'));
  session = new AbortController();
  for (const u of urls) URL.revokeObjectURL(u);
  urls.clear();
}

/** Spojí signál stránky se signálem relace a s časovým limitem. done() odpojí posluchače, aby se na dlouho žijících signálech nehromadily. */
function linkSignals(signals, timeout) {
  const ac = new AbortController();
  const stop = reason => { if (!ac.signal.aborted) ac.abort(reason); };
  const attached = [];
  for (const s of [session.signal, ...signals.filter(Boolean)]) {
    if (s.aborted) { stop(s.reason); break; }
    const on = () => stop(s.reason);
    s.addEventListener('abort', on, { once: true });
    attached.push([s, on]);
  }
  const timer = timeout ? setTimeout(() => stop(new ApiError('Server neodpověděl včas. Zkuste to znovu.', { code: 'TIMEOUT' })), timeout) : null;
  return {
    signal: ac.signal,
    done: () => {
      clearTimeout(timer);
      for (const [s, on] of attached.splice(0)) s.removeEventListener('abort', on);
    },
  };
}

/**
 * Po přerušeném nahrávání zjistí příčinu: 'redirect' (brána chce přihlášení), 'vstup' (propustka neplatí), nebo null (výpadek).
 * XMLHttpRequest přesměrování na cizí původ nepozná a odmítnutí uprostřed odesílání velkého souboru se k němu nemusí dostat,
 * proto se zeptá ještě jednou přes fetch.
 */
export async function probe() {
  try {
    const r = await fetch(`${BASE}/stav`, { cache: 'no-store', credentials: 'omit', redirect: 'manual', headers: { Accept: 'application/json', 'X-Moje-Pozadi': '1', ...passHeaders() } });
    if (r.type === 'opaqueredirect') return 'redirect';
    return r.status === 403 && (await r.json().catch(() => null))?.code === 'VSTUP' ? 'vstup' : null;
  } catch { return null; }
}

function url(path, query) {
  if (!path.startsWith('/')) throw new TypeError(`api: cesta musí začínat lomítkem (${path})`);
  // úsek „..“ (i zakódovaný) by prohlížeč znormalizoval a požadavek s tokenem by odešel na jinou trasu
  if (path.split('?')[0].split(/[/\\]/).some(s => /^(?:\.|%2e){1,2}$/i.test(s))) throw new TypeError('api: cesta nesmí obsahovat úsek . ani ..');
  const full = path.startsWith(`${BASE}/`) ? path : BASE + path;
  if (!query) return full;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    for (const x of Array.isArray(v) ? v : [v]) q.append(k, String(x));
  }
  const s = q.toString();
  return s ? `${full}${full.includes('?') ? '&' : '?'}${s}` : full;
}

function errorFrom(status, data) {
  const o = { status, code: data?.code ?? `HTTP_${status}`, field: data?.field ?? null, retryIn: data?.retryIn ?? data?.retryAfter ?? null, data };
  if (status === 409 && (o.code === 'CONFLICT' || o.code === `HTTP_${status}`)) return new ConflictError(data?.error, o);
  const text = data?.error ?? (status >= 500 ? 'Na serveru se něco pokazilo. Zkuste to za chvíli.' : 'Požadavek se nepodařil.');
  return new ApiError(text, o);
}

let sudoAsk = null;
async function askSudo() {
  // více současných požadavků se zeptá jen jednou
  sudoAsk ??= Promise.resolve().then(() => hooks.sudo()).finally(() => { sudoAsk = null; });
  return sudoAsk;
}

/** Společné zpracování stavů, které neřeší volající. Vrací 'retry' (po hesle), 'again' (s novou propustkou), nebo vyhodí chybu. */
async function handleStatus(status, data, { retried, sudo, pass, background = false }) {
  if (status === 403 && data?.code === 'VSTUP') {
    // jiná karta mezitím propustku obnovila; server odmítá dřív, než cokoli udělá, takže zopakovat jde i zápis
    if (currentPass() !== pass) return 'again';
    hooks.vstup({ background, text: data.error });
    throw vstupError();
  }
  if (status === 401) { hooks.locked('expired'); throw new ApiError('Přihlášení vypršelo.', { status, code: 'LOCKED' }); }
  if (status === 423) { hooks.locked('locked'); throw new ApiError('Data jsou zamčená.', { status, code: 'LOCKED' }); }
  if (status === 421) { hooks.host(); throw new ApiError(data?.error ?? 'Otevřete Moji stránku přes Tailscale.', { status, code: 'HOST' }); }
  if (status === 403 && data?.code === 'SUDO' && sudo !== false && !retried) {
    if (await askSudo()) return 'retry';
    throw new ApiError('Akce vyžaduje potvrzení heslem.', { status, code: 'CANCELLED' });
  }
  throw errorFrom(status, data);
}

async function readJson(res) {
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new ApiError('Server vrátil neočekávanou odpověď.', { status: res.status, code: 'BAD_RESPONSE' }); }
}

/**
 * opts: {signal, query, background (nečinnost neprodlužuje), timeout (ms, 0 = bez limitu), sudo:false (403 SUDO nevyvolá dotaz), auth:false (bez tokenu)}
 */
async function request(method, path, body, opts = {}, retried = false) {
  const { signal, query, background = false, timeout = TIMEOUT_MS, headers = {}, auth = true } = opts;
  // chybná cesta je chyba programu (TypeError), ne výpadek spojení
  const target = url(path, query);
  const link = linkSignals([signal], timeout);
  const h = { Accept: 'application/json', ...headers };
  const pass = currentPass();
  Object.assign(h, passHeaders());
  const t = currentToken();
  if (auth && t) h.Authorization = `Bearer ${t}`;
  if (background) h['X-Moje-Pozadi'] = '1';
  if (body !== undefined) h['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(target, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: link.signal, cache: 'no-store', credentials: 'omit', redirect: 'manual' });
  } catch (e) {
    link.done();
    if (link.signal.aborted) throw link.signal.reason instanceof Error ? link.signal.reason : new DOMException('Zrušeno', 'AbortError');
    throw new ApiError(OFFLINE_TEXT, { code: 'OFFLINE', data: { cause: e?.name } });
  }
  if (res.type === 'opaqueredirect') { link.done(); hooks.reauth(); throw reauthError(); }
  let data;
  try { data = await readJson(res); } finally { link.done(); }
  if (res.ok) {
    if (!background && auth) hooks.activity();
    return data;
  }
  return request(method, path, body, opts, await handleStatus(res.status, data, { retried, sudo: opts.sudo, pass, background }) === 'retry' || retried);
}

/** Nahrání jednoho souboru přes XMLHttpRequest kvůli průběhu. → {blobId, name, size, mime, sha256} */
function upload(file, { comp = 'private', onProgress, signal, name = file?.name, path = '/blobs' } = {}, retried = false) {
  if (!(file instanceof Blob)) return Promise.reject(new TypeError('api.upload: čekám File nebo Blob'));
  if (file.size > UPLOAD_LIMIT) return Promise.reject(new ApiError(`Soubor „${name ?? 'bez názvu'}“ je větší než 40 MB.`, { code: 'TOO_LARGE', status: 413 }));
  if (!file.size) return Promise.reject(new ApiError(`Soubor „${name ?? 'bez názvu'}“ je prázdný.`, { code: 'EMPTY', status: 422 }));
  return new Promise((resolve, reject) => {
    const link = linkSignals([signal], 0);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url(path, { comp }));
    const t = currentToken();
    if (t) xhr.setRequestHeader('Authorization', `Bearer ${t}`);
    const pass = currentPass();
    for (const [k, v] of Object.entries(passHeaders())) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(name || 'soubor'));
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress?.(e.loaded / e.total, e.loaded, e.total); };
    const abort = () => xhr.abort();
    link.signal.addEventListener('abort', abort, { once: true });
    xhr.onabort = () => { link.done(); link.signal.removeEventListener('abort', abort); reject(link.signal.reason instanceof Error ? link.signal.reason : new DOMException('Zrušeno', 'AbortError')); };
    xhr.onerror = async () => {
      link.done();
      link.signal.removeEventListener('abort', abort);
      const why = await probe();
      if (why === 'redirect') { hooks.reauth(); reject(reauthError()); return; }
      if (why === 'vstup') { hooks.vstup({ background: false }); reject(vstupError()); return; }
      reject(new ApiError('Nahrávání se přerušilo. Zkontrolujte připojení a zkuste to znovu.', { code: 'OFFLINE' }));
    };
    xhr.onload = async () => {
      link.done();
      link.signal.removeEventListener('abort', abort);
      let data = null;
      try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { /* níže */ }
      // přesměrování v rámci stejného původu XMLHttpRequest sám následuje: odpověď pak není z /api/
      if (xhr.responseURL && !new URL(xhr.responseURL).pathname.startsWith(`${BASE}/`)) { hooks.reauth(); reject(reauthError()); return; }
      if (xhr.status >= 200 && xhr.status < 300 && data) { hooks.activity(); onProgress?.(1, file.size, file.size); resolve(data); return; }
      try {
        resolve(await upload(file, { comp, onProgress, signal, name, path }, await handleStatus(xhr.status, data, { retried, pass }) === 'retry' || retried));
      } catch (e) { reject(e); }
    };
    xhr.send(file);
  });
}

/** Stáhne odpověď jako Blob, s průběhem. Bez časového limitu; zrušit jde signálem. → {blob, name} */
async function fetchBlob(path, { signal, onProgress, query } = {}, retried = false) {
  const link = linkSignals([signal], 0);
  const pass = currentPass();
  const h = passHeaders();
  const t = currentToken();
  if (t) h.Authorization = `Bearer ${t}`;
  let res;
  try {
    res = await fetch(url(path, query), { headers: h, signal: link.signal, cache: 'no-store', credentials: 'omit', redirect: 'manual' });
  } catch {
    link.done();
    if (link.signal.aborted) throw new DOMException('Zrušeno', 'AbortError');
    throw new ApiError(OFFLINE_TEXT, { code: 'OFFLINE' });
  }
  if (res.type === 'opaqueredirect') { link.done(); hooks.reauth(); throw reauthError(); }
  if (!res.ok) {
    link.done();
    const data = await readJson(res).catch(() => null);
    return fetchBlob(path, { signal, onProgress, query }, await handleStatus(res.status, data, { retried, pass }) === 'retry' || retried);
  }
  hooks.activity();
  const total = Number(res.headers.get('content-length')) || 0;
  const parts = [];
  let got = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onProgress?.(total ? got / total : null, got, total || null);
    }
  } finally { link.done(); }
  const name = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get('content-disposition') ?? '')?.[1];
  return { blob: new Blob(parts, { type: res.headers.get('content-type')?.split(';')[0] || 'application/octet-stream' }), name: name ? decodeURIComponent(name) : null };
}

/** Adresa blob: pro náhled; při zamčení se uvolní. */
function objectUrl(blob) {
  const u = URL.createObjectURL(blob);
  urls.add(u);
  return u;
}
function revoke(u) {
  if (urls.delete(u)) URL.revokeObjectURL(u);
}

/** Uloží Blob jako soubor (funguje i bez zabezpečeného připojení). */
function save(blob, name) {
  const u = objectUrl(blob);
  const a = document.createElement('a');
  a.href = u;
  a.download = name || 'soubor';
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => revoke(u), 60_000);
}

export const api = {
  get: (path, opts) => request('GET', path, undefined, opts),
  post: (path, body = {}, opts) => request('POST', path, body, opts),
  put: (path, body, opts) => request('PUT', path, body, opts),
  patch: (path, body, opts) => request('PATCH', path, body, opts),
  del: (path, opts) => request('DELETE', path, undefined, opts),
  upload,
  /** Obsah souboru z trezoru jako adresa blob: pro <img> a náhled PDF. */
  async blobUrl(id, { signal } = {}) {
    const { blob } = await fetchBlob(`/blobs/${encodeURIComponent(id)}`, { signal });
    return objectUrl(blob);
  },
  /** Stáhne soubor ze serveru a nabídne ho k uložení. */
  async download(path, { name, signal, onProgress, query } = {}) {
    const r = await fetchBlob(path, { signal, onProgress, query });
    save(r.blob, name ?? r.name);
    return { size: r.blob.size, name: name ?? r.name };
  },
  fetchBlob,
  objectUrl,
  revoke,
  save,
};
