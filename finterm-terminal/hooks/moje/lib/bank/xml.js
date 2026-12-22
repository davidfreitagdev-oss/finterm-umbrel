// Malý čtenář XML pro výpisy (camt.053, MONETA, XLSX). Bez jmenných prostorů, bez DOCTYPE a vlastních entit
// (XXE a exponenciální entity), s limitem hloubky a počtu prvků.
import { ImportError } from './text.js';

const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const MAX_DEPTH = 100;
const MAX_NODES = 1_000_000;

function entities(s) {
  return s.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|\w{1,10});/gi, (all, e) => {
    if (e[0] !== '#') return NAMED[e] ?? all;
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}

const invalid = what => new ImportError('XML_INVALID', `Soubor XML je poškozený (${what}).`);

/** Text → strom {n, a, d, t}; název prvku bez předpony jmenného prostoru. */
export function parseXml(text, { maxNodes = MAX_NODES } = {}) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new ImportError('XML_DOCTYPE', 'XML s deklarací DOCTYPE aplikace z bezpečnostních důvodů nečte.');
  const root = { n: '#', a: {}, d: [], t: '' }, stack = [root];
  let nodes = 0;
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|(<)/g;
  for (const m of text.matchAll(re)) {
    const top = stack.at(-1);
    if (m[7] !== undefined) throw invalid('neuzavřená značka');
    if (m[1] !== undefined) top.t += m[1];
    else if (m[6] !== undefined) top.t += entities(m[6]);
    else if (m[3]) {
      const name = m[3].replace(/^.*:/, '');
      if (m[2]) {
        if (top.n !== name) throw invalid('špatně uzavřený prvek');
        stack.pop();
        continue;
      }
      if (++nodes > maxNodes) throw new ImportError('TOO_LARGE', 'Soubor XML je příliš velký.');
      const attrs = {};
      for (const q of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[q[1].replace(/^.*:/, '')] = entities(q[2] ?? q[3]);
      const el = { n: name, a: attrs, d: [], t: '' };
      top.d.push(el);
      if (!m[5]) {
        if (stack.length > MAX_DEPTH) throw invalid('příliš hluboké zanoření');
        stack.push(el);
      }
    }
  }
  if (stack.length !== 1) throw invalid('neúplný konec');
  return root;
}

/** Všechny prvky podle cesty 'A/B/C' od prvku. */
export const all = (el, path) => path.split('/').reduce((set, n) => set.flatMap(x => x.d.filter(y => y.n === n)), [el]);
/** Text prvního prvku na cestě (bílé znaky sloučené), nebo null. */
export function text(el, path) {
  const x = el && all(el, path)[0];
  if (!x) return null;
  return deepText(x).replace(/\s+/g, ' ').trim() || null;
}
/** Text prvku včetně potomků (inlineStr, rich text v XLSX). */
export const deepText = el => el.t + el.d.map(deepText).join('');
