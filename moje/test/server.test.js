import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LockedError } from '../../finterm-terminal/hooks/moje/lib/util.js';
import { createTestApp, request, tempDir } from './helpers.js';

const DAY = 86_400_000;
const DOC = { type: 'object', properties: { title: { type: 'string' }, blobs: { type: 'array', items: { type: 'string' } } }, required: ['title'] };
// Stáří souborů na disku je skutečné, proto úklid potřebuje hodiny blízko skutečnému času.
let now = Date.now();
const PDF = Buffer.from('%PDF-1.7\nvymyšlený obsah');

function documents(extra = () => {}) {
  return {
    name: 'dokumenty',
    init(ctx) {
      ctx.collection('docs', { comp: 'private', schema: DOC, trash: true });
      ctx.blobRefs('docs', r => r.blobs ?? []);
      ctx.crud('/api/docs', 'docs');
      ctx.searchable('docs', r => ({ title: r.title, text: '', date: null, kind: 'dokument', link: '#/dokumenty' }));
      extra(ctx);
    },
  };
}
const ready = async (t, options) => { const app = await createTestApp(options); t.after(app.close); await app.setup(); return app; };
const blobFiles = app => fs.readdirSync(path.join(app.dir, 'blobs')).sort();
const cleanup = async app => { await app.ctx.auth.sweep(); app.app.scheduler.tick(); await app.app.scheduler.idle(); };

test('soubory: nahrání, typ podle obsahu, stažení jako příloha, chyby', async t => {
  const app = await ready(t, { modules: [documents()] });
  const up = await app.upload(PDF, { name: 'C:\\složka/Zpráva z vyšetření.html' });
  assert.equal(up.status, 200, up.text);
  const { blobId, ...rest } = up.json;
  assert.match(blobId, /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...rest, sha256: rest.sha256.length }, { name: 'Zpráva z vyšetření.html', size: PDF.length, mime: 'application/pdf', sha256: 64 });
  const down = await app.get(`/api/blobs/${blobId}`);
  assert.deepEqual(down.body, PDF);
  assert.equal(down.headers['content-type'], 'application/pdf');
  assert.equal(down.headers['content-length'], String(PDF.length));
  assert.equal(down.headers['content-disposition'], `attachment; filename="soubor-${blobId.slice(0, 8)}.pdf"; filename*=UTF-8''soubor-${blobId.slice(0, 8)}.pdf`);
  assert.match(down.headers['content-security-policy'], /^sandbox/);
  assert.equal((await app.upload('<svg xmlns="http://www.w3.org/2000/svg"/>', { name: 'obrazek.png' })).json.mime, 'application/octet-stream');

  assert.equal((await app.upload(PDF, { comp: 'jina' })).status, 422);
  assert.equal((await app.upload('')).json.code, 'EMPTY');
  assert.equal((await app.upload(PDF, { headers: { 'X-File-Name': '%E0%A4%A' } })).status, 422);
  assert.equal((await app.request('POST', '/api/blobs?comp=ops', { json: {} })).status, 415);
  assert.equal((await app.get(`/api/blobs/${'0'.repeat(32)}`)).status, 404);
  assert.equal((await app.get('/api/blobs/vault.json')).status, 404);
  assert.equal((await app.get(`/api/blobs/${blobId}`, { token: null })).status, 401);
  app.ctx.vault.close('private');
  assert.equal((await app.get(`/api/blobs/${blobId}`)).status, 423);
  assert.equal(app.logs.join().includes('vyšetření'), false);
});

test('soubor 40 MiB projde, o bajt větší skončí 413', async t => {
  const app = await ready(t);
  const max = Buffer.alloc(40 * 1024 * 1024, 7);
  const ok = await app.upload(max);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.size, max.length);
  assert.equal((await app.get(`/api/blobs/${ok.json.blobId}`)).body.equals(max), true);
  assert.equal((await app.upload(Buffer.concat([max, Buffer.from('x')]))).status, 413);
});

test('poškozený soubor skončí chybou, ne useknutým stažením', async t => {
  const app = await ready(t);
  const { blobId } = (await app.upload(PDF)).json;
  const file = path.join(app.dir, 'blobs', blobId), raw = fs.readFileSync(file);
  raw[raw.length - 1] ^= 1;
  fs.writeFileSync(file, raw);
  const r = await app.get(`/api/blobs/${blobId}`);
  assert.equal(r.status, 500);
  assert.equal(r.json.code, 'BLOB_DAMAGED');
});

test('úklid: blob bez odkazu starší než den, koš po 30 dnech i s přílohami', async t => {
  const app = await ready(t, { modules: [documents()], clock: Object.assign(() => now, { tick: ms => { now += ms; } }) });
  const add = async s => (await app.upload(`%PDF-${s}`)).json.blobId;
  const used = await add('a'), orphan = await add('b'), binned = await add('c');
  await app.post('/api/docs', { title: 'drží', blobs: [used] });
  const gone = (await app.post('/api/docs', { title: 'v koši', blobs: [binned] })).json;
  await app.del(`/api/docs/${gone.id}`);
  await cleanup(app);
  assert.equal(blobFiles(app).length, 3, 'nový blob se nemaže, uživatel ho možná právě přikládá');

  now += 2 * DAY;
  await app.unlock();
  await cleanup(app);
  assert.deepEqual(blobFiles(app), [used, binned].sort());
  assert.equal(blobFiles(app).includes(orphan), false);

  now += 29 * DAY;
  await app.unlock();
  await cleanup(app);
  assert.deepEqual(blobFiles(app), [used]);
  assert.equal((await app.get('/api/docs?smazane=1')).json.length, 0);
  assert.equal((await app.get('/api/docs')).json.length, 1);
});

test('úklid nic nesmaže, dokud je soukromá část zavřená', async t => {
  const app = await ready(t, { modules: [documents()], clock: () => now });
  const { blobId } = (await app.upload(PDF)).json;
  await app.post('/api/docs', { title: 'drží', blobs: [blobId] });
  await app.post('/api/lock', {});
  now += 3 * DAY;
  await cleanup(app);
  assert.equal(await app.app.store.sweepBlobs(), null);
  assert.deepEqual(blobFiles(app), [blobId]);
});

test('Dnes: pořadí podle naléhavosti a času, vadný ani zamčený poskytovatel neshodí ostatní', async t => {
  const item = (id, urgency, when = {}) => ({ id, kind: 'x', title: id, sub: null, urgency, link: '#/x', ...when });
  const app = await ready(t, { modules: [documents(ctx => {
    ctx.today(() => [item('bez-casu', 2), item('pozdeji', 2, { at: '2026-12-21T15:00:00.000Z' }), item('zitra', 1, { date: '2026-12-22' })]);
    ctx.today(async () => [item('dnes', 2, { date: '2026-12-21' }), item('hori', 3, { date: '2026-12-30' })]);
    ctx.today(() => { throw new Error('jméno pacienta'); });
    ctx.today(async () => { throw new LockedError('private'); });
    ctx.today(() => null);
    ctx.today(() => [item('spatny-odkaz', 3, { link: 'https://evil.example' }), item('spatna-nalehavost', 9), null, item('zbyde', 0)]);
  })] });
  const r = await app.get('/api/dnes');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.items.map(i => i.id), ['hori', 'dnes', 'pozdeji', 'bez-casu', 'zitra', 'zbyde']);
  assert.equal(r.json.day, '2026-12-21');
  assert.equal(r.json.failed, 3);
  assert.equal(r.json.locked, 1);
  assert.equal(app.logs.some(l => l.includes('pacienta')), false);
});

test('hledání přes rozhraní', async t => {
  const app = await ready(t, { modules: [documents()] });
  await app.post('/api/docs', { title: 'Očkovací průkaz' });
  await new Promise(r => { setTimeout(r, 50); });
  const r = await app.get('/api/hledat?q=ockovaci&kinds=dokument&comp=private&limit=5');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.items[0].title, 'Očkovací průkaz');
  assert.deepEqual((await app.get('/api/hledat')).json, { items: [] });
  for (const q of ['q=x&limit=0', 'q=x&limit=abc', 'q=x&comp=jina', `q=${'x'.repeat(201)}`]) assert.equal((await app.get(`/api/hledat?${q}`)).status, 422, q);
});

test('hledání: úryvek je {text, marks} bez řídicích znaků směru a pozice shod sedí', async t => {
  const notes = {
    name: 'poznamky-test',
    init(ctx) {
      ctx.collection('pozn', { comp: 'ops', schema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } } } });
      ctx.crud('/api/pozn', 'pozn');
      ctx.searchable('pozn', r => ({ title: r.title, text: r.body, date: null, kind: 'poznamka', link: '#/poznamky' }));
    },
  };
  const app = await ready(t, { modules: [notes] });
  await app.post('/api/pozn', { title: 'Faktura‮ fdp.exe', body: 'Dlouhý úvod.⁦ Platba za vodné a stočné⁩ přijde v lednu.' });
  await new Promise(r => { setTimeout(r, 50); });
  const r = await app.get(`/api/hledat?q=${encodeURIComponent('stočné')}`);
  assert.equal(r.status, 200, r.text);
  const hit = r.json.items[0];
  assert.equal(hit.title, 'Faktura fdp.exe');
  assert.equal(typeof hit.snippet, 'object');
  assert.equal(typeof hit.snippet.text, 'string');
  assert.doesNotMatch(hit.snippet.text, /[‪-‮⁦-⁩]|\[object Object\]/);
  assert.ok(hit.snippet.marks.length >= 1);
  const [a, b] = hit.snippet.marks[0];
  assert.equal(hit.snippet.text.slice(a, b).normalize('NFC').toLowerCase(), 'stočné');
});

test('vadný modul nevezme přístup k ostatním; chyba posluchače události se izoluje', async t => {
  const order = [];
  const app = await ready(t, { allowBrokenModules: true, modules: [
    { name: 'vadny', init() { throw new Error('tajný obsah'); } },
    documents(ctx => {
      ctx.on('open:private', () => { order.push('a'); throw new Error('tajný obsah'); });
      ctx.on('open:private', async () => { order.push('b'); throw new Error('tajný obsah'); });
      ctx.on('open:private', () => { order.push(`c:${ctx.col('docs').count()}`); });
      ctx.on('close:private', () => { order.push('zavreno'); assert.throws(() => ctx.col('docs').list(), LockedError); });
      ctx.api.docs = { count: () => ctx.col('docs').count() };
    }),
    { name: 'dalsi', init(ctx) { ctx.route('GET', '/api/pocet', async () => ({ n: ctx.api.docs.count() })); } },
  ] });
  assert.deepEqual(order, ['a', 'b', 'c:0']);
  assert.deepEqual((await app.get('/api/pocet')).json, { n: 0 });
  assert.deepEqual(app.ctx.modules.map(m => [m.name, m.ok]), [['vadny', false], ['dokumenty', true], ['dalsi', true]]);
  await app.post('/api/lock', {});
  assert.equal(order.at(-1), 'zavreno');
  assert.equal(app.logs.some(l => l.includes('tajný')), false);
});

test('výsledek AI přijatý při zamčení se po odemčení předá modulu', async t => {
  const got = [];
  const app = await ready(t, { modules: [documents(ctx => { ctx.jobs.handler('docs.popis', async (result, meta) => { got.push([result.text, meta.id]); }); })] });
  await app.post('/api/lock', { full: true });
  await app.ctx.vault.seal('private', 'job', { handler: 'docs.popis', meta: { id: 'd1' }, result: { text: 'popis' } });
  assert.deepEqual(got, []);
  await app.unlock();
  await new Promise(r => { setTimeout(r, 100); });
  assert.deepEqual(got, [['popis', 'd1']]);
  assert.equal(await app.ctx.vault.pending('private'), 0);
});

test('zápis do zavřené části se po odemčení objeví', async t => {
  const app = await ready(t, { modules: [documents()] });
  await app.post('/api/lock', { full: true });
  await app.ctx.col('docs').put({ title: 'přišlo při zamčení' });
  assert.throws(() => app.ctx.col('docs').list(), LockedError);
  await app.unlock();
  assert.deepEqual((await app.get('/api/docs')).json.map(d => d.title), ['přišlo při zamčení']);
});

test('poškozená data: odemknout jde, varování je v Dnes i v auditu', async t => {
  const app = await ready(t, { modules: [documents()] });
  for (const title of ['a', 'b', 'c']) await app.post('/api/docs', { title });
  await app.app.stop();
  const file = path.join(app.dir, 'db', 'docs.log');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[1] = lines[1].slice(0, -20);
  fs.writeFileSync(file, lines.join('\n'));
  await app.restart();
  assert.equal((await app.unlock()).status, 200);
  assert.equal((await app.get('/api/docs')).json.length, 2);
  const [w] = (await app.get('/api/dnes')).json.items;
  assert.equal(w.urgency, 3);
  assert.match(w.title, /poškozený/);
  assert.equal((await app.get('/api/audit')).json.some(x => x.kind === 'data.varovani' && x.info.collection === 'docs'), true);
  assert.equal((await app.post('/api/docs', { title: 'd' })).status, 503);
});

test('zastavení dokončí rozepsaný zápis a zavře trezor', async t => {
  const app = await ready(t, { modules: [documents()] });
  const writes = Array.from({ length: 30 }, (_, i) => app.ctx.col('docs').put({ title: `z${i}` }));
  const stopping = app.app.stop();
  await Promise.all(writes);
  await stopping;
  assert.deepEqual(app.ctx.vault.info(), { exists: true, ops: 'closed', private: 'closed' });
  await app.restart();
  await app.unlock();
  assert.equal((await app.get('/api/docs')).json.length, 30);
});

test('spuštění jako program: port a složka z prostředí, SIGTERM skončí čistě', async t => {
  const { dir, remove } = tempDir();
  t.after(remove);
  const script = fileURLToPath(new URL('../../finterm-terminal/hooks/moje/server.js', import.meta.url));
  const child = spawn(process.execPath, [script], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: path.join(dir, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(r => { child.on('exit', (code, signal) => r({ code, signal })); });
  let out = '';
  child.stderr.on('data', d => { out += d; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { out += d; const m = /běží na portu (\d+)\s/.exec(out); if (m) resolve(Number(m[1])); });
    exited.then(() => reject(new Error(`test: server skončil předčasně: ${out}`)));
  });
  assert.equal((await request(port, 'GET', '/healthz')).json.app, 'finterm-moje');
  child.kill('SIGTERM');
  const end = await exited;
  // Windows signál SIGTERM nedoručí, proces rovnou ukončí
  if (process.platform !== 'win32') assert.deepEqual(end, { code: 0, signal: null });
});

test('nečitelný zapečetěný výsledek AI skončí v inbox/chybne a v auditu, ostatní se předají', async t => {
  const got = [];
  const app = await ready(t, { modules: [{ name: 'ai', init(ctx) { ctx.jobs.handler('ai.hotovo', async (result, meta) => { got.push(meta.n); }); } }] });
  assert.equal((await app.post('/api/lock', { full: true })).status, 200);
  const vault = app.ctx.vault;
  await vault.seal('private', 'job', { handler: 'ai.hotovo', meta: { n: 1 }, result: { text: 'a' } });
  const bad = await vault.seal('private', 'job', { handler: 'ai.hotovo', meta: { n: 2 }, result: { text: 'b' } });
  await vault.seal('private', 'job', { handler: 'ai.hotovo', meta: { n: 3 }, result: { text: 'c' } });
  const inbox = path.join(app.dir, 'inbox', 'private');
  const name = fs.readdirSync(inbox).find(n => n.includes(bad));
  const sealed = JSON.parse(fs.readFileSync(path.join(inbox, name), 'utf8'));
  sealed.c = `${sealed.c[0] === 'A' ? 'B' : 'A'}${sealed.c.slice(1)}`;
  fs.writeFileSync(path.join(inbox, name), JSON.stringify(sealed));

  assert.equal((await app.unlock()).status, 200);
  assert.deepEqual(got, [1, 3]);
  assert.deepEqual(fs.readdirSync(inbox), []);
  assert.deepEqual(fs.readdirSync(path.join(app.dir, 'inbox', 'chybne')), [`private-${name}`]);
  const warn = (await app.get('/api/audit')).json.find(e => e.kind === 'data.varovani');
  assert.deepEqual(warn.info, { code: 'SEALED_REJECTED', comp: 'private', collection: 'job', count: 1 });
  assert.ok(!app.logs.join('\n').includes(bad.slice(8)), 'v logu nejvýš prvních 8 znaků id');
});

test('open:<část> přijde až po předání výsledků AI; odemčení na pomalou obsluhu čeká jen krátce', async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  const events = [];
  const app = await ready(t, { modules: [{ name: 'ai', init(ctx) {
    ctx.jobs.handler('ai.hotovo', async () => { events.push('vysledek'); await gate; events.push('vysledek-konec'); });
    ctx.on('open:private', () => { events.push('open'); });
  } }] });
  assert.equal((await app.post('/api/lock', { full: true })).status, 200);
  await app.ctx.vault.seal('private', 'job', { handler: 'ai.hotovo', meta: null, result: { text: 'a' } });
  events.length = 0;

  const t0 = Date.now();
  assert.equal((await app.unlock()).status, 200);
  assert.ok(Date.now() - t0 < 5_000, 'odemčení nečeká na obsluhu');
  assert.deepEqual(events, ['vysledek']);
  // soukromá část se zavře dřív, než obsluha doběhne: otevření se už neohlásí
  assert.equal((await app.post('/api/lock', { full: false })).status, 200);
  release();
  await new Promise(r => { setTimeout(r, 200); });
  assert.deepEqual(events, ['vysledek', 'vysledek-konec']);
  assert.equal((await app.unlock()).status, 200);
  assert.deepEqual(events, ['vysledek', 'vysledek-konec', 'open']);
});
