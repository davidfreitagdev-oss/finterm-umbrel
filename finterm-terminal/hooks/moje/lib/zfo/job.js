// Úloha pro ctx.offload('zfo/job.js#readZfoJob', …): čtení ZFO ve vlákně jádra (lib/offload.js). Nic nečte ani nezapisuje.
import { Buffer } from 'node:buffer';
import { ZfoError, readZfo } from '../zfo.js';

/**
 * {buf, opts} → {ok:true, zfo} nebo {ok:false, code, message}. Hlášky ZfoError jsou pevné texty aplikace (nic z cizího
 * souboru), proto se vrací celé; jiná chyba nese jen kód, text výjimky se nikam nepředává.
 */
export function readZfoJob({ buf, opts }) {
  // přenos mezi vlákny udělá z Bufferu Uint8Array
  const b = Buffer.isBuffer(buf) ? buf : buf instanceof Uint8Array ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength) : null;
  try {
    return { ok: true, zfo: readZfo(b, opts) };
  } catch (e) {
    if (e instanceof ZfoError) return { ok: false, code: e.code, message: e.message };
    throw Object.assign(new Error('POSKOZENY'), { code: 'POSKOZENY' });
  }
}
