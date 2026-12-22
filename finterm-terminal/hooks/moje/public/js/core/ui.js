// Stavební prvky stránek. Každá funkce vrací prvek DOM; text z dat se vkládá jen jako text.
import { h, svg, mount, clear, uid, focusable } from './dom.js';
import { fmt, parseNum, NONE } from './fmt.js';
import { icon } from './icons.js';
import { api, isQuiet, ConflictError } from './api.js';

export { lineChart, barChart, stackedBars, spark, heatStrip } from './charts.js';
export { review } from './review.js';

const asNode = v => (v === null || v === undefined || v === false ? null : v instanceof Node || Array.isArray(v) ? v : String(v));
const locked = () => document.documentElement.classList.contains('is-locked');
const coarse = () => matchMedia('(pointer: coarse)').matches;

let liveTimer = null;
/** Oznámení pro čtečky obrazovky (zdvořile, bez vyrušení). Nikdy do něj nepište tajné údaje: text zůstává v DOM. */
export function announce(text) {
  const live = document.getElementById('live');
  if (!live) return;
  live.textContent = '';
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { live.textContent = text; }, 30);
}
/** Vyprázdní živou oblast a zruší čekající oznámení (zamčení). */
export function clearLive() {
  clearTimeout(liveTimer);
  document.getElementById('live')?.replaceChildren();
}

/** Text chyby pro uživatele; chyby bez zprávy dostanou obecnou větu. */
export const errorText = e => (e?.name === 'ApiError' || e?.name === 'ConflictError' ? e.message : 'Něco se pokazilo. Zkuste to prosím znovu.');

function reportError(e) {
  if (isQuiet(e)) return;
  if (e?.name !== 'ApiError' && e?.name !== 'ConflictError') console.error(e);
  toast(errorText(e), 'bad');
}

// ───────────── tlačítka, štítky ─────────────

/**
 * button('Uložit', {icon, kind:'primary'|'plain'|'danger'|'ghost'|'link', size:'sm', onclick, busy, disabled, title, href, type})
 * Asynchronní onclick drží tlačítko ve stavu „pracuji“ a chybu ukáže jako oznámení.
 */
export function button(label, o = {}) {
  const { kind = 'plain', size, onclick, busy, disabled, title, href, type = 'button', iconRight, dataset, id } = o;
  const cls = ['btn', `btn-${kind}`, size === 'sm' && 'btn-sm', !label && 'btn-icon'].filter(Boolean);
  const inner = [o.icon && icon(o.icon), label ? h('span.btn-l', label) : null, iconRight && icon(iconRight)];
  const el = href
    ? h('a', { class: cls, href, title, dataset, id }, inner)
    : h('button', { class: cls, type, title, disabled: !!disabled, dataset, id, 'aria-label': !label ? title : null }, inner);
  el.setBusy = on => {
    el.classList.toggle('is-busy', on);
    if (el.tagName === 'BUTTON') { el.disabled = on || !!el.dataset.disabled; el.setAttribute('aria-busy', String(on)); }
  };
  if (disabled) el.dataset.disabled = '1';
  if (onclick) {
    el.addEventListener('click', async ev => {
      if (el.classList.contains('is-busy')) return;
      const r = onclick(ev);
      if (!(r instanceof Promise)) return;
      el.setBusy(true);
      try { await r; } catch (e) { reportError(e); } finally { if (el.isConnected) el.setBusy(false); }
    });
  }
  if (busy) el.setBusy(true);
  return el;
}

/** Tlačítko jen s ikonou; label je povinný popis pro čtečky a bublinu. */
export const iconButton = (name, label, o = {}) => button(null, { kind: 'ghost', ...o, icon: name, title: label });

const TONES = new Set(['neutral', 'info', 'good', 'warn', 'bad', 'ai']);
/** badge('Mimo mez', 'warn') ; tóny: neutral | info | good | warn | bad | ai. Barva nikdy nenese význam sama, text ano. */
export function badge(text, tone = 'neutral') {
  return h('span', { class: ['badge', `tone-${TONES.has(tone) ? tone : 'neutral'}`] }, tone === 'ai' && icon('cpu'), text);
}
/** Štítek „návrh AI“ pro vše, co navrhla AI a uživatel ještě nepotvrdil. */
export const aiBadge = (text = 'návrh AI') => badge(text, 'ai');

// ───────────── karty, čísla ─────────────

/**
 * card('Léky', {icon, meta, actions:[prvky], id, tone, footer, headingLevel:2|3}, ...obsah)
 * Jedna hlavní akce na kartu: do `actions` patří nejvýš jedno tlačítko kind:'primary'.
 */
export function card(title, o = {}, ...body) {
  const { meta, actions, id, tone, footer, headingLevel = 2, flush } = o;
  const hid = id ? `${id}-t` : uid('card');
  const head = title || actions ? h('header.card-h',
    title ? h(`h${headingLevel}.card-t`, { id: hid }, o.icon && icon(o.icon), title) : null,
    meta ? h('span.card-m', asNode(meta)) : null,
    actions ? h('div.card-a', actions) : null) : null;
  return h('section', { class: ['card', tone && `tone-${tone}`], id, 'aria-labelledby': title ? hid : null },
    head, h('div', { class: ['card-b', flush && 'flush'] }, body), footer ? h('footer.card-f', footer) : null);
}

/**
 * stat('Klidový tep', 58, 'tepů/min', {tone, spark:[čísla], unit, delta:'+3 proti normálu'})
 * value: číslo nebo text; null → „bez dat“.
 */
export function stat(label, value, sub, o = {}) {
  const none = value === null || value === undefined || value === '';
  const shown = none ? NONE : typeof value === 'number' ? fmt.num(value) : value;
  return h('div', { class: ['stat', o.tone && `tone-${o.tone}`, none && 'is-none'] },
    h('div.stat-k', label),
    h('div.stat-v', asNode(shown), o.unit && !none ? h('span.stat-u', ` ${o.unit}`) : null),
    sub ? h('div.stat-s', asNode(sub)) : null,
    o.spark ? o.spark : null);
}
export const statRow = (...stats) => h('div.stat-row', stats.flat());

/** kv([['Lékař', 'MUDr. …'], ['Datum', '1. 2. 2026']]) nebo kv({Lékař: '…'}) → seznam údajů. null = „bez dat“. */
export function kv(pairs, { cols } = {}) {
  const list = Array.isArray(pairs) ? pairs : Object.entries(pairs);
  return h('dl', { class: ['kv', cols === 2 && 'kv-2'] }, list.filter(Boolean).map(([k, v]) => h('div.kv-r', h('dt', k), h('dd', { class: v === null || v === undefined || v === '' ? 'is-none' : null }, v === null || v === undefined || v === '' ? NONE : asNode(v)))));
}

/** Upozornění uvnitř stránky: notice('Text', {tone:'info'|'good'|'warn'|'bad', title, action:prvek}). */
export function notice(text, { tone = 'info', title, action, icon: ic } = {}) {
  const name = ic ?? { info: 'info', good: 'check', warn: 'alert', bad: 'alert', ai: 'cpu' }[tone] ?? 'info';
  return h('div', { class: ['notice', `tone-${tone}`], role: tone === 'bad' ? 'alert' : null },
    icon(name), h('div.notice-t', title ? h('strong', title) : null, title ? ' ' : null, asNode(text)), action ? h('div.notice-a', action) : null);
}

/** Prázdný stav: co tu bude a jaký je první krok. action = prvek nebo {label, onclick|href, icon}. */
export function empty(title, text, action) {
  const act = action && !(action instanceof Node) ? button(action.label, { kind: 'primary', ...action }) : action;
  return h('div.empty', h('p.empty-t', title), text ? h('p.empty-x', asNode(text)) : null, act ? h('div.empty-a', act) : null);
}

/** list(items, item => prvek, {empty, divided:true}) → <ul>; render dostane (item, index). */
export function list(items, render, { empty: none = 'Nic tu není.', divided = true, label } = {}) {
  if (!items?.length) return typeof none === 'string' ? h('p.list-empty', none) : none;
  return h('ul', { class: ['list', divided && 'divided'], 'aria-label': label }, items.map((it, i) => h('li', render(it, i))));
}

/** Řádek seznamu s nadpisem, podtitulem a pravou částí; href nebo onclick z něj udělá odkaz. */
export function row({ title, sub, meta, end, href, onclick, icon: ic, tone }) {
  const main = [ic ? h('span.line-i', icon(ic)) : null, h('span.line-m', h('span.line-t', asNode(title)), sub ? h('span.line-s', asNode(sub)) : null), meta ? h('span.line-x', asNode(meta)) : null];
  const tag = href ? h('a.line.is-link', { href, class: tone && `tone-${tone}` }, main) : onclick ? h('button.line.is-link', { onclick, class: tone && `tone-${tone}` }, main) : h('div.line', { class: tone && `tone-${tone}` }, main);
  return end ? h('div.line-wrap', tag, h('div.line-e', end)) : tag;
}

// ───────────── načítání a chyby ─────────────

export const loading = (text = 'Načítám…') => h('div.loading', { role: 'status' }, h('span.spin', { 'aria-hidden': 'true' }), text);

/** Chybová hláška s tlačítkem Zkusit znovu. */
export function errorBox(e, { retry, title = 'Nepodařilo se načíst' } = {}) {
  return h('div.errbox', { role: 'alert' }, icon('alert'), h('div', h('p.errbox-t', title), h('p', errorText(e)), retry ? button('Zkusit znovu', { icon: 'refresh', onclick: retry }) : null));
}

/**
 * deferred(async signal => prvek, {signal}) → místo, které se samo nahradí výsledkem, nebo chybou s „Zkusit znovu“.
 * Hodí se pro samostatně načítané karty.
 */
export function deferred(fn, { signal, label } = {}) {
  const box = h('div.deferred', loading(label));
  const run = async () => {
    mount(box, loading(label));
    try {
      const out = await fn(signal);
      if (!signal?.aborted) mount(box, asNode(out));
    } catch (e) {
      if (isQuiet(e) || signal?.aborted) return;
      mount(box, errorBox(e, { retry: run }));
    }
  };
  run();
  return box;
}

/** Ukazatel průběhu 0–1; null = neurčitý. Vrácený prvek má .set(v). */
export function progress(v, { label = 'Průběh' } = {}) {
  const bar = h('span.progress-v');
  const el = h('div.progress', { role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100 }, bar);
  el.set = x => {
    const none = x === null || x === undefined;
    el.classList.toggle('is-indet', none);
    if (none) el.removeAttribute('aria-valuenow');
    else { const p = Math.round(Math.max(0, Math.min(1, x)) * 100); el.setAttribute('aria-valuenow', p); bar.style.setProperty('--p', `${p}%`); }
    return el;
  };
  return el.set(v);
}

// ───────────── přepínače ─────────────

function rovingKeys(el, items, select) {
  el.addEventListener('keydown', e => {
    const i = items().indexOf(document.activeElement);
    if (i < 0) return;
    const n = items().length;
    const to = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: n - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const target = items()[(to + n) % n];
    target.focus();
    select?.(target);
  });
}

const TAB_PEEK = 28;
/**
 * Záložky s podtržením (navigace): tabs([{id, label, count, href}], 'leky', id => …, {label:'Části stránky'}).
 * S href jsou to odkazy (aria-current), jinak tlačítka role=tab. Vrací prvek s .set(id).
 */
export function tabs(items, active, onChange, { label = 'Části stránky' } = {}) {
  const links = items.some(i => i.href);
  const el = h(links ? 'nav.tabs' : 'div.tabs', { role: links ? null : 'tablist', 'aria-label': label });
  const btns = items.map(it => {
    const inner = [h('span', it.label), it.count !== undefined && it.count !== null && it.count !== 0 ? h('span.tab-n', String(it.count)) : null];
    const b = links ? h('a.tab', { href: it.href, dataset: { id: it.id } }, inner) : h('button.tab', { role: 'tab', dataset: { id: it.id }, onclick: () => { el.set(it.id); onChange?.(it.id); } }, inner);
    return b;
  });
  mount(el, btns);
  /** Úzká obrazovka: řádek se posune tak, aby byla celá aktivní záložka vidět i s okrajem sousední (je poznat, že řada pokračuje). */
  const reveal = () => {
    const b = btns.find(x => x.classList.contains('active'));
    if (!b || !el.isConnected) return;
    const box = el.getBoundingClientRect(), r = b.getBoundingClientRect();
    if (r.left < box.left) el.scrollLeft += r.left - box.left - TAB_PEEK;
    else if (r.right > box.right) el.scrollLeft += r.right - box.right + TAB_PEEK;
  };
  el.set = id => {
    for (const b of btns) {
      const on = b.dataset.id === id;
      b.classList.toggle('active', on);
      if (links) { if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); } else { b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
    }
    // první nastavení přichází ještě před vložením do stránky, kdy posun nemá účinek: počká na nejbližší snímek
    if (el.isConnected) reveal(); else requestAnimationFrame(reveal);
    return el;
  };
  if (!links) rovingKeys(el, () => btns, b => b.click());
  return el.set(active);
}

/** Volba zobrazení (jedna z několika): seg([{id, label}], 'tyden', id => …, {label:'Období'}). Vrací prvek s .set(id) a .value. */
export function seg(options, value, onChange, { label = 'Volba zobrazení', size } = {}) {
  const el = h('div', { class: ['seg', size === 'sm' && 'seg-sm'], role: 'radiogroup', 'aria-label': label });
  const btns = options.map(o => h('button', { role: 'radio', dataset: { id: o.id }, title: o.title, onclick: () => { el.set(o.id); onChange?.(o.id); } }, o.icon && icon(o.icon), o.label));
  mount(el, btns);
  el.set = id => {
    el.value = id;
    for (const b of btns) { const on = b.dataset.id === id; b.setAttribute('aria-checked', String(on)); b.classList.toggle('active', on); b.tabIndex = on ? 0 : -1; }
    if (!btns.some(b => b.dataset.id === id) && btns[0]) btns[0].tabIndex = 0;
    return el;
  };
  rovingKeys(el, () => btns, b => b.click());
  return el.set(value);
}

/** Filtry: chips([{id,label,count}], ['a'], ids => …, {multiple:true, label}). Vrací prvek s .set(ids) a .value (pole). */
export function chips(options, selected = [], onChange, { multiple = true, label = 'Filtr' } = {}) {
  const el = h('div.chips', { role: 'group', 'aria-label': label });
  let value = [...selected];
  const btns = options.map(o => h('button.chip', {
    dataset: { id: o.id },
    onclick: () => {
      const on = value.includes(o.id);
      value = multiple ? (on ? value.filter(v => v !== o.id) : [...value, o.id]) : (on ? [] : [o.id]);
      el.set(value);
      onChange?.(value);
    },
  }, o.label, o.count !== undefined ? h('span.chip-n', String(o.count)) : null));
  mount(el, btns);
  el.set = ids => {
    value = [...ids];
    el.value = value;
    for (const b of btns) { const on = value.includes(b.dataset.id); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    return el;
  };
  return el.set(value);
}

// ───────────── okna ─────────────

const stack = [];

function topLayerUpdate() {
  const app = document.getElementById('app');
  if (app) app.inert = stack.length > 0;
  stack.forEach((m, i) => { m.overlay.inert = i !== stack.length - 1; });
  document.documentElement.classList.toggle('has-modal', stack.length > 0);
}

/** Rozepsaný formulář: form() drží stav mimo prvek (WeakMap), ručně složený formulář ve vlastnosti dirty. */
const formDirty = f => (formApis.has(f) ? formApis.get(f).dirty : f instanceof HTMLFormElement ? f.dirty === true : true);

/** Je v prvku rozepsaný formulář, který by se zavřením ztratil? */
export const hasUnsaved = root => [...(root ?? document).querySelectorAll('form.form, [data-unsaved]')].some(formDirty);

/** Zapomene rozepsané změny v prvku (po potvrzení „Zahodit změny“): formuláře i značky data-unsaved. */
export function forgetUnsaved(root) {
  for (const f of (root ?? document).querySelectorAll('form.form')) {
    const a = formApis.get(f);
    if (a) a.dirty = false; else if (typeof f.dirty === 'boolean') f.dirty = false;
  }
  for (const x of (root ?? document).querySelectorAll('[data-unsaved]')) delete x.dataset.unsaved;
}

/** Zeptá se, zda zahodit rozepsané. true = smí se pokračovat. */
export async function confirmDiscard(root) {
  if (!hasUnsaved(root)) return true;
  return ask('Zahodit rozepsané?', 'Ve formuláři jsou neuložené změny. Když budete pokračovat, ztratí se.', { ok: 'Zahodit změny', cancel: 'Zpět k úpravám', danger: true });
}

/**
 * modal('Nový lék', obsah, {actions:[tlačítka], size:'narrow'|'wide', onClose, dismiss:true, system, persist})
 * → {el, body, close(result), closed:Promise, setActions(...)}. Esc a klik mimo okno se nejdřív zeptají, když je rozepsaný formulář.
 * persist:true = okno přežije přechod na jinou stránku (i gesto Zpět); zamčení ho zavře vždy.
 * Na telefonu se otevře jako panel ze spodu. Zachytává fokus, po zavření ho vrátí.
 */
export function modal(title, content, o = {}) {
  const { actions, size, wide, onClose, dismiss = true, system = false, label, persist = false } = o;
  let resolve;
  const closed = new Promise(r => { resolve = r; });
  if (locked() && !system) { resolve(undefined); return { el: h('div'), body: h('div'), close() {}, closed, setActions() {} }; }
  const tid = uid('dlg');
  const before = document.activeElement;
  const foot = h('footer.modal-f');
  const body = h('div.modal-b', content);
  const closeBtn = dismiss ? iconButton('x', 'Zavřít', { onclick: () => request() }) : null;
  const box = h('div', { class: ['modal', (wide || size === 'wide') && 'wide', size === 'narrow' && 'narrow'], role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': title ? tid : null, 'aria-label': title ? null : label, tabIndex: -1 },
    h('header.modal-h', title ? h('h2.modal-t', { id: tid }, title) : null, closeBtn),
    body, foot);
  const overlay = h('div.overlay', box);
  const self = { overlay, el: box, body, closed, persist };
  let done = false;
  function close(result) {
    if (done) return;
    done = true;
    overlay.remove();
    stack.splice(stack.indexOf(self), 1);
    topLayerUpdate();
    document.removeEventListener('keydown', onKey, true);
    onClose?.(result);
    resolve(result);
    // fokus zpět tam, odkud okno vzniklo (i do spodního okna), jinak na horní okno
    if (before?.isConnected && !before.closest('[inert]')) before.focus({ preventScroll: true });
    else stack.at(-1)?.el.focus({ preventScroll: true });
  }
  async function request() {
    if (!dismiss) return;
    if (await confirmDiscard(box)) close(undefined);
  }
  function onKey(e) {
    if (stack[stack.length - 1] !== self) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); request(); return; }
    if (e.key !== 'Tab') return;
    const f = focusable(box);
    if (!f.length) { e.preventDefault(); box.focus(); return; }
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === box)) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  // stisk na cloně jen mimo posun rozvržení: když se okno právě zmenšilo kvůli oznámení, mířil uživatel na tlačítko v patičce
  overlay.addEventListener('pointerdown', e => { if (e.target === overlay && !aimedAtShifted(e)) overlay.dataset.down = '1'; });
  overlay.addEventListener('click', e => { if (e.target === overlay && overlay.dataset.down) request(); delete overlay.dataset.down; });
  self.setActions = (...a) => { mount(foot, a.flat()); foot.hidden = !foot.childNodes.length; };
  self.setActions(actions ?? []);
  self.close = close;
  document.getElementById('modal-root').append(overlay);
  stack.push(self);
  topLayerUpdate();
  document.addEventListener('keydown', onKey, true);
  // Fokus hned po vložení do DOM (psaní před dalším snímkem nepadne mimo okno) a ještě jednou v dalším snímku, kdyby
  // volající pole s autofocus doplnil až po vytvoření okna. Pole, kam uživatel mezitím klikl a píše, se už nepřebírá:
  // pod zátěží snímek přijde pozdě a fokus by jinak přeskočil uprostřed psaní (napsaný text by padl jinam).
  let auto = null;
  const focusFirst = () => {
    const now = document.activeElement;
    if (done || (now !== box && now !== auto && box.contains(now))) return;
    auto = box.querySelector('[autofocus]') ?? (coarse() ? null : box.querySelector('input:not([type=hidden]):not([disabled]),textarea,select')) ?? box;
    auto.focus({ preventScroll: true });
  };
  focusFirst();
  requestAnimationFrame(focusFirst);
  return self;
}

/** Zavře všechna okna bez ptaní (zamčení). {keepPersistent:true} nechá okna s persist (přechod na jinou stránku). */
export function closeAllModals({ keepPersistent = false } = {}) {
  for (const m of [...stack].reverse()) if (!(keepPersistent && m.persist)) m.close(undefined);
  if (!stack.length) clear(document.getElementById('modal-root'));
}

/** ask('Smazat záznam?', 'Půjde obnovit z koše.', {ok:'Smazat', cancel:'Zrušit', danger:true}) → Promise<boolean> */
export function ask(title, text, { ok = 'Pokračovat', cancel = 'Zrušit', danger = false, system = false } = {}) {
  let m;
  const yes = button(ok, { kind: danger ? 'danger' : 'primary', onclick: () => m.close(true) });
  const no = button(cancel, { onclick: () => m.close(false) });
  // u nevratné akce má fokus Zrušit, aby ji nespustil omylem stisk Enteru
  (danger ? no : yes).autofocus = true;
  m = modal(title, text ? h('p.modal-x', asNode(text)) : null, { size: 'narrow', actions: [no, yes], system });
  return m.closed.then(v => v === true);
}

// ───────────── oznámení ─────────────

// Okno nechává pro oznámení volný pruh (--toast-zone v app.css): na počítači dole, na telefonu nahoře. Pruh roste s výškou
// zobrazených oznámení, aby je ani víc dlouhých oznámení nepřekrylo s oknem (zavírací tlačítko, tlačítka dole).
// Pruh má strop (TOAST_ZONE_MAX výšky okna prohlížeče) a při otevřeném okně jsou vidět jen dvě nejnovější oznámení (app.css),
// takže okno se kvůli oznámením nikdy nezmenší pod použitelnou výšku. Zmenšení okna posune jeho patičku: klik na clonu krátce
// po změně pruhu (SHIFT_GRACE) do místa, kde okno před posunem bylo, se proto nebere jako zavření okna – mířil na tlačítko,
// které se právě posunulo. Klik jinam na clonu okno zavírá (s dotazem u rozepsaného) jako vždy.
let toastWatch = null;
let shift = null;
const TOAST_ZONE_MAX = 0.4;
const SHIFT_GRACE = 800;
function fitToastZone(root) {
  const css = document.documentElement.style;
  const before = css.getPropertyValue('--toast-zone');
  // poloha nejvyššího okna ještě s původním pruhem (proměnná se mění až níž)
  const rect = document.querySelector('#modal-root > .overlay:last-child > .modal')?.getBoundingClientRect() ?? null;
  const height = Math.min(Math.ceil(root.getBoundingClientRect().height), Math.round(innerHeight * TOAST_ZONE_MAX));
  if (height) css.setProperty('--toast-zone', `max(var(--toast-min), calc(${height}px + 1.75rem))`);
  else css.removeProperty('--toast-zone');
  if (rect && css.getPropertyValue('--toast-zone') !== before) shift = { rect, at: performance.now() };
}
/** Mířil stisk na místo, kde okno bylo těsně před posunem kvůli oznámením? */
const aimedAtShifted = e => !!shift && performance.now() - shift.at < SHIFT_GRACE
  && e.clientX >= shift.rect.left && e.clientX <= shift.rect.right && e.clientY >= shift.rect.top && e.clientY <= shift.rect.bottom;
function watchToasts(root) {
  // hned po přidání a zavření; pozorovatel dorovná zalomení textu po změně šířky okna a oznámení odstraněná zvenku (zamčení)
  fitToastZone(root);
  if (toastWatch || typeof ResizeObserver !== 'function') return;
  toastWatch = new ResizeObserver(() => fitToastZone(root));
  toastWatch.observe(root);
}

/** toast('Uloženo', 'good', {action:{label:'Vrátit', onclick}, timeout:ms}) ; tóny info|good|warn|bad. Jen prostý text. */
export function toast(text, tone = 'info', { action, timeout, system = false } = {}) {
  const root = document.getElementById('toasts');
  if (!root || (locked() && !system)) return { close() {}, el: null };
  const t = h('div', { class: ['toast', `tone-${tone}`], role: tone === 'bad' ? 'alert' : 'status' },
    icon({ good: 'check', bad: 'alert', warn: 'alert' }[tone] ?? 'info'), h('p.toast-t', String(text)),
    action ? button(action.label, { kind: 'link', size: 'sm', onclick: async () => { close(); await action.onclick(); } }) : null,
    iconButton('x', 'Zavřít oznámení', { size: 'sm', onclick: () => close() }));
  let timer;
  const close = () => { clearTimeout(timer); t.remove(); fitToastZone(root); };
  const arm = () => { clearTimeout(timer); timer = setTimeout(close, timeout ?? (tone === 'bad' ? 12_000 : action ? 9_000 : 5_000)); };
  t.addEventListener('pointerenter', () => clearTimeout(timer));
  t.addEventListener('pointerleave', arm);
  t.addEventListener('focusin', () => clearTimeout(timer));
  t.addEventListener('focusout', arm);
  root.append(t);
  while (root.children.length > 4) root.firstElementChild.remove();
  watchToasts(root);
  arm();
  return { close, el: t };
}

// ───────────── nabídka ─────────────

/**
 * menu([{label, icon, onclick, href, danger, disabled}, null = oddělovač], {label:'Další akce', icon:'more', text}) → tlačítko s rozbalovací nabídkou.
 */
export function menu(items, { label = 'Další akce', icon: ic = 'more', text, kind = 'ghost', align = 'end' } = {}) {
  const id = uid('menu');
  const trigger = button(text ?? null, { kind, icon: ic, title: text ? null : label, iconRight: text ? 'down' : null });
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', id);
  const pop = h('div.menu-pop', { id, role: 'menu', 'aria-label': label, hidden: true, class: `align-${align}` });
  const wrap = h('div.menu', trigger, pop);
  const entries = () => [...pop.querySelectorAll('[role=menuitem]:not([disabled])')];
  const shut = (focus = true) => { pop.hidden = true; trigger.setAttribute('aria-expanded', 'false'); document.removeEventListener('pointerdown', outside, true); if (focus) trigger.focus(); };
  const outside = e => { if (!wrap.contains(e.target)) shut(false); };
  const open = () => {
    mount(pop, items.map(it => (it === null ? h('div.menu-sep', { role: 'separator' }) : it.href
      ? h('a.menu-i', { role: 'menuitem', href: it.href, class: it.danger && 'is-danger', tabIndex: -1, onclick: () => shut(false) }, it.icon && icon(it.icon), it.label)
      : h('button.menu-i', { role: 'menuitem', class: it.danger && 'is-danger', disabled: !!it.disabled, tabIndex: -1, onclick: async () => { shut(); try { await it.onclick?.(); } catch (e) { reportError(e); } } }, it.icon && icon(it.icon), it.label))));
    pop.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    entries()[0]?.focus();
  };
  trigger.addEventListener('click', () => (pop.hidden ? open() : shut()));
  pop.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); shut(); return; }
    if (e.key === 'Tab') { shut(false); return; }
    const list = entries(), i = list.indexOf(document.activeElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: list.length - 1 }[e.key];
    if (to !== undefined) { e.preventDefault(); list[(to + list.length) % list.length]?.focus(); }
  });
  return wrap;
}

// ───────────── tabulka ─────────────

const collator = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' });
const moreLabel = n => `Zobrazit ${n >= 5 ? 'dalších' : 'další'} ${n}`;
function compare(a, b) {
  const na = a === null || a === undefined || a === '', nb = b === null || b === undefined || b === '';
  if (na || nb) return na === nb ? 0 : na ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return collator.compare(String(a), String(b));
}

function cellContent(col, r) {
  if (col.render) return asNode(col.render(r));
  const v = r[col.key];
  if (v === null || v === undefined || v === '') return h('span.none', { title: NONE }, h('span', { 'aria-hidden': 'true' }, '–'), h('span.sr', NONE));
  return typeof v === 'number' ? fmt.num(v, col.digits) : String(v);
}

/**
 * table(cols, rows, {empty, onRow, href, sort:{key, dir:'asc'|'desc'}|false, limit, caption, rowKey, rowClass})
 * cols: [{key, label, num, render(row)→prvek|text, value(row)→hodnota pro řazení, sort:false, cls, primary, hideOnCard}]
 * Na úzké ploše (telefon i úzký sloupec) se řádky změní v karty „popisek: hodnota“. Vrací prvek s .update(rows).
 */
export function table(cols, rows, o = {}) {
  const { empty: none = 'Zatím tu nic není.', onRow, href, caption, limit = 0, rowClass } = o;
  const sortable = o.sort !== false;
  let order = o.sort ? { ...o.sort } : null;
  let data = rows ?? [];
  let shown = limit || Infinity;
  const primary = cols.find(c => c.primary) ?? cols[0];
  const wrap = h('div.tbl');
  const sortValue = (c, r) => (c.value ? c.value(r) : r[c.key]);

  function sorted() {
    if (!order) return data;
    const c = cols.find(x => x.key === order.key);
    if (!c) return data;
    const dir = order.dir === 'desc' ? -1 : 1;
    return data.map((r, i) => [r, i]).sort((a, b) => {
      const va = sortValue(c, a[0]), vb = sortValue(c, b[0]);
      const empty = v => v === null || v === undefined || v === '';
      // prázdné hodnoty vždy na konci, nezávisle na směru
      if (empty(va) || empty(vb)) return compare(va, vb) || a[1] - b[1];
      return compare(va, vb) * dir || a[1] - b[1];
    }).map(x => x[0]);
  }

  function header() {
    return h('thead', h('tr', cols.map(c => {
      const can = sortable && c.sort !== false && (c.key || c.value);
      const state = order?.key === c.key ? (order.dir === 'desc' ? 'descending' : 'ascending') : 'none';
      const label = can ? h('button.th-sort', { onclick: () => setSort(c.key) }, c.label, h('span.th-ar', { 'aria-hidden': 'true' }, state === 'ascending' ? '↑' : state === 'descending' ? '↓' : '')) : c.label;
      return h('th', { scope: 'col', class: [c.num && 'num', c.cls], 'aria-sort': can ? state : null }, label);
    })));
  }

  function setSort(key) {
    order = order?.key === key ? { key, dir: order.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: cols.find(c => c.key === key)?.num ? 'desc' : 'asc' };
    render();
    wrap.querySelector(`th[aria-sort]:not([aria-sort=none]) button`)?.focus();
  }

  function rowEl(r) {
    const link = href?.(r);
    const tr = h('tr', { class: [(onRow || link) && 'click', rowClass?.(r)] }, cols.map(c => {
      let content = cellContent(c, r);
      if (c === primary && (onRow || link)) content = link ? h('a.rowlink', { href: link }, content) : h('button.rowlink', { onclick: e => { e.stopPropagation(); onRow(r, e); } }, content);
      return h(c === primary ? 'th' : 'td', { scope: c === primary ? 'row' : null, class: [c.num && 'num', c.cls, c === primary && 'prim', c.hideOnCard && 'hide-card'], dataset: { label: c === primary ? null : c.label } }, content);
    }));
    if (onRow || link) {
      tr.addEventListener('click', e => {
        if (e.target.closest('a,button,input,select,textarea,label,summary')) return;
        if (getSelection()?.toString()) return;
        tr.querySelector('.rowlink')?.click();
      });
    }
    return tr;
  }

  function render() {
    if (!data.length) { mount(wrap, typeof none === 'string' ? h('p.tbl-empty', none) : none); return; }
    const all = sorted();
    const rowsShown = all.slice(0, shown);
    const sortSel = sortable ? h('label.tbl-sort', 'Řadit podle ', h('select.in', {
      onchange: e => { const [key, dir] = e.target.value.split(':'); order = key ? { key, dir } : null; render(); },
    }, h('option', { value: '' }, 'výchozího pořadí'), cols.filter(c => c.sort !== false && (c.key || c.value)).flatMap(c => [
      h('option', { value: `${c.key}:asc`, selected: order?.key === c.key && order.dir === 'asc' }, `${c.label} ↑`),
      h('option', { value: `${c.key}:desc`, selected: order?.key === c.key && order.dir === 'desc' }, `${c.label} ↓`),
    ]))) : null;
    mount(wrap,
      sortSel,
      h('div.tbl-scroll', h('table.t', caption ? h('caption.sr', caption) : null, header(), h('tbody', rowsShown.map(rowEl)))),
      all.length > rowsShown.length ? h('div.tbl-more', h('span.muted', `Zobrazeno ${rowsShown.length} z ${all.length}`),
        button(moreLabel(Math.min(limit, all.length - rowsShown.length)), { onclick: () => showMore(rowsShown.length) })) : null);
  }

  // fokus na první nově odkrytý řádek, aby čtečka ani klávesnice neztratily místo
  function showMore(from) {
    shown += limit;
    render();
    const tr = wrap.querySelectorAll('tbody tr')[from];
    if (!tr) return;
    const target = tr.querySelector('.rowlink') ?? tr.firstElementChild;
    if (!target.matches('a,button')) target.tabIndex = -1;
    target.focus();
  }

  wrap.update = next => { data = next ?? []; render(); return wrap; };
  render();
  return wrap;
}

// ───────────── formuláře ─────────────

// API formulářů z form() žije mimo prvek <form>: pole se jménem value, set, dirty… by jinak zakrylo vlastnosti formuláře
// (pojmenovaný přístup HTMLFormElement má přednost) a zápis vlastnosti by v modulu skončil TypeErrorem.
const formApis = new WeakMap();
const FORM_METHODS = ['value', 'set', 'setErrors', 'markSaved', 'submit', 'setOptions'];
// pole s těmito jmény by zakryla vlastnosti <form>, na které sahá jádro i prohlížeč: form() je odmítne hned srozumitelnou chybou
const RESERVED = new Set(['append', 'prepend', 'addEventListener', 'removeEventListener', 'requestSubmit', 'querySelector', 'querySelectorAll', 'closest', 'contains', 'isConnected', 'classList', 'dataset', 'elements']);
const nativeElements = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements').get;

/**
 * API formuláře z form(): {el, value(), set(v), setErrors(e), markSaved(), submit(), setOptions(jméno, volby), dirty}; jiný prvek → null.
 * Potřeba jen u polí pojmenovaných jako metoda (value, set, dirty…): ta na prvku <form> chybí, protože je zakrývá pole.
 */
export const formApi = el => formApis.get(el) ?? null;

/** Volby select/radio/tags a návrhy (datalist): text, nebo {value, label}. */
function optionsOf(list) {
  return (Array.isArray(list) ? list : []).filter(o => o !== null && o !== undefined).map(o => (typeof o === 'object' ? o : { value: o, label: o }));
}
const listOf = (src, values) => (typeof src === 'function' ? src(values ?? {}) : src) ?? [];
const SUGGEST = new Set([undefined, 'text', 'search', 'email', 'url', 'tel', 'number']);

function makeControl(f, initial, onInput) {
  const id = uid(`f-${f.name}`);
  const common = { id, name: f.name, required: !!f.required, disabled: !!f.disabled, 'aria-describedby': f.help ? `${id}-h` : null, autocomplete: f.autocomplete ?? 'off' };
  let input, get, set, setOptions = null, after = null, dyn = null;
  // návrhy u textového pole: uživatel smí napsat i cokoli jiného
  const datalist = () => {
    const dl = h('datalist', { id: `${id}-dl` });
    after = dl;
    setOptions = list => mount(dl, optionsOf(list).map(o => h('option', { value: o.value }, String(o.label) !== String(o.value) ? o.label : null)));
    return dl.id;
  };
  const suggest = f.suggest && SUGGEST.has(f.type) ? datalist() : null;
  switch (f.type) {
    case 'textarea':
      input = h('textarea.in', { ...common, rows: f.rows ?? 4, placeholder: f.placeholder, maxLength: f.maxLength });
      get = () => input.value.replace(/\s+$/, '');
      set = v => { input.value = v ?? ''; };
      break;
    case 'number':
      input = h('input.in', { ...common, type: 'text', inputmode: 'decimal', placeholder: f.placeholder, list: suggest });
      get = () => parseNum(input.value);
      set = v => { input.value = v === null || v === undefined ? '' : String(v).replace('.', ','); };
      break;
    case 'money': {
      const amount = h('input.in', { ...common, type: 'text', inputmode: 'decimal', placeholder: f.placeholder ?? '0,00' });
      const curName = f.currency ?? 'currency';
      const currencies = f.currencies ?? ['CZK', 'EUR', 'USD'];
      const cur = h('select.in.cur', { 'aria-label': 'Měna', name: curName }, currencies.map(c => h('option', { value: c }, c)));
      input = h('div.money', amount, cur);
      input.focusTarget = amount;
      get = () => { const n = parseNum(amount.value); return { [f.name]: n === null ? null : Math.round(n * 100) / 100, [curName]: cur.value }; };
      set = (v, all) => { amount.value = v === null || v === undefined ? '' : fmt.num(v, 2).replace(/\s/g, ''); cur.value = all?.[curName] ?? currencies[0]; };
      input.multi = true;
      break;
    }
    case 'date': case 'time': case 'email': case 'url': case 'tel': case 'password': case 'search':
      input = h('input.in', { ...common, type: f.type, placeholder: f.placeholder, min: f.min, max: f.max, maxLength: f.maxLength, inputmode: f.inputmode, autocomplete: f.autocomplete ?? (f.type === 'password' ? 'current-password' : 'off'), spellcheck: f.type === 'password' ? 'false' : null, list: suggest });
      get = () => (f.type === 'password' ? input.value : input.value.trim());
      set = v => { input.value = v ?? ''; };
      break;
    case 'select': {
      input = h('select.in', common);
      const blank = !(f.required && f.placeholder === undefined);
      // nové volby nechají vybranou hodnotu, pokud v nich pořád je
      setOptions = list => {
        const cur = input.value;
        mount(input, blank ? h('option', { value: '' }, f.placeholder ?? '—') : null, optionsOf(list).map(o => h('option', { value: o.value }, o.label)));
        if ([...input.options].some(o => o.value === cur)) input.value = cur;
      };
      setOptions(listOf(f.options, initial));
      if (typeof f.options === 'function') dyn = f.options;
      get = () => input.value;
      set = v => { input.value = v ?? ''; };
      break;
    }
    case 'radio': {
      const opts = optionsOf(listOf(f.options, initial));
      input = h('div.radios', { role: 'radiogroup', 'aria-describedby': common['aria-describedby'], 'aria-labelledby': `${id}-l` }, opts.map((o, i) => h('label.radio', h('input', { type: 'radio', name: id, value: o.value, id: i === 0 ? id : null }), h('span', o.label))));
      get = () => input.querySelector('input:checked')?.value ?? '';
      set = v => { for (const r of input.querySelectorAll('input')) r.checked = r.value === v; };
      break;
    }
    case 'check':
      input = h('input', { ...common, type: 'checkbox', required: false });
      get = () => input.checked;
      set = v => { input.checked = !!v; };
      break;
    case 'tags': {
      let tags = [];
      const chipsBox = h('span.tags-l');
      const dl = f.options ? datalist() : null;
      const text = h('input.in.tags-in', { id, type: 'text', placeholder: f.placeholder ?? 'Napište a stiskněte Enter', list: dl, 'aria-describedby': common['aria-describedby'] });
      const draw = () => mount(chipsBox, tags.map(t => h('span.tag', t, h('button.tag-x', { 'aria-label': `Odebrat ${t}`, onclick: () => { tags = tags.filter(x => x !== t); draw(); onInput(); } }, '×'))));
      const add = () => { const t = text.value.trim().replace(/,$/, ''); text.value = ''; if (t && !tags.includes(t)) { tags.push(t); draw(); onInput(); } };
      text.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); }
        if (e.key === 'Backspace' && !text.value && tags.length) { tags.pop(); draw(); onInput(); }
      });
      text.addEventListener('blur', add);
      input = h('div.tags', chipsBox, text);
      input.focusTarget = text;
      // rozepsaný štítek se zapíše až Enterem, čárkou, opuštěním pole nebo odesláním; průběžné čtení ho jen započítá
      get = commit => {
        if (commit) { if (text.value.trim()) add(); return [...tags]; }
        const pending = text.value.trim().replace(/,$/, '');
        return pending && !tags.includes(pending) ? [...tags, pending] : [...tags];
      };
      set = v => { tags = Array.isArray(v) ? [...v] : []; draw(); };
      if (dl) { setOptions(listOf(f.options, initial)); if (typeof f.options === 'function') dyn = f.options; }
      break;
    }
    case 'file': {
      let files = [];
      const drop = fileDrop({ accept: f.accept, multiple: !!f.multiple, label: f.placeholder, comp: f.comp ?? 'private', onUploaded: list => { files = f.multiple ? [...files, ...list] : list.slice(-1); onInput(); } });
      input = h('div.filefield', drop);
      input.focusTarget = drop.querySelector('button');
      get = () => (f.multiple ? files : files[0] ?? null);
      set = v => { files = Array.isArray(v) ? v : v ? [v] : []; };
      break;
    }
    default:
      input = h('input.in', { ...common, type: 'text', placeholder: f.placeholder, maxLength: f.maxLength, inputmode: f.inputmode, pattern: f.pattern, list: suggest });
      get = () => input.value.trim();
      set = v => { input.value = v ?? ''; };
  }
  if (suggest) {
    setOptions(listOf(f.suggest, initial));
    if (typeof f.suggest === 'function') dyn = f.suggest;
  }
  input.addEventListener('input', onInput);
  input.addEventListener('change', onInput);
  return { id, input, get, set, after, setOptions, dyn };
}

/**
 * form(fields, value, {submit:'Uložit', onSubmit: async (value, form, api) => …, cancel:'Zrušit', onCancel, onChange(value, form, api), layout:'stack'|'grid', danger, success:'Uloženo', onConflict, extra})
 * field: {name, label, type:'text|textarea|number|date|time|select|radio|check|tags|money|file|password|email|url|tel|search', required, options, suggest, help, placeholder,
 *         min, max, maxLength, rows, autocomplete, inputmode, currency, currencies, accept, multiple, comp, full, disabled, empty, when(value)→bool}
 *   nebo {type:'section', label, help} pro nadpis skupiny.
 *   options: pole, nebo funkce (hodnoty formuláře) → pole – volby se přepočítají při každé změně (select, tags).
 *   suggest: návrhy u textového pole (datalist), pole nebo funkce jako u options.
 * Prázdné pole dává null (nebo field.empty), číslo číslo, datum 'RRRR-MM-DD', check true/false, tags pole textů, money {name: číslo, currency: 'CZK'}.
 * Chyba z API s `field` se ukáže u pole; ostatní nahoře. Vrácený <form> má .value(), .set(value), .setErrors({pole: text}), .dirty, .markSaved(), .submit(), .setOptions(jméno, volby)
 * – kromě jmen, která zakrývá stejnojmenné pole; celé API vždy vrací formApi(form) a dostává ho onSubmit/onChange jako třetí argument.
 */
export function form(fields, value = {}, o = {}) {
  const { submit = 'Uložit', onSubmit, cancel, onCancel, onChange, layout = 'stack', danger, success, onConflict, extra, id, submitIcon } = o;
  for (const f of fields) {
    if (f?.name && RESERVED.has(f.name)) throw new TypeError(`form(): pole „${f.name}“ by zakrylo vlastnost prvku <form>, kterou potřebuje jádro. Pojmenujte ho jinak.`);
  }
  const controls = [];
  const state = { dirty: false };
  const top = h('div.form-err', { hidden: true, tabIndex: -1, role: 'alert' });
  const el = h('form', { class: ['form', `form-${layout}`], id, noValidate: true, autocomplete: 'off' });
  let initial = '';
  const snapshot = () => JSON.stringify(collect(false));

  // volby a návrhy zadané funkcí podle aktuálních hodnot; přestaví se jen při skutečné změně
  function refreshOptions() {
    for (const c of controls) {
      if (!c.dyn) continue;
      const list = c.dyn(collect(false));
      const sig = JSON.stringify(list ?? null);
      if (sig !== c.sig) { c.sig = sig; c.setOptions(list ?? []); }
    }
  }
  const visibility = () => { const v = collect(false); for (const c of controls) if (c.f.when) c.wrap.hidden = !c.f.when(v); };

  const changed = () => {
    refreshOptions();
    state.dirty = snapshot() !== initial;
    visibility();
    onChange?.(collect(false), el, api);
  };

  for (const f of fields) {
    if (f.type === 'section') { el.append(h('div.form-sec', h('h3', f.label), f.help ? h('p.help', f.help) : null)); continue; }
    if (f.type === 'info') { el.append(h('div.form-info', asNode(f.text ?? f.label))); continue; }
    const c = makeControl(f, value, changed);
    const msg = h('p.field-err', { id: `${c.id}-e`, hidden: true });
    const help = f.help ? h('p.help', { id: `${c.id}-h` }, asNode(f.help)) : null;
    const req = f.required ? h('span.req', { 'aria-hidden': 'true' }, ' *') : null;
    const wrap = f.type === 'check'
      ? h('div', { class: ['field', 'field-check', f.full && 'full'], dataset: { name: f.name } }, h('label.chk', { for: c.id }, c.input, h('span', f.label)), help, msg)
      : h('div', { class: ['field', f.full && 'full', `field-${f.type ?? 'text'}`], dataset: { name: f.name } },
        h('label.field-l', { for: f.type === 'radio' ? null : c.input.focusTarget?.id || c.id, id: `${c.id}-l` }, f.label, req, f.unit ? h('span.unit', ` (${f.unit})`) : null),
        c.input, c.after, help, msg);
    c.f = f; c.wrap = wrap; c.msg = msg;
    if (c.dyn) c.sig = JSON.stringify(listOf(c.dyn, value) ?? null);
    controls.push(c);
    el.append(wrap);
  }

  function collect(forSubmit) {
    const out = {};
    for (const c of controls) {
      if (forSubmit && c.f.when && c.wrap.hidden) continue;
      const v = c.get(forSubmit);
      if (c.input.multi) Object.assign(out, v);
      else out[c.f.name] = v === '' || (Array.isArray(v) && !v.length && c.f.type !== 'tags') ? (c.f.empty !== undefined ? c.f.empty : null) : v;
    }
    return out;
  }

  function showError(c, text) {
    c.msg.textContent = text ?? '';
    c.msg.hidden = !text;
    c.wrap.classList.toggle('has-err', !!text);
    const target = c.input.focusTarget ?? c.input;
    if (text) { target.setAttribute('aria-invalid', 'true'); target.setAttribute('aria-errormessage', c.msg.id); } else { target.removeAttribute('aria-invalid'); target.removeAttribute('aria-errormessage'); }
  }

  function validate(v) {
    let bad = 0;
    for (const c of controls) {
      if (c.wrap.hidden) { showError(c, null); continue; }
      const x = v[c.f.name], raw = (c.input.focusTarget ?? c.input).value;
      let err = null;
      if (c.f.required && (x === null || x === undefined || x === '' || x === false && c.f.type === 'check' || (Array.isArray(x) && !x.length))) err = c.f.type === 'check' ? 'Toto je potřeba potvrdit.' : 'Vyplňte prosím toto pole.';
      else if ((c.f.type === 'number' || c.f.type === 'money') && raw?.trim() && x === null) err = 'Zadejte číslo, například 1 234,50.';
      else if (typeof x === 'number' && c.f.min !== undefined && x < c.f.min) err = `Nejmenší možná hodnota je ${fmt.num(c.f.min)}.`;
      else if (typeof x === 'number' && c.f.max !== undefined && x > c.f.max) err = `Největší možná hodnota je ${fmt.num(c.f.max)}.`;
      else if (c.f.type === 'date' && raw && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) err = 'Zadejte datum.';
      showError(c, err);
      if (err) bad++;
    }
    return bad;
  }

  /** Chyby z API: přesné jméno pole, pak poslední část cesty („notify.ntfy.url“), jinak nahoru. */
  function setErrors(errs) {
    const rest = [];
    for (const c of controls) showError(c, null);
    for (const [name, text] of Object.entries(errs ?? {})) {
      const c = controls.find(x => x.f.name === name) ?? controls.find(x => x.f.name === name.split(/[.[\]]/).filter(Boolean).pop()) ?? controls.find(x => name.startsWith(`${x.f.name}.`) || name.startsWith(`${x.f.name}[`));
      if (c && !c.wrap.hidden) showError(c, text); else rest.push(text);
    }
    const firstBad = controls.find(c => c.wrap.classList.contains('has-err'));
    setTop(rest.length ? rest.join(' ') : null);
    if (firstBad) (firstBad.input.focusTarget ?? firstBad.input).focus?.();
    else if (rest.length) top.focus();
  }

  function setTop(text, action) {
    mount(top, text ? [icon('alert'), h('span', text), action ?? null] : []);
    top.hidden = !text;
  }

  const api = {
    el,
    value: () => collect(true),
    set: (v = {}) => {
      for (const c of controls) c.set(v[c.f.name], v);
      // volby závislé na ostatních polích podle nových hodnot, pak znovu hodnota, která v původních volbách nebyla
      refreshOptions();
      for (const c of controls) if (c.dyn) c.set(v[c.f.name], v);
      for (const c of controls) showError(c, null);
      setTop(null);
      initial = snapshot();
      state.dirty = false;
      visibility();
      return el;
    },
    setErrors,
    markSaved: () => { initial = snapshot(); state.dirty = false; },
    submit: () => el.requestSubmit(),
    /** Nové volby selectu (tags) nebo návrhy textového pole, např. po načtení ze serveru. */
    setOptions: (name, list) => {
      const c = controls.find(x => x.f.name === name);
      if (!c?.setOptions) throw new TypeError(`form.setOptions: pole „${name}“ nemá volby ani návrhy`);
      c.sig = JSON.stringify(list ?? null);
      c.setOptions(list ?? []);
      state.dirty = snapshot() !== initial;
      visibility();
    },
    get dirty() { return state.dirty; },
    set dirty(v) { state.dirty = !!v; },
  };
  formApis.set(el, api);

  const submitBtn = onSubmit ? button(submit, { kind: danger ? 'danger' : 'primary', type: 'submit', icon: submitIcon }) : null;
  const cancelBtn = cancel || onCancel ? button(typeof cancel === 'string' ? cancel : 'Zrušit', { onclick: async () => { if (await confirmDiscard(el)) { state.dirty = false; onCancel?.(); } } }) : null;

  el.addEventListener('submit', async e => {
    e.preventDefault();
    if (!onSubmit || submitBtn.classList.contains('is-busy')) return;
    const v = collect(true);
    const bad = validate(v);
    if (bad) {
      setTop(bad === 1 ? 'Jedno pole potřebuje opravit.' : bad < 5 ? `${bad} pole potřebují opravit.` : `${bad} polí potřebuje opravit.`);
      const first = controls.find(c => c.wrap.classList.contains('has-err'));
      (first.input.focusTarget ?? first.input).focus?.();
      return;
    }
    setTop(null);
    submitBtn.setBusy(true);
    try {
      await onSubmit(v, el, api);
      api.markSaved();
      if (success) toast(success, 'good');
    } catch (err) {
      if (isQuiet(err)) return;
      if (err instanceof ConflictError) {
        setTop('Záznam se mezitím změnil v jiném okně nebo zařízení. Vaše úpravy zatím nejsou uložené.', button('Načíst aktuální verzi', {
          size: 'sm', onclick: async () => {
            if (!(await ask('Načíst aktuální verzi?', 'Vaše neuložené úpravy se zahodí. Pokud je chcete zachovat, nejdřív si je zkopírujte.', { ok: 'Načíst', danger: true }))) return;
            state.dirty = false;
            if (onConflict) await onConflict(); else window.dispatchEvent(new CustomEvent('moje:refresh'));
          },
        }));
        top.focus();
      } else if (err?.field) setErrors({ [err.field]: err.message });
      else { if (err?.name !== 'ApiError') console.error(err); setTop(errorText(err)); top.focus(); }
    } finally { if (submitBtn.isConnected) submitBtn.setBusy(false); }
  });

  el.prepend(top);
  if (extra) el.append(h('div.form-extra', extra));
  if (submitBtn || cancelBtn) el.append(h('div.form-actions', submitBtn, cancelBtn));
  // zpětná kompatibilita: metody i přímo na <form>, pokud je nezakrývá stejnojmenné pole
  const named = nativeElements.call(el);
  for (const k of FORM_METHODS) if (!named.namedItem(k)) el[k] = api[k];
  if (!named.namedItem('dirty')) Object.defineProperty(el, 'dirty', { configurable: true, enumerable: true, get: () => state.dirty, set: v => { state.dirty = !!v; } });
  api.set(value);
  return el;
}

/** Varování prohlížeče před zavřením karty s rozepsaným formulářem. */
window.addEventListener('beforeunload', e => {
  if (!locked() && hasUnsaved(document)) { e.preventDefault(); e.returnValue = ''; }
});

// ───────────── soubory ─────────────

/**
 * fileDrop({accept, multiple, label, hint, camera:'auto'|true|false, voice:'auto'|true|false, onFiles(files), comp:'private'|'ops', onUploaded(results)})
 * Bez `comp` předá vybrané soubory v onFiles. S `comp` je rovnou nahraje (s průběhem a chybami u souborů) a zavolá onUploaded([{blobId, name, size, mime, sha256}]).
 * Na telefonu přidá „Vyfotit“ (accept obsahuje obrázky) a „Nahrát hlas“ (accept obsahuje zvuk): pole s capture, funguje i bez HTTPS.
 */
export function fileDrop(o = {}) {
  const { accept, multiple = true, label = multiple ? 'Přetáhněte sem soubory' : 'Přetáhněte sem soubor', hint, camera = 'auto', voice = 'auto', onFiles, comp, onUploaded, signal } = o;
  const pick = h('input.sr', { type: 'file', accept, multiple, tabIndex: -1, 'aria-hidden': 'true' });
  const cam = h('input.sr', { type: 'file', accept: 'image/*', capture: 'environment', tabIndex: -1, 'aria-hidden': 'true' });
  const mic = h('input.sr', { type: 'file', accept: 'audio/*', capture: 'user', tabIndex: -1, 'aria-hidden': 'true' });
  const status = h('ul.files');
  const wantCamera = camera === true || (camera === 'auto' && coarse() && (!accept || /image/.test(accept)));
  const wantVoice = voice === true || (voice === 'auto' && coarse() && /audio/.test(accept ?? ''));
  const zone = h('div.drop',
    icon('upload'),
    h('p.drop-t', coarse() ? (multiple ? 'Vyberte soubory' : 'Vyberte soubor') : label),
    hint ? h('p.drop-h', hint) : null,
    h('div.drop-a', button(multiple ? 'Vybrat soubory' : 'Vybrat soubor', { icon: 'dokumenty', onclick: () => pick.click() }), wantCamera ? button('Vyfotit', { icon: 'camera', onclick: () => cam.click() }) : null, wantVoice ? button('Nahrát hlas', { icon: 'mic', onclick: () => mic.click() }) : null),
    pick, cam, mic);
  const el = h('div.filedrop', zone, status);

  async function take(list) {
    const files = [...list].slice(0, multiple ? undefined : 1);
    if (!files.length) return;
    if (!comp) { onFiles?.(files); return; }
    const done = [];
    for (const f of files) {
      const bar = progress(0, { label: `Nahrávání ${f.name}` });
      const line = h('li.file', h('span.file-n', f.name), h('span.file-s', fmt.bytes(f.size)), bar);
      status.append(line);
      try {
        const r = await api.upload(f, { comp, signal, onProgress: p => bar.set(p) });
        done.push(r);
        bar.replaceWith(h('span.file-ok', icon('check'), 'nahráno'));
      } catch (e) {
        if (isQuiet(e)) return;
        bar.replaceWith(h('span.file-bad', icon('alert'), errorText(e)));
        line.classList.add('is-bad');
      }
    }
    if (done.length) onUploaded?.(done);
  }
  for (const input of [pick, cam, mic]) input.addEventListener('change', () => { take(input.files); input.value = ''; });
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('is-over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('is-over'));
  zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('is-over'); take(e.dataTransfer.files); });
  el.reset = () => clear(status);
  return el;
}

// ───────────── kopírování ─────────────

/**
 * Zkopíruje text do schránky; funguje i na adrese http:// (bez zabezpečeného kontextu) přes skryté pole.
 * Volejte přímo v obsluze kliknutí a text mějte načtený předem. → Promise<boolean>
 */
export async function copyText(text) {
  const t = String(text ?? '');
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(t); return true; } catch { /* zkusí se náhradní cesta */ }
  }
  const host = document.querySelector('#modal-root .modal') ?? document.body;
  const before = document.activeElement;
  const ta = h('textarea.copy-buf', { readOnly: true, 'aria-hidden': 'true', tabIndex: -1 });
  ta.value = t;
  host.append(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  ta.setSelectionRange(0, t.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  before?.focus?.({ preventScroll: true });
  return ok;
}

/** Tlačítko Kopírovat; text může být funkce. Když schránka selže, ukáže text označený k ručnímu zkopírování. */
export function copyButton(text, { label = 'Kopírovat', done = 'Zkopírováno', kind = 'plain', size } = {}) {
  const b = button(label, { icon: 'copy', kind, size });
  b.addEventListener('click', async () => {
    const t = typeof text === 'function' ? text() : text;
    if (await copyText(t)) {
      b.querySelector('.btn-l').textContent = done;
      announce(done);
      setTimeout(() => { if (b.isConnected) b.querySelector('.btn-l').textContent = label; }, 2000);
      return;
    }
    const area = h('textarea.in.mono', { readOnly: true, rows: Math.min(8, t.split('\n').length + 1) });
    area.value = t;
    const m = modal('Zkopírujte ručně', [h('p', 'Prohlížeč kopírování nedovolil. Text je označený, zkopírujte ho klávesami Ctrl+C (na telefonu podržením prstu).'), area], { size: 'narrow', actions: [button('Hotovo', { kind: 'primary', onclick: () => m.close() })] });
    requestAnimationFrame(() => { area.focus(); area.select(); });
  });
  return b;
}

// ───────────── dlouhý text ─────────────

const FILL = /\[doplnit[^\]]*\]/gi;

/** patterns: [{p: text|RegExp, cls}] → text s prvky <mark>; překryvy vyhrává dřívější výskyt. */
function marked(text, patterns) {
  const hits = [];
  for (const { p, cls } of patterns) {
    if (!p) continue;
    const re = p instanceof RegExp ? new RegExp(p.source, p.flags.includes('g') ? p.flags : `${p.flags}g`) : new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    for (const m of text.matchAll(re)) if (m[0]) hits.push([m.index, m.index + m[0].length, cls]);
  }
  hits.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  const parts = [];
  let at = 0;
  for (const [from, to, cls] of hits) {
    if (from < at) continue;
    if (from > at) parts.push(text.slice(at, from));
    parts.push(h('mark', { class: cls }, text.slice(from, to)));
    at = to;
  }
  parts.push(text.slice(at));
  return parts;
}

/**
 * reader(text, {title, meta, highlight:[text|RegExp], find:true, pages:[{n, text}], label, headingLevel:3})
 * Klidné čtení dlouhého textu (lékařská zpráva, e-mail): šířka řádku do 70 znaků, odstavce, citace „>“ odsazené, [doplnit …] zvýrazněné.
 * Vrací prvek s .highlight(text) – zvýrazní a posune na první výskyt (pro odkaz z návrhu na zdroj).
 */
export function reader(text, o = {}) {
  const { title, meta, highlight = [], find = false, pages, label, headingLevel = 3 } = o;
  const level = Math.min(6, Math.max(2, headingLevel));
  const body = h('div.reader-b');
  let extra = [];
  let query = '';

  function paragraphs(src) {
    const out = [];
    for (const block of String(src ?? '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
      if (!block.trim()) continue;
      const lines = block.split('\n');
      const quote = lines.every(l => /^\s*>/.test(l));
      const content = quote ? lines.map(l => l.replace(/^\s*>\s?/, '')).join('\n') : block;
      const pats = [{ p: query, cls: 'find' }, ...[...highlight, ...extra].map(p => ({ p, cls: 'hl' })), { p: FILL, cls: 'fill' }];
      out.push(h(quote ? 'blockquote' : 'p', marked(content, pats)));
    }
    return out.length ? out : [h('p.muted', 'Text je prázdný.')];
  }

  function draw() {
    if (pages?.length) mount(body, pages.map(p => h('section.reader-page', { 'aria-label': `Strana ${p.n}` }, h(`h${Math.min(6, level + 1)}.reader-pn`, `Strana ${p.n}`), paragraphs(p.text))));
    else mount(body, paragraphs(text));
  }

  let count = null, findBox = null;
  if (find) {
    count = h('span.find-n', { 'aria-live': 'polite' });
    let pos = -1;
    const input = h('input.in', { type: 'search', placeholder: 'Hledat v textu', 'aria-label': 'Hledat v textu' });
    const go = dir => {
      const ms = [...body.querySelectorAll('mark.find')];
      if (!ms.length) return;
      ms[pos]?.classList.remove('is-cur');
      pos = (pos + dir + ms.length) % ms.length;
      ms[pos].classList.add('is-cur');
      ms[pos].scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      count.textContent = `${pos + 1} z ${ms.length}`;
    };
    input.addEventListener('input', () => {
      query = input.value.trim();
      pos = -1;
      draw();
      const n = body.querySelectorAll('mark.find').length;
      count.textContent = query ? (n ? `${n} ${n === 1 ? 'výskyt' : n < 5 ? 'výskyty' : 'výskytů'}` : 'nenalezeno') : '';
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1); } });
    findBox = h('div.find', input, iconButton('up', 'Předchozí výskyt', { size: 'sm', onclick: () => go(-1) }), iconButton('down', 'Další výskyt', { size: 'sm', onclick: () => go(1) }), count);
  }

  const el = h('article.reader', { 'aria-label': label ?? title },
    title || meta ? h('header.reader-h', title ? h(`h${level}.reader-t`, title) : null, meta ? h('p.reader-m', asNode(meta)) : null) : null,
    findBox, body);
  el.highlight = t => {
    extra = t ? [t] : [];
    draw();
    const m = body.querySelector('mark.hl');
    m?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    return !!m;
  };
  draw();
  return el;
}

// ───────────── tisk ─────────────

/**
 * sheet({format:'a4'|'card', title, meta, foot, headingLevel:3}, ...obsah) → list papíru: na obrazovce náhled, při tisku stránka A4.
 * format:'card' = karta 85,6 × 54 mm do peněženky; dvě karty za sebou se vytisknou vedle sebe jako líc a rub k přeložení.
 * headingLevel: úroveň nadpisu listu v osnově stránky (pod nadpisem karty h2 je to h3); nadpisy uvnitř listu o úroveň níž.
 */
export function sheet({ format = 'a4', title, meta, foot, headingLevel = 3 } = {}, ...body) {
  return h('div', { class: ['sheet', `sheet-${format}`] },
    title ? h('header.sheet-h', h(`h${Math.min(6, Math.max(1, headingLevel))}.sheet-t`, title), meta ? h('p', asNode(meta)) : null) : null,
    h('div.sheet-b', body), foot ? h('footer.sheet-f', asNode(foot)) : null);
}

let printTimer;
/** Vytiskne listy (prvky ze sheet()). Obsah se po tisku z dokumentu odstraní, při zamčení okamžitě. */
export function printSheets(...sheets) {
  const root = document.getElementById('print-root');
  clearTimeout(printTimer);
  const cards = sheets.flat().filter(s => s.classList.contains('sheet-card'));
  const others = sheets.flat().filter(s => !s.classList.contains('sheet-card'));
  mount(root, others.map(s => s.cloneNode(true)), cards.length ? [h('div.card-pair', cards.map(s => s.cloneNode(true))), h('p.cut', cards.length > 1 ? 'Vystřihněte podél přerušované čáry a přeložte uprostřed.' : 'Vystřihněte podél přerušované čáry.')] : null);
  document.documentElement.classList.add('is-printing');
  const done = () => { document.documentElement.classList.remove('is-printing'); printTimer = setTimeout(() => clear(root), 60_000); };
  window.addEventListener('afterprint', done, { once: true });
  window.print();
}

export const clearPrint = () => { clearTimeout(printTimer); clear(document.getElementById('print-root')); document.documentElement.classList.remove('is-printing'); };

// ───────────── vyhledávací pole a drobnosti ─────────────

/** Pole pro filtrování seznamu na stránce: searchField({placeholder, onInput(text), delay}). */
export function searchField({ placeholder = 'Hledat', onInput, delay = 150, label } = {}) {
  let t;
  const input = h('input.in', { type: 'search', placeholder, 'aria-label': label ?? placeholder, enterkeyhint: 'search' });
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => onInput?.(input.value.trim()), delay); });
  return h('div.searchf', icon('search'), input);
}

/** Popisek s textem pro čtečky navíc: sr('Stav: ') */
export const sr = text => h('span.sr', text);

/** Odkaz na cizí web: nová karta bez předání adresy. Dlouhá adresa bez mezer se zalomí kdekoli (span uvnitř). */
export const extLink = (text, href) => h('a.ext', { href, target: '_blank', rel: 'noopener noreferrer' }, h('span', text), icon('external'));

/**
 * Sbalitelný blok: collapse('Jak to funguje', obsah, {open, onToggle(open), id}) → <details class="collapse">.
 * Shrnutí má dotykový cíl aspoň 40 px a šipku, která se při rozbalení otočí.
 */
export function collapse(label, content, { open = false, onToggle, id } = {}) {
  const el = h('details.collapse', { id, open: !!open }, h('summary', icon('down'), h('span', label)), h('div.collapse-b', asNode(content)));
  if (onToggle) el.addEventListener('toggle', () => onToggle(el.open));
  return el;
}

/** Barvy kalendáře (třídy .cal-<tón> v app.css, nastavují --cal). */
export const CAL_TONES = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'amber', 'accent', 'good', 'bad', 'ai', 'muted'];
/** Třída barvy kalendáře z omezené sady; neznámá hodnota (třeba z dat serveru) dá 'cal-c1'. */
export const calClass = tone => `cal-${CAL_TONES.includes(tone) ? tone : 'c1'}`;

export { h, svg, mount, clear, icon, uid };
