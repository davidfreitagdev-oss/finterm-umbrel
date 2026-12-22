// Čtení BER/DER pro soubory ZFO. Vstup je cizí soubor: každá délka se kontroluje proti hranicím rodiče,
// hloubka i počet přečtených hlaviček mají strop a konce prvků s neurčitou délkou se počítají jen jednou.

export class ZfoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZfoError';
    this.code = code;
  }
}

const MAX_DEPTH = 32;
// 40 MB rozsekaných po 1000 B je asi 42 000 kousků; strop nechává rezervu i pro menší kousky.
const MAX_HEADERS = 600_000;
const MAX_DER = 1 << 20;

const truncated = () => new ZfoError('NEUPLNY', 'Soubor je neúplný, nejspíš se nestáhl celý. Stáhněte zprávu z portálu znovu.');
const broken = () => new ZfoError('POSKOZENY', 'Soubor je poškozený a nejde přečíst. Stáhněte zprávu z portálu znovu.');
const strange = () => new ZfoError('STAVBA', 'Soubor má neobvyklou stavbu a aplikace ho z bezpečnostních důvodů nečte.');

function lengthBytes(n) {
  if (n < 0x80) return Buffer.from([n]);
  const out = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
  return Buffer.from([0x80 | out.length, ...out]);
}

/**
 * Čtenář nad bufferem. Uzel = {tag, cons, pos, start, end, limit}: `end` je konec obsahu (null = neurčitá délka),
 * `limit` je nejzazší pozice, kam smí obsah sahat (konec rodiče).
 */
export function berReader(buf) {
  let budget = MAX_HEADERS;
  const ends = new Map();

  const beyond = (to, limit) => (to > buf.length ? truncated() : to > limit ? broken() : null);

  function header(pos, limit = buf.length) {
    if (--budget < 0) throw strange();
    if (pos + 2 > limit) throw beyond(pos + 2, limit);
    const tag = buf[pos];
    // vícebajtové značky v ZFO nejsou; nula je jen konec neurčité délky
    if ((tag & 0x1f) === 0x1f || tag === 0) throw broken();
    const first = buf[pos + 1];
    let start = pos + 2, len;
    if (first < 0x80) len = first;
    else if (first === 0x80) len = null;
    else {
      const n = first & 0x7f;
      if (n > 4) throw broken();
      if (start + n > limit) throw beyond(start + n, limit);
      len = 0;
      for (let k = 0; k < n; k++) len = len * 256 + buf[start + k];
      start += n;
    }
    const cons = (tag & 0x20) !== 0;
    if (len === null && !cons) throw broken();
    if (len !== null && start + len > limit) throw beyond(start + len, limit);
    return { tag, cons, pos, start, end: len === null ? null : start + len, limit: len === null ? limit : start + len };
  }

  const isEoc = (p, limit) => {
    if (p + 2 > limit) throw beyond(p + 2, limit);
    if (buf[p] !== 0) return false;
    if (buf[p + 1] !== 0) throw broken();
    return true;
  };

  /** Pozice za prvkem. U neurčité délky projde děti až po 00 00, výsledek si zapamatuje. */
  function after(node, depth = 0) {
    if (node.end !== null) return node.end;
    const known = ends.get(node.pos);
    if (known !== undefined) return known;
    if (depth > MAX_DEPTH) throw strange();
    let p = node.start;
    while (!isEoc(p, node.limit)) p = after(header(p, node.limit), depth + 1);
    ends.set(node.pos, p + 2);
    return p + 2;
  }

  /** Volá fn(dítě) pro přímé děti konstruovaného prvku. */
  function eachChild(node, fn) {
    if (!node.cons) throw broken();
    let p = node.start;
    for (;;) {
      if (node.end !== null ? p >= node.end : isEoc(p, node.limit)) return;
      const c = header(p, node.limit);
      p = after(c);
      fn(c);
    }
  }

  function children(node) {
    const out = [];
    eachChild(node, c => { out.push(c); });
    return out;
  }

  /** Obsah OCTET STRING: jednoduchý (04), nebo složený z kousků (24), i vnořeně. */
  function octets(node, parts = [], depth = 0) {
    if (depth > MAX_DEPTH) throw strange();
    if (node.tag === 0x04) { parts.push(buf.subarray(node.start, node.end)); return parts; }
    if (node.tag !== 0x24) throw new ZfoError('OBSAH', 'Soubor neobsahuje data datové zprávy.');
    eachChild(node, c => { octets(c, parts, depth + 1); });
    return parts;
  }

  /** Prvek přepsaný do DER (určité délky); podpis se počítá nad DER, i když je soubor v BER. */
  function der(node, budgetLeft = { n: MAX_DER }, depth = 0) {
    if (depth > MAX_DEPTH) throw strange();
    const content = node.cons ? Buffer.concat(children(node).map(c => der(c, budgetLeft, depth + 1))) : buf.subarray(node.start, node.end);
    budgetLeft.n -= content.length;
    if (budgetLeft.n < 0) throw strange();
    return Buffer.concat([Buffer.from([node.tag]), lengthBytes(content.length), content]);
  }

  const content = node => buf.subarray(node.start, node.end);
  const isOid = (node, hex) => node?.tag === 0x06 && node.end - node.start === hex.length / 2 && buf.toString('hex', node.start, node.end) === hex;
  const oid = node => (node?.tag === 0x06 ? buf.toString('hex', node.start, node.end) : null);

  return { header, after, children, eachChild, octets, der, content, isOid, oid };
}
