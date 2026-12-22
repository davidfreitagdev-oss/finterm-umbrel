// Stavba stránky bez HTML řetězců: cizí text se do stránky dostane vždy jen jako textový uzel.

const SVG_NS = 'http://www.w3.org/2000/svg';
const FORBIDDEN = new Set(['innerHTML', 'outerHTML', 'srcdoc', 'insertAdjacentHTML']);
// tyto údaje mají smysl jako vlastnost prvku, ne jako atribut
const PROPS = new Set(['value', 'checked', 'disabled', 'selected', 'indeterminate', 'readOnly', 'multiple', 'hidden', 'inert', 'open', 'required', 'tabIndex', 'textContent', 'htmlFor', 'className', 'type', 'noValidate']);
const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'data']);
const SAFE_URL = /^(?:https?:|mailto:|tel:|blob:|#|\?|\/|\.{0,2}\/|[A-Za-z0-9._~-]+(?:[/?#]|$))/i;
// Řídicí znaky směru psaní z cizího textu (předmět e-mailu, název přílohy) by obrátily zobrazení: U+202E a „fdp.exe“ se ukáže jako „exe.pdf“.
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
/** Text bez řídicích znaků směru (U+202A–202E, U+2066–2069); h() je odstraňuje sám. */
export const plainText = v => String(v).replace(BIDI, '');

/** Odkaz z cizích dat (e-mail, dokument) nesmí spustit skript. */
export function safeUrl(value) {
  const s = String(value).replace(/[\x00-\x20\x7f]/g, '');
  if (/^data:image\/(?:png|jpeg|webp|gif);/i.test(s)) return s;
  return SAFE_URL.test(s) && !/^(?:javascript|vbscript|data|file):/i.test(s) ? String(value).trim() : '#';
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.append(c);
    else if (typeof c === 'object' && typeof c[Symbol.iterator] === 'function') append(el, [...c]);
    else el.append(document.createTextNode(plainText(c)));
  }
}

function apply(el, props, isSvg) {
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (FORBIDDEN.has(key)) throw new TypeError(`h(): ${key} je zakázané`);
    if (key === 'style') {
      if (typeof value !== 'object') throw new TypeError('h(): style musí být objekt');
      // jen proměnné CSS (ROZHRANI kap. 1.1): běžné vlastnosti patří do tříd v app.css; chyba se ukáže hned při vývoji
      for (const name of Object.keys(value)) if (!name.startsWith('--')) throw new TypeError(`h(): style smí nastavit jen proměnné CSS (--…), ne ${name}`);
      for (const [name, v] of Object.entries(value)) if (v !== null && v !== undefined && v !== false) el.style.setProperty(name, String(v));
    } else if (key === 'dataset') {
      for (const [name, v] of Object.entries(value)) if (v !== null && v !== undefined && v !== false) el.dataset[name] = String(v);
    } else if (key === 'class') {
      const names = (Array.isArray(value) ? value : String(value).split(/\s+/)).filter(Boolean);
      el.classList.add(...names);
    } else if (key.startsWith('on')) {
      if (typeof value !== 'function') { if (value !== false) throw new TypeError(`h(): ${key} musí být funkce`); continue; }
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'ref') value(el);
    else if (URL_ATTRS.has(key)) el.setAttribute(key, safeUrl(value));
    else if (!isSvg && PROPS.has(key)) el[key] = value;
    else if (value === false && !key.startsWith('aria-')) el.removeAttribute(key);
    else el.setAttribute(key, value === true && !key.startsWith('aria-') ? '' : plainText(value));
  }
}

const plainProps = v => v !== null && typeof v === 'object' && !(v instanceof Node) && !Array.isArray(v) && typeof v[Symbol.iterator] !== 'function';

/**
 * h('div.card#id', {onclick, title, dataset:{}, style:{'--w':'40%'}}, ...children)
 * Druhý argument smí chybět. null, undefined a false mezi dětmi se vynechají, pole se rozbalí, zbytek je text.
 */
export function h(selector, props, ...children) {
  const [, tag, rest] = /^([a-z][a-z0-9-]*)?(.*)$/i.exec(selector);
  const el = document.createElement(tag || 'div');
  for (const part of rest.match(/[.#][^.#]+/g) ?? []) {
    if (part[0] === '.') el.classList.add(part.slice(1)); else el.id = part.slice(1);
  }
  if (plainProps(props)) apply(el, props, false); else children.unshift(props);
  if (el.tagName === 'BUTTON' && !el.hasAttribute('type')) el.type = 'button';
  append(el, children);
  return el;
}

/** Totéž pro SVG: svg('path', {d:'…'}). */
export function svg(tag, props, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  if (plainProps(props)) apply(el, props, true); else children.unshift(props);
  append(el, children);
  return el;
}

export function clear(el) {
  el.replaceChildren();
  return el;
}

/** Nahradí obsah prvku. */
export function mount(el, ...children) {
  const box = document.createDocumentFragment();
  append(box, children);
  el.replaceChildren(box);
  return el;
}

let counter = 0;
/** Jedinečné id pro vazby label/aria. */
export const uid = (prefix = 'u') => `${prefix}-${++counter}`;

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';
export const focusable = root => [...root.querySelectorAll(FOCUSABLE)].filter(el => !el.closest('[hidden],[inert]') && el.getClientRects().length > 0);
