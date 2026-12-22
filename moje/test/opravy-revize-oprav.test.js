// Opravy nálezů revize oprav modulů (R-R1 až R-R4), požadavek Pošty na jádro (M2-P2: zhuštění po patchMany s erase)
// a tajný údaj v podobě objektu v nastavení (M5-S1). Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../../finterm-terminal/hooks/moje/lib/ai/ground.js';

/* ---------- R-R3: rozpětí s mezerami kolem pomlčky hodnotu ani částku nedoloží ---------- */

test('R-R3: mez rozpětí s mezerami („3,9 - 5,6“, „(3,9 – 5,6)“, „44- 104“) hodnotu nálezu ani částku nedoloží', () => {
  const LAB = [{ path: 'labs[].value', kind: 'value' }, { path: 'labs[].lo', kind: 'limit' }, { path: 'labs[].hi', kind: 'limit' }];
  for (const [src, v, lo, hi] of [
    ['Glukóza 6,1 mmol/l 3,9 - 5,6\nUrea 7,0 mmol/l 2,8 - 8,0', 5.6, 3.9, 5.6],
    ['Glukóza 6,1 mmol/l (3,9 – 5,6)\nUrea 7,0 mmol/l (2,8 – 8,0)', 5.6, 3.9, 5.6],
    ['Kreatinin 85 umol/l 44- 104\nUrea 7,0 mmol/l', 104, 44, 104],
  ]) {
    // hodnota Urey je vymyšlená a shoduje se jen s mezí jiného řádku; meze samy dál projdou
    const o = { labs: [{ value: v, lo, hi }] };
    assert.deepEqual(G.ground(o, LAB, src, {}), ['labs[0].value'], src);
    assert.deepEqual([o.labs[0].value, o.labs[0].lo, o.labs[0].hi], [null, lo, hi], src);
  }
  const inv = { invoice: { amount: 1210 } };
  assert.deepEqual(G.ground(inv, [{ path: 'invoice.amount', kind: 'value' }], 'Faktura\nOdběr 1000 - 1210 kWh\nCelkem 950,00 Kč', {}), ['invoice.amount']);
  // správně přečtené hodnoty a záporné částky výpisu (mezera jen před pomlčkou) dál projdou
  const ok = { labs: [{ value: 6.1, lo: 3.9, hi: 5.6 }, { value: 85, lo: 44, hi: 104 }] };
  assert.deepEqual(G.ground(ok, LAB, 'Glukóza 6,1 mmol/l 3,9 - 5,6\nKreatinin 85 umol/l (44 – 104)', {}), []);
  const st = { txns: [{ amount: -500 }, { amount: -812.4 }, { amount: 300 }] };
  assert.deepEqual(G.ground(st, [{ path: 'txns[].amount', kind: 'value' }], 'Platba VS 1234 -500,00\nAlbert Hypermarket -812,40\nVS 2026 - 300,00', {}), []);
});

/* ---------- R-R1: pohyb, kterému AI neuvedla datum, z návrhu nezmizí; mezisoučet rozhodne součet nebo uživatel ---------- */

const pdf = text => Buffer.from(`%PDF-1.7\n% vymyšlený výpis\n${text}\n%%EOF\n`);
const VYPIS = [
  'Banka Příklad a.s. – výpis z účtu 19-2000145399/0800',
  'Období: 01.12.2026 – 31.12.2026',
  'Počáteční zůstatek: 10 000,00 CZK',
  '03.12.2026',
  'Albert Hypermarket -812,40',
  'Výplata Příklad s.r.o. 42 000,00 VS 1234',
  'Vodárny Příklad -1 210,00 VS 2026014501',
  'Mezisoučet 40 790,00',
  'Konečný zůstatek: 49 977,60 CZK',
].join('\n');
const row = (date, amount, counterName, extra = {}) => ({ date, amount, counterName, counterAccount: null, vs: null, ks: null, ss: null, message: null, ...extra });
const statementAi = txns => ({
  kind: 'vypis', title: 'Výpis z účtu – prosinec 2026', date: '2026-12-31', issuer: 'Banka Příklad a.s.', summary: 'Výpis z účtu.', health: null, invoice: null, validTo: null, deadlines: [],
  statement: { account: '19-2000145399/0800', currency: 'CZK', opening: 10000, closing: 49977.6, from: '2026-12-01', to: '2026-12-31', txns },
});
const ALBERT = row('2026-12-03', -812.4, 'Albert Hypermarket');
const VYPLATA = row(null, 42000, 'Výplata Příklad s.r.o.', { vs: '1234' });
const VODA = row(null, -1210, 'Vodárny Příklad', { vs: '2026014501' });

async function vypisNavrh(t, txns) {
  const { default: ai } = await import('../../finterm-terminal/hooks/moje/lib/mod/ai.js');
  const { default: dokumenty } = await import('../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js');
  const { default: vydaje } = await import('../../finterm-terminal/hooks/moje/lib/mod/vydaje.js');
  const { createTestApp } = await import('./helpers.js');
  const { connectWorkerSim } = await import('./worker-sim.mjs');
  const { until } = await import('./fixtures/ai/moduly.mjs');
  const a = await createTestApp({ modules: [dokumenty, ai, vydaje] });
  t.after(a.close);
  await a.setup();
  const sim = await connectWorkerSim(a, { ocr: async () => ({ pages: [{ n: 1, text: VYPIS, source: 'ocr', conf: 0.95 }] }), llm: async () => JSON.stringify(statementAi(txns)) });
  t.after(sim.stop);
  const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: pdf(JSON.stringify(txns)), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'vypis.pdf' } });
  assert.equal(p.status, 200, p.text);
  const r = await a.post(`/api/vydaje/import/${p.json.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  const imp = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${r.json.importId}`)).json; return x.state !== 'ceka-ai' ? x : null; });
  assert.equal(imp.state, 'navrh', `import: ${imp.state} ${imp.error ?? ''}`);
  return { a, imp };
}
const pohyby = async a => (await a.get('/api/vydaje/pohyby')).json.items.map(x => [x.date, x.amount, x.counterName]).sort((x, y) => x[1] - y[1]);

test('R-R1: skutečné pohyby, kterým AI neuvedla datum, v návrhu zůstanou (součet je potvrdí) a po doplnění data se výpis uloží', async t => {
  const { a, imp } = await vypisNavrh(t, [ALBERT, VYPLATA, VODA]);
  assert.deepEqual(imp.proposal.txns.map(x => [x.booked, x.amount, x.counterName, !!x.partial]),
    [['2026-12-03', -81240, 'Albert Hypermarket', false], [null, 4200000, 'Výplata Příklad s.r.o.', false], [null, -121000, 'Vodárny Příklad', false]]);
  assert.equal(imp.check.missing, 2);
  assert.deepEqual(imp.proposal.txns.slice(1).map(x => x.unsureFields), [['booked'], ['booked']]);
  const txns = imp.proposal.txns.map(x => ({ booked: x.booked ?? '2026-12-03', amount: x.amount / 100, counterName: x.counterName, vs: x.vs }));
  const saved = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.added, 3);
  assert.deepEqual(await pohyby(a), [['2026-12-03', -1210, 'Vodárny Příklad'], ['2026-12-03', -812.4, 'Albert Hypermarket'], ['2026-12-03', 42000, 'Výplata Příklad s.r.o.']]);
});

test('R-R1: když součet nerozhodne (mezisoučet = součet pohybů bez data), zůstanou všechny řádky a mezisoučet jde při kontrole vynechat', async t => {
  const { a, imp } = await vypisNavrh(t, [ALBERT, VYPLATA, VODA, row(null, 40790, 'Mezisoučet')]);
  assert.deepEqual(imp.proposal.txns.map(x => [x.counterName, !!x.partial]),
    [['Albert Hypermarket', false], ['Výplata Příklad s.r.o.', true], ['Vodárny Příklad', true], ['Mezisoučet', true]]);
  const fill = x => ({ booked: x.booked ?? '2026-12-03', amount: x.amount / 100, counterName: x.counterName, vs: x.vs });
  // vynechat jde jen řádek, kterému AI datum nebo částku neuvedla
  const wrong = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns: [{ skip: true }, ...imp.proposal.txns.slice(1).map(fill)] });
  assert.equal(wrong.status, 422);
  assert.equal(wrong.json.field, 'txns[0].skip');
  // všechny čtyři nesedí se zůstatky
  const all = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns: imp.proposal.txns.map(fill) });
  assert.equal(all.status, 422);
  const saved = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns: [...imp.proposal.txns.slice(0, 3).map(fill), { skip: true }] });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.added, 3);
  assert.deepEqual((await pohyby(a)).map(x => x[2]), ['Vodárny Příklad', 'Albert Hypermarket', 'Výplata Příklad s.r.o.']);
});

/* ---------- R-R2: úpravu hlasové poznámky uloženou během přepisu výsledek přepisu nepřepíše ---------- */

test('R-R2: text hlasové poznámky uložený během přepisu (200) zůstane, přepis se uloží do transcript', async t => {
  const { default: ai } = await import('../../finterm-terminal/hooks/moje/lib/mod/ai.js');
  const { default: poznamky } = await import('../../finterm-terminal/hooks/moje/lib/mod/poznamky.js');
  const { createTestApp } = await import('./helpers.js');
  const { connectWorkerSim } = await import('./worker-sim.mjs');
  const { until } = await import('./fixtures/ai/moduly.mjs');
  let release;
  const gate = new Promise(r => { release = r; });
  t.after(() => release());
  const app = await createTestApp({ modules: [poznamky, ai] });
  t.after(app.close);
  await app.setup();
  const sim = await connectWorkerSim(app, { stt: async () => { await gate; return 'Přepis z nahrávky.'; }, llm: async () => JSON.stringify({ kind: 'poznamka', title: 'Poznámka', due: null, symptoms: [] }) });
  t.after(sim.stop);
  const audio = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(64, 1)]);
  const blob = (await app.upload(audio, { comp: 'private', name: 'hlas.m4a' })).json;
  const n = (await app.post('/api/poznamky', { audio: { blobId: blob.blobId, name: 'hlas.m4a' } })).json;
  assert.equal(n.ai.status, 'ceka');
  await until(async () => ((await app.get(`/api/poznamky/${n.id}`)).json.ai.status === 'bezi' ? true : null));
  // úprava načtená před zapůjčením se uloží (M1-F2) …
  const r = await app.put(`/api/poznamky/${n.id}`, { rev: n.rev, text: 'Můj vlastní text, který jsem napsal.' });
  assert.equal(r.status, 200, r.text);
  release();
  const done = await until(async () => { const x = (await app.get(`/api/poznamky/${n.id}`)).json; return x.transcript ? x : null; });
  // … a přepis ji nepřepíše
  assert.deepEqual([done.text, done.textBy, done.transcript], ['Můj vlastní text, který jsem napsal.', 'uzivatel', 'Přepis z nahrávky.']);
});

/* ---------- M2-P2 (jádro): patchMany(…, {erase:true}) zhustí deník, zkrácený text pošty v něm nezůstane ---------- */

const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const sleep = ms => new Promise(r => { setTimeout(r, ms); });
async function waitFor(fn, ms, label) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await fn(); if (v) return v; }
  throw new Error(`nedočkal jsem se: ${label}`);
}
const logRows = (dir, name) => fs.readFileSync(path.join(dir, 'db', `${name}.log`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

test('M2-P2: patchMany s erase:true zhustí deník (i v kolekci s košem), bez erase starší verze zůstanou', async t => {
  const { createStore } = await import('../../finterm-terminal/hooks/moje/lib/store.js');
  const { createVault } = await import('../../finterm-terminal/hooks/moje/lib/vault.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-erase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const vault = createVault({ dir, kdf: { N: 1 << 14, r: 8, p: 1 } });
  const store = createStore({ vault, dir, eraseDelayMs: 20 });
  const ITEM = { type: 'object', properties: { title: { type: 'string' }, text: { type: ['string', 'null'] } }, required: ['title'] };
  store.collection('plain', { comp: 'ops', schema: ITEM });
  store.collection('keep', { comp: 'ops', schema: ITEM });
  store.collection('bin', { comp: 'ops', schema: ITEM, trash: true });
  await vault.create('ukázkové heslo číslo 7');
  await store.openComp('ops');
  t.after(() => store.closeComp('all').then(() => vault.close('all')));
  const plainText = (name, row) => JSON.parse(vault.decrypt('ops', `store|${name}|${row.t}|${row.r}`, row).toString());
  for (const name of ['plain', 'keep', 'bin']) {
    const c = store.col(name);
    const recs = await c.putMany([{ title: 'a', text: 'Vymyšlený soukromý text A' }, { title: 'b', text: 'Vymyšlený soukromý text B' }]);
    const out = await c.patchMany(recs.map(r => ({ id: r.id, fields: { text: null } })), name === 'keep' ? undefined : { erase: true });
    assert.deepEqual(out.applied.sort(), recs.map(r => r.id).sort());
  }
  for (const name of ['plain', 'bin']) {
    // čeká na podmínku, ne pevnou dobu: na zatíženém stroji trvá zhuštění i sekundy
    for (const end = Date.now() + 15_000; logRows(dir, name).length !== 2 && Date.now() < end;) await sleep(20);
    const rows = logRows(dir, name);
    assert.equal(rows.length, 2, `${name}: po zhuštění jen poslední verze`);
    assert.ok(rows.every(r => !JSON.stringify(plainText(name, r)).includes('soukromý text')), name);
  }
  assert.equal(logRows(dir, 'keep').length, 4, 'bez erase se nezhušťuje (kontrola)');
  assert.ok(logRows(dir, 'keep').some(r => JSON.stringify(plainText('keep', r)).includes('soukromý text')));
});

test('M2-P2: úklid Pošty zkrátí text a zkrácený text pak nezůstane ve starších řádcích deníku mails', async t => {
  const crypto = await import('node:crypto');
  const { createTestApp, fakeClock } = await import('./helpers.js');
  const { createPosta } = await import('../../finterm-terminal/hooks/moje/lib/mod/posta.js');
  const { startImapServer, mailMessage, box } = await import('./fixtures/mail/imap-server.mjs');
  const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42', T0 = Date.parse('2026-12-21T09:00:00.000Z'), DAY = 86_400_000;
  const srv = await startImapServer({ user: USER, pass: PASS, boxes: { INBOX: box(7, [{ uid: 1, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg: mailMessage({ from: 'Jana Nováková <jana@example.org>', subject: 'Vymyšlená zpráva', text: 'Dobrý den, posílám vymyšlený text.', messageId: '<v1@example.org>' }) }]) } });
  const clock = fakeClock(T0);
  const stubs = { name: 'nahrady', init(ctx) { ctx.api.ai = { enabled: () => false }; } };
  const a = await createTestApp({ clock, modules: [stubs, createPosta({ connect: () => srv.connect(), timeout: 3000 })] });
  t.after(async () => { await a.close(); await srv.close(); });
  await a.setup();
  await a.sudo(); const src = (await a.post('/api/posta/zdroje', { kind: 'imap', name: 'Seznam', address: USER, host: 'imap.seznam.cz', port: 993, password: PASS })).json;
  await a.post('/api/posta/nacist');
  const mails = a.ctx.col('mails');
  const [tpl] = mails.list();
  assert.ok(tpl, 'zpráva se stáhla');
  const { id: _i, rev: _r, created: _c, updated: _u, deletedAt: _d, ...base } = tpl;
  const old = await mails.putMany([0, 1, 2].map(i => ({ ...base, id: crypto.randomBytes(12).toString('hex'), sourceId: src.id, remoteId: `INBOX:7:${100 + i}`, messageId: `<s${i}@example.org>`, at: new Date(T0 - 200 * DAY).toISOString() })));
  // řádky deníku nesou místo ID štítek (HMAC klíčem části)
  const tags = new Set(old.map(m => a.ctx.vault.tag('ops', `mails|${m.id}`)));
  clock.set(Date.parse('2026-12-22T02:45:00.000Z')); // po čase úklidu
  a.app.scheduler.tick();
  await a.app.scheduler.idle();
  await waitFor(() => {
    const rows = logRows(a.dir, 'mails').filter(r => tags.has(r.t));
    return rows.length === tags.size ? rows : null;
  }, 15000, 'deník mails zhuštěný po zkrácení textu');
  assert.equal((await a.unlock()).status, 200);
  assert.ok(old.every(m => mails.get(m.id).textRemoved && mails.get(m.id).text === null));
});

/* ---------- M5-S1 (jádro): tajný údaj v podobě objektu nebo seznamu odchází jen jako {set:true} ---------- */

test('M5-S1: tajný údaj s objektem jako hodnotou se skryje celý, jeho změna chce sudo a po změně serveru se zahodí', async t => {
  const { createTestApp } = await import('./helpers.js');
  const app = await createTestApp();
  t.after(app.close);
  await app.setup();
  const save = home => app.put('/api/nastaveni', { home });
  const masked = { baseURL: 'https://api.example', token: { set: true }, password: { set: true }, secret: { set: true } };
  const r = await save({ svc: { baseURL: 'https://api.example', token: ['sezn1', 'sezn2'], password: { value: 'objtaj' }, secret: { user: 'jmeno', pin: 'objpin' } } });
  assert.equal(r.status, 200, r.text);
  assert.doesNotMatch(r.text, /objtaj|objpin|jmeno|sezn1/);
  assert.deepEqual(r.json.home.svc, masked);
  const g = await app.get('/api/nastaveni');
  assert.doesNotMatch(g.text, /objtaj|objpin|jmeno|sezn1/);
  assert.deepEqual(g.json.home.svc, masked);
  // přepsání objektu (i jen jeho netajného pole) chce heslo; vrácená maska nic nemění
  for (const secret of [{ user: 'jiny', pin: '1111' }, { user: 'jmeno', pin: 'objpin', extra: 'x' }]) {
    const x = await save({ svc: { secret } });
    assert.deepEqual([x.status, x.json.code], [403, 'SUDO'], JSON.stringify(secret));
  }
  assert.equal((await save({ svc: { ...masked } })).status, 200);
  assert.deepEqual(app.ctx.settings.get().home.svc.secret, { user: 'jmeno', pin: 'objpin' });
  const audit = await app.get('/api/audit');
  const fields = (audit.json.items ?? audit.json).filter(x => x.kind === 'nastaveni.zmena').map(x => x.info?.field);
  assert.ok(fields.includes('svc.password') && fields.includes('svc.secret'), JSON.stringify(fields));
  assert.doesNotMatch(audit.text, /objtaj|objpin|jmeno/);
  // nová adresa služby bez nových údajů: objekt i seznam se zahodí celé, ne jen pole s tajným názvem
  assert.equal((await app.sudo()).status, 200);
  assert.equal((await save({ svc: { baseURL: 'https://jinam.example' } })).status, 200);
  const svc = app.ctx.settings.get().home.svc;
  assert.deepEqual([svc.password, svc.secret, svc.token], [{}, {}, []]);
  assert.deepEqual((await app.get('/api/nastaveni')).json.home.svc, { baseURL: 'https://jinam.example', token: { set: false }, password: { set: false }, secret: { set: false } });
});
