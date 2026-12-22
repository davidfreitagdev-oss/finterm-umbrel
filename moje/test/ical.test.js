// Rozbor iCal: 10 kalendářů z podkladů (výskyty podle .expected.json, i nepřátelský), příklady z RFC 5545, pásma,
// meze proti nepřátelskému vstupu, vlákno s limitem času a kontrola adresy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as I from '../../finterm-terminal/hooks/moje/lib/ical/ical.js';
import { createIcalParser, checkIcalUrl, ParseError } from '../../finterm-terminal/hooks/moje/lib/ical/index.js';
import { createOffload } from '../../finterm-terminal/hooks/moje/lib/offload.js';

// rozbor jde přes ctx.offload jádra (vlákno se stropem času a paměti), stejně jako v aplikaci
const { parse: parseInWorker, stop: stopParsing } = createIcalParser(createOffload().offload);

const DIR = fileURLToPath(new URL('./fixtures/ical/', import.meta.url));
const FILES = fs.readdirSync(DIR).filter(f => f.endsWith('.ics')).sort();
const key = e => [e.start, e.end, e.allDay, e.summary].join(' | ');
const expected = f => JSON.parse(fs.readFileSync(DIR + f.replace('.ics', '.expected.json'), 'utf8'));

function check(f, r, x) {
  assert.deepEqual(r.events.map(key).sort(), x.events.map(key).sort(), `${f}: výskyty`);
  for (const e of x.events) {
    const g = r.events.find(q => key(q) === key(e));
    for (const k in e) assert.equal(g?.[k], e[k], `${f}: ${e.summary} ${k}`);
  }
  assert.deepEqual([...r.warnings].sort(), [...(x.warnings || [])].sort(), `${f}: varování`);
}

test('všech 10 kalendářů z podkladů dává výskyty podle .expected.json', () => {
  assert.equal(FILES.length, 10);
  for (const f of FILES) {
    const x = expected(f), t = performance.now();
    const r = I.parseCalendar(fs.readFileSync(DIR + f), { from: Date.parse(x.from), to: Date.parse(x.to) });
    check(f, r, x);
    if (x.name) assert.equal(r.name, x.name);
    assert.ok(performance.now() - t < 1000, `${f}: čas`);
  }
});

test('tytéž kalendáře přes worker_threads, včetně nepřátelského 09', async () => {
  for (const f of FILES) {
    const x = expected(f);
    const r = await parseInWorker(fs.readFileSync(DIR + f), { from: Date.parse(x.from), to: Date.parse(x.to) });
    assert.equal(r.same, false);
    assert.match(r.hash, /^[0-9a-f]{64}$/);
    check(f, r, x);
  }
});

// Příklady z RFC 5545, 3.8.5.3 (všechny začínají 9:00 America/New_York); hodnoty opsané z textu normy.
const NY = 'America/New_York';
const d9 = s => { const m = /^(\d{4})(\d\d)(\d\d)$/.exec(s); return Date.UTC(+m[1], +m[2] - 1, +m[3], 9); };
const RFC = [
  ['každý desátý den', '19970902', 'FREQ=DAILY;INTERVAL=10;COUNT=5', '19970902 19970912 19970922 19971002 19971012'],
  ['v lednu denně', '19980101', 'FREQ=YEARLY;UNTIL=20000131T140000Z;BYMONTH=1;BYDAY=SU,MO,TU,WE,TH,FR,SA', [1998, 1999, 2000].flatMap(y => Array.from({ length: 31 }, (_, i) => `${y}01${String(i + 1).padStart(2, '0')}`)).join(' ')],
  ['po, st, pá ob týden', '19970901', 'FREQ=WEEKLY;INTERVAL=2;UNTIL=19971224T000000Z;WKST=SU;BYDAY=MO,WE,FR', '19970901 19970903 19970905 19970915 19970917 19970919 19970929 19971001 19971003 19971013 19971015 19971017 19971027 19971029 19971031 19971110 19971112 19971114 19971124 19971126 19971128 19971208 19971210 19971212 19971222'],
  ['první pátek', '19970905', 'FREQ=MONTHLY;COUNT=10;BYDAY=1FR', '19970905 19971003 19971107 19971205 19980102 19980206 19980306 19980403 19980501 19980605'],
  ['první a poslední neděle', '19970907', 'FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1SU,-1SU', '19970907 19970928 19971102 19971130 19980104 19980125 19980301 19980329 19980503 19980531'],
  ['předposlední pondělí', '19970922', 'FREQ=MONTHLY;COUNT=6;BYDAY=-2MO', '19970922 19971020 19971117 19971222 19980119 19980216'],
  ['třetí den od konce', '19970928', 'FREQ=MONTHLY;BYMONTHDAY=-3', '19970928 19971029 19971128 19971229 19980129 19980226'],
  ['první a poslední den', '19970930', 'FREQ=MONTHLY;COUNT=10;BYMONTHDAY=1,-1', '19970930 19971001 19971031 19971101 19971130 19971201 19971231 19980101 19980131 19980201'],
  ['10.–15. ob 18 měsíců', '19970910', 'FREQ=MONTHLY;INTERVAL=18;COUNT=10;BYMONTHDAY=10,11,12,13,14,15', '19970910 19970911 19970912 19970913 19970914 19970915 19990310 19990311 19990312 19990313'],
  ['každé úterý ob měsíc', '19970902', 'FREQ=MONTHLY;INTERVAL=2;BYDAY=TU', '19970902 19970909 19970916 19970923 19970930 19971104 19971111 19971118 19971125 19980106 19980113 19980120 19980127 19980303 19980310 19980317 19980324 19980331'],
  ['červen a červenec', '19970610', 'FREQ=YEARLY;COUNT=10;BYMONTH=6,7', '19970610 19970710 19980610 19980710 19990610 19990710 20000610 20000710 20010610 20010710'],
  ['den v roce', '19970101', 'FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200', '19970101 19970410 19970719 20000101 20000409 20000718 20030101 20030410 20030719 20060101'],
  ['dvacáté pondělí', '19970519', 'FREQ=YEARLY;BYDAY=20MO', '19970519 19980518 19990517'],
  ['týden 20', '19970512', 'FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO', '19970512 19980511 19990517'],
  ['čtvrtky v březnu', '19970313', 'FREQ=YEARLY;BYMONTH=3;BYDAY=TH', '19970313 19970320 19970327 19980305 19980312 19980319 19980326 19990304 19990311 19990318 19990325'],
  ['pátek třináctého', '19980213', 'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13', '19980213 19980313 19981113 19990813 20001013'],
  ['sobota po první neděli', '19970913', 'FREQ=MONTHLY;BYDAY=SA;BYMONTHDAY=7,8,9,10,11,12,13', '19970913 19971011 19971108 19971213 19980110 19980207 19980307 19980411 19980509 19980613'],
  ['volby v USA', '19961105', 'FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8', '19961105 20001107 20041102'],
  ['třetí z út, st, čt', '19970904', 'FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3', '19970904 19971007 19971106'],
  ['předposlední pracovní den', '19970929', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2', '19970929 19971030 19971127 19971230 19980129 19980226 19980330'],
  ['neplatné 30. 2.', '20070115', 'FREQ=MONTHLY;BYMONTHDAY=15,30;COUNT=5', '20070115 20070130 20070215 20070315 20070330'],
];

test('příklady z RFC 5545, 3.8.5.3', () => {
  for (const [name, start, rule, want] of RFC) {
    const L = d9(start);
    const got = I.expandRule(rule, L, { from: L, to: d9('20101231'), toUtc: l => I.localToUtc(l, NY) }).list.map(l => new Date(l).toISOString().slice(0, 10).replace(/-/g, ''));
    const exp = want.split(' ');
    assert.deepEqual(got.slice(0, exp.length + (rule.includes('COUNT') || rule.includes('UNTIL') ? 5 : 0)), exp, name);
  }
});

test('pásma: dvojznačný čas, jarní mezera, převod sem a zpět, hranice v Praze', () => {
  assert.equal(I.localToUtc(Date.UTC(2007, 10, 4, 1, 30), NY), Date.UTC(2007, 10, 4, 5, 30));
  assert.equal(I.localToUtc(Date.UTC(2007, 2, 11, 2, 30), NY), Date.UTC(2007, 2, 11, 7, 30));
  for (const z of ['Europe/Prague', NY, 'Australia/Lord_Howe', 'Asia/Kathmandu', 'Pacific/Apia', 'Africa/Casablanca']) {
    for (let u = Date.UTC(2024, 0, 1); u < Date.UTC(2028, 0, 1); u += 7 * 3_600_000 + 60_000) {
      const L = u + I.offsetAt(u, z), b = I.localToUtc(L, z);
      assert.ok(b === u || (b < u && b + I.offsetAt(b, z) === L), `${z} ${u}`);
    }
  }
  for (const [L, U] of [['2026-03-29T01:59', '2026-03-29T00:59'], ['2026-03-29T02:00', '2026-03-29T01:00'], ['2026-03-29T03:00', '2026-03-29T01:00'],
    ['2026-10-25T01:59', '2026-10-24T23:59'], ['2026-10-25T02:00', '2026-10-25T00:00'], ['2026-10-25T02:59', '2026-10-25T00:59'], ['2026-10-25T03:00', '2026-10-25T02:00']]) {
    assert.equal(new Date(I.localToUtc(Date.parse(`${L}Z`), 'Europe/Prague')).toISOString().slice(0, 16), U, L);
  }
  // Intl bere i „+01:00“ a „EST“, ty se ale jako TZID nepřijmou
  assert.equal(I.resolveZone('EST'), null);
  assert.equal(I.resolveZone('+01:00'), null);
  assert.equal(I.resolveZone('/mozilla.org/20050126_1/Europe/Prague'), 'Europe/Prague');
});

const cal = body => Buffer.from(`BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}END:VCALENDAR\r\n`);
const ev = (uid, lines) => `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20261221T193424Z\r\n${lines.join('\r\n')}\r\nEND:VEVENT\r\n`;
const WINDOW = { from: Date.parse('2026-10-22T00:00:00Z'), to: Date.parse('2028-01-27T00:00:00Z') };

test('nepřátelské vstupy: obří COUNT, BYHOUR × BYMINUTE, obří trvání, rekurze a počet událostí skončí rychle', () => {
  const t = performance.now();
  const r = I.parseCalendar(cal([
    ev('obri-count', ['DTSTART;VALUE=DATE:19000101', 'RRULE:FREQ=DAILY;COUNT=999999999', 'SUMMARY:Obří COUNT']),
    ev('minuty', ['DTSTART:20270101T000000Z', `RRULE:FREQ=DAILY;BYHOUR=${Array.from({ length: 24 }, (_, i) => i)};BYMINUTE=${Array.from({ length: 60 }, (_, i) => i)}`, 'SUMMARY:Každou minutu']),
    ev('trvani', ['DTSTART:20270101T100000Z', 'DURATION:P99999999W', 'SUMMARY:Navždy']),
    ev('rok-0050', ['DTSTART:00500101T100000Z', 'SUMMARY:Starověk']),
    ev('many-ex', ['DTSTART:20270101T100000Z', 'RRULE:FREQ=DAILY;COUNT=3', `EXDATE:${Array.from({ length: 8000 }, () => '20270102T100000Z').join(',')}`, 'SUMMARY:Výjimky']),
    ev('zly-bymonthday', ['DTSTART:20270105T100000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=0,99', 'SUMMARY:Nesmysl']),
  ].join('')), WINDOW);
  assert.ok(performance.now() - t < 10_000, 'hotovo včas');
  const by = s => r.events.filter(e => e.summary === s);
  assert.equal(by('Každou minutu').length, I.LIMITS.perEvent, 'strop výskytů jedné události');
  assert.equal(by('Navždy').length, 1);
  assert.equal(by('Navždy')[0].end, '2037-01-08T10:00:00Z', 'trvání se omezí na 3660 dní');
  assert.equal(by('Starověk').length, 0);
  assert.equal(by('Výjimky').length, 2);
  assert.equal(by('Nesmysl').length, 1, 'nepodporované pravidlo: jen první výskyt');
  assert.ok(r.warnings.includes('opakování s příliš mnoha výskyty se zkrátilo'));
  assert.ok(r.warnings.some(w => w.startsWith('nepodporované pravidlo BYMONTHDAY')));
  assert.ok(r.warnings.includes('událost s příliš mnoha výjimkami, část se vynechala'));

  // vnoření hlubší než 10 úrovní
  assert.throws(() => I.parseCalendar(cal('BEGIN:X\r\n'.repeat(20)), WINDOW), e => e.code === 'DEEP');
  // nad 50 000 událostí se zbytek vynechá s varováním
  const many = cal(Array.from({ length: I.LIMITS.events + 5 }, (_, i) => `BEGIN:VEVENT\r\nUID:${i}\r\nDTSTART;VALUE=DATE:20270101\r\nEND:VEVENT\r\n`).join(''));
  const m = I.parseCalendar(many, WINDOW);
  assert.ok(m.warnings.some(w => w.startsWith('víc než 50000 událostí')));
  assert.equal(m.events.length, I.LIMITS.out, 'a celkový strop výskytů');
  assert.ok(m.warnings.some(w => w.startsWith('víc než 30000 výskytů')));
  // celkový rozpočet práce: každé pravidlo dá aspoň první výskyt a varování
  const budget = new I.Budget(300, 300);
  const b = I.occurrences(I.parseIcs(cal(ev('b', ['DTSTART;VALUE=DATE:20270101', 'RRULE:FREQ=YEARLY;BYMONTH=1,2,3,4,5,6,7,8,9,10,11,12;BYDAY=MO,TU,WE,TH,FR,SA,SU', 'SUMMARY:Každý den']))), { ...WINDOW, budget });
  assert.equal(b.events.length, 1);
  assert.ok(b.warnings.includes('opakování s příliš mnoha výskyty se zkrátilo'));
  assert.ok(b.warnings.includes('kalendář je příliš složitý, část opakování se vynechala'));
});

test('události bez UID se neslijí, ATTENDEE s mou adresou dá PARTSTAT, popis se zkrátí', () => {
  const r = I.parseCalendar(cal([
    'BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20270101\r\nSUMMARY:První bez UID\r\nEND:VEVENT\r\n',
    'BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20270102\r\nSUMMARY:Druhá bez UID\r\nEND:VEVENT\r\n',
    ev('pozvanka', ['DTSTART:20270103T100000Z', 'DTEND:20270103T110000Z', 'SUMMARY:Pozvánka', 'ATTENDEE;PARTSTAT=DECLINED;CN=Jan Příklad:mailto:Jan@Example.com',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:jina@example.com', `DESCRIPTION:${'x'.repeat(5000)}`]),
  ].join('')), { ...WINDOW, me: ['jan@example.com'] });
  assert.deepEqual(r.events.map(e => e.summary), ['První bez UID', 'Druhá bez UID', 'Pozvánka']);
  assert.equal(r.events[2].partstat, 'DECLINED');
  assert.equal(r.events[2].description.length, I.LIMITS.description);
});

test('DURATION u události s časem: hodiny nad 24 se neořezávají, dny nominálně, strop platí pro součet', () => {
  const W = { from: Date.parse('2027-01-01T00:00:00Z'), to: Date.parse('2027-06-01T00:00:00Z') };
  const end = (dur, start = 'DTSTART:20270103T100000Z') => I.parseCalendar(cal(ev('d', [start, `DURATION:${dur}`, 'SUMMARY:Dlouhá'])), W).events[0].end;
  assert.equal(end('PT36H'), '2027-01-04T22:00:00Z');
  assert.equal(end('PT26H'), '2027-01-04T12:00:00Z');
  assert.equal(end('PT48H'), '2027-01-05T10:00:00Z');
  assert.equal(end('P1DT12H'), '2027-01-04T22:00:00Z');
  assert.equal(end('PT90M'), '2027-01-03T11:30:00Z');
  assert.equal(end('-PT2H'), '2027-01-03T10:00:00Z', 'záporné trvání = nulová délka');
  // přes změnu času: den nominálně (stejná místní hodina), hodiny přesně
  assert.equal(end('P1D', 'DTSTART;TZID=Europe/Prague:20270327T120000'), '2027-03-28T10:00:00Z');
  assert.equal(end('PT24H', 'DTSTART;TZID=Europe/Prague:20270327T120000'), '2027-03-28T11:00:00Z');
  // strop 3660 dní platí pro dny i hodiny dohromady
  assert.equal(end('PT99999999H'), '2037-01-10T10:00:00Z');
  assert.equal(end('P3660DT5H'), '2037-01-10T10:00:00Z');
});

test('stovky řádků EXDATE před UID a SUMMARY (jak je píše Google): název, UID i přesunutý výskyt zůstanou', () => {
  const ex = Array.from({ length: 1_005 }, (_, i) => `EXDATE;TZID=Europe/Prague:${new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '')}T090000`);
  const master = ['BEGIN:VEVENT', 'DTSTART;TZID=Europe/Prague:20200101T090000', 'DTEND;TZID=Europe/Prague:20200101T093000', 'RRULE:FREQ=DAILY', ...ex,
    'DTSTAMP:20261221T080000Z', 'UID:standup@example.com', 'SUMMARY:Standup', 'END:VEVENT'].join('\r\n');
  const moved = ['BEGIN:VEVENT', 'UID:standup@example.com', 'RECURRENCE-ID;TZID=Europe/Prague:20270105T090000', 'DTSTART;TZID=Europe/Prague:20270105T110000',
    'DTEND;TZID=Europe/Prague:20270105T113000', 'SUMMARY:Standup přesunutý', 'END:VEVENT'].join('\r\n');
  const r = I.parseCalendar(cal(`${master}\r\n${moved}\r\n`), { from: Date.parse('2027-01-04T23:00:00Z'), to: Date.parse('2027-01-06T23:00:00Z') });
  assert.deepEqual(r.events.map(e => [e.summary, e.start, e.uid]), [
    ['Standup přesunutý', '2027-01-05T10:00:00Z', 'standup@example.com'],
    ['Standup', '2027-01-06T08:00:00Z', 'standup@example.com'],
  ]);
  assert.deepEqual(r.warnings, []);

  // nad strop LIMITS.dates řádků se zbytek vynechá s varováním, ne tiše; UID a SUMMARY za nimi zůstanou
  const many = Array.from({ length: I.LIMITS.dates + 3 }, (_, i) => `EXDATE:${new Date(Date.UTC(2000, 0, 1) + i * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '')}T090000Z`);
  const big = I.parseCalendar(cal(['BEGIN:VEVENT', 'DTSTART:20000101T090000Z', 'RRULE:FREQ=DAILY', ...many, 'UID:velka@example.com', 'SUMMARY:Velká řada', 'END:VEVENT', ''].join('\r\n')),
    { from: Date.parse('2027-01-05T00:00:00Z'), to: Date.parse('2027-01-06T00:00:00Z') });
  assert.deepEqual(big.events.map(e => [e.summary, e.uid]), [['Velká řada', 'velka@example.com']]);
  assert.ok(big.warnings.includes('událost s příliš mnoha výjimkami, část se vynechala'));
});

test('událost bez UID má stálý náhradní klíč: stejný po přeházení souboru, různý u dvou událostí ve stejný den', () => {
  const a = 'BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20270101\r\nSUMMARY:První bez UID\r\nEND:VEVENT\r\n';
  const b = 'BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20270101\r\nSUMMARY:Druhá bez UID\r\nEND:VEVENT\r\n';
  const withUid = ev('s-uid', ['DTSTART;VALUE=DATE:20270101', 'SUMMARY:S UID']);
  const keys = r => Object.fromEntries(r.events.map(e => [e.summary, e.key]));
  const one = keys(I.parseCalendar(cal(a + b + withUid), WINDOW)), two = keys(I.parseCalendar(cal(withUid + b + a), WINDOW));
  assert.match(one['První bez UID'], /^[0-9a-f]{32}$/);
  assert.notEqual(one['První bez UID'], one['Druhá bez UID']);
  assert.deepEqual(one, two, 'pořadí v souboru klíč nemění');
  assert.equal(one['S UID'], undefined, 'událost s UID náhradní klíč nemá');
  // dvě úplně stejné události bez UID se také nesloučí
  const twins = I.parseCalendar(cal(a + a), WINDOW).events.map(e => e.key);
  assert.equal(twins.length, 2);
  assert.equal(twins[1], `${twins[0]}-2`);
});

test('okno celodenních událostí se porovnává po dnech (fromDay, toDay), ne podle okamžiku pražské půlnoci', () => {
  const body = ['20261021', '20261022', '20280125', '20280126'].map(d => ev(`d${d}`, [`DTSTART;VALUE=DATE:${d}`, `SUMMARY:D${d}`])).join('');
  // okno modulu pro 21. 12. 2026: 22. 10. 2026 až 25. 1. 2028 včetně; from/to jsou pražské půlnoci v UTC
  const W = { from: Date.parse('2026-10-21T22:00:00Z'), to: Date.parse('2028-01-25T23:00:00Z'), fromDay: '2026-10-22', toDay: '2028-01-26' };
  assert.deepEqual(I.parseCalendar(cal(body), W).events.map(e => e.summary), ['D20261022', 'D20280125']);
});

test('otisk obsahu nezávisí na DTSTAMP, ale pozná změnu události', () => {
  const a = cal(ev('x', ['DTSTART:20270103T100000Z', 'SUMMARY:A']));
  const b = Buffer.from(a.toString().replace('DTSTAMP:20261221T193424Z', 'DTSTAMP:20261222T080000Z'));
  const c = Buffer.from(a.toString().replace('SUMMARY:A', 'SUMMARY:B'));
  assert.equal(I.contentHash(a), I.contentHash(b));
  assert.notEqual(I.contentHash(a), I.contentHash(c));
  assert.equal(I.looksLikeIcs(Buffer.from('\uFEFF  BEGIN:VCALENDAR\r\n')), true);
  assert.equal(I.looksLikeIcs(Buffer.from('<!DOCTYPE html><html>')), false);
});

test('vlákno: stejný otisk vrátí jen same, HTML odmítne, překročený čas a velikost skončí chybou bez obsahu', async () => {
  const buf = cal(ev('x', ['DTSTART:20270103T100000Z', 'SUMMARY:Schůzka']));
  const first = await parseInWorker(buf, WINDOW);
  assert.equal(first.events.length, 1);
  const again = await parseInWorker(buf, { ...WINDOW, prevHash: first.hash });
  assert.deepEqual(again, { ok: true, same: true, hash: first.hash });
  await assert.rejects(parseInWorker(Buffer.from('<html>Not found</html>'), WINDOW), e => e instanceof ParseError && e.code === 'NOT_ICS');
  await assert.rejects(parseInWorker(Buffer.alloc(I.LIMITS.bytes + 1, 65), WINDOW), e => e.code === 'TOO_LARGE');
  // nekonečná práce: worker se po limitu ukončí a server běží dál
  const heavy = cal(Array.from({ length: 300 }, (_, i) => ev(`h${i}`, ['DTSTART;VALUE=DATE:19000101', 'RRULE:FREQ=YEARLY;COUNT=99999999;BYMONTH=1,2,3,4,5,6,7,8,9,10,11,12;BYDAY=MO,TU,WE,TH,FR,SA,SU', 'SUMMARY:Těžké'])).join(''));
  const t = Date.now();
  await assert.rejects(parseInWorker(heavy, { ...WINDOW, timeoutMs: 150 }), e => e.code === 'TIMEOUT' && /2 minuty/.test(e.message));
  assert.ok(Date.now() - t < 5_000);
  // zastavení serveru ukončí běžící rozbor
  const running = parseInWorker(heavy, WINDOW);
  await new Promise(r => setTimeout(r, 100));
  stopParsing();
  await assert.rejects(running, e => e.code === 'ABORTED');
  // po ukončení vlákna jde dál normálně
  assert.equal((await parseInWorker(buf, WINDOW)).events.length, 1);
});

test('adresa kalendáře: jen https na veřejné jméno, webcal se převede, hláška adresu neopakuje', () => {
  const ok = 'https://calendar.example.com/calendar/ical/abc/private-0123456789abcdef/basic.ics';
  assert.equal(checkIcalUrl(ok), ok);
  assert.equal(checkIcalUrl('webcal://kalendar.example.org/k.ics#x'), 'https://kalendar.example.org/k.ics');
  for (const bad of ['http://calendar.example.com/a.ics', 'https://192.168.1.10/a.ics', 'https://[::1]/a.ics', 'https://0x7f.1/a.ics', 'https://localhost/a.ics',
    'https://umbrel.local/a.ics', 'https://moje.tail0000.ts.net/a.ics', 'https://intranet/a.ics', 'https://jan:heslo@example.com/a.ics', 'ftp://example.com/a.ics', 'nesmysl', '', null]) {
    assert.throws(() => checkIcalUrl(bad), e => e.status === 422 && e.field === 'url' && !e.message.includes('example') && !e.message.includes('192'), String(bad));
  }
});
