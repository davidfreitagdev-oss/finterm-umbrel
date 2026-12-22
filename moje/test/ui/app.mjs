// Aplikace pro testy rozhraní: skutečné createApp nad dočasnou složkou, testovací modul a testovací stránka v kopii public/.
import fs from 'node:fs';
import http from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../../finterm-terminal/hooks/moje/server.js';
import { listFiles, render, PUBLIC_DIR } from '../../tools/files-json.mjs';
import { TOKEN_KEY } from '../../../finterm-terminal/hooks/moje/public/js/core/api.js';
import { deriveKey } from '../../../finterm-terminal/hooks/moje/lib/vstup.js';
import { FAST_KDF } from '../helpers.js';
import { HOST, PASSES } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PASSWORD = 'modrý kocour tančí 42';
export { TOKEN_KEY };
/** Stránky jádra, které má i izolovaná kopie public/ (volba pages). */
export const CORE_PAGES = ['dnes', 'nastaveni', 'nastaveni-zabezpeceni', 'nastaveni-zalohy', 'nastaveni-o-aplikaci'];
// zdroj kopie public/; MOJE_UI_PUBLIC jen pro ověření, že regresní test na starší verzi rozhraní selže
const SOURCE = process.env.MOJE_UI_PUBLIC || PUBLIC_DIR;

/** Serverová část pro testy: kolekce `testy` (CRUD s verzí), citlivá trasa se sudo a poskytovatel pro Dnes. Jméno = id testovací stránky. */
export function testModule(state) {
  return {
    name: 'test',
    init(ctx) {
      ctx.collection('testy', { comp: 'ops', schema: { type: 'object', properties: { title: { type: 'string', minLength: 3, maxLength: 80 }, amount: { type: ['number', 'null'], maximum: 100000 }, due: { type: ['string', 'null'], format: 'date' } }, required: ['title'] } });
      ctx.crud('/api/testy', 'testy');
      ctx.route('POST', '/api/testy-citlive', async () => ({ ok: true }), { sudo: true });
      ctx.route('POST', '/api/testy-hotovo/:id', async req => { state.done.push(req.params.id); state.today = state.today.filter(i => i.id !== req.params.id); return { ok: true }; });
      ctx.today(() => state.today);
    },
  };
}

// ───────────── vstup přes FinTerm ─────────────

/** Vymyšlené společné tajemství obou částí (na Umbrelu APP_SEED). */
export const SEED = 'ukazkovy-seed-jen-pro-testy-rozhrani-0123456789';
const proof = (purpose, kind, ms) => {
  const text = `${kind}.${Date.now() + ms}.${randomBytes(16).toString('base64url')}`;
  return `${text}.${createHmac('sha256', deriveKey(SEED, purpose)).update(text).digest('base64url')}`;
};
/** Lístek, jaký vydává FinTerm (ms = zbývající platnost). */
export const makeTicket = (ms = 60_000) => proof('listek', 'v1', ms);
/** Propustka, jakou vydává Moje; záporné ms = prošlá. */
export const makePass = (ms = 30 * 86_400_000) => proof('propustka', 'p1', ms);

// Přímá volání API z testů (fetch na 127.0.0.1) dostanou propustku samy, aby se kvůli ní nemusel měnit každý test.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, o = {}) => {
  const m = typeof url === 'string' ? /^http:\/\/127\.0\.0\.1:(\d+)\/api\//.exec(url) : null;
  const pass = m && PASSES.get(Number(m[1]));
  if (!pass) return realFetch(url, o);
  const headers = new Headers(o.headers);
  if (!headers.has('X-Moje-Vstup')) headers.set('X-Moje-Vstup', pass);
  return realFetch(url, { ...o, headers });
};

// totéž pro request() z test/helpers.js, který jde přes node:http
const realRequest = http.request;
http.request = (o, ...rest) => {
  const pass = o?.host === '127.0.0.1' && String(o.path).startsWith('/api/') ? PASSES.get(o.port) : null;
  if (!pass || Object.keys(o.headers ?? {}).some(k => k.toLowerCase() === 'x-moje-vstup')) return realRequest(o, ...rest);
  return realRequest({ ...o, headers: { ...o.headers, 'X-Moje-Vstup': pass } }, ...rest);
};

const pageFile = p => (p.endsWith('.js') ? p : `${p}.js`);

/**
 * Kopie public/ s testovací stránkou navíc (nic se nezapisuje do repozitáře).
 * pages: [id souborů z js/pages] = izolovaná kopie jen se stránkami jádra (CORE_PAGES) a těmito; rozpracované stránky jiných modulů test neovlivní.
 * addPages: {'nahrada.js': 'zdroják'} = vlastní stránky jen pro test (přidají se do index.js).
 */
function testPublic(root, { pages, addPages = {} } = {}) {
  const dir = path.join(root, 'public');
  fs.cpSync(SOURCE, dir, { recursive: true });
  const pagesDir = path.join(dir, 'js', 'pages');
  fs.copyFileSync(path.join(HERE, 'test-stranka.js'), path.join(pagesDir, 'test-stranka.js'));
  for (const [file, src] of Object.entries(addPages)) fs.writeFileSync(path.join(pagesDir, pageFile(file)), src);
  const extra = ['test-stranka.js', ...Object.keys(addPages).map(pageFile)];
  const index = path.join(pagesDir, 'index.js');
  if (pages) {
    const list = [...new Set([...CORE_PAGES, ...pages].map(pageFile))];
    const missing = list.filter(f => !fs.existsSync(path.join(pagesDir, f)));
    if (missing.length) throw new Error(`startApp: v js/pages chybí ${missing.join(', ')}`);
    fs.writeFileSync(index, [...list, ...extra].map(f => `import './${f}';\n`).join(''));
  } else {
    fs.appendFileSync(index, extra.map(f => `import './${f}';\n`).join(''));
  }
  fs.writeFileSync(path.join(dir, 'files.json'), render(listFiles(dir)));
  return dir;
}

/**
 * `modules` = serverové moduly navíc k testovacímu (stránky modulů jsou v public/ a index.js), `pages`/`addPages` viz testPublic,
 * `options` jde rovnou do createApp (clock, fetchImpl, lookup, publicDir…).
 * propustka: true = server ji vyžaduje jako na Umbrelu (společné tajemství SEED) a testy i stránky ji mají předem; výchozí false = vývoj
 * na loopbacku bez ní. Celou sadu s propustkou spustí MOJE_UI_PROPUSTKA=1.
 */
export async function startApp({ today = [], modules = [], pages, addPages, propustka = process.env.MOJE_UI_PROPUSTKA === '1', env = {}, ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-ui-'));
  const state = { today, done: [] };
  const logs = [];
  const app = await createApp({ dataDir: path.join(root, 'data'), env: { ...(propustka ? { FINTERM_SEED: SEED } : {}), ...env }, log: m => logs.push(String(m)), modules: [testModule(state), ...modules], kdf: FAST_KDF, publicDir: testPublic(root, { pages, addPages }), ...options });
  const broken = app.ctx.modules.find(m => !m.ok);
  if (broken) throw broken.error;
  const { port } = await app.start(0, '127.0.0.1');
  if (propustka) PASSES.set(port, makePass());
  return {
    app, port, state, logs, url: `http://${HOST}:${port}/`,
    stop: async () => { PASSES.delete(port); await app.stop(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); },
  };
}

/**
 * Rychlé přihlášení bez obrazovek zámku: založí trezor přes API (už založený odemkne), token vloží do sessionStorage karty
 * pod klíčem jádra (TOKEN_KEY) a načte aplikaci na adrese `hash`. Vrací token (pro přímá volání API v testu).
 * query = část adresy před #, aby se stránka opravdu načetla znovu (samotná změna # by ji nenačetla).
 */
export async function login(a, page, { hash = '#/dnes', password = PASSWORD, query = 'prihlaseni=1', ready = '#nav' } = {}) {
  const post = (target, body) => fetch(`http://127.0.0.1:${a.port}${target}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let r = await post('/api/setup', { password });
  if (r.status === 409) r = await post('/api/unlock', { password });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.token) throw new Error(`login: ${r.status} ${j?.error ?? ''}`);
  // založení přes API přeskočí opsání záchranného klíče; jako by ho uživatel potvrdil (jinak by Dnes upozorňovala)
  if (j.recoveryKey) await fetch(`http://127.0.0.1:${a.port}/api/zachranny-klic/potvrzeno`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${j.token}` }, body: '{}' });
  // sessionStorage patří původu: nejdřív jakákoli stránka aplikace, pak token a nové načtení
  await page.goto(`${a.url}${query ? `?${query}` : ''}`);
  await page.ev(`sessionStorage.setItem(${JSON.stringify(TOKEN_KEY)}, ${JSON.stringify(j.token)}); true`);
  await page.goto(`${a.url}?${query ? `${query}&` : ''}t=${Date.now()}${hash}`, ready ? `!!document.querySelector(${JSON.stringify(ready)})` : undefined);
  return j.token;
}
