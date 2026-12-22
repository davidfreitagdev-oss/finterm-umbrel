// Python worker (worker/moje_worker.py) proti skutečnému serveru (lib/http.js + lib/jobs.js) a falešné Ollamě.
// Ověřuje, že obě strany protokolu /worker/* sedí: párování, schválení, úloha llm, chyba úlohy a odvolání.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttp } from '../../finterm-terminal/hooks/moje/lib/http.js';
import { createJobs } from '../../finterm-terminal/hooks/moje/lib/jobs.js';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), '..', 'worker', 'moje_worker.py');
const SECRET = 'Tajný obsah zprávy pro Boženu Vymyšlenou';
const SCHEMA = { type: 'object', properties: { shrnuti: { type: 'string' } }, required: ['shrnuti'] };

function findPython() {
  for (const cmd of [process.env.PYTHON, 'python3', 'python'].filter(Boolean)) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info >= (3, 10))'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === 'True') return cmd;
  }
  return null;
}
const PYTHON = findPython();

const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

function runWorker(args, timeout = 60_000) {
  return new Promise((resolve) => {
    const child = spawn(PYTHON, ['-I', '-X', 'utf8', WORKER, ...args], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill(), timeout);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const listen = (server) => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'moje-worker-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const logs = [];
  const open = { ops: 'open', private: 'open' };
  const ctx = {
    clock: () => Date.now(),
    log: (...a) => logs.push(a.join(' ')),
    dataDir: dir,
    vault: { info: () => ({ exists: true, ...open }), seal: async () => {}, readBlob: async () => Buffer.alloc(0) },
    audit: () => {},
    emit: () => {},
    on: () => {},
  };
  const web = createHttp({ version: '0', log: ctx.log, authenticate: () => ({ sudo: true }), isOpen: (c) => open[c] === 'open', col: () => null });
  const jobs = createJobs({ ...ctx, route: web.route, machineRoute: web.machineRoute, reply: web.reply, file: web.file }, { pollMs: 1000 });
  const port = await listen(web.server);
  cleanups.push(async () => { await jobs.stop(); await web.close(1000); });
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${'a'.repeat(64)}`, 'content-type': 'application/json' };
  const api = async (path, body) => (await fetch(base + path, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) })).json();

  const chats = [];
  const ollama = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const send = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/api/tags') return send({ models: [{ name: 'testmodel:1b', model: 'testmodel:1b', digest: 'a'.repeat(64) }] });
      const body = JSON.parse(raw);
      if (body.options?.num_predict !== 1) chats.push(body);
      return send({ message: { role: 'assistant', content: '{"ok":true}' }, done: true, done_reason: 'stop', prompt_eval_count: 12, eval_count: 5 });
    });
  });
  const llmPort = await listen(ollama);
  cleanups.push(() => new Promise((resolve) => { ollama.close(resolve); }));
  const conf = join(dir, 'worker.conf');
  writeFileSync(conf, [
    '[server]', `adresa = ${base}`, 'nazev = Zkušební počítač',
    '[worker]', `stav = ${join(dir, 'stav')}`, 'nastroje = podproces', 'ocr = ne', 'llm = ano', 'stt = ne',
    '[llm]', `adresa = http://127.0.0.1:${llmPort}`, 'model = testmodel:1b', 'nacteni_s = 10', '',
  ].join('\n'));
  return { dir, conf, jobs, api, chats, logs, tokenFile: join(dir, 'stav', 'token.json') };
}

test('Python worker přes skutečný server: párování, schválení, úloha llm, chyba úlohy a odvolání', { skip: !PYTHON && 'chybí Python 3.10+', timeout: 180_000 }, async () => {
  const t = await setup();
  const { code } = await t.api('/api/worker/kod', {});
  const paired = await runWorker(['-k', t.conf, 'spoj', code]);
  assert.equal(paired.code, 0, paired.stdout + paired.stderr);
  const stored = JSON.parse(readFileSync(t.tokenFile, 'utf8'));
  assert.match(stored.token, /^[0-9a-f]{64}$/);
  const overview = await t.api('/api/worker');
  assert.equal(overview.pending.name, 'Zkušební počítač');
  assert.equal(overview.pending.version, '1.0.0');

  const waiting = await runWorker(['-k', t.conf, 'over', '--rychle']);
  assert.match(waiting.stdout, /\[v pořádku\]\s+Moje odpovídá/, 'skutečný server odpoví na zkoušku přes /worker/beat bez tokenu');
  assert.match(waiting.stdout, /Spárováno, ale v aplikaci zatím neschváleno/);
  await t.api('/api/worker/schvalit', { workerId: stored.workerId });

  let received = null;
  t.jobs.handler('test', async (result) => { received = result; });
  t.jobs.failed('test', async () => { assert.fail('úloha nemá selhat'); });
  t.jobs.enqueue({
    key: 'mail:1', kind: 'llm', comp: 'ops', handler: 'test', prio: 5, limits: { maxS: 30 },
    input: { messages: [{ role: 'user', content: SECRET }], schema: SCHEMA, maxTokens: 50, temperature: 0, context: 2048, seed: 3, think: false },
  });
  const run = await runWorker(['-k', t.conf, 'bez', '--jednou']);
  assert.equal(run.code, 0, run.stderr);
  await t.jobs.idle();
  assert.deepEqual(received, { text: '{"ok":true}', model: 'testmodel:1b@sha256:aaaaaaaaaaaa', promptTokens: 12, outTokens: 5, truncated: false });
  const chat = t.chats[0];
  assert.equal(chat.truncate, false);
  assert.equal(chat.shift, false);
  assert.equal(chat.think, false);
  assert.deepEqual(chat.format, SCHEMA);
  assert.deepEqual(chat.options, { num_ctx: 2048, num_predict: 50, temperature: 0, seed: 3 });
  const status = t.jobs.status();
  assert.equal(status.perKind.llm.done, 1);
  const info = await t.api('/api/worker');
  assert.deepEqual(info.caps, { ocr: false, llm: true, stt: false });
  assert.deepEqual(info.models, ['testmodel:1b']);

  t.jobs.enqueue({ key: 'mail:2', kind: 'llm', comp: 'ops', handler: 'test', input: { messages: [{ role: 'nikdo', content: SECRET }] } });
  const bad = await runWorker(['-k', t.conf, 'bez', '--jednou']);
  assert.equal(bad.code, 0, bad.stderr);
  assert.match(bad.stderr, /chyba INPUT/);
  assert.equal(t.jobs.status().waiting, 1, 'chyba úlohy se počítá jako pokus a úloha se vrací do fronty');
  assert.equal(t.jobs.status().problem, null, 'INPUT není chyba prostředí, fronta se nepozastaví');

  for (const text of [paired.stdout + paired.stderr, run.stdout + run.stderr, bad.stderr, t.logs.join('\n')]) {
    assert.ok(!text.includes('Tajný') && !text.includes('Bože') && !text.includes(stored.token));
  }

  await t.api('/api/worker/odvolat', { workerId: stored.workerId });
  const revoked = await runWorker(['-k', t.conf, 'bez', '--jednou']);
  assert.equal(revoked.code, 3, revoked.stderr);
  assert.match(revoked.stderr, /odvolán/);
  assert.equal(existsSync(t.tokenFile), false, 'po odvolání worker token smaže');
});
