// The pure tax engine of server.js against worked examples of the Czech tax rules and the traps of the ČNB data.
// node --test test/tax.test.mjs – no server, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taxPure } from './helpers.mjs';

const T = taxPure();
const R = T.TAX_RULES.years;
const r2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
// a sale part as taxTitles takes it: the transfer date is also the income date here
const part = (kind, sold, acq, income, cost) => ({ kind, sold, incomeDate: sold, acq, income, cost });
// a fixed rate table; uniform rates from the rules data (official values of the GFŘ instructions)
const fxFixed = (daily = {}) => ({
  daily: (cur, d) => (cur === 'CZK' ? { k: 1, d } : daily[cur] ? { k: daily[cur], d } : null),
  uniform: (cur, y) => (cur === 'CZK' ? { k: 1, official: true, src: 'CZK' } : T.TAX_RULES.uniform[y] && T.TAX_RULES.uniform[y].rates[cur] ? { k: T.TAX_RULES.uniform[y].rates[cur], official: true, src: T.TAX_RULES.uniform[y].src } : null),
});
const act = (id, date, type, symbol, qty, price, fee = 0, currency = 'CZK', account = '') => ({ id, date, type, symbol, qty, price, fee, currency, account, source: 'manual' });
const compute = (o) => T.taxCompute({ today: '2026-12-21', cfg: T.taxCfg(o.cfg || {}), fx: o.fx || fxFixed(), splitOf: () => null, profiles: {}, ...o, cfg: T.taxCfg(o.cfg || {}) });

test('rules are data with a verification date, three years', () => {
  assert.equal(T.TAX_RULES.verified, '2026-12-21');
  assert.deepEqual(Object.keys(R), ['2025', '2026', '2027']);
  assert.equal(R[2025].kryptoOd, '2025-02-15');
  assert.deepEqual(R[2025].stropDruhy, ['cp', 'krypto']);
  assert.deepEqual(R[2026].stropDruhy, ['krypto']);
  assert.equal(R[2027].priznani, 100000);
  assert.equal(R[2026].priznaniZam, 20000);
  assert.ok(T.TAX_RULES.risks.length >= 10);
  assert.match(T.TAX_RULES.disclaimer.short, /^Orientační výpočet podle pravidel pro daný rok\./);
});

test('V1 time test: exact date arithmetic, never 1095 days', () => {
  for (const [a, end, from] of [['2022-03-15', '2025-03-15', '2025-03-16'], ['2024-02-29', '2027-02-28', '2027-03-01'], ['2021-02-28', '2024-02-28', '2024-02-29'], ['2022-02-28', '2025-02-28', '2025-03-01'],
    ['2021-03-01', '2024-03-01', '2024-03-02'], ['2022-12-31', '2025-12-31', '2026-01-01'], ['2023-01-01', '2026-01-01', '2026-01-02'], ['2023-08-31', '2026-08-31', '2026-09-01']]) {
    assert.equal(T.konecDoby(a), end, a);
    assert.equal(T.osvobozenoOd(a), from, a);
    assert.equal(T.casovyTest(a, end), false, a + ' on the last day');
    assert.equal(T.casovyTest(a, from), true, a + ' the day after');
  }
});

test('V2 limit 100 000 Kč: exactly at the limit exempt, 1 Kč over taxable', () => {
  const c = (p, v) => part('cp', '2026-05-04', '2026-01-05', p, v);
  assert.equal(T.taxTitles(R[2026], [c(60000, 50000), c(40000, 20000)]).r209, 0);
  const x = T.taxTitles(R[2026], [c(60000, 50000), c(40001, 20000)]);
  assert.equal(x.r207, 100001); assert.equal(x.r208, 70000); assert.equal(x.r209, 30001);
});

test('V3 a sale exempt by the time test uses up the limit', () => {
  const x = T.taxTitles(R[2026], [part('cp', '2026-06-01', '2020-01-10', 300000, 100000), part('cp', '2026-06-01', '2025-06-02', 50000, 30000)]);
  assert.deepEqual(x.titles, ['u', null]);
  assert.equal(x.r209, 20000);
  assert.equal(T.taxRate16(R[2026], x.r209), 3000);
});

test('V4 FIFO, weighted average and uniform rates of the purchase years', () => {
  const acts = [act('b1', '2023-05-10', 'BUY', 'TEST', 100, 100, 5, 'USD'), act('b2', '2024-05-10', 'BUY', 'TEST', 100, 120, 5, 'USD'), act('s1', '2025-09-15', 'SELL', 'TEST', 150, 150, 6, 'USD')];
  const r = compute({ year: 2025, acts, cfg: { years: { 2025: { fx: 'uniform' } } } });
  assert.equal(r.method, 'uniform');
  assert.equal(r.final, true, JSON.stringify(r.errors));
  assert.equal(r.r207, 491400);
  assert.equal(r.r208, 361379.94);
  assert.equal(r.r209, 130020.06);
  // the average method: expenses 375 871,37 (exactly 375 871,365). Rounding the unrounded difference would give
  // 115 528,64; the report keeps ř. 209 = ř. 207 − ř. 208 of the rounded lines, i.e. 115 528,63
  assert.equal(r.avg.r208, 375871.37);
  assert.equal(r.avg.r209, r2(r.r207 - r.avg.r208));
  assert.equal(r.avg.r209, 115528.63);
  assert.deepEqual(r.parts.map(p => [p.qty, p.acq < '2023-05-15', p.kCost]), [[100, true, 22.14], [50, false, 23.28]]);
  assert.ok(r.fx.rates.every(x => x.official));
});

test('V5 a loss does not cross to another kind and is not carried', () => {
  const x = T.taxTitles(R[2026], [part('cp', '2026-03-02', '2025-03-03', 280000, 200000), part('cp', '2026-04-01', '2025-04-02', 180000, 300000), part('krypto', '2026-04-01', '2025-04-02', 150000, 100000)]);
  assert.equal(x.druhy.D.zaklad, 0); assert.equal(x.druhy.D.nevyuzitaZtrata, 40000); assert.equal(x.druhy.C.zaklad, 50000);
  assert.equal(x.r207, 610000); assert.equal(x.r208, 560000); assert.equal(x.r209, 50000);
});

test('V6 the 40 mil. Kč cap in 2025, abolished for securities in 2026, kept for crypto', () => {
  const c = y => part('cp', `${y}-10-01`, '2015-01-05', 50e6, 10e6);
  const a = T.taxTitles(R[2025], [c(2025)]);
  assert.equal(a.capShare, 0.2); assert.equal(a.r207, 10e6); assert.equal(a.r209, 8e6);
  assert.equal(T.taxTitles(R[2026], [c(2026)]).r209, 0);
  const k = T.taxTitles(R[2026], [part('krypto', '2026-10-01', '2015-01-05', 50e6, 1e6)]);
  assert.equal(k.r207, 10e6); assert.equal(k.r209, 9.8e6);
});

test('V7 foreign dividends, příloha č. 4 (credit up to the treaty, per state)', () => {
  const us = { gross: 1000 * 21.84, withheld: 150 * 21.84, treaty: 0.15 }, de = { gross: 500 * 24.66, withheld: 131.875 * 24.66, treaty: 0.15 }, gb = { gross: 1000 * 28.80, withheld: 0, treaty: 0.15 };
  assert.deepEqual(T.taxPriloha4([us, de]), { r401a: 34170, r409: 34100, r410: 5115, r411: 34170, r412: 5125.5, r413: 5125.5, r414: 0 });
  assert.deepEqual(T.taxPriloha4([us, gb]), { r401a: 50640, r409: 50600, r410: 7590, r411: 21840, r412: 3276, r413: 3276, r414: 4314 });
  assert.equal(T.taxPriloha4([{ gross: 21840, withheld: 300 * 21.84, treaty: 0.15 }]).r412, 3276);
});

test('V7 through the report: states, withholding, excess over the treaty', () => {
  const acts = [act('d1', '2025-06-10', 'DIVIDEND', 'USX1', 1, 1000, 0, 'USD'), act('d2', '2025-06-11', 'DIVIDEND', 'DEX1', 1, 500, 0, 'EUR')];
  const cfg = { symbols: { USX1: { country: 'US', wh: 0.15 }, DEX1: { country: 'DE' } }, acts: { d2: { withheld: 131.875 } } };
  const r = compute({ year: 2025, acts, cfg, fx: fxFixed({ USD: 21.84, EUR: 24.66 }) });
  assert.equal(r.dividends.p4.r401a, 34170); assert.equal(r.dividends.p4.r414, 0);
  const de = r.dividends.byCountry.find(c => c.country === 'DE');
  assert.equal(de.withheld, 3252.04); assert.equal(de.excess, 1402.54); assert.equal(de.creditable, 1849.5);
  assert.ok(r.dividends.rows.every(x => x.countryUser && x.whSet));
});

test('V8 crypto 2025: only income from 15. 2. counts and is exempt', () => {
  const k = (d, p) => part('krypto', d, '2024-06-03', p, 20000);
  const a = T.taxTitles(R[2025], [k('2025-01-20', 50000), k('2025-04-10', 30000)]);
  assert.deepEqual(a.titles, [null, 'zj']); assert.equal(a.r207, 50000); assert.equal(a.r209, 30000);
  const b = T.taxTitles(R[2025], [k('2025-01-20', 50000), k('2025-04-10', 80000)]);
  assert.deepEqual(b.titles, [null, 'zj']); assert.equal(b.r209, 30000);
});

test('V9 separate limits, EMT outside the crypto limit', () => {
  const x = T.taxTitles(R[2026], [part('emt', '2026-02-02', '2026-01-05', 60000, 59500), part('krypto', '2026-02-02', '2026-01-05', 95000, 50000), part('cp', '2026-02-02', '2026-01-05', 99000, 50000)]);
  assert.deepEqual(x.titles, [null, 'zj', 't']); assert.equal(x.r209, 500);
});

test('V10 rates 15 % and 23 %', () => {
  assert.equal(T.taxRate16(R[2026], 1800000), 272975.04);
  assert.equal(T.taxRate16(R[2025], 1800000), 279915.84);
  assert.equal(51663 * 36, R[2027].prah23);
});

test('V11 a partial sale across the 3-year line', () => {
  const acts = [act('b1', '2023-02-10', 'BUY', 'CEZ.PR', 30, 2000), act('b2', '2024-02-29', 'BUY', 'CEZ.PR', 30, 3000), act('s1', '2026-02-11', 'SELL', 'CEZ.PR', 40, 4000)];
  const settle = { b1: { settle: '2023-02-10' }, b2: { settle: '2024-02-29' }, s1: { settle: '2026-02-13' } };
  const r = compute({ year: 2026, acts, cfg: { acts: settle } });
  assert.deepEqual(r.parts.map(p => [p.qty, p.title]), [[30, 'u'], [10, null]]);
  assert.equal(r.r207, 40000); assert.equal(r.r208, 30000); assert.equal(r.r209, 10000);
  // one day earlier nothing is exempt
  const e = compute({ year: 2026, acts: acts.map(a => (a.id === 's1' ? { ...a, date: '2026-02-10' } : a)), cfg: { acts: settle } });
  assert.deepEqual(e.parts.map(p => p.title), [null, null]);
});

test('V12 filing duty: 25 000 Kč foreign dividends of an employee', () => {
  const acts = y => [act('d', `${y}-05-05`, 'DIVIDEND', 'XYZ', 1, 25000)];
  const cfg = { symbols: { XYZ: { country: 'US', wh: 0.15 } } };
  assert.equal(compute({ year: 2026, acts: acts(2026), cfg }).filing.overZam, true);
  const r27 = compute({ year: 2027, acts: acts(2027), cfg });
  assert.equal(r27.filing.overZam, false);
  assert.ok(r27.checks.some(c => /Pravidla pro rok 2027/.test(c.text)), 'preliminary rules are to be verified');
});

test('ČNB yearly file: repeated header, quoted amounts, weekends and 1 January', () => {
  const txt = 'Datum|1 EUR|100 HUF|1 RUB|1 USD\n30.12.2022|24,115|6,027|0,300|22,632\n02.01.2023|24,255|6,064|0,310|23,121\nDatum|1 EUR|100 HUF|1 USD\n03.01.2023|24,270|6,050|23,152\n06.01.2023|24,060|6,043|22,840\n';
  const p = T.parseCnbYear(txt);
  assert.equal(p.days.length, 4);
  assert.equal(p.amounts.HUF, 100);
  assert.equal(p.days[1][1].HUF, 0.06064);
  assert.equal(p.days[2][1].RUB, undefined);
  assert.deepEqual(T.cnbPick(p.days, '2023-01-07', 'USD'), { d: '2023-01-06', k: 22.84 }); // Saturday → Friday
  assert.deepEqual(T.cnbPick(p.days, '2023-01-01', 'USD'), { d: '2022-12-30', k: 22.632 });
  assert.equal(T.cnbPick(p.days, '2022-12-29', 'USD'), null);
  assert.throws(() => T.parseCnbYear('Datum|1 EUR\n1.1.2023|24,1\n'), /neznámý řádek/);
  assert.throws(() => T.parseCnbYear('Datum|EUR\n'), /neznámý sloupec/);
});

test('uniform rate: the method of the GFŘ instruction reproduces GFŘ-D-75 for 2025', () => {
  // the last ČNB fixing of every month of 2025 (public data of the ČNB, cnb.cz rok.txt)
  const ends = ['31.01.2025|25,170|24,214', '28.02.2025|25,025|24,034', '31.03.2025|24,965|23,079', '30.04.2025|24,930|21,905', '30.05.2025|24,930|21,967', '30.06.2025|24,750|21,127',
    '31.07.2025|24,570|21,468', '29.08.2025|24,445|20,967', '30.09.2025|24,340|20,727', '31.10.2025|24,335|21,062', '28.11.2025|24,170|20,895', '31.12.2025|24,245|20,632'];
  const p = T.parseCnbYear('Datum|1 EUR|1 USD\n' + ends.join('\n'));
  assert.deepEqual(T.cnbUniform(p, 'USD'), { k: T.TAX_RULES.uniform[2025].rates.USD, months: 12 });
  assert.deepEqual(T.cnbUniform(p, 'EUR'), { k: T.TAX_RULES.uniform[2025].rates.EUR, months: 12 });
  // an amount of 100: the mean is rounded for 100 units, then per unit
  const j = T.parseCnbYear('Datum|100 JPY\n31.01.2025|15,551\n28.02.2025|15,999\n');
  assert.equal(j.amounts.JPY, 100);
  assert.equal(T.cnbUniform(j, 'JPY').k, 15.78 / 100); // 15,775 rounds up, also in binary floats
});

test('settlement estimate and kind of an instrument', () => {
  assert.deepEqual(T.taxSettle('2025-09-12', 'cp', 'AAPL'), { d: '2025-09-15', est: true }); // Friday, T+1 → Monday
  assert.deepEqual(T.taxSettle('2024-05-24', 'cp', 'AAPL'), { d: '2024-05-28', est: true }); // before T+1 in the USA: T+2
  assert.deepEqual(T.taxSettle('2026-03-05', 'cp', 'CEZ.PR'), { d: '2026-03-09', est: true }); // Thursday, T+2
  assert.deepEqual(T.taxSettle('2027-10-12', 'cp', 'SAP.DE'), { d: '2027-10-13', est: true }); // EU T+1 from 11. 10. 2027
  assert.deepEqual(T.taxSettle('2026-03-07', 'krypto', 'BTC-USD'), { d: '2026-03-07', est: false });
  const k = { AAPL: 'cp', 'CEZ.PR': 'cp', 'BRK-B': 'cp', 'BTC-USD': 'krypto', 'UNI7083-USD': 'krypto', 'USDT-USD': 'emt', 'CG:tether': 'emt', 'CG:uniswap': 'krypto', 'MANUAL:abc': 'jine', 'EURUSD=X': 'jine', 'GC=F': 'jine', 'CASH:CZK': 'hotovost' };
  for (const [s, v] of Object.entries(k)) assert.equal(T.taxKindAuto(s), v, s);
  assert.deepEqual(T.taxCountryGuess('AAPL', 'United States'), { c: 'US', how: 'podle profilu emitenta na Yahoo' });
  assert.equal(T.taxCountryGuess('VWCE.DE').c, 'DE');
  assert.equal(T.taxCountryGuess('BTC-USD'), null);
});

test('settings are sanitised', () => {
  const c = T.taxCfg({ scope: 'x', years: { 2025: { fx: 'uniform' }, 2026: { fx: 'eval' }, abc: { fx: 'daily' } }, acts: { a: { settle: '2025-13-40', acquired: '2020-01-01', acquiredWhy: 'dědictví', withheld: -1 }, b: { withheld: 12.5 }, c: 'x' }, symbols: { X: { kind: 'cp', country: 'us', wh: 2 }, Y: { kind: 'nic' } } });
  assert.deepEqual(c, { scope: 'account', years: { 2025: { fx: 'uniform' } }, acts: { a: { acquired: '2020-01-01', acquiredWhy: 'dědictví' }, b: { withheld: 12.5 } }, symbols: { X: { kind: 'cp' } } });
  assert.deepEqual(T.taxCfg(null), { scope: 'account', years: {}, acts: {}, symbols: {} });
});

test('FIFO per account by default, across accounts on request', () => {
  const acts = [act('b1', '2025-01-06', 'BUY', 'XY', 10, 100, 0, 'CZK', 'A'), act('s1', '2025-03-03', 'SELL', 'XY', 10, 120, 0, 'CZK', 'B')];
  const a = compute({ year: 2025, acts });
  assert.equal(a.final, false);
  assert.match(a.errors[0].text, /převyšuje nakoupené množství o 10 ks.*všechny účty/);
  const b = compute({ year: 2025, acts, cfg: { scope: 'all' } });
  assert.equal(b.final, true); assert.equal(b.parts.length, 1);
});

test('held lots: exempt now, within 30 and 90 days; estimated acquisition near the line is to be verified', () => {
  const acts = [act('b1', '2023-01-02', 'BUY', 'AAA.PR', 5, 10), act('b2', '2023-12-20', 'BUY', 'AAA.PR', 7, 10), act('b3', '2024-02-20', 'BUY', 'AAA.PR', 9, 10), act('b4', '2026-01-05', 'BUY', 'AAA.PR', 1, 10)];
  const r = compute({ year: 2026, acts, today: '2026-12-21' });
  const o = r.openBySymbol[0];
  assert.deepEqual([o.qty, o.exempt, o.d30, o.d90], [22, 5, 7, 16]);
  assert.equal(o.next, '2026-12-23');
  assert.ok(r.open.every(x => x.acqEst));
  assert.deepEqual(r.open.map(x => x.checks.length > 0), [false, true, true, false]); // estimated date, exempt within 90 days
  assert.match(r.open[1].checks[0], /den osvobození se může posunout/);
  const s = compute({ year: 2026, acts: [act('b', '2023-03-06', 'BUY', 'AAA.PR', 1, 10), act('s', '2026-03-10', 'SELL', 'AAA.PR', 1, 20)] });
  assert.match(s.parts[0].checks.join(' '), /těsně u hranice 3 let/);
});

test('uncertain items carry their reason', () => {
  const acts = [act('b1', '2022-01-03', 'BUY', 'CG:uniswap', 100, 10, 0, 'USD'), act('s1', '2026-05-05', 'SELL', 'CG:uniswap', 100, 12, 0, 'USD'),
    act('b2', '2026-01-05', 'BUY', 'GC=F', 1, 100, 0, 'USD'), act('s2', '2026-02-05', 'SELL', 'GC=F', 1, 110, 0, 'USD'),
    act('b3', '2020-01-06', 'BUY', 'FRAC', 0.5, 100, 0, 'USD'), act('s3', '2026-03-03', 'SELL', 'FRAC', 0.5, 300000, 0, 'USD'), act('d1', '2026-04-04', 'DIVIDEND', 'MSFT', 1, 100, 15, 'USD')];
  const r = compute({ year: 2026, acts, cfg: { acts: { b3: { acquired: '2019-12-31', acquiredWhy: 'dědictví' } } }, fx: fxFixed({ USD: 22 }) });
  const by = s => r.parts.find(p => p.symbol === s).checks.join(' ');
  assert.match(by('CG:uniswap'), /mimo BTC a ETH/);
  assert.match(by('GC=F'), /neosvobozují/);
  assert.match(by('FRAC'), /Frakční akcie/);
  assert.match(by('FRAC'), /Ručně zadané datum nabytí: dědictví/);
  const d = r.dividends.rows[0];
  assert.equal(d.country, 'US');
  assert.match(d.checks.join(' '), /Sražená daň není zadaná; poplatek 15 USD může být sražená daň/);
  assert.match(d.checks.join(' '), /jen odhad/);
  assert.ok(r.checks.length >= 4);
});

test('missing rate: an error, the sums are not final', () => {
  const acts = [act('b', '2026-01-05', 'BUY', 'ZZ', 1, 10, 0, 'ARS'), act('s', '2026-03-02', 'SELL', 'ZZ', 1, 20, 0, 'ARS')];
  const r = compute({ year: 2026, acts, fx: fxFixed({}) });
  assert.equal(r.final, false);
  assert.match(r.errors.map(e => e.text).join(' '), /Chybí kurz ČNB ARS/);
});

// ── findings of the review (the limit on the decimal sum, MANUAL securities, interest and dividends by state, ČNB edges)
test('limit 100 000 Kč on the decimal sum: three sales of exactly 100 000,00 Kč are exempt', () => {
  assert.ok(0 + 27230.54 + 41997.22 + 30772.24 > 100000, 'the trap: the binary sum is above the limit');
  const c = p => part('cp', '2026-03-02', '2026-01-05', p, 20000);
  const x = T.taxTitles(R[2026], [c(27230.54), c(41997.22), c(30772.24)]);
  assert.deepEqual(x.titles, ['t', 't', 't']); assert.equal(x.uhrnCP, 100000); assert.equal(x.r207, 0); assert.equal(x.r209, 0);
  const y = T.taxTitles(R[2026], [c(27230.54), c(41997.22), c(30772.25)]);
  assert.deepEqual(y.titles, [null, null, null]); assert.equal(y.r207, 100000.01);
  const k = p => part('krypto', '2026-03-02', '2026-01-05', p, 20000);
  assert.deepEqual(T.taxTitles(R[2026], [k(27230.54), k(41997.22), k(30772.24)]).titles, ['zj', 'zj', 'zj']);
  // through the report: the limit card and the rows agree
  const acts = [act('b1', '2026-01-05', 'BUY', 'AAA.PR', 1, 20000), act('b2', '2026-01-05', 'BUY', 'BBB.PR', 1, 30000), act('b3', '2026-01-05', 'BUY', 'CCC.PR', 1, 20000),
    act('s1', '2026-03-02', 'SELL', 'AAA.PR', 1, 27230.54), act('s2', '2026-03-03', 'SELL', 'BBB.PR', 1, 41997.22), act('s3', '2026-03-04', 'SELL', 'CCC.PR', 1, 30772.24)];
  const r = compute({ year: 2026, acts });
  assert.deepEqual(r.limits.cp, { used: 100000, limit: 100000, left: 0, over: false });
  assert.deepEqual(r.parts.map(p => p.title), ['t', 't', 't']);
  assert.equal(r.r209, 0); assert.equal(r.tax15, 0);
});

test('the 40 mil. Kč cap on the decimal sum: exactly 40 000 000,00 Kč is not capped', () => {
  assert.ok(0 + 19859619.89 + 14745049.48 + 5395330.63 > 40e6, 'the trap: the binary sum is above the cap');
  const c = p => part('cp', '2025-10-01', '2015-01-05', p, 1e6);
  const x = T.taxTitles(R[2025], [c(19859619.89), c(14745049.48), c(5395330.63)]);
  assert.deepEqual(x.titles, ['u', 'u', 'u']);
  assert.equal(x.capS, 40e6); assert.equal(x.capShare, 0); assert.deepEqual(x.taxable, [0, 0, 0]); assert.equal(x.r207, 0);
  assert.ok(T.taxTitles(R[2025], [c(19859619.89), c(14745049.48), c(5395330.64)]).capShare > 0);
});

test('a MANUAL asset classified as a security: the acquisition is an estimate and the 3-year line is checked', () => {
  assert.deepEqual(T.taxSettle('2023-03-06', 'cp', 'MANUAL:fond-x'), { d: '2023-03-08', est: true }); // no exchange known: T+2
  assert.deepEqual(T.taxSettle('2026-03-06', 'jine', 'MANUAL:x'), { d: '2026-03-10', est: true }); // Friday → Tuesday
  assert.deepEqual(T.taxSettle('2026-03-07', 'krypto', 'MANUAL:coin'), { d: '2026-03-07', est: false });
  const acts = [act('b', '2023-03-06', 'BUY', 'MANUAL:fond-x', 100, 1000), act('s', '2026-03-07', 'SELL', 'MANUAL:fond-x', 100, 1500)];
  const symbols = { 'MANUAL:fond-x': { kind: 'cp' } };
  const p = compute({ year: 2026, acts, cfg: { symbols } }).parts[0];
  assert.deepEqual([p.acq, p.acqEst, p.exemptFrom, p.title], ['2023-03-08', true, '2026-03-09', null]);
  assert.match(p.checks.join(' '), /těsně u hranice 3 let/);
  // the dates from the statement replace the estimate
  const q = compute({ year: 2026, acts, cfg: { symbols, acts: { b: { settle: '2023-03-06' }, s: { settle: '2026-03-09' } } } }).parts[0];
  assert.deepEqual([q.acq, q.acqEst, q.title, q.checks], ['2023-03-06', false, 'u', []]);
});

test('crypto pairs in any currency are crypto, not securities', () => {
  for (const s of ['BTC-CHF', 'ETH-PLN', 'BTC-JPY', 'BTC-CAD', 'SOL-USD', 'ETH-BTC', 'UNI7083-EUR']) assert.equal(T.taxKindAuto(s), 'krypto', s);
  for (const s of ['USDC-CHF', 'USDT-PLN']) assert.equal(T.taxKindAuto(s), 'emt', s);
  for (const s of ['BRK-B', 'BF-B', 'BAC-PL', 'RDS-A', 'ABC-XYZ']) assert.equal(T.taxKindAuto(s), 'cp', s);
  assert.equal(T.taxCountryGuess('BTC-CHF'), null);
  const acts = [act('b', '2026-01-05', 'BUY', 'BTC-CHF', 1, 50000), act('s', '2026-03-07', 'SELL', 'BTC-CHF', 1, 60000)];
  const r = compute({ year: 2026, acts });
  assert.deepEqual([r.parts[0].kind, r.parts[0].title, r.parts[0].incomeDate, r.limits.krypto.used, r.limits.cp.used], ['krypto', 'zj', '2026-03-07', 60000, 0]);
});

test('interest from Czechia is taxed by withholding and stays out of the filing duty', () => {
  const i = (sym, cfg) => compute({ year: 2026, acts: [act('i', '2026-06-30', 'INTEREST', sym, 1, 60000)], cfg });
  const cz = i('MANUAL:sporici', { symbols: { 'MANUAL:sporici': { country: 'CZ' } } }), row = cz.dividends.rows[0];
  assert.equal(row.group, 'interestCz');
  assert.deepEqual([cz.filing.income, cz.filing.over, cz.filing.overZam], [0, false, false]);
  assert.deepEqual([cz.dividends.interestCz, cz.dividends.interest], [60000, 0]);
  assert.match(row.checks.join(' '), /srážkou 15 % u zdroje/);
  assert.doesNotMatch(row.checks.join(' '), /zahraničí|zahraničního/);
  // no state: counted, and the reason says how to mark a Czech payer
  const un = i('CASH:CZK');
  assert.equal(un.dividends.rows[0].group, 'interest');
  assert.deepEqual([un.filing.income, un.filing.over], [60000, true]);
  assert.match(un.dividends.rows[0].checks.join(' '), /zadejte stát Česko/);
  // a foreign state: counted
  const de = i('CASH:EUR', { symbols: { 'CASH:EUR': { country: 'DE' } } });
  assert.deepEqual([de.dividends.rows[0].group, de.filing.income], ['interest', 60000]);
  assert.match(de.dividends.rows[0].checks.join(' '), /Úrok ze zahraničí/);
});

test('a dividend of an asset classified as other goes by its state; crypto yields stay apart with a reason', () => {
  const dv = cfg => compute({ year: 2026, acts: [act('d', '2026-05-05', 'DIVIDEND', 'MANUAL:irsky-etf', 1, 60000)], cfg });
  const ie = dv({ symbols: { 'MANUAL:irsky-etf': { country: 'IE' } } }), x = ie.dividends.rows[0];
  assert.deepEqual([x.group, x.country, ie.dividends.p4.r401a, ie.filing.income, ie.filing.over], ['foreign', 'IE', 60000, 60000, true]);
  assert.match(x.checks.join(' '), /zařazené jako „jiné“/);
  assert.doesNotMatch(x.checks.join(' '), /staking/);
  const cz = dv({ symbols: { 'MANUAL:irsky-etf': { country: 'CZ' } } });
  assert.deepEqual([cz.dividends.rows[0].group, cz.filing.income], ['cz', 0]);
  // no state: like a dividend of an unknown state, i.e. in příloha 4 and in the filing duty, with the reason
  const none = dv({});
  assert.deepEqual([none.dividends.rows[0].group, none.dividends.p4.r401a, none.filing.income, none.filing.over], ['foreign', 60000, 60000, true]);
  assert.match(none.dividends.rows[0].checks.join(' '), /Stát zdroje není známý/);
  // a crypto yield: outside příloha 4 and the filing sum, but shown next to it
  const st = compute({ year: 2026, acts: [act('k', '2026-05-05', 'DIVIDEND', 'CG:ethereum', 1, 60000)] });
  assert.deepEqual([st.dividends.rows[0].group, st.dividends.p4.r401a, st.filing.income, st.filing.other], ['other', 0, 0, 60000]);
  assert.match(st.dividends.rows[0].checks.join(' '), /staking/);
});

// weekdays without a ČNB fixing (public data of the ČNB, rok.txt 2025 and 2026 up to 21. 12.)
const NO_FIXING = { 2025: ['01-01', '04-18', '04-21', '05-01', '05-08', '10-28', '11-17', '12-24', '12-25', '12-26'], 2026: ['01-01', '04-03', '04-06', '05-01', '05-08', '07-06', '09-28', '10-28', '11-17'] };
test('ČNB fixing days: weekends and Czech public holidays incl. Easter have none', () => {
  for (const [y, list] of Object.entries(NO_FIXING)) {
    const end = y === '2026' ? '2026-12-21' : `${y}-12-31`;
    for (let t = new Date(`${y}-01-01T00:00:00Z`); t.toISOString().slice(0, 10) <= end; t.setUTCDate(t.getUTCDate() + 1)) {
      const d = t.toISOString().slice(0, 10), w = t.getUTCDay();
      assert.equal(T.cnbFixingDay(d), w !== 0 && w !== 6 && !list.includes(d.slice(5)), d);
    }
  }
  assert.equal(T.cnbFixingDay('2027-03-26'), false); // Good Friday 2027
  assert.equal(T.cnbFixingDay('2027-03-29'), false); // Easter Monday 2027
  assert.equal(T.cnbFixingDay('2027-01-04'), true);
});

test('ČNB daily rate: a holiday after a later fixing is final, only the end of an unfinished file is preliminary', () => {
  const y26 = T.parseCnbYear('Datum|1 USD\n02.04.2026|21,291\n07.04.2026|21,200\n18.12.2026|22,878\n21.12.2026|22,875\n');
  const y25 = T.parseCnbYear('Datum|1 USD\n31.12.2025|20,632\n');
  const at = d => T.cnbDaily(y26, y25, d, 'USD', false);
  assert.deepEqual(at('2026-04-03'), { k: 21.291, d: '2026-04-02', prelim: false }); // Good Friday, 7. 4. is fixed
  assert.deepEqual(at('2026-04-06'), { k: 21.291, d: '2026-04-02', prelim: false }); // Easter Monday
  assert.deepEqual(at('2026-12-19'), { k: 22.878, d: '2026-12-18', prelim: false }); // Saturday
  assert.deepEqual(at('2026-12-21'), { k: 22.875, d: '2026-12-21', prelim: false });
  assert.deepEqual(at('2026-12-22'), { k: 22.875, d: '2026-12-21', prelim: true }); // not declared yet
  assert.deepEqual(at('2026-12-24'), { k: 22.875, d: '2026-12-21', prelim: true }); // 22. and 23. are business days
  assert.deepEqual(at('2026-01-01'), { k: 20.632, d: '2025-12-31', prelim: false }); // 1 January: the year before
  assert.equal(T.cnbDaily(y26, y25, '2026-12-22', 'USD', true).prelim, false); // a finished year is final
  assert.equal(T.cnbDaily(null, y25, '2026-01-01', 'USD', false), null); // never a rate for a year that is missing
  assert.equal(T.cnbDaily(y26, null, '2026-01-01', 'USD', false), null);
  // a running year without any fixing yet (1–2 January)
  const none = { days: [], amounts: {} }, y26f = T.parseCnbYear('Datum|1 USD\n31.12.2026|22,500\n');
  assert.deepEqual(T.cnbDaily(none, y26f, '2027-01-01', 'USD', false), { k: 22.5, d: '2026-12-31', prelim: false });
  assert.deepEqual(T.cnbDaily(none, y26f, '2027-01-02', 'USD', false), { k: 22.5, d: '2026-12-31', prelim: false }); // Saturday
  assert.deepEqual(T.cnbDaily(none, y26f, '2027-01-04', 'USD', false), { k: 22.5, d: '2026-12-31', prelim: true }); // Monday
});

test('ČNB yearly file of a year: rows of another year are dropped, an empty running year is valid', () => {
  // the ČNB answers rok=<a year without any fixing> with the file of the year before (seen in December 2026 for rok=2027)
  const prev = 'Datum|1 EUR|1 USD\n30.12.2026|24,100|22,600\n31.12.2026|24,200|22,500\n';
  assert.deepEqual(T.cnbYearOf(prev, 2027, 2027).days, []);
  assert.deepEqual(T.cnbYearOf('Datum|1 EUR|1 USD\n', 2027, 2027).days, []);
  assert.throws(() => T.cnbYearOf(prev, 2025, 2027), /prázdný soubor/);
  assert.throws(() => T.cnbYearOf('', 2025, 2027), /prázdný soubor/);
  const ok = T.cnbYearOf('Datum|1 USD\n31.12.2026|22,500\n04.01.2027|22,400\n', 2027, 2027);
  assert.deepEqual(ok.days, [['2027-01-04', { USD: 22.4 }]]);
  assert.throws(() => T.cnbYearOf('<html>chyba</html>', 2027, 2027), /neznámý řádek/);
});
