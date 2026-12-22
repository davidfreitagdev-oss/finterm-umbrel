// Bankovní výpisy bez serveru: všechny syntetické vzory (fixtures/bank) musí dát přesně
// výsledek podle *.ocekavano.json, převody čísel, částek a dat, limity XLSX a odmítnutí nebezpečného XML.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parseFile, parseWithMapping } from '../../finterm-terminal/hooks/moje/lib/bank/parse.js';
import { ImportError, account, accountValid, cents, fromInternal, ibanValid, isoDate, toInternal } from '../../finterm-terminal/hooks/moje/lib/bank/text.js';
import { openZip, readXlsx } from '../../finterm-terminal/hooks/moje/lib/bank/xlsx.js';
import { parseCnb, createRates } from '../../finterm-terminal/hooks/moje/lib/bank/cnb.js';
import { keysFor } from '../../finterm-terminal/hooks/moje/lib/mod/vydaje/importer.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bank');
const read = f => fs.readFileSync(path.join(DIR, f));
const MANIFEST = JSON.parse(read('manifest.json')).soubory;
// názvy polí podkladu → názvy v aplikaci
const TXN = { id: 'bankId', zauctovano: 'booked', provedeno: 'executed', castka: 'amount', mena: 'currency', puvCastka: 'origAmount', puvMena: 'origCurrency', druh: 'kind', protiucet: 'counterAccount', protistrana: 'counterName', obchodnik: 'merchant', mesto: 'city', vs: 'vs', ks: 'ks', ss: 'ss', zprava: 'message', typBanky: 'bankType' };
const STMT = { ucet: 'account', mena: 'currency', pocatek: 'opening', konec: 'closing', vnitrniCisla: 'internalNumbers', kodovaniStorna: 'reversalTable' };
const asRef = t => Object.fromEntries(Object.entries(TXN).map(([ref, mine]) => [ref, t[mine]]));

test('všech 21 vzorů z manifest.json dá přesně očekávaný výsledek', () => {
  assert.equal(MANIFEST.length, 21);
  for (const { soubor } of MANIFEST) {
    const r = parseFile(read(soubor));
    const expected = JSON.parse(read(soubor.replace(/\.[^.]+$/, '.ocekavano.json')));
    assert.equal(r.type, 'statements', soubor);
    assert.equal(r.statements.length, expected.length, `${soubor}: počet výpisů`);
    expected.forEach((exp, i) => {
      const st = r.statements[i];
      for (const [k, v] of Object.entries(exp)) {
        if (k === 'pohyby') {
          assert.equal(st.txns.length, v.length, `${soubor}: počet pohybů`);
          v.forEach((p, j) => assert.deepEqual(asRef(st.txns[j]), p, `${soubor}: pohyb ${j + 1}`));
        } else if (k === 'vynechano') assert.equal(st.skipped.length, v, `${soubor}: vynechané řádky`);
        else assert.deepEqual(st[STMT[k]], v, `${soubor}: ${k}`);
      }
      // kontrola zůstatků: počátek + součet pohybů = konec, kde soubor zůstatky má
      if (Number.isInteger(st.opening) && Number.isInteger(st.closing)) assert.equal(st.check.balance, true, `${soubor}: zůstatky`);
      assert.notEqual(st.check.running, false, `${soubor}: průběžné zůstatky`);
    });
  }
});

test('kódování: George UTF-16, KB+ a mBank windows-1250, Fio UTF-8 s BOM; souhrn červen má oba účty', () => {
  assert.equal(parseFile(read('csas-george.csv')).encoding, 'utf-16le');
  assert.equal(parseFile(read('kb-plus.csv')).encoding, 'windows-1250');
  assert.equal(parseFile(read('mbank.csv')).encoding, 'windows-1250');
  assert.equal(parseFile(read('fio-vypis.csv')).encoding, 'utf-8-bom');
  assert.equal(parseFile(read('revolut.xlsx')).encoding, 'xlsx');
  const sum = JSON.parse(read('souhrn-cerven.ocekavano.json'));
  assert.deepEqual(sum.soubory.map(f => parseFile(read(f)).statements[0].account), sum.vlastniUcty);
});

test('překryv výpisů bez ID: fio-pohyby-a/b v obou pořadích, tři stejné jízdenky zůstanou tři', () => {
  const keys = f => keysFor('ucet1', 'CZK', 'fio-pohyby', parseFile(read(f)).statements[0].txns).map(k => k.key);
  for (const [first, second] of [['fio-pohyby-a.csv', 'fio-pohyby-b.csv'], ['fio-pohyby-b.csv', 'fio-pohyby-a.csv']]) {
    const db = new Set();
    const add = list => list.filter(k => !db.has(k) && db.add(k)).length;
    assert.equal(add(keys(first)), 5, `${first}: první import`);
    assert.equal(add(keys(second)), 1, `${first}: druhý import přidá jen SHELL`);
    assert.equal(add(keys(first)), 0, `${first}: opakovaný import`);
  }
  const a = parseFile(read('fio-pohyby-a.csv')).statements[0].txns;
  assert.equal(a.filter(t => t.merchant === 'DPP PID LITACKA').length, 3);
  // klíč s ID banky platí jen v rámci druhu exportu, obsah bez ID nezávisí na pořadí řádků
  assert.notEqual(keysFor('u', 'CZK', 'abo', [{ bankId: '1' }])[0].key, keysFor('u', 'CZK', 'kb-plus', [{ bankId: '1' }])[0].key);
  assert.equal(keysFor('u', 'CZK', 'fio-vypis', [{ bankId: '1' }])[0].key, keysFor('u', 'CZK', 'fio-api', [{ bankId: '1' }])[0].key);
});

test('čísla účtů: vnitřní formát ABO, sjednocení zápisu, modulo 11 a IBAN', () => {
  assert.equal(toInternal('0000008271917036'), '6031827197000000');
  assert.equal(fromInternal('6031827197000000'), '0000008271917036');
  assert.equal(toInternal('0000000013825001'), '1002001385000000');
  assert.deepEqual([account('CZ0001000000194000000001'), account('0000194000000001', '0100'), account('19-4000000001/0100'), account('0004000000002', '0800')],
    ['19-4000000001/0100', '19-4000000001/0100', '19-4000000001/0100', '4000000002/0800']);
  assert.equal(account('516800XXXXXX0000'), null, 'maska karty není účet');
  assert.equal(account('DE00000000000000000000'), 'DE00000000000000000000');
  // úřední příklad ČNB: 19-2000145399/0800 projde, záměna číslic ne
  assert.equal(accountValid('19-2000145399/0800'), true);
  assert.equal(accountValid('19-2000145398/0800'), false);
  assert.equal(accountValid('DE89370400440532013000'), null, 'cizí IBAN se modulem 11 nekontroluje');
  assert.equal(ibanValid('DE89370400440532013000'), true);
  assert.equal(ibanValid('CZ0001000000194000000001'), false);
});

test('částky bez float a data v různých zápisech', () => {
  assert.deepEqual(['1 234,5', '-1.234,56', '1,234.56', '-312,90 CZK', '(12,00)', '12-', '0,005', 'abc', '-0,00', '1 500,00', '−42,10'].map(cents),
    [123450, -123456, 123456, -31290, -1200, -1200, 1, null, 0, 150000, -4210]);
  assert.deepEqual(['1. 6. 2026', '31.02.2026', '02/06/2026', '12-06-2026', '2026-06-03 08:36:06', '20260605000000', '08.06.2026 14:23'].map(d => isoDate(d)),
    ['2026-06-01', null, '2026-06-02', '2026-06-12', '2026-06-03', '2026-06-05', '2026-06-08']);
  assert.equal(isoDate('06/12/2026', 'mdy'), '2026-06-12');
});

test('úřední příklad GPC z dokumentace Fio', () => {
  const gpc = ['0740000002400222222' + 'Novák, Jan'.padEnd(20) + '26061200000000019500+00000000019501+00000000000100-000000000001010000300612' + 'FIO'.padEnd(14),
    '0750000002400222222' + '0000002900233333' + '0001148734530' + '000000000100' + '2' + '0000000000' + '0020100558' + '0000000000' + '260612' + 'Novák, Pavel'.padEnd(20) + '0' + '0203' + '260612'].join('\r\n');
  const st = parseFile(Buffer.from(gpc, 'utf8')).statements[0];
  const t = st.txns[0];
  assert.deepEqual([st.account, st.opening, st.closing, t.bankId, t.amount, t.counterAccount, t.ks, t.booked], ['2400222222/2010', 19500, 19501, '1148734530', 100, '2900233333/2010', '558', '2012-06-26']);
});

test('odmítnutí: DOCTYPE v XML, neznámé XML, prázdný a velký soubor, měna bez haléřů; PDF jde jen přes AI', () => {
  const err = (buf, code) => assert.throws(() => parseFile(Buffer.from(buf)), e => e instanceof ImportError && e.code === code, code);
  err('<?xml version="1.0"?><!DOCTYPE a [<!ENTITY b "c">]><Document/>', 'XML_DOCTYPE');
  err('<?xml version="1.0"?><html><body/></html>', 'UNKNOWN_XML');
  err('', 'EMPTY');
  assert.throws(() => parseFile(Buffer.alloc(10 * 1024 * 1024 + 1, 32)), e => e.code === 'TOO_LARGE');
  err('Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCARD_PAYMENT,Current,2026-06-03 08:36:06,2026-06-04 03:12:33,Ramen,-1500,0,JPY,COMPLETED,10\n', 'CURRENCY');
  assert.equal(parseFile(Buffer.from('%PDF-1.7\nvýpis')).type, 'pdf');
  // neúplné nebo poškozené ABO
  err('0740000001110000002VZOROVÁ JANA        310526000000005000XX+', 'ABO_INVALID');
});

test('neznámý CSV: návrh rolí, přiřazení sloupců a čtení podle něj', () => {
  const csv = 'Účet;Den;Popis platby;Suma;Měna;VS\n123/0800;03.06.2026;Kavárna U Příkladu;-89,50;CZK;\n123/0800;05.06.2026;Výplata;25 000,00;CZK;2026\n';
  const r = parseFile(Buffer.from(csv));
  assert.equal(r.type, 'mapping');
  assert.deepEqual(r.header, ['Účet', 'Den', 'Popis platby', 'Suma', 'Měna', 'VS']);
  assert.equal(r.suggestion.date, 1);
  assert.equal(r.suggestion.amount, 3);
  assert.equal(r.suggestion.vs, 5);
  assert.equal(r.sample.length, 2);
  const st = parseWithMapping(Buffer.from(csv), { delimiter: ';', headerIndex: 0, columns: { date: 1, amount: 3, currency: 4, counterName: 2, vs: 5 }, dateOrder: 'dmy', decimal: ',', expense: 'sign', currency: 'CZK' }).statements[0];
  assert.deepEqual(st.txns.map(t => [t.booked, t.amount, t.counterName ?? t.merchant, t.vs]), [['2026-06-03', -8950, 'Kavárna U Příkladu', null], ['2026-06-05', 2500000, 'Výplata', '2026']]);
  // uložený profil se použije bez ptaní
  const again = parseFile(Buffer.from(csv), { profiles: [{ id: 'p1', fingerprint: r.fingerprint, delimiter: ';', columns: { date: 1, amount: 3 }, dateOrder: 'dmy', decimal: ',', expense: 'sign', currency: 'CZK' }] });
  assert.equal(again.type, 'statements');
  assert.equal(again.statements[0].txns.length, 2);
  // dva sloupce výdaj/příjem a směr
  const two = parseWithMapping(Buffer.from('Datum,Výdaj,Příjem\n2026-06-01,12.50,\n2026-06-02,,100.00\n'), { delimiter: ',', headerIndex: 0, columns: { date: 0, debit: 1, credit: 2 }, dateOrder: 'ymd', decimal: '.', expense: 'two', currency: 'EUR' });
  assert.deepEqual(two.statements[0].txns.map(t => [t.amount, t.currency]), [[-1250, 'EUR'], [10000, 'EUR']]);
  assert.throws(() => parseFile(Buffer.from('1;2;3\n4;5;6\n')), e => e.code === 'UNKNOWN_FORMAT');
});

/* ---------- ZIP a XLSX ---------- */

function zip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const { name, data, method = 8, size } of entries) {
    const packed = method === 8 ? zlib.deflateRawSync(data) : data, n = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(method, 8);
    head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(size ?? data.length, 22); head.writeUInt16LE(n.length, 26);
    locals.push(head, n, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(method, 10);
    c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(size ?? data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

test('XLSX: zip bomby a podvržené velikosti skončí chybou, ne zaplněnou pamětí', () => {
  const big = Buffer.alloc(5 * 1024 * 1024, 0x41);
  const limits = { maxEntries: 10, maxEntry: 1024 * 1024, maxTotal: 2 * 1024 * 1024, maxRatio: 400 };
  assert.throws(() => openZip(zip([{ name: 'a.xml', data: big }]), limits), e => e.code === 'ZIP_TOO_LARGE', 'deklarovaná velikost nad limit');
  // centrální adresář lže (1 kB), data se rozbalí na 5 MB: maxOutputLength rozbalení utne
  const liar = openZip(zip([{ name: 'a.xml', data: big, size: 1024 }]), limits);
  assert.throws(() => liar.read('a.xml'), e => e.code === 'ZIP_TOO_LARGE');
  assert.throws(() => openZip(zip(Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, data: Buffer.from('x'), method: 0 }))), limits), e => e.code === 'ZIP_TOO_LARGE');
  assert.throws(() => openZip(Buffer.from('PK nic')), e => e.code === 'ZIP_INVALID');
  // sešit bez známých sloupců
  const sheet = '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Něco</t></is></c></row></sheetData></worksheet>';
  assert.throws(() => parseFile(zip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet) }])), e => e.code === 'UNKNOWN_FORMAT');
  const rows = readXlsx(read('revolut.xlsx'));
  assert.deepEqual(rows[0].slice(0, 3), ['Type', 'Product', 'Started Date']);
  assert.equal(rows[1][2], '2026-06-01 10:00:00', 'sériové datum Excelu');
});

/* ---------- kurzy ČNB ---------- */

const CNB = '18.12.2026 #245\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|24,330\nJaponsko|jen|100|JPY|15,512\n';

test('kurzy ČNB: rozbor souboru, dělení množstvím, mezipaměť a veřejný režim', async () => {
  const p = parseCnb(CNB);
  assert.equal(p.date, '2026-12-18');
  assert.equal(p.rates.get('EUR'), 24.33);
  assert.equal(p.rates.get('JPY'), 0.15512);
  assert.equal(parseCnb('nesmysl'), null);
  const calls = [];
  const rates = createRates(async (url, o) => { calls.push([url, o.mode]); return { ok: true, buffer: async () => Buffer.from(CNB) }; });
  assert.deepEqual(await rates.getRate('2026-12-20', 'EUR'), { rate: 24.33, date: '2026-12-18' });
  await rates.getRate('2026-12-20', 'JPY');
  assert.deepEqual(calls, [['https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt?date=20.12.2026', 'public']]);
  assert.equal(await rates.getRate('2026-12-20', 'XYZ'), null);
});
