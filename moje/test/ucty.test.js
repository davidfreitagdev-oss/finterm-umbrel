// Účty k úhradě (ops): návrh z jiného modulu, kontroly (duplicita, jiné číslo účtu, modulo 11, rozpětí částky),
// termíny splatnosti, párování s výpisem (VS + částka, jinak návrh podle dodavatele ±10 dní), dvakrát zaplaceno
// a hranice částí: do ops se z výpisu zapíše jen stav účtu a ID pohybu.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import ucty from '../../finterm-terminal/hooks/moje/lib/mod/ucty.js';
import { createTestApp } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bank');
const read = f => fs.readFileSync(path.join(DIR, f));
const until = async (fn, what, ms = 6000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`nedočkal jsem se: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
};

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
  a.importAndSave = async (file, account) => {
    const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: read(file), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': file } });
    assert.equal(p.status, 200, p.text);
    const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account: { name: account } }] });
    assert.equal(s.status, 200, s.text);
    return s.json;
  };
  return a;
}

test('návrh z jiného modulu: Dnes, neutrální upozornění, potvrzení, termín splatnosti a duplicita', async t => {
  const a = await app(t, { withVydaje: false });
  const r = await a.propose({ vendor: 'Elektrárny Příklad s.r.o.', ico: '12345678', amount: 1850, currency: 'CZK', issued: '2026-12-10', due: '2026-12-24', vs: '2026120001', account: '19-2000145399/0800', source: { type: 'mail', ref: 'm1' }, mailId: null });
  assert.deepEqual([r.duplicate, r.state, r.warnings], [false, 'navrh', []]);
  assert.deepEqual(a.state.notes.map(n => [n.kind, n.body]), [['ucty.navrh', 'Nový účet čeká na potvrzení.']]);
  const item = (await a.get('/api/dnes')).json.items.find(i => i.id === `ucty:navrh:${r.id}`);
  assert.deepEqual([item.kind, item.title, item.urgency], ['navrh', 'Účet k potvrzení: Elektrárny Příklad s.r.o.', 1]);
  assert.match(item.sub, /1\s850,00\sKč, splatnost 24\. 12\./);
  assert.deepEqual(a.state.terminy, [], 'návrh ještě do termínů nejde');

  const c = await a.post(`/api/ucty/${r.id}/potvrdit`, {});
  assert.equal(c.json.state, 'kuhrade');
  const [op, d] = a.state.terminy[0];
  assert.deepEqual([op, { ...d, title: d.title.replace(/\s/g, ' ') }], ['upsert', { sourceKey: `ucet:${r.id}`, title: 'Zaplatit Elektrárny Příklad s.r.o. (1 850,00 Kč)', neutral: 'Splatnost účtu', date: '2026-12-24', kind: 'platba', leadDays: [3, 1], link: `#/vydaje/ucty/${r.id}` }]);
  const pay = (await a.get('/api/dnes')).json.items.find(i => i.id === `ucty:uhrada:${r.id}`);
  assert.deepEqual([pay.kind, pay.urgency, pay.action.path], ['ucet', 1, `/ucty/${r.id}/zaplaceno`]);
  assert.match(pay.sub, /VS 2026120001/);

  // stejný účet znovu (třeba z e-mailu i z dokumentu) se nezdvojí, doplní chybějící odkaz
  const docId = 'a'.repeat(32);
  const dup = await a.propose({ vendor: 'Elektrárny Příklad s.r.o.', ico: '12345678', amount: 1850, vs: '2026120001', docId });
  assert.deepEqual([dup.duplicate, dup.id], [true, r.id]);
  assert.equal((await a.bill(r.id)).docId, docId);
  // podobný (jiný dodavatel, stejná částka a splatnost) se uloží s upozorněním
  const sim = await a.propose({ vendor: 'Jiná firma', amount: 1850, due: '2026-12-24' });
  assert.deepEqual(sim.warnings.map(w => w.code), ['DUPLICITA']);

  // zaplaceno ručně: termín zmizí
  const paid = await a.request(pay.action.method, `/api${pay.action.path}`);
  assert.deepEqual([paid.json.state, paid.json.paidBy, paid.json.paidAt], ['zaplaceno', 'rucne', '2026-12-21']);
  assert.deepEqual(a.state.terminy.at(-1), ['remove', `ucet:${r.id}`]);
});

test('kontroly: jiné číslo účtu než dříve (potvrdit zvlášť), modulo 11 a částka mimo obvyklé rozpětí', async t => {
  const a = await app(t, { withVydaje: false });
  for (const [i, amount] of [1000, 1100, 1200].entries()) {
    const r = await a.propose({ vendor: 'Vodárny Ukázkov', amount, due: `2026-0${i + 7}-15`, vs: `77${i}`, account: '19-2000145399/0800', confirmed: true });
    assert.equal(r.state, 'kuhrade');
  }
  const changed = await a.propose({ vendor: 'Vodárny Ukázkov', amount: 1150, due: '2026-10-15', vs: '780', account: '2000145399/0800', confirmed: true });
  assert.equal(changed.state, 'navrh', 'jiné číslo účtu se nepotvrdí samo');
  assert.deepEqual(changed.warnings.map(w => [w.code, w.level]), [['JINY_UCET', 'high']]);
  assert.match(changed.warnings[0].text, /19-2000145399\/0800/);
  assert.equal(a.state.notes.at(-1).body, 'Nový účet k úhradě má jiné číslo účtu než dříve. Ověřte ho v aplikaci.');
  const item = (await a.get('/api/dnes')).json.items.find(i => i.id === `ucty:navrh:${changed.id}`);
  assert.deepEqual([item.kind, item.urgency, item.title], ['varovani', 3, 'Jiné číslo účtu: Vodárny Ukázkov']);
  assert.equal((await a.post(`/api/ucty/${changed.id}/zaplaceno`)).json.code, 'ACCOUNT_CONFIRM');
  const no = await a.post(`/api/ucty/${changed.id}/potvrdit`, {});
  assert.deepEqual([no.status, no.json.code, no.json.field], [422, 'ACCOUNT_CONFIRM', 'accountVerified']);
  const yes = await a.post(`/api/ucty/${changed.id}/potvrdit`, { accountVerified: true });
  assert.deepEqual([yes.json.state, yes.json.accountConfirmed], ['kuhrade', true]);
  assert.deepEqual((await a.get('/api/ucty/dodavatele')).json[0].accounts.map(x => x.account), ['19-2000145399/0800', '2000145399/0800']);

  const mod = await a.propose({ vendor: 'Někdo', amount: 10, account: '19-2000145398/0800' });
  assert.deepEqual(mod.warnings.map(w => w.code), ['MODULO']);
  const iban = await a.propose({ vendor: 'Někdo jiný', amount: 11, account: 'DE89370400440532013001' });
  assert.deepEqual(iban.warnings.map(w => w.code), ['MODULO']);
  const big = await a.propose({ vendor: 'Vodárny Ukázkov', amount: 5000, vs: '790', account: '19-2000145399/0800' });
  assert.deepEqual(big.warnings.map(w => w.code), ['CASTKA']);
  // ruční účet: neplatné vstupy
  assert.equal((await a.post('/api/ucty', { vendor: 'X', vs: '12AB' })).json.field, 'vs');
  assert.equal((await a.post('/api/ucty', { vendor: 'X', account: 'nesmysl' })).json.field, 'account');
  assert.equal((await a.post('/api/ucty', { vendor: 'X', heslo: 1 })).status, 422);
  const manual = await a.post('/api/ucty', { vendor: 'Školka Příklad', amount: '1 200,50', due: '2026-12-31' });
  assert.deepEqual([manual.json.bill.state, manual.json.bill.amount, manual.json.bill.source.type], ['kuhrade', 1200.5, 'rucne']);
});

test('párování s výpisem: VS + částka zaplatí účet; do ops jde jen stav a ID pohybu; pohyb ukáže účet', async t => {
  const a = await app(t);
  const r = await a.propose({ vendor: 'O2 Czech Republic', amount: 499.5, vs: '5500123', due: '2026-06-15', account: '2000000009/0300', confirmed: true });
  assert.equal(r.state, 'kuhrade');
  await a.importAndSave('kb-plus.csv', 'KB');
  const bill = await until(async () => { const b = await a.bill(r.id); return b.state === 'zaplaceno' && b; }, 'spárování');
  assert.deepEqual([bill.paidBy, bill.paidAt], ['vypis', '2026-12-21']);
  const txn = (await a.get('/api/vydaje/pohyby')).json.items.find(x => x.vs === '5500123');
  assert.equal(bill.txnId, txn.id);
  // v záznamu účtu není nic z výpisu: žádný text, ID banky ani datum zaúčtování
  const raw = JSON.stringify(a.ctx.col('bills').get(r.id));
  for (const leak of ['O2 CZECH REPUBLIC', 'KBT0000000005', 'mobil', '2026-06-15T', 'Odeslané inkaso']) assert.equal(raw.includes(leak), false, leak);
  assert.deepEqual(a.state.terminy.at(-1), ['remove', `ucet:${r.id}`]);
  const detail = await until(async () => { const d = (await a.get(`/api/vydaje/pohyby/${txn.id}`)).json; return d.bill && d; }, 'odkaz pohyb → účet');
  assert.deepEqual(detail.bill, { id: r.id, vendor: 'O2 Czech Republic', state: 'zaplaceno' });
});

test('návrh párování podle dodavatele ±10 dní, dvakrát zaplacený účet a zamčená část private', async t => {
  const a = await app(t);
  const noVs = await a.propose({ vendor: 'Ukázková pojišťovna a.s.', amount: 650, due: '2026-06-05', confirmed: true });
  const twice = await a.propose({ vendor: 'Restaurace Beispiel', amount: 8000, vs: '0', due: '2026-06-08', confirmed: true });
  assert.equal((await a.bill(twice.id)).vs, null, 'nulový VS = bez symbolu');
  await a.importAndSave('airbank-strednik.csv', 'Air Bank');
  const sug = await until(async () => { const x = (await a.get('/api/ucty/parovani')).json; return x.length && x; }, 'návrh párování');
  assert.deepEqual(sug.map(s => [s.billId, s.txn.amount, s.txn.date]), [[noVs.id, -650, '2026-06-10']]);
  assert.equal((await a.bill(noVs.id)).state, 'kuhrade', 'bez VS se nezaplatí samo');
  const ok = await a.post(`/api/ucty/${noVs.id}/sparovat`, { txnId: sug[0].txn.id });
  assert.deepEqual([ok.json.state, ok.json.txnId], ['zaplaceno', sug[0].txn.id]);
  const other = await a.propose({ vendor: 'Někdo', amount: 650, confirmed: true });
  assert.equal((await a.post(`/api/ucty/${other.id}/sparovat`, { txnId: sug[0].txn.id })).status, 409, 'pohyb už je spárovaný');

  // dvě stejné platby se stejným VS: první zaplatí účet, druhá ho označí jako možná zaplacený dvakrát
  const v = await a.propose({ vendor: 'Ukázkové SVJ', amount: 3450, vs: '1204', due: '2026-06-15', confirmed: true });
  await a.importAndSave('unicredit.csv', 'UniCredit');
  const csv = '"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ";"VS"\n"2900000001";"20.06.2026";"-3450";"CZK";"4000000002";"0800";"Fond oprav";"";"Bezhotovostní platba";"1204"\n';
  const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: Buffer.from(csv), headers: { 'Content-Type': 'application/octet-stream' } });
  await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'Fio' } }] });
  const b = await until(async () => { const x = await a.bill(v.id); return x.warnings.some(w => w.code === 'DVAKRAT') && x; }, 'dvakrát zaplaceno');
  assert.equal(b.state, 'zaplaceno');
  assert.ok(b.secondTxnId);
  assert.equal(a.state.notes.find(n => n.kind === 'ucty.dvakrat').body, 'Jeden účet je možná zaplacený dvakrát. Zkontrolujte ho v aplikaci.');

  // zavřená private: účty (ops) v Dnes zůstanou, párování nejde
  a.ctx.vault.close('private');
  assert.equal((await a.get('/api/ucty/parovani')).status, 423);
  const items = (await a.get('/api/dnes')).json.items;
  assert.ok(items.some(i => i.id === `ucty:dvakrat:${v.id}`));
  assert.equal((await a.get('/api/ucty')).status, 200);
});

test('koš: smazání, obnovení a trvalé smazání jen s heslem; zrušený účet zruší termín', async t => {
  const a = await app(t, { withVydaje: false });
  const r = await a.propose({ vendor: 'Pojišťovna Ukázka', amount: 1120, due: '2027-01-10', confirmed: true });
  const z = await a.post(`/api/ucty/${r.id}/zrusit`);
  assert.equal(z.json.state, 'zruseno');
  assert.deepEqual(a.state.terminy.at(-1), ['remove', `ucet:${r.id}`]);
  assert.equal((await a.del(`/api/ucty/${r.id}`)).status, 200);
  assert.equal((await a.get('/api/ucty?smazane=1')).json.length, 1);
  assert.equal((await a.del(`/api/ucty/${r.id}/natrvalo`)).json.code, 'SUDO');
  await a.sudo();
  assert.equal((await a.del(`/api/ucty/${r.id}/natrvalo`)).status, 200);
  assert.equal((await a.get(`/api/ucty/${r.id}`)).status, 404);
  assert.equal((await a.get(`/api/ucty/${r.id}/qr`)).status, 404, 'aplikace QR platbu nevytváří');
});

test('zrušený účet: vrátí se mezi účty k úhradě se stejným ID, zdrojem i termínem; jiný než zrušený ne', async t => {
  const a = await app(t, { withVydaje: false });
  const r = await a.propose({ vendor: 'Pojišťovna Ukázka', amount: 1120, due: '2027-01-10', vs: '4455', account: '19-2000145399/0800', docId: 'dokument1', source: { type: 'dokument', ref: 'dokument1' }, confirmed: true });
  assert.deepEqual([(await a.post(`/api/ucty/${r.id}/vratit`)).status, (await a.post(`/api/ucty/${r.id}/vratit`)).json.code], [409, 'STATE']);
  await a.post(`/api/ucty/${r.id}/zaplaceno`);
  await a.post(`/api/ucty/${r.id}/zrusit`);
  const back = await a.post(`/api/ucty/${r.id}/vratit`);
  assert.equal(back.status, 200, back.text);
  const { id, state, docId, source, paidAt, paidBy, warnings } = back.json;
  assert.deepEqual({ id, state, docId, source, paidAt, paidBy, warnings }, { id: r.id, state: 'kuhrade', docId: 'dokument1', source: { type: 'dokument', ref: 'dokument1' }, paidAt: null, paidBy: null, warnings: [] });
  assert.deepEqual([a.state.terminy.at(-1)[0], a.state.terminy.at(-1)[1].sourceKey], ['upsert', `ucet:${r.id}`]);
  assert.deepEqual([(await a.get('/api/ucty')).json.length, (await a.get('/api/ucty?smazane=1')).json.length], [1, 0], 'nevznikl druhý účet a nic není v koši');
  assert.deepEqual((await a.get('/api/ucty/dodavatele')).json[0].amounts, [1120], 'částka se dodavateli nepočítá dvakrát');
});

test('vrácení zrušeného účtu projde kontroly znovu: jiné číslo účtu čeká na potvrzení, mezitím uložený stejný účet se ohlásí', async t => {
  const a = await app(t, { withVydaje: false });
  await a.propose({ vendor: 'Vodárny Ukázkov', amount: 1000, due: '2026-12-15', vs: '1', account: '19-2000145399/0800', confirmed: true });
  const other = await a.propose({ vendor: 'Vodárny Ukázkov', amount: 1000, due: '2027-01-15', vs: '2', account: '2000145399/0800', confirmed: true });
  await a.post(`/api/ucty/${other.id}/zrusit`);
  const back = (await a.post(`/api/ucty/${other.id}/vratit`)).json;
  assert.deepEqual([back.state, back.warnings.map(w => w.code)], ['navrh', ['JINY_UCET']], 'zrušením a vrácením nejde potvrzení čísla účtu obejít');
  assert.deepEqual((await a.get('/api/ucty/dodavatele')).json[0].accounts.map(x => x.account), ['19-2000145399/0800']);

  const first = await a.propose({ vendor: 'Kominík Příklad', amount: 890, due: '2027-01-20', vs: '77', confirmed: true });
  await a.post(`/api/ucty/${first.id}/zrusit`);
  const second = await a.propose({ vendor: 'Kominík Příklad', amount: 890, due: '2027-01-20', vs: '77', confirmed: true });
  assert.notEqual(second.id, first.id);
  const twin = (await a.post(`/api/ucty/${first.id}/vratit`)).json;
  assert.deepEqual([twin.state, twin.warnings.map(w => w.code)], ['kuhrade', ['DUPLICITA']]);
});

test('neplatné číslo účtu: hláška říká, co zkontrolovat, a neopakuje ho', async t => {
  const a = await app(t, { withVydaje: false });
  for (const [account, text] of [
    ['účet u spořitelny', /jen číslice, pomlčku a lomítko.*19-123456789\/0800.*IBAN/],
    ['2000145399/800', /Kód banky za lomítkem má mít přesně 4 číslice/],
    ['1234567-2000145399/0800', /nejvýš 10 číslic a předčíslí před pomlčkou nejvýš 6/],
    ['12345678901234567/0800', /nejvýš 10 číslic/],
    ['CZ65-0800', /Český IBAN má 24 znaků/],
  ]) {
    const r = await a.post('/api/ucty', { vendor: 'X', account });
    assert.deepEqual([r.status, r.json.field], [422, 'account'], account);
    assert.match(r.text, text);
    assert.ok(!r.text.includes(account));
  }
  // tvar je v pořádku, nesedí kontrolní součet: účet se uloží s varováním
  const warning = async account => (await a.post('/api/ucty', { vendor: 'Y', amount: 5, account })).json.warnings.find(w => w.code === 'MODULO').text;
  assert.match(await warning('19-2000145398/0800'), /nejspíš je v něm překlep.*číslice před lomítkem i předčíslí před pomlčkou/);
  assert.match(await warning('CZ650800000019200014539'), /český jich má 24, tady je jich 23/);
});
