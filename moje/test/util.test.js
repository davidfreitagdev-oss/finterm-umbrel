import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as u from '../../finterm-terminal/hooks/moje/lib/util.js';

const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-util-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const iso = ts => new Date(ts).toISOString();
const posix = process.platform !== 'win32';

test('newId je 32 hex znaků a neopakuje se', () => {
  const ids = new Set(Array.from({ length: 1000 }, u.newId));
  assert.equal(ids.size, 1000);
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/);
});

test('chyby nesou stav, kód a pole', () => {
  const e = new u.HttpError(422, 'Chybí název', { code: 'INVALID', field: 'name' });
  assert.deepEqual([e.status, e.message, e.code, e.field, e instanceof Error], [422, 'Chybí název', 'INVALID', 'name', true]);
  const l = new u.LockedError('private');
  assert.deepEqual([l.status, l.code, l.comp, l instanceof u.HttpError], [423, 'LOCKED', 'private', true]);
  assert.deepEqual([new u.ConflictError().status, new u.ConflictError().code], [409, 'CONFLICT']);
});

test('isDay přijme jen skutečný den', () => {
  for (const d of ['2026-12-21', '2024-02-29', '0099-01-01']) assert.equal(u.isDay(d), true, d);
  for (const d of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-1-1', '2026-12-21T00:00', '0000-01-01', ' 2026-12-21', null, 20261221]) assert.equal(u.isDay(d), false, String(d));
});

test('localDay a dayStart v Praze, i kolem půlnoci a změny času', () => {
  assert.equal(u.localDay(Date.parse('2026-12-21T22:59:59.999Z')), '2026-12-21');
  assert.equal(u.localDay('2026-12-21T23:00:00.000Z'), '2026-12-22');
  assert.equal(u.localDay(new Date('2026-07-01T22:00:00Z')), '2026-07-02');
  for (const v of [null, undefined, '', 'nesmysl', NaN]) assert.equal(u.localDay(v), null);
  assert.equal(iso(u.dayStart('2026-12-21')), '2026-12-20T23:00:00.000Z');
  assert.equal(iso(u.dayStart('2026-07-01')), '2026-06-30T22:00:00.000Z');
  assert.equal((u.dayStart('2026-03-30') - u.dayStart('2026-03-29')) / 3600e3, 23);
  assert.equal((u.dayStart('2026-10-26') - u.dayStart('2026-10-25')) / 3600e3, 25);
  for (let d = '2026-01-01'; d !== '2027-01-01'; d = u.addDays(d, 1)) {
    assert.equal(u.localDay(u.dayStart(d)), d);
    assert.equal(u.localDay(u.dayStart(d) - 1), u.addDays(d, -1));
  }
});

test('zonedToUtc: neexistující a dvojznačný čas, jiná pásma, neplatný vstup', () => {
  const z = (y, m, d, h, min, tz) => iso(u.zonedToUtc({ y, m, d, h, min }, tz));
  assert.equal(z(2026, 3, 29, 1, 59), '2026-03-29T00:59:00.000Z');
  assert.equal(z(2026, 3, 29, 2, 30), '2026-03-29T01:30:00.000Z'); // 03:30 letního času
  assert.equal(z(2026, 3, 29, 3, 0), '2026-03-29T01:00:00.000Z');
  assert.equal(z(2026, 10, 25, 2, 30), '2026-10-25T00:30:00.000Z'); // první výskyt
  assert.equal(z(2026, 10, 25, 3, 0), '2026-10-25T02:00:00.000Z');
  assert.equal(z(2026, 3, 8, 2, 30, 'America/New_York'), '2026-03-08T07:30:00.000Z');
  assert.equal(z(2026, 11, 1, 1, 30, 'America/New_York'), '2026-11-01T05:30:00.000Z');
  assert.equal(z(2026, 1, 1, 0, 0, 'Asia/Kathmandu'), '2025-12-31T18:15:00.000Z');
  assert.equal(z(2026, 1, 1, 12, 0, 'UTC'), '2026-01-01T12:00:00.000Z');
  assert.equal(z(2018, 11, 4, 0, 0, 'America/Sao_Paulo'), '2018-11-04T03:00:00.000Z'); // půlnoc neexistuje
  assert.equal(iso(u.zonedToUtc({ y: 2026, m: 6, d: 1 })), '2026-05-31T22:00:00.000Z');
  for (const bad of [{ y: 2026, m: 2, d: 30 }, { y: 2026, m: 13, d: 1 }, { y: 2026, m: 1, d: 1, h: 25 }, { y: 2026, m: 1, d: 1.5 }]) assert.throws(() => u.zonedToUtc(bad), RangeError);
});

test('počítání s dny a měsíci', () => {
  assert.equal(u.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(u.addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(u.addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(u.addMonths('2024-01-31', 1), '2024-02-29');
  assert.equal(u.addMonths('2026-01-15', -1), '2025-12-15');
  assert.equal(u.addMonths('2026-03-31', -13), '2025-02-28');
  assert.equal(u.addMonths('2024-02-29', 12), '2025-02-28');
  assert.equal(u.diffDays('2026-03-28', '2026-03-30'), 2);
  assert.equal(u.diffDays('2026-12-21', '2026-12-01'), -20);
  assert.equal(u.diffDays('2026-12-21', '2026-12-21'), 0);
  assert.throws(() => u.addDays('2026-02-30', 1), RangeError);
  assert.throws(() => u.diffDays('2026-01-01', null), RangeError);
});

test('round2 a sumMoney počítají přes haléře', () => {
  assert.equal(u.round2(1.005), 1.01);
  assert.equal(u.round2(-1.005), -1.01);
  assert.equal(u.round2(2.675), 2.68);
  assert.equal(u.round2(1e-7), 0);
  assert.ok(Object.is(u.round2(-0.001), 0));
  for (const v of [null, undefined, NaN, Infinity, '1']) assert.equal(u.round2(v), null);
  assert.equal(u.sumMoney([0.1, 0.2]), 0.3);
  assert.equal(u.sumMoney(Array(1000).fill(0.1)), 100);
  assert.equal(u.sumMoney([10, null, 0.5]), 10.5);
  assert.equal(u.sumMoney([]), 0);
  assert.equal(u.sumMoney([null, undefined]), null);
  assert.throws(() => u.sumMoney([1, '2']), TypeError);
  assert.throws(() => u.sumMoney([NaN]), TypeError);
});

test('parseAmount: běžné zápisy', () => {
  const cases = {
    '1 234,50 Kč': [1234.5, 'CZK'], '1\u00a0234,50\u00a0Kč': [1234.5, 'CZK'], '1\u202f234 567,8 Kč': [1234567.8, 'CZK'], '1.234,50 Kč': [1234.5, 'CZK'], '1.234 Kč': [1234, 'CZK'], '1.234,- Kč': [1234, 'CZK'],
    '500,- Kč': [500, 'CZK'], '500,–': [500, null], '-500 Kč': [-500, 'CZK'], '−12,50': [-12.5, null], 'CZK 1 234': [1234, 'CZK'], '€ 12.30': [12.3, 'EUR'], '€-12': [-12, 'EUR'],
    '1,234.50 USD': [1234.5, 'USD'], '$1,234': [1234, 'USD'], '1.234.567 Kč': [1234567, 'CZK'], "1'234.50 CHF": [1234.5, 'CHF'], '1234,567 Kč': [1234.57, 'CZK'], '0,123': [0.12, null],
    '12 korun': [12, 'CZK'], '25 zł': [25, 'PLN'], '0 Kč': [0, 'CZK'], '1234': [1234, null], '100 eur': [100, 'EUR'],
  };
  for (const [s, [amount, currency]] of Object.entries(cases)) assert.deepEqual(u.parseAmount(s), { amount, currency }, s);
  assert.deepEqual(u.parseAmount(12.345), { amount: 12.35, currency: null });
});

test('parseAmount: nejednoznačné a neplatné zápisy jsou null', () => {
  for (const s of ['', 'Kč', '1,234 Kč', '1.234', '1,234', '1.234 USD', '12 34 Kč', '1 2345', '1.23.4', '1,234,56', '12 mg', '10-20 Kč', '--5', '5 Kč 6', 'EUR 5 Kč', '1e5', null, undefined, {}, NaN, '9'.repeat(65), '99999999999999']) assert.equal(u.parseAmount(s), null, String(s));
});

test('normText', () => {
  assert.equal(u.normText('  Příliš\u00a0ŽLUŤOUČKÝ\n kůň — úpěl  '), 'prilis zlutoucky kun - upel');
  assert.equal(u.normText('zł Łódź Straße'), 'zl lodz strasse');
  assert.equal(u.normText('fak\u00adtura\u200b 2026\u20111'), 'faktura 2026-1');
  assert.equal(u.normText(null), '');
  assert.equal(u.normText(12), '12');
});

const yes = (value, text, kind) => assert.equal(u.grounded(value, text, kind), true, `${value} v „${text}“`);
const no = (value, text, kind) => assert.equal(u.grounded(value, text, kind), false, `${value} není v „${text}“`);

test('grounded amount: celé číslo, ne jeho část', () => {
  yes(1234.5, 'K úhradě: 1 234,50 Kč', 'amount');
  yes(1234.5, 'Celkem 1.234,50 Kč do 21.12.2026', 'amount');
  yes('1234,50', 'Celkem 1 234,50', 'amount');
  yes('1 234,50 Kč', 'Celkem 1.234,5', 'amount');
  yes(500, 'Kč500 zaplaceno', 'amount');
  yes(-500, 'Platba 500,- Kč', 'amount');
  yes(5.3, 'Glukóza 5,3 mmol/l', 'amount');
  yes(1.015, 'Hustota 1,015', 'amount');
  no(234.5, 'K úhradě: 1 234,50 Kč', 'amount');
  no(1234, 'K úhradě: 1 234,50 Kč', 'amount');
  no(12345, 'Celkem 1 234,50 Kč', 'amount');
  no(21.12, 'Splatnost 21.12.2026', 'amount');
  no(2026, 'Splatnost 21. 12. 2026', 'amount');
  no(30, 'v 12:30', 'amount');
  no(800, 'účet 19-2000145399/0800', 'amount');
  no(100, '', 'amount');
  no(null, '100', 'amount');
  no(NaN, 'NaN', 'amount');
});

test('grounded amount: čísla v různých sloupcích se nespojí', () => {
  no(1500, 'ks 1\n500 Kč', 'amount');
  yes(500, 'ks 1\n500 Kč', 'amount');
  yes(500, 'ks 1\t500 Kč', 'amount');
});

test('grounded date', () => {
  for (const s of ['splatnost 21.12.2026', '21. 12. 2026', '21. prosince 2026', '2026-12-21', '21/12/2026', 'December 21, 2026', '21 Dec 2026', '21.12.26', 'DT:20261221*', '12/21/2026']) yes('2026-12-21', s, 'date');
  yes('2026-01-05', 'dne 05.01.2026', 'date');
  yes('2026-01-05', 'dne 5. ledna 2026', 'date');
  yes('2026-12-21T23:30:00.000Z', '22. 12. 2026', 'date');
  no('2026-12-21', '21.12.', 'date');
  no('2026-12-21', '21.12.2025', 'date');
  no('2026-12-01', '21.12.2026', 'date');
  no('2026-12-02', '21.12.2026', 'date');
  no('2026-05-01', '05/01/2026', 'date'); // evropské čtení je 5. ledna
  no('2026-07-01', '1. června 2026', 'date');
  no('2026-06-01', '1. července 2026', 'date');
  no('21.12.2026', '21.12.2026', 'date');
  yes('--12-21', 'schůzka 21.12. v 15 h', 'date');
  yes('--12-21', 'schůzka 21. prosince', 'date');
  no('--12-21', 'schůzka 21.12.2025', 'date');
});

test('grounded account: předčíslí ani jiná banka se nepřehlédnou', () => {
  const iban = 'CZ65 0800 0000 1920 0014 5399';
  yes('19-2000145399/0800', 'účet: 19-2000145399/0800', 'account');
  yes('19-2000145399/0800', 'účet: 000019 - 2000145399 / 0800', 'account');
  yes('19-2000145399/0800', `IBAN: ${iban} BIC GIBACZPX`, 'account');
  yes(iban, 'účet: 19-2000145399/0800', 'account');
  yes('CZ6508000000192000145399', `IBAN ${iban}`, 'account');
  yes('DE89370400440532013000', 'DE89 3704 0044 0532 0130 00 Bank', 'account');
  no('2000145399/0800', 'účet: 19-2000145399/0800', 'account');
  no('19-2000145399/0100', 'účet: 19-2000145399/0800', 'account');
  no('CZ6608000000192000145399', 'účet: 19-2000145399/0800', 'account'); // chybné kontrolní číslo
  no('19-2000145398/0800', `IBAN: ${iban}`, 'account');
});

test('grounded digits', () => {
  yes('20260012', 'VS: 20260012', 'digits');
  yes('123456789', 'VS 123 456 789', 'digits');
  yes(20260012, 'faktura FV20260012', 'digits');
  yes('2026-001', 'č. 2026-001', 'digits');
  no('2026001', 'VS 20260012', 'digits');
  no('1234', 'byt 12 34', 'digits');
  no('1234', '1 234,50 Kč', 'digits');
  no('1234567890', '1234567890/0100', 'digits');
  no('VS123', 'VS123', 'digits');
  yes(5.3, '5,3 mmol/l', 'digits');
});

test('grounded phone', () => {
  yes('+420777123456', 'tel. 777 123 456', 'phone');
  yes('777123456', 'tel. +420 777 123 456', 'phone');
  yes('+420 777 123 456', '00420777123456', 'phone');
  yes('+421905123456', 'tel. +421 905 123 456', 'phone');
  yes('112', 'volejte 112', 'phone');
  no('+420777123456', 'tel. +421 777 123 456', 'phone');
  no('777123456', '777 123 457', 'phone');
  no('777123456', 'č. 7771234567', 'phone');
  no('volejte', 'volejte', 'phone');
});

test('grounded url: jen celá adresa a stejná doména', () => {
  yes('https://www.example.com/platba?id=1', 'Zaplaťte na https://www.example.com/platba?id=1.', 'url');
  yes('https://example.com', '(viz example.com)', 'url');
  yes('https://example.com/A', '<https://EXAMPLE.com/A>', 'url');
  no('https://example.com/', 'https://example.com/platba', 'url');
  no('https://example.com', 'https://example.com.evil.example', 'url');
  no('https://example.com', 'pište na info@example.com', 'url');
  no('https://banka.example', 'https://bánka.example', 'url');
  no('https://example.com/a', 'https://example.com/A', 'url');
  no('javascript:alert(1)', 'javascript:alert(1)', 'url');
  no('https://example.com@evil.example', 'https://example.com@evil.example', 'url');
});

test('grounded text: hranice slov, e-maily přesně', () => {
  yes('Jan Vzorný', 'Dobrý den, JAN  VZORNÝ', 'text');
  yes('Ulice 5, Město', 'Sídlo: Ulice 5,\n Město', 'text');
  yes('info@example.com', 'pište na Info@Example.com.', 'text');
  no('Jan', 'Jana Vzorná', 'text');
  no('', 'cokoli', 'text');
  no('info@example.com', 'xinfo@example.com', 'text');
  no('info@example.com', 'info@example.com.evil.example', 'text');
  assert.throws(() => u.grounded('a', 'a', 'jine'), TypeError);
});

test('grounded zvládne dlouhý text bez zdržení', () => {
  const text = '1 234 567 890 '.repeat(15000);
  const t0 = performance.now();
  for (const k of ['amount', 'digits', 'account', 'phone', 'url', 'text']) u.grounded('777123456', text, k);
  u.grounded('2026-12-21', text, 'date');
  u.grounded('https://example.com', 'a.'.repeat(100000), 'url');
  u.grounded('https://example.com', `https://a.example/${'!'.repeat(200000)}`, 'url');
  u.grounded('info@example.com', 'a'.repeat(200000), 'text');
  for (const k of ['amount', 'digits', 'account', 'phone']) for (const s of ['1', '1.', '1-', '+4', '1 234 ', 'CZ65 ', '(1']) u.grounded('777123456', s.repeat(60000), k);
  assert.ok(performance.now() - t0 < 5000, `${performance.now() - t0} ms`);
});

test('sha256hex a safeEqual', () => {
  assert.equal(u.sha256hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(u.safeEqual('abc', Buffer.from('abc')), true);
  assert.equal(u.safeEqual('abc', 'abd'), false);
  assert.equal(u.safeEqual('abc', 'abcd'), false);
  assert.equal(u.safeEqual(undefined, undefined), false);
  assert.equal(u.safeEqual(null, ''), false);
});

test('mapLimit drží pořadí, limit a po chybě nespouští další', async () => {
  let running = 0, peak = 0;
  const out = await u.mapLimit([5, 1, 3, 2, 4], 2, async (x, i) => { peak = Math.max(peak, ++running); await u.sleep(x); running--; return x * 10 + i; });
  assert.deepEqual(out, [50, 11, 32, 23, 44]);
  assert.equal(peak, 2);
  const started = [];
  await assert.rejects(u.mapLimit([1, 2, 3, 4], 1, async x => { started.push(x); if (x === 2) throw new Error('dost'); }), /dost/);
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(await u.mapLimit([], 3, () => 1), []);
});

test('once', () => {
  let n = 0;
  const f = u.once(x => { n++; return x; });
  assert.deepEqual([f(1), f(2), n], [1, 1, 1]);
  const g = u.once(() => { n++; throw new Error('jednou'); });
  assert.throws(g, /jednou/);
  assert.throws(g, /jednou/);
  assert.equal(n, 2);
});

test('writeFileAtomic: pád před přejmenováním nechá starý obsah a žádný zbytek', async t => {
  const dir = tmp(t), f = path.join(dir, 'a.json');
  await u.writeFileAtomic(f, 'staré');
  const m = t.mock.method(fsp, 'rename', async () => { throw Object.assign(new Error('pád'), { code: 'EIO' }); });
  await assert.rejects(u.writeFileAtomic(f, 'nové'), /pád/);
  m.mock.restore();
  assert.equal(fs.readFileSync(f, 'utf8'), 'staré');
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
  await u.writeFileAtomic(f, 'nové');
  assert.equal(fs.readFileSync(f, 'utf8'), 'nové');
  if (posix) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test('writeFileAtomic: souběžné zápisy nikdy nesmíchají obsah', async t => {
  const dir = tmp(t), f = path.join(dir, 'a');
  const values = Array.from({ length: 8 }, (_, i) => String(i).repeat(200_000));
  await Promise.all(values.map(v => u.writeFileAtomic(f, v)));
  assert.ok(values.includes(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(fs.readdirSync(dir), ['a']);
});

test('appendDurable: pořadí, velikost, práva a návrat po chybě', async t => {
  const dir = tmp(t), f = path.join(dir, 'log');
  await Promise.all(Array.from({ length: 30 }, (_, i) => u.appendDurable(f, `${i}\n`)));
  assert.equal(fs.readFileSync(f, 'utf8'), Array.from({ length: 30 }, (_, i) => `${i}\n`).join(''));
  if (posix) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const before = fs.readFileSync(f, 'utf8');
  const open = fsp.open;
  const m = t.mock.method(fsp, 'open', async (...a) => {
    const fh = await open(...a);
    let first = true;
    const sync = fh.datasync.bind(fh);
    fh.datasync = async () => { if (first) { first = false; throw Object.assign(new Error('plno'), { code: 'ENOSPC' }); } return sync(); };
    return fh;
  });
  const err = await u.appendDurable(f, 'zbytek').catch(e => e);
  m.mock.restore();
  assert.equal(err.code, 'ENOSPC');
  assert.equal(err.torn, undefined);
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  assert.equal(await u.appendDurable(f, 'x'), before.length + 1);
});

test('fsyncDir a ensureDir', async t => {
  const dir = tmp(t);
  await u.fsyncDir(dir);
  const deep = path.join(dir, 'a', 'b', 'c');
  await u.ensureDir(deep);
  await u.ensureDir(deep);
  assert.ok(fs.statSync(deep).isDirectory());
  if (posix) assert.equal(fs.statSync(path.join(dir, 'a')).mode & 0o777, 0o700);
});
