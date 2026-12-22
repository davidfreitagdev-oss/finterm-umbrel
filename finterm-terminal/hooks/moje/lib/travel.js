// Rozpoznání rezervací z potvrzení bez AI: JSON-LD a microdata v HTML, .ics, .pkpass a celý e-mail (MIME).
// Místní čas se nepřepočítává: ukládá se tak, jak stojí v potvrzení ({local, offset, tz}).
// Vstup je cizí a nedůvěryhodný: všechno má limit velikosti i počtu, nic se nestahuje, odkazy jen https,
// HTML se jen čte lineárním průchodem (žádné regulární výrazy, které by šly zahltit).
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { addDays, cleanText, diffDays, isDay, normText } from './util.js';

export const KINDS = ['let', 'vlak', 'autobus', 'ubytovani', 'auto', 'akce', 'jine'];
export const STATES = ['navrh', 'potvrzeno', 'zruseno'];
export const TRANSPORT = new Set(['let', 'vlak', 'autobus']);
export const KIND_LABEL = { let: 'Let', vlak: 'Vlak', autobus: 'Autobus', ubytovani: 'Ubytování', auto: 'Auto', akce: 'Akce', jine: 'Jiné' };
/** Pole, u kterých může být hodnota nejistá (rozhraní u nich ukáže značku). */
export const UNSURE_FIELDS = ['kind', 'title', 'provider', 'number', 'code', 'start', 'end', 'from', 'to', 'address', 'seat', 'price'];
export const VIA = ['jsonld', 'microdata', 'ics', 'pkpass', 'ai', 'rucne', 'jine'];

export const LIMIT = Object.freeze({ file: 8 * 1024 * 1024, html: 2_000_000, ics: 1_000_000, zipEntry: 4_000_000, zipFiles: 300, parts: 60, depth: 6, items: 60, evidence: 6000, tag: 8000 });

export const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d))?$/;
const OFFSET_RE = /^(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/;
const TZ_RE = /^[A-Za-z][A-Za-z0-9_+\-/]{1,63}$/;
const CODE_RE = /^[A-Z0-9]{2,8}$/;

/* ---------- drobnosti ---------- */

/** Jednořádkový text z cizích dat: bez řídicích znaků, se sjednocenými mezerami, zkrácený na `max` znaků. Objekt → null. */
export function txt(v, max = 200) {
  if (v === null || v === undefined || typeof v === 'object' || typeof v === 'function') return null;
  const s = cleanText(String(v)).replace(/\s+/g, ' ').trim();
  return s ? [...s].slice(0, max).join('') : null;
}
const first = x => (Array.isArray(x) ? x[0] : x) ?? {};
const nameOf = x => (typeof x === 'string' ? txt(x, 200) : txt(first(x)?.name, 200));
const typeName = r => String([r?.['@type']].flat()[0] ?? '').split('/').pop();

export const validZone = tz => {
  if (typeof tz !== 'string' || !TZ_RE.test(tz)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
};

/** 'YYYY-MM-DD' nebo 'YYYY-MM-DDTHH:MM' se skutečným datem. */
export function validLocal(s) {
  const m = typeof s === 'string' && LOCAL_RE.exec(s);
  return !!m && isDay(`${m[1]}-${m[2]}-${m[3]}`);
}

/** Okamžik převedený na hodiny v pásmu: ('2025-12-09T23:00:00Z', 'America/Chicago') → '2025-12-09T17:00'. */
export function inZone(iso, tz) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || !validZone(tz)) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map(q => [q.type, q.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Posun pásma v daném okamžiku jako '+01:00'. */
export function zoneOffset(iso, tz) {
  const local = inZone(iso, tz);
  if (!local) return null;
  const mins = Math.round((Date.parse(`${local}:00Z`) - Math.floor(new Date(iso).getTime() / 60_000) * 60_000) / 60_000);
  const a = Math.abs(mins);
  return `${mins < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

const normOffset = o => {
  if (!o) return null;
  if (o === 'Z') return 'Z';
  const m = /^([+-])(\d\d):?(\d\d)$/.exec(o);
  if (!m) return null;
  const s = `${m[1]}${m[2]}:${m[3]}`;
  return OFFSET_RE.test(s) ? s : null;
};

/**
 * Čas z potvrzení → {local, offset, unsure}. ISO s posunem i bez, samotné datum (bez doplnění 00:00),
 * „4. 3. 2027 6:15“ (tečky = den první) a „02-04-2027 18:35“ (pomlčky = měsíc první, jak píše Eurowings) – ty jsou nejisté.
 */
export function parseTime(v) {
  if (v && typeof v === 'object') v = v['@value'] ?? v.date ?? v.value;
  if (v === null || v === undefined || typeof v === 'object') return null;
  const s = String(v).trim().slice(0, 64);
  let m = /^(\d{4})-?(\d\d)-?(\d\d)(?:[T ](\d\d):?(\d\d)(?::?(\d\d))?(?:\.\d+)?\s*(Z|[+-]\d\d:?\d\d)?)?$/.exec(s);
  if (m) {
    const local = `${m[1]}-${m[2]}-${m[3]}${m[4] ? `T${m[4]}:${m[5]}` : ''}`;
    if (!validLocal(local)) return null;
    return { local, offset: m[4] ? normOffset(m[7]) : null, unsure: false };
  }
  m = /^(\d\d?)([-./]) ?(\d\d?)\2 ?(\d{4})(?:,?\s+(\d\d?):(\d\d))?$/.exec(s);
  if (m) {
    let [day, month] = m[2] === '.' ? [m[1], m[3]] : [m[3], m[1]];
    if (+month > 12) [day, month] = [month, day];
    const local = `${m[4]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}${m[5] ? `T${m[5].padStart(2, '0')}:${m[6]}` : ''}`;
    return validLocal(local) ? { local, offset: null, unsure: true } : null;
  }
  return null;
}

const dayOf = t => (t?.local ? t.local.slice(0, 10) : null);
export const startDay = item => dayOf(item?.start);
export const endDay = item => dayOf(item?.end) ?? dayOf(item?.start);

/** Okamžik v ms, když je známý posun nebo pásmo; jinak místní čas brán jako UTC (jen pro řazení). */
export function instant(t) {
  if (!t?.local) return NaN;
  const base = t.local.length === 10 ? `${t.local}T00:00` : t.local;
  if (t.offset) return Date.parse(`${base}:00${t.offset === 'Z' ? 'Z' : t.offset}`);
  return Date.parse(`${base}:00Z`);
}

/**
 * Stálý klíč položky: stejná rezervace z dalšího e-mailu (palubní vstupenka, zrušení) míří na stejný záznam.
 * Druh v klíči není: .ics jízdu jeden zdroj odhadne jako vlak a jiný nechá „jiné“, a pořád jde o stejnou rezervaci.
 */
export function itemKey(it) {
  const a = it.fromCode ?? it.from, b = it.toCode ?? it.to;
  const ident = it.number ?? (a && b ? `${a}>${b}` : it.name ?? it.title ?? `${a ?? ''}>${b ?? ''}`);
  return crypto.createHash('sha256').update([it.code ?? '', ident, startDay(it) ?? ''].join('|').toLowerCase()).digest('hex').slice(0, 16);
}

function composeTitle(it) {
  if (TRANSPORT.has(it.kind) || ((it.from || it.fromCode) && (it.to || it.toCode) && it.kind !== 'auto')) {
    const route = it.from || it.fromCode || it.to || it.toCode ? `${it.from ?? it.fromCode ?? '?'} → ${it.to ?? it.toCode ?? '?'}` : null;
    const t = [it.number, route].filter(Boolean).join(' ');
    if (t) return txt(t, 200);
  }
  return txt(it.name ?? it.provider ?? it.number ?? KIND_LABEL[it.kind], 200);
}

function money(value, currency) {
  if (value && typeof value === 'object') { currency = value.priceCurrency ?? currency; value = value.price ?? value.value; }
  if (value === null || value === undefined || typeof value === 'object') return null;
  const s = String(value).trim().replace(/\s/g, '');
  if (!/^\d{1,9}(?:[.,]\d{1,2})?$/.test(s)) return null;
  const amount = Math.round(Number(s.replace(',', '.')) * 100) / 100;
  const cur = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(cur) && Number.isFinite(amount) ? { amount, currency: cur } : null;
}

const httpsUrl = u => (typeof u === 'string' && /^https:\/\/[^\s<>"']{1,990}$/.test(u.trim()) ? u.trim() : null);

function evidence(obj) {
  let s;
  try { s = typeof obj === 'string' ? obj : JSON.stringify(obj, (k, v) => (k === '@context' ? undefined : v), 1); } catch { return null; }
  s = cleanText(s);
  return s.length > LIMIT.evidence ? `${s.slice(0, LIMIT.evidence)}…` : s;
}

/**
 * Dokončí položku: titulek, klíč, kontrola nejmenšího obsahu. Bez začátku a bez názvu nebo místa nemá položka cenu → null.
 * `raw` je mezitvar parserů: {kind, name, provider, number, code, start, end, from, fromCode, to, toCode, address, phone, seat, persons, price, url, state, unsure, via, evidence}.
 */
function finish(raw) {
  if (!raw?.start?.local || !KINDS.includes(raw.kind)) return null;
  if (!(raw.name || raw.from || raw.fromCode || raw.to || raw.toCode || raw.provider)) return null;
  const it = {
    kind: raw.kind, title: null, provider: txt(raw.provider, 120), number: txt(raw.number, 40), code: txt(raw.code, 60),
    start: { local: raw.start.local, offset: raw.start.offset ?? null, tz: validZone(raw.start.tz) ? raw.start.tz : null },
    end: raw.end?.local ? { local: raw.end.local, offset: raw.end.offset ?? null, tz: validZone(raw.end.tz) ? raw.end.tz : null } : null,
    from: txt(raw.from, 200), fromCode: CODE_RE.test(raw.fromCode ?? '') ? raw.fromCode : null,
    to: txt(raw.to, 200), toCode: CODE_RE.test(raw.toCode ?? '') ? raw.toCode : null,
    address: txt(raw.address, 300), phone: txt(raw.phone, 60), seat: txt(raw.seat, 80),
    persons: (raw.persons ?? []).map(p => txt(p, 120)).filter(Boolean).slice(0, 10),
    price: raw.price ?? null, url: httpsUrl(raw.url),
    state: raw.state === 'zruseno' ? 'zruseno' : 'navrh',
    unsure: [...new Set(raw.unsure ?? [])].filter(f => UNSURE_FIELDS.includes(f)),
    via: VIA.includes(raw.via) ? raw.via : 'jine', evidence: raw.evidence ?? null,
  };
  it.name = txt(raw.name, 200);
  it.title = composeTitle(it);
  if (!it.title) return null;
  it.key = itemKey(it);
  delete it.name;
  return it;
}

/* ---------- MIME (jen tolik, kolik potřebují potvrzení) ---------- */

const decodeQp = s => Buffer.from(s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, x) => String.fromCharCode(parseInt(x, 16))), 'latin1');

function partName(headers) {
  const h = `${headers['content-disposition'] ?? ''};${headers['content-type'] ?? ''}`;
  const star = /(?:^|;)\s*(?:file)?name\*=(?:[\w-]*'[\w-]*')?([^;]+)/i.exec(h)?.[1];
  if (star) { try { return txt(decodeURIComponent(star.trim().replace(/^"|"$/g, '')), 200); } catch { /* níže */ } }
  return txt(/(?:^|;)\s*(?:file)?name="?([^";]+)"?/i.exec(h)?.[1], 200);
}

/** Části e-mailu: [{type, name, data:Buffer, text|null}]. Vnořené multipart i message/rfc822, nejvýš LIMIT.parts částí. */
export function parseMime(buf, depth = 0, out = []) {
  if (out.length >= LIMIT.parts || depth > LIMIT.depth) return out;
  const s = buf.toString('latin1');
  const i = s.search(/\r?\n\r?\n/);
  const head = (i < 0 ? s : s.slice(0, i)).slice(0, 64_000).replace(/\r?\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of head.split(/\r?\n/)) {
    const m = /^([\w-]{1,60}):\s*(.*)$/.exec(line);
    if (m && !(m[1].toLowerCase() in headers)) headers[m[1].toLowerCase()] = m[2].slice(0, 2000);
  }
  const ctype = headers['content-type'] ?? 'text/plain';
  const type = ctype.split(';')[0].trim().toLowerCase();
  const body = i < 0 ? '' : s.slice(i).replace(/^\r?\n\r?\n/, '');
  const boundary = /boundary="?([^";]{1,200})"?/i.exec(ctype)?.[1];
  if (type.startsWith('multipart/') && boundary) {
    for (const chunk of body.split(`--${boundary}`).slice(1, -1)) {
      if (out.length >= LIMIT.parts) break;
      parseMime(Buffer.from(chunk.replace(/^\r?\n/, ''), 'latin1'), depth + 1, out);
    }
    return out;
  }
  const enc = (headers['content-transfer-encoding'] ?? '').trim().toLowerCase();
  const data = enc === 'base64' ? Buffer.from(body, 'base64') : enc === 'quoted-printable' ? decodeQp(body) : Buffer.from(body, 'latin1');
  if (type === 'message/rfc822') return parseMime(data, depth + 1, out);
  const charset = /charset="?([\w-]{1,40})"?/i.exec(ctype)?.[1] ?? 'utf-8';
  let text = null;
  if (/^(text\/|application\/(ics|json|ld\+json))/.test(type)) {
    try { text = new TextDecoder(charset).decode(data); } catch { text = data.toString('utf8'); }
  }
  out.push({ type, name: partName(headers), data, text });
  return out;
}

/* ---------- HTML: JSON-LD a microdata ---------- */

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = s => s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|\w{1,10});/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

/** Známé vady odesílatelů: chybějící čárka mezi objekty, chybějící hranaté závorky, čárka navíc, &quot; místo uvozovek. */
export function repairJson(t) {
  if (typeof t !== 'string' || t.length > LIMIT.html) return null;
  const tries = [t, t.replace(/&quot;/g, '"')].flatMap(x => [x, x.replace(/}\s*{/g, '},{').replace(/,(\s*[}\]])/g, '$1')]);
  for (const x of tries) for (const y of [x, `[${x}]`]) { try { return JSON.parse(y); } catch { /* další pokus */ } }
  return null;
}

function flattenLd(data) {
  const out = [];
  const walk = (x, depth) => {
    if (out.length >= LIMIT.items * 4 || depth > 4 || !x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const y of x.slice(0, 500)) walk(y, depth + 1); return; }
    if (Array.isArray(x['@graph'])) { for (const y of x['@graph'].slice(0, 500)) walk(y, depth + 1); return; }
    out.push(x);
  };
  walk(data, 0);
  return out;
}

/** Bloky <script type="application/ld+json"> nalezené lineárním průchodem. */
export function jsonLd(html) {
  const s = String(html).slice(0, LIMIT.html);
  const low = s.toLowerCase();
  const out = [];
  let i = 0, close = -1;
  for (;;) {
    const at = low.indexOf('<script', i);
    if (at < 0) break;
    if (close < at) close = low.indexOf('>', at); // pozice se jen zvyšují, takže každý znak se projde nejvýš jednou
    if (close < 0) break;
    if (close - at > 1000) { i = at + 7; continue; }
    const end = low.indexOf('</script', close);
    if (end < 0) break;
    if (/type\s*=\s*["']?application\/ld\+json/.test(low.slice(at, close))) {
      const data = repairJson(s.slice(close + 1, end).trim());
      if (data) out.push(...flattenLd(data));
    }
    i = end + 8;
  }
  return out.filter(x => x && typeof x === 'object').slice(0, LIMIT.items * 4);
}

const VOID = new Set(['meta', 'link', 'img', 'br', 'hr', 'input', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);

/**
 * Značky a text HTML v lineárním čase: značka končí prvním „>“ (nejvýš LIMIT.tag znaků), obsah script a style se přeskočí.
 * Pozice dalšího „>“ se pamatuje, takže ani tisíce neuzavřených značek nevedou ke kvadratickému hledání.
 */
const TAG_RE = /<(\/?)([a-zA-Z][\w:-]{0,40})/y;
function* htmlTokens(html) {
  const low = html.toLowerCase();
  const n = html.length;
  let i = 0, gt = -1;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { yield { text: html.slice(i) }; return; }
    if (lt > i) yield { text: html.slice(i, lt) };
    if (html.startsWith('<!--', lt)) { const e = html.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
    TAG_RE.lastIndex = lt;
    const m = TAG_RE.exec(html);
    if (!m) { yield { text: '<' }; i = lt + 1; continue; }
    if (gt < lt) gt = html.indexOf('>', lt);
    if (gt < 0) { yield { text: html.slice(lt) }; return; }
    if (gt - lt > LIMIT.tag) { yield { text: '<' }; i = lt + 1; continue; }
    const j = gt;
    const name = m[2].toLowerCase();
    const attrs = html.slice(lt + m[0].length, j);
    i = j + 1;
    if (!m[1] && (name === 'script' || name === 'style')) {
      const e = low.indexOf(`</${name}`, i);
      const g = e < 0 ? -1 : html.indexOf('>', e);
      i = g < 0 ? n : g + 1;
      continue;
    }
    yield m[1] ? { close: true, name, attrs: '', selfClosing: false } : { close: false, name, attrs, selfClosing: /\/\s*$/.test(attrs) };
  }
}

const parseAttrs = s => {
  const out = {};
  for (const m of s.matchAll(/([\w:-]{1,60})(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    const k = m[1].toLowerCase();
    if (!(k in out)) out[k] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
};

const MD_DEPTH = 200;     // hlouběji vnořené značky se přeskočí
const MD_TEXT = 2000;     // nejvýš znaků textu jedné vlastnosti
const MD_OPEN_TEXT = 8;   // nejvýš tolik textových vlastností sbírá text současně; vnořené hlouběji se ignorují
const ITEM_ATTR = /item(?:scope|prop)/i;

/**
 * Položky schema.org zapsané jako microdata (itemscope/itemprop) v lineárním čase.
 * Každá značka v zásobníku zná nejbližší položku (scope), počty otevřených značek podle jména odbaví zavírací
 * značku bez protějšku hned a text se připisuje jen krátkému seznamu rozpracovaných textových vlastností.
 * Práce na jednu značku i jeden kus textu je tedy omezená konstantou, ne hloubkou zásobníku.
 */
export function microdata(html) {
  const s = String(html).slice(0, LIMIT.html);
  if (!/itemscope/i.test(s)) return [];
  const roots = [];
  const stack = [];          // {name, scope, prop?, parent?, text?}
  const named = new Map();   // název značky → kolikrát je v zásobníku
  let texts = [];            // textové vlastnosti, které ještě sbírají text (nejvýš MD_OPEN_TEXT)
  let nodes = 0;
  const put = (o, k, v) => {
    for (const p of k.trim().split(/\s+/).slice(0, 5)) {
      if (!p || p === '__proto__') continue;
      if (!Object.hasOwn(o, p)) o[p] = v;
      else if (Array.isArray(o[p])) { if (o[p].length < 50) o[p].push(v); } else o[p] = [o[p], v];
    }
  };
  const scope = () => (stack.length ? stack[stack.length - 1].scope : null);
  const push = z => { stack.push(z); named.set(z.name, (named.get(z.name) ?? 0) + 1); };
  for (const t of htmlTokens(s)) {
    if (t.text !== undefined) {
      if (!texts.length) continue;
      for (const z of texts) z.text += t.text.slice(0, MD_TEXT - z.text.length);
      if (texts.some(z => z.text.length >= MD_TEXT)) texts = texts.filter(z => z.text.length < MD_TEXT);
      continue;
    }
    if (t.close) {
      if (!named.get(t.name)) continue; // zavírací značka bez otevírací
      let i = stack.length - 1;
      while (stack[i].name !== t.name) i--; // projde jen značky, které se touto značkou zavřou
      const closed = stack.splice(i);
      for (const z of closed) { const n = named.get(z.name) - 1; if (n) named.set(z.name, n); else named.delete(z.name); }
      for (let j = closed.length - 1; j >= 0; j--) {
        const z = closed[j];
        if (z.prop === undefined) continue;
        if (texts.includes(z)) texts = texts.filter(x => x !== z);
        put(z.parent, z.prop, decodeEntities(z.text).replace(/\s+/g, ' ').trim());
      }
      continue;
    }
    if (stack.length > MD_DEPTH) continue;
    // značka bez itemscope a itemprop jen drží místo v zásobníku; atributy se čtou jen u těch, které nesou data
    if (!ITEM_ATTR.test(t.attrs)) { if (!VOID.has(t.name) && !t.selfClosing) push({ name: t.name, scope: scope() }); continue; }
    const a = parseAttrs(t.attrs);
    const empty = VOID.has(t.name) || t.selfClosing;
    const o = scope();
    if ('itemscope' in a) {
      if (++nodes > 2000) break;
      const n = { '@type': (a.itemtype ?? '').split('/').pop() };
      if (a.itemprop && o) put(o, a.itemprop, n); else if (!a.itemprop) roots.push(n);
      if (!empty) push({ name: t.name, scope: n });
    } else if (a.itemprop !== undefined && o) {
      const v = a.content ?? a.href ?? a.src ?? a.datetime;
      if (v !== undefined) { put(o, a.itemprop, v); if (!empty) push({ name: t.name, scope: o }); } else if (!empty && texts.length < MD_OPEN_TEXT) {
        const z = { name: t.name, scope: o, parent: o, prop: a.itemprop, text: '' };
        push(z);
        texts.push(z);
      } else if (!empty) push({ name: t.name, scope: o });
    } else if (!empty) push({ name: t.name, scope: o });
  }
  return roots.slice(0, LIMIT.items * 4);
}

/* ---------- rezervace schema.org → položka ---------- */

const RES_KIND = {
  FlightReservation: 'let', LodgingReservation: 'ubytovani', TrainReservation: 'vlak', BusReservation: 'autobus', BoatReservation: 'jine',
  RentalCarReservation: 'auto', EventReservation: 'akce', FoodEstablishmentReservation: 'akce',
};
const statusOf = s => {
  const v = String((s && typeof s === 'object' ? s['@id'] ?? s.name : s) ?? '').split('/').pop().toLowerCase();
  return /cancel/.test(v) ? 'zruseno' : 'potvrzeno';
};
function addressOf(x) {
  const a = first(x)?.address;
  if (typeof a === 'string') return txt(a, 300);
  if (!a || typeof a !== 'object') return null;
  const country = a.addressCountry && typeof a.addressCountry === 'object' ? a.addressCountry.name : a.addressCountry;
  return txt([a.streetAddress, [a.postalCode, a.addressLocality].filter(v => typeof v === 'string' || typeof v === 'number').join(' '), country].filter(v => typeof v === 'string' && v.trim()).join(', '), 300);
}

/** Rezervace schema.org (JSON-LD nebo microdata) → položka, nebo null. */
export function fromReservation(r, via) {
  const kind = RES_KIND[typeName(r)];
  if (!kind) return null;
  const f = first(r.reservationFor);
  const raw = {
    kind, via, code: txt(r.reservationNumber ?? r.reservationId, 60), persons: [r.underName].flat().map(nameOf).filter(Boolean),
    state: statusOf(r.reservationStatus), price: money(r.totalPrice ?? r.price, r.priceCurrency), url: httpsUrl(r.modifyReservationUrl ?? r.checkinUrl ?? r.url), unsure: [],
  };
  let a = null, b = null;
  if (kind === 'let') {
    const air = first(f.airline ?? f.provider), dep = first(f.departureAirport), arr = first(f.arrivalAirport);
    a = parseTime(f.departureTime); b = parseTime(f.arrivalTime);
    const iata = txt(air.iataCode, 3);
    const num = String(txt(f.flightNumber, 20) ?? '').replace(new RegExp(`^${iata ?? '~'}\\s*`, 'i'), '');
    Object.assign(raw, { provider: nameOf(air), number: [iata, num].filter(Boolean).join(' ') || null, from: txt(dep.name), fromCode: txt(dep.iataCode, 8), to: txt(arr.name), toCode: txt(arr.iataCode, 8), seat: txt(r.airplaneSeat, 40) });
  } else if (kind === 'vlak' || kind === 'autobus' || typeName(r) === 'BoatReservation') {
    const [p, q] = { vlak: ['departureStation', 'arrivalStation'], autobus: ['departureBusStop', 'arrivalBusStop'], jine: ['departureBoatTerminal', 'arrivalBoatTerminal'] }[kind];
    const seat = first(first(r.reservedTicket).ticketedSeat);
    a = parseTime(f.departureTime); b = parseTime(f.arrivalTime);
    Object.assign(raw, {
      provider: nameOf(f.provider ?? f.trainCompany ?? f.busCompany ?? r.provider), number: txt(f.trainNumber ?? f.busNumber ?? f.trainName ?? f.busName, 40),
      from: nameOf(f[p] ?? f.departureStation), to: nameOf(f[q] ?? f.arrivalStation),
      seat: txt([seat.seatSection && `vůz ${txt(seat.seatSection, 10)}`, seat.seatNumber && `místo ${txt(seat.seatNumber, 10)}`].filter(Boolean).join(', '), 80),
    });
  } else if (kind === 'ubytovani') { // schema.org zná checkinTime, dokumentace Gmailu checkinDate: čte se obojí
    a = parseTime(r.checkinTime ?? r.checkinDate); b = parseTime(r.checkoutTime ?? r.checkoutDate);
    Object.assign(raw, { name: txt(f.name), address: addressOf(f), phone: txt(f.telephone, 60) });
  } else if (kind === 'auto') {
    a = parseTime(r.pickupTime); b = parseTime(r.dropoffTime);
    Object.assign(raw, { name: txt(f.name), provider: nameOf(f.rentalCompany ?? r.provider), from: nameOf(r.pickupLocation), to: nameOf(r.dropoffLocation), address: addressOf(r.pickupLocation) });
  } else {
    a = parseTime(f.startDate ?? r.startTime); b = parseTime(f.endDate ?? r.endTime);
    Object.assign(raw, { name: txt(f.name), address: txt([nameOf(f.location), addressOf(f.location) ?? addressOf(f)].filter(Boolean).join(', '), 300) });
  }
  raw.start = a; raw.end = b;
  if (a?.unsure || a?.offset === 'Z') raw.unsure.push('start');
  if (b?.unsure || b?.offset === 'Z') raw.unsure.push('end');
  raw.evidence = evidence(r);
  return finish(raw);
}

/* ---------- .ics (RFC 5545) ---------- */

/** Události VEVENT: rozbalení řádků, TZID u začátku i konce zvlášť, VALARM se přeskočí, odescapování. */
export function parseIcs(text) {
  const out = [];
  let ev = null, nested = 0;
  for (const line of String(text).slice(0, LIMIT.ics).replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    if (line.length > 10_000) continue;
    if (/^BEGIN:VEVENT$/i.test(line)) { ev = { lines: [] }; nested = 0; continue; }
    if (!ev) continue;
    if (/^END:VEVENT$/i.test(line)) { out.push(ev); ev = null; if (out.length >= LIMIT.items) break; continue; }
    if (/^BEGIN:/i.test(line)) { nested++; continue; } // VALARM má vlastní DESCRIPTION
    if (/^END:/i.test(line)) { nested--; continue; }
    if (nested) continue;
    const m = /^([\w-]{1,60})((?:;[\w-]{1,60}=(?:"[^"]{0,200}"|[^:;"]{0,200}))*):(.*)$/.exec(line);
    if (!m) continue;
    const k = m[1].toUpperCase();
    if (ev.lines.length < 60) ev.lines.push(line.slice(0, 500));
    if (/^DT(START|END)$/.test(k)) ev[k] = { v: m[3].trim(), tz: /TZID="?([^";:]+)/i.exec(m[2])?.[1] ?? null };
    else ev[k] = m[3].replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
  }
  return out.filter(e => e.DTSTART);
}

function icsTime(d) {
  const m = d && /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(?:\d\d)?(Z)?)?$/.exec(d.v);
  if (!m) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  if (!isDay(day)) return null;
  if (!m[4]) return { local: day, offset: null, tz: null };
  const local = `${day}T${m[4]}:${m[5]}`;
  if (!validLocal(local)) return null;
  if (!m[6]) return { local, offset: null, tz: validZone(d.tz) ? d.tz : null };
  // čas v UTC: potvrzení pásmo odjezdu nenese, převede se do českého času a označí jako nejistý
  const iso = `${local}:00Z`;
  return { local: inZone(iso, 'Europe/Prague'), offset: zoneOffset(iso, 'Europe/Prague'), tz: 'Europe/Prague', converted: true };
}

function icsKind(e, route) {
  const hint = normText(`${e.SUMMARY ?? ''} ${e.DESCRIPTION ?? ''} ${e.LOCATION ?? ''} ${e.UID ?? ''}`).slice(0, 4000);
  if (/\b(let|flight|letiste|airport|boarding)\b/.test(hint)) return 'let';
  if (/\b(autobus|bus|flixbus|regiojet bus)\b/.test(hint)) return 'autobus';
  if (/\b(vlak|train|nadrazi|station|regiojet|leo express|railjet|ceske drahy|cd\.cz)\b|hl\.\s?n\./.test(hint)) return 'vlak';
  return route ? 'jine' : 'akce';
}

export function fromIcsEvent(e) {
  const a = icsTime(e.DTSTART), b = icsTime(e.DTEND);
  const summary = txt(e.SUMMARY, 200), desc = String(e.DESCRIPTION ?? '').slice(0, 4000);
  const route = summary && (/^(?:.{0,80}?:\s*)?(.{1,100}?)\s*(?:→|➞|->|–>)\s*(.{1,100}?)(?:\s*\[.*)?$/.exec(summary) ?? /From (.{1,100}?),? to (.{1,100}?)(?:,\s*seat\b.*)?$/i.exec(summary));
  const kind = icsKind(e, !!route);
  const location = txt(e.LOCATION, 300);
  const raw = {
    kind, via: 'ics', name: summary, from: route?.[1] ?? null, to: route?.[2] ?? null, start: a, end: b,
    code: txt(/(?:rezervace|jízdenk[ay]|booking|reservation|kód transakce|confirmation)[^\n:]{0,40}:\s*([A-Z0-9]{5,20})\b/i.exec(desc)?.[1], 60),
    address: location && !/^-?\d+\.\d+,\s*-?\d+\.\d+$/.test(location) ? location : null,
    state: /CANCELLED/i.test(e.STATUS ?? '') ? 'zruseno' : 'potvrzeno', url: httpsUrl(e.URL),
    unsure: ['kind'], evidence: evidence(e.lines.join('\n')),
  };
  if (a?.converted) raw.unsure.push('start');
  if (b?.converted) raw.unsure.push('end');
  return finish(raw);
}

export const fromIcs = text => parseIcs(text).map(fromIcsEvent).filter(Boolean);

/* ---------- ZIP a .pkpass ---------- */

/** Obsah ZIPu jako Map(název → () => Buffer) s limity velikosti; poškozený soubor → chyba. */
export function readZip(b, limit = LIMIT.zipEntry) {
  let i = b.length - 22;
  const stop = Math.max(0, b.length - 22 - 65_535);
  while (i >= stop && b.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < stop) throw new Error('není ZIP');
  let p = b.readUInt32LE(i + 16);
  let n = Math.min(b.readUInt16LE(i + 10), LIMIT.zipFiles);
  const out = new Map();
  while (n-- > 0 && p + 46 <= b.length && b.readUInt32LE(p) === 0x02014b50) {
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), usize = b.readUInt32LE(p + 24);
    const nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), kl = b.readUInt16LE(p + 32), off = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, Math.min(b.length, p + 46 + nl));
    p += 46 + nl + xl + kl;
    if (off + 30 > b.length || usize > limit) continue;
    const start = off + 30 + b.readUInt16LE(off + 26) + b.readUInt16LE(off + 28);
    if (start + csize > b.length) continue;
    const data = b.subarray(start, start + csize);
    out.set(name, () => (method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: limit })));
  }
  return out;
}

/** Povinná část palubního kódu IATA BCBP. Rok v ní není, jen pořadí dne v roce. */
function bcbp(k) {
  if (typeof k !== 'string' || !/^M\d/.test(k) || k.length < 60) return null;
  const day = Number(k.slice(44, 47));
  return { code: k.slice(23, 30).trim(), from: k.slice(30, 33).trim(), to: k.slice(33, 36).trim(), number: `${k.slice(36, 39).trim()} ${parseInt(k.slice(39, 44), 10)}`, day: day >= 1 && day <= 366 ? day : null, seat: k.slice(48, 52).replace(/^0+/, '').trim() };
}

/** Čas z .pkpass: s posunem a pásmem se převede na místní čas pásma (vydavatelé píší i UTC), jinak zůstane, jak je. */
function passTime(v, tz) {
  const t = parseTime(v);
  if (!t) return null;
  if (t.offset && validZone(tz) && t.local.length > 10) {
    const iso = `${t.local}:00${t.offset === 'Z' ? 'Z' : t.offset}`;
    return { local: inZone(iso, tz), offset: zoneOffset(iso, tz), tz };
  }
  return t;
}

export function fromPkpass(buf, { now = Date.now() } = {}) {
  let j;
  try {
    const entry = readZip(buf).get('pass.json');
    if (!entry) return null;
    j = JSON.parse(entry().toString('utf8').replace(/^﻿/, ''));
  } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const s = j.semantics && typeof j.semantics === 'object' ? j.semantics : {};
  const bp = j.boardingPass, ev = j.eventTicket;
  const kind = bp ? { PKTransitTypeAir: 'let', PKTransitTypeTrain: 'vlak', PKTransitTypeBus: 'autobus' }[bp.transitType] ?? 'jine' : ev ? 'akce' : null;
  if (!kind) return null;
  const prim = Array.isArray(bp?.primaryFields) ? bp.primaryFields : [];
  const codes = Array.isArray(j.barcodes) ? j.barcodes : [j.barcode];
  const bc = bcbp(codes.find(x => x && typeof x === 'object')?.message);
  const ei = s.eventStartDateInfo && typeof s.eventStartDateInfo === 'object' ? s.eventStartDateInfo : {};
  const exact = s.originalDepartureDate ?? s.currentDepartureDate ?? ei.date ?? s.eventStartDate;
  const rel = j.relevantDate ?? (Array.isArray(j.relevantDates) ? j.relevantDates[0]?.date ?? j.relevantDates[0]?.startDate : null);
  let a = passTime(exact ?? rel, s.departureLocationTimeZone ?? ei.timeZone);
  const b = passTime(s.originalArrivalDate ?? s.currentArrivalDate ?? s.eventEndDate, s.destinationLocationTimeZone);
  if (!a && bc?.day) { // jen den v roce: nejbližší takový den od týdne zpět do budoucna
    const at = y => Date.UTC(y, 0, bc.day);
    const y = new Date(now).getUTCFullYear();
    a = { local: new Date(at(y) >= now - 7 * 86_400_000 ? at(y) : at(y + 1)).toISOString().slice(0, 10), offset: null };
  }
  const pn = s.passengerName && typeof s.passengerName === 'object' ? [s.passengerName.givenName, s.passengerName.familyName].filter(v => typeof v === 'string').join(' ') : null;
  const raw = {
    kind, via: 'pkpass', name: txt(s.eventName ?? (bp ? null : j.description)), provider: txt(s.transitProvider ?? j.organizationName, 120),
    number: txt(s.flightCode ?? s.vehicleNumber ?? bc?.number, 40),
    from: txt(s.departureStationName ?? s.departureAirportName ?? prim[0]?.label), fromCode: txt(s.departureAirportCode ?? bc?.from, 8),
    to: txt(s.destinationStationName ?? s.destinationAirportName ?? prim[1]?.label), toCode: txt(s.destinationAirportCode ?? bc?.to, 8),
    start: a, end: b, code: txt(s.confirmationNumber ?? bc?.code, 60), persons: pn ? [pn] : [],
    seat: txt(Array.isArray(s.seats) ? s.seats[0]?.seatNumber : null, 40) ?? txt(bc?.seat, 40), address: txt(s.venueName, 300),
    state: j.voided === true ? 'zruseno' : 'potvrzeno',
    unsure: exact ? [] : ['start'], // relevantDate bývá čas nástupu a nese posun vydavatele
    evidence: evidence({ ...s, organizationName: j.organizationName, description: j.description, relevantDate: j.relevantDate, transitType: bp?.transitType, primaryFields: prim.slice(0, 4) }),
  };
  return finish(raw);
}

/* ---------- celé zdroje ---------- */

/** Položky z jednoho HTML: JSON-LD i microdata. */
export function fromHtml(html) {
  return [...jsonLd(html).map(r => fromReservation(r, 'jsonld')), ...microdata(html).map(r => fromReservation(r, 'microdata'))].filter(Boolean);
}

/** Sloučí položky se stejným klíčem; přednost má jistější údaj. Seřazeno podle začátku. */
function unique(items) {
  const out = new Map();
  for (const it of items) {
    if (!it) continue;
    const had = out.get(it.key);
    if (!had || (had.unsure.length && !it.unsure.length)) out.set(it.key, it);
  }
  return [...out.values()].sort((a, b) => a.start.local.localeCompare(b.start.local)).slice(0, LIMIT.items);
}

/** Celý e-mail (.eml) v původní podobě: HTML části, přílohy .ics a .pkpass. */
export function fromMail(buf, { now = Date.now() } = {}) {
  const found = [];
  for (const p of parseMime(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8'))) {
    if (p.type === 'text/html' && p.text) found.push(...fromHtml(p.text));
    else if (p.type === 'text/calendar' || p.type === 'application/ics' || /\.ics$/i.test(p.name ?? '')) found.push(...fromIcs(p.text ?? p.data.toString('utf8')));
    else if (p.type === 'application/vnd.apple.pkpass' || /\.pkpass$/i.test(p.name ?? '')) found.push(fromPkpass(p.data, { now }));
    else if (/^application\/(ld\+)?json$/.test(p.type) && p.text) { const d = repairJson(p.text); if (d) found.push(...flattenLd(d).map(r => fromReservation(r, 'jsonld'))); }
  }
  return unique(found);
}

/** Soubor podle názvu a obsahu: .eml, .ics, .pkpass, .html, .json. Nic nerozpoznaného → []. */
export function fromFile({ name = '', buffer, now = Date.now() }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > LIMIT.file) return [];
  const n = String(name).toLowerCase();
  const head = buffer.subarray(0, 4096).toString('latin1');
  if (/\.pkpass$/.test(n) || head.startsWith('PK\x03\x04')) return unique([fromPkpass(buffer, { now })]);
  const text = () => buffer.toString('utf8').replace(/^﻿/, '');
  if (/\.ics$/.test(n) || /^\s*BEGIN:VCALENDAR/i.test(head)) return unique(fromIcs(text()));
  if (/\.(eml|mht|mhtml)$/.test(n) || /^(?:[\w-]{1,60}:[^\n]*\r?\n(?:[ \t][^\n]*\r?\n)*){2,}/.test(head) && /^(content-type|mime-version|from|subject|received|return-path|date):/im.test(head)) return fromMail(buffer, { now });
  if (/\.json$/.test(n) || /^\s*[[{]/.test(head)) { const d = repairJson(text()); return d ? unique(flattenLd(d).map(r => fromReservation(r, 'jsonld'))) : []; }
  if (/\.html?$/.test(n) || /<html|<script|itemscope/i.test(head)) return unique(fromHtml(text()));
  return [];
}

/* ---------- položky z jiných modulů (pošta, AI) ---------- */

/** Místo jako název a kód: „Praha Ruzyně (PRG)“ → {name:'Praha Ruzyně', code:'PRG'}, „PRG“ → kód. */
function place2(name, code) {
  const c = typeof code === 'string' && CODE_RE.test(code.trim().toUpperCase()) ? code.trim().toUpperCase() : null;
  if (typeof name !== 'string') return { name: null, code: c };
  const n = name.trim();
  if (/^[A-Z]{3}$/.test(n)) return { name: null, code: c ?? n };
  const m = /^(.{1,200}?)\s*\(([A-Z]{3,4})\)$/.exec(n);
  return m ? { name: m[1], code: c ?? m[2] } : { name: n, code: c };
}

const OLD_KIND = { let: 'let', vlak: 'vlak', autobus: 'autobus', lod: 'jine', jizda: 'jine', ubytovani: 'ubytovani', auto: 'auto', akce: 'akce', restaurace: 'akce', udalost: 'akce' };

function timeIn(v, offset, tz) {
  if (v && typeof v === 'object' && typeof (v.local ?? v.t) === 'string') {
    const local = v.local ?? v.t;
    if (!validLocal(local)) return null;
    return { local, offset: normOffset(typeof v.offset === 'string' ? v.offset : null), tz: validZone(v.tz) ? v.tz : null, unsure: v.unsure === true };
  }
  const t = parseTime(v);
  if (!t) return null;
  return { local: t.local, offset: t.offset ?? normOffset(typeof offset === 'string' ? offset : null), tz: validZone(tz) ? tz : null, unsure: t.unsure };
}

/**
 * Položka od jiného modulu (pošta, AI, dokumenty) → čistá položka, nebo null. Bere tvar kolekce tripItems
 * ({kind, title, start:{local,offset,tz}|'2027-03-04T06:15+01:00', …}) i tvar z podkladů ({druh, nazev, od, od_posun, …}).
 * Všechny texty se pročistí a zkrátí, stav je vždy návrh (nebo zrušeno).
 */
export function normalizeItem(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const kindIn = x.kind ?? x.druh;
  const kind = KINDS.includes(kindIn) ? kindIn : OLD_KIND[kindIn] ?? (typeof kindIn === 'string' ? 'jine' : null);
  if (!kind) return null;
  const start = timeIn(x.start ?? x.od, x.od_posun, x.tz);
  const end = timeIn(x.end ?? x.do, x.do_posun, x.tz);
  let unsure = Array.isArray(x.unsure) ? x.unsure.filter(f => typeof f === 'string') : x.unsure === true || x.nejiste === true ? ['start', 'end'] : [];
  if (start?.unsure) unsure.push('start');
  if (end?.unsure) unsure.push('end');
  if (!KINDS.includes(kindIn)) unsure.push('kind');
  const priceIn = x.price && typeof x.price === 'object' ? x.price : { price: x.cena ?? x.price, priceCurrency: x.mena ?? x.currency };
  const from = place2(x.from ?? x.odkud, x.fromCode ?? x.odkud_kod), to = place2(x.to ?? x.kam, x.toCode ?? x.kam_kod);
  let number = x.number ?? x.spoj;
  // „Let XV 110“ od jiného modulu: číslo spoje je v názvu
  if (TRANSPORT.has(kind) && !number && typeof x.title === 'string') number = /^(?:let|vlak|autobus|bus|spoj)\s+([A-Z0-9]{1,4} ?\d{1,5}[A-Z]?)$/i.exec(x.title.trim())?.[1] ?? null;
  const raw = {
    kind, name: x.title ?? x.nazev ?? x.name, provider: x.provider ?? x.dopravce, number, code: x.code ?? x.kod,
    start: start && { local: start.local, offset: start.offset, tz: start.tz }, end: end && { local: end.local, offset: end.offset, tz: end.tz },
    from: from.name, fromCode: from.code, to: to.name, toCode: to.code,
    address: x.address ?? x.adresa, phone: x.phone ?? x.telefon, seat: x.seat ?? x.misto,
    persons: (Array.isArray(x.persons ?? x.osoby) ? x.persons ?? x.osoby : []).slice(0, 10),
    price: priceIn.amount !== undefined ? money(priceIn.amount, priceIn.currency) : money(priceIn.price, priceIn.priceCurrency),
    url: x.url ?? x.odkaz, state: x.state === 'zruseno' || x.stav === 'zruseno' || x.cancelled === true ? 'zruseno' : 'potvrzeno',
    via: VIA.includes(x.via) ? x.via : x.zdroj === 'ai' || x.ai ? 'ai' : VIA.includes(x.zdroj) ? x.zdroj : 'jine',
    unsure, evidence: typeof x.evidence === 'string' ? evidence(x.evidence) : null,
  };
  // u přeposlaného titulku z tvaru kolekce se trasa skládá znovu, takže název bere jen u položek bez trasy
  if (TRANSPORT.has(kind) && (raw.from || raw.to)) raw.name = null;
  const it = finish(raw);
  if (!it) return null;
  if (typeof x.title === 'string' && txt(x.title, 200) && !(TRANSPORT.has(kind) && (raw.from || raw.to))) it.title = txt(x.title, 200);
  it.docIds = (Array.isArray(x.docIds) ? x.docIds : []).filter(d => typeof d === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(d)).slice(0, 20);
  return it;
}

/* ---------- cesty: rozsah, seskupení, kontrola ---------- */

const live = it => it && !it.deletedAt && it.state !== 'zruseno';

/** Rozsah dní cesty: ruční od–do a všechny nezrušené položky. */
export function tripRange(trip, items) {
  const days = [];
  if (isDay(trip?.from)) days.push(trip.from);
  if (isDay(trip?.to)) days.push(trip.to);
  for (const it of items.filter(live)) { days.push(startDay(it)); days.push(endDay(it)); }
  const ok = days.filter(isDay).sort();
  return ok.length ? { from: ok[0], to: ok.at(-1) } : null;
}

const DROP = /\b(hl|hlavni|nadrazi|n|letiste|airport|aeroporto|flughafen|station|stanice|terminal|bus|autobusove|autobusova|zastavka|international|intl|mezinarodni)\b/g;
const placeWord = s => normText(s).replace(/[.,()/]/g, ' ').replace(DROP, ' ').replace(/\s+/g, ' ').trim().split(' ')[0] ?? '';

/** Stejné místo? Kódy se porovnají přesně, názvy podle prvního významného slova. Neznámé = ano (nehlásit zbytečně). */
export function samePlace(a, b) {
  if (a.code && b.code) return a.code === b.code;
  if (!a.name || !b.name) return true;
  const x = placeWord(a.name), y = placeWord(b.name);
  if (!x || !y) return true;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

/**
 * Návrhy seskupení: položky bez cesty blízko existující cesty (nejvýš `gap` dní) → přidat; ostatní blízko sebe → nová cesta.
 * → [{type:'pridat', tripId, itemIds} | {type:'nova', itemIds, from, to, title}]
 */
export function suggestTrips(items, trips, { gap = 2 } = {}) {
  const liveTrips = trips.filter(t => !t.deletedAt);
  const tripIds = new Set(liveTrips.map(t => t.id));
  const free = items.filter(it => live(it) && !tripIds.has(it.tripId)).sort((a, b) => a.start.local.localeCompare(b.start.local));
  const out = [];
  const used = new Set();
  for (const t of liveTrips) {
    const r = tripRange(t, items.filter(it => it.tripId === t.id));
    if (!r) continue;
    const near = free.filter(it => !used.has(it.id) && diffDays(endDay(it), r.from) <= gap && diffDays(r.to, startDay(it)) <= gap);
    if (near.length) { near.forEach(it => used.add(it.id)); out.push({ type: 'pridat', tripId: t.id, itemIds: near.map(it => it.id) }); }
  }
  let group = [];
  let until = null;
  const flush = () => {
    if (group.length >= 2) {
      const dest = group.find(it => TRANSPORT.has(it.kind) && (it.to || it.toCode)) ?? group.find(it => it.kind === 'ubytovani') ?? group[0];
      const where = TRANSPORT.has(dest.kind) ? dest.to ?? dest.toCode : dest.kind === 'ubytovani' ? (dest.address?.split(',').map(s => s.trim()).filter(Boolean).at(-2)?.replace(/^\d[\d\s-]*\s/, '') ?? dest.title) : dest.title;
      out.push({ type: 'nova', itemIds: group.map(it => it.id), from: startDay(group[0]), to: group.map(endDay).sort().at(-1), title: txt(where, 120) });
    }
    group = [];
    until = null;
  };
  for (const it of free.filter(x => !used.has(x.id))) {
    if (until && diffDays(until, startDay(it)) > gap) flush();
    group.push(it);
    until = [until, endDay(it)].filter(Boolean).sort().at(-1);
  }
  flush();
  return out;
}

const czDay = day => { const [y, m, d] = day.split('-').map(Number); return `${d}. ${m}. ${y}`; };
const czRange = (a, b) => (a === b ? czDay(a) : `${czDay(a)} – ${czDay(b)}`);
const place = (name, code) => (name && code ? `${name} (${code})` : name ?? code ?? '?');

/**
 * Kontrola cesty (vše jen spočítané, nic se neukládá):
 *  - chybějící noc: noc mezi prvním a posledním dnem bez ubytování a bez nočního spoje,
 *  - chybějící přesun: příjezd do jednoho místa a další odjezd z jiného,
 *  - doklady a pojištění z Dokumentů (`docs` = seznam dokumentů; null = soukromá část je zamčená; undefined = modul chybí).
 * → [{code, level:'good'|'info'|'warn', text, from?, to?}]
 */
export function checkTrip({ trip, items, docs, today }) {
  const all = items.filter(it => !it.deletedAt);
  const ok = all.filter(it => it.state === 'potvrzeno');
  const out = [];
  const range = tripRange(trip, ok.length ? ok : all.filter(live));
  if (!range) return { range: null, findings: [{ code: 'prazdna', level: 'info', text: 'Cesta zatím nemá žádnou potvrzenou položku ani termín.' }] };
  const proposals = all.filter(it => it.state === 'navrh').length;
  if (proposals) out.push({ code: 'navrhy', level: 'info', text: `${proposals === 1 ? '1 položka čeká' : proposals < 5 ? `${proposals} položky čekají` : `${proposals} položek čeká`} na potvrzení; do kontroly se zatím nepočítá.` });

  // noci: d je noc ze dne d na d+1
  const covered = d => ok.some(it => {
    const s = startDay(it), e = endDay(it);
    if (it.kind === 'ubytovani') return s <= d && d < (e > s ? e : addDays(s, 1));
    return TRANSPORT.has(it.kind) && s <= d && e > d;
  });
  const missing = [];
  for (let d = range.from; d < range.to; d = addDays(d, 1)) if (!covered(d)) missing.push(d);
  if (ok.length && missing.length && missing.length <= 60) {
    const runs = [];
    for (const d of missing) { const last = runs.at(-1); if (last && addDays(last[1], 1) === d) last[1] = d; else runs.push([d, d]); }
    for (const [a, b] of runs) {
      out.push({ code: 'noc', level: 'warn', from: a, to: b, text: a === b ? `Chybí ubytování na noc ${czDay(a)} → ${czDay(addDays(a, 1))}.` : `Chybí ubytování na noci ${czDay(a)} až ${czDay(addDays(b, 1))}.` });
    }
  } else if (ok.length && range.from < range.to) out.push({ code: 'noci', level: 'good', text: 'Na každou noc cesty je ubytování nebo noční spoj.' });

  // přesuny mezi spoji
  const legs = ok.filter(it => TRANSPORT.has(it.kind)).sort((a, b) => instant(a.start) - instant(b.start) || a.start.local.localeCompare(b.start.local));
  for (let i = 1; i < legs.length; i++) {
    const a = legs[i - 1], b = legs[i];
    if (samePlace({ name: a.to, code: a.toCode }, { name: b.from, code: b.fromCode })) continue;
    const bridged = ok.some(it => it.kind === 'auto' && startDay(it) <= startDay(b) && endDay(it) >= endDay(a));
    if (bridged) continue;
    out.push({ code: 'presun', level: 'warn', text: `Chybí přesun: ${KIND_LABEL[a.kind].toLowerCase()} končí v ${place(a.to, a.toCode)}, ${KIND_LABEL[b.kind].toLowerCase()} ${czDay(startDay(b))} odjíždí z ${place(b.from, b.fromCode)}.` });
  }
  if (legs.length >= 2) {
    const a = legs[0], z = legs.at(-1);
    if (!samePlace({ name: a.from, code: a.fromCode }, { name: z.to, code: z.toCode })) out.push({ code: 'navrat', level: 'info', text: `Cesta končí v ${place(z.to, z.toCode)}, začínala v ${place(a.from, a.fromCode)}. Je to tak správně?` });
  }

  // doklady a pojištění (Dokumenty, soukromá část)
  if (docs === undefined) out.push({ code: 'bez-dokumentu', level: 'info', text: 'Platnost dokladů a pojištění se zkontroluje, až budete mít v aplikaci Dokumenty.' });
  else if (docs === null) out.push({ code: 'zamceno', level: 'info', text: 'Doklady a pojištění se zkontrolují po odemčení soukromé části.' });
  else {
    const valid = docs.filter(d => d && !d.deletedAt && isDay(d.validTo));
    const ids = valid.filter(d => d.kind === 'doklad');
    if (!ids.length) out.push({ code: 'doklad-chybi', level: 'info', text: 'V Dokumentech není žádný doklad s datem platnosti. Přidejte pas nebo občanský průkaz s platností, ať jde hlídat.' });
    for (const d of ids) {
      const title = txt(d.title, 120) ?? 'Doklad';
      if (d.validTo < range.to) out.push({ code: 'doklad', level: 'warn', text: `${title} platí jen do ${czDay(d.validTo)}, cesta končí ${czDay(range.to)}.` });
      else if (diffDays(range.to, d.validTo) < 183) out.push({ code: 'doklad-brzy', level: 'info', text: `${title} platí do ${czDay(d.validTo)}. Některé země chtějí platnost ještě několik měsíců po návratu.` });
      else out.push({ code: 'doklad-ok', level: 'good', text: `${title} platí do ${czDay(d.validTo)}.` });
    }
    const policies = valid.filter(d => d.kind === 'pojistka' && d.validTo >= range.to && (!isDay(d.date) || d.date <= range.from));
    const travel = policies.filter(d => /cest|travel|zahranic/.test(normText(`${d.title ?? ''} ${(Array.isArray(d.tags) ? d.tags : []).join(' ')}`)));
    if (travel.length) out.push({ code: 'pojisteni', level: 'good', text: `Cestovní pojištění ${txt(travel[0].title, 120) ?? ''} platí po celou cestu (do ${czDay(travel[0].validTo)}).`.replace('  ', ' ') });
    else if (policies.length) out.push({ code: 'pojisteni-jine', level: 'info', text: `Pojistka ${txt(policies[0].title, 120) ?? ''} platí po celou cestu; zkontrolujte, že kryje i cesty.`.replace('  ', ' ') });
    else out.push({ code: 'pojisteni-chybi', level: 'info', text: 'V Dokumentech jsem nenašel pojištění platné po celou cestu. Pokud jedete do zahraničí, zvažte cestovní pojištění.' });
  }
  if (range.to < today) out.unshift({ code: 'probehla', level: 'info', text: `Cesta proběhla (${czRange(range.from, range.to)}).` });
  return { range, findings: out };
}

export const czechDay = czDay;
