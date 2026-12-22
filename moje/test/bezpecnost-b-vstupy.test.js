// Bezpečnostní opravy B – rozbor cizích vstupů (B3-BEZP-VSTUPY-1 až 5): žádný soubor ani e-mail nesmí kvadratickým
// časem nebo pamětí zastavit hlavní vlákno. Časové meze jsou volné (desetinásobek a víc oproti opravenému kódu),
// původní kód je na stejných vstupech překračuje o řád.
import test from 'node:test';
import assert from 'node:assert/strict';
import { microdata } from '../../finterm-terminal/hooks/moje/lib/mail/travel.js';
import { parseParams } from '../../finterm-terminal/hooks/moje/lib/mail/mime.js';
import { parseFile } from '../../finterm-terminal/hooks/moje/lib/bank/parse.js';
import { splitCsv } from '../../finterm-terminal/hooks/moje/lib/bank/csv.js';
import { readXlsx } from '../../finterm-terminal/hooks/moje/lib/bank/xlsx.js';
import { parseCsv } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi/pece.js';
import { mergeStatements } from '../../finterm-terminal/hooks/moje/lib/mod/vydaje/importer.js';

const timed = fn => {
  const t0 = performance.now();
  let out, err;
  try { out = fn(); } catch (e) { err = e; }
  return { ms: performance.now() - t0, out, err };
};

test('B3-VSTUPY-1: mikrodata s itemprop o 20 000 slovech doběhnou rychle, __proto__ nemění prototyp', () => {
  const html = `<div itemscope itemtype="http://schema.org/EventReservation"><meta itemprop="${'a '.repeat(20_000)}" content="x"></div>`;
  const r = timed(() => microdata(html));
  assert.ifError(r.err);
  assert.ok(r.ms < 1000, `mikrodata trvala ${Math.round(r.ms)} ms`);
  // běžná data dál fungují: opakovaná vlastnost je pole
  const ok = microdata('<div itemscope itemtype="http://schema.org/FlightReservation"><span itemprop="reservationNumber">AB12</span><meta itemprop="x" content="1"><meta itemprop="x" content="2"><meta itemprop="x" content="3"></div>');
  assert.equal(ok[0].reservationNumber, 'AB12');
  assert.deepEqual(ok[0].x, ['1', '2', '3']);
  const evil = microdata('<div itemscope itemtype="http://schema.org/Thing"><meta itemprop="__proto__ constructor" content="x"><div itemprop="__proto__" itemscope itemtype="http://schema.org/Evil"></div></div>');
  assert.equal(Object.getPrototypeOf(evil[0]), Object.prototype);
  assert.equal(Object.hasOwn(evil[0], 'constructor'), false);
});

test('B3-VSTUPY-2: CSV s uvozovkami uprostřed buňky („x\\"x\\"…“) se rozebere v lineárním čase (výpis i péče)', () => {
  const bank = Buffer.from('Datum;Castka\n1.1.2026;' + 'x"'.repeat(75_000) + '\n', 'utf8');
  const r1 = timed(() => parseFile(bank));
  assert.ok(r1.ms < 1500, `parseFile trval ${Math.round(r1.ms)} ms`);
  const r2 = timed(() => parseCsv('Datum;Kod\n1.1.2026;' + 'x"'.repeat(150_000) + '\n', ';'));
  assert.ifError(r2.err);
  assert.ok(r2.ms < 1500, `parseCsv péče trval ${Math.round(r2.ms)} ms`);
  // chování buněk se nemění: uvozovky jen na začátku (i po mezerách), "" uvnitř
  assert.deepEqual(splitCsv('a; "b;c" ;"d""e"\n', ';'), [['a', 'b;c ', 'd"e']]);
  assert.deepEqual(parseCsv('a; "b;c";x"y\n', ';'), [['a', 'b;c', 'x"y']]);
});

// minimální ZIP (metoda stored) jen s listem sešitu
function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function zipStored(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const n = Buffer.from(name), crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data); centrals.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

test('B3-VSTUPY-3: XLSX s řídkými buňkami ve sloupci ALL skončí chybou ZIP_TOO_LARGE, ne statisíci hustých řádků', () => {
  let rows = '';
  for (let i = 1; i <= 20_000; i++) rows += `<row r="${i}"><c r="ALL${i}"/></row>`;
  const sheet = Buffer.from(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`);
  const zip = zipStored({ 'xl/worksheets/sheet1.xml': sheet });
  const r = timed(() => readXlsx(zip));
  assert.equal(r.err?.code, 'ZIP_TOO_LARGE', `výsledek: ${r.err?.code ?? `${r.out?.length} řádků`}`);
  // malý sešit se přečte dál
  const small = zipStored({ 'xl/worksheets/sheet1.xml': Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Datum</t></is></c><c r="C1" t="inlineStr"><is><t>Castka</t></is></c></row></sheetData></worksheet>') });
  assert.deepEqual(readXlsx(small), [['Datum', '', 'Castka']]);
});

test('B3-VSTUPY-4: navazující výpisy ABO se slučují bez kopie pohybů a kontrola běží jednou za řetěz', () => {
  const N = 4000, list = [];
  const day = i => new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
  for (let i = 0; i < N; i++) {
    list.push({
      format: 'gpc', bank: 'kb', account: '2000145399/0800', currency: 'CZK', opening: i * 100, closing: (i + 1) * 100,
      period: { from: day(i), to: day(i) }, txns: [{ amount: 100, booked: day(i), currency: 'CZK' }], skipped: [], expectedCount: 1,
      check: { balance: true, diff: 0, count: true, running: null },
    });
  }
  let calls = 0;
  const check = st => { calls++; const sum = st.txns.reduce((a, t) => a + t.amount, 0); return { balance: st.opening + sum === st.closing, diff: st.opening + sum - st.closing, count: null, running: null }; };
  const r = timed(() => mergeStatements(list, check));
  assert.ifError(r.err);
  assert.equal(r.out.length, 1);
  assert.equal(r.out[0].txns.length, N);
  assert.equal(r.out[0].merged, N);
  assert.deepEqual([r.out[0].opening, r.out[0].closing, r.out[0].period], [0, N * 100, { from: day(0), to: day(N - 1) }]);
  assert.equal(r.out[0].check.balance, true);
  assert.equal(r.out[0].check.count, true);
  assert.equal(calls, 1, 'kontrola sloučeného výpisu má běžet jednou');
  assert.equal(list[0].txns.length, 1, 'vstupní výpis se nemění');
});

test('B3-VSTUPY-5: parametry hlavičky „a;a;a;…;x=1“ se rozeberou bez opakovaného hledání do konce', () => {
  const r = timed(() => parseParams('text/plain' + ';a'.repeat(150_000) + ';x=1'));
  assert.ifError(r.err);
  assert.ok(r.ms < 400, `parseParams trval ${Math.round(r.ms)} ms`);
  const ok = parseParams('text/plain; format=flowed; charset="utf-8"; name*0=a; name*1=b.txt');
  assert.equal(ok.value, 'text/plain');
  assert.equal(ok.params.charset, 'utf-8');
  assert.equal(ok.params.name, 'ab.txt');
});
