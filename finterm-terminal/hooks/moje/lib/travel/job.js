// Úloha pro ctx.offload('travel/job.js#parseSources', …): rozbor potvrzení cest (e-mail, HTML, iCal, palubní vstupenka,
// soubor) ve vlákně jádra (lib/offload.js). Dostane bajty a text, vrátí rozpoznané položky. Nic nečte ani nezapisuje
// a o původu zdroje neví.
import { Buffer } from 'node:buffer';
import * as travel from '../travel.js';

// přenos mezi vlákny udělá z Bufferu Uint8Array
const buf = v => (Buffer.isBuffer(v) ? v : v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : null);
const codeError = code => Object.assign(new Error(code), { code });

function parse(src, now) {
  if (src.eml) { const b = buf(src.eml); return b ? travel.fromMail(b, { now }) : []; }
  if (typeof src.html === 'string') return travel.fromHtml(src.html);
  if (typeof src.ics === 'string') return travel.fromIcs(src.ics);
  if (src.pkpass) { const b = buf(src.pkpass); return b ? [travel.fromPkpass(b, { now })] : []; }
  if (src.file) { const b = buf(src.file.buffer); return b ? travel.fromFile({ name: src.file.name, buffer: b, now }) : []; }
  return [];
}

/**
 * {sources, now} → pole položek pro každý zdroj (stejné pořadí). Chyba nese jen kód (BUDGET u přetečení zásobníku,
 * jinak PARSE): text výjimky z cizího souboru se nikam nepředává.
 */
export function parseSources({ sources, now }) {
  try {
    return sources.map(s => parse(s, now).filter(Boolean));
  } catch (e) {
    throw codeError(e instanceof RangeError ? 'BUDGET' : 'PARSE');
  }
}
