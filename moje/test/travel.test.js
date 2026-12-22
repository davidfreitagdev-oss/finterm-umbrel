// Rozpoznání rezervací bez AI (lib/travel.js) nad syntetickými potvrzeními z podkladů a kontrola cesty.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as travel from '../../finterm-terminal/hooks/moje/lib/travel.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cesty');
const NOW = Date.parse('2026-12-21T09:00:00.000Z');
const read = n => fs.readFileSync(path.join(DIR, n));
const mail = n => travel.fromMail(read(`${n}.eml`), { now: NOW });

test('let tam a zpět z JSON-LD: spoj, místa, místní čas a posun zvlášť', () => {
  const [a, b, ...rest] = mail('let-zpatecni-jsonld');
  assert.equal(rest.length, 0);
  assert.equal(a.kind, 'let');
  assert.equal(a.number, 'XV 110');
  assert.equal(b.number, 'XV 111', 'číslo letu s kódem dopravce se nezdvojí');
  assert.deepEqual([a.fromCode, a.toCode, a.from, a.to], ['PRG', 'LIS', 'Praha Ruzyně', 'Lisabon']);
  assert.deepEqual(a.start, { local: '2027-03-04T06:15', offset: '+01:00', tz: null });
  assert.deepEqual(a.end, { local: '2027-03-04T08:45', offset: '+00:00', tz: null }, 'přílet v místním čase Lisabonu, nepřepočítaný');
  assert.equal(b.end.local, '2027-03-11T23:50');
  assert.equal(a.state, 'navrh', 'co přišlo z cizího textu, je vždy návrh');
  assert.equal(a.code, 'VZOR42');
  assert.equal(a.seat, '9A');
  assert.equal(a.provider, 'Vzorové aerolinky');
  assert.deepEqual(a.persons, ['Jana Vzorová']);
  assert.equal(a.via, 'jsonld');
  assert.match(a.evidence, /XV/);
  assert.match(a.title, /XV 110 Praha Ruzyně → Lisabon/);
});

test('palubní vstupenka .pkpass se sloučí s letem; bez sémantiky je čas nejistý', () => {
  const [flight] = mail('let-zpatecni-jsonld');
  const [pass] = mail('palubka-pkpass');
  assert.equal(pass.key, flight.key);
  assert.deepEqual(pass.start, { local: '2027-03-04T06:15', offset: '+01:00', tz: 'Europe/Prague' });
  const bare = travel.fromPkpass(read('palubka-bez-semantiky.pkpass'), { now: NOW });
  assert.equal(bare.key, flight.key);
  assert.equal(bare.start.local, '2027-03-04T05:30', 'relevantDate je čas nástupu');
  assert.deepEqual(bare.unsure, ['start']);
  assert.equal(bare.number, 'XV 110');
  assert.equal(bare.seat, '9A');
  assert.equal(travel.fromFile({ name: 'palubka.pkpass', buffer: read('palubka-semantika.pkpass'), now: NOW })[0].fromCode, 'PRG');
});

test('hotel: pole podle Googlu i schema.org, zrušení míří na stejnou položku', () => {
  const [hotel] = mail('hotel-google-pole');
  const [cancel] = mail('hotel-zruseni');
  assert.equal(hotel.kind, 'ubytovani');
  assert.equal(hotel.title, 'Hotel U Vzoru');
  assert.equal(hotel.address, 'Rua Exemplo 1, 1000-000 Lisboa, PT');
  assert.equal(hotel.phone, '+351 000 000 000');
  assert.equal(cancel.key, hotel.key);
  assert.equal(cancel.state, 'zruseno');
});

test('vlak v @graph, autobus v microdata, akce s čárkou navíc, auto s cenou', () => {
  const [train] = mail('vlak-graph-jsonld');
  assert.equal(train.seat, 'vůz 261, místo 45');
  assert.equal(train.number, 'EC 999');
  const [bus] = mail('autobus-microdata');
  assert.equal(bus.kind, 'autobus');
  assert.deepEqual(bus.persons, ['Jana Vzorová']);
  assert.equal(bus.provider, 'Vzorbus & syn', 'entita &amp; se dekóduje');
  assert.equal(bus.start.local, '2027-02-01T07:00');
  assert.equal(bus.via, 'microdata');
  const [event] = mail('akce-carka-navic');
  assert.equal(event.title, 'Koncert Vzorového orchestru');
  assert.equal(event.kind, 'akce');
  const [car] = mail('auto-jsonld');
  assert.equal(car.kind, 'auto');
  assert.deepEqual(car.price, { amount: 182.5, currency: 'EUR' });
});

test('chybějící čárka mezi objekty a datum MM-dd-yyyy: 4. února, ne 2. dubna, nejisté', () => {
  const list = mail('let-chybi-carka-datum-mdy');
  assert.equal(list.length, 2);
  assert.equal(list[0].start.local, '2027-02-04T18:35');
  assert.deepEqual(list[0].unsure, ['start', 'end']);
});

test('.ics: TZID se nepřevádí, UTC se převede do pražského času a označí, kód z popisu, VALARM se přeskočí', () => {
  const [a, b] = mail('vlak-jen-ics');
  assert.equal(a.code, 'ABC123');
  assert.deepEqual(a.start, { local: '2027-01-20T14:20', offset: null, tz: 'Europe/Prague' });
  assert.equal(a.kind, 'vlak');
  assert.ok(a.unsure.includes('kind'), 'druh z .ics je odhad');
  assert.equal(b.start.local, '2027-01-24T14:05');
  assert.equal(b.start.offset, '+01:00');
  assert.ok(b.unsure.includes('start'));
  assert.deepEqual(travel.fromFile({ name: 'jizda.ics', buffer: read('jizda.ics') }).map(x => x.key), [a.key, b.key]);
});

test('přeposlaný e-mail bez strukturovaných dat nic nenajde; neznámý soubor také ne', () => {
  assert.deepEqual(mail('preposlany-bez-dat'), []);
  assert.deepEqual(travel.fromFile({ name: 'obrazek.png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) }), []);
  assert.deepEqual(travel.fromFile({ name: 'x.eml', buffer: Buffer.alloc(0) }), []);
});

test('čas: tečky = den první, pomlčky = měsíc první, samotné datum bez doplnění času, převod do pásma', () => {
  assert.equal(travel.parseTime('4. 3. 2027 6:15').local, '2027-03-04T06:15');
  assert.equal(travel.parseTime('02-02-2018 18:35').local, '2018-02-02T18:35');
  assert.deepEqual(travel.parseTime('2027-03-04'), { local: '2027-03-04', offset: null, unsure: false });
  assert.equal(travel.parseTime('2027-02-30T10:00'), null);
  assert.equal(travel.parseTime({ '@value': '2027-03-04T10:00:00Z' }).offset, 'Z');
  assert.equal(travel.inZone('2025-12-09T23:00:00Z', 'America/Chicago'), '2025-12-09T17:00');
  assert.equal(travel.zoneOffset('2027-07-01T10:00:00Z', 'Europe/Prague'), '+02:00');
  assert.equal(travel.validZone('Neexistuje/Pasmo'), false);
});

test('odolnost: zip bomba, obří a rozbité HTML, nekonečné značky a uvozovky skončí rychle', () => {
  // ZIP s pass.json, který se rozbalí na víc než limit
  const big = zlib.deflateRawSync(Buffer.alloc(travel.LIMIT.zipEntry + 10, 0x20));
  const name = Buffer.from('pass.json');
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(big.length, 18); local.writeUInt32LE(travel.LIMIT.zipEntry + 10, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(big.length, 20); central.writeUInt32LE(100, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const cdOff = 30 + name.length + big.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(cdOff, 16);
  const bomb = Buffer.concat([local, name, big, central, name, end]);
  assert.equal(travel.fromPkpass(bomb), null, 'rozbalení nad limit skončí bez výsledku');

  const t0 = Date.now();
  const nasty = '<a title="'.repeat(40_000) + '<div itemscope itemtype="http://schema.org/FlightReservation">'.repeat(2000) + '<script type="application/ld+json">{'.repeat(5000);
  assert.deepEqual(travel.fromHtml(nasty), []);
  assert.deepEqual(travel.fromHtml(`itemscope${'<a "'.repeat(500_000)}`), [], 'tisíce neuzavřených značek');
  assert.deepEqual(travel.fromHtml('<script'.repeat(280_000)), []);
  assert.deepEqual(travel.microdata(`<p itemscope>${'<b>'.repeat(100_000)}`), [{ '@type': '' }]);
  assert.ok(Date.now() - t0 < 3000, `rozbor trval ${Date.now() - t0} ms`);
  assert.deepEqual(travel.fromIcs(`BEGIN:VCALENDAR\n${'BEGIN:VEVENT\nDTSTART:2027\n'.repeat(10_000)}`), []);
});

test('odolnost: microdata v lineárním čase i pro hluboké vnoření s textem a zavírací značky bez protějšku', () => {
  // regrese: každý text procházel celý zásobník a každá zavírací značka ho prohledávala (2 MB ~1–2,5 s)
  const N = travel.LIMIT.html;
  const best = fn => { let t = Infinity; for (let k = 0; k < 3; k++) { const a = performance.now(); fn(); t = Math.min(t, performance.now() - a); } return t; };
  const textual = depth => { let s = `<div itemscope itemtype="x/FlightReservation">${'<span itemprop="a">'.repeat(depth)}`; while (s.length < N) s += 'a<br>'; return s; };
  const closing = depth => { let s = `<div itemscope>${'<b>'.repeat(depth)}`; while (s.length < N) s += '</x>'; return s; };
  for (const [name, make] of [['text v hlubokém vnoření', textual], ['zavírací značky bez protějšku', closing]]) {
    const deep = make(199), shallow = make(5);
    const tDeep = best(() => travel.microdata(deep)), tShallow = best(() => travel.microdata(shallow));
    // hloubka zásobníku nesmí práci násobit (dřív zhruba 40× pro 200 proti 5)
    assert.ok(tDeep < tShallow * 3 + 60, `${name}: ${Math.round(tDeep)} ms při hloubce 199 proti ${Math.round(tShallow)} ms při hloubce 5`);
    assert.ok(tDeep < 1500, `${name}: ${Math.round(tDeep)} ms`);
  }
  // výsledek se nemění: vnořené textové vlastnosti i neuzavřené značky
  const [r] = travel.microdata('<div itemscope itemtype="http://schema.org/LodgingReservation"><span itemprop="reservationNumber">AB<b>12</b></span><div itemprop="reservationFor" itemscope itemtype="http://schema.org/LodgingBusiness"><span itemprop="name">Hotel <i>U Vzoru</i></div></div>');
  assert.equal(r['@type'], 'LodgingReservation');
  assert.equal(r.reservationNumber, 'AB12');
  assert.deepEqual(r.reservationFor, { '@type': 'LodgingBusiness', name: 'Hotel U Vzoru' }, 'neuzavřená vlastnost patří své položce');
  const many = travel.microdata(`<div itemscope>${'<b itemprop="x">y</b>'.repeat(100)}</div>`);
  assert.equal(many[0].x.length, 50, 'opakovaná vlastnost nejvýš 50×');
  assert.deepEqual(travel.microdata('<div itemscope><span itemprop="__proto__">x</span><span itemprop="constructor">y</span></div>')[0], { '@type': '', constructor: 'y' });
});

test('cizí text: řídicí znaky směru se odstraní, odkazy jen https, délky oříznuté', () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'LodgingReservation', reservationNumber: 'X1', checkinDate: '2027-05-01', checkoutDate: '2027-05-03',
    reservationFor: { name: `‮Hotel ${'A'.repeat(500)}` }, url: 'javascript:alert(1)', modifyReservationUrl: 'http://hotel.example/zmena',
  })}</script>`;
  const [h] = travel.fromHtml(html);
  assert.ok(!h.title.includes('‮'));
  assert.equal([...h.title].length, 200);
  assert.equal(h.url, null);
  assert.deepEqual(h.start, { local: '2027-05-01', offset: null, tz: null }, 'samotné datum zůstane bez času');
});

test('položka od jiného modulu: tvar kolekce i tvar z podkladů, vždy návrh', () => {
  const a = travel.normalizeItem({ kind: 'let', title: 'cokoli', number: 'XV 110', start: '2027-03-04T06:15+01:00', from: 'Praha', to: 'Lisabon', code: 'VZOR42', state: 'potvrzeno', price: { amount: 1999.5, currency: 'CZK' } });
  assert.equal(a.state, 'navrh');
  assert.deepEqual(a.start, { local: '2027-03-04T06:15', offset: '+01:00', tz: null });
  assert.equal(a.title, 'XV 110 Praha → Lisabon');
  assert.deepEqual(a.price, { amount: 1999.5, currency: 'CZK' });
  const b = travel.normalizeItem({ druh: 'jizda', nazev: 'Brno → Praha', od: '2027-01-20T14:20', odkud: 'Brno', kam: 'Praha', nejiste: true, cena: '250', mena: 'CZK' });
  assert.equal(b.kind, 'jine');
  assert.ok(b.unsure.includes('kind') && b.unsure.includes('start'));
  assert.deepEqual(b.price, { amount: 250, currency: 'CZK' });
  // tvar z Pošty: čas {t|local, offset}, kód místa v závorce, číslo letu v názvu, zrušení jako příznak
  const [flight] = mail('let-zpatecni-jsonld');
  const p = travel.normalizeItem({ kind: 'let', title: 'Let XV 110', provider: 'Vzorové aerolinky', code: 'VZOR42', start: { t: '2027-03-04T06:15', offset: '+0100', tz: null }, end: { local: '2027-03-04T08:45', offset: '+00:00' }, from: 'Praha Ruzyně (PRG)', to: 'Lisabon (LIS)', unsure: [], cancelled: true, key: 'f'.repeat(16) });
  assert.equal(p.key, flight.key, 'stejná rezervace z Pošty i ze souboru má stejný klíč');
  assert.deepEqual([p.number, p.from, p.fromCode, p.toCode, p.state, p.start.offset], ['XV 110', 'Praha Ruzyně', 'PRG', 'LIS', 'zruseno', '+01:00']);
  assert.equal(travel.normalizeItem({ kind: 'let', title: 'Bez času' }), null);
  assert.equal(travel.normalizeItem({ kind: 'let', start: '2027-01-01' }), null, 'bez názvu a místa se nic nevytvoří');
  assert.equal(travel.normalizeItem('text'), null);
});

const it = (id, kind, start, end, extra = {}) => ({ id, kind, title: id, start: { local: start, offset: null, tz: null }, end: end ? { local: end, offset: null, tz: null } : null, state: 'potvrzeno', unsure: [], ...extra });

test('kontrola cesty: chybějící noc, přesun, doklady a pojištění', () => {
  const items = [
    it('tam', 'let', '2027-03-04T06:15', '2027-03-04T08:45', { from: 'Praha Ruzyně', fromCode: 'PRG', to: 'Lisabon', toCode: 'LIS' }),
    it('hotel', 'ubytovani', '2027-03-04T15:00', '2027-03-08T11:00'),
    it('vlak', 'vlak', '2027-03-09T10:00', '2027-03-09T13:00', { from: 'Porto Campanhã', to: 'Lisboa Oriente' }),
    it('zpet', 'let', '2027-03-11T19:30', '2027-03-11T23:50', { from: 'Lisabon', fromCode: 'LIS', to: 'Praha', toCode: 'PRG' }),
    it('navrh', 'akce', '2027-03-05T19:00', null, { state: 'navrh' }),
  ];
  const docs = [
    { kind: 'doklad', title: 'Cestovní pas', validTo: '2027-03-10' },
    { kind: 'doklad', title: 'Občanský průkaz', validTo: '2027-06-01' },
    { kind: 'pojistka', title: 'Cestovní pojištění Ukázka', validTo: '2027-12-31', date: '2027-01-01' },
  ];
  const { range, findings } = travel.checkTrip({ trip: { title: 'Lisabon' }, items, docs, today: '2026-12-21' });
  assert.deepEqual(range, { from: '2027-03-04', to: '2027-03-11' });
  const codes = findings.map(f => f.code);
  const nights = findings.filter(f => f.code === 'noc');
  assert.deepEqual(nights.map(f => [f.from, f.to]), [['2027-03-08', '2027-03-10']], 'noci 8.–11. 3. bez ubytování');
  assert.ok(codes.includes('presun'), 'přílet do Lisabonu, vlak z Porta');
  assert.match(findings.find(f => f.code === 'presun').text, /Porto/);
  assert.equal(findings.find(f => f.code === 'doklad').level, 'warn');
  assert.match(findings.find(f => f.code === 'doklad').text, /Cestovní pas platí jen do 10\. 3\. 2027/);
  assert.ok(codes.includes('doklad-brzy'), 'občanka platí méně než půl roku po návratu');
  assert.equal(findings.find(f => f.code === 'pojisteni').level, 'good');
  assert.ok(codes.includes('navrhy'));
  assert.ok(!codes.includes('navrat'), 'Praha Ruzyně a Praha je stejné místo');

  const locked = travel.checkTrip({ trip: { title: 'x' }, items, docs: null, today: '2026-12-21' }).findings;
  assert.ok(locked.some(f => f.code === 'zamceno'));
  assert.ok(!locked.some(f => f.code.startsWith('doklad')));
  assert.ok(travel.checkTrip({ trip: { title: 'x' }, items, docs: undefined, today: '2026-12-21' }).findings.some(f => f.code === 'bez-dokumentu'));
  const full = travel.checkTrip({ trip: { title: 'x' }, items: [...items, it('hotel2', 'ubytovani', '2027-03-08', '2027-03-11')], docs: [], today: '2026-12-21' }).findings;
  assert.ok(!full.some(f => f.code === 'noc'));
  assert.ok(full.some(f => f.code === 'doklad-chybi') && full.some(f => f.code === 'pojisteni-chybi'));
});

test('seskupení: položky do dvou dnů od sebe jako jedna cesta, blízko existující cesty jako přidání', () => {
  const items = [
    it('a', 'let', '2027-03-04T06:15', '2027-03-04T08:45', { to: 'Lisabon' }),
    it('b', 'ubytovani', '2027-03-04T15:00', '2027-03-11T11:00'),
    it('c', 'let', '2027-03-11T19:30', null),
    it('d', 'vlak', '2027-05-01T08:00', null),
    it('e', 'akce', '2027-06-10T19:00', null),
    it('f', 'ubytovani', '2027-06-09', '2027-06-10', { tripId: 'T1' }),
    it('g', 'akce', '2027-06-12T10:00', null),
  ];
  const s = travel.suggestTrips(items, [{ id: 'T1', title: 'Léto' }]);
  assert.deepEqual(s.find(x => x.type === 'pridat'), { type: 'pridat', tripId: 'T1', itemIds: ['e', 'g'] });
  const nova = s.filter(x => x.type === 'nova');
  assert.equal(nova.length, 1, 'samotný vlak cestu netvoří');
  assert.deepEqual(nova[0].itemIds, ['a', 'b', 'c']);
  assert.equal(nova[0].title, 'Lisabon');
  assert.deepEqual([nova[0].from, nova[0].to], ['2027-03-04', '2027-03-11']);
});
