// Nálezy revize jádra po integraci a mezery z kontroly úplnosti: každý test popisuje chybné chování, které už nesmí nastat.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OffloadError, createOffload } from '../../finterm-terminal/hooks/moje/lib/offload.js';
import { createScheduler } from '../../finterm-terminal/hooks/moje/lib/scheduler.js';
import { createStore } from '../../finterm-terminal/hooks/moje/lib/store.js';
import { createVault } from '../../finterm-terminal/hooks/moje/lib/vault.js';
import { grounded, numbersIn } from '../../finterm-terminal/hooks/moje/lib/util.js';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { startImapServer, box } from './fixtures/mail/imap-server.mjs';
import { createTestApp, fakeClock, PASSWORD } from './helpers.js';
// Vlastní server IMAP a dokončení připojení Google chtějí heslo aplikace: vlastní relace se sudo, hlavní relace testu zůstane bez něj
const sudoToken = async t => { const token = (await t.post('/api/unlock', { password: PASSWORD }, { token: null })).json.token; await t.post('/api/potvrdit', { password: PASSWORD }, { token }); return token; };
import { connectWorkerSim } from './worker-sim.mjs';
import { postaStub, until } from './fixtures/ai/moduly.mjs';

const hourIn = (at) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', hourCycle: 'h23' }).format(at));
const hh = n => `${String((n + 24) % 24).padStart(2, '0')}:00`;
const blobOnDisk = (dir, id) => fs.readdirSync(dir, { recursive: true }).some(f => String(f).endsWith(id));
const inboxCount = (dir, comp) => { try { return fs.readdirSync(path.join(dir, 'inbox', comp)).length; } catch { return 0; } };

/** Aplikace s upozorněním odloženým přes tichou dobu (zapečetěné v inbox/ops do rána). */
async function withDeferredNotice(t) {
  const at = Date.now() + 3_600_000; // bloby nesou skutečný čas zápisu
  const app = await createTestApp({ modules: [], clock: fakeClock(at) });
  t.after(() => app.close());
  await app.setup();
  const { ctx } = app;
  const h = hourIn(at);
  await ctx.settings.set({ notify: { channel: 'ntfy', ntfy: { url: 'https://ntfy.example.test', topic: 'moje-test' }, quietFrom: hh(h - 1), quietTo: hh(h + 1) } });
  const r = await ctx.notify('posta', { title: 'Pošta', body: 'Jeden e-mail je označený jako naléhavý.', dedupe: 'urgent:x' });
  assert.equal(r.status, 'deferred');
  assert.equal(inboxCount(app.dir, 'ops'), 1, 'odložené upozornění leží ve schránce');
  return app;
}

test('JR1: odložené upozornění v tiché době nezastaví releaseBlob', async (t) => {
  const app = await withDeferredNotice(t);
  const b = await app.ctx.vault.writeBlob('private', Buffer.from('soubor se jménem Jany Vymyšlené'));
  assert.equal(await app.app.store.releaseBlob(b.id), true);
  assert.equal(blobOnDisk(app.dir, b.id), false);
});

test('JR1: odložené upozornění v tiché době nezastaví úklid blobů bez odkazu', async (t) => {
  const app = await withDeferredNotice(t);
  const b = await app.ctx.vault.writeBlob('private', Buffer.from('soubor bez odkazu'));
  assert.equal(await app.app.store.sweepBlobs({ olderMs: 0 }), 1);
  assert.equal(blobOnDisk(app.dir, b.id), false);
  assert.equal(inboxCount(app.dir, 'ops'), 1, 'upozornění zůstalo na ráno');
});

/* ---------- JR2, G5: zhuštění deníku, když v paměti zůstala značka použité zapečetěné položky ---------- */

const ITEM = { type: 'object', properties: { title: { type: 'string', maxLength: 200 } }, required: ['title'] };
const SECRET = 'Diagnóza Jany Vymyšlené';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Část ops přehrála zapečetěný zápis do `name`, zatímco záloha držela mazání souborů schránky. */
async function afterHeldReplay(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-rj-'));
  const vault = createVault({ dir, kdf: { N: 1 << 14, r: 8, p: 1 } });
  const logs = [];
  const store = createStore({ vault, dir, eraseDelayMs: 20, log: m => logs.push(m) });
  store.collection('items', { comp: 'ops', schema: ITEM });
  store.collection('kos', { comp: 'ops', schema: ITEM, trash: true });
  t.after(async () => { await store.closeComp('all'); vault.close('all'); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  await vault.create('ukázkové heslo číslo 7');
  await store.openComp('ops');
  await store.openComp('private');
  const col = store.col(name);
  await col.put({ title: 'základ' });
  await store.closeComp('ops');
  await col.put({ title: 'zapečetěno při zamčení' });
  const release = vault.holdRemovals();
  await store.openComp('ops');
  await release();
  const scan = () => fs.readFileSync(path.join(dir, 'db', `${name}.log`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    .filter(r => { try { return vault.decrypt('ops', `store|${name}|${r.t}|${r.r}`, r).toString().includes(SECRET); } catch { return false; } }).length;
  return { store, col, scan, logs };
}

test('JR2: smazaný obsah se z deníku vyčistí i po přehrání schránky během zálohy', async (t) => {
  const { col, scan } = await afterHeldReplay(t, 'items');
  const rec = await col.put({ title: SECRET });
  assert.equal(scan(), 1);
  await col.del(rec.id);
  for (let i = 0; i < 40 && scan(); i++) await sleep(25);
  assert.equal(scan(), 0, 'deník po smazání neobsahuje smazaný text');
  assert.equal((await col.list()).length, 2);
});

test('G5: trvalé smazání z koše zkusí zhuštění znovu, když hned nešlo', async (t) => {
  const { col, scan } = await afterHeldReplay(t, 'kos');
  const rec = await col.put({ title: SECRET });
  await col.del(rec.id);
  await col.purge(rec.id);
  for (let i = 0; i < 40 && scan(); i++) await sleep(25);
  assert.equal(scan(), 0, 'deník po purge neobsahuje smazaný text');
  assert.deepEqual((await col.list()).map(r => r.title).sort(), ['zapečetěno při zamčení', 'základ']);
});

/* ---------- JR3: rozpětí nesmí rozdělit telefon psaný s mezerou a pomlčkou ---------- */

test('JR3: numbersIn a grounded nerozdělí telefon „603 123-456“ ani „603-123 456“ na rozpětí', () => {
  for (const [text, absent] of [
    ['Tel. 603 123-456', [456, 603123, 123]],
    ['Telefon: 800 123-456, volejte', [456, 800123]],
    ['tel 603-123 456', [603, 123456, 123]],
    ['Mobil +420 777 12-34-56', [12, 34, 56]],
  ]) {
    for (const n of absent) {
      assert.equal(grounded(n, text, 'amount'), false, `${text}: ${n} nesmí být ukotvené`);
      assert.ok(!numbersIn(text).has(n), `${text}: numbersIn nesmí obsahovat ${n}`);
    }
  }
  // Skutečná rozpětí se rozepisují dál.
  assert.equal(grounded(5.6, 'Referenční rozmezí 3,9-5,6 mmol/l', 'amount'), true);
  assert.equal(grounded(20, 'kolem 10-20 kusů', 'amount'), true);
  assert.equal(grounded(333, 'Linka 222-333', 'amount'), true);
});

test('RR1: řádek laboratorní zprávy „hodnota mez-mez jednotka“ rozepíše meze, telefon zůstane celý', async () => {
  const sorted = (text) => [...numbersIn(text)].sort((x, y) => x - y);
  for (const [text, want] of [
    ['Glukóza 5,2 3,9-5,6 mmol/l', [3.9, 5.2, 5.6]],
    ['Cholesterol 4,1 3,0-5,0 mmol/l', [3, 4.1, 5]],
    ['Leukocyty 4,0-10,0 10^9/l', [4, 9, 10]],
    ['Trombocyty 150-400 10^9/l', [9, 10, 150, 400]],
    ['Erytrocyty 4,3-5,7 10^12/l', [4.3, 5.7, 10, 12]],
    ['Kreatinin 80 44-104 umol/l', [44, 80, 104]],
    ['Hemoglobin 145 135-175 g/l', [135, 145, 175]],
    ['Trombocyty 250 150-400 G/l', [150, 250, 400]],
    ['Sodík 140 136-145 mmol/l', [136, 140, 145]],
  ]) assert.deepEqual(sorted(text), want, text);
  // Telefon s mezerou i pomlčkou se dál nerozepíše ani s předvolbou.
  for (const [text, absent] of [['Tel. +420 603 123-456', [123, 456, 603123]], ['volejte 222 333-444', [333, 444, 222333]]]) {
    for (const n of absent) assert.ok(!numbersIn(text).has(n), `${text}: numbersIn nesmí obsahovat ${n}`);
  }
  // ground() u návrhu AI: meze z běžného řádku tabulky zůstanou a nejsou nejisté.
  const { ground } = await import('../../finterm-terminal/hooks/moje/lib/ai/ground.js');
  const text = 'Laboratoř Příklad, odběr 3. 11. 2026\nVyšetření  Výsledek  Ref. meze  Jednotka\n'
    + 'Glukóza 6,1 3,9-5,6 mmol/l\nCholesterol 5,2 3,0-5,0 mmol/l\nKreatinin 80 44-104 umol/l\nHemoglobin 145 135-175 g/l';
  const labs = [{ value: 6.1, lo: 3.9, hi: 5.6 }, { value: 5.2, lo: 3, hi: 5 }, { value: 80, lo: 44, hi: 104 }, { value: 145, lo: 135, hi: 175 }];
  const obj = { health: { labs: structuredClone(labs) } };
  const specs = ['value', 'lo', 'hi'].map(k => ({ path: `health.labs[].${k}`, kind: 'amount' }));
  assert.deepEqual(ground(obj, specs, text), []);
  assert.deepEqual(obj.health.labs, labs);
});

/* ---------- JR4: offload po zrušení ---------- */

const OFFLOAD_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'jadro');

test('JR4: po zrušení offload už nedoručí žádnou dávku do onChunk', async (t) => {
  const o = createOffload({ root: OFFLOAD_ROOT });
  t.after(() => o.stop());
  const ac = new AbortController();
  let rejected = false, after = 0, before = 0;
  const p = o.offload('offload-ukoly.js#chatty', { n: 200_000 }, { signal: ac.signal, onChunk: () => { if (rejected) after++; else before++; } });
  for (let i = 0; i < 200 && before < 100; i++) await sleep(10);
  assert.ok(before >= 100, 'dávky před zrušením přišly');
  ac.abort();
  await assert.rejects(p.finally(() => { rejected = true; }), e => e instanceof OffloadError && e.code === 'ABORTED');
  await sleep(300);
  assert.equal(after, 0);
});

test('JR4: zrušení úlohy čekající ve frontě zamítne slib hned, ne po doběhnutí běžící', async (t) => {
  const o = createOffload({ root: OFFLOAD_ROOT });
  t.after(() => o.stop());
  const long = o.offload('offload-ukoly.js#slow', { ms: 3000 });
  const ac = new AbortController();
  const queued = o.offload('offload-ukoly.js#slow', { ms: 10 }, { signal: ac.signal });
  assert.deepEqual(o.status(), { running: 1, waiting: 1 });
  const t0 = Date.now();
  ac.abort();
  await assert.rejects(queued, e => e instanceof OffloadError && e.code === 'ABORTED');
  assert.ok(Date.now() - t0 < 1000, `zamítnuto po ${Date.now() - t0} ms`);
  assert.deepEqual(o.status(), { running: 1, waiting: 0 });
  assert.equal(await long, 'slow');
});

/* ---------- JR5: ctx.daily s catchUpHours: 0 ---------- */

test('JR5: denní úloha s catchUpHours: 0 se spustí v plánovanou minutu, ale zmeškaný běh nedohání', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-rj-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = { now: Date.parse('2026-12-21T05:00:00Z') };
  const ctx = { clock: () => s.now, log: () => {}, dataDir: dir, vault: { info: () => ({ exists: true, ops: 'open', private: 'open' }) }, on() {} };
  const plan = createScheduler(ctx, { random: () => 0.5 });
  t.after(() => plan.stop());
  const at = async (ms) => { s.now = ms; plan.tick(); await plan.idle(); };
  const runs = [];
  plan.daily('nula', '07:00', () => { runs.push(s.now); }, { catchUpHours: 0 });
  plan.daily('pozde', '07:00', () => { runs.push(-s.now); }, { catchUpHours: 0 });
  // Tiky po 15 s od 7:00:00,007 místního času: úloha „nula“ musí proběhnout právě jednou.
  for (let sec = 0; sec <= 120; sec += 15) await at(Date.parse('2026-12-21T06:00:00Z') + sec * 1000 + 7);
  assert.equal(runs.filter(r => r > 0).length, 1);
  assert.equal(runs.filter(r => r < 0).length, 1);
  // Server stál přes plánovaný čas: s catchUpHours: 0 se běh o hodinu později nedožene.
  runs.length = 0;
  await at(Date.parse('2026-12-22T07:00:00Z'));
  assert.deepEqual(runs, []);
});

/* ---------- JR6: sudo u adresy služby psané velkými písmeny a u tajného údaje se seznamem ---------- */

test('JR6: změna adresy URL/baseURL nebo seznamu tokenů v oddílu home chce sudo a audit je bez hodnot', async (t) => {
  const app = await createTestApp({ modules: [] });
  t.after(() => app.close());
  await app.setup();
  const put = body => app.put('/api/nastaveni', body);
  // první vyplnění sudo nechce
  assert.equal((await put({ home: { URL: 'http://10.0.0.8:8123', baseURL: 'http://10.0.0.8', imap_host: 'imap.example.test', token: ['t1'] } })).status, 200);
  for (const [body, field] of [
    [{ home: { URL: 'http://evil.example' } }, 'home.URL'],
    [{ home: { baseURL: 'http://evil.example' } }, 'home.baseURL'],
    [{ home: { imap_host: 'evil.example' } }, 'home.imap_host'],
    [{ home: { token: ['t2'] } }, 'home.token'],
    [{ home: { token: [] } }, 'home.token'],
  ]) {
    const r = await put(body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.json.code, 'SUDO');
    assert.equal(r.json.field, field);
  }
  const home = (await app.get('/api/nastaveni')).json.home;
  assert.equal(home.URL, 'http://10.0.0.8:8123');
  assert.deepEqual(home.token, { set: true });
  await app.sudo();
  assert.equal((await put({ home: { token: ['t2'] } })).status, 200);
  const audit = JSON.stringify((await app.get('/api/audit')).json);
  assert.match(audit, /"field":"token","change":"zmeneno"/);
  assert.ok(!/t1|t2|evil|10\.0\.0\.8/.test(audit), 'audit bez hodnot');
});

/* ---------- JR7: jedno vyplnění klíče služby = jeden záznam v auditu ---------- */

test('JR7: první vyplnění klíče služby přes PUT /api/nastaveni zapíše do auditu jediný záznam', async (t) => {
  const sluzba = { name: 'sluzba', init(ctx) { ctx.settings.extend('sluzba', { type: 'object', properties: { apiKey: { type: 'string', maxLength: 200 } } }, { apiKey: '' }, { audit: 'zkusebni' }); } };
  const app = await createTestApp({ modules: [sluzba] });
  t.after(() => app.close());
  await app.setup();
  const KEY = 'ukazkovy-klic-123';
  const audit = async () => (await app.get('/api/audit')).json.filter(a => /^(sluzba|nastaveni)\./.test(a.kind)).map(a => [a.kind, a.info]).reverse();
  assert.equal((await app.put('/api/nastaveni', { sluzba: { apiKey: KEY } })).status, 200);
  await sleep(100); // případný posluchač změny nastavení
  assert.deepEqual(await audit(), [['sluzba.pripojena', { service: 'zkusebni' }]]);
  // Odpojení stejnou cestou: zase jediný záznam.
  await app.sudo();
  assert.equal((await app.put('/api/nastaveni', { sluzba: { apiKey: '' } })).status, 200);
  await sleep(100);
  assert.deepEqual(await audit(), [['sluzba.pripojena', { service: 'zkusebni' }], ['sluzba.odpojena', { service: 'zkusebni' }]]);
  assert.ok(!JSON.stringify(await audit()).includes(KEY));
});

/* ---------- JR8: filtr v list() a callback blobRefs nesmí měnit uložený záznam ---------- */

test('JR8: filtr v list() dostane zmrazený záznam vždy stejně, ať ho předtím četl kdokoli', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-rj-'));
  const vault = createVault({ dir, kdf: { N: 1 << 14, r: 8, p: 1 } });
  const store = createStore({ vault, dir });
  const TAGGED = { type: 'object', properties: { title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['title'] };
  store.collection('stitky', { comp: 'ops', schema: TAGGED });
  t.after(async () => { await store.closeComp('all'); vault.close('all'); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  await vault.create('ukázkové heslo číslo 8');
  await store.openComp('ops');
  const col = store.col('stitky');
  const a = await col.put({ title: 'A', tags: ['b', 'a'] });
  const b = await col.put({ title: 'B', tags: ['b', 'a'] });
  col.get(a.id, { clone: false }); // A už jednou vydaný zmrazený, B ne
  for (const id of [a.id, b.id]) {
    assert.throws(() => col.list(r => { if (r.id === id) r.tags.sort(); return true; }), TypeError, id === a.id ? 'A' : 'B');
    assert.deepEqual(col.get(id).tags, ['b', 'a'], 'paměť se nerozešla s deníkem');
  }
  // čtení přes filtr dál funguje
  assert.deepEqual(col.list(r => r.tags.includes('a')).map(r => r.title).sort(), ['A', 'B']);
  const copy = col.list(r => r.title === 'B')[0];
  copy.tags.push('c'); // vydaná kopie se měnit smí
  assert.deepEqual(col.get(b.id).tags, ['b', 'a']);
});

/* ---------- G1: víc než 3 návrhy odpovědi se oříznou ---------- */

test('G1: model vrátí 5 návrhů odpovědi, uloží se první 3 a úloha skončí hotovo', async (t) => {
  const MAIL = {
    id: 'm1', dir: 'in', from: { name: 'Vodárny Příklad', addr: 'fakturace@example.com' }, to: [{ name: 'Jan Příklad', addr: 'jan@example.com' }],
    subject: 'Faktura 2026/0145 za vodné', at: '2026-12-20T08:00:00.000Z',
    text: 'Dobrý den,\nzasíláme fakturu č. 2026/0145. Uhraďte prosím 4 840,00 Kč do 14. 1. 2027.\nS pozdravem\nVodárny Příklad',
    hints: [], files: [], ai: null, replies: null,
  };
  const out = { items: [1, 2, 3, 4, 5].map(n => ({ title: `Návrh ${n}`, text: `Dobrý den, děkuji za zprávu (varianta ${n}).\nS pozdravem` })) };
  let calls = 0;
  const a = await createTestApp({ modules: [postaStub(), ai] });
  t.after(a.close);
  await a.setup();
  const sim = await connectWorkerSim(a, { llm: async () => { calls++; return JSON.stringify(out); } });
  t.after(sim.stop);
  await a.ctx.col('mails').put(MAIL);
  await a.ctx.api.ai.replies('m1', {});
  await sim.done(1);
  const rec = await until(() => (['hotovo', 'chyba'].includes(a.ctx.col('mails').get('m1').replies?.status) ? a.ctx.col('mails').get('m1') : null));
  assert.equal(rec.replies.status, 'hotovo');
  assert.deepEqual(rec.replies.items.map(i => i.title), ['Návrh 1', 'Návrh 2', 'Návrh 3']);
  assert.equal(calls, 1, 'bez opravných pokusů');
});

/* ---------- G2: cíl upozornění ---------- */

test('G2: přesměrování nastavených upozornění chce sudo, první vyplnění ne, audit bez hodnot', async (t) => {
  const app = await createTestApp({ modules: [] });
  t.after(() => app.close());
  await app.setup();
  const put = notify => app.put('/api/nastaveni', { notify });
  // první nastavení kanálu i adresy heslo nechce
  assert.equal((await put({ channel: 'ntfy', ntfy: { url: 'https://ntfy.example.test', topic: 'moje-zpravy' } })).status, 200);
  for (const [notify, field] of [
    [{ channel: 'webhook', webhook: { url: 'https://zly.example.test/hook' } }, 'notify.channel'],
    [{ ntfy: { url: 'https://zly.example.test' } }, 'notify.ntfy.url'],
    [{ ntfy: { topic: 'cizi' } }, 'notify.ntfy.topic'],
    [{ ntfy: { url: '' } }, 'notify.ntfy.url'],
    [{ channel: 'none' }, 'notify.channel'],
  ]) {
    const r = await put(notify);
    assert.equal(r.status, 403, JSON.stringify(notify));
    assert.equal(r.json.code, 'SUDO');
    assert.equal(r.json.field, field);
  }
  const n = app.ctx.settings.get().notify;
  assert.deepEqual([n.channel, n.ntfy.url, n.ntfy.topic, n.webhook.url], ['ntfy', 'https://ntfy.example.test', 'moje-zpravy', '']);
  // stejná adresa s lomítkem a vyplnění dosud prázdného pole nepoužívaného kanálu heslo nechtějí
  assert.equal((await put({ ntfy: { url: 'https://ntfy.example.test/' } })).status, 200);
  assert.equal((await put({ webhook: { url: 'https://hook.example.test/a' } })).status, 200);
  assert.equal((await put({ webhook: { url: 'https://zly.example.test/b' } })).json.code, 'SUDO', 'přepis uložené adresy webhooku');
  await app.sudo();
  assert.equal((await put({ channel: 'webhook', webhook: { url: 'https://hook2.example.test/x' } })).status, 200);
  const audit = (await app.get('/api/audit')).json;
  const text = JSON.stringify(audit);
  assert.ok(audit.some(a => a.kind === 'nastaveni.zmena' && a.info.section === 'notify' && a.info.field === 'webhook.url' && a.info.change === 'zmeneno'));
  assert.ok(!/example\.test|moje-zpravy/.test(text), 'audit bez adres a témat');
});

/* ---------- G3: vypršelá relace nedrží soukromou část otevřenou ---------- */

test('G3: po zamčení vlastní relace se soukromá část zavře hned, i když zbyla vypršelá neuklizená relace', async (t) => {
  const clock = fakeClock();
  const app = await createTestApp({ modules: [], clock });
  t.after(() => app.close());
  await app.setup(); // relace B
  const minutes = app.ctx.settings.get().lockMinutes;
  clock.tick((minutes - 1) * 60_000);
  assert.equal((await app.unlock()).status, 200); // relace A
  clock.tick(2 * 60_000); // B vypršela, A ne
  assert.equal(app.ctx.vault.info().private, 'open');
  const r = await app.post('/api/lock', { full: false });
  assert.equal(r.status, 200);
  assert.equal(app.ctx.vault.info().private, 'closed');
});

/* ---------- G4: přesměrování zdroje pošty s uloženým heslem ---------- */

test('G4: změna serveru, portu nebo uživatele zdroje IMAP s uloženým heslem chce sudo, samotné nové heslo ne', async (t) => {
  const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42';
  const srv = await startImapServer({ user: USER, pass: PASS, boxes: { INBOX: box(11, []) } });
  t.after(() => srv.close());
  const stub = { name: 'nahrady', init(ctx) {
    ctx.api.ai = { enabled: () => false, triage: async () => {}, replies: async () => {} };
    ctx.api.dokumenty = { add: async () => ({ id: 'd'.padEnd(32, '0'), duplicate: false }) };
    ctx.api.terminy = { upsert: async () => ({ id: 't1' }), remove: async () => {} };
  } };
  const app = await createTestApp({ clock: fakeClock(Date.parse('2026-12-21T09:00:00.000Z')), modules: [stub, createPosta({ connect: () => srv.connect(), timeout: 3000 })] });
  t.after(() => app.close());
  await app.setup();
  const src = (await app.post('/api/posta/zdroje', { kind: 'imap', name: 'Schránka', address: USER, host: 'imap.seznam.cz', port: 993, password: PASS }, { token: await sudoToken(app) })).json;
  assert.deepEqual(src.password, { set: true });
  const put = body => app.put(`/api/posta/zdroje/${src.id}`, body);
  for (const [body, field] of [
    [{ host: 'imap.zly.example', password: 'jine-heslo' }, 'host'],
    [{ port: 994, password: 'jine-heslo' }, 'host'],
    [{ user: 'cizi@example.com' }, 'user'],
  ]) {
    const r = await put(body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.json.code, 'SUDO');
    assert.equal(r.json.field, field);
  }
  const stored = app.ctx.col('mailSources').get(src.id);
  assert.deepEqual([stored.host, stored.port, stored.user, stored.password], ['imap.seznam.cz', 993, USER, PASS]);
  // nové heslo bez změny serveru (obnova po odmítnutém přihlášení) a změna serveru bez hesla se chovají jako dřív
  assert.equal((await put({ password: PASS })).status, 200);
  assert.equal((await put({ host: 'imap.jinde.example' })).json.field, 'password');
  await app.sudo();
  const r = await put({ user: 'jan.novak' });
  assert.equal(r.status, 200, r.text);
  const audit = (await app.get('/api/audit')).json;
  assert.ok(audit.some(a => a.kind === 'nastaveni.zmena' && a.info.section === 'posta' && a.info.field === 'user' && a.info.change === 'zmeneno'));
  assert.ok(!/jan\.novak|seznam|heslo-pro/.test(JSON.stringify(audit)), 'audit bez hodnot');
});

/* ---------- G6: nahrávací trasy ověří relaci dřív než typ těla ---------- */

test('G6: nahrání bez relace dostane 401 i se špatným typem těla, s relací 415', async (t) => {
  const app = await createTestApp({ modules: [] });
  t.after(() => app.close());
  await app.setup();
  const send = (headers, token) => app.request('POST', '/api/blobs?comp=private', { token, body: Buffer.from('{"a":1}'), headers });
  for (const type of ['application/json', 'text/plain', 'application/octet-stream']) {
    const r = await send({ 'Content-Type': type, 'X-File-Name': 'a.bin' }, null);
    assert.equal(r.status, 401, type);
  }
  const bad = await send({ 'Content-Type': 'application/json', 'X-File-Name': 'a.bin' }, app.token);
  assert.equal(bad.status, 415);
  const ok = await send({ 'Content-Type': 'application/octet-stream', 'X-File-Name': 'a.bin' }, app.token);
  assert.equal(ok.status, 200, ok.text);
});
