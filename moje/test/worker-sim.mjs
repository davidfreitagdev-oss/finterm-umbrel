// Falešný AI počítač pro testy jádra i modulů. Mluví protokolem /worker/* (SPEC 8.1) přes skutečné HTTP,
// úlohy předává zpětným voláním a nic jiného nedělá. Bez sítě mimo 127.0.0.1.
//
//   const sim = await connectWorkerSim(t, { llm: async (input, job) => '{"souhrn":"…"}' });
//   … modul zařadí úlohu …
//   const [done] = await sim.done(1);       // {id, kind, input, outcome:'ok', result}
//   await sim.stop();
//
// Obsluhy: llm(input, job), ocr(input, bytes, job), stt(input, bytes, job).
//   llm vrací text (→ {text}) nebo objekt {text, model?, promptTokens?, outTokens?, truncated?};
//   ocr vrací {pages:[{n, text, source, conf}], truncated?}; stt text nebo {text}.
//   Chyba workera: throw new WorkerSimError('KOD', 'zpráva') (kód ENV… pozastaví frontu na 5 min).
//   job.beat(progress) pošle /worker/beat a vrátí {cancel}; po {cancel:true} se výsledek neposílá.
import http from 'node:http';

export class WorkerSimError extends Error {
  constructor(code, message = 'Úloha se nezdařila.') {
    super(message);
    this.code = code;
  }
}

const sleep = ms => new Promise(r => { setTimeout(r, ms); });

/** Jedno volání; síťová chyba vyhodí, jakýkoli stav HTTP vrátí. */
function call({ port, host, token, method, path, body, signal, timeout }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Host: host };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (data) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': data.length });
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false, timeout, signal }, res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('error', reject);
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        let json = null;
        if (/json/.test(res.headers['content-type'] ?? '') && buf.length) {
          try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; }
        }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('worker-sim: server neodpověděl včas'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(data ?? undefined);
  });
}

/**
 * @param {object} o
 * @param {number|() => number} o.port  port serveru (funkce, když se mezi restarty mění)
 * @param {object} [o.caps]             výchozí podle zadaných obsluh
 */
export function createWorkerSim({
  port, host, name = 'Testovací AI počítač', version = 'sim-1', models = ['sim-model'], caps,
  llm, ocr, stt, retryMs = 20, timeout = 40_000,
} = {}) {
  if (port === undefined) throw new TypeError('worker-sim: chybí port');
  const handlers = { llm, ocr, stt };
  const portOf = () => (typeof port === 'function' ? port() : port);
  const hostOf = () => host ?? `localhost:${portOf()}`;
  const ability = caps ?? Object.fromEntries(Object.entries(handlers).map(([k, fn]) => [k, typeof fn === 'function']));

  const sim = {
    workerId: null,
    token: null,
    revoked: false,
    /** Zpracované úlohy v pořadí: {id, kind, input, limits, outcome:'ok'|'error'|'cancelled'|'stale'|'rejected', status, result?, error?} */
    log: [],
    /** Síťové a neočekávané odpovědi smyčky (kód nebo stav), pro ladění testu. */
    problems: [],
  };
  let running = null;
  let ac = null;
  const waiters = new Set();

  sim.request = (method, path, body, opts = {}) => call({ port: portOf(), host: hostOf(), token: sim.token, method, path, body, timeout, ...opts });

  sim.pair = async code => {
    const r = await sim.request('POST', '/worker/pair', { code, name, version, caps: ability });
    if (r.status !== 200) throw Object.assign(new Error(`worker-sim: párování skončilo ${r.status} ${r.json?.code ?? ''}`), { status: r.status, code: r.json?.code });
    sim.workerId = r.json.workerId;
    sim.token = r.json.token;
    sim.revoked = false;
    return r.json;
  };

  function finish(entry) {
    sim.log.push(entry);
    for (const w of [...waiters]) w.check();
  }

  /** Počká, až bude celkem aspoň `count` úloh vyřízených (jakkoli); vrátí jejich seznam. */
  sim.done = (count = 1, { timeout: ms = 15_000 } = {}) => new Promise((resolve, reject) => {
    const w = {
      check() {
        if (sim.log.length < count) return;
        waiters.delete(w);
        clearTimeout(w.timer);
        resolve(sim.log.slice(0, count));
      },
    };
    w.timer = setTimeout(() => {
      waiters.delete(w);
      reject(new Error(`worker-sim: za ${ms} ms vyřízeno ${sim.log.length} z ${count} úloh`));
    }, ms);
    waiters.add(w);
    w.check();
  });

  async function fetchBlob(job) {
    const r = await sim.request('GET', `/worker/blob/${job.id}`, undefined, { signal: ac.signal });
    if (r.status !== 200) throw new WorkerSimError('BLOB', `Soubor nejde stáhnout (${r.status}).`);
    return r.body;
  }

  function shape(kind, value) {
    if (kind === 'llm') {
      const v = typeof value === 'string' ? { text: value } : value;
      return { model: models[0] ?? 'sim-model', promptTokens: null, outTokens: null, truncated: false, ...v };
    }
    if (kind === 'stt') return typeof value === 'string' ? { text: value } : value;
    return value;
  }

  async function work(job) {
    const entry = { id: job.id, kind: job.kind, input: job.input, limits: job.limits };
    let cancelled = false;
    const ctl = {
      ...job,
      beat: async progress => {
        const r = await sim.request('POST', '/worker/beat', { id: job.id, progress }, { signal: ac.signal });
        if (r.json?.cancel) cancelled = true;
        return { cancel: cancelled };
      },
    };
    let body;
    try {
      const fn = handlers[job.kind];
      if (typeof fn !== 'function') throw new WorkerSimError('UNSUPPORTED', `Typ ${job.kind} tento počítač neumí.`);
      const value = job.kind === 'llm' ? await fn(job.input, ctl) : await fn(job.input, await fetchBlob(job), ctl);
      body = { id: job.id, ok: true, result: shape(job.kind, value), stats: { ms: 1 } };
    } catch (e) {
      if (ac.signal.aborted) throw e;
      const error = e instanceof WorkerSimError ? { code: e.code, message: e.message } : { code: 'WORKER', message: 'Obsluha v testu selhala.' };
      body = { id: job.id, ok: false, error, stats: { ms: 1 } };
    }
    if (cancelled) return finish({ ...entry, outcome: 'cancelled', status: null });
    for (let tries = 0; ; tries++) {
      const r = await sim.request('POST', '/worker/result', body, { signal: ac.signal });
      if (r.status === 503 && r.json?.code === 'RETRY' && tries < 5) { await sleep(retryMs); continue; }
      const outcome = r.status === 200 ? (body.ok ? 'ok' : 'error') : r.status === 409 ? 'stale' : 'rejected';
      return finish({ ...entry, outcome, status: r.status, ...(body.ok ? { result: body.result } : { error: body.error }) });
    }
  }

  async function loop() {
    while (!ac.signal.aborted) {
      let r;
      try {
        r = await sim.request('POST', '/worker/next', { caps: ability, models, load: 0 }, { signal: ac.signal });
      } catch (e) {
        if (ac.signal.aborted) return;
        sim.problems.push(e.code ?? e.name);
        await sleep(retryMs * 5);
        continue;
      }
      if (r.status === 204) continue;
      if (r.status === 200) {
        try { await work(r.json); } catch (e) {
          if (ac.signal.aborted) return;
          sim.problems.push(e.code ?? e.name);
        }
        continue;
      }
      if (r.status === 401) {
        // odvolaný worker token smaže a skončí (SPEC 8.1)
        sim.revoked = true;
        sim.token = null;
        for (const w of [...waiters]) w.check();
        return;
      }
      sim.problems.push(r.json?.code ?? r.status);
      await sleep(r.status === 403 ? retryMs * 5 : retryMs * 10);
    }
  }

  /** Spustí smyčku dotazů; spárovaný musí být předem. */
  sim.start = () => {
    if (!sim.token) throw new Error('worker-sim: nejdřív spárovat');
    if (running) return sim;
    ac = new AbortController();
    running = loop().finally(() => { running = null; });
    return sim;
  };

  /** Ukončí rozdělaný dotaz i smyčku. Rozpracovaná úloha zůstane serveru nevrácená (jako pád workera). */
  sim.stop = async () => {
    ac?.abort();
    await running?.catch(() => {});
  };

  Object.defineProperty(sim, 'running', { get: () => running !== null });
  return sim;
}

/**
 * Spáruje a schválí falešný worker v aplikaci z test/helpers.js (createTestApp) a spustí ho.
 * Aplikace musí být přihlášená (t.token).
 */
export async function connectWorkerSim(t, options = {}) {
  const sim = createWorkerSim({ port: () => t.port, ...options });
  const code = await t.post('/api/worker/kod', {});
  if (code.status !== 200) throw new Error(`worker-sim: kód pro párování skončil ${code.status}`);
  await sim.pair(code.json.code);
  // schválení stroje chce potvrzení heslem
  const sudo = await t.sudo();
  if (sudo.status !== 200) throw new Error(`worker-sim: potvrzení heslem skončilo ${sudo.status}`);
  const ok = await t.post('/api/worker/schvalit', { workerId: sim.workerId });
  if (ok.status !== 200) throw new Error(`worker-sim: schválení skončilo ${ok.status}`);
  return sim.start();
}
