// Kostra aplikace po odemčení: horní lišta, navigace (boční na počítači, spodní na telefonu), hledání, stav AI počítače, odpočet zámku.
import { h, mount } from './dom.js';
import { fmt, plural } from './fmt.js';
import { icon, logo } from './icons.js';
import { api, isQuiet } from './api.js';
import { button, modal, menu, toast, errorText } from './ui.js';
import * as router from './router.js';
import * as lock from './lock.js';
import { fintermUrl } from './vstup.js';

const PHONE_FIRST = ['dnes', 'posta', 'ukoly', 'zdravi'];
const AI_POLL_MS = 30_000;
const BADGE_MS = 60_000;

let timers = [], unsub = [], els = null, worker = null, lastPoll = 0;

export const financeUrl = () => fintermUrl();

// co připojený AI počítač nemusí umět (schopnosti hlásí sám podle nainstalovaných programů)
const SKILLS = { ocr: 'číst dokumenty (OCR)', llm: 'používat jazykový model', stt: 'přepisovat hlasové nahrávky' };

/** Umí připojený AI počítač daný druh úloh ('ocr'|'llm'|'stt')? Dokud to není známé, platí ano. */
export const aiCan = (kind, w = worker) => !(w?.paired && w.caps && w.caps[kind] === false);
/** Věta pro úlohu, kterou AI počítač neumí: co chybí a co s tím. */
export const aiMissing = (...kinds) => `AI počítač neumí ${kinds.map(k => SKILLS[k]).join(' ani ')}. Doplňte na něm chybějící program podle návodu moje/worker/CTIMNE.md v repozitáři FinTermu.`;
/** Úlohy, které čekají marně, protože jejich druh AI počítač neumí. */
function stuckJobs(w) {
  const kinds = Object.keys(SKILLS).filter(k => w.perKind?.[k]?.waiting && !aiCan(k, w));
  return { kinds, count: kinds.reduce((a, k) => a + w.perKind[k].waiting, 0) };
}

/** Stav AI počítače z GET /api/worker jako {tone, text, detail}. */
export function aiState(w) {
  if (!w) return { tone: 'muted', text: 'AI počítač: stav neznámý', short: 'AI: stav neznámý', detail: 'Stav se nepodařilo zjistit.' };
  if (!w.paired) return { tone: 'muted', text: 'AI počítač není připojený', short: 'AI: nepřipojený', detail: 'Aplikace funguje i bez něj. Po spárování bude číst dokumenty, třídit poštu a navrhovat odpovědi.' };
  if (w.paused) return { tone: 'warn', text: 'AI počítač je pozastavený', short: 'AI: pozastavený', detail: 'Úlohy čekají, dokud frontu znovu nespustíte.' };
  if (w.problem) return { tone: 'warn', text: 'AI počítač hlásí problém', short: 'AI: problém', detail: w.problem.message ?? 'Fronta na chvíli stojí.' };
  if (!w.online) return { tone: 'warn', text: 'AI počítač je offline', short: 'AI: offline', detail: w.lastSeen ? `Naposledy se ozval ${fmt.rel(w.lastSeen)}.` : 'Zatím se neozval.' };
  const stuck = stuckJobs(w), busy = w.running + w.waiting - stuck.count;
  const waits = stuck.count ? `${plural(stuck.count, 'úloha čeká', 'úlohy čekají', 'úloh čeká')} marně: ${aiMissing(...stuck.kinds)} Do té doby údaje vyplňte ručně.` : null;
  if (busy > 0) return { tone: 'info', text: `AI počítač pracuje (${plural(busy, 'úloha', 'úlohy', 'úloh')})`, short: 'AI: pracuje', detail: [`${w.name ?? 'AI počítač'} zpracovává úlohy.`, waits].filter(Boolean).join(' ') };
  if (waits) return { tone: 'warn', text: 'AI počítač čekající úlohy neumí', short: 'AI: úlohy stojí', detail: waits };
  return { tone: 'good', text: 'AI počítač je připravený', short: 'AI: připravený', detail: `${w.name ?? 'AI počítač'} je online a nic nečeká.` };
}

/** Poslední známý stav AI počítače (pro stránky, např. Dnes). */
export const workerStatus = () => worker;
/** Počká na první zjištění stavu (stránka otevřená hned po odemčení), dál vrací poslední známý. */
export async function workerReady() { if (!worker) await pollWorker(); return worker; }
const workerListeners = new Set();
/** Odběr změn stavu AI počítače: fn(overview). */
export function onWorker(fn) { workerListeners.add(fn); return () => workerListeners.delete(fn); }

// ───────────── navigace ─────────────

function navItem(p, cls) {
  return h('a', { class: cls, href: router.href(p.id), dataset: { page: p.id } }, icon(p.icon ?? 'dnes'), h('span.nav-l', p.label), h('span.nav-n', { hidden: true }));
}

function buildNav() {
  const pages = router.allPages().filter(p => !p.hidden);
  const groups = router.GROUPS.map(g => ({ ...g, pages: pages.filter(p => p.group === g.id) })).filter(g => g.pages.length);
  mount(els.nav, groups.map(g => {
    const single = g.pages.length === 1 && g.pages[0].label === g.label;
    return h('div.nav-g', single ? null : h('p.nav-gl', g.label), h('ul', g.pages.map(p => h('li', navItem(p, 'nav-a')))));
  }));
  const phone = [...PHONE_FIRST.map(id => pages.find(p => p.id === id)).filter(Boolean), ...pages.filter(p => !PHONE_FIRST.includes(p.id) && p.group !== 'nastaveni')].slice(0, 4);
  mount(els.tabbar, h('ul', phone.map(p => h('li', navItem(p, 'tb-a'))), h('li', h('button.tb-a', { onclick: openMore, 'aria-haspopup': 'dialog' }, icon('menu'), h('span.nav-l', 'Více')))));
  markActive();
  refreshBadges();
}

function markActive() {
  // id pochází z adresy: porovnává se jako text, nikdy se neskládá do selektoru
  const id = router.currentRoute()?.id;
  for (const a of document.querySelectorAll('#app [data-page]')) {
    if (a.dataset.page === id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  const inBar = [...(els?.tabbar.querySelectorAll('[data-page]') ?? [])].some(a => a.dataset.page === id);
  els?.tabbar.querySelector('button.tb-a')?.classList.toggle('is-cur', !!id && !inBar);
}

/** Obnoví čísla v navigaci (stránky s `badge`). Volejte po změně, která je ovlivní. Stránka bez zavedeného serverového modulu se nevolá. */
export async function refreshBadges() {
  await router.modulesLoaded();
  for (const p of router.allPages().filter(x => typeof x.badge === 'function' && router.pageAvailable(x))) {
    let n = null;
    try { n = await p.badge(); } catch (e) { if (!isQuiet(e)) n = null; }
    for (const a of [...document.querySelectorAll('#app [data-page]')].filter(x => x.dataset.page === p.id).map(x => x.querySelector('.nav-n')).filter(Boolean)) {
      a.hidden = !n;
      a.textContent = n > 99 ? '99+' : String(n ?? '');
      a.closest('a')?.setAttribute('aria-label', n ? `${p.label}, ${n}` : p.label);
    }
  }
}

function openMore() {
  const pages = router.allPages().filter(p => !p.hidden);
  let m;
  const body = h('div.more',
    router.GROUPS.map(g => {
      const list = pages.filter(p => p.group === g.id);
      if (!list.length) return null;
      return h('section.more-g', h('h3', g.label), h('ul', list.map(p => h('li', h('a.more-a', { href: router.href(p.id), onclick: () => m.close() }, icon(p.icon ?? 'dnes'), h('span', p.label))))));
    }),
    h('section.more-g', h('h3', 'Ostatní'), h('ul',
      h('li', h('a.more-a', { href: financeUrl() }, icon('vydaje'), h('span', 'Finance (FinTerm)'))),
      h('li', h('button.more-a', { onclick: () => { m.close(); openSearch(); } }, icon('search'), h('span', 'Hledat'))),
      h('li', h('button.more-a', { onclick: () => { m.close(); lock.lockNow({ full: true, confirm: true }); } }, icon('lock'), h('span', 'Zamknout úplně'))))));
  m = modal('Více', body, { label: 'Další stránky' });
}

// ───────────── hledání ─────────────

const KIND_ICON = { posta: 'posta', mail: 'posta', ukol: 'ukoly', termin: 'kalendar', udalost: 'kalendar', dokument: 'dokumenty', lek: 'pill', vysledek: 'lab', zdravi: 'zdravi', ucet: 'receipt', platba: 'vydaje', cesta: 'cesty', majetek: 'majetek', poznamka: 'note' };

const fold = s => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** Stránky a jejich podstránky jako cíle hledání (např. „Zabezpečení“ v Nastavení). */
function pageTargets() {
  const out = [];
  for (const p of router.allPages().filter(x => !x.hidden)) {
    out.push({ label: p.label, link: router.href(p.id), icon: p.icon });
    let subs = [];
    try { subs = (typeof p.subs === 'function' ? p.subs() : p.subs) ?? []; } catch { subs = []; }
    for (const s of subs) if (s?.id && s.label !== p.label) out.push({ label: s.label, parent: p.label, link: router.href(p.id, s.id), icon: p.icon });
  }
  return out;
}

/** Text se zvýrazněnými úseky [[od, do], …] (pozice v UTF-16 jako v JS); neplatné a překrývající se úseky se vynechají. Jen textové uzly. */
export function markedText(text, marks) {
  const list = (Array.isArray(marks) ? marks : []).filter(m => Array.isArray(m) && Number.isInteger(m[0]) && Number.isInteger(m[1])).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const parts = [];
  let at = 0;
  for (const [a, b] of list) {
    if (a < at || b <= a || b > text.length) continue;
    if (a > at) parts.push(text.slice(at, a));
    parts.push(h('mark.hl', text.slice(a, b)));
    at = b;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** Úryvek z /api/hledat ({text, marks}) se zvýrazněnými shodami; prostý text (odkazy na stránky) beze změny. */
export function snippetNode(sn) {
  if (!sn) return null;
  if (typeof sn === 'string') return h('span.sr-s', sn);
  const text = typeof sn.text === 'string' ? sn.text : '';
  if (!text) return null;
  return h('span.sr-s', markedText(text, sn.marks));
}

export function openSearch(initial = '') {
  const input = h('input.in.search-in', { type: 'search', placeholder: 'Hledat v poště, dokumentech, úkolech…', 'aria-label': 'Hledat', autofocus: true, enterkeyhint: 'search', autocomplete: 'off', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'search-res', 'aria-autocomplete': 'list' });
  input.value = initial;
  const list = h('ul.search-res#search-res', { role: 'listbox', 'aria-label': 'Výsledky' });
  const state = h('p.search-st', { role: 'status' });
  let m, timer, ac, sel = -1, items = [];
  const choose = it => { m.close(); router.go(it.link); };
  function draw() {
    mount(list, items.map((it, i) => h('li', { role: 'option', id: `sr-${i}`, 'aria-selected': String(i === sel), class: i === sel ? 'is-sel' : null, onclick: () => choose(it) },
      icon(it.icon ?? KIND_ICON[it.kind] ?? 'search'), h('span.sr-m', h('span.sr-t', typeof it.title === 'string' && it.titleMarks ? markedText(it.title, it.titleMarks) : it.title), snippetNode(it.snippet)), it.date ? h('span.sr-d', fmt.dayShort(it.date)) : null)));
    if (sel >= 0) input.setAttribute('aria-activedescendant', `sr-${sel}`); else input.removeAttribute('aria-activedescendant');
  }
  async function search() {
    const q = input.value.trim();
    const pagesHit = q ? pageTargets().filter(t => fold(t.label).includes(fold(q))).slice(0, 5).map(t => ({ title: `Přejít na ${t.label}`, snippet: t.parent, link: t.link, icon: t.icon })) : [];
    ac?.abort();
    if (!q) { items = []; sel = -1; state.textContent = 'Napište, co hledáte. Hledá se bez ohledu na diakritiku.'; draw(); return; }
    ac = new AbortController();
    items = pagesHit;
    sel = items.length ? 0 : -1;
    draw();
    state.textContent = 'Hledám…';
    try {
      const r = await api.get('/hledat', { query: { q, limit: 20 }, signal: ac.signal });
      items = [...pagesHit, ...(r?.items ?? []).filter(x => typeof x.link === 'string' && x.link.startsWith('#/'))];
      sel = items.length ? 0 : -1;
      state.textContent = items.length ? `${plural(items.length, 'výsledek', 'výsledky', 'výsledků')}` : 'Nic nenalezeno.';
      draw();
    } catch (e) { if (!isQuiet(e)) state.textContent = errorText(e); }
  }
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 200); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (items.length) { sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; draw(); list.children[sel]?.scrollIntoView({ block: 'nearest' }); } }
    if (e.key === 'Enter') { e.preventDefault(); if (items[sel]) choose(items[sel]); }
  });
  m = modal('Hledat', [h('div.searchf.big', icon('search'), input), state, list], { size: 'narrow' });
  search();
}

// ───────────── AI počítač ─────────────

async function pollWorker() {
  const since = lastPoll;
  lastPoll = Date.now();
  try {
    // dotaz prodlouží relaci jen tehdy, když se uživatel od minula něčeho dotkl
    worker = await api.get('/worker', { background: !lock.activeSince(since) });
  } catch (e) { if (isQuiet(e)) return; worker = null; }
  drawAi();
  for (const fn of workerListeners) fn(worker);
}

function drawAi() {
  if (!els) return;
  const s = aiState(worker);
  els.ai.className = `ai-btn tone-${s.tone}`;
  els.ai.setAttribute('aria-label', s.text);
  els.ai.title = s.text;
  mount(els.aiText, s.short);
}

function openAi() {
  const s = aiState(worker);
  const settings = router.routeExists('nastaveni', 'ai');
  let m;
  m = modal('AI počítač', [
    h('p.ai-line', h('span', { class: ['dot', `tone-${s.tone}`], 'aria-hidden': 'true' }), h('strong', s.text)),
    h('p', s.detail),
    worker?.paired ? h('p.muted', `Ve frontě ${worker.waiting}, běží ${worker.running}.`) : null,
    h('p.help', 'AI počítač je váš vlastní počítač s programem pro zpracování (worker). Data neodcházejí nikam jinam a návrhy AI se do záznamů zapíšou až po vašem potvrzení.'),
  ], { size: 'narrow', actions: settings ? [button('Nastavení AI počítače', { kind: 'primary', href: router.href('nastaveni', 'ai'), onclick: () => m.close() })] : [] });
}

// ───────────── zámek v liště ─────────────

function drawLock({ left, warn }) {
  if (!els) return;
  els.lockTime.textContent = fmt.clock(left);
  els.lockBtn.classList.toggle('is-warn', warn);
  const minutes = Math.ceil(left / 60), soon = warn && left <= 60;
  const label = `Zamknout. Automatické zamčení za ${soon ? `${left} s` : plural(minutes, 'minutu', 'minuty', 'minut')}.`;
  if (els.lockBtn.getAttribute('aria-label') !== label && (soon || left % 60 === 0 || !els.lockBtn.hasAttribute('aria-label'))) els.lockBtn.setAttribute('aria-label', label);
}

// ───────────── sestavení ─────────────

function render() {
  const nav = h('nav#nav', { 'aria-label': 'Hlavní navigace' });
  const tabbar = h('nav#tabbar', { 'aria-label': 'Hlavní navigace na telefonu' });
  const main = h('main#main', { tabIndex: -1 });
  const aiText = h('span.ai-t');
  // na telefonu se místo stavu ukáže krátké „AI“, aby tečka sama nevypadala jako ozdoba
  const ai = h('button.ai-btn', { onclick: openAi }, h('span.dot', { 'aria-hidden': 'true' }), aiText, h('span.ai-k', { 'aria-hidden': 'true' }, 'AI'));
  const lockTime = h('span.lock-time', { 'aria-hidden': 'true' });
  const lockBtn = h('button.lock-btn', { onclick: () => lock.lockNow({ confirm: true }), title: 'Zamknout' }, icon('lock'), lockTime);
  const lockMenu = menu([
    { label: 'Zamknout toto okno', icon: 'lock', onclick: () => lock.lockNow({ confirm: true }) },
    { label: 'Zamknout úplně', icon: 'shield', onclick: () => lock.lockNow({ full: true, confirm: true }) },
  ], { label: 'Možnosti zamčení', icon: 'down' });
  lockMenu.classList.add('lock-more');
  const top = h('header#topbar',
    h('a.skip', { href: '#main', onclick: e => { e.preventDefault(); main.focus(); } }, 'Přejít na obsah'),
    h('a.brand', { href: '#/dnes', 'aria-label': 'Moje – Dnes' }, logo(), h('span', 'Moje')),
    h('nav.appsw', { 'aria-label': 'Části aplikace' }, h('a', { href: financeUrl() }, 'Finance'), h('span.on', { 'aria-current': 'page' }, 'Moje')),
    h('button.search-btn', { onclick: () => openSearch(), 'aria-label': 'Hledat (Ctrl+K)' }, icon('search'), h('span.search-l', 'Hledat'), h('kbd', 'Ctrl K')),
    h('span.sp'),
    ai,
    h('div.lock-grp', lockBtn, lockMenu));
  els = { nav, tabbar, main, ai, aiText, lockBtn, lockTime };
  mount(document.getElementById('app'), top, h('div#layout', nav, main), tabbar);
}

function onKey(e) {
  if (!els) return;
  const typing = e.target.closest?.('input,textarea,select,[contenteditable]');
  if ((e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey) && !e.altKey) { e.preventDefault(); if (!document.querySelector('.search-in')) openSearch(); }
  else if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !document.documentElement.classList.contains('has-modal')) { e.preventDefault(); openSearch(); }
}

/** Serverové moduly (GET /api/moduly → {modules:[{name, ok}]}); starší server bez trasy nebo chyba = null (vše se bere jako zavedené). */
async function loadModules() {
  try {
    // krátký limit: stránka na seznam čeká, a když nepřijde, vše se bere jako zavedené
    const r = await api.get('/moduly', { background: true, timeout: 5000 });
    return Array.isArray(r?.modules) ? r.modules : null;
  } catch { return null; }
}

function mountApp() {
  render();
  // stránky a odznaky počkají na seznam modulů, aby se neptaly serveru na části, které nemá
  router.setModules(loadModules());
  buildNav();
  drawAi();
  unsub.push(router.onChange(ev => { if (ev.type === 'pages') buildNav(); else markActive(); }));
  unsub.push(lock.onTick(drawLock));
  drawLock({ left: lock.secondsLeft(), warn: false });
  router.start(els.main);
  lastPoll = Date.now();
  pollWorker();
  timers.push(setInterval(pollWorker, AI_POLL_MS), setInterval(refreshBadges, BADGE_MS));
  document.addEventListener('keydown', onKey);
}

function unmountApp() {
  router.stop();
  for (const t of timers) clearInterval(t);
  for (const u of unsub) u();
  // odběratelé stavu AI drží odpojené stránky (a s nimi jejich data) v paměti; zamčením končí všichni
  workerListeners.clear();
  timers = [];
  unsub = [];
  els = null;
  worker = null;
  document.removeEventListener('keydown', onKey);
}

/** Start aplikace: napojí zámek a rozhodne, co ukázat. */
export function boot() {
  lock.init({ onUnlocked: mountApp, onLocked: unmountApp });
  lock.start();
  window.addEventListener('unhandledrejection', e => {
    if (isQuiet(e.reason)) { e.preventDefault(); return; }
    if (e.reason?.name === 'ApiError') { e.preventDefault(); toast(errorText(e.reason), 'bad'); }
  });
}

