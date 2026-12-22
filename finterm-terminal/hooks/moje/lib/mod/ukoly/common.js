// Pomůcky pro moduly úkolů, termínů a poznámek: kontrola vstupu, české dny a místní čas. Žádný stav.
import { HttpError, addDays, addMonths, cleanText, diffDays, isDay } from '../../util.js';
import { validate } from '../../schema.js';

export const TIME = '^([01]\\d|2[0-3]):[0-5]\\d$';
export const LINK = '^#/[A-Za-z0-9/?=&._~%-]*$';

/** Vstup podle schématu, jinak 422 s polem a českou hláškou (bez zadané hodnoty). */
export function check(schema, value) {
  const { ok, errors } = validate(schema, value ?? {});
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
  return value;
}

/** Text z cizího zdroje nebo od uživatele: bez řídicích znaků, oříznutý; prázdný = null. */
export function tidy(v, max) {
  if (typeof v !== 'string') return null;
  const s = cleanText(v).replace(/\r\n?/g, '\n').trim();
  return s ? [...s].slice(0, max).join('') : null;
}

/** Jednořádkový text (název, text do upozornění). */
export const oneLine = (v, max) => tidy(typeof v === 'string' ? v.replace(/\s+/g, ' ') : v, max);

export function plural(n, one, few, many) {
  const a = Math.abs(n);
  return `${n} ${a === 1 ? one : a >= 2 && a <= 4 ? few : many}`;
}

/** Kolik dní zbývá, slovy: dnes, zítra, za 3 dny, včera, před 5 dny. */
export function relDays(left) {
  if (left === 0) return 'dnes';
  if (left === 1) return 'zítra';
  if (left === -1) return 'včera';
  if (left > 0) return `za ${plural(left, 'den', 'dny', 'dní')}`;
  const n = -left;
  return `před ${n} ${n === 1 ? 'dnem' : 'dny'}`;
}

/** '2026-12-24' → '24. 12.' (jiný rok i s rokem). */
export function shortDay(day, today) {
  if (!isDay(day)) return '';
  const [y, m, d] = day.split('-').map(Number);
  return today && today.slice(0, 4) === day.slice(0, 4) ? `${d}. ${m}.` : `${d}. ${m}. ${y}`;
}

const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Místní čas 'HH:MM' v Praze. */
export const localTime = ts => timeFormat.format(ts);

/** Den v týdnu dne 'RRRR-MM-DD': 1 = pondělí … 7 = neděle. */
export function weekday(day) {
  const [y, m, d] = day.split('-').map(Number);
  return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1;
}

export const daysLeft = (today, day) => diffDays(today, day);

export const DEADLINE_KINDS = ['doklad', 'smlouva', 'pojisteni', 'auto', 'zdravi', 'zaruka', 'platba', 'datovka', 'jine'];
export const KIND_LABEL = { doklad: 'Doklad', smlouva: 'Smlouva', pojisteni: 'Pojištění', auto: 'Auto', zdravi: 'Zdraví', zaruka: 'Záruka', platba: 'Platba', datovka: 'Datová schránka', jine: 'Ostatní' };
// Text do upozornění, když modul ani uživatel žádný nezadal: bez jmen, částek a zdravotních údajů.
export const KIND_NEUTRAL = { doklad: 'Platnost dokladu', smlouva: 'Termín smlouvy', pojisteni: 'Termín pojištění', auto: 'Termín k autu', zdravi: 'Osobní termín', zaruka: 'Konec záruky', platba: 'Termín platby', datovka: 'Lhůta v datové schránce', jine: 'Termín' };
export const neutralOf = d => oneLine(d.neutral, 120) ?? KIND_NEUTRAL[d.kind] ?? 'Termín';
/** Název termínu pro místa, kde nemá být zdravotní údaj (Dnes při zavřené soukromé části, hledání, přehledy). */
export const safeTitle = (d, privateOpen = false) => (d.kind === 'zdravi' && !privateOpen ? neutralOf(d) : d.title);

const STEP = { den: [1, 'd'], tyden: [7, 'd'], mesic: [1, 'm'], rok: [12, 'm'] };

/**
 * Další výskyt opakovaného úkolu: od kotvy (první termín řady) po celých krocích, první den po `after`.
 * Kotva drží den v měsíci: řada od 31. 1. jde 28. 2., 31. 3., 30. 4., ne trvale 28.
 */
export function nextDue(anchor, { every, unit }, after) {
  const [size, kind] = STEP[unit];
  for (let k = 1; k <= 5000; k++) {
    const next = kind === 'd' ? addDays(anchor, k * every * size) : addMonths(anchor, k * every * size);
    if (next > after) return next;
  }
  return addDays(after, 1);
}

/**
 * Výsledek ctx.notify {sent, reason}: upozornění je vyřízené, když odešlo, totéž znění už odešlo dřív (duplicate),
 * nebo ho není kam poslat (no-channel). Chyba kanálu, odložení do konce tiché doby, zamčené nastavení a konec
 * serveru vyřízené nejsou: další běh to zkusí znovu (stejný klíč dedupe zabrání dvojímu odeslání).
 */
export const delivered = r => r?.sent === true || r?.reason === 'duplicate' || r?.reason === 'no-channel';

const STATUS_OF = { quiet: 'deferred', 'no-channel': 'off', duplicate: 'duplicate', locked: 'locked', error: 'failed', disabled: 'failed' };
/** Výsledek ctx.notify {sent, reason} → stav pro rozhraní (sent | deferred | off | duplicate | locked | failed). */
export const notifyStatus = r => (r?.sent === true ? 'sent' : STATUS_OF[r?.reason] ?? 'failed');

/** Souběžná volání se stejným klíčem běží po jednom (dvojí ťuknutí, dvě karty). */
export function serializer() {
  const tails = new Map();
  return (key, fn) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => {}, () => {});
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}
