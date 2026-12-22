// Úloha pro ctx.offload('ical/job.js#parseIcal', …): běží ve vlákně jádra (lib/offload.js), nic nečte ani nezapisuje
// a o adrese kalendáře neví. Dostane bajty a okno, vrátí výskyty.
import { Buffer } from 'node:buffer';
import { IcalError, contentHash, looksLikeIcs, parseCalendar } from './ical.js';

const CHUNK = 1_000;
const codeError = code => Object.assign(new Error(code), { code });

/**
 * {buf, from, to, fromDay, toDay, me, prevHash, defaultTz} → {ok, same, hash, name, warnings}; výskyty jdou po dávkách
 * přes send(), aby převzetí jedné obří zprávy na chvíli nezastavilo hlavní vlákno serveru. Shodný otisk = jen {same:true}.
 * Chyba nese jen kód (kód IcalError, BUDGET u přetečení zásobníku, jinak PARSE): text z cizího souboru se nikam nepředává.
 */
export function parseIcal({ buf, from, to, fromDay, toDay, me, prevHash, defaultTz }, { send }) {
  try {
    // přenos mezi vlákny udělá z Bufferu Uint8Array
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    if (!looksLikeIcs(b)) throw new IcalError('NOT_ICS');
    const hash = contentHash(b);
    if (prevHash && prevHash === hash) return { ok: true, same: true, hash };
    const { events, ...rest } = parseCalendar(b, { from, to, fromDay, toDay, me, defaultTz });
    for (let i = 0; i < events.length; i += CHUNK) send(events.slice(i, i + CHUNK));
    return { ok: true, same: false, hash, ...rest };
  } catch (e) {
    throw codeError(e instanceof IcalError ? e.code : e instanceof RangeError ? 'BUDGET' : 'PARSE');
  }
}
