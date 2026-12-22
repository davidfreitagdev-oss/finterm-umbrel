// Náročný rozbor cizích dat mimo hlavní vlákno: worker_threads s časovým a paměťovým stropem a frontou.
// Spustit jde jen exportovanou funkci modulu uvnitř hooks/moje/lib, nic jiného.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = new URL('./offload-worker.js', import.meta.url);
const SPEC = /^([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.js)#([A-Za-z_$][\w$]{0,63})$/;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MEMORY_MB = 256;
const MAX_MEMORY_MB = 1024;
const MAX_QUEUE = 20;

const MESSAGES = {
  SPEC: 'Neznámá funkce pro zpracování.',
  TIMEOUT: 'Zpracování trvalo příliš dlouho.',
  MEMORY: 'Data jsou příliš velká na zpracování.',
  BUSY: 'Zpracování čeká příliš mnoho úloh. Zkuste to za chvíli.',
  ABORTED: 'Zpracování se přerušilo.',
  FAILED: 'Zpracování se nepodařilo.',
};

/** Chyba nese jen kód: text výjimky z rozboru cizího souboru se nikam nepředává. */
export class OffloadError extends Error {
  constructor(code) {
    const known = Object.hasOwn(MESSAGES, code);
    super(known ? MESSAGES[code] : MESSAGES.FAILED);
    this.name = 'OffloadError';
    // vlastní kód funkce (např. NOT_ICS) projde, když má tvar kódu
    this.code = known || /^[A-Z][A-Z0-9_]{1,39}$/.test(String(code)) ? String(code) : 'FAILED';
  }
}

/**
 * createOffload({root, log, concurrency}) → {offload(spec, data, opts), stop(), status()}
 * spec = 'cesta/k/modulu.js#funkce' relativně k `root` (výchozí hooks/moje/lib). Funkce dostane (data, {send}) a vrátí
 * výsledek (structured clone). `send(chunk)` pošle průběžnou dávku do `opts.onChunk`, aby velký výsledek nepřišel naráz.
 * opts: {timeoutMs ≤ 10 min, maxOldGenMb ≤ 1024, signal, transfer:[ArrayBuffer], onChunk}
 */
export function createOffload({ root = HERE, log = () => {}, concurrency = 1, maxQueue = MAX_QUEUE } = {}) {
  const base = fs.realpathSync(root);
  const queue = [];
  const active = new Set();
  let stopped = false;

  /** Cesta k modulu; nic mimo `root`, ani přes odkaz. */
  function resolveSpec(spec) {
    const m = typeof spec === 'string' ? SPEC.exec(spec) : null;
    if (!m || m[1].split('/').some(p => p === '..' || p === '.')) throw new OffloadError('SPEC');
    let file;
    try { file = fs.realpathSync(path.join(base, m[1])); } catch { throw new OffloadError('SPEC'); }
    if (!file.startsWith(base + path.sep)) throw new OffloadError('SPEC');
    return { url: pathToFileURL(file).href, name: m[2] };
  }

  function pump() {
    while (!stopped && active.size < concurrency && queue.length) {
      const job = queue.shift();
      job.signal?.removeEventListener('abort', job.onQueuedAbort);
      if (job.signal?.aborted) { job.reject(new OffloadError('ABORTED')); continue; }
      run(job);
    }
  }

  function run(job) {
    let done = false;
    const worker = new Worker(RUNNER, {
      workerData: { url: job.url, name: job.name, data: job.data },
      transferList: job.transfer,
      resourceLimits: { maxOldGenerationSizeMb: job.memoryMb, maxYoungGenerationSizeMb: 48, stackSizeMb: 4 },
      stdout: true, stderr: true, // výpisy z vlákna se zahodí, nesmí se dostat do logu
    });
    worker.stdout.resume();
    worker.stderr.resume();
    const finish = (ok, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      job.signal?.removeEventListener('abort', onAbort);
      active.delete(entry);
      worker.terminate().catch(() => {});
      if (ok) job.resolve(value); else job.reject(value);
      pump();
    };
    const onAbort = () => finish(false, new OffloadError('ABORTED'));
    const entry = { stop: onAbort };
    active.add(entry);
    const timer = setTimeout(() => finish(false, new OffloadError('TIMEOUT')), job.timeoutMs);
    job.signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', m => {
      // terminate() je asynchronní: zprávy, které už čekají ve frontě, se po zamítnutí slibu nesmí doručit.
      if (done) return;
      if (m?.chunk !== undefined) {
        try { job.onChunk?.(m.chunk); } catch (e) { log(`offload: onChunk ${e?.code ?? e?.name ?? 'ERR'}`); finish(false, new OffloadError('FAILED')); }
        return;
      }
      if (m?.ok) finish(true, m.value);
      else finish(false, new OffloadError(m?.code ?? 'FAILED'));
    });
    worker.once('error', e => finish(false, new OffloadError(e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'MEMORY' : 'FAILED')));
    worker.once('exit', () => finish(false, new OffloadError('FAILED')));
  }

  function offload(spec, data, { timeoutMs = DEFAULT_TIMEOUT_MS, maxOldGenMb = DEFAULT_MEMORY_MB, signal, transfer = [], onChunk } = {}) {
    return new Promise((resolve, reject) => {
      if (stopped) throw new OffloadError('ABORTED');
      if (!(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) throw new TypeError('offload: neplatné timeoutMs');
      if (!(Number.isInteger(maxOldGenMb) && maxOldGenMb >= 16 && maxOldGenMb <= MAX_MEMORY_MB)) throw new TypeError('offload: neplatné maxOldGenMb');
      if (onChunk !== undefined && typeof onChunk !== 'function') throw new TypeError('offload: onChunk musí být funkce');
      const { url, name } = resolveSpec(spec);
      if (signal?.aborted) throw new OffloadError('ABORTED');
      if (queue.length >= maxQueue) throw new OffloadError('BUSY');
      const job = { url, name, data, transfer, timeoutMs, memoryMb: maxOldGenMb, signal, onChunk, resolve, reject, onQueuedAbort: null };
      // Zrušení úlohy, která ještě čeká ve frontě, se projeví hned, ne až po doběhnutí běžící.
      if (signal) {
        job.onQueuedAbort = () => {
          const i = queue.indexOf(job);
          if (i < 0) return;
          queue.splice(i, 1);
          reject(new OffloadError('ABORTED'));
        };
        signal.addEventListener('abort', job.onQueuedAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
  }

  /** Ukončí běžící i čekající zpracování (zastavení serveru). */
  function stop() {
    stopped = true;
    for (const job of queue.splice(0)) {
      job.signal?.removeEventListener('abort', job.onQueuedAbort);
      job.reject(new OffloadError('ABORTED'));
    }
    for (const entry of [...active]) entry.stop();
  }

  return { offload, stop, status: () => ({ running: active.size, waiting: queue.length }) };
}
