import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers.js';
import { WorkerSimError, connectWorkerSim, createWorkerSim } from './worker-sim.mjs';

const NOTE = { type: 'object', properties: { status: { type: 'string', enum: ['ceka', 'hotovo', 'chyba'] }, text: { type: ['string', 'null'] } }, required: ['status'] };

/** Malý modul: záznam se stavem AI jako v MODULY.md; po otevření zařadí znovu, co čeká. */
function notes(comp = 'ops') {
  const seen = { results: [], errors: [], opened: [] };
  let wake = () => {};
  seen.next = () => new Promise(r => { wake = r; });
  const mod = {
    name: 'poznamky',
    init(ctx) {
      ctx.collection('poznamky', { comp, schema: NOTE });
      const ask = rec => ctx.jobs.enqueue({
        key: `poznamky:${rec.id}:`, kind: 'llm', comp, handler: 'poznamky.ai', meta: { id: rec.id },
        input: { messages: [{ role: 'system', content: 'Shrňte.' }, { role: 'user', content: `vymyšlený text ${rec.id}` }], schema: { type: 'object' }, maxTokens: 50, temperature: 0 },
      });
      ctx.jobs.handler('poznamky.ai', async (result, meta) => {
        seen.results.push({ result, meta });
        await ctx.col('poznamky').patch(meta.id, { status: 'hotovo', text: result.text });
        wake();
      });
      ctx.jobs.failed('poznamky.ai', async (error, meta) => {
        seen.errors.push({ error, meta });
        await ctx.col('poznamky').patch(meta.id, { status: 'chyba' });
        wake();
      });
      ctx.on(`open:${comp}`, () => {
        const waiting = ctx.col('poznamky').list(r => r.status === 'ceka');
        seen.opened.push(waiting.length);
        for (const r of waiting) ask(r);
      });
      ctx.api.poznamky = {
        async add(id) {
          const rec = await ctx.col('poznamky').put({ id, status: 'ceka', text: null });
          ask(rec);
          return rec;
        },
      };
    },
  };
  return { mod, seen };
}

async function until(fn, ms = 10_000) {
  for (const end = Date.now() + ms; !fn();) {
    if (Date.now() > end) throw new Error('test: podmínka nenastala včas');
    await new Promise(r => { setTimeout(r, 10); });
  }
}

async function ready(t, comp) {
  const { mod, seen } = notes(comp);
  const app = await createTestApp({ modules: [mod] });
  t.after(app.close);
  await app.setup();
  return { app, seen };
}

test('falešný worker: párování přes rozhraní, schválení a odpověď na llm zpětným voláním', async t => {
  const { app, seen } = await ready(t);
  const asked = [];
  const sim = await connectWorkerSim(app, { llm: async input => { asked.push(input); return 'Krátké shrnutí.'; } });
  t.after(sim.stop);
  const got = seen.next();
  await app.ctx.api.poznamky.add('p1');
  const [done] = await sim.done(1);
  await got;

  assert.equal(done.outcome, 'ok');
  assert.equal(asked[0].messages.at(-1).content, 'vymyšlený text p1');
  assert.deepEqual(Object.keys(asked[0]).sort(), ['maxTokens', 'messages', 'schema', 'temperature']);
  assert.deepEqual(seen.results[0], { result: { text: 'Krátké shrnutí.', model: 'sim-model', promptTokens: null, outTokens: null, truncated: false }, meta: { id: 'p1' } });
  assert.equal(app.ctx.col('poznamky').get('p1').status, 'hotovo');

  const st = (await app.get('/api/worker')).json;
  assert.equal(st.paired, true);
  assert.equal(st.online, true);
  assert.equal(st.name, 'Testovací AI počítač');
  assert.equal(st.perKind.llm.done, 1);
});

test('falešný worker: chyba úlohy se po třech pokusech předá obsluze chyby', async t => {
  const { app, seen } = await ready(t);
  const sim = await connectWorkerSim(app, { llm: async () => { throw new WorkerSimError('MODEL', 'Model není načtený.'); } });
  t.after(sim.stop);
  const got = seen.next();
  await app.ctx.api.poznamky.add('p2');
  await got;
  assert.deepEqual(sim.log.map(e => e.outcome), ['error', 'error', 'error']);
  assert.deepEqual(seen.errors, [{ error: { code: 'MODEL', message: 'Model není načtený.' }, meta: { id: 'p2' } }]);
  assert.equal(app.ctx.col('poznamky').get('p2').status, 'chyba');
});

test('falešný worker: bez schválení úlohy nedostane, po odvolání skončí a zahodí token', async t => {
  const { app } = await ready(t);
  const sim = createWorkerSim({ port: app.port, llm: async () => 'x' });
  t.after(sim.stop);
  const code = (await app.post('/api/worker/kod', {})).json.code;
  await assert.rejects(sim.pair('AAAA-BBBB'), e => e.code === 'BAD_CODE');
  await sim.pair(code);
  assert.equal((await sim.request('POST', '/worker/next', { caps: { llm: true } })).json.code, 'NOT_APPROVED');
  assert.equal((await app.post('/api/worker/schvalit', { workerId: sim.workerId })).json.code, 'SUDO');
  await app.sudo();
  await app.post('/api/worker/schvalit', { workerId: sim.workerId });
  sim.start();
  const off = await app.post('/api/worker/odvolat', { workerId: sim.workerId });
  assert.equal(off.status, 200, off.text);
  await until(() => !sim.running);
  assert.equal(sim.revoked, true);
  assert.equal(sim.token, null);
  assert.equal(sim.running, false);
});

test('výsledek do zamčené části se po odemčení předá dřív, než modul znovu zařadí čekající úlohy', async t => {
  const { app, seen } = await ready(t, 'private');
  let release;
  const gate = new Promise(r => { release = r; });
  let started;
  const running = new Promise(r => { started = r; });
  const sim = await connectWorkerSim(app, { llm: async () => { started(); await gate; return 'Spočítáno při zamčení.'; } });
  t.after(sim.stop);

  await app.ctx.api.poznamky.add('p3');
  await running;
  assert.equal((await app.post('/api/lock', { full: false })).status, 200);
  assert.equal(app.ctx.vault.info().private, 'closed');
  release();
  const [done] = await sim.done(1);
  assert.equal(done.outcome, 'ok', 'výsledek se zapečetí a worker dostane potvrzení');
  assert.equal(seen.results.length, 0);

  const opened = seen.opened.length;
  assert.equal((await app.unlock()).status, 200);
  await until(() => seen.opened.length > opened);
  assert.equal(seen.results.length, 1);
  assert.deepEqual(seen.opened.slice(opened), [0], 'při open:private už záznam nečeká');
  assert.equal(app.ctx.col('poznamky').get('p3').text, 'Spočítáno při zamčení.');
  await new Promise(r => { setTimeout(r, 100); });
  assert.equal(sim.log.length, 1, 'úloha se nepočítala podruhé');
});

test('falešný worker: ocr dostane bajty souboru jen se zápůjčkou', async t => {
  const app = await createTestApp({
    modules: [{ name: 'sken', init(ctx) { ctx.jobs.handler('sken.ocr', async (result, meta) => { ctx.api.sken.done(result, meta); }); ctx.api.sken = { done() {} }; } }],
  });
  t.after(app.close);
  await app.setup();
  const bytes = Buffer.from('%PDF-1.7\nvymyšlený sken');
  let seenBytes = null;
  const sim = await connectWorkerSim(app, {
    ocr: async (input, data, job) => {
      seenBytes = data;
      assert.deepEqual(await job.beat(0.5), { cancel: false });
      return { pages: [{ n: 1, text: 'Vymyšlený text strany', source: 'ocr', conf: 0.9 }], truncated: false };
    },
  });
  t.after(sim.stop);
  const got = new Promise(r => { app.ctx.api.sken.done = (result, meta) => r({ result, meta }); });
  assert.equal(app.ctx.jobs.enqueue({ key: 'sken:1:', kind: 'ocr', comp: 'private', input: { data: bytes, mime: 'application/pdf', langs: 'ces+eng', maxPages: 5 }, handler: 'sken.ocr', meta: { n: 1 } }), true);
  const { result, meta } = await got;
  await sim.done(1);
  assert.deepEqual(seenBytes, bytes);
  assert.deepEqual(sim.log[0].input, { mime: 'application/pdf', langs: 'ces+eng', maxPages: 5 });
  assert.equal(result.pages[0].text, 'Vymyšlený text strany');
  assert.deepEqual(meta, { n: 1 });
  const late = await sim.request('GET', `/worker/blob/${sim.log[0].id}`);
  assert.equal(late.status, 409, 'po výsledku soubor nedostane nikdo');
});
