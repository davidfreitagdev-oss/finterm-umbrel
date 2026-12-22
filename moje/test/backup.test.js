import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { readTarHeader, tarHeader } from '../../finterm-terminal/hooks/moje/lib/backup.js';
import { PASSWORD, START, createTestApp } from './helpers.js';

const DAY = 86_400_000;
const NEXT = 'zelená lampa zpívá 77';
const BYTES = { 'Content-Type': 'application/octet-stream' };
const NOTE = { type: 'object', properties: { text: { type: 'string' }, blobId: { type: ['string', 'null'] } }, required: ['text'] };
const notes = { name: 'poznamky', init(ctx) { ctx.collection('notes', { comp: 'private', schema: NOTE, trash: true }); ctx.collection('mail.messages', { comp: 'ops', schema: NOTE }); ctx.crud('/api/notes', 'notes'); } };

const sha = b => createHash('sha256').update(b).digest('hex');
const pad = b => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
const entry = (name, body, patch) => { const h = tarHeader('x', body.length, START); h.fill(0, 0, 100); h.write(name, 0, 'latin1'); patch?.(h); return Buffer.concat([seal(h), pad(body)]); };
function seal(h) {
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}
const END = Buffer.alloc(1024);

/** Rozebere zálohu na [{name, body}]. */
function parse(buf) {
  const out = [];
  for (let at = 0; ;) {
    const h = readTarHeader(buf.subarray(at, at + 512));
    if (!h) return out;
    out.push({ name: h.name, body: buf.subarray(at + 512, at + 512 + h.size) });
    at += 512 + Math.ceil(h.size / 512) * 512;
  }
}
/** Složí zálohu ze seznamu souborů; seznam se součty dopočítá. */
function build(files, manifest = files.map(f => ({ path: f.name, size: f.body.length, sha256: sha(f.body) }))) {
  const m = Buffer.from(JSON.stringify({ v: 1, app: 'finterm-moje', version: '0', createdAt: '2026-12-21T00:00:00.000Z', files: manifest }));
  return Buffer.concat([...files.map(f => entry(f.name, f.body, f.patch)), entry('manifest.json', m), END]);
}

async function filled(t) {
  const app = await createTestApp({ modules: [notes] });
  t.after(app.close);
  await app.setup();
  const up = (await app.upload(Buffer.from('%PDF-1.7 vymyšlená zpráva'), { name: 'zprava.pdf' })).json;
  await app.post('/api/notes', { text: 'tajná poznámka', blobId: up.blobId });
  await app.ctx.col('mail.messages').put({ text: 'zpráva' });
  return { app, up };
}
async function download(app) {
  await app.sudo();
  const r = await app.get('/api/zaloha');
  assert.equal(r.status, 200, r.text.slice(0, 200));
  return r;
}
const restore = (app, body) => app.request('POST', '/api/obnova', { body, headers: BYTES, token: null });
const leftovers = app => fs.readdirSync(app.dir).filter(n => n.startsWith('.obnova-'));

test('stažení chce heslo, obsahuje jen známé šifrované soubory a součty sedí', async t => {
  const { app } = await filled(t);
  await app.ctx.vault.seal('private', 'zkouska', { a: 1 });
  assert.equal((await app.get('/api/zaloha')).json.code, 'SUDO');
  assert.equal((await app.get('/api/zaloha', { token: null })).status, 401);
  const r = await download(app);
  assert.match(r.headers['content-disposition'], /filename="moje-2026-12-21\.mojezaloha"/);
  assert.equal(r.body.length % 512, 0);
  const files = parse(r.body);
  assert.equal(files.at(-1).name, 'manifest.json');
  const manifest = JSON.parse(files.pop().body);
  assert.deepEqual(manifest.files, files.map(f => ({ path: f.name, size: f.body.length, sha256: sha(f.body) })));
  assert.equal(files[0].name, 'vault.json');
  for (const f of files) assert.match(f.name, /^(vault\.json|db\/[\w.]+\.log|blobs\/[0-9a-f]{32}|inbox\/(ops|private)\/\d+-[0-9a-f]{32}\.json)$/);
  for (const re of [/^db\/mail\.messages\.log$/, /^db\/notes\.log$/, /^blobs\//, /^inbox\/private\//]) assert.ok(files.some(f => re.test(f.name)), String(re));
  assert.doesNotMatch(r.body.toString('latin1'), /tajn|%PDF|vymy/);
  assert.equal((await app.get('/api/audit')).json[0].kind, 'zaloha.stazena');
});

test('obnova do prázdné aplikace vrátí data i soubory; podruhé už nejde', async t => {
  const { app, up } = await filled(t);
  const { body } = await download(app);
  assert.equal((await restore(app, body)).status, 409, 'založený trezor se nepřepíše');

  const fresh = await createTestApp({ modules: [notes] });
  t.after(fresh.close);
  const r = await restore(fresh, body);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(leftovers(fresh), []);
  assert.equal((await fresh.get('/api/stav')).json.setup, true);
  assert.equal((await fresh.unlock('spatne heslo uplne')).status, 403);
  assert.equal((await fresh.unlock()).status, 200);
  const [note] = (await fresh.get('/api/notes')).json;
  assert.equal(note.text, 'tajná poznámka');
  assert.equal((await fresh.get(`/api/blobs/${up.blobId}`)).text, '%PDF-1.7 vymyšlená zpráva');
  assert.equal((await fresh.get('/api/audit')).json.some(x => x.kind === 'zaloha.obnovena'), true);
  assert.equal((await restore(fresh, body)).status, 409);
  assert.equal((await fresh.post('/api/setup', { password: PASSWORD })).status, 409);
});

test('podvržená nebo poškozená záloha se odmítne a nic po ní nezůstane', async t => {
  const { app } = await filled(t);
  const good = (await download(app)).body;
  const files = parse(good).slice(0, -1).map(f => ({ name: f.name, body: Buffer.from(f.body) }));
  const x = Buffer.from('x');
  const link = type => h => { h.write(type, 156, 'latin1'); h.write('../../etc/passwd', 157, 'latin1'); };
  const flipped = files.map((f, i) => (i === 1 ? { ...f, body: Buffer.concat([f.body.subarray(0, -1), x]) } : f));
  const sums = files.map(f => ({ path: f.name, size: f.body.length, sha256: sha(f.body) }));
  const damaged = Buffer.from(good);
  damaged[600] ^= 1;
  const cases = {
    'cesta nahoru': build([...files, { name: '../venku', body: x }]),
    'cesta nahoru uvnitř': build([...files, { name: 'db/../../venku.log', body: x }]),
    'absolutní cesta': build([...files, { name: '/tmp/venku', body: x }]),
    'zpětné lomítko': build([...files, { name: 'db\\venku.log', body: x }]),
    'neznámý soubor': build([...files, { name: 'attempts.json', body: x }]),
    'spustitelný soubor': build([...files, { name: 'db/x.js', body: x }]),
    'tečky v názvu': build([...files, { name: 'db/a..log', body: x }]),
    'soubor dvakrát': build([...files, files[1]]),
    'předpona ustar': build([...files, { name: 'db/a.log', body: x, patch: h => h.write('../..', 345, 'latin1') }]),
    'symbolický odkaz': build([...files, { name: 'db/a.log', body: Buffer.alloc(0), patch: link('2') }]),
    'pevný odkaz': build([...files, { name: 'db/a.log', body: Buffer.alloc(0), patch: link('1') }]),
    'složka': build([...files, { name: 'db/a.log', body: Buffer.alloc(0), patch: h => h.write('5', 156, 'latin1') }]),
    'rozšířená hlavička': build([{ name: 'db/a.log', body: x, patch: h => h.write('x', 156, 'latin1') }, ...files]),
    'jiný obsah než součet': build(flipped, sums),
    'jiná velikost v seznamu': build(files, sums.map((s, i) => (i ? s : { ...s, size: s.size + 1 }))),
    'soubor mimo seznam': build(files, sums.slice(1)),
    'chybějící soubor': build(files.slice(1), sums),
    'bez klíčů trezoru': build(files.slice(1)),
    'nesmyslné klíče': build([{ name: 'vault.json', body: Buffer.from('{"v":1}') }, ...files.slice(1)]),
    'bez seznamu': Buffer.concat([...files.map(f => entry(f.name, f.body)), END]),
    'něco za seznamem': Buffer.concat([build(files).subarray(0, -1024), entry('db/a.log', x), END]),
    'data za koncem': Buffer.concat([good, Buffer.from('navíc')]),
    'poškozený bajt': damaged,
    'useknutá': good.subarray(0, good.length - 3000),
    'useknutá v hlavičce': good.subarray(0, 700),
    'obrovský blob': Buffer.concat([entry('vault.json', files[0].body), seal(Object.assign(tarHeader(`blobs/${'a'.repeat(32)}`, 100 * 1024 * 1024, 0)))]),
    'není tar': Buffer.from('PK\x03\x04'.repeat(1000)),
    'prázdná': Buffer.alloc(0),
    'jen nuly': Buffer.alloc(2048),
  };
  const fresh = await createTestApp({ modules: [notes] });
  t.after(fresh.close);
  for (const [name, body] of Object.entries(cases)) {
    const r = await restore(fresh, body);
    assert.equal(r.status, 422, `${name}: ${r.status} ${r.text}`);
    assert.equal(r.json.code, 'BAD_BACKUP', name);
    assert.deepEqual(leftovers(fresh), [], name);
    assert.equal(fs.existsSync(path.join(fresh.dir, 'vault.json')), false, name);
    assert.equal(fs.existsSync(path.join(fresh.dir, 'db')), false, name);
  }
  for (const outside of [path.join(fresh.dir, '..', 'venku'), path.join(fresh.dir, '..', 'venku.log'), path.join(fresh.dir, 'venku.log'), '/tmp/venku']) assert.equal(fs.existsSync(outside), false, outside);
  assert.equal((await restore(fresh, good)).status, 200, 'po všech pokusech jde obnovit správná záloha');
});

test('data bez klíčů se před obnovou odloží stranou, zbytky přerušené obnovy zmizí při startu', async t => {
  const { app } = await filled(t);
  const { body } = await download(app);
  const fresh = await createTestApp({ modules: [notes] });
  t.after(fresh.close);
  fs.mkdirSync(path.join(fresh.dir, 'db'), { recursive: true });
  fs.writeFileSync(path.join(fresh.dir, 'db', 'notes.log'), 'stará data');
  fs.mkdirSync(path.join(fresh.dir, `.obnova-${'a'.repeat(32)}`, 'db'), { recursive: true });
  await fresh.restart();
  assert.deepEqual(leftovers(fresh), []);
  assert.equal((await restore(fresh, body)).status, 200);
  const [aside] = fs.readdirSync(fresh.dir).filter(n => n.startsWith('pred-obnovou-'));
  assert.equal(fs.readFileSync(path.join(fresh.dir, aside, 'db', 'notes.log'), 'utf8'), 'stará data');
  assert.equal((await fresh.unlock()).status, 200);
  assert.equal((await fresh.get('/api/notes')).json.length, 1);
});

test('velká obnova smí trvat déle než lhůta běžného požadavku, zaseknutá skončí', async t => {
  const { app } = await filled(t);
  const { body } = await download(app);
  const fresh = await createTestApp({ modules: [notes], timeouts: { headers: 300, request: 300, check: 50, idle: 600, linger: 100 } });
  t.after(fresh.close);
  const head = `POST /api/obnova HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n`;
  const stuck = await fresh.raw(head, { more: s => s.write(body.subarray(0, 1000)) });
  assert.equal(stuck.status, 408);
  assert.deepEqual(leftovers(fresh), []);
  assert.equal(fresh.app.server.requestTimeout, 300);
  const slow = await fresh.raw(head, { more: async s => {
    const step = Math.ceil(body.length / 8);
    for (let i = 0; i < body.length; i += step) { s.write(body.subarray(i, i + step)); await new Promise(r => { setTimeout(r, 120); }); }
  } });
  assert.equal(slow.status, 200, slow.text);
});

test('dvě obnovy naráz a založení trezoru během obnovy', async t => {
  const { app } = await filled(t);
  const { body } = await download(app);
  const fresh = await createTestApp({ modules: [notes] });
  t.after(fresh.close);
  const socket = net.connect(fresh.port, '127.0.0.1');
  let answer = '';
  socket.on('data', d => { answer += d; });
  const closed = new Promise(r => { socket.on('close', r); });
  socket.write(`POST /api/obnova HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n`);
  socket.write(body.subarray(0, 1000));
  await new Promise(r => { setTimeout(r, 100); });
  assert.equal((await restore(fresh, body)).json.code, 'BUSY');
  await fresh.setup(NEXT);
  socket.write(body.subarray(1000));
  await closed;
  assert.match(answer, /^HTTP\/1\.1 409 /);
  assert.equal((await fresh.get('/api/nastaveni')).status, 200, 'založený trezor zůstal nedotčený');
  await fresh.restart();
  assert.equal((await fresh.unlock(NEXT)).status, 200);
});

test('záloha pořízená při zápisech jde obnovit', async t => {
  const { app } = await filled(t);
  await app.sudo();
  let done = false;
  const writer = (async () => { for (let i = 0; !done; i++) await app.ctx.col('notes').put({ text: `zápis ${i} ${'x'.repeat(2000)}` }); })();
  const { body } = await app.get('/api/zaloha');
  done = true;
  await writer;
  const fresh = await createTestApp({ modules: [notes] });
  t.after(fresh.close);
  assert.equal((await restore(fresh, body)).status, 200);
  assert.equal((await fresh.unlock()).status, 200);
  assert.ok((await fresh.get('/api/notes')).json.length >= 1);
  assert.deepEqual((await fresh.get('/api/dnes')).json.items, [], 'žádné varování o poškozených datech');
});

test('noční snímek: 7 kusů, obnovitelný obsah, po změně hesla neplatí staré', async t => {
  const { app } = await filled(t);
  const dir = path.join(app.dir, 'snapshots');
  const { snapshot } = app.app.backup;
  for (let i = 0; i < 9; i++) { await snapshot(); app.clock.tick(DAY); }
  app.clock.tick(-DAY);
  await snapshot();
  // posunuté hodiny spustí i noční snímek plánovače; jeho rozpracovaná složka .tmp-… mezi snímky nepatří
  const days = () => fs.readdirSync(dir).filter(n => !n.startsWith('.tmp-'));
  assert.deepEqual(days(), ['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29']);
  const last = path.join(dir, '2026-12-29');
  assert.deepEqual(fs.readdirSync(last).sort(), ['db', 'vault.json']);
  assert.deepEqual(fs.readFileSync(path.join(last, 'db', 'notes.log')), fs.readFileSync(path.join(app.dir, 'db', 'notes.log')));

  await app.unlock();
  assert.equal((await app.post('/api/heslo', { password: PASSWORD, next: NEXT })).status, 200);
  const current = fs.readFileSync(path.join(app.dir, 'vault.json'), 'utf8');
  for (const day of days()) assert.equal(fs.readFileSync(path.join(dir, day, 'vault.json'), 'utf8'), current);
});

test('snímek rozdělaný při změně hesla se ani na chvíli neobjeví se starou obálkou klíče', async t => {
  const { app } = await filled(t);
  const { open, rename } = fsp;
  t.after(() => { fsp.open = open; fsp.rename = rename; });
  let changed = null;
  const keys = [];
  const main = path.join(app.dir, 'vault.json');
  fsp.open = async (file, ...rest) => {
    // heslo se změní, zatímco snímek kopíruje deníky
    if (!changed && String(file) === path.join(app.dir, 'db', 'notes.log') && rest[0] === 'r') { changed = app.post('/api/heslo', { password: PASSWORD, next: NEXT }); assert.equal((await changed).status, 200); }
    return open(file, ...rest);
  };
  fsp.rename = async (from, to) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(path.basename(String(to)))) keys.push(fs.readFileSync(path.join(String(from), 'vault.json'), 'utf8') === fs.readFileSync(main, 'utf8'));
    return rename(from, to);
  };
  await app.app.backup.snapshot();
  assert.ok(changed, 'heslo se změnilo během kopírování');
  assert.deepEqual(keys, [true]);
});

test('snímek běží plánovačem i při zamčení a bez trezoru nic nedělá', async t => {
  const app = await createTestApp({ modules: [notes] });
  t.after(app.close);
  assert.equal(await app.app.backup.snapshot(), null);
  assert.ok(app.ctx.schedule().some(s => s.name === 'jadro.snimek' && s.comp === null && s.time === '03:20'));
});
