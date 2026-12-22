// Cestovní potvrzení v e-mailu bez AI: strukturovaná data schema.org (JSON-LD, microdata), jízdenka v .ics a palubní
// vstupenka .pkpass. Výsledek je jen návrh pro modul Cesty (cesty.propose): takový e-mail může poslat kdokoli.
// Místní čas se ukládá tak, jak je na potvrzení, posun zvlášť; nic se nepřepočítává na čas serveru.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { leaves, partText, entities, clean } from './mime.js';
import { ICS_LINE } from './invite.js';

const LIMIT_HTML = 1_000_000;

/* ---------- JSON-LD ---------- */

/** Známé vady odesílatelů: chybějící čárka mezi objekty, chybějící hranaté závorky, čárka navíc, &quot;. */
function repairJson(t) {
  const variants = [t, t.replace(/&quot;/g, '"')].flatMap(x => [x, x.replace(/}\s*{/g, '},{').replace(/,(\s*[}\]])/g, '$1')]);
  for (const x of variants) for (const y of [x, `[${x}]`]) { try { return JSON.parse(y); } catch { /* další pokus */ } }
  return null;
}

// Rozbor HTML jde jedním průchodem přes indexOf, bez regulárních výrazů nad celým textem: HTML posílá kdokoli
// a výraz, který se při chybějícím „>“ nebo „</script>“ vrací, by na desítky sekund zastavil celý server.
const LD_TYPE = /^<script\b[^>]*?\btype\s*=\s*["']?application\/ld\+json\b/;

export function jsonLd(html) {
  const out = [];
  const low = html.toLowerCase();
  if (!low.includes('ld+json')) return out;
  for (let i = 0, n = 0; n < 200; n++) {
    const a = low.indexOf('<script', i);
    if (a < 0) break;
    const g = low.indexOf('>', a);
    if (g < 0) break; // neuzavřená značka sahá do konce textu
    const e = low.indexOf('</script', g + 1);
    if (e < 0) break; // obsah skriptu bez konce: dál už žádná data nejsou
    i = e + 8;
    if (!LD_TYPE.test(low.slice(a, Math.min(g, a + 4000)))) continue;
    if (e - g > 200_000) continue;
    const d = repairJson(html.slice(g + 1, e).trim());
    if (d) out.push(...[d].flat(9).flatMap(x => (x && Array.isArray(x['@graph']) ? x['@graph'] : [x])));
  }
  return out.filter(x => x && typeof x === 'object').slice(0, 50);
}

/* ---------- microdata ---------- */

const EMPTY_TAGS = new Set(['meta', 'link', 'img', 'br', 'hr', 'input', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);
const attrs = s => Object.fromEntries([...s.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)].slice(0, 50).map(m => [m[1].toLowerCase(), entities(m[2] ?? m[3] ?? m[4] ?? '')]));

/**
 * Značky HTML jedním průchodem: {text} nebo {end, name, attrs}. Komentáře, <script> a <style> se přeskočí.
 * Neuzavřená značka, komentář nebo skript sahá do konce textu (jako v prohlížeči), takže se nic neprohledává znovu.
 */
function* htmlTokens(s) {
  const low = s.toLowerCase(), n = s.length;
  let i = 0;
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { yield { text: s.slice(i) }; return; }
    if (lt > i) yield { text: s.slice(i, lt) };
    i = lt;
    if (s.startsWith('<!--', i)) { const e = s.indexOf('-->', i + 4); if (e < 0) return; i = e + 3; continue; }
    let j = i + 1;
    const end = s[j] === '/';
    if (end) j++;
    const ns = j;
    if (!/[a-z]/i.test(s[j] ?? '')) { yield { text: '<' }; i++; continue; }
    while (j < n && /[\w:-]/.test(s[j])) j++;
    const name = low.slice(ns, j), as = j;
    while (j < n && s[j] !== '>') {
      if (s[j] === '"' || s[j] === "'") { const q = s.indexOf(s[j], j + 1); if (q < 0) return; j = q + 1; } else j++;
    }
    if (j >= n) return;
    i = j + 1;
    if (!end && (name === 'script' || name === 'style')) {
      const e = low.indexOf(`</${name}`, i);
      const g = e < 0 ? -1 : s.indexOf('>', e);
      if (g < 0) return;
      i = g + 1;
      continue;
    }
    yield { end, name, attrs: s.slice(as, j) };
  }
}

const MICRO_NAMES = 8, MICRO_ADDS = 5_000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function microdata(html) {
  // bez itemscope nejsou žádná data; většina e-mailů tak rozbor vůbec nepotřebuje
  if (!/itemscope/i.test(html)) return [];
  const roots = [], stack = [];
  // itemprop i opakované vlastnosti posílá odesílatel: počet jmen v jednom itemprop i všech přidání na zprávu je
  // omezený a opakování se přidává do pole (dřív kopie celého pole při každém přidání = kvadratický čas a zastavený server)
  let adds = 0;
  const add = (o, k, v) => {
    for (const p of String(k).trim().split(/\s+/, MICRO_NAMES)) {
      if (!p || UNSAFE_KEYS.has(p) || ++adds > MICRO_ADDS) continue;
      if (!Object.hasOwn(o, p)) o[p] = v;
      else if (Array.isArray(o[p])) o[p].push(v);
      else o[p] = [o[p], v];
    }
  };
  const target = () => { for (let i = stack.length - 1; i >= 0; i--) if (stack[i].obj) return stack[i].obj; return null; };
  let n = 0;
  for (const t of htmlTokens(html)) {
    if (++n > 50_000) break;
    if (t.text !== undefined) { for (const z of stack) if (z.prop && !z.obj && z.text.length < 2000) z.text += t.text; continue; }
    const m = [null, t.end, t.name, t.attrs];
    const name = m[2];
    if (m[1]) {
      const i = stack.findLastIndex(z => z.name === name);
      if (i < 0) continue; // zavírací značka bez otevírací
      for (const z of stack.splice(i).reverse()) if (z.prop && !z.obj && target()) add(target(), z.prop, entities(z.text).replace(/\s+/g, ' ').trim());
      continue;
    }
    const a = attrs(m[3]);
    const empty = EMPTY_TAGS.has(name) || /\/\s*$/.test(m[3]);
    const o = target();
    if ('itemscope' in a) {
      const node = { '@type': (a.itemtype ?? '').split('/').pop() };
      if (a.itemprop && o) add(o, a.itemprop, node); else if (!a.itemprop) roots.push(node);
      if (!empty) stack.push({ name, obj: node });
    } else if (a.itemprop !== undefined && o) {
      const v = a.content ?? a.href ?? a.src ?? a.datetime;
      if (v !== undefined) { add(o, a.itemprop, v); if (!empty) stack.push({ name }); } else if (!empty) stack.push({ name, prop: a.itemprop, text: '' });
    } else if (!empty) stack.push({ name });
    if (stack.length > 256) stack.shift(); // skutečná data mají vnoření v desítkách; víc jen zdržuje každý krok
  }
  return roots.slice(0, 50);
}

/* ---------- čas ---------- */

/** Text času → {t:'RRRR-MM-DD' | 'RRRR-MM-DDThh:mm', offset, unsure}. Datum s pomlčkami MM-dd-yyyy (Eurowings), s tečkami den první. */
export function readTime(v) {
  if (v && typeof v === 'object') v = v['@value'] ?? v.date;
  if (!v) return { t: null, offset: null };
  const s = String(v).trim().slice(0, 60);
  let m = /^(\d{4})-?(\d\d)-?(\d\d)(?:[T ](\d\d):?(\d\d)(?::?(\d\d))?(?:\.\d+)?\s*(Z|[+-]\d\d:?\d\d)?)?$/.exec(s);
  if (m) return { t: `${m[1]}-${m[2]}-${m[3]}` + (m[4] ? `T${m[4]}:${m[5]}` : ''), offset: m[7] ?? null };
  m = /^(\d\d?)([-./]) ?(\d\d?)\2 ?(\d{4})(?:\s+(\d\d?):(\d\d))?$/.exec(s);
  if (m) {
    let [day, month] = m[2] === '.' ? [m[1], m[3]] : [m[3], m[1]];
    if (+month > 12) [day, month] = [month, day];
    return { t: `${m[4]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` + (m[5] ? `T${m[5].padStart(2, '0')}:${m[6]}` : ''), offset: null, unsure: true };
  }
  return { t: null, offset: null };
}

export function inZone(iso, tz) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map(q => [q.type, q.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/* ---------- rezervace → položka ---------- */

const first = x => (Array.isArray(x) ? x[0] : x) ?? {};
const nameOf = x => (typeof x === 'string' ? x : first(x).name ?? null) || null;
const txt = (v, max = 200) => (v === null || v === undefined || typeof v === 'object' ? null : clean(String(v)).trim().slice(0, max) || null);
const addressOf = x => {
  const a = first(x).address;
  if (typeof a === 'string') return a;
  return a ? [a.streetAddress, [a.postalCode, a.addressLocality].filter(Boolean).join(' '), a.addressCountry?.name ?? a.addressCountry].filter(Boolean).join(', ') || null : null;
};
const KINDS = { FlightReservation: 'let', LodgingReservation: 'ubytovani', TrainReservation: 'vlak', BusReservation: 'autobus', BoatReservation: 'jine', RentalCarReservation: 'auto', EventReservation: 'akce', FoodEstablishmentReservation: 'jine' };
const stateOf = s => (/cancel/i.test(String(s ?? '').split('/').pop()) ? 'zruseno' : 'navrh');

export const tripKey = i => crypto.createHash('sha256').update([i.kind, i.code ?? '', i.title ?? `${i.from}>${i.to}`, String(i.start?.local ?? '').slice(0, 10)].join('|').toLowerCase()).digest('hex').slice(0, 16);

function item(kind, o) {
  const it = {
    kind, title: txt(o.title), provider: txt(o.provider), code: txt(o.code, 40),
    start: o.start?.t ? { local: o.start.t, offset: o.start.offset ?? null, tz: o.start.tz ?? null } : null,
    end: o.end?.t ? { local: o.end.t, offset: o.end.offset ?? null, tz: o.end.tz ?? null } : null,
    from: txt(o.from), to: txt(o.to), price: o.price ?? null,
    unsure: [...new Set([...(o.start?.unsure || o.start?.offset === 'Z' ? ['start'] : []), ...(o.end?.unsure ? ['end'] : []), ...(o.unsure ?? [])])],
    cancelled: o.state === 'zruseno',
  };
  if (!it.start || !(it.title || it.from)) return null; // bez času a bez názvu či místa nemá položka cenu
  it.key = tripKey(it);
  return it;
}

function fromReservation(r) {
  const kind = KINDS[String([r['@type']].flat()[0] ?? '').split('/').pop()];
  if (!kind) return null;
  const f = first(r.reservationFor);
  const price = r.totalPrice != null && typeof r.totalPrice !== 'object' && Number.isFinite(Number(r.totalPrice)) && /^[A-Z]{3}$/.test(r.priceCurrency ?? '')
    ? { amount: Math.round(Number(r.totalPrice) * 100) / 100, currency: r.priceCurrency } : null;
  const base = { code: r.reservationNumber ?? r.reservationId, state: stateOf(r.reservationStatus), price };
  if (kind === 'let') {
    const air = first(f.airline ?? f.provider), d = first(f.departureAirport), a = first(f.arrivalAirport);
    const num = String(f.flightNumber ?? '').replace(new RegExp(`^${(air.iataCode || '~').replace(/[^A-Z0-9]/gi, '')}\\s*`), '');
    const flight = [air.iataCode, num].filter(Boolean).join(' ') || null;
    return item(kind, {
      ...base, title: flight ? `Let ${flight}` : null, provider: nameOf(air), start: readTime(f.departureTime), end: readTime(f.arrivalTime),
      from: [d.name, d.iataCode && `(${d.iataCode})`].filter(Boolean).join(' ') || null, to: [a.name, a.iataCode && `(${a.iataCode})`].filter(Boolean).join(' ') || null,
    });
  }
  if (kind === 'vlak' || kind === 'autobus') {
    const [p, q] = kind === 'vlak' ? ['departureStation', 'arrivalStation'] : ['departureBusStop', 'arrivalBusStop'];
    const no = f.trainNumber ?? f.busNumber ?? f.trainName ?? f.busName ?? null;
    return item(kind, {
      ...base, title: no ? `${kind === 'vlak' ? 'Vlak' : 'Autobus'} ${no}` : null, provider: nameOf(f.provider ?? f.trainCompany ?? f.busCompany ?? r.provider),
      start: readTime(f.departureTime), end: readTime(f.arrivalTime), from: nameOf(f[p] ?? f.departureStation), to: nameOf(f[q] ?? f.arrivalStation),
    });
  }
  if (kind === 'ubytovani') {
    // schema.org zná checkinTime, dokumentace Gmailu checkinDate: číst obojí
    return item(kind, { ...base, title: f.name, provider: null, start: readTime(r.checkinTime ?? r.checkinDate), end: readTime(r.checkoutTime ?? r.checkoutDate), from: addressOf(f) });
  }
  if (kind === 'auto') {
    return item(kind, { ...base, title: f.name ?? 'Půjčení auta', provider: nameOf(f.rentalCompany ?? r.provider), start: readTime(r.pickupTime), end: readTime(r.dropoffTime), from: nameOf(r.pickupLocation), to: nameOf(r.dropoffLocation) });
  }
  return item(kind, { ...base, title: f.name, start: readTime(f.startDate ?? r.startTime), end: readTime(f.endDate ?? r.endTime), from: [nameOf(f.location), addressOf(f.location)].filter(Boolean).join(', ') || null });
}

/* ---------- .ics jízdenky ---------- */

function icsEvents(text) {
  const out = [];
  let e = null, depth = 0;
  for (const r of text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/).slice(0, 20_000)) {
    if (/^BEGIN:VEVENT/i.test(r)) { e = {}; continue; }
    if (!e) continue;
    if (/^END:VEVENT/i.test(r)) { out.push(e); e = null; continue; }
    if (/^BEGIN:/i.test(r)) { depth++; continue; } // VALARM má vlastní DESCRIPTION
    if (/^END:/i.test(r)) { depth--; continue; }
    if (depth) continue;
    const m = ICS_LINE.exec(r); // lineární výraz, viz invite.js
    if (!m) continue;
    const k = m[1].toUpperCase();
    e[k] = /^DT(START|END)$/.test(k) ? { v: m[3], tz: /TZID="?([^";:]+)/i.exec(m[2])?.[1] ?? null } : m[3].replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
  }
  return out.filter(x => x.DTSTART).slice(0, 50);
}

/** UTC se převede do pražského času a označí jako nejisté; ICS pásmo odjezdu jinak nenese. */
function icsTime(d) {
  const m = d && /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(?:\d\d)?(Z)?)?$/.exec(d.v.trim());
  if (!m) return { t: null, offset: null };
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  if (!m[4]) return { t: day, offset: null };
  if (!m[6]) return { t: `${day}T${m[4]}:${m[5]}`, offset: null, tz: d.tz };
  return { t: inZone(`${day}T${m[4]}:${m[5]}:00Z`, 'Europe/Prague'), offset: null, tz: 'Europe/Prague', unsure: true };
}

/** Jen události s trasou („A → B“): pozvánka na poradu cesta není. */
function fromIcs(e) {
  const s = e.SUMMARY ?? '', d = e.DESCRIPTION ?? '';
  const route = /^(?:.*?:\s*)?(.+?)\s*(?:→|➞|->|–>)\s*(.+?)(?:\s*\[.*)?$/.exec(s) ?? /From (.+?),? to (.+?)(?:,\s*seat\b.*)?$/i.exec(s);
  if (!route) return null;
  return item('jine', {
    title: s, from: route[1], to: route[2], start: icsTime(e.DTSTART), end: icsTime(e.DTEND),
    code: /(?:rezervace|jízdenk[ay]|booking|reservation|kód transakce)[^\n:]*:\s*([A-Z0-9]{5,20})/i.exec(d)?.[1] ?? null,
    state: /CANCELLED/i.test(e.STATUS ?? '') ? 'zruseno' : 'navrh',
  });
}

/* ---------- .pkpass ---------- */

function zipEntries(b, limit = 2_000_000) {
  let i = b.length - 22;
  while (i >= 0 && b.length - i < 70_000 && b.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < 0 || b.length - i >= 70_000) return new Map();
  let p = b.readUInt32LE(i + 16), n = Math.min(b.readUInt16LE(i + 10), 200);
  const out = new Map();
  while (n-- > 0 && p + 46 <= b.length && b.readUInt32LE(p) === 0x02014b50) {
    const method = b.readUInt16LE(p + 10), cs = b.readUInt32LE(p + 20), us = b.readUInt32LE(p + 24);
    const nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), kl = b.readUInt16LE(p + 32), o = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nl);
    if (o + 30 <= b.length && us <= limit) {
      const s = o + 30 + b.readUInt16LE(o + 26) + b.readUInt16LE(o + 28);
      const d = b.subarray(s, s + cs);
      out.set(name, () => (method === 0 ? d : zlib.inflateRawSync(d, { maxOutputLength: limit })));
    }
    p += 46 + nl + xl + kl;
  }
  return out;
}

function fromPkpass(buf) {
  let j;
  try { j = JSON.parse(zipEntries(buf).get('pass.json')?.().toString('utf8').replace(/^\ufeff/, '') ?? 'null'); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const s = j.semantics ?? {}, bp = j.boardingPass, ev = j.eventTicket;
  const kind = bp ? { PKTransitTypeAir: 'let', PKTransitTypeTrain: 'vlak', PKTransitTypeBus: 'autobus' }[bp.transitType] ?? 'jine' : ev ? 'akce' : null;
  if (!kind) return null;
  const pf = bp?.primaryFields ?? [];
  const exact = s.originalDepartureDate ?? s.currentDepartureDate ?? s.eventStartDateInfo?.date ?? s.eventStartDate;
  const tz = s.departureLocationTimeZone ?? s.eventStartDateInfo?.timeZone;
  let start = readTime(exact ?? j.relevantDate);
  // vydavatelé píší i UTC; s pásmem vedle se převede na místní čas odletu
  if (start.t && start.offset && tz) { const t = (() => { try { return inZone(exact ?? j.relevantDate, tz); } catch { return null; } })(); if (t) start = { t, offset: null, tz }; }
  if (!exact) start.unsure = true; // relevantDate bývá čas nástupu
  const flight = s.flightCode ?? s.vehicleNumber ?? null;
  return item(kind, {
    title: s.eventName ?? (flight ? `${kind === 'let' ? 'Let' : 'Spoj'} ${flight}` : j.description), provider: s.transitProvider ?? j.organizationName,
    from: s.departureStationName ?? s.departureAirportName ?? s.departureAirportCode ?? pf[0]?.label, to: s.destinationStationName ?? s.destinationAirportName ?? s.destinationAirportCode ?? pf[1]?.label,
    start, end: readTime(s.originalArrivalDate ?? s.currentArrivalDate ?? s.eventEndDate), code: s.confirmationNumber, state: j.voided ? 'zruseno' : 'navrh',
  });
}

/** Rezervace z rozebrané zprávy (mime.parseMessage) → položky pro cesty.propose, bez duplicit podle klíče. */
export function tripsFromMessage(msg) {
  const out = new Map();
  const put = it => { if (it && (!out.has(it.key) || out.get(it.key).unsure.length > it.unsure.length)) out.set(it.key, it); };
  for (const p of leaves(msg.root)) {
    if (!p.content?.length) continue;
    try {
      if (p.type === 'text/html') {
        const html = partText(p).slice(0, LIMIT_HTML);
        for (const r of jsonLd(html)) put(fromReservation(r));
        for (const r of microdata(html)) put(fromReservation(r));
      } else if ((p.type === 'text/calendar' || /\.ics$/i.test(p.filename ?? '')) && p.content.length < 1_000_000) {
        for (const e of icsEvents(p.content.toString('utf8'))) put(fromIcs(e));
      } else if ((p.type === 'application/vnd.apple.pkpass' || /\.pkpass$/i.test(p.filename ?? '')) && p.content.length < 5_000_000) {
        put(fromPkpass(p.content));
      }
    } catch { /* vadná data jednoho odesílatele nesmí zastavit čtení zprávy */ }
  }
  return [...out.values()].sort((a, b) => a.start.local.localeCompare(b.start.local)).slice(0, 20);
}
