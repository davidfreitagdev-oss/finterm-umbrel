// Vlákno pro ctx.offload: načte povolený modul, zavolá jeho funkci a vrátí výsledek. Nic dalšího nedělá.
import { parentPort, workerData } from 'node:worker_threads';

const { url, name, data } = workerData;
const CODE = /^[A-Z][A-Z0-9_]{1,39}$/;

try {
  const mod = await import(url);
  if (typeof mod[name] !== 'function') throw Object.assign(new Error('spec'), { code: 'SPEC' });
  const value = await mod[name](data, { send: chunk => parentPort.postMessage({ chunk }) });
  parentPort.postMessage({ ok: true, value });
} catch (e) {
  // Jen kód: text chyby z rozboru cizího souboru se nikam neposílá.
  parentPort.postMessage({ ok: false, code: typeof e?.code === 'string' && CODE.test(e.code) ? e.code : 'FAILED' });
}
