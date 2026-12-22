// Pozvánka v e-mailu (text/calendar, často i stejná příloha invite.ics). Jen pro zobrazení: název, čas, pořadatel,
// stav mé účasti. Odpovídat na pozvánku aplikace neumí. Plný rozbor kalendářů je v modulu Kalendář.
import { zonedToUtc } from '../util.js';
import { clean } from './mime.js';

const WINDOWS = { 'central europe standard time': 'Europe/Prague', 'central european standard time': 'Europe/Warsaw', 'w. europe standard time': 'Europe/Berlin', 'romance standard time': 'Europe/Paris', 'gmt standard time': 'Europe/London', utc: 'UTC' };

/** Rozbalí řádky na bajtech (zalomení smí rozdělit znak UTF-8), pak dekóduje. */
function unfold(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && (buf[i + 2] === 32 || buf[i + 2] === 9)) { i += 2; continue; }
    if (buf[i] === 10 && (buf[i + 1] === 32 || buf[i + 1] === 9)) { i += 1; continue; }
    out.push(buf[i]);
  }
  return Buffer.from(out).toString('utf8');
}

const unescape = v => v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

// Hodnota parametru (RFC 5545, 3.1): řetězce v uvozovkách oddělené čárkou, nebo text, který uvozovkou nezačíná. Větve se
// navzájem vylučují, takže výraz běží lineárně; dřívější „"…"|[^:;]*“ se u řádku bez dvojtečky vracel exponenciálně.
const PARAM_VALUE = '(?:"[^"]*"(?:,"[^"]*")*|[^:;"][^:;]*)?';
export const ICS_LINE = new RegExp(`^([A-Za-z0-9-]+)((?:;[A-Za-z0-9-]+=${PARAM_VALUE})*):(.*)$`);
export const ICS_PARAM = new RegExp(`;([A-Za-z0-9-]+)=(${PARAM_VALUE})`, 'g');
const short = (v, n) => (v ? String(v).slice(0, n) || null : null);

/** → [{name, params, value}] jen z prvního VEVENT, plus METHOD z VCALENDAR */
function parse(text) {
  const lines = text.split(/\r?\n/).slice(0, 5000);
  let method = null, inEvent = false, depth = 0;
  const ev = [];
  for (const l of lines) {
    const m = ICS_LINE.exec(l);
    if (!m) continue;
    const name = m[1].toUpperCase(), value = m[3];
    if (name === 'BEGIN') { if (value.toUpperCase() === 'VEVENT' && !inEvent && !ev.length) inEvent = true; else if (inEvent) depth++; continue; }
    if (name === 'END') { if (inEvent && depth) depth--; else if (inEvent && value.toUpperCase() === 'VEVENT') inEvent = false; continue; }
    if (name === 'METHOD' && !inEvent) method = value.trim().toUpperCase();
    if (!inEvent || depth) continue;
    const params = {};
    for (const p of m[2].matchAll(ICS_PARAM)) params[p[1].toUpperCase()] = p[2].replace(/^"|"$/g, '');
    ev.push({ name, params, value });
  }
  return { method, ev };
}

function when(prop) {
  if (!prop) return null;
  const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)?(Z)?)?$/.exec(prop.value.trim());
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  if (!m[4] || prop.params.VALUE === 'DATE') return { day: `${m[1]}-${m[2]}-${m[3]}`, allDay: true };
  const h = +m[4], min = +m[5], s = +(m[6] ?? 0);
  if (m[7]) return { at: new Date(Date.UTC(y, mo - 1, d, h, min, s)).toISOString().replace('.000Z', 'Z'), allDay: false };
  let tz = String(prop.params.TZID ?? 'Europe/Prague').replace(/^\/[^/]+\/[^/]+\//, '');
  tz = WINDOWS[tz.toLowerCase()] ?? tz;
  let ts;
  try { ts = zonedToUtc({ y, m: mo, d, h, min, s }, /^[A-Za-z]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?$|^UTC$/.test(tz) ? tz : 'Europe/Prague'); } catch { ts = zonedToUtc({ y, m: mo, d, h, min, s }, 'Europe/Prague'); }
  return { at: new Date(ts).toISOString().replace('.000Z', 'Z'), allDay: false, floating: !prop.params.TZID };
}

/**
 * Buffer části text/calendar → {method, uid, sequence, summary, start, end, allDay, location, organizer, partstat, status} | null
 * me = moje adresy (malými písmeny) pro stav účasti.
 */
export function readInvite(buf, me = []) {
  if (!buf?.length || buf.length > 1024 * 1024) return null;
  const { method, ev } = parse(unfold(buf));
  if (!ev.length) return null;
  const get = n => ev.find(p => p.name === n);
  const s = when(get('DTSTART')), e = when(get('DTEND'));
  if (!s) return null;
  const mine = ev.filter(p => p.name === 'ATTENDEE').find(p => me.includes(p.value.replace(/^mailto:/i, '').trim().toLowerCase()));
  const org = get('ORGANIZER');
  const txt = (n, max) => { const p = get(n); return p ? clean(unescape(p.value)).trim().slice(0, max) || null : null; };
  return {
    // hodnoty z cizí pozvánky vždy v mezích schématu záznamu (MAIL.invite); jinak by zápis celé dávky zpráv selhal
    method: short(clean(method ?? '').trim(), 20), uid: txt('UID', 300),
    sequence: Math.min(100_000, Math.max(0, Number.parseInt(get('SEQUENCE')?.value ?? '0', 10) || 0)),
    summary: txt('SUMMARY', 300), location: txt('LOCATION', 300),
    start: s.at ?? s.day, end: e ? e.at ?? e.day : null, allDay: s.allDay,
    organizer: org ? short(clean(org.params.CN ?? org.value.replace(/^mailto:/i, '')), 200) : null,
    partstat: mine ? short(clean(String(mine.params.PARTSTAT ?? 'NEEDS-ACTION')).trim().toUpperCase(), 30) : null,
    status: short(clean(get('STATUS')?.value ?? '').trim().toUpperCase(), 30),
  };
}
