// Regrese z revize knihoven výpisů: hlídač zdražení posuzuje poslední souvislý úsek řady (vynechaný měsíc ani skokové
// zdražení platbu z hlídače nevyřadí) a hotovost se nepozná podle náhodného slova ve zprávě převodu.
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectRecurring } from '../../finterm-terminal/hooks/moje/lib/bank/analyze.js';
import { parseFile } from '../../finterm-terminal/hooks/moje/lib/bank/parse.js';
import { categorize } from '../../finterm-terminal/hooks/moje/lib/bank/categorize.js';
import { kindOf } from '../../finterm-terminal/hooks/moje/lib/bank/text.js';

const pay = (id, date, amount, o = {}) => ({ id, accountId: 'a', date, booked: date, amount, currency: 'CZK', czk: amount, kind: 'prevod', counterName: 'Energie Příklad', counterAccount: '35-4000000002/0100', category: 'energie', by: 'pravidlo', ...o });
const card = (id, date, amount = -199, merchant = 'NETFLIX.COM') => ({ id, accountId: 'a', date, booked: date, amount, currency: 'CZK', czk: amount, kind: 'karta', merchant, category: 'predplatne', by: 'pravidlo' });
const brief = list => list.map(r => ({ name: r.name, period: r.period, state: r.state, rise: r.rise, last: r.lastAmount, prev: r.prevAmount }));

test('hlídač: skokové zdražení zálohy o víc než 50 % platbu z hlídače nevyřadí', () => {
  const base = [pay('e1', '2026-06-15', -1500), pay('e2', '2026-07-15', -1500), pay('e3', '2026-08-15', -1500), pay('e4', '2026-09-15', -1500), pay('e5', '2026-10-15', -2500)];
  assert.deepEqual(brief(detectRecurring(base, { today: '2026-10-20' })), [{ name: 'Energie Příklad', period: 30, state: 'aktivni', rise: true, last: 250000, prev: 150000 }]);
  const nov = [...base, pay('e6', '2026-11-15', -2500)];
  assert.deepEqual(brief(detectRecurring(nov, { today: '2026-11-20' })), [{ name: 'Energie Příklad', period: 30, state: 'aktivni', rise: true, last: 250000, prev: 150000 }]);
  const dec = [...nov, pay('e7', '2026-12-15', -2500)];
  const r = detectRecurring(dec, { today: '2026-12-20' });
  assert.deepEqual(brief(r), [{ name: 'Energie Příklad', period: 30, state: 'aktivni', rise: true, last: 250000, prev: 150000 }]);
  assert.equal(r[0].monthly, 250000);
});

test('hlídač: jeden vynechaný měsíc (nebo chybějící výpis) řadu nepřeruší; delší přestávka začne řadu znovu', () => {
  const months = ['01', '02', '03', '04', '05', '06', '08', '09', '10', '11', '12'];
  const r = detectRecurring(months.map((m, i) => card(`n${i}`, `2026-${m}-05`)), { today: '2026-12-20' });
  assert.deepEqual(brief(r), [{ name: 'NETFLIX.COM', period: 30, state: 'aktivni', rise: false, last: 19900, prev: 19900 }]);
  assert.equal(r[0].cycles, 11);
  // půl roku pauza, pak znovu tři měsíce: posuzuje se jen nový úsek (nová pravidelná platba)
  const pause = [...['2025-01-05', '2025-02-05', '2025-03-05'], ...['2026-10-05', '2026-11-05', '2026-12-05']].map((d, i) => card(`p${i}`, d));
  const p = detectRecurring(pause, { today: '2026-12-20' });
  assert.deepEqual(p.map(x => [x.period, x.cycles, x.firstDate, x.isNew]), [[30, 3, '2026-10-05', true]]);
});

test('hlídač: platba co 14 dní není týdenní s vynechanými týdny; nahodilé částky dál opakovanou platbou nejsou', () => {
  const two = ['2026-09-01', '2026-09-15', '2026-09-29', '2026-10-13', '2026-10-27', '2026-11-10'].map((d, i) => card(`b${i}`, d, -50, 'UKLID PRIKLAD'));
  assert.deepEqual(detectRecurring(two, { today: '2026-11-15' }).map(x => x.period), [14]);
  const random = [['2026-08-10', -2000], ['2026-09-10', -5000], ['2026-10-10', -1000], ['2026-11-10', -3500]].map(([d, v], i) => pay(`r${i}`, d, v, { category: 'ostatni' }));
  assert.deepEqual(detectRecurring(random, { today: '2026-11-15' }), []);
  // třikrát po sobě nová cena po jediné staré: zatím nejasné, bez hlášení
  const short = [pay('s1', '2026-09-15', -1500), pay('s2', '2026-10-15', -2500), pay('s3', '2026-11-15', -2500)];
  assert.deepEqual(detectRecurring(short, { today: '2026-11-20' }), []);
});

test('hotovost: zpráva převodu se slovem „výběr“ nebo „bankomat“ není výběr hotovosti', () => {
  const csv = ['"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"',
    '"2900000001";"02.06.2026";"-12000";"CZK";"123456789";"0800";"Záloha – výběrové řízení na kuchyň";"";"Bezhotovostní platba"',
    '"2900000001";"03.06.2026";"-800";"CZK";"222333444";"0100";"Oprava bankomatu u chaty, faktura 15";"";"Bezhotovostní platba"',
    '"2900000001";"04.06.2026";"-2500";"CZK";"555666777";"0300";"Výběr dovolené – záloha";"";"Bezhotovostní platba"',
    '"2900000001";"09.06.2026";"-2000";"CZK";"";"";"Výběr z bankomatu: ATM PRIKLAD, PRAHA, CZ, dne 9.6.2026, částka 2000.00 CZK";"";"Karetní transakce"'].join('\n');
  const st = parseFile(Buffer.from(csv)).statements[0];
  assert.deepEqual(st.txns.map(t => [t.kind, categorize(t).category === 'hotovost']), [['prevod', false], ['prevod', false], ['prevod', false], ['hotovost', true]]);
  // druh podle typu u banky a celého spojení ve zprávě bez protiúčtu
  assert.equal(kindOf('Výběr hotovosti', '', -10000), 'hotovost');
  assert.equal(kindOf('', 'ATM withdrawal Praha', -10000), 'hotovost');
  assert.equal(kindOf('', 'Výběr z bankomatu Praha', -10000), 'hotovost');
  assert.equal(kindOf('', 'Výběr z bankomatu Praha', -10000, '123456789/0800'), 'prevod', 's protiúčtem jde o převod');
  assert.equal(kindOf('', 'výběrové řízení', -10000), 'prevod');
  assert.equal(kindOf('', 'Oprava bankomatu', -10000), 'prevod');
});
