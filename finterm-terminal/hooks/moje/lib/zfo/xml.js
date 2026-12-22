// Malé čtení XML datové zprávy. Těla příloh (base64 i vložené XML) se nejdřív vystřihnou po bajtech,
// zbytek je obálka o několika kilobajtech. DTD a entity se odmítají, hloubka, počty a délky mají strop.
import { ZfoError } from './ber.js';

const MAX_TEXT = 1 << 20;
const MAX_NODES = 20_000;
const MAX_DEPTH = 64;
const MAX_ATTRS = 64;
const MAX_BODIES = 1000;
const BODY_NAMES = ['dmEncodedContent', 'dmXMLContent'];

const broken = (why = 'XML ve zprávě je poškozené.') => new ZfoError('XML', why);
const isNameByte = c => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2d || c === 0x2e || c === 0x5f || c >= 0x80;
const isSpace = c => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/** Stojí na pozici `j` název značky? Vrací 'start', 'end', nebo null (text, atribut…). */
function tagAt(buf, j, name) {
  const next = buf[j + name.length];
  if (!(next === 0x3e || next === 0x2f || isSpace(next))) return null;
  let k = j - 1;
  if (buf[k] === 0x3a) {
    let n = 0;
    for (k--; k >= 0 && isNameByte(buf[k]) && n <= 64; k--) n++;
    if (!n || n > 64) return null;
  }
  if (buf[k] === 0x3c) return 'start';
  if (buf[k] === 0x2f && buf[k - 1] === 0x3c) return 'end';
  return null;
}

/**
 * Vystřihne těla příloh. → {text, bodies:[{start, end, kind:'base64'|'xml'}]}; v textu zůstane značka #B<n>#.
 * Hledání každého názvu pokračuje od posledního nálezu, takže celý soubor se projde nejvýš dvakrát.
 */
export function cutBodies(buf) {
  const bodies = [], pieces = [];
  const next = Object.fromEntries(BODY_NAMES.map(n => [n, -1]));
  let from = 0, p = 0;
  const find = (name, at) => {
    if (next[name] !== Infinity && next[name] < at) {
      const j = buf.indexOf(name, at, 'latin1');
      next[name] = j < 0 ? Infinity : j;
    }
    return next[name];
  };
  for (;;) {
    const [name, j] = BODY_NAMES.map(n => [n, find(n, p)]).sort((a, b) => a[1] - b[1])[0];
    if (j === Infinity) break;
    if (tagAt(buf, j, name) !== 'start') { p = j + name.length; continue; }
    const gt = buf.indexOf(0x3e, j);
    if (gt < 0) throw broken();
    // prázdný prvek <dmEncodedContent/> nemá co vystřihnout
    if (buf[gt - 1] === 0x2f) { p = gt + 1; continue; }
    if (bodies.length >= MAX_BODIES) throw new ZfoError('STAVBA', 'Zpráva má neobvykle mnoho příloh.');
    const start = gt + 1;
    let end, close;
    if (name === 'dmEncodedContent') {
      // base64 nemůže obsahovat „<“, první „<“ je tedy zavírací značka
      end = buf.indexOf(0x3c, start);
      if (end < 0) throw broken();
      const jj = buf.indexOf(name, end, 'latin1');
      if (jj < 0 || tagAt(buf, jj, name) !== 'end' || buf.lastIndexOf(0x3c, jj) !== end) throw broken('Příloha ve zprávě má nečekaný zápis.');
      close = end;
    } else {
      // Konec značky „>“ se hledá jen u otevírací značky a ukazatel jde jen dopředu: text plný slova „dmXMLContent“
      // bez „>“ by jinak u každého výskytu prošel soubor znovu (doba rozboru by rostla s druhou mocninou velikosti).
      let depth = 1, at = start, gt2 = -1;
      while (depth) {
        const jj = buf.indexOf(name, at, 'latin1');
        if (jj < 0) throw broken();
        const kind = tagAt(buf, jj, name);
        if (kind === 'start') {
          if (gt2 < jj) gt2 = buf.indexOf(0x3e, jj);
          if (gt2 < 0) throw broken();
          if (buf[gt2 - 1] !== 0x2f) depth++;
        } else if (kind === 'end') {
          depth--;
          if (!depth) { end = buf.lastIndexOf(0x3c, jj); close = end; }
        }
        at = jj + name.length;
      }
    }
    pieces.push(buf.subarray(from, start), Buffer.from(`#B${bodies.length}#`));
    bodies.push({ start, end, kind: name === 'dmEncodedContent' ? 'base64' : 'xml' });
    from = close;
    p = Math.max(close, j + name.length);
  }
  pieces.push(buf.subarray(from));
  const size = pieces.reduce((s, b) => s + b.length, 0);
  if (size > MAX_TEXT) throw new ZfoError('STAVBA', 'Obálka zprávy je neobvykle velká a aplikace ji z bezpečnostních důvodů nečte.');
  return { text: new TextDecoder('utf-8').decode(Buffer.concat(pieces)).replace(/^\uFEFF/, ''), bodies };
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,8});/g, (m, e) => {
    if (e[0] !== '#') return ENT[e] ?? m;
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\uFFFD';
  });
}

const localName = q => q.slice(q.indexOf(':') + 1);
const ATTR = /\s*([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;

function parseAttrs(s) {
  const attrs = {}, ns = [];
  ATTR.lastIndex = 0;
  let n = 0;
  while (ATTR.lastIndex < s.length) {
    const at = ATTR.lastIndex;
    const m = ATTR.exec(s);
    if (!m) {
      if (s.slice(at).trim()) throw broken();
      break;
    }
    if (++n > MAX_ATTRS) throw broken();
    const value = decode(m[2] ?? m[3]);
    if (m[1] === 'xmlns' || m[1].startsWith('xmlns:')) ns.push(value);
    else attrs[localName(m[1])] = value;
  }
  return { attrs, ns };
}

/** Konec značky „>“ mimo uvozovky. */
function tagEnd(text, i) {
  let quote = null;
  for (let k = i; k < text.length; k++) {
    const c = text[k];
    if (quote) { if (c === quote) quote = null; } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return k;
    else if (c === '<') break;
  }
  throw broken();
}

/** Strom {name (bez předpony), attrs, ns, kids, text}. */
export function parseXml(text) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new ZfoError('XML_DTD', 'Zpráva obsahuje definici dokumentu (DTD), kterou aplikace z bezpečnostních důvodů nečte.');
  const root = { name: '#', attrs: {}, ns: [], kids: [], text: '' };
  const stack = [root];
  let nodes = 0, i = 0;
  const addText = s => { if (s) stack.at(-1).text += s; };
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { addText(decode(text.slice(i))); break; }
    if (lt > i) addText(decode(text.slice(i, lt)));
    if (text.startsWith('<?', lt)) {
      const e = text.indexOf('?>', lt + 2);
      if (e < 0) throw broken();
      i = e + 2;
    } else if (text.startsWith('<!--', lt)) {
      const e = text.indexOf('-->', lt + 4);
      if (e < 0) throw broken();
      i = e + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const e = text.indexOf(']]>', lt + 9);
      if (e < 0) throw broken();
      addText(text.slice(lt + 9, e));
      i = e + 3;
    } else if (text[lt + 1] === '!') throw broken();
    else {
      const gt = tagEnd(text, lt + 1);
      const inner = text.slice(lt + 1, gt);
      i = gt + 1;
      if (inner[0] === '/') {
        const name = localName(inner.slice(1).trim());
        if (stack.length < 2 || stack.at(-1).name !== name) throw broken();
        stack.pop();
        continue;
      }
      const self = inner.endsWith('/');
      const body = self ? inner.slice(0, -1) : inner;
      const m = /^[^\s/>]+/.exec(body);
      if (!m) throw broken();
      if (++nodes > MAX_NODES) throw new ZfoError('STAVBA', 'Zpráva má neobvykle mnoho údajů.');
      const node = { name: localName(m[0]), ...parseAttrs(body.slice(m[0].length)), kids: [], text: '' };
      stack.at(-1).kids.push(node);
      if (!self) {
        stack.push(node);
        if (stack.length > MAX_DEPTH) throw new ZfoError('STAVBA', 'Zpráva je neobvykle hluboko vnořená.');
      }
    }
  }
  if (stack.length !== 1) throw broken('XML ve zprávě je neúplné.');
  return root;
}

/** První potomek se jménem `name` (do šířky). */
export function find(node, name) {
  const queue = [...node.kids];
  for (let k = 0; k < queue.length; k++) {
    if (queue[k].name === name) return queue[k];
    queue.push(...queue[k].kids);
  }
  return null;
}

/** Všichni potomci se jménem `name` v pořadí dokumentu. */
export function findAll(node, name, out = []) {
  for (const k of node.kids) {
    if (k.name === name) out.push(k);
    findAll(k, name, out);
  }
  return out;
}

/** Text prvku; xsi:nil a prázdný prvek = null. */
export function textOf(node) {
  if (!node || /^(true|1)$/.test(node.attrs.nil ?? '')) return null;
  const t = node.text.trim();
  return t || null;
}

/** Všechny deklarace jmenných prostorů ve stromu. */
export function namespaces(node, out = []) {
  out.push(...node.ns);
  for (const k of node.kids) namespaces(k, out);
  return out;
}
