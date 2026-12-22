import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SEALED_JOB, createJobs } from '../../finterm-terminal/hooks/moje/lib/jobs.js';
import { createHttp } from '../../finterm-terminal/hooks/moje/lib/http.js';
import { LockedError } from '../../finterm-terminal/hooks/moje/lib/util.js';

const SECRET = 'Tajný obsah zprávy pro Boženu Vymyšlenou';
const CAPS = { ocr: true, llm: true, stt: true };
const MIN = 60_000;
const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

/** Malá náhrada ctx: trasy se volají přímo, trezor jen hlásí stav a sbírá zapečetěné položky. */
function setup({ pollMs = 30, dataDir } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'moje-jobs-'));
  if (!dataDir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const t = { now: Date.parse('2026-12-21T19:00:00Z'), dir, logs: [], audits: [], sealed: [], blobs: new Map(), open: { ops: 'open', private: 'open' }, sealError: null };
  const routes = new Map();
  const listeners = new Map();
  const add = (method, path, handler, opts = {}) => routes.set(`${method} ${path}`, { handler, opts });
  t.ctx = {
    clock: () => t.now,
    log: (...a) => t.logs.push(a.join(' ')),
    dataDir: dir,
    vault: {
      info: () => ({ exists: true, ...t.open }),
      seal: async (comp, type, obj) => {
        if (t.sealError) throw t.sealError;
        t.sealed.push({ comp, type, obj: structuredClone(obj) });
      },
      readBlob: async (id) => {
        if (!t.blobs.has(id)) throw Object.assign(new Error(`chybí ${SECRET}`), { code: 'ENOENT' });
        return Buffer.from(t.blobs.get(id));
      },
    },
    audit: (...a) => t.audits.push(a),
    emit: () => {},
    on: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
    route: add,
    machineRoute: add,
    reply: (status, body) => ({ __reply: true, status, body }),
    file: (o) => ({ __file: true, ...o }),
  };
  t.routes = routes;
  t.fire = (name) => { for (const fn of listeners.get(name) ?? []) fn({}); };
  t.close = (comp) => { t.open[comp] = 'closed'; t.fire(`close:${comp}`); };
  t.call = async (method, path, { token, body, params, signal } = {}) => {
    const { handler } = routes.get(`${method} ${path}`);
    try {
      const out = await handler({ headers: token ? { authorization: `Bearer ${token}` } : {}, body, params: params ?? {}, signal, query: new URLSearchParams() });
      return out?.__reply ? { status: out.status, body: out.body } : { status: 200, body: out };
    } catch (err) {
      if (!err.status) throw err;
      return { status: err.status, code: err.code, message: err.message };
    }
  };
  t.jobs = createJobs(t.ctx, { pollMs });
  cleanups.push(() => t.jobs.stop());
  t.pair = async (name = 'Pracovna') => {
    const { body: { code } } = await t.call('POST', '/api/worker/kod');
    return (await t.call('POST', '/worker/pair', { body: { code, name, version: '1.0', caps: CAPS } })).body;
  };
  t.approved = async () => {
    const w = await t.pair();
    assert.equal((await t.call('POST', '/api/worker/schvalit', { body: { workerId: w.workerId } })).status, 200);
    t.token = w.token;
    return w;
  };
  t.next = (opts = {}) => t.call('POST', '/worker/next', { token: t.token, body: { caps: opts.caps ?? CAPS, models: ['qwen'], load: 0.1 }, signal: opts.signal });
  t.beat = (id, progress) => t.call('POST', '/worker/beat', { token: t.token, body: { id, progress } });
  t.result = (id, extra = {}) => t.call('POST', '/worker/result', { token: t.token, body: { id, ok: true, result: { text: 'hotovo', model: 'qwen', outTokens: 50 }, ...extra } });
  t.blob = (id, token = t.token) => t.call('GET', '/worker/blob/:jobId', { token, params: { jobId: id } });
  return t;
}

const llm = (key, extra = {}) => ({ key, kind: 'llm', comp: 'ops', handler: 'test', input: { messages: [{ role: 'user', content: SECRET }] }, limits: { maxS: 60 }, prio: 5, meta: { ref: key }, ...extra });
const ocr = (key, extra = {}) => ({ key, kind: 'ocr', comp: 'private', handler: 'test', input: { blobId: 'b1', mime: 'application/pdf', langs: 'ces+eng', maxPages: 5 }, meta: { ref: key }, ...extra });

function collect(t, name = 'test') {
  const got = { ok: [], bad: [] };
  t.jobs.handler(name, async (result, meta) => { got.ok.push({ result, meta }); });
  t.jobs.failed(name, async (error, meta) => { got.bad.push({ error, meta }); });
  return got;
}

/** Hlídá časovače nastavené během testu, aby šlo poznat, že po odpojení žádný nezůstal. */
function trackTimers() {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const live = new Set();
  globalThis.setTimeout = (fn, ms, ...args) => {
    const h = set(() => { live.delete(h); fn(...args); }, ms);
    live.add(h);
    return h;
  };
  globalThis.clearTimeout = (h) => { live.delete(h); clear(h); };
  cleanups.push(() => Object.assign(globalThis, { setTimeout: set, clearTimeout: clear }));
  return live;
}

const tick = () => new Promise((r) => { setImmediate(r); });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('párovací kód: tvar, jednorázovost, platnost 10 minut a tolerantní zápis', async () => {
  const t = setup();
  const { body } = await t.call('POST', '/api/worker/kod');
  assert.match(body.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.equal(body.expiresAt, '2026-12-21T19:10:00.000Z');
  const loose = ` ${body.code.toLowerCase().replace('-', ' ')} `;
  assert.equal((await t.call('POST', '/worker/pair', { body: { code: loose, name: 'A' } })).status, 200);
  assert.equal((await t.call('POST', '/worker/pair', { body: { code: body.code, name: 'A' } })).code, 'BAD_CODE');

  // čekající stroj nová žádost nepřepíše: nejdřív ho uživatel odmítne
  assert.equal((await t.call('POST', '/api/worker/kod')).code, 'WORKER_PENDING');
  await t.call('POST', '/api/worker/odvolat', { body: { workerId: (await t.call('GET', '/api/worker')).body.pending.workerId } });
  const second = (await t.call('POST', '/api/worker/kod')).body.code;
  t.now += 10 * MIN;
  assert.equal((await t.call('POST', '/worker/pair', { body: { code: second, name: 'A' } })).code, 'BAD_CODE');
});

test('hádání kódu: po pěti chybách neplatí ani správný, bez kódu stejná odpověď', async () => {
  const t = setup();
  const none = await t.call('POST', '/worker/pair', { body: { code: 'ABCD-EFGH' } });
  const { body: { code } } = await t.call('POST', '/api/worker/kod');
  for (let i = 0; i < 5; i++) {
    const bad = await t.call('POST', '/worker/pair', { body: { code: i % 2 ? undefined : 'AAAA-AAAA' } });
    assert.deepEqual(bad, none);
  }
  assert.deepEqual(await t.call('POST', '/worker/pair', { body: { code } }), none);
  assert.equal((await t.call('GET', '/api/worker')).body.pairing.triesLeft, 0);
  assert.equal((await t.call('GET', '/api/worker')).body.pending, null);
});

test('workers.json obsahuje jen povolená pole a otisk tokenu', async () => {
  const t = setup();
  const { token, workerId } = await t.approved();
  assert.match(token, /^[0-9a-f]{64}$/);
  const raw = readFileSync(join(t.dir, 'workers.json'), 'utf8');
  const [w] = JSON.parse(raw);
  assert.deepEqual(Object.keys(w).sort(), ['approvedAt', 'id', 'lastSeen', 'name', 'tokenHash']);
  assert.equal(w.id, workerId);
  for (const text of [raw, t.logs.join('\n'), JSON.stringify(t.audits)]) assert.ok(!text.includes(token));
});

test('úlohy dostane až schválený počítač a schválený smí být jen jeden', async () => {
  const t = setup();
  t.jobs.enqueue(llm('a'));
  const first = await t.pair('První');
  t.token = first.token;
  assert.equal((await t.next()).code, 'NOT_APPROVED');
  assert.equal((await t.beat('x')).code, 'NOT_APPROVED');
  assert.equal((await t.result('x')).code, 'NOT_APPROVED');
  assert.equal((await t.blob('x')).code, 'NOT_APPROVED');
  assert.equal((await t.call('GET', '/api/worker')).body.pending.name, 'První');
  await t.call('POST', '/api/worker/schvalit', { body: { workerId: first.workerId } });
  assert.equal((await t.next()).status, 200);

  const second = await t.pair('Druhý');
  const answer = await t.call('POST', '/api/worker/schvalit', { body: { workerId: second.workerId } });
  assert.equal(answer.status, 409);
  assert.equal(answer.code, 'WORKER_EXISTS');
  t.token = second.token;
  assert.equal((await t.next()).code, 'NOT_APPROVED');
  t.token = first.token;
  assert.equal((await t.next()).status, 200, 'párování dalšího počítače nesmí odpojit schválený');
  assert.equal((await t.call('POST', '/api/worker/schvalit', { body: { workerId: 'neznámé' } })).status, 404);
});

test('bez tokenu, s cizím nebo zkomoleným tokenem 401', async () => {
  const t = setup();
  await t.approved();
  for (const token of [undefined, 'f'.repeat(64), 'krátký', `${t.token}0`, t.token.slice(1)]) {
    const r = await t.call('POST', '/worker/next', { token, body: {} });
    assert.equal(r.status, 401);
  }
});

test('odvolání: dotaz skončí 401, token neplatí ani po restartu a rozdělaná úloha se vrátí bez ztráty pokusu', async () => {
  const t = setup({ pollMs: 5000 });
  collect(t);
  await t.approved();
  // odvolání ochranu zesiluje, proto jde bez hesla; schválení ji zeslabuje a heslo chce
  assert.equal(t.routes.get('POST /api/worker/odvolat').opts.sudo, undefined);
  assert.equal(t.routes.get('POST /api/worker/schvalit').opts.sudo, true);
  const poll = t.next();
  await tick();
  assert.equal((await t.call('POST', '/api/worker/odvolat')).body.paired, false);
  assert.equal((await poll).status, 401);

  await t.approved();
  t.jobs.enqueue(llm('a'));
  const job = (await t.next()).body;
  const old = t.token;
  await t.call('POST', '/api/worker/odvolat');
  for (const r of [await t.next(), await t.beat(job.id), await t.result(job.id), await t.blob(job.id)]) assert.equal(r.status, 401);
  assert.equal(t.jobs.status().waiting, 1);

  await t.jobs.stop();
  const again = setup({ dataDir: t.dir });
  again.token = old;
  assert.equal((await again.next()).status, 401);
});

test('odvolání platí hned, i když se nepodaří zápis, a chyba zápisu se nezamlčí', async () => {
  const t = setup();
  await t.approved();
  rmSync(t.dir, { recursive: true, force: true });
  writeFileSync(t.dir, '');
  await assert.rejects(t.call('POST', '/api/worker/odvolat'));
  assert.equal((await t.next()).status, 401);
  await assert.rejects(t.call('POST', '/api/worker/odvolat'), 'opakované odvolání zapisuje znovu');
});

test('dlouhé dotazování: 204 po lhůtě, probuzení novou úlohou, druhý dotaz ukončí první', async () => {
  const t = setup({ pollMs: 40 });
  await t.approved();
  assert.equal((await t.next()).status, 204);

  const poll = t.next();
  await tick();
  assert.equal(t.jobs.status().online, true);
  t.jobs.enqueue(llm('a'));
  const got = await poll;
  assert.equal(got.status, 200);
  assert.deepEqual(got.body, { id: got.body.id, kind: 'llm', input: { messages: [{ role: 'user', content: SECRET }] }, limits: { maxS: 60 }, leaseS: 120 });
  await t.result(got.body.id);

  const one = t.next();
  await tick();
  const two = t.next();
  assert.equal((await one).status, 204);
  t.jobs.enqueue(llm('b'));
  assert.equal((await two).status, 200);
});

test('odpojený klient nenechá časovač ani posluchače a úlohu si neodnese', async () => {
  const t = setup({ pollMs: 60_000 });
  await t.approved();
  const live = trackTimers();
  const ac = new AbortController();
  let listeners = 0;
  const { addEventListener: on, removeEventListener: off } = ac.signal;
  ac.signal.addEventListener = (...a) => { listeners += 1; on.apply(ac.signal, a); };
  ac.signal.removeEventListener = (...a) => { listeners -= 1; off.apply(ac.signal, a); };
  const poll = t.next({ signal: ac.signal });
  await tick();
  assert.equal(live.size, 1);
  ac.abort();
  assert.equal((await poll).status, 204);
  assert.equal(live.size, 0);
  assert.equal(listeners, 0);
  t.jobs.enqueue(llm('a'));
  assert.deepEqual([t.jobs.status().waiting, t.jobs.status().running], [1, 0]);

  const gone = new AbortController();
  gone.abort();
  assert.equal((await t.next({ signal: gone.signal })).status, 204);
  assert.equal(t.jobs.status().waiting, 1);
});

test('odpojení při načítání souboru nebo při odesílání odpovědi vrátí úlohu bez ztráty pokusu', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.blobs.set('b1', 'pdf');
  t.jobs.enqueue(ocr('a'));
  for (let i = 0; i < 4; i++) {
    const ac = new AbortController();
    const poll = t.next({ signal: ac.signal });
    ac.abort();
    assert.equal((await poll).status, 204);
  }
  for (let i = 0; i < 4; i++) {
    const ac = new AbortController();
    assert.equal((await t.next({ signal: ac.signal })).status, 200);
    ac.abort();
    assert.equal(t.jobs.status().waiting, 1);
  }
  assert.equal((await t.next()).status, 200);
  assert.equal(got.bad.length, 0);
});

test('priorita, pořadí a schopnosti počítače', async () => {
  const t = setup();
  collect(t);
  await t.approved();
  t.blobs.set('b1', 'pdf');
  t.jobs.enqueue(llm('nízká', { prio: 1 }));
  t.jobs.enqueue(llm('první', { input: { messages: [], n: 1 } }));
  t.jobs.enqueue(llm('druhá', { input: { messages: [], n: 2 } }));
  t.jobs.enqueue(ocr('vysoká', { prio: 9 }));
  const order = [];
  const take = async (caps) => {
    const { status, body } = await t.next({ caps });
    if (status !== 200) return status;
    order.push(body.kind === 'ocr' ? 'ocr' : body.input.n ?? 0);
    await t.result(body.id, body.kind === 'ocr' ? { result: { pages: [], truncated: false } } : {});
    return status;
  };
  await take({ llm: true });
  await take(CAPS);
  await take(CAPS);
  await take(CAPS);
  assert.deepEqual(order, [1, 'ocr', 2, 0]);
  t.jobs.enqueue(ocr('jen-ocr'));
  assert.equal(await take({ llm: true, ocr: false }), 204);
  assert.equal(t.jobs.status().perKind.ocr.waiting, 1);
});

test('stejný klíč nahradí čekající úlohu a drží místo ve frontě', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a', { input: { messages: [], v: 1 } }));
  t.jobs.enqueue(llm('b', { input: { messages: [], v: 'b' } }));
  t.jobs.enqueue(llm('a', { input: { messages: [], v: 2 }, meta: { v: 2 } }));
  assert.equal(t.jobs.status().waiting, 2);
  const { body } = await t.next();
  assert.equal(body.input.v, 2);
  await t.result(body.id);
  await t.jobs.idle();
  assert.deepEqual(got.ok[0].meta, { v: 2 });
});

test('stejný klíč za běhu: shodné zadání se neopakuje, změněné zruší běžící a starý výsledek se nepředá', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a', { meta: { v: 1 } }));
  const first = (await t.next()).body;
  assert.equal(t.jobs.enqueue(llm('a', { meta: { v: 1 } })), true);
  assert.equal(t.jobs.status().waiting, 0);
  assert.equal((await t.beat(first.id)).body.ok, true);

  t.jobs.enqueue(llm('a', { meta: { v: 2 } }));
  assert.equal(t.jobs.status().waiting, 1);
  assert.deepEqual((await t.beat(first.id)).body, { cancel: true });
  assert.equal((await t.result(first.id)).status, 200);
  const second = (await t.next()).body;
  assert.notEqual(second.id, first.id);
  await t.result(second.id);
  await t.jobs.idle();
  assert.deepEqual(got.ok.map((x) => x.meta.v), [2]);
});

test('zápůjčka vyprší přesně po 120 s, hlášení ji prodlouží a pozdní výsledek dostane 409', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  const { body: job } = await t.next();
  t.now += 119_999;
  assert.equal((await t.beat(job.id, 0.5)).body.ok, true);
  assert.equal((await t.call('GET', '/api/worker')).body.current.progress, 0.5);
  t.now += 119_999;
  assert.equal(t.jobs.status().running, 1);
  t.now += 1;
  assert.deepEqual([t.jobs.status().running, t.jobs.status().waiting], [0, 1]);
  assert.deepEqual((await t.beat(job.id)).body, { cancel: true });
  const late = await t.result(job.id);
  assert.deepEqual([late.status, late.code], [409, 'LEASE_EXPIRED']);
  await t.jobs.idle();
  assert.equal(got.ok.length, 0);
});

test('třetí vypršení úlohu ukončí chybou', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  for (let i = 0; i < 3; i++) {
    assert.equal((await t.next()).status, 200);
    t.now += 2 * MIN;
    t.jobs.status();
  }
  await t.jobs.idle();
  assert.equal(got.bad.length, 1);
  assert.equal(got.bad[0].error.code, 'TIMEOUT');
  assert.deepEqual(got.bad[0].meta, { ref: 'a' });
  assert.equal((await t.next()).status, 204);
});

test('vypršení se pozná i bez dalšího požadavku', async (c) => {
  const t = setup();
  await t.approved();
  t.jobs.enqueue(llm('a'));
  c.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal((await t.next()).status, 200);
  t.now += 2 * MIN;
  c.mock.timers.tick(2 * MIN);
  assert.ok(t.logs.some((l) => l.includes('vypršela')));
});

test('jen jedna zapůjčená úloha: nový dotaz tu předchozí vrátí a její výsledek už neplatí', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a', { input: { messages: [], v: 'a' } }));
  t.jobs.enqueue(llm('b', { input: { messages: [], v: 'b' } }));
  const a = (await t.next()).body;
  const b = (await t.next()).body;
  assert.equal(b.input.v, 'b', 'po pádu nad úlohou jdou na řadu nejdřív ostatní');
  assert.equal(t.jobs.status().running, 1);
  assert.equal((await t.result(a.id)).status, 409);
  await t.result(b.id);
  const again = (await t.next()).body;
  assert.equal(again.input.v, 'a');
  await t.next();
  await t.next();
  await t.jobs.idle();
  assert.equal(got.bad.length, 1);
  assert.equal(got.bad[0].error.code, 'ABANDONED');
});

test('výsledek je idempotentní, i když přijde dvakrát současně', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  const { body: job } = await t.next();
  const answers = await Promise.all([t.result(job.id), t.result(job.id)]);
  answers.push(await t.result(job.id));
  t.now += 60 * MIN;
  answers.push(await t.result(job.id));
  for (const r of answers) assert.deepEqual(r, { status: 200, body: { ok: true } });
  await t.jobs.idle();
  assert.equal(got.ok.length, 1);
  assert.deepEqual(got.ok[0].result, { text: 'hotovo', model: 'qwen', promptTokens: null, outTokens: 50, truncated: false });
});

test('chyba prostředí nestojí pokus, zastaví frontu na 5 minut a jde ručně zrušit', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  const env = async () => t.result((await t.next()).body.id, { ok: false, result: undefined, error: { code: 'ENV', message: 'Model není stažený.' } });
  for (let i = 0; i < 5; i++) {
    assert.equal((await env()).status, 200);
    assert.equal((await t.next()).status, 204);
    t.now += 5 * MIN - 1;
    assert.equal((await t.next()).status, 204);
    t.now += 1;
  }
  await env();
  assert.deepEqual(t.jobs.status().problem, { message: 'Model není stažený.', until: new Date(t.now + 5 * MIN).toISOString() });
  const { body } = await t.call('POST', '/api/worker/pozastavit', { body: { paused: false } });
  assert.equal(body.problem, null);
  assert.equal((await t.next()).status, 200);
  assert.equal(got.bad.length, 0);
});

test('po konci pauzy se probudí i čekající dotaz', async (c) => {
  const t = setup({ pollMs: 6 * MIN });
  await t.approved();
  t.jobs.enqueue(llm('a'));
  c.mock.timers.enable({ apis: ['setTimeout'] });
  await t.result((await t.next()).body.id, { ok: false, error: { code: 'ENV' } });
  const poll = t.next();
  await tick();
  t.now += 5 * MIN;
  c.mock.timers.tick(5 * MIN);
  assert.equal((await poll).status, 200);
});

test('jiná chyba: tři pokusy a pak předání modulu', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  for (let i = 0; i < 3; i++) {
    const { body } = await t.next();
    await t.result(body.id, { ok: false, error: { code: 'model crash!', message: `řádek\n${'x'.repeat(5000)}` } });
  }
  await t.jobs.idle();
  assert.equal(got.bad.length, 1);
  assert.equal(got.bad[0].error.code, 'MODELCRASH');
  assert.ok(got.bad[0].error.message.length <= 300 && !got.bad[0].error.message.includes('\n'));
  assert.equal(t.jobs.status().perKind.llm.failed, 1);
});

test('pozastavení uživatelem: běžící úloha doběhne, další se nevydá', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  t.jobs.enqueue(llm('b'));
  const { body: job } = await t.next();
  assert.equal((await t.call('POST', '/api/worker/pozastavit', { body: { paused: true } })).body.paused, true);
  assert.equal((await t.beat(job.id)).body.ok, true);
  await t.result(job.id);
  await t.jobs.idle();
  assert.equal(got.ok.length, 1);
  assert.equal((await t.next()).status, 204);
  assert.equal((await t.call('POST', '/api/worker/pozastavit', { body: { paused: 'ano' } })).status, 422);
  await t.call('POST', '/api/worker/pozastavit', { body: { paused: false } });
  assert.equal((await t.next()).status, 200);
});

test('zavření části: čekající úlohy zmizí, výsledek běžící se zapečetí a po otevření předá', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.blobs.set('b1', 'pdf-bajty');
  t.jobs.enqueue(ocr('běží'));
  const { body: job } = await t.next();
  t.jobs.enqueue(ocr('čeká'));
  t.jobs.enqueue(llm('pošta'));
  t.close('private');
  assert.deepEqual([t.jobs.status().waiting, t.jobs.status().perKind.ocr.waiting], [1, 0]);
  assert.equal(t.jobs.enqueue(ocr('nová')), false);

  t.blobs.clear();
  assert.equal(String((await t.blob(job.id)).body.body), 'pdf-bajty', 'vstup zapůjčené úlohy zůstává v paměti');
  const result = { pages: [{ n: 1, text: SECRET, source: 'ocr', conf: 91.5 }], truncated: false };
  assert.equal((await t.result(job.id, { result })).status, 200);
  assert.equal((await t.result(job.id, { result })).status, 200);
  assert.equal(got.ok.length, 0);
  assert.deepEqual(t.sealed, [{ comp: 'private', type: SEALED_JOB, obj: { handler: 'test', meta: { ref: 'běží' }, result } }]);

  t.open.private = 'open';
  await t.jobs.replay(t.sealed[0].obj);
  assert.deepEqual(got.ok, [{ result, meta: { ref: 'běží' } }]);
});

test('když zapečetění selže, worker dostane 503 a zopakovaný výsledek projde', async () => {
  const t = setup();
  collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  const { body: job } = await t.next();
  t.close('ops');
  t.sealError = Object.assign(new Error('plný disk'), { code: 'ENOSPC' });
  const bad = await t.result(job.id);
  assert.deepEqual([bad.status, bad.code], [503, 'RETRY']);
  t.sealError = null;
  assert.equal((await t.result(job.id)).status, 200);
  assert.equal(t.sealed.length, 1);
  assert.equal(t.jobs.status().running, 0);
});

test('nový dotaz během pečetění počká a úloha se neopakuje', async () => {
  const t = setup();
  collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  const { body: job } = await t.next();
  t.close('ops');
  let release;
  const { seal } = t.ctx.vault;
  t.ctx.vault.seal = async (...a) => { await new Promise((r) => { release = r; }); return seal(...a); };
  const sent = t.result(job.id);
  await tick();
  t.now += 5 * MIN;
  const poll = t.next();
  await tick();
  release();
  assert.equal((await sent).status, 200);
  assert.equal((await poll).status, 204);
  assert.equal(t.sealed.length, 1);
});

test('i konečná chyba v zavřené části se zapečetí a předá po otevření', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('a'));
  await t.next();
  await t.next();
  const { body: job } = await t.next();
  t.close('ops');
  await t.result(job.id, { ok: false, error: { code: 'CRASH', message: 'Konec' } });
  await t.jobs.idle();
  assert.deepEqual(t.sealed[0].obj, { handler: 'test', meta: { ref: 'a' }, error: { code: 'CRASH', message: 'Konec' } });
  await t.jobs.replay(t.sealed[0].obj);
  assert.equal(got.bad[0].error.code, 'CRASH');
});

test('část se zavře až během zpracování: výsledek se zapečetí; při opakování chyba zámku projde ven', async () => {
  const t = setup();
  await t.approved();
  t.jobs.handler('test', async () => { throw new LockedError('ops'); });
  t.jobs.enqueue(llm('a'));
  await t.result((await t.next()).body.id);
  await t.jobs.idle();
  assert.equal(t.sealed.length, 1);
  await assert.rejects(t.jobs.replay(t.sealed[0].obj), LockedError);
  await assert.rejects(t.jobs.replay({ handler: 'test' }), TypeError);
});

test('chyba obsluhy se předá modulu jako HANDLER a neobjeví se v logu', async () => {
  const t = setup();
  const got = collect(t);
  t.jobs.handler('test', async () => { throw new Error(SECRET); });
  await t.approved();
  t.jobs.enqueue(llm('a'));
  assert.equal((await t.result((await t.next()).body.id)).status, 200);
  await t.jobs.idle();
  assert.equal(got.bad[0].error.code, 'HANDLER');
  assert.ok(!t.logs.join('\n').includes(SECRET));
});

test('odpověď na výsledek nečeká na obsluhu, ta smí čekat na další úlohu', async () => {
  const t = setup();
  await t.approved();
  let release;
  t.jobs.handler('test', () => new Promise((r) => { release = r; }));
  t.jobs.enqueue(llm('a'));
  t.jobs.enqueue(llm('b'));
  assert.equal((await t.result((await t.next()).body.id)).status, 200);
  assert.equal((await t.next()).status, 200);
  release();
});

test('soubor dostane jen držitel zápůjčky', async () => {
  const t = setup();
  collect(t);
  await t.approved();
  t.blobs.set('b1', 'pdf-bajty');
  t.jobs.enqueue(ocr('a'));
  const { body: job } = await t.next();
  assert.deepEqual(job.input, { mime: 'application/pdf', langs: 'ces+eng', maxPages: 5 });
  const file = (await t.blob(job.id)).body;
  assert.equal(String(file.body), 'pdf-bajty');
  assert.equal((await t.blob('0'.repeat(32))).status, 409);
  const other = await t.pair('Cizí');
  assert.equal((await t.blob(job.id, other.token)).status, 403);
  assert.equal((await t.blob(job.id, 'f'.repeat(64))).status, 401);
  await t.result(job.id, { result: { pages: [], truncated: false } });
  assert.equal((await t.blob(job.id)).status, 409);

  t.jobs.enqueue(ocr('b'));
  const { body: late } = await t.next();
  t.now += 2 * MIN;
  assert.equal((await t.blob(late.id)).status, 409);

  t.jobs.cancel('b');
  t.jobs.enqueue(llm('c'));
  assert.equal((await t.blob((await t.next()).body.id)).status, 404);
});

test('bajty lze předat přímo, vstup je snímek a zvuk projde stejně', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  const data = Buffer.from('zvuk');
  const input = { data, mime: 'audio/ogg', lang: 'cs' };
  t.jobs.enqueue({ key: 's', kind: 'stt', comp: 'ops', handler: 'test', input });
  data.fill(0);
  input.lang = 'xx';
  const { body: job } = await t.next();
  assert.deepEqual(job.input, { mime: 'audio/ogg', lang: 'cs' });
  assert.equal(String((await t.blob(job.id)).body.body), 'zvuk');
  await t.result(job.id, { result: { text: 'ahoj', navic: 1 } });
  await t.jobs.idle();
  assert.deepEqual(got.ok[0], { result: { text: 'ahoj' }, meta: null });
});

test('nečitelný soubor ukončí úlohu a dotaz pokračuje další', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(ocr('bez-souboru', { prio: 9 }));
  t.jobs.enqueue(llm('b'));
  assert.equal((await t.next()).body.kind, 'llm');
  await t.jobs.idle();
  assert.equal(got.bad[0].error.code, 'BLOB');
  assert.ok(!JSON.stringify([t.logs, got.bad]).includes(SECRET));
});

test('zrušení podle předpony: čekající hned, běžící přes hlášení, výsledek se zahodí', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm('posta:1'));
  const { body: job } = await t.next();
  t.jobs.enqueue(llm('posta:2'));
  t.jobs.enqueue(llm('ucty:1'));
  assert.equal(t.jobs.cancel('posta:'), 2);
  assert.equal(t.jobs.status().waiting, 1);
  assert.deepEqual((await t.beat(job.id)).body, { cancel: true });
  assert.equal((await t.result(job.id)).status, 200);
  await t.jobs.idle();
  assert.equal(got.ok.length + got.bad.length, 0);
  assert.throws(() => t.jobs.cancel(''), TypeError);
  assert.throws(() => t.jobs.cancel(), TypeError);

  await t.next();
  t.jobs.cancel('ucty:');
  t.now += 2 * MIN;
  assert.deepEqual([t.jobs.status().running, t.jobs.status().waiting], [0, 0], 'zrušená úloha se po vypršení nevrací');
});

test('limity: počet, velikost vstupu a chybné zadání', async () => {
  const t = setup();
  for (let i = 0; i < 2000; i++) t.jobs.enqueue(llm(`k${i}`));
  assert.throws(() => t.jobs.enqueue(llm('navíc')), { code: 'QUEUE_FULL' });
  assert.equal(t.jobs.enqueue(llm('k5', { input: { messages: [], v: 2 } })), true, 'nahrazení se vejde i do plné fronty');
  t.jobs.cancel('k');
  assert.throws(() => t.jobs.enqueue(llm('velká', { input: { messages: ['x'.repeat(2 * 1024 * 1024)] } })), { code: 'INPUT_TOO_LARGE' });
  const mib = Buffer.alloc(16 * 1024 * 1024);
  for (let i = 0; i < 3; i++) t.jobs.enqueue(ocr(`d${i}`, { input: { data: mib, mime: 'image/png' } }));
  assert.throws(() => t.jobs.enqueue(ocr('d3', { input: { data: mib, mime: 'image/png' } })), { code: 'QUEUE_FULL' });
  for (const bad of [{ kind: 'jiné' }, { comp: 'x' }, { prio: 10 }, { prio: 1.5 }, { key: '' }, { handler: null }, { input: null }, { input: { blobId: 'b' } }]) {
    assert.throws(() => t.jobs.enqueue(llm('z', bad)), TypeError);
  }
  assert.throws(() => t.jobs.enqueue(ocr('z', { input: { mime: 'image/png' } })), TypeError);
});

test('neplatný výsledek se nepředá a počítá se jako pokus', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.blobs.set('b1', 'pdf');
  const page = { n: 1, text: 'a', source: 'ocr', conf: 1 };
  const bad = [
    null, 'text', { pages: 'x' }, { pages: [{ ...page, n: 0 }] }, { pages: [{ ...page, text: 5 }] }, { pages: [{ ...page, source: 'web' }] },
    { pages: [{ ...page, text: 'a'.repeat(200_001) }] }, { pages: Array.from({ length: 22 }, () => ({ ...page, text: 'a'.repeat(199_000) })) },
  ];
  for (const [i, result] of bad.entries()) {
    t.jobs.enqueue(ocr(`k${i}`, { prio: 9 }));
    const r = await t.result((await t.next()).body.id, { result });
    assert.deepEqual([r.status, r.code], [422, 'BAD_RESULT']);
    t.jobs.cancel(`k${i}`);
  }
  t.jobs.enqueue(ocr('dost'));
  for (let i = 0; i < 3; i++) await t.result((await t.next()).body.id, { result: {} });
  await t.jobs.idle();
  assert.equal(got.ok.length, 0);
  assert.equal(got.bad[0].error.code, 'BAD_RESULT');

  t.jobs.enqueue(ocr('hranice'));
  const text = 'ž'.repeat(200_000);
  await t.result((await t.next()).body.id, { result: { pages: [{ n: 1, text, source: 'text' }] } });
  await t.jobs.idle();
  assert.deepEqual(got.ok[0].result, { pages: [{ n: 1, text, source: 'text', conf: null }], truncated: false });
  assert.equal((await t.call('POST', '/worker/result', { token: t.token, body: { ok: true } })).status, 422);
});

test('stav: rychlost, dostupnost a žádný obsah úloh', async () => {
  const t = setup();
  collect(t);
  assert.deepEqual(t.jobs.status(), {
    paired: false, online: false, lastSeen: null, name: null, waiting: 0, running: 0,
    perKind: Object.fromEntries(['ocr', 'llm', 'stt'].map((k) => [k, { waiting: 0, running: 0, done: 0, failed: 0, avgS: null }])),
    speed: { llm: null, ocr: null }, paused: false, problem: null,
  });
  await t.approved();
  t.jobs.enqueue(llm('a'));
  const { body: job } = await t.next();
  t.now += 10_000;
  await t.result(job.id);
  t.jobs.enqueue(llm('b'));
  await t.next();
  const { body } = await t.call('GET', '/api/worker');
  assert.equal(body.speed.llm, 5);
  assert.equal(body.perKind.llm.avgS, 10);
  assert.equal(body.current.kind, 'llm');
  assert.deepEqual(body.models, ['qwen']);
  assert.equal(body.online, true);
  assert.ok(!JSON.stringify(body).includes(SECRET) && !JSON.stringify(body).includes(t.token));
  t.now += 91_000;
  assert.equal(t.jobs.status().online, false);
});

test('spárování přežije restart, poškozený soubor znamená žádný počítač', async () => {
  const t = setup();
  await t.approved();
  await t.jobs.stop();
  const again = setup({ dataDir: t.dir });
  again.token = t.token;
  assert.equal(again.jobs.status().name, 'Pracovna');
  assert.equal((await again.next()).status, 204);
  await again.jobs.stop();
  writeFileSync(join(t.dir, 'workers.json'), '{"neúplné');
  const broken = setup({ dataDir: t.dir });
  broken.token = t.token;
  assert.equal(broken.jobs.status().paired, false);
  assert.equal((await broken.next()).status, 401);
});

test('konec aplikace ukončí čekající dotaz a nic nepřijímá', async () => {
  const t = setup({ pollMs: 60_000 });
  await t.approved();
  const live = trackTimers();
  const poll = t.next();
  await tick();
  await t.jobs.stop();
  assert.equal((await poll).status, 204);
  assert.equal(live.size, 0);
  assert.equal(t.jobs.enqueue(llm('a')), false);
});

test('obsah, klíče ani údaje o úlohách se nedostanou do logu, auditu ani na disk', async () => {
  const t = setup();
  const got = collect(t);
  await t.approved();
  t.jobs.enqueue(llm(`klíč ${SECRET}`, { meta: { subject: SECRET } }));
  await t.next();
  t.now += 2 * MIN;
  await t.result((await t.next()).body.id, { ok: false, error: { code: 'X', message: SECRET } });
  await t.result((await t.next()).body.id, { ok: false, error: { code: 'X', message: SECRET } });
  t.jobs.enqueue(llm('b'));
  await t.result((await t.next()).body.id, { ok: false, error: { code: 'ENV', message: SECRET } });
  await t.jobs.idle();
  assert.equal(got.bad.length, 1);
  assert.ok(t.logs.length >= 3);
  const text = `${t.logs.join('\n')}${JSON.stringify(t.audits)}${readFileSync(join(t.dir, 'workers.json'), 'utf8')}`;
  assert.ok(!text.includes('Tajný') && !text.includes('Bože') && !text.includes('klíč '));
});

test('přes skutečný server: párování, dlouhý dotaz, odpojení, soubor a velký výsledek', async () => {
  const t = setup();
  const http = createHttp({ version: '0', log: t.ctx.log, authenticate: () => ({ sudo: true }), isOpen: (c) => t.open[c] === 'open', col: () => null });
  const jobs = createJobs({ ...t.ctx, route: http.route, machineRoute: http.machineRoute, reply: http.reply, file: http.file }, { pollMs: 5000 });
  await new Promise((r) => { http.server.listen(0, '127.0.0.1', r); });
  cleanups.push(async () => { await jobs.stop(); await http.close(1000); });
  const base = `http://127.0.0.1:${http.server.address().port}`;
  const session = 'a'.repeat(64);
  const send = (method, path, token, body, signal) => fetch(base + path, {
    method, signal, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body ?? {}),
  });
  const { code } = await (await send('POST', '/api/worker/kod', session)).json();
  const { workerId, token } = await (await send('POST', '/worker/pair', 'x', { code, name: 'PC' })).json();
  assert.equal((await send('POST', '/worker/next', token, { caps: CAPS })).status, 403);
  assert.equal((await send('POST', '/api/worker/schvalit', session, { workerId })).status, 200);

  const ac = new AbortController();
  const dead = send('POST', '/worker/next', token, { caps: CAPS }, ac.signal).catch((e) => e.name);
  await wait(100);
  ac.abort();
  assert.equal(await dead, 'AbortError');
  await wait(100);
  t.blobs.set('b1', Buffer.alloc(300_000, 7));
  let received = null;
  jobs.handler('test', async (result) => { received = result; });
  jobs.enqueue(ocr('a'));
  assert.equal(jobs.status().waiting, 1, 'odpojený klient si úlohu nevzal');

  const job = await (await send('POST', '/worker/next', token, { caps: CAPS })).json();
  const file = await send('GET', `/worker/blob/${job.id}`, token);
  assert.equal((await file.arrayBuffer()).byteLength, 300_000);
  // Python diakritiku zapisuje jako \uXXXX: 2,4 MB textu je v požadavku přes 7 MB.
  const pages = Array.from({ length: 6 }, (_, i) => ({ n: i + 1, text: 'ř'.repeat(200_000), source: 'ocr', conf: 90 }));
  const body = JSON.stringify({ id: job.id, ok: true, result: { pages, truncated: false } }).replaceAll('ř', '\\u0159');
  assert.ok(body.length > 7_000_000);
  assert.equal((await send('POST', '/worker/result', token, body)).status, 200);
  await jobs.idle();
  assert.equal(received.pages.length, 6);
  assert.equal((await send('POST', '/worker/next', session, { caps: CAPS })).status, 401, 'token relace ve strojové tabulce neplatí');
  assert.ok(!t.logs.join('\n').includes(token));
});

test('B4-INT-7: druhá instance se stejným tokenem dostane 409 DUPLICATE a zápůjčku první neopustí; mrtvou instanci převezme po 90 s', async () => {
  const t = setup({ pollMs: 400 });
  await t.approved();
  const A = 'a1'.repeat(8);
  const B = 'b2'.repeat(8);
  const nextAs = (instance) => t.call('POST', '/worker/next', { token: t.token, body: { caps: CAPS, models: ['qwen'], load: 0.1, instance } });
  t.jobs.enqueue(llm('a'));
  const got = await nextAs(A);
  assert.equal(got.status, 200);
  const { id } = got.body;
  const dup = await nextAs(B);
  assert.equal(dup.status, 409);
  assert.equal(dup.code, 'DUPLICATE');
  // zápůjčka první instance dál platí; tep ji drží při životě
  assert.equal((await t.call('POST', '/worker/beat', { token: t.token, body: { id, progress: 0.5, instance: A } })).body.ok, true);
  t.now += 60_000;
  assert.equal((await t.call('POST', '/worker/beat', { token: t.token, body: { id, progress: 0.6, instance: A } })).body.ok, true);
  t.now += 60_000;
  assert.equal((await nextAs(B)).code, 'DUPLICATE', 'tep instance A ji drží naživu');
  // instance A spadla uprostřed úlohy (už neposílá tep): po ONLINE_MS převezme instance B a zápůjčku opustí
  t.now += 91_000;
  const polling = nextAs(B);
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal((await nextAs(A)).code, 'DUPLICATE', 'B právě čeká v dotazu: teď je cizí instance A');
  const took = await polling;
  assert.notEqual(took.status, 409);
  // opuštěná úloha se vrátila do fronty a dostala ji B: dokončí ji
  if (took.status === 200) assert.equal((await t.result(took.body.id)).status, 200);
  // řádně ukončený běh (B už nečeká ani nedrží úlohu) nový běh neblokuje, ani během 90 s (worker --jednou, restart)
  assert.notEqual((await nextAs(A)).status, 409);
  // starší worker bez čísla instance se chová jako dřív
  assert.notEqual((await t.next()).status, 409);
});
