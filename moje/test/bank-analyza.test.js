// Kategorizace podle kategorie.json, měsíční přehled (červen ze dvou účtů s převodem a vratkou), hlídač zdražení a návrhy převodů.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFile } from '../../finterm-terminal/hooks/moje/lib/bank/parse.js';
import { fromCents } from '../../finterm-terminal/hooks/moje/lib/bank/text.js';
import { categorize, cleanMerchant, typeOf } from '../../finterm-terminal/hooks/moje/lib/bank/categorize.js';
import { detectRecurring, monthCoverage, monthSummary, proposePairs, yearSummary } from '../../finterm-terminal/hooks/moje/lib/bank/analyze.js';
import { categorizeAll, ownKeys } from '../../finterm-terminal/hooks/moje/lib/mod/vydaje/importer.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bank');
const read = f => fs.readFileSync(path.join(DIR, f));

const k = (name, amount = -1000, kind = 'karta', message = '') => categorize({ merchant: kind.startsWith('karta') ? name : null, counterName: kind.startsWith('karta') ? null : name, amount, kind, message }).category;

test('kategorie.json: 61 smyšlených názvů včetně nejdelší shody a slov jen u karty', () => {
  const cases = [['ALBERT 1234 PRAHA', 'potraviny'], ['DEKUJEME, ROHLIK.CZ', 'potraviny'], ['Lidl dekuje za nakup', 'potraviny'], ['TESCO EXTRA', 'potraviny'], ['Bolt Food', 'restaurace'], ['BOLT.EU/O/2606', 'doprava'], ['WOLT', 'restaurace'], ['MCDONALDS 45', 'restaurace'], ['GOPAY *KAVARNA MISTO', 'restaurace'], ['SumUp *Cukrarna Ema', 'restaurace'], ['SHELL 1234', 'auto'], ['MOL 220 BRNO', 'auto'], ['TANK ONO', 'auto'], ['DR.MAX LEKARNA', 'zdravi'], ['BENU Lékárna Praha', 'zdravi'], ['DM DROGERIE MARKT', 'drogerie'], ['ROSSMANN 55', 'drogerie'], ['H&M PRAHA', 'obleceni'], ['C&A', 'obleceni'], ['ZALANDO', 'obleceni'], ['IKEA PRAHA ZLICIN', 'domacnost'], ['OBI 022', 'domacnost'], ['ALZA.CZ', 'nakupy'], ['AMZN Mktp DE*AB1', 'nakupy'], ['NETFLIX.COM', 'predplatne'], ['APPLE.COM/BILL', 'predplatne'], ['GOOGLE *YouTubePremium', 'predplatne'], ['CINEMA CITY FLORA', 'volny-cas'], ['O2 ARENA', 'volny-cas'], ['STEAMGAMES.COM 425', 'volny-cas'], ['BOOKING.COM', 'cestovani'], ['RYANAIR', 'cestovani'], ['Hracky Dracik', 'rodina'], ['O2 Czech Republic a.s.', 'telekomunikace', -500, 'prevod'], ['T-Mobile Czech Republic', 'telekomunikace', -500, 'prevod'], ['Tesco Mobile', 'telekomunikace'], ['ČEZ Prodej, a.s.', 'energie', -500, 'prevod'], ['Pražská energetika, a.s.', 'energie', -500, 'prevod'], ['PRE', 'energie', -500, 'prevod'], ['PRE point', 'auto'], ['Severočeské vodovody', 'energie', -500, 'prevod'], ['Kooperativa pojišťovna', 'pojisteni', -500, 'prevod'], ['Všeobecná zdravotní pojišťovna', 'poplatky', -500, 'prevod'], ['Finanční úřad', 'poplatky', -500, 'prevod'], ['SVJ Ukázková 1', 'bydleni', -500, 'prevod'], ['Jan Neznámý', 'bydleni', -500, 'prevod', 'Nájem červen'], ['Albert Hruška', 'ostatni', -500, 'prevod'], ['Marie Koudelková', 'ostatni', -500, 'prevod'], ['Ukázková firma', 'mzda', 500, 'prevod', 'Mzda 05/2026'], ['Karel Zkušební', 'prijem', 500, 'prevod', 'Dluh'], ['ALZA.CZ', 'nakupy', 500, 'karta-vratka'], ['Revolut**1234*', 'prevod'], ['XTB S.A.', 'investice', -500, 'prevod'], ['DOPRAVNI PODNIK PRAHA', 'doprava'], ['CD.CZ', 'doprava'], ['PID Litacka', 'doprava'], ['BIPA FILIALE 77', 'drogerie'], ['EASYPARK', 'auto'], ['CESKA POSTA', 'nakupy'], ['Sportisimo', 'volny-cas'], ['Neznamy obchod 77', 'ostatni']];
  assert.equal(cases.length, 61);
  for (const [name, cat, ...rest] of cases) assert.equal(k(name, ...rest), cat, name);
  // pravidlo uživatele má přednost, vlastní účet je převod, druh pohybu z banky rozhoduje dřív než slova
  assert.equal(categorize({ merchant: 'LIDL 456', amount: -100, kind: 'karta' }, { rules: [{ match: 'merchant', value: cleanMerchant('LIDL 789'), category: 'restaurace' }] }).category, 'restaurace');
  assert.equal(categorize({ counterName: 'Jana', counterAccount: '1110000002/5500', amount: -100, kind: 'prevod' }, { own: new Set(['1110000002/5500']) }).category, 'prevod');
  assert.equal(categorize({ kind: 'urok', amount: -5 }).category, 'poplatky');
  assert.equal(categorize({ merchant: 'Revolut**1234*', amount: -100, kind: 'karta' }).unsure, true, 'slovo s příznakem potvrdit je jen návrh');
});

/** Pohyby výpisu jako záznamy kolekce (bez serveru). */
function records(file, accountId) {
  return parseFile(read(file)).statements[0].txns.map((t, i) => ({
    id: `${accountId}-${i}`, accountId, date: t.executed ?? t.booked, booked: t.booked, amount: fromCents(t.amount), currency: t.currency, czk: fromCents(t.amount),
    kind: t.kind, merchant: t.merchant, counterName: t.counterName, counterAccount: t.counterAccount, message: t.message, bankType: t.bankType, vs: t.vs, by: null, category: 'ostatni',
  }));
}

test('měsíc: červen z Fio a RB podle souhrn-cerven.ocekavano.json (převod se nepočítá, vratka snižuje kategorii)', () => {
  const exp = JSON.parse(read('souhrn-cerven.ocekavano.json'));
  const accounts = [{ id: 'fio', name: 'Fio', number: '2900000001/2010', own: true, coverage: [{ from: '2026-06-01', to: '2026-06-30' }] }, { id: 'rb', name: 'RB', number: '1110000002/5500', own: true, coverage: [{ from: '2026-06-01', to: '2026-06-30' }] }];
  assert.deepEqual([...ownKeys(accounts)].sort(), [...exp.vlastniUcty].sort());
  const txns = categorizeAll([...records('fio-vypis.csv', 'fio'), ...records('rb-pohyby.csv', 'rb')], { accounts, rules: [] });
  const byCat = {};
  for (const t of txns) byCat[t.category] = (byCat[t.category] ?? 0) + Math.round(t.czk * 100);
  assert.deepEqual(byCat, exp.podleKategorii);
  const s = monthSummary('2026-06', { txns, accounts, today: '2026-12-22', monthBy: 'zauctovano' });
  assert.equal(s.expenses, exp.vydaje);
  assert.equal(s.income, exp.prijmy);
  assert.equal(s.transfers, exp.prevodySoucet);
  assert.equal(s.left, exp.prijmy - exp.vydaje);
  assert.equal(s.complete, true);
  assert.equal(s.categories.find(c => c.id === 'nakupy').spent, -150000, 'vratka bez nákupu dá kategorii zápornou');
  assert.equal(s.topMerchants[0].name, 'Majitel Bytu');
  assert.equal(s.forecast, null, 'uzavřený měsíc nemá odhad');
  // neúplný měsíc: RB pokrývá jen část června
  const partial = monthSummary('2026-06', { txns, accounts: [accounts[0], { ...accounts[1], coverage: [{ from: '2026-06-08', to: '2026-06-17' }] }], today: '2026-12-22' });
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.incomplete, [{ accountId: 'rb', name: 'RB', from: '2026-06-08', to: '2026-06-17' }]);
  assert.deepEqual(monthCoverage([{ from: '2026-12-01', to: '2026-12-20' }], '2026-12', '2026-12-20'), { full: true, from: '2026-12-01', to: '2026-12-20', days: 20, total: 20 });
  const y = yearSummary('2026', { txns, monthBy: 'zauctovano' });
  assert.equal(y.months[5].expenses, exp.vydaje);
  assert.ok(y.series.length <= 7);
});

const pay = (id, date, amount, o = {}) => ({ id, accountId: 'a', date, booked: date, amount, currency: 'CZK', czk: amount, kind: 'karta', merchant: 'NETFLIX.COM', category: 'predplatne', by: 'pravidlo', ...o });

test('hlídač zdražení: měsíční předplatné, zdražení ≥ 3 % a ≥ 20 Kč, nová a skončená platba, vyúčtování', () => {
  const netflix = [pay('n1', '2026-08-05', -199), pay('n2', '2026-09-05', -199), pay('n3', '2026-10-06', -199), pay('n4', '2026-11-05', -259)];
  const [r] = detectRecurring(netflix, { today: '2026-11-20' });
  assert.equal(r.period, 30);
  assert.equal(r.rise, true);
  assert.equal(r.lastAmount, 25900);
  assert.equal(r.prevAmount, 19900);
  assert.equal(r.monthly, 25900, 'měsíční platba se na měsíc nepřepočítává');
  // 2 % nebo méně než 20 Kč není zdražení
  assert.equal(detectRecurring([...netflix.slice(0, 3), pay('n4', '2026-11-05', -203)], { today: '2026-11-20' })[0].rise, false);
  assert.equal(detectRecurring([pay('a', '2026-08-01', -100), pay('b', '2026-09-01', -100), pay('c', '2026-10-01', -100), pay('d', '2026-11-01', -110)], { today: '2026-11-02' })[0].rise, false, '+10 Kč je pod hranicí 20 Kč');
  // dvě platby nestačí, nepravidelné nákupy s proměnlivou částkou nejsou předplatné
  assert.deepEqual(detectRecurring(netflix.slice(0, 2), { today: '2026-11-20' }), []);
  const lidl = ['2026-10-01', '2026-10-04', '2026-10-09', '2026-10-15', '2026-10-17', '2026-10-24', '2026-10-30'].map((d, i) => pay(`l${i}`, d, -[230, 1240, 89, 560, 1500, 77, 990][i], { merchant: 'LIDL 456', category: 'potraviny' }));
  assert.deepEqual(detectRecurring(lidl, { today: '2026-11-01' }), []);
  // nová platba (3 cykly) a skončená (výpisy pokrývají dobu, kdy měla přijít další)
  assert.equal(r.isNew, false);
  assert.equal(detectRecurring(netflix.slice(1), { today: '2026-11-20' })[0].isNew, true);
  const ended = detectRecurring(netflix.slice(0, 3), { today: '2026-12-20', coverageEnd: new Map([['a', '2026-12-15']]) })[0];
  assert.equal(ended.state, 'skoncilo');
  assert.equal(detectRecurring(netflix.slice(0, 3), { today: '2026-12-20', coverageEnd: new Map([['a', '2026-10-31']]) })[0].state, 'aktivni', 'bez výpisu nejde poznat konec');
  // záloha na energie s ročním vyúčtováním: doplatek se ke řadě přidá, ale cenu neporovnává
  const energy = ['2026-07-15', '2026-08-15', '2026-09-15', '2026-10-15'].map((d, i) => pay(`e${i}`, d, -1850, { kind: 'prevod', merchant: null, counterName: 'ČEZ Prodej', counterAccount: '35-4000000002/0100', category: 'energie' }));
  energy.push(pay('e9', '2026-10-20', -3200, { kind: 'prevod', merchant: null, counterName: 'ČEZ Prodej', counterAccount: '35-4000000002/0100', category: 'energie', message: 'Doplatek vyúčtování 2026' }));
  const [e] = detectRecurring(energy, { today: '2026-10-25' });
  assert.equal(e.rise, false);
  assert.deepEqual(e.settlements, [{ date: '2026-10-20', amount: 320000 }]);
  assert.ok(e.txnIds.includes('e9'));
  // týdenní a roční rozestup
  assert.equal(detectRecurring(['2026-10-01', '2026-10-08', '2026-10-15', '2026-10-22'].map((d, i) => pay(`w${i}`, d, -50, { merchant: 'Kurz jógy' })), { today: '2026-10-23' })[0].period, 7);
  assert.equal(detectRecurring(['2023-03-01', '2024-03-02', '2025-02-28', '2026-03-01'].map((d, i) => pay(`y${i}`, d, -1200, { merchant: 'Pojistka Ukázka', category: 'pojisteni' })), { today: '2026-04-01' })[0].period, 365);
  // cizí měna: porovnává se částka v měně předplatného, ne kolísání kurzu
  const eur = [9.99, 9.99, 9.99, 9.99].map((v, i) => pay(`s${i}`, `2026-0${6 + i}-03`, -[251.2, 249.8, 253.1, 248.9][i], { merchant: 'SPOTIFY AB', origAmount: v, origCurrency: 'EUR' }));
  assert.equal(detectRecurring(eur, { today: '2026-09-10' })[0].rise, false);
});

const series = (dates, amount, o = {}) => dates.map((d, i) => pay(`t${i}`, d, Array.isArray(amount) ? amount[i] : amount, { merchant: 'Nájem Ukázka', category: 'bydleni', ...o }));

test('B-DEN-01: další termín jde podle kalendáře; nájem zaplacený 1. dne se v odhadu měsíce nepočítá dvakrát', () => {
  const rent = series(['2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01'], -14200);
  const recurring = detectRecurring(rent, { today: '2026-12-22' });
  assert.equal(recurring[0].nextDate, '2027-01-01');
  const f = monthSummary('2026-12', { txns: rent, recurring, today: '2026-12-22' }).forecast;
  assert.deepEqual([f.spent, f.recurring, f.total], [1_420_000, 0, 1_420_000]);
  // platba, která v měsíci ještě přijde, v odhadu zůstává
  const late = series(['2026-09-25', '2026-10-25', '2026-11-25'], -500);
  assert.equal(monthSummary('2026-12', { txns: late, recurring: detectRecurring(late, { today: '2026-12-22' }), today: '2026-12-22' }).forecast.recurring, 50_000);
  const next = (dates, today) => { const [r] = detectRecurring(series(dates, -500), { today }); return [r.period, r.nextDate]; };
  assert.deepEqual(next(['2026-11-30', '2026-12-31', '2027-01-31'], '2027-02-01'), [30, '2027-02-28'], 'oříznutí na konec měsíce');
  assert.deepEqual(next(['2026-01-15', '2026-04-15', '2026-07-15', '2026-10-15'], '2026-10-20'), [91, '2027-01-15'], 'čtvrtletní');
  assert.deepEqual(next(['2022-03-01', '2023-03-01', '2024-03-01'], '2024-03-05'), [365, '2025-03-01'], 'roční');
  assert.deepEqual(next(['2026-10-01', '2026-10-15', '2026-10-29'], '2026-10-30'), [14, '2026-11-12'], 'čtrnáctidenní po dnech');
});

test('B-DEN-05: „Měsíčně“ je u měsíční platby její částka, čtvrtletní třetina, roční dvanáctina, týdenní přepočet přes dny', () => {
  const monthly = (dates, amount) => detectRecurring(series(dates, amount), { today: dates.at(-1) })[0].monthly;
  assert.equal(monthly(['2026-10-05', '2026-11-05', '2026-12-05'], -169), 16_900);
  assert.equal(monthly(['2026-04-15', '2026-07-15', '2026-10-15'], -900), 30_000);
  assert.equal(monthly(['2024-03-01', '2025-03-01', '2026-03-01'], -1200), 10_000);
  assert.equal(monthly(['2026-10-01', '2026-10-08', '2026-10-15'], -70), Math.round(7000 * 30.4375 / 7));
});

test('B-DEN-06: zdražení trvá i po dalších platbách za novou cenu, dokud není vzaté na vědomí, nejdéle rok', () => {
  const months = n => Array.from({ length: n }, (_, i) => `${2025 + Math.floor((6 + i) / 12)}-${String(((6 + i) % 12) + 1).padStart(2, '0')}-10`);
  const run = (n, changeAt, o = {}) => { const d = months(n); return detectRecurring(series(d, d.map((_, i) => (i < changeAt ? -2100 : -2450))), { today: d.at(-1), ...o })[0]; };
  const brief = r => [r.rise, r.prevAmount, r.lastAmount, r.riseTxnId];
  assert.deepEqual(brief(run(5, 4)), [true, 210_000, 245_000, 't4']);
  assert.deepEqual(brief(run(6, 4)), [true, 210_000, 245_000, 't4'], 'druhá platba za novou cenu');
  assert.deepEqual(brief(run(12, 4)), [true, 210_000, 245_000, 't4'], 'první nahrání delší historie');
  assert.deepEqual(brief(run(18, 4)), [false, 245_000, 245_000, null], 'změna starší než rok');
  const key = run(5, 4).key, riseSeen = new Map([[key, 't4']]);
  assert.deepEqual(brief(run(6, 4, { riseSeen })), [false, 245_000, 245_000, null], 'vzaté na vědomí');
  assert.deepEqual(brief(run(6, 5, { riseSeen })), [true, 210_000, 245_000, 't5'], 'jiné zdražení se hlásí znovu');
  // zdražení, které mezitím odeznělo, se nehlásí
  const back = detectRecurring(series(months(6), [-2100, -2100, -2100, -2450, -2100, -2100]), { today: months(6).at(-1) })[0];
  assert.deepEqual([back.rise, back.drop], [false, false]);
});

test('převody mezi vlastními účty: návrh dvojice (dobití Revolutu kartou) a bez návrhu u jistých převodů', () => {
  const t = (id, accountId, date, amount, o = {}) => ({ id, accountId, date, amount, currency: 'CZK', czk: amount, category: 'ostatni', by: null, ...o });
  const pairs = proposePairs([
    t('fio1', 'fio', '2026-06-01', -2000, { merchant: 'REVOLUT**1234', category: 'prevod', unsure: true, by: 'pravidlo' }),
    t('rev1', 'rev', '2026-06-01', 2000, { category: 'prevod', by: 'pravidlo', kind: 'dobiti' }),
    t('x', 'fio', '2026-06-20', -500, { counterAccount: '1/0100' }), t('y', 'rb', '2026-06-21', 500, { counterAccount: '2/0100' }),
    t('z', 'fio', '2026-06-25', -700), t('w', 'rb', '2026-06-30', 700),
  ]);
  assert.deepEqual(pairs.map(p => [p.out.id, p.in.id]), [['fio1', 'rev1']]);
  assert.deepEqual(proposePairs([t('a', 'fio', '2026-06-01', -100, { pairRejected: ['b'] }), t('b', 'rb', '2026-06-01', 100)]), []);
  assert.equal(typeOf('prevod'), 'neutralni');
});
