// Opravy revize modulů (část B) – Výdaje: PDF výpis přes AI. Moduly Výdaje + Dokumenty + AI a falešný AI počítač
// (test/worker-sim.mjs). Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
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
  'Převedeno na další stranu',
  'Konečný zůstatek: 49 977,60 CZK',
].join('\n');

const row = (date, amount, counterName, extra = {}) => ({ date, amount, counterName, counterAccount: null, vs: null, ks: null, ss: null, message: null, ...extra });

const statementAi = (txns) => ({
  kind: 'vypis', title: 'Výpis z účtu – prosinec 2026', date: '2026-12-31', issuer: 'Banka Příklad a.s.', summary: 'Výpis z účtu za prosinec 2026.', health: null, invoice: null, validTo: null, deadlines: [],
  statement: { account: '19-2000145399/0800', currency: 'CZK', opening: 10000, closing: 49977.6, from: '2026-12-01', to: '2026-12-31', txns },
});

const GOOD = [
  row('2026-12-03', -812.4, 'Albert Hypermarket'),
  row('2026-12-05', 42000, 'Výplata Příklad s.r.o.', { vs: '1234' }),
  row('2026-12-10', -1210, 'Vodárny Příklad', { vs: '2026014501' }),
];

async function proposalOf(t, txns, label) {
  const a = await createTestApp({ modules: [dokumenty, ai, vydaje] });
  t.after(a.close);
  await a.setup();
  const sim = await connectWorkerSim(a, { ocr: async () => ({ pages: [{ n: 1, text: TEXT, source: 'ocr', conf: 0.95 }] }), llm: async () => JSON.stringify(statementAi(txns)) });
  t.after(sim.stop);
  const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: pdf(label), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'vypis.pdf' } });
  assert.equal(p.status, 200, p.text);
  const r = await a.post(`/api/vydaje/import/${p.json.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  const imp = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${r.json.importId}`)).json; return x.state !== 'ceka-ai' ? x : null; });
  assert.equal(imp.state, 'navrh', `import: ${imp.state} ${imp.error ?? ''}`);
  return { a, imp };
}

const pohyby = async a => (await a.get('/api/vydaje/pohyby')).json.items.map(x => [x.date, x.amount, x.counterName]).sort((x, y) => x[0].localeCompare(y[0]));

for (const [label, junk] of [
  ['bez data i částky, jen text („Převedeno na další stranu“)', row(null, null, 'Převedeno na další stranu')],
  ['jen s datem, bez částky (řádek konečného zůstatku)', row('2026-12-31', null, null, { message: 'Konečný zůstatek' })],
  ['jen s částkou, bez data (mezisoučet)', row(null, 40000, 'Mezisoučet')],
]) {
  test(`M3-V1: řádek, kterému AI datum nebo částku vůbec neuvedla (${label}), do návrhu nepatří; výpis jde uložit bez vymyšlených údajů`, async t => {
    const { a, imp } = await proposalOf(t, [...GOOD, junk], label);
    assert.deepEqual(imp.proposal.txns.map(x => x.counterName), ['Albert Hypermarket', 'Výplata Příklad s.r.o.', 'Vodárny Příklad']);
    assert.equal(imp.check.balance, true, JSON.stringify(imp.check));
    const saved = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.added, 3);
    assert.deepEqual(await pohyby(a), [['2026-12-03', -812.4, 'Albert Hypermarket'], ['2026-12-05', 42000, 'Výplata Příklad s.r.o.'], ['2026-12-10', -1210, 'Vodárny Příklad']]);
  });
}

test('M3-V1: pohyb, jehož datum AI přečetla, ale ukotvení ho vynulovalo, v návrhu zůstane i vedle řádku bez údajů', async t => {
  // 07.12. v textu není → ukotvení datum vynuluje a cestu statement.txns[1].date dá do unsure
  const misread = [GOOD[0], { ...GOOD[1], date: '2026-12-07' }, GOOD[2], row(null, null, 'Převedeno na další stranu')];
  const { a, imp } = await proposalOf(t, misread, 'nejisté datum');
  assert.equal(imp.proposal.txns.length, 3);
  assert.deepEqual([imp.proposal.txns[1].booked, imp.proposal.txns[1].unsureFields], [null, ['booked']]);
  assert.equal(imp.check.missing, 1);
  const bare = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' } });
  assert.equal(bare.status, 422);
  const txns = imp.proposal.txns.map(x => ({ booked: x.booked ?? '2026-12-05', amount: x.amount / 100, counterName: x.counterName, vs: x.vs }));
  const saved = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Běžný účet' }, txns });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.added, 3);
});
