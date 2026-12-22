// Regrese z revize modulu Výdaje: víc výpisů téhož účtu v jednom souboru (KB GPC po dnech), atomické uložení,
// souběh doplnění kurzu se změnou od uživatele, vrácení importu a smazání účtu (pokrytí, zůstatek, součty v ops),
// souhrn předplatných na stránce Měsíc, nehlídaná platba po zmizení z hlídače, „Beru na vědomí“ u skončené platby
// a návrh z PDF vedle originálu s opravami nejistých údajů.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import { createTestApp, fakeFetch } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bank');
const read = f => fs.readFileSync(path.join(DIR, f));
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

/** Vymyšlený výpis Fio bez ID pohybů: {d:'05.06.2026', v:'-100', acc, bank, msg, typ}. */
const fioCsv = rows => Buffer.from(['"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"',
  ...rows.map(r => `"2900000001";"${r.d}";"${r.v}";"CZK";"${r.acc ?? ''}";"${r.bank ?? ''}";"${r.msg ?? ''}";"";"${r.typ ?? 'Bezhotovostní platba'}"`)].join('\n'), 'utf8');
const cardRow = (d, v, m) => ({ d, v: `-${v}`, msg: `Nákup: ${m}, PRAHA, CZ, dne ${d.replace(/^0/, '').replace('.0', '.')}, částka  ${v}.00 CZK`, typ: 'Karetní transakce' });

/** ABO (KB) s `n` denními výpisy jednoho účtu; `continuous:false` = každý den začíná jiným zůstatkem. */
function kbDaily(n, { continuous = true } = {}) {
  const pad = (s, k) => String(s).padStart(k, '0');
  const day = d => { const t = new Date(Date.UTC(2026, 0, 1 + d)); return `${pad(t.getUTCDate(), 2)}${pad(t.getUTCMonth() + 1, 2)}${String(t.getUTCFullYear()).slice(2)}`; };
  const lines = [];
  let bal = 1_000_000;
  for (let i = 0; i < n; i++) {
    const amt = 1000 + i;
    if (!continuous) bal = 1_000_000 + i * 7;
    const old = bal;
    bal -= amt;
    lines.push(`0740000001230000001${'VZOROVA JANA'.padEnd(20)}${day(i)}${pad(old, 14)}+${pad(bal, 14)}+${pad(amt, 14)}0${pad(0, 14)}0${pad(i + 1, 3)}${day(i + 1)}${'CZ000100MB'.padEnd(14)}`);
    lines.push(`07500000012300000010000005500000002${pad(i + 1, 13)}${pad(amt, 12)}1${pad(0, 10)}0003000000${pad(0, 10)}000000${'NEKDO'.padEnd(20)}01101${day(i + 1)}`);
  }
  return Buffer.from(`${lines.join('\r\n')}\r\n`, 'latin1');
}

function fakes(state) {
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.collection('documents', { comp: 'private', schema: { type: 'object', properties: { title: { type: ['string', 'null'] }, kind: { type: ['string', 'null'] }, ai: { type: ['object', 'null'], additionalProperties: true } } } });
      ctx.api.dokumenty = {
        add: async ({ name, kind }) => { const r = await ctx.col('documents').put({ title: name, kind, ai: null }); return { id: r.id, duplicate: false }; },
        text: id => state.texts.get(id) ?? null,
      };
      ctx.api.ai = { enabled: () => state.ai, readDocument: async () => ({ ok: true }), categorize: async () => ({ queued: 0 }) };
    },
  };
}

async function app(t, { fetchImpl, ai = false } = {}) {
  const state = { ai, texts: new Map(), notes: [] };
  const a = await createTestApp({ modules: [fakes(state), vydaje], fetchImpl });
  t.after(a.close);
  await a.setup();
  const real = a.ctx.notify;
  a.ctx.notify = Object.assign(async (kind, o) => { state.notes.push({ kind, ...o }); return state.reply ?? { sent: true, reason: null, status: 'sent', results: [] }; }, { stop: () => real.stop(), quiet: () => false });
  a.state = state;
  a.preview = (buf, name = 'vypis.csv') => a.request('POST', '/api/vydaje/import?comp=private', { body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } });
  a.save = async (buf, statements, name) => {
    const p = await a.preview(buf, name);
    assert.equal(p.status, 200, p.text);
    const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements });
    assert.equal(s.status, 200, s.text);
    return s.json;
  };
  a.accounts = async () => (await a.get('/api/vydaje/ucty-vlastni')).json;
  a.txns = async (q = '') => (await a.get(`/api/vydaje/pohyby${q}`)).json.items;
  return a;
}

test('KB GPC s výpisem za každý den: navazující výpisy jsou v náhledu jeden, uloží se do jednoho účtu', async t => {
  const a = await app(t);
  const p = await a.preview(read('abo-kb-vnitrni.gpc'), 'kb.gpc');
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.statements.length, 1, 'dva navazující výpisy téhož účtu jsou jeden');
  const st = p.json.statements[0];
  assert.deepEqual([st.account, st.opening, st.closing, st.period, st.check.balance, st.counts.total], ['1230000001/0100', 500000, 545100, { from: '2026-06-02', to: '2026-06-30' }, true, 3]);
  const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'KB' } }] });
  assert.equal(s.status, 200, s.text);
  const acc = await a.accounts();
  assert.deepEqual(acc.map(x => [x.name, x.number, x.count, x.coverage]), [['KB', '1230000001/0100', 3, [{ from: '2026-06-02', to: '2026-06-30' }]]]);

  // výpisy téhož účtu, které na sebe nenavazují: zůstanou dva, ale uloží se do jednoho nového účtu
  const gap = Buffer.from(read('abo-kb-vnitrni.gpc').toString('latin1').replace('00000000555000+00000000545100', '00000000600000+00000000590100'), 'latin1');
  const b = await app(t);
  const p2 = await b.preview(gap, 'kb2.gpc');
  assert.equal(p2.json.statements.length, 2);
  const s2 = await b.post(`/api/vydaje/import/${p2.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'KB' } }, { index: 1, account: { name: 'KB 2' } }] });
  assert.equal(s2.status, 200, s2.text);
  assert.deepEqual(s2.json.accounts.map(x => [x.name, x.created]), [['KB', true]]);
  assert.deepEqual((await b.accounts()).map(x => [x.name, x.count, x.lastBalance]), [['KB', 3, { date: '2026-06-30', amount: 5901 }]]);
  // ani bez přiřazení nevzniknou dva účty se stejným číslem
  const c = await app(t);
  const p3 = await c.preview(gap, 'kb3.gpc');
  assert.equal((await c.post(`/api/vydaje/import/${p3.json.id}/ulozit`, {})).status, 200);
  assert.equal((await c.accounts()).length, 1);
});

test('GPC za 120 dní (věta 074 pro každý den) jde uložit; víc než 100 nenavazujících výpisů se odmítne hned v náhledu', async t => {
  const a = await app(t);
  const p = await a.preview(kbDaily(120), 'kb-120.gpc');
  assert.equal(p.status, 200, p.text);
  assert.equal(p.json.statements.length, 1);
  assert.deepEqual([p.json.statements[0].check.balance, p.json.statements[0].counts.total], [true, 120]);
  const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, include: true, accountId: null, account: { name: 'KB', currency: 'CZK' } }], possibleDup: 'skip' });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.json.added, 120);
  assert.equal((await a.accounts()).length, 1);

  const bad = await a.preview(kbDaily(101, { continuous: false }), 'kb-rozbity.gpc');
  assert.equal(bad.status, 422, bad.text);
  assert.equal(bad.json.code, 'TOO_MANY_STATEMENTS');
  assert.match(bad.json.error, /101 výpisů/);
  assert.equal((await a.accounts()).length, 1, 'nic se nezaložilo');
});

test('kurz ČNB doplněný během změny od uživatele: kategorie od uživatele zůstane', async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  const fetchImpl = fakeFetch(async url => { if (url.startsWith('https://www.cnb.cz/')) { await gate; return new Response('05.06.2026 #108\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|24,330\n'); } return null; });
  const a = await app(t, { fetchImpl });
  await a.save(read('wise.csv'), [{ index: 0, account: { name: 'Wise EUR', currency: 'EUR' } }], 'wise.csv');
  await until(() => fetchImpl.calls.length > 0, 'stahování kurzu začalo');
  const t1 = (await a.txns()).find(x => x.czk === null);
  const e = await a.post(`/api/vydaje/pohyby/${t1.id}`, { category: 'cestovani', note: 'Letenky', rev: t1.rev });
  assert.equal(e.status, 200, e.text);
  release();
  const after = await until(async () => { const x = (await a.get(`/api/vydaje/pohyby/${t1.id}`)).json; return x.czk !== null && x; }, 'kurz');
  assert.deepEqual([after.category, after.by, after.note, after.czk, after.rateSource], ['cestovani', 'uzivatel', 'Letenky', -1216.5, 'cnb']);
});

test('vrácení importu: pokrytí a zůstatek účtu se přepočítají, součty v ops i za dotčený měsíc', async t => {
  const a = await app(t);
  const may = fioCsv([{ d: '05.05.2026', v: '-500', msg: 'Květen' }, { d: '20.05.2026', v: '-700', msg: 'Květen 2' }]);
  const june = fioCsv([{ d: '05.06.2026', v: '-100', msg: 'Červen' }, { d: '20.06.2026', v: '-200', msg: 'Červen 2' }]);
  const s1 = await a.save(may, [{ index: 0, account: { name: 'Fio' }, from: '2026-05-01', to: '2026-05-31' }]);
  const fio = (await a.accounts())[0];
  const s2 = await a.save(june, [{ index: 0, accountId: fio.id, from: '2026-06-01', to: '2026-06-30' }]);
  await until(() => a.ctx.col('monthSummary').get('2026-06')?.count === 2, 'součet června v ops');
  let m = (await a.get('/api/vydaje/mesic?m=2026-06')).json;
  assert.deepEqual([m.incomplete.length, m.expenses], [0, 300]);

  await a.sudo();
  const d = await a.del(`/api/vydaje/importy/${s2.importId}`);
  assert.deepEqual([d.status, d.json.removed], [200, 2]);
  const acc = (await a.accounts())[0];
  assert.deepEqual(acc.coverage, [{ from: '2026-05-01', to: '2026-05-31' }], 'červen už pokrytý není');
  m = (await a.get('/api/vydaje/mesic?m=2026-06')).json;
  assert.deepEqual(m.incomplete.map(x => x.name), ['Fio'], 'červen je neúplný');
  const ops = await until(() => { const x = a.ctx.col('monthSummary').get('2026-06'); return x?.count === 0 && x; }, 'přepočet června v ops');
  assert.deepEqual([ops.expenses, ops.complete], [0, false]);
  assert.ok(s1.importId);
});

test('vrácení importu u překrývajících se výpisů: starší výpis pokrytí drží, novější bez pohybů staršího ne', async t => {
  const a = await app(t);
  const x1 = fioCsv([{ d: '05.06.2026', v: '-100', msg: 'A' }, { d: '20.06.2026', v: '-200', msg: 'B' }]);
  const x2 = fioCsv([{ d: '20.06.2026', v: '-200', msg: 'B' }, { d: '05.07.2026', v: '-300', msg: 'C' }]);
  const i1 = await a.save(x1, [{ index: 0, account: { name: 'Fio' }, from: '2026-06-01', to: '2026-06-30' }]);
  const fio = (await a.accounts())[0];
  const i2 = await a.save(x2, [{ index: 0, accountId: fio.id, from: '2026-06-15', to: '2026-07-15' }]);
  assert.deepEqual([i2.added, i2.known], [1, 1]);
  await a.sudo();
  await a.del(`/api/vydaje/importy/${i2.importId}`);
  assert.deepEqual((await a.accounts())[0].coverage, [{ from: '2026-06-01', to: '2026-06-30' }], 'pohyby června ze staršího výpisu zůstaly');
  const i3 = await a.save(x2, [{ index: 0, accountId: fio.id, from: '2026-06-15', to: '2026-07-15' }]);
  await a.sudo();
  await a.del(`/api/vydaje/importy/${i1.importId}`);
  assert.deepEqual((await a.txns()).map(x => x.message).sort(), ['C']);
  assert.deepEqual((await a.accounts())[0].coverage, [{ from: '2026-07-01', to: '2026-07-15' }], 'červnové pohyby patřily vrácenému výpisu');
  assert.ok(i3.importId);
});

test('smazání vlastního účtu přepočítá součty v ops za měsíce jeho pohybů', async t => {
  const a = await app(t);
  await a.save(fioCsv([{ d: '05.06.2026', v: '-100', msg: 'A' }]), [{ index: 0, account: { name: 'Fio' } }]);
  await until(() => a.ctx.col('monthSummary').get('2026-06')?.count === 1, 'součet června');
  const fio = (await a.accounts())[0];
  await a.sudo();
  assert.equal((await a.del(`/api/vydaje/ucty-vlastni/${fio.id}`)).status, 200);
  const ops = await until(() => { const x = a.ctx.col('monthSummary').get('2026-06'); return x?.count === 0 && x; }, 'přepočet června po smazání účtu');
  assert.equal(ops.expenses, 0);
});

test('stránka Měsíc: „pravidelné platby měsíčně“ jen z hlídaných a aktivních, stejně jako Předplatná', async t => {
  const a = await app(t);
  const rows = [cardRow('05.07.2026', 199, 'NETFLIX.COM'), cardRow('05.08.2026', 199, 'NETFLIX.COM'), cardRow('05.09.2026', 199, 'NETFLIX.COM'),
    ...['07', '08', '09', '10', '11', '12'].map(mm => cardRow(`10.${mm}.2026`, 169, 'SPOTIFY'))];
  await a.save(fioCsv(rows), [{ index: 0, account: { name: 'Fio' }, from: '2026-07-01', to: '2026-12-20' }]);
  const pred = await until(async () => { const x = (await a.get('/api/vydaje/predplatne')).json; return x.items.length >= 2 && x; }, 'opakované platby');
  assert.deepEqual(pred.items.map(i => [i.name, i.state]).sort(), [['NETFLIX.COM', 'skoncilo'], ['SPOTIFY', 'aktivni']]);
  let m = (await a.get('/api/vydaje/mesic?m=2026-12')).json;
  assert.equal(m.recurringMonthly, pred.monthly, 'skončený Netflix se nepočítá');
  const sp = pred.items.find(i => i.name === 'SPOTIFY');
  await a.post(`/api/vydaje/predplatne/${sp.id}`, { ignored: true });
  m = (await a.get('/api/vydaje/mesic?m=2026-12')).json;
  assert.equal(m.recurringMonthly, 0, 'nehlídaná platba se nepočítá');
  assert.equal((await a.get('/api/vydaje/predplatne')).json.monthly, 0);
});

test('hlídač: „Beru na vědomí“ u skončené platby ji odbude; nehlídaná platba si volbu pamatuje, i když z výpisů zmizí', async t => {
  const a = await app(t);
  const rows = [cardRow('05.07.2026', 199, 'NETFLIX.COM'), cardRow('05.08.2026', 199, 'NETFLIX.COM'), cardRow('05.09.2026', 199, 'NETFLIX.COM'), cardRow('10.12.2026', 50, 'JINY OBCHOD')];
  const imp = await a.save(fioCsv(rows), [{ index: 0, account: { name: 'Fio' }, from: '2026-07-01', to: '2026-12-20' }]);
  const nf = await until(async () => (await a.get('/api/vydaje/predplatne')).json.items.find(i => i.name === 'NETFLIX.COM'), 'Netflix');
  assert.deepEqual([nf.state, nf.needsAck], ['skoncilo', true]);
  const r = await a.post(`/api/vydaje/predplatne/${nf.id}`, { seen: true });
  assert.equal(r.status, 200, r.text);
  const after = (await a.get('/api/vydaje/predplatne')).json.items.find(i => i.id === nf.id);
  assert.equal(after.needsAck, false, 'skončená platba je vzatá na vědomí');
  assert.ok(!(await a.get('/api/dnes')).json.items.some(i => i.id === `vydaje:konec:${nf.id}`));

  // nehlídat → vrácení importu (platba z hlídače zmizí) → nové nahrání: volba „nehlídat“ zůstala
  await a.post(`/api/vydaje/predplatne/${nf.id}`, { ignored: true });
  await a.sudo();
  await a.del(`/api/vydaje/importy/${imp.importId}`);
  await until(async () => !(await a.get('/api/vydaje/predplatne')).json.items.some(i => i.state !== 'neaktivni'), 'platby zmizely');
  await a.save(fioCsv(rows), [{ index: 0, accountId: (await a.accounts())[0].id, from: '2026-07-01', to: '2026-12-20' }]);
  const back = await until(async () => (await a.get('/api/vydaje/predplatne')).json.items.find(i => i.name === 'NETFLIX.COM' && i.state === 'skoncilo'), 'Netflix znovu');
  assert.deepEqual([back.id, back.ignored, back.needsAck], [nf.id, true, false]);
});

test('PDF návrh: originál z Dokumentů, nejistá pole po jednotlivých údajích, opravy před uložením a kontrola součtu', async t => {
  const a = await app(t, { ai: true });
  const p = (await a.preview(Buffer.from('%PDF-1.7\nvymyšlený výpis'), 'vypis.pdf')).json;
  const r = await a.post(`/api/vydaje/import/${p.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  const imp = (await a.get('/api/vydaje/importy')).json[0];
  a.state.texts.set(imp.docId, 'Výpis z účtu 19-123457/0800\n03.06.2026 Obchod Příklad -349,50\n04.06.2026 Kavárna U Příkladu -100,00\nPočáteční zůstatek 1 000,00 Konečný zůstatek 550,50');
  const statement = { account: '19-123457/0800', currency: 'CZK', opening: 1000, closing: 550.5, from: '2026-06-01', to: '2026-06-30', txns: [
    { date: '2026-06-03', amount: -349.5, counterName: 'Obchod Příklad', message: 'Platba kartou' },
    { date: '2026-06-14', amount: -100, counterName: 'Kavárna U Prikladu', message: 'Platba kartou' },
  ] };
  await a.ctx.col('documents').patch(imp.docId, { ai: { status: 'hotovo', data: { kind: 'vypis', statement }, unsure: ['statement.txns[1].date', 'statement.txns[1].counterName'] } });
  const navrh = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${imp.id}`)).json; return x.state === 'navrh' && x; }, 'návrh');
  assert.match(navrh.source.text, /Kavárna U Příkladu -100,00/);
  assert.equal(navrh.source.docId, imp.docId);
  assert.deepEqual(navrh.proposal.txns.map(x => x.unsureFields ?? []), [[], ['booked', 'counterName']]);

  // oprava musí mít stejný počet pohybů a sedět se zůstatky
  assert.equal((await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'PDF' }, txns: [{ booked: '2026-06-03', amount: -349.5, counterName: 'Obchod Příklad', vs: null }] })).json.code, 'INVALID');
  const wrong = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'PDF' }, txns: [
    { booked: '2026-06-03', amount: -349.5, counterName: 'Obchod Příklad', vs: null }, { booked: '2026-06-04', amount: -10, counterName: 'Kavárna U Příkladu', vs: null }] });
  assert.equal(wrong.json.code, 'BALANCE');
  assert.equal((await a.accounts()).length, 0, 'nic se neuložilo');
  const ok = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'PDF' }, txns: [
    { booked: '2026-06-03', amount: -349.5, counterName: 'Obchod Příklad', vs: null }, { booked: '2026-06-04', amount: -100, counterName: 'Kavárna U Příkladu', vs: null }] });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual((await a.txns()).map(x => [x.date, x.counterName, x.amount]).sort(), [['2026-06-03', 'Obchod Příklad', -349.5], ['2026-06-04', 'Kavárna U Příkladu', -100]]);
});
