// Čtení e-mailu (RFC 5322, 2045–2047, 2231, 3676) jen vestavěnými moduly. Vstup je vždy Buffer, nikdy řetězec:
// hlavičky se drží jako bajty (latin1) a dekódují se až po rozdělení na tokeny, jinak by šlo podvrhnout oddělovače.
// HTML se nikdy nevykresluje; převádí se na text jedním lineárním průchodem bez DOM a bez stahování.

export const LIMITS = Object.freeze({ depth: 20, parts: 200, headerBytes: 256 * 1024, headers: 1000, htmlChars: 2_000_000 });

/* ---------- znakové sady ---------- */

// Node 22.13.0–22.22.0 dekóduje windows-1252 v rozsahu 0x80–0x9f chybně, proto vlastní tabulka.
const W1252 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';
const ALIAS = {
  'cp-1250': 'windows-1250', 'win-1250': 'windows-1250', windows1250: 'windows-1250', win1250: 'windows-1250', 'x-windows-1250': 'windows-1250',
  'latin-2': 'iso-8859-2', iso8859_2: 'iso-8859-2', 'latin-1': 'windows-1252', 'utf-8mb4': 'utf-8', utf8mb4: 'utf-8', utf_8: 'utf-8',
};
// Štítky, které nic neříkají: rozhodne přísné UTF-8, jinak windows-1250 (česká pošta).
const UNDECLARED = new Set(['', 'us-ascii', 'ascii', 'ansi_x3.4-1968', 'unknown-8bit', 'x-unknown', 'unknown', '8bit', 'binary', 'default', 'default_charset']);

const isAscii = b => { for (const x of b) if (x > 127) return false; return true; };
const strictUtf8 = b => { try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return null; } };
const cp1252 = b => { let s = ''; for (const x of b) s += x >= 0x80 && x < 0xa0 ? W1252[x - 0x80] : String.fromCharCode(x); return s; };
const win1250 = b => new TextDecoder('windows-1250').decode(b);

/** → {text, charset, guessed, unknownLabel?, replaced?} */
export function decodeCharset(buf, label) {
  let l = String(label || '').trim().replace(/^["']|["']$/g, '').toLowerCase();
  l = ALIAS[l] || l;
  if (UNDECLARED.has(l)) {
    if (isAscii(buf)) return { text: Buffer.from(buf).toString('latin1'), charset: 'us-ascii', guessed: false };
    const u = strictUtf8(buf);
    if (u !== null) return { text: u, charset: 'utf-8', guessed: true };
    return { text: win1250(buf), charset: 'windows-1250', guessed: true };
  }
  let enc;
  try { enc = new TextDecoder(l).encoding; } catch { return { ...decodeCharset(buf, ''), unknownLabel: l.slice(0, 40) }; }
  if (enc === 'windows-1252') return { text: cp1252(buf), charset: enc, guessed: false };
  // v ISO-8859-2 jsou 0x80–0x9f řídicí znaky; ve skutečnosti jde o windows-1250 (š ť ž)
  if (enc === 'iso-8859-2' && buf.some(x => x >= 0x80 && x < 0xa0)) return { text: win1250(buf), charset: 'windows-1250', guessed: true };
  if (enc === 'utf-8') {
    const u = strictUtf8(buf);
    if (u !== null) return { text: u, charset: enc, guessed: false };
    const loose = new TextDecoder().decode(buf);
    const bad = (loose.match(/\ufffd/g) || []).length;
    let hi = 0;
    for (const x of buf) if (x > 127) hi++;
    if (bad > 1 && bad * 3 >= hi) return { text: win1250(buf), charset: 'windows-1250', guessed: true };
    return { text: loose, charset: enc, guessed: false, replaced: bad };
  }
  return { text: new TextDecoder(enc).decode(buf), charset: enc, guessed: false };
}

/* ---------- přenosová kódování ---------- */

export function decodeQP(buf) {
  const s = buf.toString('latin1').replace(/[ \t]+(?=\r?\n|$)/g, '').replace(/=\r?\n/g, '').replace(/=$/, '');
  return Buffer.from(s.replace(/=([0-9A-Fa-f]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))), 'latin1');
}

/** Buffer.from(x, 'base64') skončí na prvním '=', proto po úsecích (slepené části, vadné doplnění). */
export function decodeB64(buf) {
  const s = buf.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
  return Buffer.concat(s.split(/=+/).filter(Boolean).map(x => Buffer.from(x, 'base64')));
}

const decodeCTE = (buf, cte) => (cte === 'base64' ? decodeB64(buf) : cte === 'quoted-printable' ? decodeQP(buf) : buf);

/** Text na jeden řádek bez řídicích, neviditelných a obousměrných znaků (předmět, jméno, název přílohy). */
export const clean = s => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/[\t\n\u2028\u2029]+/g, ' ');

/** Víceřádkový text: zachová konce řádků a tabulátory, zbytek jako clean(). */
export const cleanBlock = s => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u2028\u2029]/g, '');

/* ---------- RFC 2047 ---------- */

// Hlavička mimo zakódovaná slova: surové 8bitové bajty odhadem. Text, který už je Unicode (Gmail API), zůstane.
const raw8 = s => {
  if (/[^\x00-\xff]/.test(s)) return s;
  const b = Buffer.from(s, 'latin1');
  return isAscii(b) ? s : decodeCharset(b, '').text;
};

/** s = hlavička jako latin1 řetězec (1 znak = 1 bajt). */
export function decodeWords(s) {
  s = String(s ?? '');
  const re = /=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bBqQ])\?([^?]*)\?=/g, out = [];
  let last = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ t: s.slice(last, m.index) });
    out.push({ cs: m[1].toLowerCase(), e: m[2].toUpperCase(), v: m[3] });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ t: s.slice(last) });
  let r = '';
  for (let i = 0; i < out.length; i++) {
    const w = out[i];
    if (w.t !== undefined) {
      if (/^\s*$/.test(w.t) && out[i - 1]?.cs && out[i + 1]?.cs) continue; // mezera mezi dvěma slovy se zahazuje
      r += raw8(w.t);
      continue;
    }
    // Sousední slova téže sady: spojit bajty a teprve pak dekódovat (znak bývá rozdělený mezi slova).
    const bytes = [];
    let j = i, b64 = '';
    const flush = () => { if (b64) bytes.push(decodeB64(Buffer.from(b64, 'latin1'))); b64 = ''; };
    for (;;) {
      const x = out[j];
      if (x.e === 'B') { b64 += x.v; if (x.v.replace(/\s/g, '').length % 4 === 0 || x.v.includes('=')) flush(); }
      else { flush(); bytes.push(decodeQP(Buffer.from(x.v.replace(/_/g, '=20').replace(/ /g, '=20'), 'latin1'))); }
      const k = out[j + 1]?.t !== undefined && /^\s*$/.test(out[j + 1].t) ? j + 2 : j + 1;
      if (out[k]?.cs === w.cs) j = k; else break;
    }
    flush();
    r += decodeCharset(Buffer.concat(bytes), w.cs).text;
    i = j;
  }
  return r;
}

/* ---------- hlavičky ---------- */

function splitHead(buf) {
  if (buf[0] === 10 || (buf[0] === 13 && buf[1] === 10)) return [buf.subarray(0, 0), buf.subarray(buf[0] === 10 ? 1 : 2)];
  let i = 0;
  while ((i = buf.indexOf(10, i)) >= 0) {
    if (buf[i + 1] === 10) return [buf.subarray(0, i + 1), buf.subarray(i + 2)];
    if (buf[i + 1] === 13 && buf[i + 2] === 10) return [buf.subarray(0, i + 1), buf.subarray(i + 3)];
    i++;
  }
  return [buf, buf.subarray(buf.length)];
}

function headerList(list) {
  list.get = n => list.find(x => x.lname === n)?.raw;
  list.all = n => list.filter(x => x.lname === n).map(x => x.raw);
  return list;
}

/** → pole {name, lname, raw} s .get(jméno) a .all(jméno); raw je latin1 řetězec bez zalomení. */
export function parseHeaders(buf) {
  const out = [];
  for (const l of buf.subarray(0, LIMITS.headerBytes).toString('latin1').split(/\r?\n/)) {
    if (/^[ \t]/.test(l) && out.length) { out[out.length - 1].raw += l; continue; } // rozbalení: CRLF pryč, bílý znak zůstává
    const c = l.indexOf(':');
    if (c < 1) continue;
    const name = l.slice(0, c).trimEnd();
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name)) continue;
    if (out.length >= LIMITS.headers) break;
    out.push({ name, lname: name.toLowerCase(), raw: l.slice(c + 1) });
  }
  for (const x of out) x.raw = x.raw.trim();
  return headerList(out);
}

/** Hlavičky, které už jsou Unicode (Gmail API format=full): [{name, value}]. */
export function headersFromPairs(pairs) {
  const out = [];
  for (const p of (pairs ?? []).slice(0, LIMITS.headers)) {
    const name = String(p?.name ?? '');
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name)) continue;
    out.push({ name, lname: name.toLowerCase(), raw: String(p?.value ?? '').replace(/\r?\n[ \t]*/g, ' ').trim() });
  }
  return headerList(out);
}

/** Content-Type / Content-Disposition včetně RFC 2231 (sada jen v prvním dílu, díly podle čísla). */
const MAX_PARAMS = 200; // skutečné hlavičky mají jednotky parametrů, RFC 2231 pokračování desítky

export function parseParams(s) {
  s = String(s || '');
  const semi = s.indexOf(';'), value = (semi < 0 ? s : s.slice(0, semi)).replace(/\([^)]*\)/g, '').trim().toLowerCase();
  const p = Object.create(null), cont = Object.create(null);
  let i = semi < 0 ? s.length : semi;
  // nejbližší '=' se hledá znovu, jen když ho i přejde: hlavička 'a;a;a;…' by jinak znamenala průchod do konce za každý segment
  let eqAt = -2, count = 0;
  while (i < s.length) {
    if (s[i] === ';' || /\s/.test(s[i])) { i++; continue; }
    if (eqAt !== -1 && eqAt < i) eqAt = s.indexOf('=', i);
    const eq = eqAt;
    if (eq < 0 || ++count > MAX_PARAMS) break;
    const sc = s.indexOf(';', i);
    if (sc >= 0 && sc < eq) { i = sc; continue; }
    const k = s.slice(i, eq).trim().toLowerCase();
    i = eq + 1;
    while (/\s/.test(s[i] || '')) i++;
    let v = '';
    if (s[i] === '"') {
      for (i++; i < s.length && s[i] !== '"'; i++) { if (s[i] === '\\' && i + 1 < s.length) i++; v += s[i]; }
      i++;
      const e = s.indexOf(';', i);
      i = e < 0 ? s.length : e;
    } else {
      const e = s.indexOf(';', i);
      v = s.slice(i, e < 0 ? s.length : e).trim();
      i = e < 0 ? s.length : e;
    }
    const m = /^([^*]+)\*(?:(\d{1,3})(\*)?)?$/.exec(k);
    if (m) (cont[m[1]] ||= []).push({ n: +(m[2] || 0), enc: m[2] === undefined || !!m[3], v });
    else if (!(k in p)) p[k] = v;
  }
  // =?..?= v uvozovkách RFC 2047 zakazuje, klienti ho ale posílají
  for (const k in p) if (k !== 'boundary') p[k] = decodeWords(p[k]);
  for (const [k, a] of Object.entries(cont)) {
    a.sort((x, y) => x.n - y.n);
    let cs = '';
    const bytes = [];
    a.forEach((x, ix) => {
      let v = x.v;
      if (x.enc) {
        if (ix === 0) { const q = /^([^']*)'([^']*)'([\s\S]*)$/.exec(v); if (q) { cs = q[1]; v = q[3]; } }
        v = v.replace(/%([0-9A-Fa-f]{2})/g, (_, z) => String.fromCharCode(parseInt(z, 16)));
      }
      bytes.push(Buffer.from(v, /[^\x00-\xff]/.test(v) ? 'utf8' : 'latin1'));
    });
    p[k] = decodeCharset(Buffer.concat(bytes), cs).text;
  }
  return { value, params: p };
}

/** Název přílohy bez cest, rezervovaných a řídicích znaků; na disk se stejně nikdy neukládá pod tímto jménem. */
export const safeName = n => clean(String(n || '')).replace(/[/\\<>:"|?*]/g, '_').replace(/^\.+/, '').trim().slice(0, 180) || 'priloha';

/* ---------- adresy: nejdřív tokeny, teprve potom dekódování ---------- */

export function parseAddresses(s) {
  const out = [];
  let phrase = '', addr = null, i = 0, comment = '';
  const push = () => {
    let name = clean(decodeWords(phrase.trim())).trim(), a = addr;
    if (a === null) {
      const b = phrase.trim();
      if (/^[^\s@]+@[^\s@]+$/.test(b)) { a = b; name = clean(decodeWords(comment)).trim(); }
    }
    if (a !== null || name) out.push({ name, address: a === null ? '' : clean(raw8(a)).replace(/\s/g, '') });
    phrase = ''; addr = null; comment = '';
  };
  s = String(s || '');
  while (i < s.length && out.length < 500) {
    const c = s[i];
    if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) { if (s[i] === '\\') i++; phrase += s[i] ?? ''; } i++; }
    else if (c === '(') {
      let d = 1;
      for (i++; i < s.length && d; i++) {
        if (s[i] === '\\') { comment += s[++i] ?? ''; continue; }
        if (s[i] === '(') d++;
        else if (s[i] === ')' && !--d) continue;
        comment += s[i];
      }
    } else if (c === '<') { const e = s.indexOf('>', i); addr = s.slice(i + 1, e < 0 ? s.length : e); i = e < 0 ? s.length : e + 1; }
    else if (c === ',' || c === ';') { push(); i++; }
    else if (c === ':' && addr === null && !phrase.includes('@')) { phrase = ''; i++; } // název skupiny
    else { phrase += c; i++; }
  }
  push();
  return out.filter(a => a.name || a.address);
}

/* ---------- strom MIME ---------- */

export function parseMessage(buf) {
  const st = { parts: 0 };
  const [hb, body] = splitHead(buf);
  const headers = parseHeaders(hb);
  return { headers, root: parsePart(headers, body, st, 0, '', 'text/plain') };
}

function parsePart(headers, body, st, depth, path, dflt) {
  const ct = parseParams(headers.get('content-type') || dflt);
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(ct.value)) ct.value = 'text/plain';
  if (ct.value.startsWith('multipart/') && !ct.params.boundary) ct.value = 'text/plain'; // RFC 2045, 5.2
  const cd = parseParams(headers.get('content-disposition') || '');
  const cte = (headers.get('content-transfer-encoding') || '7bit').replace(/\([^)]*\)/g, '').trim().toLowerCase();
  const fn = cd.params.filename ?? ct.params.name;
  const n = {
    path: path || '1', type: ct.value, params: ct.params, disposition: cd.value || null, filename: fn === undefined ? null : safeName(fn),
    cid: (headers.get('content-id') || '').replace(/^<|>$/g, '') || null, cte, children: [], headers,
  };
  st.parts++;
  if (depth >= LIMITS.depth || st.parts > LIMITS.parts) { n.truncated = true; return n; }
  if (ct.value.startsWith('multipart/')) {
    const b = '--' + ct.params.boundary, segs = [];
    let pos = 0, start = -1, end = false;
    while (pos <= body.length && !end) {
      let e = body.indexOf(10, pos);
      if (e < 0) e = body.length;
      if (body[pos] === 45 && body[pos + 1] === 45) {
        const l = body.subarray(pos, Math.min(e, pos + b.length + 80)).toString('latin1').replace(/\s+$/, '');
        if (l === b || l === b + '--') {
          // CRLF před oddělovačem patří oddělovači (RFC 2046, 5.1.1)
          if (start >= 0) { let z = pos; if (body[z - 1] === 10) z--; if (body[z - 1] === 13) z--; segs.push(body.subarray(start, Math.max(start, z))); }
          start = Math.min(e + 1, body.length);
          end = l.length > b.length;
        }
      }
      pos = e + 1;
    }
    if (!end) { n.unterminated = true; if (start >= 0) segs.push(body.subarray(start)); }
    const dd = ct.value === 'multipart/digest' ? 'message/rfc822' : 'text/plain';
    segs.forEach((s, i) => {
      if (st.parts >= LIMITS.parts) { n.truncated = true; return; }
      const [h, bd] = splitHead(s);
      n.children.push(parsePart(parseHeaders(h), bd, st, depth + 1, path ? `${path}.${i + 1}` : `${i + 1}`, dd));
    });
    return n;
  }
  n.content = decodeCTE(body, cte);
  n.size = n.content.length;
  if (ct.value === 'message/rfc822') {
    const [h, bd] = splitHead(n.content), hh = parseHeaders(h);
    n.message = { headers: hh, root: parsePart(hh, bd, st, depth + 1, path || '1', 'text/plain') };
  }
  return n;
}

/** Část podle čísla (shodné s čísly částí v IMAP). */
export function findPart(node, path) {
  if (!node) return null;
  if (node.path === path && !node.children.length) return node;
  for (const c of node.children) { const f = findPart(c, path); if (f) return f; }
  if (node.message) return findPart(node.message.root, path);
  return node.path === path ? node : null;
}

/** Projde všechny listy stromu (i uvnitř přeposlaných zpráv, když `nested`). */
export function* leaves(node, { nested = false } = {}) {
  if (!node) return;
  if (node.children.length) { for (const c of node.children) yield* leaves(c, { nested }); return; }
  yield node;
  if (nested && node.message) yield* leaves(node.message.root, { nested });
}

/* ---------- výběr textu ---------- */

const isAttachment = p => p.disposition === 'attachment' || (p.filename && !/^text\/(plain|html)$/.test(p.type)) || !/^text\/(plain|html|enriched)$/.test(p.type);

/** Decoded text části (bez přeskakování příloh). */
export function partText(p) {
  const d = decodeCharset(p.content ?? Buffer.alloc(0), p.params.charset);
  return d.text;
}

/** → {text, attachments:[{path,type,filename,size,inline,method?}], links:[{text,href,hidden?}], notes:[…], altMismatch} */
export function extract(msg) {
  const attachments = [], links = [], notes = new Set();
  let altMismatch = false;
  const att = p => ({
    path: p.path, type: p.type, filename: p.filename, size: p.size ?? 0, inline: p.disposition !== 'attachment' && !!p.cid,
    method: p.type === 'text/calendar' ? (p.params.method || '').toUpperCase() : undefined,
  });
  const text = p => {
    const d = decodeCharset(p.content, p.params.charset);
    if (d.unknownLabel) notes.add('charset:' + d.unknownLabel);
    if (d.guessed) notes.add('charset-guess:' + d.charset);
    if (p.type === 'text/html') {
      const r = htmlToText(d.text);
      links.push(...r.links);
      if (r.hidden) notes.add('hidden-text');
      return r.text;
    }
    let t = d.text.replace(/\r\n?/g, '\n');
    if ((p.params.format || '').toLowerCase() === 'flowed') t = unflow(t, (p.params.delsp || '').toLowerCase() === 'yes');
    return t.replace(/\s+$/, '');
  };
  const walk = p => {
    if (p.truncated) notes.add('truncated');
    if (p.unterminated) notes.add('unterminated');
    if (p.children.length) {
      if (p.type !== 'multipart/alternative') return p.children.map(walk).filter(t => t.trim()).join('\n\n');
      // projde všechny varianty (přílohy, odkazy), vybere jednu
      const res = p.children.map(c => ({ c, t: walk(c) }));
      const plain = res.find(r => r.c.type === 'text/plain' && r.t.trim()), rich = res.findLast(r => r.t.trim() && r !== plain);
      const stub = plain && rich && plain.t.length < 200 && rich.t.length > plain.t.length && /(html|browser|prohlížeč)/i.test(plain.t);
      if (plain && rich && !stub && !similar(plain.t, rich.t)) altMismatch = true;
      return (plain && !stub ? plain : rich)?.t ?? '';
    }
    if (p.message) { attachments.push(att(p)); return ''; } // přeposlaná zpráva jako příloha
    if (!p.content) return '';
    if (isAttachment(p)) { attachments.push(att(p)); return ''; }
    return text(p);
  };
  const t = walk(msg.root);
  return { text: t, attachments, links, notes: [...notes], altMismatch };
}

const words = s => new Set(s.replace(/<?https?:\/\/\S+>?/g, '').toLowerCase().match(/[\p{L}\d]{3,}/gu) || []);
function similar(a, b) {
  const A = words(a), B = words(b);
  if (A.size < 5 || B.size < 5) return true;
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n / Math.min(A.size, B.size) >= 0.5;
}

/* ---------- RFC 3676 format=flowed ---------- */

export function unflow(t, delsp) {
  const out = [];
  let cur = null, q = 0;
  const flush = () => { if (cur !== null) out.push((q ? '>'.repeat(q) + ' ' : '') + cur); cur = null; };
  for (let l of t.split('\n')) {
    const m = /^>*/.exec(l)[0].length;
    l = l.slice(m);
    if (l[0] === ' ') l = l.slice(1);
    if (l === '-- ') { flush(); out.push((m ? '>'.repeat(m) + ' ' : '') + '-- '); continue; }
    if (cur !== null && m !== q) flush(); // změna hloubky citace ukončí odstavec
    q = m;
    const soft = l.endsWith(' ');
    if (soft && delsp) l = l.slice(0, -1);
    cur = (cur ?? '') + l;
    if (!soft) flush();
  }
  flush();
  return out.join('\n');
}

/* ---------- HTML → text ---------- */

const ENT = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', shy: '', zwnj: '', zwj: '', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚',
  ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', hellip: '…', bull: '•', middot: '·', euro: '€', pound: '£', yen: '¥', cent: '¢', copy: '©',
  reg: '®', trade: '™', deg: '°', plusmn: '±', times: '×', divide: '÷', sect: '§', para: '¶', micro: 'µ', frac12: '½', frac14: '¼', frac34: '¾', sup2: '²',
  sup3: '³', larr: '←', rarr: '→', uarr: '↑', darr: '↓', ensp: ' ', emsp: ' ', thinsp: ' ', iexcl: '¡', iquest: '¿',
  aacute: 'á', Aacute: 'Á', agrave: 'à', acirc: 'â', atilde: 'ã', auml: 'ä', Auml: 'Ä', aring: 'å', aelig: 'æ', ccedil: 'ç', Ccedil: 'Ç', ccaron: 'č',
  Ccaron: 'Č', dcaron: 'ď', Dcaron: 'Ď', eacute: 'é', Eacute: 'É', egrave: 'è', ecirc: 'ê', euml: 'ë', ecaron: 'ě', Ecaron: 'Ě', iacute: 'í', Iacute: 'Í',
  icirc: 'î', iuml: 'ï', lacute: 'ĺ', lcaron: 'ľ', lstrok: 'ł', ntilde: 'ñ', ncaron: 'ň', Ncaron: 'Ň', oacute: 'ó', Oacute: 'Ó', ocirc: 'ô', otilde: 'õ',
  ouml: 'ö', Ouml: 'Ö', oslash: 'ø', racute: 'ŕ', rcaron: 'ř', Rcaron: 'Ř', scaron: 'š', Scaron: 'Š', szlig: 'ß', tcaron: 'ť', Tcaron: 'Ť', uacute: 'ú',
  Uacute: 'Ú', ugrave: 'ù', ucirc: 'û', uuml: 'ü', Uuml: 'Ü', uring: 'ů', Uring: 'Ů', yacute: 'ý', Yacute: 'Ý', zcaron: 'ž', Zcaron: 'Ž',
};

export const entities = s => s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));?/g, (m, d, x, n) => {
  if (n) return Object.hasOwn(ENT, n) ? ENT[n] : m;
  const c = d ? +d : parseInt(x, 16);
  if (c >= 0x80 && c < 0xa0) return W1252[c - 0x80];
  return c === 0 || c > 0x10ffff || (c >= 0xd800 && c < 0xe000) ? '\ufffd' : String.fromCodePoint(c);
});

const BLOCK = new Set('address article aside blockquote center dd div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody tfoot thead tr ul'.split(' '));
const SKIP = new Set('title noscript template svg math object iframe select textarea audio video canvas'.split(' '));
const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const QUOTE_DEPTH = 8; // hloubka citace „> “ v textu z HTML
const HIDE = /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|font-size\s*:\s*0(?![.\d]*[1-9])|(?:^|;)\s*opacity\s*:\s*0(?![.\d]*[1-9])|max-height\s*:\s*0(?![.\d]*[1-9])/i;

/**
 * Jeden lineární průchod, žádný DOM. Skrytý text (styl, atribut hidden) se vynechá a vrátí zvlášť: do zadání pro AI se nesmí dostat.
 * → {text, links:[{text, href, hidden?}], hidden}
 */
export function htmlToText(html) {
  const s = String(html).slice(0, LIMITS.htmlChars), n = s.length, low = s.toLowerCase(), links = [], stack = [], lines = [];
  let i = 0, skip = 0, hidden = '', pre = 0, quote = 0, a = null; // skip: 0 vidět, 1 technické, 2 skryté stylem
  // Rozepsaný řádek se drží po kouscích (bez prázdných) s příznakem, zda obsahuje něco jiného než mezery: žádný krok
  // tak nekopíruje celý dosavadní řádek znovu (dřív trimEnd() u každého odkazu, u řádku plného odkazů kvadraticky).
  let parts = [], hasText = false;
  const open = new Map(); // počet otevřených značek podle názvu: zavírací značka bez otevírací nic neprohledává
  const add = v => { if (v) { parts.push(v); if (!hasText && /\S/.test(v)) hasText = true; } };
  const setLine = v => { parts = []; hasText = false; add(v); };
  const finish = trim => { const l = parts.join(''); lines.push(trim ? l.trimEnd() : l); parts = []; hasText = false; };
  const lastChar = () => { const p = parts[parts.length - 1]; return p ? p[p.length - 1] : ''; };
  const trimEnd = () => { while (parts.length) { const v = parts[parts.length - 1].trimEnd(); if (v) { parts[parts.length - 1] = v; return; } parts.pop(); } };
  // tisíce vnořených <blockquote> by jinak každý řádek prodloužily o tisíce znaků „> “
  const prefix = () => '> '.repeat(Math.min(quote, QUOTE_DEPTH));
  const line = () => finish(true);
  const block = blank => { if (hasText) line(); if (blank && lines.length && lines[lines.length - 1] !== '') finish(false); };
  const put = t => {
    if (!t) return;
    if (skip) { if (skip === 2 && hidden.length < 4000) hidden += t; return; }
    if (a && a.text.length < 4000) a.text += t;
    if (pre) { t.split(/\r?\n/).forEach((x, k) => { if (k) finish(false); add(x); }); return; }
    t = t.replace(/[ \t\r\n\f\u00a0]+/g, ' ');
    const empty = !parts.length;
    if (t[0] === ' ' && (empty || lastChar() === ' ')) t = t.slice(1);
    if (t) { if (empty) add(prefix()); add(t); }
  };
  const endLink = () => {
    const x = a;
    a = null;
    if (!x) return;
    const t = x.text.replace(/\s+/g, ' ').trim();
    if (links.length < 1000) links.push({ text: t, href: x.href.slice(0, 2000) });
    if (skip || !x.href || x.href[0] === '#') return;
    const same = u => u.replace(/^(mailto:|https?:\/\/)/i, '').replace(/\/$/, '').toLowerCase();
    if (!t) add(`<${x.href}>`); else if (same(t) !== same(x.href)) { trimEnd(); add(` <${x.href}>`); }
  };
  const forget = x => { const c = (open.get(x.tag) ?? 1) - 1; if (c > 0) open.set(x.tag, c); else open.delete(x.tag); };
  const close = tag => {
    if (!open.has(tag)) return;
    const k = stack.findLastIndex(x => x.tag === tag);
    if (k < 0) return;
    while (stack.length > k) { const x = stack.pop(); forget(x); skip = x.prev; if (x.tag === 'pre' && pre) pre--; if (x.tag === 'blockquote' && quote) quote--; }
  };
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { put(entities(s.slice(i))); break; }
    if (lt > i) put(entities(s.slice(i, lt)));
    i = lt;
    if (s.startsWith('<!--', i)) { const e = s.indexOf('-->', i + 4); i = e < 0 ? n : e + 3; continue; }
    if (s[i + 1] === '!' || s[i + 1] === '?') { const e = s.indexOf('>', i); i = e < 0 ? n : e + 1; continue; }
    if (!/[A-Za-z/]/.test(s[i + 1] || '')) { put('<'); i++; continue; }
    let j = i + 1;
    const end = s[j] === '/';
    if (end) j++;
    const ts = j;
    while (j < n && /[^\s/>]/.test(s[j])) j++;
    const tag = low.slice(ts, j), at = Object.create(null);
    while (j < n && s[j] !== '>') {
      if (/[\s/]/.test(s[j])) { j++; continue; }
      const ks = j;
      while (j < n && /[^\s=>/]/.test(s[j])) j++;
      if (j === ks) { j++; continue; }
      const k = low.slice(ks, j);
      while (j < n && /\s/.test(s[j])) j++;
      let v = '';
      if (s[j] === '=') {
        j++;
        while (j < n && /\s/.test(s[j])) j++;
        if (s[j] === '"' || s[j] === "'") { const e = s.indexOf(s[j], j + 1); v = s.slice(j + 1, e < 0 ? n : e); j = e < 0 ? n : e + 1; }
        else { const vs = j; while (j < n && /[^\s>]/.test(s[j])) j++; v = s.slice(vs, j); }
      }
      if (!(k in at)) at[k] = entities(v);
    }
    i = j + 1;
    if (tag === 'script' || tag === 'style') {
      if (!end) { const e = low.indexOf('</' + tag, i), g = e < 0 ? -1 : s.indexOf('>', e); i = g < 0 ? n : g + 1; }
      continue;
    }
    if (end) {
      if (tag === 'a') endLink();
      if (!skip) { if (tag === 'td' || tag === 'th') add('\u0001'); else if (BLOCK.has(tag)) block(tag === 'p' || /^h\d$/.test(tag) || tag === 'table'); }
      close(tag);
      continue;
    }
    if (!VOID.has(tag)) {
      stack.push({ tag, prev: skip });
      open.set(tag, (open.get(tag) ?? 0) + 1);
      if (stack.length > 5000) forget(stack.shift());
      if (!skip) { if (SKIP.has(tag)) skip = 1; else if (HIDE.test(at.style || '') || 'hidden' in at) { if (BLOCK.has(tag)) block(false); skip = 2; } }
    }
    if (skip) { if (tag === 'a' && at.href) links.push({ text: '', href: at.href.slice(0, 2000), hidden: true }); continue; }
    if (tag === 'br') line();
    else if (tag === 'hr') { block(false); setLine('---'); line(); }
    else if (tag === 'blockquote') { block(false); quote++; }
    else if (tag === 'pre') { block(false); pre++; }
    else if (tag === 'li') { block(false); setLine(prefix() + '- '); }
    else if (BLOCK.has(tag)) block(tag === 'p' || /^h\d$/.test(tag) || tag === 'table');
    else if (tag === 'img') { if (at.alt?.trim() && !(+at.width <= 1) && !(+at.height <= 1)) put(`[obrázek: ${at.alt.trim()}]`); } // obrázek se nikdy nestahuje
    else if (tag === 'a' && at.href !== undefined) { endLink(); a = { href: at.href.trim().replace(/[\t\r\n]/g, ''), text: '' }; }
  }
  endLink();
  const text = [...lines, parts.join('')].map(l => {
    l = l.replace(/[\u200b-\u200d\u034f\u2060\ufeff\u00ad]/g, '');
    if (l.includes('\u0001')) l = l.split('\u0001').map(c => c.trim()).filter(Boolean).join(' | ');
    return l.trimEnd();
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, links, hidden: hidden.replace(/[\s\u200b-\u200f\u034f\u00ad\ufeff]+/g, ' ').trim().slice(0, 2000) };
}
