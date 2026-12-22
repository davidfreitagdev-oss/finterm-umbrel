// Dokumenty: nahrání bez zdvojení, čtení přes AI počítač (OCR → rozbor po úsecích → návrh s ukotvením),
// potvrzení a rozeslání podle druhu, přidání do zavřené části, sloučení fotek stran, koš a úpravy.
import test from 'node:test';
import assert from 'node:assert/strict';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import dokumenty from '../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import { createTestApp } from './helpers.js';
import { connectWorkerSim } from './worker-sim.mjs';
import { apiStub, taskOf, materialOf, until } from './fixtures/ai/moduly.mjs';

const pdf = text => Buffer.from(`%PDF-1.7\n% vymyšlený doklad\n${text}\n%%EOF\n`);
const jpg = n => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, n)]);

const INVOICE_TEXT = 'FAKTURA – daňový doklad č. 2026/0145\nDodavatel: Vodárny Příklad, IČO 12345678\nDatum vystavení: 1. 12. 2026\nDatum splatnosti: 14. 1. 2027\nK úhradě: 4 840,00 Kč\nÚčet: 19-2000145399/0800\nVariabilní symbol: 2026014501\nVodné a stočné za 3. čtvrtletí.';
const INVOICE_AI = {
  kind: 'faktura', title: 'Faktura za vodné', date: '2026-12-01', issuer: 'Vodárny Příklad', summary: 'Faktura za vodné a stočné na 4 840,00 Kč.', health: null,
  invoice: { vendor: 'Vodárny Příklad', ico: '12345678', amount: 4840, currency: 'CZK', issued: '2026-12-01', due: '2027-01-14', vs: '9999999999', account: '19-2000145399/0800' },
  validTo: null, deadlines: [{ date: '2027-01-14', text: 'Splatnost faktury' }],
};

async function app(t, { stub = {}, worker } = {}) {
  const calls = [];
  const a = await createTestApp({ modules: [apiStub(calls, stub), dokumenty, ai] });
  t.after(a.close);
  await a.setup();
  const sim = worker ? await connectWorkerSim(a, worker) : null;
  if (sim) t.after(sim.stop);
  return { a, sim, ctx: a.ctx, calls };
}

async function upload(a, buf, name) {
  const r = await a.upload(buf, { comp: 'private', name });
  assert.equal(r.status, 200, r.text);
  return r.json;
}

async function addDoc(a, buf, name, extra = {}) {
  const f = await upload(a, buf, name);
  const r = await a.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }], read: false, ...extra });
  assert.equal(r.status, 200, r.text);
  return r.json.items[0];
}

test('nahrání: víc souborů najednou, stejný obsah se nezdvojí, název podle souboru', async t => {
  const { a } = await app(t);
  const f1 = await upload(a, pdf('první'), 'Smlouva_o_nájmu.pdf');
  const f2 = await upload(a, jpg(1), 'IMG_0001.jpg');
  const r = await a.post('/api/dokumenty', { files: [{ blobId: f1.blobId, name: f1.name }, { blobId: f2.blobId, name: f2.name }], tags: ['domácnost'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.items.length, 2);
  assert.equal(r.json.aiEnabled, false);
  assert.ok(r.json.items.every(i => /^d[0-9a-f]{31}$/.test(i.id) && i.duplicate === false));
  assert.equal(r.json.items[0].title, 'Smlouva o nájmu');

  const again = await upload(a, pdf('první'), 'jiny-nazev.pdf');
  const dup = (await a.post('/api/dokumenty', { files: [{ blobId: again.blobId, name: again.name }] })).json.items[0];
  assert.deepEqual([dup.id, dup.duplicate], [r.json.items[0].id, true]);

  const list = (await a.get('/api/dokumenty')).json;
  assert.equal(list.length, 2);
  const doc = (await a.get(`/api/dokumenty/${r.json.items[0].id}`)).json;
  assert.deepEqual([doc.mime, doc.tags, doc.state, doc.textState, doc.ai.status], ['application/pdf', ['domácnost'], 'navrh', 'zadny', 'vypnuto']);
  assert.equal((await a.post('/api/dokumenty', { files: [{ blobId: 'a'.repeat(32) }] })).status, 422);
  assert.equal((await a.post('/api/dokumenty', { files: [], extra: 1 })).status, 422);
  const opsBlob = (await a.upload(pdf('ops'), { comp: 'ops', name: 'x.pdf' })).json;
  assert.equal((await a.post('/api/dokumenty', { files: [{ blobId: opsBlob.blobId }] })).status, 422, 'soubor z části ops do dokumentů nepatří');
});

test('čtení: OCR → text → návrh AI; neověřený VS zmizí; K potvrzení, Dnes i hledání', async t => {
  const asked = [];
  const { a, ctx, sim } = await app(t, {
    worker: {
      ocr: async (input, bytes) => { asked.push(['ocr', input, bytes.length]); return { pages: [{ n: 1, text: INVOICE_TEXT, source: 'ocr', conf: 0.93 }], truncated: false }; },
      llm: async input => { asked.push(['llm', input]); return JSON.stringify(INVOICE_AI); },
    },
  });
  const f = await upload(a, pdf('sken faktury'), 'faktura.pdf');
  const r = (await a.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }] })).json;
  const id = r.items[0].id;
  await sim.done(2);
  const doc = await until(async () => { const d = (await a.get(`/api/dokumenty/${id}`)).json; return d.ai.status === 'hotovo' ? d : null; });
  assert.deepEqual(asked[0][1], { mime: 'application/pdf', langs: 'ces+eng', maxPages: 50 });
  assert.equal(taskOf(asked[1][1]), 'doc');
  assert.ok(materialOf(asked[1][1]).text.startsWith('[Strana 1]\nFAKTURA'));
  assert.equal(doc.textState, 'hotovo');
  assert.equal(doc.state, 'navrh', 'návrh čeká na potvrzení');
  assert.equal(doc.title, 'faktura', 'název dokumentu se do potvrzení nemění');
  assert.equal(doc.ai.data.invoice.vs, null);
  assert.equal(doc.ai.data.invoice.account, '19-2000145399/0800');
  assert.deepEqual(doc.ai.unsure, ['invoice.vs']);
  const text = (await a.get(`/api/dokumenty/${id}/text`)).json;
  assert.equal(text.pages[0].text, INVOICE_TEXT);
  assert.deepEqual((await a.get('/api/dokumenty/pocet')).json, { navrh: 1, ceka: 0, chyba: 0 });
  const dnes = (await a.get('/api/dnes')).json.items.find(i => i.id === `dokument:${id}`);
  assert.equal(dnes.link, `#/dokumenty/potvrdit/${id}`);
  assert.match(dnes.title, /^Zkontrolujte návrh AI: Faktura za vodné$/);
  const found = await until(async () => (await a.get(`/api/hledat?q=${encodeURIComponent('stočné')}`)).json.items.find(i => i.link === `#/dokumenty/vse/${id}`));
  assert.equal(found.kind, 'dokument');
  assert.equal(ctx.api.dokumenty.text(id), INVOICE_TEXT);
});

test('dlouhý dokument: dva úseky, dvě volání, jeden sloučený návrh', async t => {
  const fill = 'Výplňový text zprávy. '.repeat(700);
  const asked = [];
  const reply = part => ({
    kind: 'zdravotni', title: 'Výsledky krevních testů', date: part === 1 ? '2026-11-03' : null, issuer: 'Laboratoř Příklad', summary: part === 1 ? 'Výsledky odběru.' : 'Pokračování výsledků.', invoice: null, validTo: null, deadlines: [],
    health: { visitDate: null, doctor: null, facility: null, specialty: null, diagnoses: [], meds: [], recommendations: [], followUp: null, labs: [part === 1 ? { name: 'Glukóza', value: 6.1, valueText: null, unit: 'mmol/l', lo: 3.9, hi: 5.6, refText: '3,9–5,6', flag: 'H' } : { name: 'Cholesterol', value: 5.2, valueText: null, unit: 'mmol/l', lo: null, hi: 5, refText: '< 5,0', flag: null }] },
  });
  const { a, sim } = await app(t, {
    worker: {
      ocr: async () => ({ pages: [{ n: 1, text: `Laboratoř Příklad, odběr 3. 11. 2026\nGlukóza 6,1 mmol/l (3,9–5,6)\n${fill}`, source: 'ocr', conf: 0.9 }, { n: 2, text: `Cholesterol 5,2 mmol/l (< 5,0)\n${fill}`, source: 'ocr', conf: 0.9 }] }),
      llm: async input => { asked.push(input); return JSON.stringify(reply(/část 1 z 2/.test(input.messages.at(-1).content) ? 1 : 2)); },
    },
  });
  const id = (await addDoc(a, pdf('dlouhá zpráva'), 'vysledky.pdf')).id;
  await a.post(`/api/dokumenty/${id}/precist`, {});
  await sim.done(3);
  const doc = await until(async () => { const d = (await a.get(`/api/dokumenty/${id}`)).json; return d.ai.status === 'hotovo' ? d : null; });
  assert.equal(asked.length, 2);
  assert.ok(asked.every(x => materialOf(x).text.length <= 24_500));
  assert.deepEqual(doc.ai.data.health.labs.map(l => [l.name, l.value, l.lo, l.hi]), [['Glukóza', 6.1, 3.9, 5.6], ['Cholesterol', 5.2, null, 5]], 'meze z rozpětí „3,9–5,6“ zůstanou');
  assert.ok(!doc.ai.unsure.some(u => /\.(lo|hi)$/.test(u)), doc.ai.unsure.join());
  assert.equal(doc.ai.data.date, '2026-11-03');
  assert.equal(doc.ai.data.summary, 'Výsledky odběru. Pokračování výsledků.');
  assert.equal(doc.ai.parts, null);
});

test('textový soubor bez AI počítače: text se přečte na serveru, návrh nevznikne, hledání funguje', async t => {
  const { a, ctx } = await app(t);
  const f = await upload(a, Buffer.from('Pojistná smlouva č. 123456\nPojištění domácnosti platí do 31. 12. 2027.\n'), 'pojistka.txt');
  const id = (await a.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }] })).json.items[0].id;
  const doc = await until(async () => { const d = (await a.get(`/api/dokumenty/${id}`)).json; return d.textState === 'hotovo' ? d : null; });
  assert.equal(doc.ai.status, 'vypnuto');
  assert.equal(doc.aiEnabled, false);
  assert.match((await a.get(`/api/dokumenty/${id}/text`)).json.pages[0].text, /Pojištění domácnosti/);
  assert.ok((await until(async () => (await a.get(`/api/hledat?q=${encodeURIComponent('domácnosti')}`)).json.items.length)) >= 1);
  const again = await a.post(`/api/dokumenty/${id}/precist`, {});
  assert.equal(again.status, 409);
  assert.match(again.json.error, /AI počítač není připojený/);
  assert.equal(ctx.jobs.status().waiting, 0);
});

test('potvrzení zdravotní zprávy: zdravi.applyReport, termíny s obecným názvem, opakované potvrzení přepíše', async t => {
  const { a, calls } = await app(t);
  const id = (await addDoc(a, pdf('zpráva'), 'Zprava_kardiologie.pdf')).id;
  const data = {
    title: 'Kardiologie – kontrola', kind: 'zdravotni', date: '2026-11-03', issuer: 'Poliklinika Vymyšlená', summary: 'Kontrola.', validTo: '2027-11-03',
    health: { visitDate: '2026-11-03', doctor: 'MUDr. Jana Ukázková', facility: null, specialty: 'kardiologie', diagnoses: [{ code: 'I10', name: 'Hypertenze' }], meds: [], labs: [], recommendations: [], followUp: { date: '2027-05-03', text: 'kontrola' } },
    deadlines: [{ date: '2027-05-03', text: 'Kontrola u kardiologa' }],
  };
  const r = await a.post(`/api/dokumenty/${id}/potvrdit`, { data });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.skipped, []);
  assert.equal(r.json.doc.state, 'potvrzeno');
  assert.equal(r.json.doc.title, 'Kardiologie – kontrola');
  const [name, docId, report] = calls.find(c => c[0] === 'zdravi.applyReport');
  assert.equal(name, 'zdravi.applyReport');
  assert.equal(docId, id);
  assert.equal(report.doctor, 'MUDr. Jana Ukázková');
  assert.deepEqual(report.diagnoses, [{ code: 'I10', name: 'Hypertenze' }]);
  const terms = calls.filter(c => c[0] === 'terminy.upsert').map(c => c[1]);
  assert.deepEqual(terms.map(x => [x.sourceKey, x.title, x.date, x.kind]), [[`doklad:${id}`, 'Končí platnost dokumentu', '2027-11-03', 'zdravi'], [`doklad:${id}:1`, 'Lhůta z dokumentu', '2027-05-03', 'zdravi']]);
  assert.ok(terms.every(x => !/kardio|Hypertenze|Ukázková/i.test(`${x.title} ${x.neutral}`)), 'do termínů (část ops) nejde obsah zdravotní zprávy');
  assert.ok(terms.every(x => x.link === `#/dokumenty/vse/${id}`));

  calls.length = 0;
  const doc = (await a.get(`/api/dokumenty/${id}`)).json;
  assert.deepEqual(doc.deadlineKeys, [`doklad:${id}`, `doklad:${id}:1`]);
  await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { ...data, validTo: null, deadlines: [] } });
  assert.deepEqual(calls.filter(c => c[0] === 'terminy.remove').map(c => c[1]), [`doklad:${id}`, `doklad:${id}:1`]);
  assert.equal((await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { ...data, nebezpecne: true } })).status, 422);
  assert.equal((await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { ...data, title: '' } })).status, 422);
});

test('potvrzení faktury → ucty.propose jako potvrzená; účtenka nabídne majetek a propojí obě strany', async t => {
  const { a, ctx, calls } = await app(t);
  const id = (await addDoc(a, pdf('faktura'), 'faktura.pdf')).id;
  const inv = { vendor: 'Vodárny Příklad', ico: '12345678', amount: 4840, currency: 'CZK', issued: '2026-12-01', due: '2027-01-14', vs: '2026014501', account: '19-2000145399/0800' };
  const r = (await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { title: 'Faktura za vodné', kind: 'faktura', date: '2026-12-01', issuer: 'Vodárny Příklad', invoice: inv } })).json;
  assert.equal(r.offerAsset, false);
  const bill = calls.find(c => c[0] === 'ucty.propose')[1];
  assert.deepEqual({ ...bill, source: undefined }, { ...inv, source: undefined, docId: id, mailId: null, warnings: [], confirmed: true });
  assert.deepEqual(bill.source, { type: 'dokument', ref: id });

  const rid = (await addDoc(a, jpg(7), 'uctenka.jpg')).id;
  const asset = await ctx.col('assets').put({ name: 'Pračka Ukázka', kind: 'spotrebic', docIds: [] });
  const c = (await a.post(`/api/dokumenty/${rid}/potvrdit`, { data: { title: 'Účtenka za pračku', kind: 'uctenka', date: '2026-12-10', issuer: 'Elektro Příklad' } })).json;
  assert.equal(c.offerAsset, true);
  const assets = (await a.get('/api/dokumenty/majetek')).json;
  assert.deepEqual(assets, { available: true, items: [{ id: asset.id, name: 'Pračka Ukázka', kind: 'spotrebic' }] });
  const linked = await a.post(`/api/dokumenty/${rid}/majetek`, { assetId: asset.id });
  assert.equal(linked.status, 200, linked.text);
  assert.deepEqual(ctx.col('assets').get(asset.id).docIds, [rid]);
  assert.deepEqual((await a.get(`/api/dokumenty/${rid}`)).json.links, [{ col: 'assets', id: asset.id }]);
  assert.equal((await a.post(`/api/dokumenty/${rid}/majetek`, { assetId: 'neni' })).status, 404);
});

test('chybějící moduly: údaje zůstanou v dokumentu a odpověď řekne, kam nedošly', async t => {
  const { a } = await app(t, { stub: { assets: false, zdravi: false, ucty: false, terminy: false } });
  const id = (await addDoc(a, pdf('x'), 'x.pdf')).id;
  const r = (await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { title: 'Zpráva', kind: 'zdravotni', validTo: '2027-01-01', health: { visitDate: '2026-11-03', doctor: 'MUDr. Příklad' } } })).json;
  assert.deepEqual(r.skipped.sort(), ['terminy', 'zdravi']);
  assert.equal(r.doc.state, 'potvrzeno');
  assert.equal(r.doc.validTo, '2027-01-01');
  assert.deepEqual((await a.get('/api/dokumenty/majetek')).json, { available: false, items: [] });
});

test('přidání z jiného modulu do zavřené části: zapečetí se a po odemčení vznikne dokument se stálým ID', async t => {
  const { a, ctx } = await app(t);
  await a.post('/api/lock', { full: false });
  assert.equal(ctx.vault.info().private, 'closed');
  const buf = pdf('příloha e-mailu');
  const r = await ctx.api.dokumenty.add({ buffer: buf, name: 'faktura-2026-0145.pdf', kind: 'faktura', source: { type: 'mail', ref: 'm1' }, read: false });
  assert.equal(r.pending, true);
  assert.match(r.id, /^d[0-9a-f]{31}$/);
  await ctx.api.dokumenty.link(r.id, { col: 'mails', id: 'm1' });
  await assert.rejects(async () => ctx.api.dokumenty.text(r.id), e => e.code === 'LOCKED');
  assert.equal((await a.unlock()).status, 200);
  const doc = await until(() => { const d = ctx.col('documents').get(r.id); return d?.links?.length ? d : null; });
  assert.deepEqual([doc.kind, doc.source, doc.title, doc.links], ['faktura', { type: 'mail', ref: 'm1' }, 'faktura-2026-0145', [{ col: 'mails', id: 'm1' }]]);
  assert.equal(ctx.col('docInbox').count(), 0, 'schránka je po zpracování prázdná');
  const again = await ctx.api.dokumenty.add({ buffer: buf, name: 'znovu.pdf' });
  assert.deepEqual(again, { id: r.id, duplicate: true, kind: 'faktura' });
  assert.equal(ctx.col('documents').count(), 1);
});

test('sloučení fotek: strany v pořadí, staré ID vede na sloučený dokument, znovu nahraná strana se nezdvojí', async t => {
  const { a } = await app(t);
  const p1 = await addDoc(a, jpg(1), 'strana1.jpg');
  const p2 = await addDoc(a, jpg(2), 'strana2.jpg');
  const p3 = await addDoc(a, jpg(3), 'strana3.jpg');
  const txt = await addDoc(a, Buffer.from('jen text\nřádek\n'), 'pozn.txt');
  assert.equal((await a.post('/api/dokumenty/sloucit', { ids: [p1.id, txt.id] })).status, 422, 'text se slučovat nedá');
  const m = await a.post('/api/dokumenty/sloucit', { ids: [p1.id, p3.id, p2.id] });
  assert.equal(m.status, 200, m.text);
  assert.equal(m.json.pages, 3);
  const main = (await a.get(`/api/dokumenty/${p2.id}`)).json;
  assert.equal(main.id, p1.id, 'původní ID strany vede na sloučený dokument');
  assert.equal(main.parts.length, 3);
  assert.equal((await a.get('/api/dokumenty')).json.length, 2);
  const again = await upload(a, jpg(3), 'zase3.jpg');
  const dup = (await a.post('/api/dokumenty', { files: [{ blobId: again.blobId }] })).json.items[0];
  assert.deepEqual([dup.id, dup.duplicate], [p1.id, true]);
  const order = [main.parts[2], main.parts[0], main.parts[1]];
  const re = await a.post(`/api/dokumenty/${p1.id}/strany`, { order });
  assert.equal(re.status, 200, re.text);
  assert.deepEqual((await a.get(`/api/dokumenty/${p1.id}`)).json.parts, order);
  assert.equal((await a.post(`/api/dokumenty/${p1.id}/strany`, { order: order.slice(1) })).status, 422);
});

test('koš: smazání a obnovení bez hesla, trvalé smazání jen s heslem', async t => {
  const { a, calls } = await app(t);
  const id = (await addDoc(a, pdf('koš'), 'kos.pdf')).id;
  await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { title: 'Doklad', kind: 'doklad', validTo: '2030-01-01' } });
  assert.equal((await a.del(`/api/dokumenty/${id}`)).status, 200);
  assert.ok(calls.some(c => c[0] === 'terminy.remove' && c[1] === `doklad:${id}`), 'termín smazaného dokumentu zmizí');
  assert.equal((await a.get('/api/dokumenty')).json.length, 0);
  assert.equal((await a.get('/api/dokumenty?smazane=1')).json.length, 1);
  assert.equal((await a.post(`/api/dokumenty/${id}/obnovit`, {})).status, 200);
  assert.ok(calls.filter(c => c[0] === 'terminy.upsert' && c[1].sourceKey === `doklad:${id}`).length === 2, 'po obnovení se termín vrátí');
  await a.del(`/api/dokumenty/${id}`);
  assert.equal((await a.del(`/api/dokumenty/${id}/natrvalo`)).json.code, 'SUDO');
  await a.sudo();
  assert.equal((await a.del(`/api/dokumenty/${id}/natrvalo`)).status, 200);
  assert.equal((await a.get(`/api/dokumenty/${id}`)).status, 404);
});

test('úprava: ručně zadaná platnost vytvoří termín, vstup hlídá schéma a verze', async t => {
  const { a, calls } = await app(t);
  const id = (await addDoc(a, pdf('op'), 'op.pdf')).id;
  const doc = (await a.get(`/api/dokumenty/${id}`)).json;
  const r = await a.put(`/api/dokumenty/${id}`, { rev: doc.rev, title: 'Občanský průkaz', kind: 'doklad', validTo: '2031-04-30', tags: ['doklady'] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.state, 'potvrzeno');
  assert.deepEqual(r.json.deadlineKeys, [`doklad:${id}`]);
  const t1 = calls.find(c => c[0] === 'terminy.upsert')[1];
  assert.deepEqual([t1.title, t1.date, t1.kind], ['Končí platnost dokladu', '2031-04-30', 'doklad']);
  assert.equal((await a.put(`/api/dokumenty/${id}`, { rev: doc.rev, title: 'Starší verze' })).status, 409);
  assert.equal((await a.put(`/api/dokumenty/${id}`, { rev: r.json.rev, title: 'X', ai: { status: 'hotovo' } })).status, 422);
  assert.equal((await a.put(`/api/dokumenty/${id}`, { rev: r.json.rev, title: 'X', kind: 'neznamy' })).status, 422);
});

test('zamčení uprostřed čtení: výsledek OCR se zapečetí, po odemčení čtení pokračuje rozborem', async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  let started;
  const running = new Promise(r => { started = r; });
  const { a, ctx, sim } = await app(t, {
    worker: {
      ocr: async () => { started(); await gate; return { pages: [{ n: 1, text: INVOICE_TEXT, source: 'ocr', conf: 0.9 }] }; },
      llm: async () => JSON.stringify(INVOICE_AI),
    },
  });
  const id = (await addDoc(a, pdf('zamčení'), 'faktura.pdf')).id;
  await a.post(`/api/dokumenty/${id}/precist`, {});
  await running;
  await a.post('/api/lock', { full: false });
  release();
  await sim.done(1);
  assert.equal((await a.unlock()).status, 200);
  await sim.done(2);
  const doc = await until(() => { const d = ctx.col('documents').get(id); return d?.ai?.status === 'hotovo' ? d : null; });
  assert.equal(doc.textState, 'hotovo');
  assert.equal(doc.ai.data.title, 'Faktura za vodné');
  assert.deepEqual(sim.log.map(x => x.kind), ['ocr', 'llm'], 'OCR se po odemčení neopakovalo');
});

test('nepodporovaný soubor: čtení se odmítne s vysvětlením a dokument zůstane', async t => {
  const { a, ctx } = await app(t, { worker: { llm: async () => '{}' } });
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(50)]);
  const id = (await addDoc(a, zip, 'archiv.zip')).id;
  const r = await a.post(`/api/dokumenty/${id}/precist`, {});
  assert.equal(r.status, 422);
  assert.match(r.json.error, /neumí přečíst/);
  assert.equal(ctx.col('documents').get(id).ai.status, 'chyba');
  assert.equal(ctx.jobs.status().waiting, 0);
});

test('bankovní výpis z Výdajů: pohyby do ai.data.statement s ukotvením, mezi návrhy k potvrzení se neukáže', async t => {
  const text = 'Výpis z účtu 19-2000145399/0800, období 1. 12. 2026 – 31. 12. 2026\nPočáteční zůstatek 10 000,00 Kč\n03. 12. 2026 Albert Hypermarket -812,40\n05. 12. 2026 Výplata Příklad s.r.o. 42 000,00 VS 1234\nKonečný zůstatek 51 187,60 Kč';
  const asked = [];
  const out = {
    kind: 'vypis', title: 'Výpis z účtu – prosinec 2026', date: '2026-12-31', issuer: 'Banka Příklad', summary: 'Výpis za prosinec.', health: null, invoice: null, validTo: null, deadlines: [],
    statement: { account: '19-2000145399/0800', currency: 'czk', opening: 10000, closing: 51187.6, from: '2026-12-01', to: '2026-12-31', txns: [
      { date: '2026-12-03', amount: -812.4, counterName: 'Albert Hypermarket', counterAccount: null, vs: null, ks: null, ss: null, message: null },
      { date: '2026-12-05', amount: 24000, counterName: 'Výplata Příklad s.r.o.', counterAccount: null, vs: 'VS 1234', ks: null, ss: null, message: null },
    ] },
  };
  const { a, ctx, sim } = await app(t, { worker: { ocr: async () => ({ pages: [{ n: 1, text, source: 'text', conf: null }] }), llm: async input => { asked.push(input); return JSON.stringify(out); } } });
  const r = await ctx.api.dokumenty.add({ buffer: pdf('výpis'), name: 'vypis-prosinec.pdf', title: 'Bankovní výpis', kind: 'vypis', source: { type: 'vydaje', ref: 'imp1' }, read: false });
  await ctx.api.ai.readDocument(r.id);
  await sim.done(2);
  const doc = await until(() => { const d = ctx.col('documents').get(r.id); return d.ai.status === 'hotovo' ? d : null; });
  assert.match(asked[0].messages.at(-1).content, /bankovního výpisu/);
  const st = doc.ai.data.statement;
  assert.deepEqual([st.account, st.currency, st.opening, st.closing], ['19-2000145399/0800', 'CZK', 10000, 51187.6]);
  assert.deepEqual(st.txns.map(x => [x.date, x.amount, x.vs]), [['2026-12-03', -812.4, null], ['2026-12-05', null, '1234']]);
  assert.ok(doc.ai.unsure.includes('statement.txns[1].amount'), 'vymyšlená částka zmizí a je nejistá');
  assert.deepEqual((await a.get('/api/dokumenty/pocet')).json.navrh, 0);
});

// ───────────── nálezy revize ─────────────

test('potvrzení zdravotní zprávy: Zdraví propojí dokument přes dokumenty.link a nic se nezasekne (revize)', async t => {
  const { a, ctx, calls } = await app(t);
  const id = (await addDoc(a, pdf('zpráva'), 'zprava.pdf')).id;
  const data = { title: 'Kardiologie', kind: 'zdravotni', date: '2026-11-03', health: { visitDate: '2026-11-03', doctor: 'MUDr. Jana Ukázková' } };
  const r = await a.post(`/api/dokumenty/${id}/potvrdit`, { data }, { timeout: 4000 });
  assert.equal(r.status, 200, r.text);
  assert.ok(calls.some(c => c[0] === 'zdravi.applyReport'));
  const doc = ctx.col('documents').get(id);
  assert.deepEqual([doc.state, doc.links], ['potvrzeno', [{ col: 'healthEvents', id: `doc-${id}` }]]);
  const e = await a.put(`/api/dokumenty/${id}`, { rev: doc.rev, title: 'Kardiologie – kontrola' }, { timeout: 4000 });
  assert.equal(e.status, 200, e.text);
  // schránka pro zavřenou část se dál zpracovává
  await a.post('/api/lock', { full: false });
  const other = await ctx.api.dokumenty.add({ buffer: pdf('jiná příloha'), name: 'jina.pdf', source: { type: 'mail', ref: 'm2' }, read: false });
  await ctx.api.dokumenty.link(id, { col: 'mails', id: 'm1' });
  assert.equal((await a.unlock()).status, 200);
  await until(() => ctx.col('documents').get(other.id) && ctx.col('docInbox').count() === 0, 5000);
  assert.ok(ctx.col('documents').get(id).links.some(l => l.col === 'mails' && l.id === 'm1'));
});

test('Přečíst znovu u potvrzeného nebo ručně upraveného dokumentu: nový návrh jde zkontrolovat (revize)', async t => {
  const TEXT = 'Pojistná smlouva č. 123456\nPojištění domácnosti platí do 31. 12. 2027.';
  const OUT = { kind: 'pojistka', title: 'Pojistka domácnosti', date: null, issuer: null, summary: 'Pojištění domácnosti.', health: null, invoice: null, validTo: '2027-12-31', deadlines: [] };
  let release;
  const gate = new Promise(r => { release = r; });
  const { a, sim } = await app(t, { worker: { ocr: async () => { await gate; return { pages: [{ n: 1, text: TEXT, source: 'ocr', conf: 0.9 }] }; }, llm: async () => JSON.stringify(OUT) } });
  const id = (await addDoc(a, pdf('sken'), 'sken.pdf')).id;
  const d0 = (await a.get(`/api/dokumenty/${id}`)).json;
  const e = await a.put(`/api/dokumenty/${id}`, { rev: d0.rev, title: 'Pojistka' });
  assert.equal(e.json.state, 'potvrzeno', 'ruční úprava bez návrhu dokument potvrdí');
  const r = await a.post(`/api/dokumenty/${id}/precist`, {});
  assert.deepEqual([r.status, r.json.status, r.json.doc.state], [200, 'ceka', 'navrh']);
  // AI počítač si úlohu vzal (zapůjčení): dokument se čte ('bezi') a úprava ho pořád nechá návrhem
  const d1 = await until(async () => { const d = (await a.get(`/api/dokumenty/${id}`)).json; return d.ai.status === 'bezi' ? d : null; });
  const e2 = await a.put(`/api/dokumenty/${id}`, { rev: d1.rev, title: 'Pojistka domácnosti' });
  assert.equal(e2.json.state, 'navrh', 'úprava během čtení návrh nezahodí');
  release();
  await sim.done(2);
  await until(async () => (await a.get(`/api/dokumenty/${id}`)).json.ai.status === 'hotovo');
  assert.equal((await a.get('/api/dokumenty/pocet')).json.navrh, 1);
  assert.ok((await a.get('/api/dnes')).json.items.some(i => i.id === `dokument:${id}`));
});

test('fotky WebP a GIF: AI počítač je dostane ke čtení (revize)', async t => {
  const seen = [];
  const OUT = { kind: 'uctenka', title: 'Účtenka', date: null, issuer: null, summary: 'Účtenka.', health: null, invoice: null, validTo: null, deadlines: [] };
  const { a, sim } = await app(t, { worker: { ocr: async (input, bytes) => { seen.push(bytes.subarray(0, 4).toString('latin1')); return { pages: [{ n: 1, text: 'Účtenka Elektro Příklad', source: 'ocr', conf: 0.9 }] }; }, llm: async () => JSON.stringify(OUT) } });
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x40, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(80, 3)]);
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(80, 4)]);
  for (const [buf, name] of [[webp, 'foto.webp'], [gif, 'sken.gif']]) {
    const id = (await addDoc(a, buf, name)).id;
    const r = await a.post(`/api/dokumenty/${id}/precist`, {});
    assert.deepEqual([r.status, r.json.status], [200, 'ceka'], r.text);
  }
  await sim.done(4);
  assert.deepEqual(seen.sort(), ['GIF8', 'RIFF']);
});

test('koš po 30 dnech: s dokumentem zmizí i přečtený text, osiřelý text se uklidí po odemčení (revize)', async t => {
  const { a, ctx } = await app(t);
  const f = await upload(a, Buffer.from('Lékařská zpráva: Jan Příklad, vymyšlená diagnóza\n'), 'zprava.txt');
  const id = (await a.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }] })).json.items[0].id;
  await until(() => ctx.col('docTexts').get(id));
  assert.equal((await a.del(`/api/dokumenty/${id}`)).status, 200);
  assert.ok(ctx.col('docTexts').get(id), 'v koši text zůstává kvůli obnovení');
  a.clock.tick(31 * 86400_000);
  assert.equal(await a.app.store.purgeExpired(), 1);
  await until(() => !ctx.col('docTexts').get(id), 5000);
  await a.restart();
  await a.unlock();
  assert.equal(a.ctx.col('docTexts').get(id), null, 'ani po restartu se text nevrátí');
  await a.ctx.col('docTexts').put({ id: 'dosirely', pages: [{ n: 1, text: 'zbytek textu', source: 'text' }] });
  await a.post('/api/lock', { full: false });
  assert.equal((await a.unlock()).status, 200);
  await until(() => !a.ctx.col('docTexts').get('dosirely'), 5000);
});

test('faktura: splatnost hlídá modul Účty, stejná lhůta z dokumentu se v Termínech nezdvojí (revize)', async t => {
  const data = {
    title: 'Faktura za vodné', kind: 'faktura',
    invoice: { vendor: 'Vodárny Příklad', ico: '12345678', amount: 4840, currency: 'CZK', issued: '2026-12-01', due: '2027-01-14', vs: '2026014501', account: '19-2000145399/0800' },
    deadlines: [{ date: '2027-01-14', text: 'Splatnost faktury' }, { date: '2027-02-01', text: 'Reklamace do' }],
  };
  const { a, ctx, calls } = await app(t);
  const id = (await addDoc(a, pdf('faktura'), 'faktura.pdf')).id;
  const r = await a.post(`/api/dokumenty/${id}/potvrdit`, { data });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(calls.filter(c => c[0] === 'terminy.upsert').map(c => [c[1].sourceKey, c[1].date]), [['ucet:u1', '2027-01-14'], [`doklad:${id}:1`, '2027-02-01']]);
  assert.deepEqual(ctx.col('documents').get(id).deadlines, [{ date: '2027-02-01', text: 'Reklamace do' }]);
  // bez modulu Účty zůstane lhůta z dokumentu jedinou připomínkou splatnosti
  const b = await app(t, { stub: { ucty: false } });
  const id2 = (await addDoc(b.a, pdf('faktura 2'), 'faktura2.pdf')).id;
  assert.equal((await b.a.post(`/api/dokumenty/${id2}/potvrdit`, { data })).status, 200);
  assert.deepEqual(b.calls.filter(c => c[0] === 'terminy.upsert').map(c => c[1].date), ['2027-01-14', '2027-02-01']);
});

test('koš: obnovení vrátí platnost i potvrzené lhůty (revize)', async t => {
  const { a, ctx, calls } = await app(t);
  const id = (await addDoc(a, pdf('smlouva'), 'smlouva.pdf')).id;
  await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { title: 'Nájemní smlouva', kind: 'smlouva', validTo: '2027-06-30', deadlines: [{ date: '2027-03-31', text: 'Výpovědní lhůta' }] } });
  const keys = [`doklad:${id}`, `doklad:${id}:1`];
  assert.deepEqual(ctx.col('documents').get(id).deadlineKeys, keys);
  assert.equal((await a.del(`/api/dokumenty/${id}`)).status, 200);
  assert.deepEqual(calls.filter(c => c[0] === 'terminy.remove').map(c => c[1]), keys);
  calls.length = 0;
  const r = await a.post(`/api/dokumenty/${id}/obnovit`, {});
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(calls.filter(c => c[0] === 'terminy.upsert').map(c => [c[1].sourceKey, c[1].date, c[1].title]), [[keys[0], '2027-06-30', 'Končí smlouva'], [keys[1], '2027-03-31', 'Lhůta z dokumentu']]);
  assert.deepEqual(r.json.deadlineKeys, keys);
});

test('návrh laboratorní zprávy: meze z rozpětí bez mezer a letopočet v názvu projdou ukotvením (revize)', async t => {
  const TEXT = 'Laboratoř Příklad, datum odběru 3. 11. 2026\nGlukóza 6,1 mmol/l (3,9–5,6)\nCholesterol 5,2 mmol/l (3,0-5,0)\nKreatinin 80 umol/l (44 - 104)';
  const lab = (name, value, unit, lo, hi, refText) => ({ name, value, valueText: null, unit, lo, hi, refText, flag: null });
  const OUT = {
    kind: 'zdravotni', title: 'Výsledky krve – listopad 2026', date: '2026-11-03', issuer: 'Laboratoř Příklad', summary: 'Odběr krve z listopadu 2026.', invoice: null, validTo: null, deadlines: [],
    health: { visitDate: '2026-11-03', doctor: null, facility: null, specialty: null, diagnoses: [], meds: [], recommendations: [], followUp: null, labs: [
      lab('Glukóza', 6.1, 'mmol/l', 3.9, 5.6, '3,9–5,6'), lab('Cholesterol', 5.2, 'mmol/l', 3.0, 5.0, '3,0-5,0'), lab('Kreatinin', 80, 'umol/l', 44, 104, '44 - 104'), lab('Urea', 7.7, 'mmol/l', 2.8, 8.1, '2,8–8,1'),
    ] },
  };
  const { a, ctx, sim } = await app(t, { worker: { ocr: async () => ({ pages: [{ n: 1, text: TEXT, source: 'text', conf: null }] }), llm: async () => JSON.stringify(OUT) } });
  const id = (await addDoc(a, pdf('lab'), 'lab.pdf')).id;
  await a.post(`/api/dokumenty/${id}/precist`, {});
  await sim.done(2);
  const d = await until(() => { const x = ctx.col('documents').get(id); return x.ai.status === 'hotovo' ? x : null; });
  assert.equal(d.ai.data.title, 'Výsledky krve – listopad 2026');
  assert.equal(d.ai.data.summary, 'Odběr krve z listopadu 2026.');
  assert.deepEqual(d.ai.data.health.labs.map(l => [l.lo, l.hi]), [[3.9, 5.6], [3, 5], [44, 104], [null, null]], 'vymyšlená Urea nemá meze');
  assert.deepEqual(d.ai.unsure.sort(), ['health.labs[3].hi', 'health.labs[3].lo', 'health.labs[3].name', 'health.labs[3].value'].sort());
});
