// Stránky a adresy #/stranka/podstranka/id?dotaz. Stránka dostane signál, který se zruší při odchodu nebo zamčení.
import { h, mount } from './dom.js';
import { icon } from './icons.js';
import { isQuiet } from './api.js';
import { confirmDiscard, hasUnsaved, forgetUnsaved, errorBox, empty, loading, announce, tabs, closeAllModals } from './ui.js';

export const GROUPS = [
  { id: 'prehled', label: 'Přehled' },
  { id: 'den', label: 'Den' },
  { id: 'zdravi', label: 'Zdraví' },
  { id: 'domacnost', label: 'Domácnost' },
  { id: 'nastaveni', label: 'Nastavení' },
];

const pages = new Map();
const quick = new Map();
const listeners = new Set();
let outlet = null, current = null, controller = null, lastHash = '', started = false, bypass = false;
// stránky jádra bez serverového modulu; ostatní mají výchozí module = id stránky
const CORE_PAGES = new Set(['dnes', 'nastaveni', 'ukazka']);
// serverové moduly z GET /api/moduly: jméno → zavedený (true) / nespustil se (false); null = neznámé, vše se bere jako zavedené
let modules = null;
let modulesReady = Promise.resolve();

/**
 * registerPage({id, label, icon, group, comp, render(root, ctx), subs, badge, order, hidden, wide})
 *  id: první úsek adresy (#/zdravi); group: prehled|den|zdravi|domacnost|nastaveni; icon: jméno z icons.js
 *  subs: [{id, label, render?, hidden?}] nebo funkce vracející takový seznam – záložky pod nadpisem; bez podstránky v adrese platí první
 *        (viditelná). hidden:true = platná adresa bez záložky (titulek a oznámení pro čtečku nesou její název).
 *  render(root, {sub, params:{id, rest, query}, signal, header}) – smí být async; chyba se ukáže s tlačítkem „Zkusit znovu“
 *  header: {title(text), sub(text), actions(...prvky)} – úprava hlavičky stránky
 *  badge: () => číslo|null|Promise – počet v navigaci (volá se po odemčení a každou minutu s požadavky na pozadí)
 *  hidden: true = stránka bez položky v navigaci (např. jen přes odkaz)
 *  module: jméno serverového modulu, bez kterého stránka nemá data (výchozí id stránky; null = stránka jádra). Když modul na serveru
 *          chybí nebo se nespustil, odznak se nevolá, render se nespustí a stránka to srozumitelně řekne.
 */
export function registerPage(def) {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(def?.id ?? '')) throw new Error(`registerPage: neplatné id ${def?.id}`);
  if (typeof def.render !== 'function' && !(Array.isArray(def.subs) && def.subs.every(s => s.render))) throw new Error(`registerPage: ${def.id} nemá render`);
  if (def.module !== undefined && def.module !== null && typeof def.module !== 'string') throw new Error(`registerPage: ${def.id} má neplatné module`);
  if (pages.has(def.id)) console.warn(`registerPage: ${def.id} je zaregistrovaná dvakrát, platí poslední`);
  const module = def.module !== undefined ? def.module : CORE_PAGES.has(def.id) ? null : def.id;
  pages.set(def.id, { group: 'prehled', order: pages.size, ...def, module });
  notify();
}

/**
 * Jen pro kostru: seznam serverových modulů [{name, ok}] z GET /api/moduly, nebo slib, který ho vrátí. null (starší server bez trasy,
 * chyba) = neznámé, všechny moduly se berou jako zavedené. Směrování i odznaky na výsledek počkají.
 */
export function setModules(source) {
  const ready = Promise.resolve(source).then(list => list, () => null).then(list => {
    if (ready !== modulesReady) return;
    modules = Array.isArray(list) ? new Map(list.filter(m => typeof m?.name === 'string').map(m => [m.name, m.ok !== false])) : null;
  });
  modulesReady = ready;
  return ready;
}
/** Slib, který se splní, až je známý seznam serverových modulů. */
export const modulesLoaded = () => modulesReady;

/** Stav serverového modulu: 'ok' (zavedený, neznámý seznam, nebo null = bez modulu), 'missing' (na serveru není), 'failed' (nespustil se). */
export function moduleState(name) {
  if (name === null || name === undefined || !modules) return 'ok';
  if (!modules.has(name)) return 'missing';
  return modules.get(name) ? 'ok' : 'failed';
}

/** Je stránka zaregistrovaná a její serverový modul zavedený? (id nebo definice stránky) */
export function pageAvailable(page) {
  const p = typeof page === 'string' ? pages.get(page) : page;
  return !!p && moduleState(p.module) === 'ok';
}

/**
 * registerQuick({id, label, icon, run() | href, order, module}) – rychlá akce na stránce Dnes (např. „Zapsat do deníku“).
 * Dnes ji ukáže, jen když funguje cíl: modul `module` musí být zavedený a stránka z `href` také. Akce s run() volá server
 * sama, proto u ní uveďte `module` (bez něj se bere jako akce jádra a ukáže se vždy).
 */
export function registerQuick(def) {
  if (!def?.id || !def.label || (!def.run && !def.href)) throw new Error('registerQuick: chybí id, label nebo run/href');
  quick.set(def.id, { order: quick.size, ...def });
  notify();
}

export const allPages = () => [...pages.values()].sort((a, b) => GROUPS.findIndex(g => g.id === a.group) - GROUPS.findIndex(g => g.id === b.group) || a.order - b.order);
export const quickActions = () => [...quick.values()].sort((a, b) => a.order - b.order);
export const getPage = id => pages.get(id);

/** Existuje stránka (a podstránka)? Pro odkazy na části, které dodávají jiné moduly: routeExists('nastaveni', 'ai'). */
export function routeExists(id, sub) {
  const p = pages.get(id);
  if (!p) return false;
  if (!sub) return true;
  try { return subsOf(p).some(s => s.id === sub && !s.hidden); } catch { return false; }
}

/** Odebírá změny registru stránek a cesty: fn({type:'pages'|'route', route}). */
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function notify(type = 'pages') { for (const fn of listeners) fn({ type, route: current }); }

/** '#/zdravi/leky/abc?od=2026-01-01' → {id:'zdravi', sub:'leky', rest:['abc'], query} */
export function parse(hash = location.hash) {
  const raw = hash.replace(/^#\/?/, '');
  const [path, q = ''] = raw.split('?');
  const segs = path.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
  return { id: segs[0] ?? '', sub: segs[1] ?? '', rest: segs.slice(2), query: new URLSearchParams(q) };
}

/** href('zdravi', 'leky', id) → '#/zdravi/leky/<id>' (části se zakódují). Poslední argument smí být objekt s dotazem. */
export function href(...parts) {
  const q = parts.length && typeof parts.at(-1) === 'object' && parts.at(-1) !== null ? new URLSearchParams(Object.entries(parts.pop()).filter(([, v]) => v !== null && v !== undefined && v !== '')) : null;
  const path = parts.filter(p => p !== null && p !== undefined && p !== '').map(p => encodeURIComponent(String(p))).join('/');
  return `#/${path}${q && q.toString() ? `?${q}` : ''}`;
}

/** Přejde na adresu ('#/ukoly' nebo 'ukoly/terminy'); {replace:true} nepřidá záznam do historie. */
export function go(path, { replace = false } = {}) {
  const target = path.startsWith('#') ? path : `#/${path.replace(/^\/+/, '')}`;
  if (target === location.hash) { refresh(); return; }
  if (replace) { history.replaceState(null, '', target); route(); } else location.hash = target;
}

/** Vykreslí aktuální stránku znovu (např. po změně dat). */
export function refresh() { if (started) route({ force: true }); }

export const currentRoute = () => current;

function defaultId() {
  return pages.has('dnes') ? 'dnes' : allPages().find(p => !p.hidden)?.id ?? '';
}

function subsOf(page) {
  const s = typeof page.subs === 'function' ? page.subs() : page.subs;
  return Array.isArray(s) ? s.filter(Boolean) : [];
}

/** Hlavička stránky: nadpis (fokus po přechodu), podtitul, akce a záložky podstránek. */
function frame(page, r, subs) {
  const title = h('h1.page-t', { tabIndex: -1 }, page.title ?? page.label);
  const subtitle = h('p.page-s', { hidden: true });
  const actions = h('div.page-a');
  const head = h('header.page-h', h('div.page-hl', title, subtitle), actions);
  // skrytá podstránka (hidden:true) je platná adresa bez záložky, např. část Nastavení, jejíž modul chybí
  const shown = subs.filter(s => !s.hidden);
  const tabBar = shown.length > 1 ? h('div.page-tabs', tabs(shown.map(s => ({ id: s.id, label: s.label, count: s.count, href: href(page.id, s.id) })), r.sub, null, { label: `Části stránky ${page.label}` })) : null;
  const root = h('div.page-b');
  const section = h('section', { class: ['page', `page-${page.id}`, page.wide && 'is-wide'], 'aria-labelledby': 'page-title' }, head, tabBar, root);
  title.id = 'page-title';
  const header = {
    // jen viditelný nadpis: titulek karty si prohlížeč ukládá do trvalé (i synchronizované) historie, data do něj nesmí
    title: text => { title.textContent = text; },
    sub: text => { subtitle.textContent = text ?? ''; subtitle.hidden = !text; },
    actions: (...els) => mount(actions, els.flat()),
  };
  return { section, root, header, title };
}

/** Stránka, jejíž serverová část chybí nebo se nespustila: místo dotazů na server vysvětlení. */
function unavailable(page, state) {
  const failed = state === 'failed';
  return h('div.page-unavailable', empty(
    failed ? `Část ${page.label} se na serveru nespustila` : `Část ${page.label} na serveru chybí`,
    failed ? 'Ostatní části aplikace fungují normálně. Příčinu najdete v protokolu FinTermu na Umbrelu; po opravě FinTerm restartujte.'
      : 'Ostatní části aplikace fungují normálně. Tato část se objeví po aktualizaci FinTermu na Umbrelu.',
    page.id !== 'dnes' && pages.has('dnes') ? { label: 'Přejít na Dnes', href: '#/dnes' } : null));
}

/** Zatímní rám, dokud není známý seznam serverových modulů: nadpis stránky z adresy a indikátor načítání. */
function waitingFrame(r) {
  const page = pages.get(r.id) ?? pages.get(defaultId());
  return h('section.page', { 'aria-labelledby': 'page-title', 'aria-busy': 'true' },
    h('header.page-h', h('div.page-hl', h('h1.page-t', { id: 'page-title', tabIndex: -1 }, page?.title ?? page?.label ?? 'Moje'))), h('div.page-b', loading()));
}

async function route({ force = false } = {}) {
  if (!outlet || bypass) return;
  // seznam serverových modulů rozhodne, zda se stránka vůbec smí zeptat serveru (i jaké má záložky); když odpověď trvá,
  // ukáže se zatím nadpis stránky s indikátorem načítání, ne prázdná plocha
  const pending = setTimeout(() => { if (outlet && !bypass && !outlet.querySelector('section.page')) mount(outlet, waitingFrame(parse(location.hash))); }, 150);
  try { await modulesReady; } finally { clearTimeout(pending); }
  if (!outlet || bypass) return;
  const hash = location.hash;
  if (!force && hash === lastHash) return;
  // rozepsaný formulář: vrátit adresu a zeptat se
  if (lastHash && hash !== lastHash && !(await guard())) return;
  const r = parse(hash);
  if (!r.id) { history.replaceState(null, '', `#/${defaultId()}`); return route({ force: true }); }
  const page = pages.get(r.id);
  const initial = !lastHash;
  lastHash = location.hash;
  controller?.abort(new DOMException('Odchod ze stránky', 'AbortError'));
  controller = new AbortController();
  const { signal } = controller;
  // okno se záchranným klíčem (persist) přechod přežije, jinak by ho gesto Zpět zahodilo
  closeAllModals({ keepPersistent: true });
  window.scrollTo(0, 0);
  outlet.scrollTop = 0;

  if (!page) {
    current = { ...r, page: null };
    document.title = 'Stránka nenalezena – Moje';
    mount(outlet, h('section.page', h('header.page-h', h('h1.page-t', { tabIndex: -1, id: 'page-title' }, 'Stránka nenalezena')),
      empty('Tato stránka tu není', 'Odkaz je možná starý, nebo tuto část aplikace zatím nemáte.', { label: 'Přejít na Dnes', href: '#/dnes' })));
    notify('route');
    if (!initial) outlet.querySelector('h1')?.focus();
    return;
  }
  const subs = subsOf(page);
  const sub = r.sub && (subs.length === 0 || subs.some(s => s.id === r.sub)) ? r.sub : subs.find(s => !s.hidden)?.id ?? r.sub;
  const subDef = subs.find(s => s.id === sub);
  current = { ...r, sub, page };
  const f = frame(page, current, subs);
  f.header.title(page.title ?? page.label);
  document.title = `${page.title ?? page.label} – Moje`;
  if (subDef && subs.length > 1) document.title = `${subDef.label} – ${page.label} – Moje`;
  mount(outlet, f.section);
  notify('route');
  if (!initial) { f.title.focus({ preventScroll: true }); announce(document.title.replace(/ – Moje$/, '')); }

  const ms = moduleState(page.module);
  if (ms !== 'ok') { mount(f.root, unavailable(page, ms)); return; }

  const params = { id: r.rest[0] ?? null, rest: r.rest, query: r.query };
  const render = subDef?.render ?? page.render;
  const slow = setTimeout(() => { if (!f.root.childNodes.length) mount(f.root, loading()); }, 150);
  try {
    await render(f.root, { sub, params, signal, header: f.header, page });
  } catch (e) {
    if (signal.aborted || isQuiet(e)) return;
    if (e?.name !== 'ApiError') console.error(e);
    mount(f.root, errorBox(e, { retry: () => refresh() }));
  } finally {
    clearTimeout(slow);
    if (!signal.aborted && f.root.querySelector(':scope > .loading') && f.root.childNodes.length === 1) f.root.replaceChildren();
  }
}

async function guard() {
  if (!outlet) return true;
  if (!hasUnsaved(outlet)) return true;
  const target = location.hash;
  // vrátit adresu, než se rozhodne
  bypass = true;
  history.replaceState(null, '', lastHash);
  bypass = false;
  const ok = await confirmDiscard(outlet);
  if (!ok) return false;
  forgetUnsaved(outlet);
  history.pushState(null, '', target);
  return true;
}

/** Spustí směrování do prvku (po odemčení). */
export function start(el) {
  outlet = el;
  started = true;
  lastHash = '';
  route({ force: true });
}

/** Zastaví směrování a zruší rozdělané požadavky stránky (zamčení). */
export function stop() {
  controller?.abort(new DOMException('Zamčeno', 'AbortError'));
  controller = null;
  outlet = null;
  started = false;
  current = null;
  lastHash = '';
  setModules(null);
}

window.addEventListener('hashchange', () => route());
window.addEventListener('moje:refresh', () => refresh());

/** Malý pomocník pro odkaz na stránku s ikonou (např. v prázdném stavu). */
export const pageLink = (id, text) => {
  const p = pages.get(id);
  return h('a.pagelink', { href: href(id) }, p?.icon ? icon(p.icon) : null, text ?? p?.label ?? id);
};
