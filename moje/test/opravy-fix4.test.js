// Opravy nálezů revize oprav fix3 (R4-REV4-1 a R4-REV4-2). Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../../finterm-terminal/hooks/moje/lib/ai/ground.js';

/* ---------- R4-REV4-1: částka a zůstatek výpisu s haléři pod 1000 nejsou rozpětí ---------- */

test('R4-REV4-1: dvojice „částka - zůstatek“ s haléři ukotví částku výpisu (druh money), nález ani doklad dál ne', () => {
  const M = [{ path: 'txns[].amount', kind: 'money' }];
  for (const [src, v] of [
    ['Albert 8,40 - 150,00', -8.4],
    ['Albert 8,40 - 150,00', 150],
    ['Kino 250,00 - 812,40', 812.4],
    ['Kino 250,00 – 812,40', -250],
    ['Lékárna Příklad 0,50 - 99,90', -0.5],
    // dřívější případy výpisu (R3-R3-1, R-R3) platí i pro druh money
    ['Albert Hypermarket 8,40 - 15 000,00', -8.4],
    ['Celkem 1 000 - 1 210', 1210],
    ['VS 2026 - 300,00', 300],
  ]) {
    const o = { txns: [{ amount: v }] };
    assert.deepEqual(G.ground(o, M, src, {}), [], `${src} (${v}) → ${G.withoutRanges(src, { money: true })}`);
    assert.equal(o.txns[0].amount, v);
  }
  // pro výpis zůstává rozpětím vše, co dvojicí částek s haléři není (mez bez haléřů, jedno desetinné místo, jednotka)
  for (const [src, v] of [['Odběr 1000 - 1210 kWh', 1210], ['Glukóza 6,1 mmol/l 3,9 - 5,6', 5.6], ['Kreatinin 85 umol/l (44 – 104)', 104], ['Albert 8,40 - 150', 150]]) {
    const o = { txns: [{ amount: v }] };
    assert.deepEqual(G.ground(o, M, src, {}), ['txns[0].amount'], src);
    assert.equal(o.txns[0].amount, null);
  }
  // nález s haléřovou mezí („TSH 0,27 - 4,20“) a částka dokladu ('value') se proti rozpětí dál neověří
  for (const [src, v] of [['TSH 1,8 mU/l 0,27 - 4,20', 4.2], ['Albert 8,40 - 150,00', 150]]) {
    const o = { labs: [{ value: v }] };
    assert.deepEqual(G.ground(o, [{ path: 'labs[].value', kind: 'value' }], src, {}), ['labs[0].value'], src);
  }
  assert.equal(G.withoutRanges('TSH 0,27 - 4,20').includes('4,20'), false);
  assert.equal(G.withoutRanges('Albert 8,40 - 150,00', { money: true }), 'Albert 8,40 - 150,00');
});

const pdf = text => Buffer.from(`%PDF-1.7\n% vymyšlený výpis\n${text}\n%%EOF\n`);
// Výpis bez řádku konečného zůstatku: konečný zůstatek je jen ve sloupci zůstatku posledního pohybu.
const VYPIS = [
  'Banka Příklad a.s. – výpis z účtu 19-2000145399/0800',
  'Období: 01.12.2026 – 31.12.2026',
  'Počáteční zůstatek: 158,40 CZK',
  '03.12.2026 Albert Hypermarket 8,40 - 150,00',
  '05.12.2026 Vratka Kino Příklad 250,00 - 400,00',
].join('\n');
const row = (date, amount, counterName) => ({ date, amount, counterName, counterAccount: null, vs: null, ks: null, ss: null, message: null });

test('R4-REV4-1: PDF výpis s řádky „částka - zůstatek“ pod 1000 dá návrh s částkami i konečným zůstatkem bez nejistých polí', async t => {
  const { default: ai } = await import('../../finterm-terminal/hooks/moje/lib/mod/ai.js');
  const { default: dokumenty } = await import('../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js');
  const { default: vydaje } = await import('../../finterm-terminal/hooks/moje/lib/mod/vydaje.js');
  const { createTestApp } = await import('./helpers.js');
  const { connectWorkerSim } = await import('./worker-sim.mjs');
  const { until } = await import('./fixtures/ai/moduly.mjs');
  const txns = [row('2026-12-03', -8.4, 'Albert Hypermarket'), row('2026-12-05', 250, 'Vratka Kino Příklad')];
  const read = {
    kind: 'vypis', title: 'Výpis z účtu – prosinec 2026', date: '2026-12-31', issuer: 'Banka Příklad a.s.', summary: 'Výpis z účtu.', health: null, invoice: null, validTo: null, deadlines: [],
    statement: { account: '19-2000145399/0800', currency: 'CZK', opening: 158.4, closing: 400, from: '2026-12-01', to: '2026-12-31', txns },
  };
  const a = await createTestApp({ modules: [dokumenty, ai, vydaje] });
  t.after(a.close);
  await a.setup();
  const sim = await connectWorkerSim(a, { ocr: async () => ({ pages: [{ n: 1, text: VYPIS, source: 'ocr', conf: 0.95 }] }), llm: async () => JSON.stringify(read) });
  t.after(sim.stop);
  const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: pdf('R4-REV4-1'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'vypis.pdf' } });
  assert.equal(p.status, 200, p.text);
  const r = await a.post(`/api/vydaje/import/${p.json.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  const imp = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${r.json.importId}`)).json; return x.state !== 'ceka-ai' ? x : null; });
  assert.equal(imp.state, 'navrh', `import: ${imp.state} ${imp.error ?? ''}`);
  assert.deepEqual(imp.proposal.unsure, []);
  assert.deepEqual([imp.proposal.opening, imp.proposal.closing], [15840, 40000]);
  assert.deepEqual(imp.proposal.txns.map(x => [x.booked, x.amount, x.counterName, x.unsureFields]),
    [['2026-12-03', -840, 'Albert Hypermarket', []], ['2026-12-05', 25000, 'Vratka Kino Příklad', []]]);
  const saved = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns: imp.proposal.txns.map(x => ({ booked: x.booked, amount: x.amount / 100, counterName: x.counterName })) });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.added, 2);
});

/* ---------- R4-REV4-2: přepis vynuluje textBy i u staršího záznamu s prázdným textem uživatele ---------- */

test('R4-REV4-2: starší záznam {text: "", textBy: "uzivatel"} (stav před opravou PUT) dostane přepis jako přepis AI (textBy null)', async t => {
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
  await until(async () => ((await app.get(`/api/poznamky/${n.id}`)).json.ai.status === 'bezi' ? true : null));
  // stav, jaký nechal starý PUT: textBy 'uzivatel' u prázdného textu (nový PUT ho už nevytvoří, proto přímo v úložišti)
  await app.ctx.col('notes').patch(n.id, { text: '', textBy: 'uzivatel' });
  const before = (await app.get(`/api/poznamky/${n.id}`)).json;
  assert.deepEqual([before.text, before.textBy], ['', 'uzivatel']);
  release();
  const done = await until(async () => { const x = (await app.get(`/api/poznamky/${n.id}`)).json; return x.text ? x : null; });
  assert.deepEqual([done.text, done.textBy], ['Přepis z nahrávky.', null]);
});
