// Vstup do části Moje. Její port není za přihlášením do Umbrelu, proto server chce u každého volání /api/* propustku. Tu dostane
// prohlížeč výměnou za jednorázový lístek, který FinTerm (za přihlášením) předá v adrese za znakem #. index.html načítá tento soubor
// jako první skript: lístek zmizí z adresy i historie dřív, než se spustí cokoli dalšího. Síť obstarává api.js, obrazovky lock.js.

/** Klíč propustky v localStorage: platí pro celé zařízení a přežije zavření prohlížeče. Není to token relace, heslo trezoru je potřeba dál. */
export const PASS_KEY = 'moje.vstup';
const PASS_HEADER = 'X-Moje-Vstup';
const PATH_KEY = 'moje.cesta';
const FINTERM_PORT = 8420;

let memory = null, ticket = null;
const listeners = new Set(), arrivals = new Set();

/** Propustka, nebo null. Bez localStorage (zakázané úložiště) platí jen do obnovení stránky. */
export function currentPass() {
  let p = memory;
  if (p === null) { try { p = localStorage.getItem(PASS_KEY); } catch { p = null; } }
  // poškozená hodnota by shodila sestavení hlavičky; server ji odmítne stejně jako chybějící
  return typeof p === 'string' && /^[\w.~+/=-]{1,1024}$/.test(p) ? p : null;
}

/** Hlavička s propustkou pro každé volání /api/*; bez propustky prázdný objekt. */
export function passHeaders() {
  const p = currentPass();
  return p ? { [PASS_HEADER]: p } : {};
}

export function savePass(p) {
  memory = null;
  try { localStorage.setItem(PASS_KEY, p); } catch { memory = p; }
  for (const fn of listeners) fn();
}

/** Nová propustka v této nebo jiné kartě (tam ji ohlásí událost storage). */
export function onPass(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** Lístek z adresy, nejvýš jednou. */
export function takeTicket() { const t = ticket; ticket = null; return t; }
/** Vrátí nepoužitý lístek (server se neozval), aby ho zkusil další pokus. */
export function keepTicket(t) { ticket ??= t; }
/** Lístek vložený do adresy už otevřené stránky. */
export function onTicket(fn) { arrivals.add(fn); return () => arrivals.delete(fn); }

/** Zapamatuje si stránku na cestu přes FinTerm a zpět v téže kartě; bez části za ?, kde bývají filtry a hledaný text. */
export function rememberPath() {
  const path = location.hash.split('?')[0];
  if (!/^#\/./.test(path)) return;
  try { sessionStorage.setItem(PATH_KEY, path); } catch { /* bez úložiště se po návratu otevře Dnes */ }
}
function takePath() {
  try {
    const path = sessionStorage.getItem(PATH_KEY);
    sessionStorage.removeItem(PATH_KEY);
    return /^#\/./.test(path ?? '') ? path : '';
  } catch { return ''; }
}

/** Odstraní #vstup=… z adresy i ze záznamu historie. → true, když tam lístek byl */
function capture(path) {
  const m = /^#vstup=([^&]*)/.exec(location.hash);
  if (!m) return false;
  let t = m[1];
  try { t = decodeURIComponent(t); } catch { /* platí nedekódovaný */ }
  ticket = t.slice(0, 1024) || null;
  history.replaceState(null, '', `${location.pathname}${location.search}${path()}`);
  return true;
}

// testy si z jádra berou konstanty i v Node, kde adresa není
if (typeof location === 'object') {
  capture(takePath);
  addEventListener('hashchange', e => {
    // router (zaregistrovaný později) o lístku nesmí vědět: považoval by ho za neexistující stránku
    if (!capture(() => new URL(e.oldURL).hash)) return;
    e.stopImmediatePropagation();
    for (const fn of arrivals) fn();
  });
  addEventListener('storage', e => {
    if (e.key !== PASS_KEY || !e.newValue) return;
    memory = null;
    for (const fn of listeners) fn();
  });
}

/**
 * Adresa FinTermu na stejném stroji. Vždy http: HTTPS umí Umbrel jen na svém portu a Moje běží také přes http. IPv6 adresu vrací
 * location.hostname už v hranatých závorkách; bez nich by se port stal její částí.
 */
export function fintermUrl(hash = '') {
  const host = location.hostname;
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${FINTERM_PORT}/${hash}`;
}
