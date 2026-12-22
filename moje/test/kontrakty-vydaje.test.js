// Kontrakty mezi moduly: PDF výpis z banky celou cestou se skutečnými moduly Výdaje + Dokumenty + AI
// a falešným AI počítačem (test/worker-sim.mjs). Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import dokumenty from '../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import { createTestApp } from './helpers.js';
import { connectWorkerSim } from './worker-sim.mjs';
import { until } from './fixtures/ai/moduly.mjs';

const pdf = text => Buffer.from(`%PDF-1.7\n% vymyšlený výpis\n${text}\n%%EOF\n`);

const TEXT = [
  'Banka Příklad a.s. – výpis z účtu 19-2000145399/0800',
  'Období: 01.12.2026 – 31.12.2026',
  'Počáteční zůstatek: 10 000,00 CZK',
  '03.12.2026 Albert Hypermarket -812,40',
  '05.12.2026 Výplata Příklad s.r.o. 42 000,00 VS 1234',
  '10.12.2026 Vodárny Příklad -1 210,00 VS 2026014501',
  'Konečný zůstatek: 49 977,60 CZK',
].join('\n');

const STATEMENT_AI = {
  kind: 'vypis', title: 'Výpis z účtu – prosinec 2026', date: '2026-12-31', issuer: 'Banka Příklad a.s.', summary: 'Výpis z účtu za prosinec 2026.', health: null, invoice: null, validTo: null, deadlines: [],
  statement: {
    account: '19-2000145399/0800', currency: 'CZK', opening: 10000, closing: 49977.6, from: '2026-12-01', to: '2026-12-31', txns: [
      { date: '2026-12-03', amount: -812.4, counterName: 'Albert Hypermarket', counterAccount: null, vs: null, ks: null, ss: null, message: null },
      { date: '2026-12-05', amount: 42000, counterName: 'Výplata Příklad s.r.o.', counterAccount: null, vs: '1234', ks: null, ss: null, message: null },
      { date: '2026-12-10', amount: -1210, counterName: 'Vodárny Příklad', counterAccount: null, vs: '2026014501', ks: null, ss: null, message: null },
    ],
  },
};

async function app(t, worker) {
  const a = await createTestApp({ modules: [dokumenty, ai, vydaje] });
  t.after(a.close);
  await a.setup();
  const sim = await connectWorkerSim(a, worker);
  t.after(sim.stop);
  a.preview = (buf, name) => a.request('POST', '/api/vydaje/import?comp=private', { body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } });
  return { a, sim, ctx: a.ctx };
}

const txnsOf = async a => (await a.get('/api/vydaje/pohyby')).json.items.map(x => [x.date, x.amount, x.counterName]).sort();

test('PDF výpis: Výdaje → Dokumenty → AI (OCR + doc.read se statement) → návrh → uložení s kontrolou zůstatků', async t => {
  const asked = [];
  const { a, ctx } = await app(t, {
    ocr: async () => ({ pages: [{ n: 1, text: TEXT, source: 'ocr', conf: 0.95 }] }),
    llm: async input => { asked.push(input); return JSON.stringify(STATEMENT_AI); },
  });
  const p = await a.preview(pdf('výpis prosinec'), 'vypis-prosinec.pdf');
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.type, 'pdf');
  const r = await a.post(`/api/vydaje/import/${p.json.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  const imp = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${r.json.importId}`)).json; return x.state !== 'ceka-ai' ? x : null; });
  const doc = ctx.col('documents').get(imp.docId);
  assert.equal(imp.state, 'navrh', `import: ${imp.state} ${imp.error ?? ''}`);
  assert.deepEqual([doc.kind, doc.source.type, doc.ai.status], ['vypis', 'vydaje', 'hotovo']);
  assert.match(asked[0].messages.at(-1).content, /bankovního výpisu/);
  assert.deepEqual(imp.proposal.txns.map(x => [x.booked, x.amount, x.vs]), [['2026-12-03', -81240, null], ['2026-12-05', 4200000, '1234'], ['2026-12-10', -121000, '2026014501']]);
  assert.deepEqual([imp.proposal.opening, imp.proposal.closing, imp.check.balance], [1000000, 4997760, true]);
  assert.equal((await a.get('/api/dokumenty/pocet')).json.navrh, 0, 'výpis se potvrzuje ve Výdajích, ne v Dokumentech');
  const ok = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.added, 3);
  assert.deepEqual(await txnsOf(a), [['2026-12-03', -812.4, 'Albert Hypermarket'], ['2026-12-05', 42000, 'Výplata Příklad s.r.o.'], ['2026-12-10', -1210, 'Vodárny Příklad']]);
});

test('PDF výpis: částku, kterou AI nepřečetla spolehlivě (ukotvení ji vynulovalo), návrh neztratí; doplní se z originálu (revize)', async t => {
  // model přečte 42 000,00 jako 24 000 → ai.js částku vynuluje a označí statement.txns[1].amount jako nejistou
  const misread = structuredClone(STATEMENT_AI);
  misread.statement.txns[1].amount = 24000;
  const { a } = await app(t, {
    ocr: async () => ({ pages: [{ n: 1, text: TEXT, source: 'ocr', conf: 0.95 }] }),
    llm: async () => JSON.stringify(misread),
  });
  const p = await a.preview(pdf('výpis prosinec 2'), 'vypis.pdf');
  const r = await a.post(`/api/vydaje/import/${p.json.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  const imp = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${r.json.importId}`)).json; return x.state !== 'ceka-ai' ? x : null; });
  assert.equal(imp.state, 'navrh', `import: ${imp.state} ${imp.error ?? ''}`);
  assert.equal(imp.proposal.txns.length, 3, 'pohyb s nejistou částkou zůstane v návrhu');
  assert.deepEqual([imp.proposal.txns[1].amount, imp.proposal.txns[1].unsureFields], [null, ['amount']]);
  assert.equal(imp.check.balance, null, 'bez částky nejde součet ověřit');
  assert.equal(imp.check.missing, 1);
  const bare = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' } });
  assert.equal(bare.status, 422);
  assert.match(bare.json.error ?? bare.json.message ?? bare.text, /Pohyb 2 nemá částku/);
  const txns = imp.proposal.txns.map(x => ({ booked: x.booked, amount: x.amount === null ? null : x.amount / 100, counterName: x.counterName, vs: x.vs }));
  const wrong = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns: txns.map((x, i) => (i === 1 ? { ...x, amount: 24000 } : x)) });
  assert.equal(wrong.json.code, 'BALANCE', 'špatně doplněná částka neprojde kontrolou zůstatků');
  const ok = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns: txns.map((x, i) => (i === 1 ? { ...x, amount: 42000 } : x)) });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(await txnsOf(a), [['2026-12-03', -812.4, 'Albert Hypermarket'], ['2026-12-05', 42000, 'Výplata Příklad s.r.o.'], ['2026-12-10', -1210, 'Vodárny Příklad']]);
});

test('PDF výpis, který už leží v Dokumentech bez druhu: Výdaje ho dostanou přečtený jako výpis (revize)', async t => {
  const asked = [];
  const { a, ctx } = await app(t, {
    ocr: async () => ({ pages: [{ n: 1, text: TEXT, source: 'ocr', conf: 0.95 }] }),
    llm: async input => {
      asked.push(input);
      const statement = /bankovního výpisu/.test(input.messages.at(-1).content);
      return JSON.stringify(statement ? STATEMENT_AI : { ...STATEMENT_AI, statement: undefined });
    },
  });
  const file = pdf('výpis prosinec 3');
  const up = (await a.upload(file, { comp: 'private', name: 'vypis.pdf' })).json;
  const d = await a.post('/api/dokumenty', { files: [{ blobId: up.blobId, name: 'vypis.pdf' }] });
  assert.equal(d.status, 200, d.text);
  const docId = d.json.items[0].id;
  await until(() => ctx.col('documents').get(docId)?.ai?.status === 'hotovo');
  assert.equal(ctx.col('documents').get(docId).kind, null);
  const p = await a.preview(file, 'vypis.pdf');
  const r = await a.post(`/api/vydaje/import/${p.json.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  const imp = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${r.json.importId}`)).json; return x.state !== 'ceka-ai' ? x : null; });
  assert.equal(imp.docId, docId, 'stejný soubor se v Dokumentech nezdvojí');
  assert.equal(imp.state, 'navrh', `import: ${imp.state} ${imp.error ?? ''}`);
  assert.equal(ctx.col('documents').get(docId).kind, 'vypis');
  assert.equal(imp.proposal.txns.length, 3);
});

/* ---------- ai.categorize: výsledek se zapíše i po zamčení a po restartu ---------- */

/** Vymyšlený výpis Fio s platbami kartou u neznámých obchodníků. */
const fioCards = rows => Buffer.from(['"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"',
  ...rows.map(([d, v, m]) => `"2900000001";"${d}";"-${v}";"CZK";"";"";"Nákup: ${m}, PRAHA, CZ, dne ${d}, částka  ${v}.00 CZK";"";"Karetní transakce"`)].join('\n'), 'utf8');
// názvy, které vestavěná pravidla nepoznají (zůstanou „ostatní“ a Výdaje se zeptají AI počítače)
const CARD_ROWS = [['05.12.2026', '120', 'ZLATY KLICEK'], ['06.12.2026', '89', 'ZLATY KLICEK'], ['07.12.2026', '450', 'MODRA LASTURA']];
const CATEGORIZE = input => {
  const keys = input.schema.properties.items.items.properties.key.enum;
  const text = input.messages.at(-1).content + input.messages.map(m => m.content).join('\n');
  const lines = Object.fromEntries(keys.map(k => [k, new RegExp(`${k}: ([^\\n]+)`).exec(text)?.[1] ?? '']));
  return JSON.stringify({ items: keys.map(k => ({ key: k, category: /KLICEK/.test(lines[k]) ? 'restaurace' : 'nakupy' })) });
};

async function importCards(a) {
  const p = await a.preview(fioCards(CARD_ROWS), 'fio.csv');
  assert.equal(p.status, 200, p.text);
  const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'Fio' } }] });
  assert.equal(s.status, 200, s.text);
}
const categories = async a => (await a.get('/api/vydaje/pohyby')).json.items.map(x => [x.merchant ?? x.counterName, x.category, x.by]).sort();

test('kategorie AI: výsledek, který dorazí do zamčené části, se po odemčení zapíše jako by:ai (revize)', async t => {
  let release, started;
  const gate = new Promise(r => { release = r; });
  const running = new Promise(r => { started = r; });
  const { a, ctx, sim } = await app(t, { llm: async input => { started(); await gate; return CATEGORIZE(input); } });
  await importCards(a);
  await running;
  assert.equal((await a.post('/api/lock', { full: false })).status, 200);
  release();
  const [done] = await sim.done(1);
  assert.equal(done.outcome, 'ok');
  assert.equal((await a.unlock()).status, 200);
  await until(async () => (await categories(a)).every(x => x[2] === 'ai'));
  const cats = await categories(a);
  assert.deepEqual(cats.map(x => [x[1], x[2]]), [['restaurace', 'ai'], ['restaurace', 'ai'], ['nakupy', 'ai']].sort());
  // dávka se maže až po zápisu kategorií: počkat na ni, ne číst hned (souběh)
  await until(() => ctx.col('aiTxnBatches').count() === 0);
  await new Promise(r => { setTimeout(r, 200); });
  assert.equal(sim.log.length, 1, 'po odemčení se úloha nepočítala znovu');
});

test('kategorie AI: úloha zahozená restartem se po odemčení zařadí znovu a výsledek se zapíše; ruční kategorie zůstane (revize)', async t => {
  const asked = [];
  const { a, ctx, sim } = await app(t, { llm: async input => { asked.push(input); return CATEGORIZE(input); } });
  await sim.stop(); // AI počítač je spárovaný, ale nic nebere: úloha čeká ve frontě
  await importCards(a);
  await until(() => ctx.jobs.status().waiting === 1);
  // mezitím uživatel jednu platbu zařadí sám
  const t1 = (await a.get('/api/vydaje/pohyby')).json.items.find(x => /LASTURA/.test(x.merchant ?? ''));
  const own = await a.post(`/api/vydaje/pohyby/${t1.id}`, { rev: t1.rev, category: 'domacnost' });
  assert.equal(own.status, 200, own.text);
  await a.restart();
  assert.equal((await a.unlock()).status, 200);
  await until(() => a.ctx.jobs.status().waiting === 1); // úloha je po restartu znovu ve frontě
  sim.start();
  await until(async () => (await categories(a)).filter(x => x[2] === 'ai').length === 2);
  assert.deepEqual((await categories(a)).filter(x => x[2] === 'ai').map(x => x[1]), ['restaurace', 'restaurace']);
  const cats = await categories(a);
  assert.deepEqual(cats.find(x => /LASTURA/.test(x[0])).slice(1), ['domacnost', 'uzivatel'], 'ruční zařazení AI nepřepíše');
  await until(() => a.ctx.col('aiTxnBatches').count() === 0);
  assert.equal(asked.length, 1);
  assert.ok(!JSON.stringify(asked[0]).includes('450'), 'částky AI počítač nedostane');
});

test('kategorie AI pro stovky plateb jednoho obchodníka: výsledek se zapíše jedním zápisem do deníku (převzetí)', async t => {
  const N = 300;
  let release;
  const gate = new Promise(r => { release = r; });
  const { a, ctx } = await app(t, { llm: async input => { await gate; return CATEGORIZE(input); } });
  const rows = Array.from({ length: N }, (_, i) => [`${String(1 + (i % 28)).padStart(2, '0')}.11.2026`, String(100 + i), 'ZLATY KLICEK']);
  const p = await a.preview(fioCards(rows), 'fio.csv');
  assert.equal(p.status, 200, p.text);
  assert.equal((await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'Fio' } }] })).status, 200);
  // od teď zapisuje do pohybů jen výsledek AI (práce po importu pohyby nemění)
  const original = fsp.open;
  let writes = 0;
  fsp.open = async (file, flags, ...rest) => {
    if (/[\\/]txns\.log$/.test(String(file)) && (flags === 'r+' || flags === 'wx+')) writes++;
    return original(file, flags, ...rest);
  };
  t.after(() => { fsp.open = original; });
  const t0 = performance.now();
  release();
  await until(async () => (await categories(a)).every(x => x[1] === 'restaurace' && x[2] === 'ai'));
  const ms = Math.round(performance.now() - t0);
  t.diagnostic(`kategorie AI pro ${N} pohybů: ${writes} zápisů do deníku, ${ms} ms`);
  assert.ok(writes <= 1, `zápisů do deníku: ${writes}`);
  await until(() => ctx.col('aiTxnBatches').count() === 0);
});
