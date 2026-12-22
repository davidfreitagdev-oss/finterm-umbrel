// Rozbor kalendáře mimo hlavní vlákno přes ctx.offload jádra (lib/offload.js): strop velikosti, času a paměti, fronta
// po jednom pro celý server, takže ani několik velkých kalendářů nezabere Raspberry Pi víc než jedno jádro.
import { HttpError } from '../util.js';
import { LIMITS } from './ical.js';

export const PARSE_TIMEOUT_MS = 120_000;
const JOB = 'ical/job.js#parseIcal';

const MESSAGES = {
  ABORTED: 'Zpracování kalendáře se přerušilo.',
  TOO_LARGE: 'Kalendář je větší než 40 MB.',
  NOT_ICS: 'Odpověď není kalendář ve formátu iCal.',
  DEEP: 'Kalendář má nepřípustně hluboké vnoření.',
  TIMEOUT: 'Zpracování kalendáře trvalo déle než 2 minuty.',
  MEMORY: 'Kalendář je příliš velký na zpracování.',
  BUDGET: 'Kalendář je příliš složitý na zpracování.',
  BUSY: 'Server teď zpracovává mnoho jiných souborů. Kalendář se načte příště.',
  PARSE: 'Kalendář se nepodařilo přečíst.',
};

export class ParseError extends Error {
  constructor(code) {
    super(MESSAGES[code] ?? MESSAGES.PARSE);
    this.name = 'ParseError';
    this.code = MESSAGES[code] ? code : 'PARSE';
  }
}

/**
 * Rozbor pro jeden modul nad `offload` (ctx.offload). parse(buf, opts) → {same, hash, events, warnings, name}.
 * Okno: `from`/`to` v ms UTC, pro celodenní události dny `fromDay`/`toDay` (RRRR-MM-DD, toDay vylučující).
 * `prevHash` = otisk minulého obsahu; když se shoduje, vrátí jen {same:true} bez rozboru. Chyba je ParseError
 * s českou zprávou bez obsahu kalendáře. stop() ukončí běžící i čekající rozbory tohoto modulu (zastavení serveru).
 */
export function createIcalParser(offload) {
  if (typeof offload !== 'function') throw new TypeError('createIcalParser: chybí offload');
  const running = new Set();
  function parse(buf, { from, to, fromDay = null, toDay = null, me = [], prevHash = null, defaultTz = 'Europe/Prague', timeoutMs = PARSE_TIMEOUT_MS, memoryMb = 640 } = {}) {
    if (!buf || buf.length > LIMITS.bytes) return Promise.reject(new ParseError('TOO_LARGE'));
    const ac = new AbortController();
    running.add(ac);
    const events = [];
    const onChunk = chunk => { if (Array.isArray(chunk)) for (const e of chunk) events.push(e); };
    return offload(JOB, { buf, from, to, fromDay, toDay, me, prevHash, defaultTz }, { timeoutMs, maxOldGenMb: memoryMb, signal: ac.signal, onChunk })
      .then(r => (r.same ? r : { ...r, events }), e => { throw e?.name === 'OffloadError' ? new ParseError(e.code) : e; })
      .finally(() => running.delete(ac));
  }
  const stop = () => { for (const ac of running) ac.abort(); };
  return { parse, stop };
}

const LOCAL_HOST = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|arpa|onion|test|invalid|ts\.net)$/;

/**
 * Adresa kalendáře iCal od uživatele: jen https (webcal:// se převede), bez jména a hesla, ne IP adresa ani místní jméno.
 * Vrací normalizovanou adresu. Hlášky adresu nikdy neopakují: bývá v ní tajný klíč.
 */
export function checkIcalUrl(raw, field = 'url') {
  const bad = msg => new HttpError(422, msg, { code: 'INVALID', field });
  let s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) throw bad('Vložte adresu kalendáře.');
  if (s.length > 2000) throw bad('Adresa kalendáře je příliš dlouhá.');
  if (/^webcals?:\/\//i.test(s)) s = `https://${s.replace(/^webcals?:\/\//i, '')}`;
  let u;
  try { u = new URL(s); } catch { throw bad('Adresa kalendáře není platná. Zkopírujte ji celou, začíná https://.'); }
  if (u.protocol !== 'https:') throw bad('Adresa kalendáře musí začínat https://. Nešifrované spojení by tajnou adresu prozradilo.');
  if (u.username || u.password) throw bad('Adresa kalendáře nesmí obsahovat jméno ani heslo.');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (/^\[|^[\d.]+$/.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host)) throw bad('Adresa kalendáře nesmí být IP adresa. Použijte adresu se jménem serveru.');
  if (!host.includes('.') || LOCAL_HOST.test(host)) throw bad('Adresa vede do místní sítě. Kalendář jde načíst jen z veřejné adresy.');
  u.hash = '';
  return u.href;
}
