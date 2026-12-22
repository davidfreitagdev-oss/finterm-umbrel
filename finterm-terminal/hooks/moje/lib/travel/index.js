// Rozbor potvrzení cest mimo hlavní vlákno přes ctx.offload jádra (lib/offload.js): strop času a paměti a fronta
// po jednom pro celý server. Velký nebo nepřátelský e-mail (8 MB, vnořené značky) tak nezastaví odpovídání serveru.
export const PARSE_TIMEOUT_MS = 20_000;
const JOB = 'travel/job.js#parseSources';

const MESSAGES = {
  ABORTED: 'Zpracování potvrzení se přerušilo.',
  TIMEOUT: 'Zpracování potvrzení trvalo příliš dlouho.',
  MEMORY: 'Potvrzení je příliš velké na zpracování.',
  BUDGET: 'Potvrzení je příliš složité na zpracování.',
  BUSY: 'Server teď zpracovává mnoho jiných souborů. Zkuste to za chvíli.',
  PARSE: 'Potvrzení se nepodařilo přečíst.',
};

export class TravelParseError extends Error {
  constructor(code) {
    super(MESSAGES[code] ?? MESSAGES.PARSE);
    this.name = 'TravelParseError';
    this.code = MESSAGES[code] ? code : 'PARSE';
  }
}

/**
 * Rozbor pro jeden modul nad `offload` (ctx.offload).
 * parse(sources, {now}) – syrové zdroje [{eml|html|ics|pkpass|file:{name, buffer}}] → pole položek pro každý zdroj
 * (stejné pořadí). Chyba je TravelParseError s českou zprávou bez obsahu zdroje. stop() ukončí běžící i čekající
 * rozbory tohoto modulu (zastavení serveru).
 */
export function createTravelParser(offload, { timeoutMs = PARSE_TIMEOUT_MS, memoryMb = 512 } = {}) {
  if (typeof offload !== 'function') throw new TypeError('createTravelParser: chybí offload');
  const running = new Set();
  function parse(sources, { now = Date.now() } = {}) {
    if (!sources.length) return Promise.resolve([]);
    const ac = new AbortController();
    running.add(ac);
    return offload(JOB, { sources, now }, { timeoutMs, maxOldGenMb: memoryMb, signal: ac.signal })
      .then(r => {
        if (!Array.isArray(r) || r.length !== sources.length) throw new TravelParseError('PARSE');
        return r;
      }, e => { throw e?.name === 'OffloadError' ? new TravelParseError(e.code) : e; })
      .finally(() => running.delete(ac));
  }
  const stop = () => { for (const ac of running) ac.abort(); };
  return { parse, stop };
}
