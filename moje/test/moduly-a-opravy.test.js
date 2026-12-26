// Opravy nálezů revize modulů (část A): ukotvení hodnot a mezí laboratorních nálezů (M1-F1, M1-F3), úprava dokumentu
// načteného před zapůjčením úlohy AI počítači (M1-F2), plná fronta rozborů u Cest a Pošty (M1-F4), odebrání
// důvěryhodného ověřovacího serveru jen s heslem (M2-P1) a příliš velká příloha z IMAP (M2-P3). Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as G from '../../finterm-terminal/hooks/moje/lib/ai/ground.js';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import dokumenty from '../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import poznamky from '../../finterm-terminal/hooks/moje/lib/mod/poznamky.js';
import cesty from '../../finterm-terminal/hooks/moje/lib/mod/cesty.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { createTestApp, fakeClock, PASSWORD } from './helpers.js';
import { connectWorkerSim } from './worker-sim.mjs';
import { apiStub, until } from './fixtures/ai/moduly.mjs';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';
import { parseMessage } from '../../finterm-terminal/hooks/moje/lib/mail/mime.js';
import { buildRecord } from '../../finterm-terminal/hooks/moje/lib/mod/posta/record.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pdf = text => Buffer.from(`%PDF-1.7\n% vymyšlený doklad\n${text}\n%%EOF\n`);
const LAB_SPECS = [{ path: 'labs[].value', kind: 'value' }, { path: 'labs[].lo', kind: 'limit' }, { path: 'labs[].hi', kind: 'limit' }];

async function docApp(t, worker) {
  const calls = [];
  const a = await createTestApp({ modules: [apiStub(calls), dokumenty, ai] });
  t.after(a.close);
  await a.setup();
  const sim = await connectWorkerSim(a, worker);
  t.after(sim.stop);
  return { a, sim, ctx: a.ctx };
}

async function addDoc(a, buf, name) {
  const f = await a.upload(buf, { comp: 'private', name });
  assert.equal(f.status, 200, f.text);
  const r = await a.post('/api/dokumenty', { files: [{ blobId: f.json.blobId, name: f.json.name }], read: false });
  assert.equal(r.status, 200, r.text);
  return r.json.items[0];
}

/* ---------- M1-F1, M1-F3: hodnota nálezu se mezí nedoloží, meze z rozpětí ano ---------- */

test('ukotvení: hodnota nálezu shodná s mezí rozpětí je nejistá, meze rozpětí projdou (M1-F1)', () => {
  const src = 'Glukóza 6,1 mmol/l (3,9–5,6)\nCholesterol 5,2 mmol/l (3,0-5,0)';
  // model přečetl jako hodnotu horní mez a hodnotu druhého řádku vymyslel (shoduje se s mezí cholesterolu)
  const o = { labs: [{ value: 5.6, lo: 3.9, hi: 5.6 }, { value: 5, lo: 3, hi: 5 }] };
  const unsure = G.ground(o, LAB_SPECS, src, {});
  assert.deepEqual(unsure, ['labs[0].value', 'labs[1].value']);
  assert.deepEqual(o.labs.map(l => [l.value, l.lo, l.hi]), [[null, 3.9, 5.6], [null, 3, 5]]);
  // správně přečtené hodnoty dál projdou, i když za nimi rozpětí stojí bez závorek
  const ok = { labs: [{ value: 6.1, lo: 3.9, hi: 5.6 }, { value: 145, lo: 135, hi: 175 }] };
  assert.deepEqual(G.ground(ok, LAB_SPECS, 'Glukóza 6,1 3,9-5,6 mmol/l\nHemoglobin 145 135-175 g/l', {}), []);
  // částka faktury se rozpětím také nedoloží
  const inv = { invoice: { amount: 400 } };
  assert.deepEqual(G.ground(inv, [{ path: 'invoice.amount', kind: 'value' }], 'Platnost 150-400 dní\nK úhradě 1 250 Kč', {}), ['invoice.amount']);
});

test('ukotvení: meze tříciferného rozpětí bez jednotky („Trombocyty 250 150-400“) projdou (M1-F3)', () => {
  for (const src of ['Trombocyty 250 150-400', 'PLT 312 150-400\nLeukocyty 7,2 4,0-10,0', 'Trombocyty 250 150 – 400 G/l']) {
    const value = Number(/\d{3}/.exec(src)[0]);
    const o = { labs: [{ value, lo: 150, hi: 400 }] };
    const unsure = G.ground(o, LAB_SPECS, src, {});
    assert.ok(!unsure.includes('labs[0].lo') && !unsure.includes('labs[0].hi'), `${src}: ${unsure}`);
    assert.deepEqual([o.labs[0].lo, o.labs[0].hi], [150, 400]);
  }
  // mez, která ve zdroji není, dál neprojde
  const bad = { labs: [{ value: 250, lo: 140, hi: 450 }] };
  assert.deepEqual(G.ground(bad, LAB_SPECS, 'Trombocyty 250 150-400', {}).sort(), ['labs[0].hi', 'labs[0].lo']);
});

test('návrh laboratorní zprávy: vymyšlená hodnota shodná s mezí jiného řádku zůstane nejistá, meze PLT bez jednotky projdou', async t => {
  const TEXT = 'Laboratoř Příklad, datum odběru 3. 11. 2026\nGlukóza 6,1 mmol/l (3,9–5,6)\nCholesterol 5,2 mmol/l (3,0-5,0)\nKreatinin 80 umol/l (44 - 104)\nTrombocyty 250 150-400';
  const lab = (name, value, unit, lo, hi, refText) => ({ name, value, valueText: null, unit, lo, hi, refText, flag: null });
  const OUT = {
    kind: 'zdravotni', title: 'Výsledky krve', date: '2026-11-03', issuer: 'Laboratoř Příklad', summary: 'Odběr krve.', invoice: null, validTo: null, deadlines: [],
    health: { visitDate: '2026-11-03', doctor: null, facility: null, specialty: null, diagnoses: [], meds: [], recommendations: [], followUp: null, labs: [
      lab('Glukóza', 6.1, 'mmol/l', 3.9, 5.6, '3,9–5,6'), lab('Cholesterol', 5.2, 'mmol/l', 3.0, 5.0, '3,0-5,0'), lab('Kreatinin', 80, 'umol/l', 44, 104, '44 - 104'),
      lab('Urea', 5, 'mmol/l', 2.8, 8.1, '2,8–8,1'), lab('Trombocyty', 250, null, 150, 400, '150-400'),
    ] },
  };
  const { a, ctx, sim } = await docApp(t, { ocr: async () => ({ pages: [{ n: 1, text: TEXT, source: 'text', conf: null }] }), llm: async () => JSON.stringify(OUT) });
  const id = (await addDoc(a, pdf('lab'), 'lab.pdf')).id;
  await a.post(`/api/dokumenty/${id}/precist`, {});
  await sim.done(2);
  const d = await until(() => { const x = ctx.col('documents').get(id); return x.ai.status === 'hotovo' ? x : null; });
  const labs = d.ai.data.health.labs;
  assert.deepEqual(labs.map(l => [l.value, l.lo, l.hi]), [[6.1, 3.9, 5.6], [5.2, 3, 5], [80, 44, 104], [null, null, null], [250, 150, 400]]);
  assert.deepEqual(d.ai.unsure.sort(), ['health.labs[3].hi', 'health.labs[3].lo', 'health.labs[3].name', 'health.labs[3].value'].sort(), 'vymyšlená Urea 5 je nejistá i přes mez cholesterolu 5,0');
});

/* ---------- M1-F2: úprava načtená ve stavu 'ceka' po zapůjčení úlohy ---------- */

test('úprava dokumentu načteného před zapůjčením úlohy AI počítači projde, pozdější skutečná změna dál hlásí konflikt (M1-F2)', async t => {
  const TEXT = 'Pojistná smlouva č. 123456\nPojištění domácnosti platí do 31. 12. 2027.';
  const OUT = { kind: 'pojistka', title: 'Pojistka domácnosti', date: null, issuer: null, summary: 'Pojištění domácnosti.', health: null, invoice: null, validTo: '2027-12-31', deadlines: [] };
  let release;
  const gate = new Promise(r => { release = r; });
  t.after(() => release()); // i po selhání (hooky běží v pořadí registrace, tedy před zastavením AI počítače a aplikace)
  const { a, sim } = await docApp(t, { ocr: async () => { await gate; return { pages: [{ n: 1, text: TEXT, source: 'ocr', conf: 0.9 }] }; }, llm: async () => JSON.stringify(OUT) });
  const id = (await addDoc(a, pdf('sken'), 'sken.pdf')).id;
  const r = await a.post(`/api/dokumenty/${id}/precist`, {});
  assert.deepEqual([r.status, r.json.status], [200, 'ceka']);
  const loaded = r.json.doc; // uživatel má otevřený dokument ve stavu 'ceka'
  const running = await until(async () => { const d = (await a.get(`/api/dokumenty/${id}`)).json; return d.ai.status === 'bezi' ? d : null; });
  assert.equal(running.rev, loaded.rev + 1, 'zapůjčení zapsalo stav bezi');
  const e = await a.put(`/api/dokumenty/${id}`, { rev: loaded.rev, title: 'Pojistka domácnosti' });
  assert.equal(e.status, 200, e.text);
  assert.deepEqual([e.json.title, e.json.state], ['Pojistka domácnosti', 'navrh']);
  // druhá úprava se stejnou starou verzí: mezitím se dokument opravdu změnil
  const again = await a.put(`/api/dokumenty/${id}`, { rev: loaded.rev, title: 'Jiný název' });
  assert.deepEqual([again.status, again.json.code], [409, 'CONFLICT']);
  release();
  await sim.done(2);
  await until(async () => (await a.get(`/api/dokumenty/${id}`)).json.ai.status === 'hotovo');
  assert.equal((await a.get(`/api/dokumenty/${id}`)).json.title, 'Pojistka domácnosti');
});

test('Přečíst znovu u potvrzeného dokumentu a hned upravit (zapůjčení se zapíše mezi načtením a uložením): úprava projde a nechá návrh (M1-F2, starý test 102)', async t => {
  const TEXT = 'Pojistná smlouva č. 123456\nPojištění domácnosti platí do 31. 12. 2027.';
  const OUT = { kind: 'pojistka', title: 'Pojistka domácnosti', date: null, issuer: null, summary: 'Pojištění domácnosti.', health: null, invoice: null, validTo: '2027-12-31', deadlines: [] };
  let release;
  const gate = new Promise(r => { release = r; });
  t.after(() => release());
  const { a, sim } = await docApp(t, { ocr: async () => { await gate; return { pages: [{ n: 1, text: TEXT, source: 'ocr', conf: 0.9 }] }; }, llm: async () => JSON.stringify(OUT) });
  const id = (await addDoc(a, pdf('sken'), 'sken.pdf')).id;
  const d0 = (await a.get(`/api/dokumenty/${id}`)).json;
  const e = await a.put(`/api/dokumenty/${id}`, { rev: d0.rev, title: 'Pojistka' });
  assert.equal(e.json.state, 'potvrzeno', 'ruční úprava bez návrhu dokument potvrdí');
  const r = await a.post(`/api/dokumenty/${id}/precist`, {});
  assert.deepEqual([r.status, r.json.status, r.json.doc.state], [200, 'ceka', 'navrh']);
  const d1 = (await a.get(`/api/dokumenty/${id}`)).json;
  const e2 = await a.put(`/api/dokumenty/${id}`, { rev: d1.rev, title: 'Pojistka domácnosti' });
  assert.equal(e2.status, 200, e2.text);
  assert.equal(e2.json.state, 'navrh', 'úprava během čtení návrh nezahodí');
  release();
  await sim.done(2);
  await until(async () => (await a.get(`/api/dokumenty/${id}`)).json.ai.status === 'hotovo');
  assert.equal((await a.get('/api/dokumenty/pocet')).json.navrh, 1);
});

test('úprava poznámky načtené ve stavu čeká projde i po zapůjčení úlohy AI počítači (M1-F2)', async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  t.after(() => release());
  const app = await createTestApp({ modules: [poznamky, ai] });
  t.after(app.close);
  await app.setup();
  const sim = await connectWorkerSim(app, { llm: async () => { await gate; return JSON.stringify({ kind: 'jine', title: null, due: null, symptoms: [] }); } });
  t.after(sim.stop);
  const n = (await app.post('/api/poznamky', { text: 'Koupit žárovky do kuchyně.' })).json;
  assert.equal(n.ai.status, 'ceka');
  const running = await until(async () => { const x = (await app.get(`/api/poznamky/${n.id}`)).json; return x.ai.status === 'bezi' ? x : null; });
  assert.ok(running.rev > n.rev);
  const r = await app.put(`/api/poznamky/${n.id}`, { rev: n.rev, text: 'Koupit žárovky do kuchyně a do koupelny.' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.text, 'Koupit žárovky do kuchyně a do koupelny.');
  assert.deepEqual([(await app.put(`/api/poznamky/${n.id}`, { rev: n.rev, text: 'Jinak.' })).status], [409], 'skutečná změna mezitím dál hlásí konflikt');
});

/* ---------- M1-F4: plná fronta rozborů ---------- */

/** Zaplní společnou frontu ctx.offload (1 běží + 20 čeká); vrací funkci, která ji zase uvolní. */
/**
 * Plná fronta rozborů: jedna běžící úloha a 20 čekajících. Úloha s prázdnými zdroji doběhne za desítky ms; když pod zátěží
 * přijde kontrolovaný požadavek později, fronta by už plná nebyla (FL2: 200 místo 503). Doběhlou úlohu proto hned nahradí
 * nová, a to ještě v mikroúlohách téže události, takže žádný požadavek ani volání nevidí frontu jinak než plnou.
 * `stall` = jak dlouho po zaplnění hlavní vlákno stojí (simulace zátěže v testu).
 */
function fillOffload(ctx, { stall = 0 } = {}) {
  const ac = new AbortController();
  const jobs = [];
  let stopped = false;
  const add = () => {
    if (stopped) return;
    jobs.push(ctx.offload('travel/job.js#parseSources', { sources: [], now: Date.now() }, { timeoutMs: 20_000, signal: ac.signal })
      .catch(e => e?.code).then(r => { if (r !== 'BUSY' && r !== 'ABORTED') add(); }));
  };
  for (let i = 0; i < 21; i++) add();
  for (const end = Date.now() + stall; Date.now() < end;); // hlavní vlákno pod zátěží, rozbory ve vláknech běží dál
  return async () => { stopped = true; ac.abort(); await Promise.all(jobs); };
}

test('Cesty při plné frontě rozborů: propose skončí chybou BUSY (ne „nic nenalezeno“), nahrání vrátí 503 (M1-F4)', async t => {
  const a = await createTestApp({ modules: [cesty] });
  t.after(a.close);
  await a.setup();
  const eml = fs.readFileSync(path.join(HERE, 'fixtures', 'mail', 'cesty', 'let-zpatecni-jsonld.eml'));
  let free = fillOffload(a.ctx, { stall: 400 });
  try {
    await new Promise(r => { setTimeout(r, 300); }); // několik úloh mezitím doběhne (FL2)
    await assert.rejects(a.ctx.api.cesty.propose([{ eml }], { type: 'mail', ref: 'm1' }), e => e.status === 503 && e.code === 'BUSY');
    const up = await a.request('POST', '/api/cesty/rozpoznat', { body: eml, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'let.eml' } });
    assert.deepEqual([up.status, up.json.code], [503, 'BUSY']);
  } finally { await free(); }
  // hotové položky (bez rozboru ve vlákně) projdou i při plné frontě
  free = fillOffload(a.ctx);
  let plain;
  try { plain = await a.ctx.api.cesty.propose([{ kind: 'ubytovani', title: 'Hotel Příklad', start: '2027-02-10T15:00', end: '2027-02-12T10:00' }], { type: 'mail', ref: 'm2' }); } finally { await free(); }
  assert.equal(plain.found, 1);
  const ok = await a.ctx.api.cesty.propose([{ eml }], { type: 'mail', ref: 'm1' });
  assert.ok(ok.found >= 1 && ok.created >= 1, JSON.stringify(ok));
});

/* ---------- Pošta: falešný IMAP ---------- */

const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42';
const T0 = Date.parse('2026-12-21T09:00:00.000Z');

function postaStubs(state) {
  const calls = state.calls = { cesty: [], docs: [] };
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.api.ai = { enabled: () => false, triage: async () => {}, replies: async () => {} };
      // terms = všechna založení po sobě, live = termíny, které teď existují
      const live = state.live = new Set();
      if (state.terms) ctx.api.terminy = { upsert: async o => { state.terms.push(o); live.add(o.sourceKey); await state.onTerm?.(state.terms.length); return { id: `t${state.terms.length}` }; }, remove: async key => { live.delete(key); } };
      ctx.api.dokumenty = { add: async o => { calls.docs.push(o); return { id: `d${calls.docs.length}`.padEnd(32, '0'), duplicate: false }; } };
      ctx.api.cesty = {
        propose: async (items, source) => {
          calls.cesty.push({ items, source });
          if (state.busy && items.some(x => x.eml)) throw Object.assign(new Error('Server teď zpracovává jiné soubory.'), { status: 503, code: 'BUSY' });
          return { found: items.length, created: items.length };
        },
      };
    },
  };
}

async function postaApp(boxes, state = {}) {
  const srv = await startImapServer({ user: USER, pass: PASS, boxes });
  const t = await createTestApp({ clock: fakeClock(T0), modules: [postaStubs(state), createPosta({ connect: () => srv.connect(), timeout: 3000 })] });
  await t.setup();
  return { t, srv, state, close: async () => { await t.close(); await srv.close(); } };
}
// Vlastní server IMAP a dokončení připojení Google chtějí heslo aplikace: vlastní relace se sudo, hlavní relace testu zůstane bez něj
const sudoToken = async t => { const token = (await t.post('/api/unlock', { password: PASSWORD }, { token: null })).json.token; await t.post('/api/potvrdit', { password: PASSWORD }, { token }); return token; };
const addImap = async (t, extra = {}) => t.post('/api/posta/zdroje', { kind: 'imap', name: 'Schránka', address: USER, host: 'imap.seznam.cz', port: 993, password: PASS, ...extra }, { token: await sudoToken(t) });

test('Pošta: když Cesty celou zprávu nerozeberou (BUSY), předá položky přečtené Poštou a cestu neztratí (M1-F4)', async () => {
  const boxes = { INBOX: box(11, [{ uid: 1, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg: { raw: fs.readFileSync(path.join(HERE, 'fixtures', 'mail', 'cesty', 'let-zpatecni-jsonld.eml')) } }]) };
  const a = await postaApp(boxes, { busy: true });
  try {
    assert.equal((await addImap(a.t)).status, 200);
    await a.t.post('/api/posta/nacist');
    await until(() => a.state.calls.cesty.length >= 2, 8000);
    const [first, second] = a.state.calls.cesty;
    assert.ok(Buffer.isBuffer(first.items[0].eml), 'nejdřív celá zpráva');
    assert.ok(second.items.length >= 1 && second.items.every(x => !x.eml && x.via === 'jine'), 'pak položky přečtené Poštou');
    const m = await until(() => a.t.ctx.col('mails').list()[0]?.flow?.trips ? a.t.ctx.col('mails').list()[0] : null, 8000);
    assert.equal(m.flow.trips, second.items.length);
    assert.ok(a.t.logs.some(l => l === 'posta: cesty BUSY'));
  } finally { await a.close(); }
});

test('Pošta: odebrat i přidat důvěryhodný ověřovací server jde jen s heslem aplikace (M2-P1, R-R4)', async () => {
  const a = await postaApp({ INBOX: box(11, []) });
  const { t } = a;
  try {
    let r = await addImap(t);
    assert.equal(r.status, 200, r.text);
    const id = r.json.id;
    // přidání (tlačítko Důvěřovat) by uznalo dmarc=pass cizího serveru, třeba z podvržené hlavičky (R-R4)
    for (const trusted of [['mx.seznam.cz'], ['mx.utocnik.example']]) {
      r = await t.put(`/api/posta/zdroje/${id}`, { trusted });
      assert.deepEqual([r.status, r.json.code, r.json.field], [403, 'SUDO', 'trusted'], JSON.stringify(trusted));
    }
    assert.deepEqual(t.ctx.col('mailSources').get(id).trusted, []);
    r = await t.put(`/api/posta/zdroje/${id}`, { trusted: [] });
    assert.deepEqual([r.status, r.json.trusted], [200, []], 'stejný seznam sudo nechce');
    assert.equal((await t.sudo()).status, 200);
    r = await t.put(`/api/posta/zdroje/${id}`, { trusted: ['mx.seznam.cz'] });
    assert.deepEqual([r.status, r.json.trusted], [200, ['mx.seznam.cz']], 'tlačítko Důvěřovat s heslem');
    r = await t.put(`/api/posta/zdroje/${id}`, { trusted: [] });
    assert.deepEqual([r.status, r.json.trusted], [200, []]);
    const audit = (await t.get('/api/audit')).json;
    const items = audit.items ?? audit;
    assert.ok(items.some(x => x.kind === 'nastaveni.zmena' && x.info?.field === 'trusted' && x.info?.section === 'posta'), JSON.stringify(items).slice(0, 400));
    assert.ok(!JSON.stringify(items).includes('seznam.cz'), 'audit bez názvů serverů');
  } finally { await a.close(); }
});

const ISDS = 'ISDS <notifikace@datovka.gov.cz>', CIZI = 'm1.hosting.example';
const signed = (uid, id, from = 'Jana <jana@example.org>') => ({
  uid, internalDate: Date.parse('2026-12-20T08:00:00Z'),
  msg: mailMessage({ from, subject: `Zpráva ${uid}`, text: 'Do datové schránky byla dodána zpráva.', messageId: `<a${uid}@example.org>`, headers: { 'Authentication-Results': `${id}; dkim=pass header.d=${from.split('@')[1].replace('>', '')}` } }),
});

test('Pošta: odebraná důvěra platí i pro už načtená oznámení datové schránky, Dnes je zase chce ověřit', async () => {
  const boxes = { INBOX: box(11, [signed(1, CIZI), signed(2, 'mx1.seznam.cz')]) };
  const state = { terms: [] };
  const a = await postaApp(boxes, state);
  const { t } = a;
  const mails = () => t.ctx.col('mails').list(), boxMails = () => mails().filter(r => r.datovka);
  // stav, jak ho vidí uživatel: seznam i detail zprávy
  const shown = async () => {
    const out = [];
    for (const m of (await t.get('/api/posta/zpravy?view=vse')).json.items.filter(x => x.datovka)) {
      const d = (await t.get(`/api/posta/zpravy/${m.id}`)).json;
      assert.deepEqual(d.datovka, m.datovka);
      out.push(`${d.authserv} ${m.datovka.verified} ${m.datovka.confirmed}`);
    }
    return out.sort();
  };
  const titles = async () => (await t.get('/api/dnes')).json.items.filter(i => i.id.startsWith('posta-datovka:')).map(i => i.title).sort();
  try {
    const { id } = (await addImap(t)).json;
    await until(() => mails().length === 2, 8000);
    // servery z hlaviček se k potvrzení nenabízejí: jméno poskytovatele si do hlavičky může napsat i podvodník
    let s = (await t.get('/api/posta/stav')).json.sources[0];
    assert.deepEqual([s.trusted, 'authserv' in s], [[], false]);
    a.plain = (await t.post('/api/unlock', { password: PASSWORD }, { token: null })).json.token;
    assert.equal((await t.sudo()).status, 200);
    assert.equal((await t.put(`/api/posta/zdroje/${id}`, { trusted: [CIZI, 'mx1.seznam.cz'] })).status, 200);
    // třetí má název serveru v uvozovkách (RFC 8601 to dovoluje); musí se poznat stejně jako bez nich
    boxes.INBOX.messages.push(signed(5, CIZI, ISDS), signed(6, 'mx1.seznam.cz', ISDS), signed(7, `"${CIZI}"`, ISDS));
    await t.post(`/api/posta/zdroje/${id}/nacist`);
    await until(() => boxMails().filter(r => r.flow.datovka === 'termin').length === 3, 8000);
    assert.equal(state.terms.length, 3);
    assert.deepEqual(boxMails().map(r => r.authserv).sort(), [CIZI, CIZI, 'mx1.seznam.cz']);
    assert.deepEqual(await titles(), Array(3).fill('Datová schránka: vyzvedněte zprávu a stáhněte ji jako ZFO'));

    assert.deepEqual(await shown(), [`${CIZI} true true`, `${CIZI} true true`, 'mx1.seznam.cz true true']);

    // odebrání chce heslo a týká se jen jednoho serveru
    assert.deepEqual([(await t.put(`/api/posta/zdroje/${id}`, { untrust: CIZI }, { token: a.plain })).json.code], ['SUDO']);
    assert.equal((await t.put(`/api/posta/zdroje/${id}`, { untrust: CIZI })).status, 200);
    assert.deepEqual(await shown(), [`${CIZI} false false`, `${CIZI} false false`, 'mx1.seznam.cz true true']);
    assert.deepEqual(await titles(), ['Datová schránka: vyzvedněte zprávu a stáhněte ji jako ZFO', 'Ověřte oznámení z datové schránky', 'Ověřte oznámení z datové schránky']);
    assert.equal(mails().length, 5, 'zprávy nezmizí');
    s = (await t.get('/api/posta/stav')).json.sources[0];
    assert.deepEqual(s.trusted, ['mx1.seznam.cz']);
    // termín, který uživatel potvrdí sám, další změna důvěry nezruší
    const own = boxMails().find(r => r.authserv === CIZI);
    assert.equal((await t.post(`/api/posta/zpravy/${own.id}/datovka-termin`, {})).status, 200);
    assert.equal((await t.put(`/api/posta/zdroje/${id}`, { untrust: 'mx1.seznam.cz' })).status, 200);
    assert.deepEqual(await shown(), [`${CIZI} false false`, `${CIZI} false true`, 'mx1.seznam.cz false false']);
    // druhé okno se starým seznamem odebírá už odebraný server: nic se nevrátí
    assert.deepEqual((await t.put(`/api/posta/zdroje/${id}`, { untrust: CIZI })).json.trusted, []);
    // ověřený záznam z verze 1.6.0 bez názvu serveru (byl v uvozovkách) se bere jako neověřený
    await t.ctx.col('mails').patch(own.id, { authserv: null, datovka: { ...own.datovka, verified: true }, flow: { ...own.flow, datovka: 'termin' } });
    assert.ok((await shown()).includes('null false false'));
    // záznam přístupů rozliší přidání a odebrání, bez názvu serveru
    const audit = (await t.get('/api/audit')).json, changes = (audit.items ?? audit).filter(x => x.info?.field === 'trusted').map(x => x.info.change);
    assert.deepEqual(changes.sort(), ['nastaveno', 'smazano', 'smazano']);
  } finally { await a.close(); }
});

test('Pošta: důvěra odebraná uprostřed načítání nenechá žádné oznámení ověřené', async () => {
  const boxes = { INBOX: box(11, [signed(1, CIZI)]) };
  const state = { terms: [] };
  const a = await postaApp(boxes, state);
  const { t } = a;
  const all = async () => (await t.get('/api/posta/zpravy?view=vse&limit=200')).json.items.filter(r => r.datovka);
  try {
    const { id } = (await addImap(t)).json;
    await until(() => t.ctx.col('mails').list().length === 1, 8000);
    assert.equal((await t.sudo()).status, 200);
    let uid = 1;
    // odebrání přijde pokaždé jindy: na začátku, uprostřed i ke konci zakládání termínů
    for (const after of [1, 25, 45]) {
      assert.equal((await t.put(`/api/posta/zdroje/${id}`, { trusted: [CIZI] })).status, 200);
      const seen = (await all()).length;
      state.terms.length = 0;
      boxes.INBOX.messages.push(...Array.from({ length: 60 }, () => signed(++uid, CIZI, ISDS)));
      const run = t.post(`/api/posta/zdroje/${id}/nacist`);
      await until(() => state.terms.length >= after, 8000);
      const r = await t.put(`/api/posta/zdroje/${id}`, { untrust: CIZI });
      assert.equal(r.status, 200, r.text);
      const made = state.terms.length;
      await run;
      await until(() => t.ctx.col('mails').list().filter(x => x.datovka).length === seen + 60, 8000);
      const left = (await all()).filter(x => x.datovka.verified || x.datovka.confirmed);
      assert.equal(left.length, 0, `po ${after}. termínu zůstalo ověřených ${left.length}`);
      assert.ok(state.terms.length <= made + 1, `po odebrání důvěry vzniklo dalších termínů: ${state.terms.length - made}`);
    }
  } finally { await a.close(); }
});

test('Pošta: úplné zamčení uprostřed načítání nezahodí termíny datové schránky u už uložených zpráv', async () => {
  const boxes = { INBOX: box(11, [signed(1, 'mx1.seznam.cz')]) };
  const state = { terms: [] };
  const a = await postaApp(boxes, state);
  const { t } = a;
  try {
    const { id } = (await addImap(t)).json;
    await until(() => t.ctx.col('mails').list().length === 1, 8000);
    assert.equal((await t.sudo()).status, 200);
    assert.equal((await t.put(`/api/posta/zdroje/${id}`, { trusted: ['mx1.seznam.cz'] })).status, 200);
    boxes.INBOX.messages.push(...Array.from({ length: 12 }, (_, i) => signed(10 + i, 'mx1.seznam.cz', ISDS)));
    state.onTerm = n => (n === 2 ? t.post('/api/lock', { full: true }) : null);
    t.post(`/api/posta/zdroje/${id}/nacist`).catch(() => {});
    await until(() => state.terms.length === 12, 8000);
    assert.equal((await t.unlock()).status, 200);
    await until(() => t.ctx.col('mails').list().filter(r => r.flow.datovka === 'termin').length === 12, 8000);
  } finally { await a.close(); }
});

test('Pošta: termín z doby důvěry přežije Vyřízeno a Vrátit k vyřízení, i když se mezitím všechno zamkne', async () => {
  const boxes = { INBOX: box(11, [signed(1, CIZI)]) };
  const state = { terms: [] };
  const a = await postaApp(boxes, state);
  const { t } = a;
  const key = m => `datovka-mail:${m.id}`, stav = (m, s) => t.post(`/api/posta/zpravy/${m.id}/stav`, { state: s });
  const rec = m => t.ctx.col('mails').get(m.id), dnes = async () => (await t.get('/api/dnes')).json.items.filter(i => i.id.startsWith('posta-datovka:'));
  try {
    const { id } = (await addImap(t)).json;
    await until(() => t.ctx.col('mails').list().length === 1, 8000);
    assert.equal((await t.sudo()).status, 200);
    assert.equal((await t.put(`/api/posta/zdroje/${id}`, { trusted: [CIZI] })).status, 200);
    boxes.INBOX.messages.push(...Array.from({ length: 13 }, (_, i) => signed(10 + i, CIZI, ISDS)));
    await t.post(`/api/posta/zdroje/${id}/nacist`);
    const all = await until(() => { const l = t.ctx.col('mails').list().filter(r => r.flow.datovka === 'termin'); return l.length === 13 ? l : null; }, 8000);
    // zamčení těsně před vrácením: buď se nestalo nic (423), nebo je zpráva vrácená i s termínem
    const race = async (m, k, act) => {
      const lock = t.post('/api/lock', { full: true });
      for (let i = 0; i < k * 3; i++) await new Promise(setImmediate);
      const r = await act();
      await lock;
      assert.equal((await t.unlock()).status, 200);
      return r;
    };
    let done = 0;
    for (const [k, m] of all.slice(0, 6).entries()) {
      assert.equal((await stav(m, 'vyrizena')).status, 200);
      assert.ok(!state.live.has(key(m)));
      const r = await race(m, k, () => stav(m, 'nova'));
      if (rec(m).state === 'nova') { done++; assert.equal(r.status, 200); }
      assert.equal(state.live.has(key(m)), rec(m).state === 'nova', `pokus ${k}: stav ${rec(m).state}`);
    }
    assert.ok(done > 0, 'aspoň jednou proběhlo vrácení během zamykání');

    assert.equal((await t.sudo()).status, 200);
    assert.equal((await t.put(`/api/posta/zdroje/${id}`, { untrust: CIZI })).status, 200);
    const m = all[6];
    const cards = await dnes();
    assert.ok(cards.length > 0 && cards.every(i => /Ověřte oznámení/.test(i.title) && /Termín k němu vznikl už dřív\.$/.test(i.sub)), JSON.stringify(cards).slice(0, 400));
    assert.equal((await stav(m, 'vyrizena')).status, 200);
    assert.ok(!state.live.has(key(m)), 'vyřízená termín nemá');
    const back = await stav(m, 'nova');
    assert.deepEqual([back.status, back.json.datovka.confirmed, state.live.has(key(m))], [200, false, true], 'termín se vrátil, oznámení je dál k ověření');

    // ruční potvrzení a zamčení přesně mezi založením termínu a zápisem do zprávy: po odemčení platí obojí
    const x = all[7];
    state.onTerm = () => t.post('/api/lock', { full: true });
    const conf = await t.post(`/api/posta/zpravy/${x.id}/datovka-termin`, {});
    state.onTerm = null;
    assert.equal((await t.unlock()).status, 200);
    assert.equal(conf.status, 200, conf.text);
    await until(() => rec(x).datovka.verified === false, 3000);
    assert.equal((await t.get(`/api/posta/zpravy/${x.id}`)).json.datovka.confirmed, true);
  } finally { await a.close(); }
});

test('Pošta: dvě odebrání důvěry naráz platí obě', async () => {
  const a = await postaApp({ INBOX: box(11, []) });
  const { t } = a;
  try {
    const { id } = (await addImap(t)).json, put = body => t.put(`/api/posta/zdroje/${id}`, body);
    assert.equal((await t.sudo()).status, 200);
    for (let i = 0; i < 5; i++) {
      assert.equal((await put({ trusted: [CIZI, 'mx1.seznam.cz'] })).status, 200);
      const rs = await Promise.all([put({ untrust: CIZI }), put({ untrust: 'mx1.seznam.cz' }), put({ name: 'Domácí' })]);
      assert.deepEqual(rs.map(r => r.status), [200, 200, 200]);
      const s = t.ctx.col('mailSources').get(id);
      assert.deepEqual([s.trusted, s.name], [[], 'Domácí']);
    }
    // chybná úprava nezastaví další a obě pole najednou se nepřijmou
    const [bad, ok] = await Promise.all([put({ untrust: CIZI, trusted: [] }), put({ name: 'Práce' })]);
    assert.deepEqual([bad.status, bad.json.field, ok.status, ok.json.name], [422, 'untrust', 200, 'Práce']);
  } finally { await a.close(); }
});

test('Pošta: „Čeká na odpověď“ pošle nejdéle čekajících 100 a celkový počet', async () => {
  const a = await postaApp({ INBOX: box(11, []) });
  const { t } = a;
  try {
    const { id } = (await addImap(t)).json;
    const base = t.ctx.clock(), DAY = 86_400_000;
    const recs = Array.from({ length: 130 }, (_, i) => {
      const at = base - 4 * DAY - i * 3600_000;
      return buildRecord(parseMessage(mailMessage({ from: `Osoba <o${i}@example.org>`, subject: `Dotaz ${i}`, text: 'Dobrý den, stihnete to?', messageId: `<c${i}@example.org>`, date: at }).raw), { sourceId: id, dir: 'in', remoteId: `in:9:${i}`, internalDate: at }).rec;
    });
    await t.ctx.col('mails').putMany(recs);
    const w = (await t.get('/api/posta/ceka')).json;
    assert.deepEqual([w.theirs.length, w.theirsTotal, w.mine.length, w.mineTotal], [100, 130, 0, 0]);
    assert.deepEqual([w.theirs[0].subject, w.theirs[99].subject], ['Dotaz 129', 'Dotaz 30'], 'nejdéle čekající první');
    assert.equal((await t.get('/api/dnes')).json.items.filter(i => i.id.startsWith('posta-ceka:')).length, 3);
  } finally { await a.close(); }
});

test('Pošta: u Gmailu přes IMAP nejde bez hesla nahradit výchozí mx.google.com jiným serverem (M2-P1)', async () => {
  const a = await postaApp({ INBOX: box(11, []) });
  try {
    const r = await addImap(a.t, { host: 'imap.gmail.com', address: 'jan.priklad@gmail.com', user: USER });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.trusted, ['mx.google.com']);
    const x = await a.t.put(`/api/posta/zdroje/${r.json.id}`, { trusted: ['evil.example'] });
    assert.deepEqual([x.status, x.json.code], [403, 'SUDO']);
  } finally { await a.close(); }
});

test('Pošta: příliš velká příloha z IMAP vrátí 413 TOO_LARGE se srozumitelnou hláškou, ne 502 (M2-P3)', async () => {
  const msg = mailMessage({ from: 'Rodina <rodina@example.org>', subject: 'Video z dovolené', text: 'Posíláme video.', messageId: '<v1@example.org>', attachments: [{ name: 'video.mp4', type: 'video/mp4', data: Buffer.alloc(64, 7) }] });
  const a = await postaApp({ INBOX: box(11, [{ uid: 1, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg }]) });
  try {
    assert.equal((await addImap(a.t)).status, 200);
    await a.t.post('/api/posta/nacist');
    const m = await until(async () => (await a.t.get('/api/posta/zpravy')).json.items.find(i => i.subject === 'Video z dovolené'), 8000);
    // server po stažení zprávy hlásí ve struktuře přílohu přes 35 MB (zpráva se mezitím na serveru změnila)
    msg.parts[1].body = { length: 40 * 1024 * 1024 };
    const r = await a.t.get(`/api/posta/zpravy/${m.id}/prilohy/0`);
    assert.equal(r.status, 413, r.text);
    assert.equal(r.json.code, 'TOO_LARGE');
    assert.match(r.json.error, /příliš velká/);
    assert.doesNotMatch(r.json.error, /Server poslal/);
  } finally { await a.close(); }
});
