// Regrese z revize účtů k úhradě: měsíční předpis se stálým VS není „duplicita“ zaplaceného účtu, párování s výpisem
// hledí na vystavení a splatnost (stará platba nový předpis nezaplatí, platba dalšího cyklu není „zaplaceno dvakrát“)
// a jiné číslo účtu se hlídá i u faktury bez IČO nebo s IČO, když dřívější byly jen podle názvu.
import test from 'node:test';
import assert from 'node:assert/strict';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import ucty from '../../finterm-terminal/hooks/moje/lib/mod/ucty.js';
import { createTestApp } from './helpers.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 6000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`nedočkal jsem se: ${what}`);
    await sleep(25);
  }
};

/** Vymyšlený výpis Fio (bez ID pohybů): {d:'15.09.2026', v:'-1500', acc, bank, msg, vs}. */
const fioCsv = rows => Buffer.from(['"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ";"VS"',
  ...rows.map(r => `"2900000001";"${r.d}";"${r.v}";"CZK";"${r.acc ?? ''}";"${r.bank ?? ''}";"${r.msg ?? ''}";"";"Bezhotovostní platba";"${r.vs ?? ''}"`)].join('\n'), 'utf8');

async function app(t, { withVydaje = true } = {}) {
  const state = { terminy: [], notes: [] };
  const fake = { name: 'nahrady', init(ctx) { ctx.api.terminy = { upsert: async d => { state.terminy.push(['upsert', d]); }, remove: async k => { state.terminy.push(['remove', k]); } }; } };
  const a = await createTestApp({ modules: [fake, ...(withVydaje ? [vydaje] : []), ucty] });
  t.after(a.close);
  await a.setup();
  const real = a.ctx.notify;
  a.ctx.notify = Object.assign(async (kind, o) => { state.notes.push({ kind, ...o }); }, { stop: () => real.stop() });
  a.state = state;
  a.propose = input => a.ctx.api.ucty.propose(input);
  a.bill = async id => (await a.get(`/api/ucty/${id}`)).json;
  a.importRows = async rows => {
    const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: fioCsv(rows), headers: { 'Content-Type': 'application/octet-stream' } });
    assert.equal(p.status, 200, p.text);
    const own = (await a.get('/api/vydaje/ucty-vlastni')).json[0];
    const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [own ? { index: 0, accountId: own.id } : { index: 0, account: { name: 'Fio' } }] });
    assert.equal(s.status, 200, s.text);
    return s.json;
  };
  a.txnDate = async id => (await a.get(`/api/vydaje/pohyby/${id}`)).json.date;
  return a;
}

test('měsíční faktura se stálým VS a částkou: prosincová se uloží jako nový účet s termínem, ne jako „duplicita“ listopadové', async t => {
  const a = await app(t, { withVydaje: false });
  const base = { vendor: 'Internet Příklad s.r.o.', ico: '12345678', amount: 499, vs: '7001234', confirmed: true };
  const nov = await a.propose({ ...base, issued: '2026-11-01', due: '2026-11-15' });
  assert.equal((await a.post(`/api/ucty/${nov.id}/zaplaceno`)).status, 200);

  const dec = await a.propose({ ...base, issued: '2026-12-01', due: '2026-12-15' });
  assert.equal(dec.duplicate, false, 'další měsíc není duplicita');
  assert.notEqual(dec.id, nov.id);
  assert.equal(dec.state, 'kuhrade');
  assert.ok(dec.warnings.some(w => w.code === 'DUPLICITA'), 'podobný účet se jen ohlásí');
  const all = (await a.get('/api/ucty')).json;
  assert.deepEqual(all.map(b => [b.due, b.state]), [['2026-11-15', 'zaplaceno'], ['2026-12-15', 'kuhrade']]);
  assert.ok(a.state.terminy.some(([op, d]) => op === 'upsert' && d.sourceKey === `ucet:${dec.id}` && d.date === '2026-12-15'), 'termín splatnosti prosince');
  const today = (await a.get('/api/dnes')).json.items.find(i => i.id === `ucty:uhrada:${dec.id}`);
  assert.ok(today, 'prosincový účet je v Dnes');
  assert.equal(today.title, 'Zaplatit Internet Příklad s.r.o.');

  // totéž ještě jednou (stejná splatnost) je opravdu duplicita: nic nového nevznikne
  const again = await a.propose({ ...base, issued: '2026-12-01', due: '2026-12-15', mailId: null });
  assert.deepEqual([again.duplicate, again.id], [true, dec.id]);
  // stejný dokument bez dat je duplicita podle docId
  const d1 = await a.propose({ vendor: 'Vodárny Ukázkov', amount: 300, docId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', confirmed: true });
  const d2 = await a.propose({ vendor: 'Vodárny Ukázkov', amount: 300, docId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', confirmed: true });
  assert.deepEqual([d2.duplicate, d2.id], [true, d1.id]);
  assert.equal((await a.get('/api/ucty')).json.length, 3);
});

test('ruční účet SVJ se stálým VS: další měsíc přes formulář vznikne jako nový účet', async t => {
  const a = await app(t, { withVydaje: false });
  const body = { vendor: 'SVJ Ukázková 12', amount: 3450, vs: '1204' };
  const nov = await a.post('/api/ucty', { ...body, due: '2026-11-15' });
  assert.equal(nov.status, 200, nov.text);
  await a.post(`/api/ucty/${nov.json.id}/zaplaceno`);
  const dec = await a.post('/api/ucty', { ...body, due: '2026-12-15' });
  assert.equal(dec.status, 200, dec.text);
  assert.equal(dec.json.duplicate, false);
  assert.notEqual(dec.json.id, nov.json.id);
  assert.deepEqual([dec.json.bill.state, dec.json.bill.due], ['kuhrade', '2026-12-15']);
  assert.ok(a.state.terminy.some(([op, d]) => op === 'upsert' && d.sourceKey === `ucet:${dec.json.id}` && d.date === '2026-12-15'));
});

test('párování VS + částka: stará platba nový předpis nezaplatí, spáruje se až platba v jeho období', async t => {
  const a = await app(t);
  const z = d => ({ d, v: '-1500', acc: '4000000002', bank: '0800', msg: 'Záloha', vs: '5550001' });
  await a.importRows([z('15.09.2026'), z('15.10.2026'), z('15.11.2026')]);
  const dec = await a.propose({ vendor: 'Energie Příklad', amount: 1500, vs: '5550001', issued: '2026-12-01', due: '2026-12-28', confirmed: true });
  assert.equal(dec.state, 'kuhrade');
  await sleep(800);
  let b = await a.bill(dec.id);
  assert.deepEqual([b.state, b.txnId, b.warnings.map(w => w.code)], ['kuhrade', null, []], 'zářijová ani listopadová platba prosincový předpis nezaplatí');
  assert.ok(!a.state.terminy.some(([op, k]) => op === 'remove' && k === `ucet:${dec.id}`), 'termín splatnosti zůstává');
  assert.ok(!a.state.notes.some(n => n.kind === 'ucty.dvakrat'));

  await a.importRows([z('27.12.2026')]);
  b = await until(async () => { const x = await a.bill(dec.id); return x.state === 'zaplaceno' && x; }, 'spárování s prosincovou platbou');
  assert.equal(await a.txnDate(b.txnId), '2026-12-27');
  assert.deepEqual([b.paidBy, b.secondTxnId, b.warnings.map(w => w.code)], ['vypis', null, []]);
});

test('stálý VS: platba dalšího měsíce není „zaplaceno dvakrát“, druhá platba v témže období ano', async t => {
  const a = await app(t);
  const svj = d => ({ d, v: '-3450', acc: '4000000002', bank: '0800', msg: 'Fond oprav', vs: '1204' });
  const nov = await a.propose({ vendor: 'SVJ Ukázková 12', amount: 3450, vs: '1204', due: '2026-11-15', confirmed: true });
  await a.importRows([svj('14.11.2026')]);
  const b1 = await until(async () => { const x = await a.bill(nov.id); return x.state === 'zaplaceno' && x; }, 'listopad spárován');
  assert.equal(await a.txnDate(b1.txnId), '2026-11-14');

  await a.importRows([svj('14.12.2026')]);
  await sleep(2300); // párování po změně pohybů běží s odkladem 1,5 s
  let b = await a.bill(nov.id);
  assert.deepEqual([b.secondTxnId, b.warnings.map(w => w.code)], [null, []], 'prosincová platba patří do dalšího cyklu');
  assert.ok(!a.state.notes.some(n => n.kind === 'ucty.dvakrat'));
  assert.ok(!(await a.get('/api/dnes')).json.items.some(i => i.id === `ucty:dvakrat:${nov.id}`));

  // skutečně dvakrát: druhá platba dva dny po první
  await a.importRows([svj('16.11.2026')]);
  b = await until(async () => { const x = await a.bill(nov.id); return x.secondTxnId && x; }, 'dvakrát zaplaceno');
  assert.equal(await a.txnDate(b.secondTxnId), '2026-11-16');
  assert.deepEqual(b.warnings.map(w => [w.code, w.level]), [['DVAKRAT', 'high']]);
  assert.deepEqual(a.state.notes.filter(n => n.kind === 'ucty.dvakrat').map(n => n.body), ['Jeden účet je možná zaplacený dvakrát. Zkontrolujte ho v aplikaci.']);
});

test('jiné číslo účtu: faktura bez IČO i faktura s IČO u dodavatele vedeného jen podle názvu se porovnají s dřívějšími čísly', async t => {
  const a = await app(t, { withVydaje: false });
  for (const [i, due] of ['2026-09-15', '2026-10-15', '2026-11-15'].entries()) {
    const r = await a.propose({ vendor: 'Energie Příklad a.s.', ico: '27232433', amount: 1500 + i, vs: `90${i}`, due, account: '19-2000145399/0800', confirmed: true });
    assert.equal(r.state, 'kuhrade');
  }
  // podvržená faktura z e-mailu: stejný dodavatel, jiné číslo účtu, IČO chybí
  const mail = await a.propose({ vendor: 'Energie Příklad a.s.', amount: 1502, vs: '903', due: '2026-12-15', account: '2000145399/0800', source: { type: 'mail', ref: 'x' } });
  assert.equal(mail.state, 'navrh');
  assert.ok(mail.warnings.some(w => w.code === 'JINY_UCET' && w.level === 'high'), 'bez IČO se porovná podle názvu');
  assert.ok(mail.warnings.some(w => w.code === 'ICO'), 'chybějící IČO se ohlásí');
  // dokument potvrzený v Dokumentech bez IČO nejde rovnou k úhradě
  const doc = await a.propose({ vendor: 'ENERGIE PŘÍKLAD, a.s.', amount: 1502, vs: '906', due: '2026-12-18', account: '2000145399/0800', source: { type: 'dokument', ref: 'w' }, confirmed: true });
  assert.equal(doc.state, 'navrh');
  assert.ok(doc.warnings.some(w => w.code === 'JINY_UCET'));
  // potvrzení vyžaduje zvláštní ověření čísla účtu
  const c = await a.post(`/api/ucty/${doc.id}/potvrdit`, {});
  assert.deepEqual([c.status, c.json.code], [422, 'ACCOUNT_CONFIRM']);

  // opačně: dřívější účty jen podle názvu, nová faktura s IČO a jiným číslem
  for (const [i, due] of ['2026-09-20', '2026-10-20'].entries()) await a.propose({ vendor: 'Vodárny Ukázkov', amount: 800 + i, vs: `70${i}`, due, account: '123457/0100', confirmed: true });
  const withIco = await a.propose({ vendor: 'Vodárny Ukázkov s.r.o.', ico: '87654321', amount: 802, vs: '702', due: '2026-12-20', account: '19-123457/0100', source: { type: 'dokument', ref: 'v' }, confirmed: true });
  assert.equal(withIco.state, 'navrh');
  assert.ok(withIco.warnings.some(w => w.code === 'JINY_UCET'));
  // stejné číslo účtu bez IČO varování nemá
  const same = await a.propose({ vendor: 'Energie Příklad a.s.', amount: 1503, vs: '907', due: '2026-12-19', account: '19-2000145399/0800', confirmed: true });
  assert.equal(same.state, 'kuhrade');
  assert.ok(!same.warnings.some(w => w.code === 'JINY_UCET'));
});
