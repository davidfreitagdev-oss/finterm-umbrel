// Modul kalendář na serveru: iCal ve vlákně, Google přes náhradu ctx.api.google, okno výskytů, tajná adresa, sudo,
// místní události v pražském čase, Dnes, hledání a vrstvy z jiných modulů (zdravotní jen při otevřené části private).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import kalendar from '../../finterm-terminal/hooks/moje/lib/mod/kalendar.js';
import { createTestApp, fakeFetch, fakeClock } from './helpers.js';

const SECRET = 'private-0123456789abcdef0123456789abcdef';
const ICS_URL = `https://kalendar.example.com/calendar/ical/jan.priklad/${SECRET}/basic.ics`;
const HOUR = 3_600_000;

const ev = (uid, lines) => ['BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261221T080000Z', ...lines, 'END:VEVENT'].join('\r\n');
/** Kalendář kolem „dneška“ testů: pondělí 21. 12. 2026, 10:00 v Praze. */
function ics({ stamp = '20261221T080000Z', porada = 'Porada týmu', without = [] } = {}) {
  const events = {
    porada: ev('porada@example.com', ['DTSTART;TZID=Europe/Prague:20261221T140000', 'DTEND;TZID=Europe/Prague:20261221T150000', `SUMMARY:${porada}`, 'LOCATION:Zasedačka 2']),
    zubar: ev('zubar@example.com', ['DTSTART;TZID=Europe/Prague:20261222T080000', 'DTEND;TZID=Europe/Prague:20261222T090000', 'SUMMARY:Prohlídka u zubaře', 'LOCATION:Ordinace Příklad\\, Hlavní 1']),
    dovolena: ev('dovolena@example.com', ['DTSTART;VALUE=DATE:20261228', 'DTEND;VALUE=DATE:20270102', 'SUMMARY:Dovolená', 'TRANSP:TRANSPARENT']),
    kurz: ev('kurz@example.com', ['DTSTART;TZID=Europe/Prague:20261102T180000', 'DTEND;TZID=Europe/Prague:20261102T193000', 'RRULE:FREQ=WEEKLY;BYDAY=MO', 'SUMMARY:Kurz keramiky']),
    stara: ev('stara@example.com', ['DTSTART:20260101T100000Z', 'DTEND:20260101T110000Z', 'SUMMARY:Stará událost']),
    daleka: ev('daleka@example.com', ['DTSTART:20280601T100000Z', 'DTEND:20280601T110000Z', 'SUMMARY:Daleká budoucnost']),
    odmitnuta: ev('odmitnuta@example.com', ['DTSTART;TZID=Europe/Prague:20261221T160000', 'DTEND;TZID=Europe/Prague:20261221T170000', 'SUMMARY:Odmítnutá schůzka', 'ATTENDEE;PARTSTAT=DECLINED:mailto:jan@example.com']),
    rano: ev('rano@example.com', ['DTSTART;TZID=Europe/Prague:20261221T070000', 'DTEND;TZID=Europe/Prague:20261221T080000', 'SUMMARY:Ranní běh']),
  };
  const body = Object.entries(events).filter(([k]) => !without.includes(k)).map(([, v]) => v).join('\r\n');
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:Rodina\r\nX-WR-TIMEZONE:Europe/Prague\r\n${body.replaceAll('DTSTAMP:20261221T080000Z', `DTSTAMP:${stamp}`)}\r\nEND:VCALENDAR\r\n`;
}

const icsResponse = text => new Response(text, { status: 200, headers: { 'content-type': 'text/calendar; charset=utf-8' } });

async function ready(t, { feed = () => ics(), modules = [], ...opts } = {}) {
  const fetchImpl = fakeFetch(url => (url === ICS_URL ? icsResponse(feed()) : null));
  const app = await createTestApp({ modules: [kalendar, ...modules], fetchImpl, ...opts });
  t.after(app.close);
  await app.setup();
  return app;
}

async function addIcal(app, extra = {}) {
  const r = await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Rodina', url: ICS_URL, ...extra });
  assert.equal(r.status, 200, r.text);
  const s = await app.post(`/api/kalendar/kalendare/${r.json.id}/obnovit`);
  assert.equal(s.status, 200, s.text);
  return s.json;
}

/** Posune hodiny, spustí plánovač a znovu se přihlásí (relace mezitím vypršela). */
async function later(app, minutes) {
  app.clock.tick(minutes * 60_000);
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
  assert.equal((await app.unlock()).status, 200);
}

const range = (app, od, to) => app.get(`/api/kalendar?od=${od}&do=${to}`);
const titles = items => items.map(i => i.title).sort();

test('iCal: připojení, rozbor ve vlákně, okno −60 až +400 dní, tajná adresa se nikde neukáže', async t => {
  const app = await ready(t);
  const texts = [];
  const created = await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Rodina', url: ICS_URL });
  texts.push(created.text);
  assert.equal(created.status, 200, created.text);
  assert.deepEqual(created.json.url, { set: true });
  assert.equal(created.json.color, 'c1');
  const synced = await app.post(`/api/kalendar/kalendare/${created.json.id}/obnovit`);
  texts.push(synced.text);
  assert.equal(synced.json.state, 'ok', synced.text);
  assert.equal(synced.json.feedName, 'Rodina');
  assert.equal(app.fetch.calls[0].url, ICS_URL);

  const stored = app.ctx.col('events').list();
  assert.ok(stored.length > 50, 'týdenní kurz v celém okně');
  assert.ok(!stored.some(e => e.title === 'Stará událost' || e.title === 'Daleká budoucnost'), 'mimo okno −60 až +400 dní');
  const kurz = stored.filter(e => e.title === 'Kurz keramiky').map(e => e.start).sort();
  assert.equal(kurz[0], '2026-11-02T17:00:00.000Z', 'první výskyt, 18:00 zimního času');
  assert.ok(kurz.at(-1) < '2028-01-26', 'poslední výskyt v okně');
  assert.ok(stored.every(e => e.source.type === 'ical' && e.source.ref === created.json.id));

  const month = await range(app, '2026-12-01', '2027-01-10');
  texts.push(month.text);
  assert.equal(month.status, 200);
  const porada = month.json.items.find(i => i.title === 'Porada týmu');
  assert.deepEqual({ day: porada.day, time: porada.time, endTime: porada.endTime, at: porada.at, sub: porada.sub, calendar: porada.calendar, editable: porada.editable },
    { day: '2026-12-21', time: '14:00', endTime: '15:00', at: '2026-12-21T13:00:00.000Z', sub: 'Zasedačka 2', calendar: 'Rodina', editable: false });
  const dovolena = month.json.items.find(i => i.title === 'Dovolená');
  assert.deepEqual({ allDay: dovolena.allDay, day: dovolena.day, endDay: dovolena.endDay, busy: dovolena.busy }, { allDay: true, day: '2026-12-28', endDay: '2027-01-01', busy: false });
  assert.equal(month.json.items.find(i => i.title === 'Odmítnutá schůzka').declined, false, 'bez nastavené adresy nejde poznat odmítnutí');
  assert.equal(month.json.layers[0].id, 'udalosti');

  const list = await app.get('/api/kalendar/kalendare');
  texts.push(list.text, (await app.get('/api/audit')).text, (await app.get('/api/nastaveni')).text);
  assert.match(list.json.items[0].lastOk, /^2026-12-21T09:00/);
  assert.equal(list.json.items[0].syncToken, undefined);
  assert.ok((await app.get('/api/audit')).json.some(a => a.kind === 'sluzba.pripojena' && a.info.service === 'kalendar-ical'));
  for (const s of [...texts, app.logs.join('\n')]) assert.ok(!s.includes(SECRET) && !s.includes('jan.priklad'), 'tajná adresa nikde');
});

test('iCal: obsah beze změny (jiný DTSTAMP) se nepřepisuje, změna se projeví, zmizelá událost zmizí i z přehledu', async t => {
  let feed = ics();
  const app = await ready(t, { feed: () => feed });
  const cal = await addIcal(app);
  const revs = () => Object.fromEntries(app.ctx.col('events').list().map(e => [e.id, e.rev]));
  const before = revs();
  feed = ics({ stamp: '20261221T090500Z' });
  await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  assert.deepEqual(revs(), before, 'žádný zápis');
  // ani automatické načtení nic nepřepíše (že rozbor vůbec nespustí, ověřuje test „otisk: …“ níže)
  await later(app, 31);
  assert.deepEqual(revs(), before);

  feed = ics({ porada: 'Porada přesunutá', without: ['zubar'] });
  const r = await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  assert.equal(r.json.state, 'ok');
  const items = (await range(app, '2026-12-21', '2026-12-22')).json.items;
  assert.ok(titles(items).includes('Porada přesunutá'));
  assert.ok(!titles(items).includes('Prohlídka u zubaře'));
  assert.ok(!titles(items).includes('Porada týmu'));
  // výskyt, který se ve zdroji vrátí, se vrátí i sem (koš put nemění)
  feed = ics();
  await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  assert.ok(titles((await range(app, '2026-12-22', '2026-12-22')).json.items).includes('Prohlídka u zubaře'));
});

test('iCal: chyby česky bez adresy, Dnes upozorní až po druhém selhání, nepovolené adresy a soukromá síť se odmítnou', async t => {
  let respond = () => new Response('<html>Not Found</html>', { status: 404 });
  const app = await ready(t, { lookup: async host => [{ address: host === 'interni.example.net' ? '10.0.0.7' : '93.184.216.34', family: 4 }] });
  app.fetch.respond = url => respond(url);

  for (const url of ['http://kalendar.example.com/a.ics', 'https://192.168.1.5/a.ics', 'https://umbrel.local/a.ics', 'https://jan:tajne99@example.com/a.ics']) {
    const r = await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Zkouška', url });
    assert.equal(r.status, 422, url);
    assert.equal(r.json.field, 'url');
    assert.ok(!r.text.includes('192.168') && !r.text.includes('tajne99'));
  }
  assert.equal((await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Bez adresy' })).status, 422);

  const cal = (await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Rodina', url: ICS_URL })).json;
  assert.equal((await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Znovu', url: ICS_URL })).status, 409);
  let s = (await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).json;
  assert.equal(s.state, 'chyba');
  assert.match(s.error.message, /404/);
  const problems = async () => (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'pripojeni');
  assert.deepEqual(await problems(), [], 'po jednom selhání ještě ne');
  s = (await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).json;
  assert.equal(s.failures, 2);
  const [p] = await problems();
  assert.deepEqual({ title: p.title, link: p.link, urgency: p.urgency }, { title: 'Kalendář se nepodařilo načíst', link: '#/nastaveni/kalendare', urgency: 1 });
  assert.match(p.sub, /^Rodina: Na této adrese už kalendář není/);

  respond = () => new Response('<!DOCTYPE html><html><body>Přihlaste se</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  s = (await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).json;
  assert.equal(s.error.code, 'NOT_ICS');
  assert.equal(s.error.message, 'Odpověď není kalendář ve formátu iCal.');

  // jméno, které vede do soukromé sítě, se odmítne až při překladu adresy
  const inner = (await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Vnitřní', url: 'https://interni.example.net/k.ics' })).json;
  s = (await app.post(`/api/kalendar/kalendare/${inner.id}/obnovit`)).json;
  assert.equal(s.error.code, 'BLOCKED');
  assert.ok(!app.fetch.calls.some(c => c.url.includes('interni')), 'požadavek do soukromé sítě neodešel');

  // nová adresa vynuluje chybu a načte znovu
  respond = url => (url === ICS_URL ? icsResponse(ics()) : null);
  const fresh = (await app.get('/api/kalendar/kalendare')).json.items.find(c => c.id === cal.id);
  const moved = await app.put(`/api/kalendar/kalendare/${cal.id}`, { rev: fresh.rev, url: { set: true }, name: 'Rodina a přátelé' });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.name, 'Rodina a přátelé');
  s = (await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).json;
  assert.equal(s.state, 'ok');
  assert.deepEqual(await problems(), []);
  assert.ok(!app.logs.join('\n').includes(SECRET));
});

test('nepřátelský kalendář z podkladů projde s varováním a nezastaví server', async t => {
  const { readFileSync } = await import('node:fs');
  const hostile = readFileSync(new URL('./fixtures/ical/09-hostile.ics', import.meta.url), 'utf8');
  const app = await ready(t, { feed: () => hostile, clock: fakeClock(Date.parse('2027-01-02T09:00:00.000Z')) });
  const cal = await addIcal(app);
  assert.equal(cal.state, 'ok');
  assert.ok(cal.warnings.includes('nepodporované pravidlo FREQ=SECONDLY'));
  const items = (await range(app, '2027-01-01', '2027-01-04')).json.items;
  assert.ok(titles(items).includes('<img src=x onerror=alert(1)>'), 'text zůstává textem, rozhraní ho vloží jako text');
  assert.equal(items.filter(i => i.title === 'Denně navždy').length, 4);
});

test('odpojení chce heslo, zapíše se do auditu a smaže místní kopii výskytů', async t => {
  const app = await ready(t);
  const cal = await addIcal(app);
  assert.ok(app.ctx.col('events').count() > 0);
  const denied = await app.del(`/api/kalendar/kalendare/${cal.id}`);
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'SUDO');
  assert.equal((await app.sudo()).status, 200);
  const r = await app.del(`/api/kalendar/kalendare/${cal.id}`);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.events > 50);
  assert.deepEqual((await range(app, '2026-12-01', '2027-01-10')).json.items, [], 'hned skryté');
  for (const end = Date.now() + 60_000; app.ctx.col('events').count() > 0 && Date.now() < end;) await new Promise(res => setTimeout(res, 20));
  assert.equal(app.ctx.col('events').count(), 0);
  assert.ok((await app.get('/api/audit')).json.some(a => a.kind === 'sluzba.odpojena' && a.info.service === 'kalendar-ical'));
  assert.equal((await app.get('/api/kalendar/kalendare')).json.items.length, 0);
});

test('místní události: pražský čas i přes změnu času, celodenní bez posunu, přes půlnoc, koš, jen pro čtení u cizích', async t => {
  const app = await ready(t);
  const lunch = await app.post('/api/kalendar/udalosti', { title: 'Oběd s Janem Příkladem', date: '2027-03-28', time: '12:00', endTime: '13:30', location: 'Restaurace Ukázka' });
  assert.equal(lunch.status, 200, lunch.text);
  assert.deepEqual({ at: lunch.json.at, end: lunch.json.end, day: lunch.json.day, time: lunch.json.time, editable: lunch.json.editable },
    { at: '2027-03-28T10:00:00.000Z', end: '2027-03-28T11:30:00.000Z', day: '2027-03-28', time: '12:00', editable: true }, 'letní čas od 28. 3. 2027');
  const winter = (await app.post('/api/kalendar/udalosti', { title: 'Zimní', date: '2027-01-15', time: '12:00' })).json;
  assert.equal(winter.at, '2027-01-15T11:00:00.000Z');
  assert.equal(winter.endTime, '13:00', 'bez konce hodina');
  const night = (await app.post('/api/kalendar/udalosti', { title: 'Noční služba', date: '2027-01-15', time: '22:00', endTime: '02:00' })).json;
  assert.deepEqual([night.at, night.end, night.endDay], ['2027-01-15T21:00:00.000Z', '2027-01-16T01:00:00.000Z', '2027-01-16']);
  const birthday = await app.post('/api/kalendar/udalosti', { title: 'Narozeniny', date: '2027-01-05', endDate: '2027-01-06', allDay: true });
  assert.deepEqual({ allDay: birthday.json.allDay, day: birthday.json.day, endDay: birthday.json.endDay }, { allDay: true, day: '2027-01-05', endDay: '2027-01-06' });
  const stored = app.ctx.col('events').get(birthday.json.id);
  assert.deepEqual([stored.start, stored.end, stored.tz], ['2027-01-05', '2027-01-07', null], 'celodenní se nepřevádí na UTC');

  const cals = (await app.get('/api/kalendar/kalendare')).json.items;
  assert.deepEqual(cals.map(c => [c.kind, c.name]), [['mistni', 'Moje události']], 'místní kalendář vznikne sám');

  for (const [body, field] of [[{ title: 'X', date: '2027-01-05', navic: 1 }, 'navic'], [{ title: 'x'.repeat(201), date: '2027-01-05' }, 'title'], [{ title: 'X', date: '2027-02-30' }, 'date'],
    [{ title: 'X', date: '2027-01-05', endDate: '2027-01-04' }, 'endDate'], [{ title: 'X', date: '2027-01-05', time: '25:00' }, 'time'], [{ title: 'X', date: '2027-01-05', allDay: false }, 'time'], [{ title: '', date: '2027-01-05' }, 'title']]) {
    const r = await app.post('/api/kalendar/udalosti', body);
    assert.equal(r.status, 422, JSON.stringify(body));
    assert.equal(r.json.field, field, JSON.stringify(body));
  }

  const detail = (await app.get(`/api/kalendar/udalosti/${lunch.json.id}`)).json;
  assert.deepEqual(detail.form, { allDay: false, date: '2027-03-28', endDate: null, time: '12:00', endTime: '13:30' });
  const edited = await app.put(`/api/kalendar/udalosti/${lunch.json.id}`, { ...detail.form, title: 'Oběd', location: null, rev: detail.rev });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.title, 'Oběd');
  assert.equal((await app.put(`/api/kalendar/udalosti/${lunch.json.id}`, { ...detail.form, title: 'Starý', rev: detail.rev })).status, 409);
  const nightDetail = (await app.get(`/api/kalendar/udalosti/${night.id}`)).json;
  assert.deepEqual(nightDetail.form, { allDay: false, date: '2027-01-15', endDate: '2027-01-16', time: '22:00', endTime: '02:00' });

  assert.equal((await app.del(`/api/kalendar/udalosti/${lunch.json.id}`)).status, 200);
  assert.equal((await app.get(`/api/kalendar/udalosti/${lunch.json.id}`)).status, 404);
  assert.equal((await app.post(`/api/kalendar/udalosti/${lunch.json.id}/obnovit`)).status, 200);
  assert.equal((await app.get(`/api/kalendar/udalosti/${lunch.json.id}`)).json.title, 'Oběd');

  const cal = await addIcal(app);
  const foreign = app.ctx.col('events').list(e => e.calendarId === cal.id)[0];
  const ro = await app.put(`/api/kalendar/udalosti/${foreign.id}`, { title: 'Přepsat', date: '2027-01-05', rev: foreign.rev });
  assert.equal(ro.status, 409);
  assert.equal(ro.json.code, 'READONLY');
  assert.equal((await app.del(`/api/kalendar/udalosti/${foreign.id}`)).status, 409);
  assert.equal((await app.post('/api/kalendar/udalosti', { title: 'Do cizího', date: '2027-01-05', calendarId: cal.id })).json.field, 'calendarId');
});

test('Dnes: schůzky dnes a zítra s časem a místem, bez odmítnutých a skončených; hledání najde opakovanou řadu jednou', async t => {
  const app = await ready(t);
  assert.equal((await app.put('/api/nastaveni', { kalendar: { emails: ['Jan@Example.com'] } })).status, 200);
  await addIcal(app);
  const mine = async () => (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'schuzka');
  const items = await mine();
  assert.deepEqual(items.map(i => [i.title, i.urgency, i.sub, i.at ?? i.date]), [
    ['Porada týmu', 2, '14:00–15:00 · Zasedačka 2', '2026-12-21T13:00:00.000Z'],
    ['Kurz keramiky', 2, '18:00–19:30', '2026-12-21T17:00:00.000Z'],
    ['Prohlídka u zubaře', 1, 'zítra 8:00–9:00 · Ordinace Příklad, Hlavní 1', '2026-12-22T07:00:00.000Z'],
  ], 'ranní běh už skončil, odmítnutá se neukazuje');
  assert.match(items[0].link, /^#\/kalendar\/mesic\/[\w-]+\?den=2026-12-21$/);
  app.clock.tick(5 * HOUR + 10 * 60_000); // 15:10 v Praze
  await app.unlock();
  assert.deepEqual((await mine()).map(i => i.title), ['Kurz keramiky', 'Prohlídka u zubaře']);
  app.clock.set(Date.parse('2026-12-27T20:00:00.000Z')); // neděle večer: zítra začíná dovolená
  await app.unlock();
  const sunday = await mine();
  assert.deepEqual(sunday.map(i => [i.title, i.urgency, i.date ?? i.at, i.sub]), [['Dovolená', 1, '2026-12-28', 'zítra celý den, do 1. 1.'], ['Kurz keramiky', 1, '2026-12-28T17:00:00.000Z', 'zítra 18:00–19:30']]);
  app.clock.set(Date.parse('2026-12-29T08:00:00.000Z'));
  await app.unlock();
  assert.deepEqual((await mine()).map(i => [i.title, i.urgency, i.date, i.sub]), [['Dovolená', 2, '2026-12-29', 'celý den, do 1. 1.']]);

  const found = (await app.get('/api/hledat?q=keramiky')).json.items;
  assert.equal(found.length, 1, 'týdenní řada jen jednou');
  assert.equal(found[0].kind, 'udalost');
  assert.match(found[0].link, /^#\/kalendar\/mesic\//);
});

/** Náhrada cizích modulů: jejich kolekce s volnými schématy. */
function otherModules(seed) {
  const loose = { type: 'object', properties: {}, additionalProperties: true };
  return {
    name: 'ostatni',
    init(ctx) {
      for (const [name, comp] of [['deadlines', 'ops'], ['tasks', 'ops'], ['bills', 'ops'], ['tripItems', 'ops'], ['healthEvents', 'private']]) ctx.collection(name, { comp, schema: loose, trash: true });
      ctx.on('open:private', () => seed(ctx));
    },
  };
}

test('vrstvy: termíny, úkoly, platby, cesty a zdravotní návštěvy se jen čtou; zdravotní jen při otevřené části private', async t => {
  let seeded = false;
  const seed = async ctx => {
    if (seeded) return;
    seeded = true;
    await ctx.col('deadlines').putMany([{ id: 'd1', title: 'Platnost občanského průkazu', date: '2026-12-23', state: 'aktivni', kind: 'doklad', link: '#/dokumenty' }, { id: 'd2', title: 'Skrytý', date: '2026-12-23', state: 'skryto' }]);
    await ctx.col('tasks').putMany([{ id: 't1', title: 'Koupit dárky', due: '2026-12-22', dueTime: '17:30', done: false }, { id: 't2', title: 'Bez termínu', due: null }]);
    await ctx.col('bills').putMany([{ id: 'b1', vendor: 'Elektrárny Příklad', amount: 1850, currency: 'CZK', due: '2026-12-24', state: 'kuhrade' }, { id: 'b2', vendor: 'Návrh z e-mailu', amount: 99, currency: 'CZK', due: '2026-12-24', state: 'navrh' }]);
    await ctx.col('tripItems').putMany([{ id: 'c1', kind: 'let', title: 'Let do Lisabonu', from: 'Praha', to: 'Lisabon', start: { local: '2026-12-26T07:15', offset: '+01:00', tz: 'Europe/Prague' }, end: { local: '2026-12-26T09:40', offset: '+00:00', tz: 'Europe/Lisbon' }, state: 'potvrzeno' },
      { id: 'c2', kind: 'vlak', title: 'Návrh vlaku', start: { local: '2026-12-26T10:00' }, state: 'navrh' }]);
    await ctx.col('healthEvents').put({ id: 'h1', date: '2026-12-22', type: 'navsteva', title: 'Kardiologická kontrola', doctor: 'MUDr. Jan Příklad' });
  };
  const app = await ready(t, { modules: [otherModules(seed)] });
  for (let i = 0; i < 100 && !(app.ctx.col('healthEvents')?.count?.() > 0); i++) await new Promise(r => setTimeout(r, 20));
  const r = await range(app, '2026-12-21', '2026-12-27');
  const by = id => r.json.items.find(i => i.id === id);
  assert.deepEqual(titles(r.json.items), ['Elektrárny Příklad', 'Kardiologická kontrola', 'Koupit dárky', 'Let do Lisabonu', 'Platnost občanského průkazu']);
  assert.deepEqual([by('ukoly:t1').day, by('ukoly:t1').time, by('ukoly:t1').link], ['2026-12-22', '17:30', '#/ukoly/ukoly/t1']);
  assert.deepEqual([by('platby:b1').amount, by('platby:b1').currency, by('platby:b1').sub], [1850, 'CZK', 'k úhradě']);
  assert.deepEqual([by('cesty:c1').time, by('cesty:c1').endTime, by('cesty:c1').sub], ['07:15', '09:40', 'Praha → Lisabon'], 'místní čas se nepřepočítává');
  assert.deepEqual([by('zdravi:h1').layer, by('zdravi:h1').sub], ['zdravi', 'MUDr. Jan Příklad']);
  assert.equal(by('terminy:d1').link, '#/dokumenty');
  assert.deepEqual(r.json.layers.map(l => [l.id, l.available, l.locked]), [['udalosti', true, false], ['terminy', true, false], ['ukoly', true, false], ['platby', true, false], ['cesty', true, false], ['zdravi', true, false]]);

  // zdravotní údaje se do části ops nekopírují: v kalendáři ani v Dnes nejsou
  const ops = JSON.stringify([app.ctx.col('events').list(), app.ctx.col('calendars').list(), (await app.get('/api/dnes')).json]);
  assert.ok(!ops.includes('Kardiologická'));

  app.ctx.vault.close('private');
  const locked = await range(app, '2026-12-21', '2026-12-27');
  assert.equal(locked.status, 200);
  assert.ok(!titles(locked.json.items).includes('Kardiologická kontrola'));
  assert.deepEqual(locked.json.layers.find(l => l.id === 'zdravi'), { id: 'zdravi', label: 'Zdravotní návštěvy', available: true, locked: true, count: 0 });
});

test('bez cizích modulů jsou vrstvy nedostupné a stránka má jen události', async t => {
  const app = await ready(t);
  const r = await range(app, '2026-12-21', '2026-12-27');
  assert.deepEqual(r.json.layers.map(l => [l.id, l.available]), [['udalosti', true], ['terminy', false], ['ukoly', false], ['platby', false], ['cesty', false], ['zdravi', false]]);
  assert.deepEqual(r.json.items, []);
  const g = await app.get('/api/kalendar/google');
  assert.deepEqual(g.json, { available: false, connected: false, calendars: [] });
  const add = await app.post('/api/kalendar/kalendare', { kind: 'google', name: 'Práce' });
  assert.equal(add.status, 409);
  assert.equal(add.json.code, 'NO_GOOGLE');
});

/** Náhrada modulu google: zapisuje volání, odpovídá podle `answer(url)`. */
function googleStub(state) {
  return {
    name: 'google',
    init(ctx) {
      ctx.api.google = {
        status: async () => ({ calendar: { state: 'pripojeno' } }),
        request: async (service, url, opts) => {
          state.calls.push({ service, url, method: opts?.method });
          return state.answer(url);
        },
      };
    },
  };
}

test('Google: celé okno se singleEvents, přírůstek přes syncToken, zrušená událost zmizí, 410 = znovu celé okno', async t => {
  const state = { calls: [] };
  const G1 = { id: 'g1', status: 'confirmed', summary: 'Schůzka s Janem Příkladem', location: 'Kavárna', start: { dateTime: '2026-12-21T16:00:00+01:00', timeZone: 'Europe/Prague' }, end: { dateTime: '2026-12-21T17:00:00+01:00' }, attendees: [{ email: 'jan@example.com', self: true, responseStatus: 'accepted' }] };
  const G2 = { id: 'g2', status: 'tentative', summary: 'Silvestr', start: { date: '2026-12-31' }, end: { date: '2027-01-01' }, transparency: 'transparent' };
  const G3 = { id: 'g3_20261223T080000Z', recurringEventId: 'g3', originalStartTime: { dateTime: '2026-12-23T09:00:00+01:00' }, summary: 'Jóga', start: { dateTime: '2026-12-23T09:00:00+01:00' }, end: { dateTime: '2026-12-23T10:00:00+01:00' } };
  const NOISE = [{ id: 'x1', status: 'cancelled' }, { id: 'x2', eventType: 'workingLocation', summary: 'Doma', start: { date: '2026-12-22' }, end: { date: '2026-12-23' } }, { id: 'x3', summary: 'Rozbité', start: {} }];
  state.answer = url => {
    if (url.includes('/calendarList')) return { items: [{ id: 'primary@example.com', summary: 'Jan Příklad', primary: true }, { id: 'rodina@group.calendar.google.com', summary: 'Rodina' }] };
    if (url.includes('pageToken=P2')) return { items: [G2], nextSyncToken: 'T1' };
    if (url.includes('timeMin=')) return { items: [G1, ...NOISE], nextPageToken: 'P2' };
    if (url.includes('syncToken=T1')) return { items: [{ id: 'g1', status: 'cancelled' }, G3], nextSyncToken: 'T2' };
    if (url.includes('syncToken=T2')) return { status: 410, ok: false, json: async () => ({ error: { code: 410 } }) };
    throw new Error(`nečekaná adresa ${url}`);
  };
  const app = await ready(t, { modules: [googleStub(state)] });
  const list = (await app.get('/api/kalendar/google')).json;
  assert.deepEqual(list, { available: true, connected: true, calendars: [{ id: 'primary@example.com', name: 'Jan Příklad', primary: true }, { id: 'rodina@group.calendar.google.com', name: 'Rodina', primary: false }] });

  const cal = (await app.post('/api/kalendar/kalendare', { kind: 'google', name: 'Google', googleId: 'primary@example.com' })).json;
  let s = (await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).json;
  assert.equal(s.state, 'ok', JSON.stringify(s.error));
  const first = state.calls.filter(c => c.url.includes('/events'));
  assert.equal(first[0].service, 'calendar');
  assert.match(first[0].url, /^https:\/\/www\.googleapis\.com\/calendar\/v3\/calendars\/primary%40example\.com\/events\?singleEvents=true&maxResults=500&timeMin=2026-10-21T22%3A00%3A00\.000Z&timeMax=2028-01-25T23%3A00%3A00\.000Z$/);
  assert.match(first[1].url, /pageToken=P2/);
  let items = (await range(app, '2026-12-20', '2027-01-05')).json.items;
  assert.deepEqual(titles(items), ['Schůzka s Janem Příkladem', 'Silvestr']);
  const silvestr = items.find(i => i.title === 'Silvestr');
  assert.deepEqual([silvestr.allDay, silvestr.day, silvestr.tentative, silvestr.busy], [true, '2026-12-31', true, false]);
  assert.equal(items.find(i => i.title.startsWith('Schůzka')).time, '16:00');
  assert.equal(app.ctx.col('calendars').get(cal.id).syncToken, 'T1');

  // přírůstek týž den: bez okna, se syncTokenem
  state.calls.length = 0;
  s = (await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).json;
  // ruční obnovení načítá vždy celé okno; přírůstek dělá plánovač
  assert.ok(state.calls.some(c => c.url.includes('timeMin=')));
  state.answer = (prev => url => (url.includes('timeMin=') ? { items: [G1, G2], nextSyncToken: 'T1' } : prev(url)))(state.answer);
  await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  state.calls.length = 0;
  await later(app, 31);
  assert.equal(state.calls.length, 1);
  assert.match(state.calls[0].url, /syncToken=T1/);
  assert.doesNotMatch(state.calls[0].url, /timeMin/);
  items = (await range(app, '2026-12-20', '2027-01-05')).json.items;
  assert.deepEqual(titles(items), ['Jóga', 'Silvestr'], 'zrušená zmizela, nový výskyt přibyl');
  assert.equal(app.ctx.col('calendars').get(cal.id).syncToken, 'T2');

  // 410: místní kopie se načte znovu celá
  state.calls.length = 0;
  await later(app, 31);
  assert.deepEqual(state.calls.map(c => (c.url.includes('syncToken=T2') ? 'sync' : c.url.includes('timeMin=') ? 'okno' : c.url)), ['sync', 'okno']);
  const after = app.ctx.col('calendars').get(cal.id);
  assert.equal(after.state, 'ok');
  assert.equal(after.syncToken, 'T1');
  assert.deepEqual(titles((await range(app, '2026-12-20', '2027-01-05')).json.items), ['Schůzka s Janem Příkladem', 'Silvestr']);
});

test('vstupy tras: neznámá pole, délky, rozsah dnů a chybějící záznamy', async t => {
  const app = await ready(t);
  for (const [path, body] of [['/api/kalendar/kalendare', { kind: 'ical', name: 'X', url: ICS_URL, heslo: 'x' }], ['/api/kalendar/kalendare', { kind: 'jiny', name: 'X' }],
    ['/api/kalendar/kalendare', { kind: 'mistni', name: '' }], ['/api/kalendar/kalendare', { kind: 'mistni', name: 'X'.repeat(81) }], ['/api/kalendar/kalendare', { kind: 'mistni', name: 'X', url: ICS_URL }]]) {
    assert.equal((await app.post(path, body)).status, 422, JSON.stringify(body));
  }
  assert.equal((await range(app, '2026-12-01', '2027-06-01')).status, 422, 'nejvýš 100 dní');
  assert.equal((await range(app, '2026-12-10', '2026-12-01')).status, 422);
  assert.equal((await app.get('/api/kalendar?od=nesmysl&do=2026-12-01')).status, 422);
  assert.equal((await app.post('/api/kalendar/kalendare/neexistuje/obnovit')).status, 404);
  assert.equal((await app.get('/api/kalendar/udalosti/neexistuje')).status, 404);
  const local = (await app.post('/api/kalendar/kalendare', { kind: 'mistni', name: 'Domácnost' })).json;
  assert.equal((await app.put(`/api/kalendar/kalendare/${local.id}`, { rev: local.rev, url: ICS_URL })).status, 422);
  assert.equal((await app.put(`/api/kalendar/kalendare/${local.id}`, { rev: local.rev + 1, name: 'Jiný' })).status, 409);
  const off = await app.put(`/api/kalendar/kalendare/${local.id}`, { rev: local.rev, enabled: false, color: 'c4' });
  assert.deepEqual([off.json.enabled, off.json.color], [false, 'c4']);
  app.ctx.vault.close('ops');
  assert.equal((await range(app, '2026-12-01', '2026-12-31')).status, 423);
});

// ───────────── regrese z revize ─────────────

const wrap = body => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}END:VCALENDAR\r\n`;
const vevent = lines => `${['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n')}\r\n`;
const waitFor = async (cond, ms = 5_000) => { for (const end = Date.now() + ms; !(await cond()) && Date.now() < end;) await new Promise(r => setTimeout(r, 20)); };

test('iCal: dvě události bez UID ve stejný den se neslijí a jejich ID je stálé i po přeházení souboru', async t => {
  const a = vevent(['DTSTART;VALUE=DATE:20261223', 'SUMMARY:První bez UID']), b = vevent(['DTSTART;VALUE=DATE:20261223', 'SUMMARY:Druhá bez UID']);
  let feed = wrap(a + b);
  const app = await ready(t, { feed: () => feed });
  const cal = await addIcal(app);
  assert.equal(cal.count, 2);
  assert.deepEqual(titles((await range(app, '2026-12-21', '2026-12-27')).json.items), ['Druhá bez UID', 'První bez UID']);
  const ids = () => Object.fromEntries(app.ctx.col('events').list().map(e => [e.title, `${e.id}@${e.rev}`]));
  const before = ids();
  feed = wrap(b + a);
  await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  assert.deepEqual(ids(), before, 'stejná ID, nic se nepřepsalo');
});

test('iCal: hranice okna −60 a +400 dní platí i pro celodenní události (po dnech v Praze)', async t => {
  const days = ['20261021', '20261022', '20280125', '20280126'];
  const feed = wrap(days.map(d => vevent([`UID:d${d}@example.com`, `DTSTART;VALUE=DATE:${d}`, `SUMMARY:D${d}`])).join('')
    + vevent(['UID:t0@example.com', 'DTSTART;TZID=Europe/Prague:20261022T000000', 'DTEND;TZID=Europe/Prague:20261022T001500', 'SUMMARY:T první den'])
    + vevent(['UID:t1@example.com', 'DTSTART;TZID=Europe/Prague:20280125T233000', 'DTEND;TZID=Europe/Prague:20280125T234500', 'SUMMARY:T poslední den']));
  const app = await ready(t, { feed: () => feed });
  await addIcal(app);
  assert.deepEqual(app.ctx.col('events').list().map(e => e.title).sort(), ['D20261022', 'D20280125', 'T poslední den', 'T první den']);
});

test('konec o půlnoci: vícedenní událost končí „24:00“ posledního dne, ne „0:00“ téhož dne', async t => {
  const app = await ready(t);
  const r = (await app.post('/api/kalendar/udalosti', { title: 'Konference', date: '2026-12-21', time: '11:00', endDate: '2026-12-23', endTime: '00:00' })).json;
  assert.deepEqual([r.at, r.end, r.day, r.endDay, r.time, r.endTime], ['2026-12-21T10:00:00.000Z', '2026-12-22T23:00:00.000Z', '2026-12-21', '2026-12-22', '11:00', '24:00']);
  const night = (await app.post('/api/kalendar/udalosti', { title: 'Večer', date: '2026-12-21', time: '22:00', endTime: '00:00' })).json;
  assert.deepEqual([night.day, night.endDay, night.endTime], ['2026-12-21', '2026-12-21', '24:00']);
  const today = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'schuzka');
  assert.deepEqual(today.map(i => [i.title, i.sub]), [['Konference', '11:00 – 22. 12. 24:00'], ['Večer', '22:00–24:00']]);
  const detail = (await app.get(`/api/kalendar/udalosti/${r.id}`)).json;
  assert.deepEqual(detail.form, { allDay: false, date: '2026-12-21', endDate: '2026-12-23', time: '11:00', endTime: '00:00' }, 'formulář dál ukazuje skutečný konec');
});

test('Dnes: událost bez délky po svém začátku zmizí jako ostatní skončené', async t => {
  const feed = wrap(vevent(['UID:nula@example.com', 'DTSTART;TZID=Europe/Prague:20261221T070000', 'SUMMARY:Připomínka ráno'])
    + vevent(['UID:kratka@example.com', 'DTSTART;TZID=Europe/Prague:20261221T070000', 'DTEND;TZID=Europe/Prague:20261221T071500', 'SUMMARY:Krátká ráno'])
    + vevent(['UID:odpoledne@example.com', 'DTSTART;TZID=Europe/Prague:20261221T140000', 'SUMMARY:Připomínka odpoledne']));
  const app = await ready(t, { feed: () => feed });
  await addIcal(app);
  const mine = async () => (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'schuzka').map(i => [i.title, i.sub]);
  assert.deepEqual(await mine(), [['Připomínka odpoledne', '14:00']], 'v 10:00 už ranní připomínka není');
  app.clock.set(Date.parse('2026-12-21T13:00:30.000Z')); // 14:00:30 v Praze
  await app.unlock();
  assert.deepEqual(await mine(), [['Připomínka odpoledne', '14:00']], 'ještě minutu po začátku');
  app.clock.set(Date.parse('2026-12-21T13:01:00.000Z'));
  await app.unlock();
  assert.deepEqual(await mine(), []);
});

test('odpojení se sudo: obsah výskytů nezůstane ani v koši a obnovit je nejde', async t => {
  let feed = ics();
  const app = await ready(t, { feed: () => feed });
  const cal = await addIcal(app);
  // zubař zmizí ze zdroje: jeho výskyt je v koši ještě s obsahem
  feed = ics({ without: ['zubar'] });
  await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  const col = app.ctx.col('events');
  assert.ok(col.list({ deleted: true }).some(e => e.title === 'Prohlídka u zubaře'));
  const local = (await app.post('/api/kalendar/udalosti', { title: 'Moje soukromá', date: '2026-12-23', location: 'Doma', note: 'poznámka' })).json;
  const localCal = col.get(local.id).calendarId;
  assert.equal((await app.sudo()).status, 200);
  assert.equal((await app.del(`/api/kalendar/kalendare/${cal.id}`)).status, 200);
  assert.equal((await app.del(`/api/kalendar/kalendare/${localCal}`)).status, 200);
  assert.deepEqual((await range(app, '2026-12-01', '2027-01-10')).json.items, [], 'hned skryté');
  // živé i výskyty v koši se smažou natrvalo jednou dávkou se zhuštěním (purgeMany): nezůstane nic ani v deníku
  const all = () => [...col.list(), ...col.list({ deleted: true })];
  await waitFor(() => all().length === 0);
  assert.deepEqual(all(), []);
  // po zhuštění zbyly v deníku jen značky smazání, žádná verze výskytu s obsahem. Záznamy zmizí z paměti hned po zápisu,
  // zhuštění souboru (purgeMany) doběhne až po něm, proto se na deník čeká (pod zátěží jinak test čte deník před zhuštěním).
  const journalOps = () => {
    const journal = fs.readFileSync(path.join(app.dir, 'db', 'events.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    return { rows: journal.length, ops: [...new Set(journal.map(row => JSON.parse(app.ctx.vault.decrypt('ops', `store|events|${row.t}|${row.r}`, row).toString()).op))] };
  };
  await waitFor(() => { try { return journalOps().ops.join() === 'del'; } catch { return false; } });
  const { rows, ops } = journalOps();
  assert.ok(rows > 50);
  assert.deepEqual(ops, ['del'], 'v deníku nezůstaly starší verze výskytů');
  assert.equal((await app.post(`/api/kalendar/udalosti/${local.id}/obnovit`)).status, 404);
  // další úklid už nic nemá
  await later(app, 6);
  assert.deepEqual(all(), []);
});

test('změna adresy během běžící synchronizace: výsledek staré adresy se zahodí a hned se načte nová', async t => {
  const NEW_URL = 'https://kalendar.example.com/calendar/ical/jina/basic.ics';
  let release;
  const gate = new Promise(r => { release = r; });
  const app = await ready(t);
  app.fetch.respond = async url => {
    if (url === ICS_URL) { await gate; return icsResponse(wrap(vevent(['UID:stara@example.com', 'DTSTART;VALUE=DATE:20261222', 'SUMMARY:Ze staré adresy']))); }
    if (url === NEW_URL) return icsResponse(wrap(vevent(['UID:nova@example.com', 'DTSTART;VALUE=DATE:20261222', 'SUMMARY:Z nové adresy'])));
    return null;
  };
  const created = (await app.post('/api/kalendar/kalendare', { kind: 'ical', name: 'Rodina', url: ICS_URL })).json; // načítá se na pozadí
  await waitFor(() => app.fetch.calls.length > 0);
  const cur = (await app.get('/api/kalendar/kalendare')).json.items[0];
  const put = await app.put(`/api/kalendar/kalendare/${created.id}`, { rev: cur.rev, url: NEW_URL });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.state, 'ceka');
  release();
  const stored = () => app.ctx.col('calendars').get(created.id);
  await waitFor(() => stored().state === 'ok' && !stored().running && app.fetch.calls.length >= 2);
  await waitFor(async () => !(await app.get('/api/kalendar/kalendare')).json.items[0].running);
  assert.deepEqual(app.fetch.calls.map(c => (c.url === NEW_URL ? 'nová' : 'stará')), ['stará', 'nová']);
  assert.equal(stored().state, 'ok');
  assert.deepEqual(titles((await range(app, '2026-12-21', '2026-12-27')).json.items), ['Z nové adresy']);
});

test('otisk: automatické načtení se stejným obsahem rozbor nespustí, ruční ano', async t => {
  let stamp = '20261221T080000Z';
  // denní 9:30–10:15; v 10:00 je zástupcem řady dnešní výskyt, v 10:31 by po rozboru byl zítřejší
  const feed = () => wrap(vevent(['UID:denni@example.com', `DTSTAMP:${stamp}`, 'DTSTART;TZID=Europe/Prague:20261201T093000', 'DTEND;TZID=Europe/Prague:20261201T101500', 'RRULE:FREQ=DAILY', 'SUMMARY:Denní']));
  const app = await ready(t, { feed });
  const cal = await addIcal(app);
  const rep = () => app.ctx.col('events').list(e => e.rep).map(e => e.start);
  assert.deepEqual(rep(), ['2026-12-21T08:30:00.000Z']);
  stamp = '20261221T093000Z';
  const fetched = app.fetch.calls.length;
  await later(app, 31);
  assert.equal(app.fetch.calls.length, fetched + 1, 'automaticky se stáhlo');
  assert.deepEqual(rep(), ['2026-12-21T08:30:00.000Z'], 'ale nerozebralo');
  await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  assert.deepEqual(rep(), ['2026-12-22T08:30:00.000Z'], 'ruční načtení rozebere vždy');
});

test('Google: odmítnutý syncToken (400) se smaže a příště se načte celé okno', async t => {
  const calls = [];
  const stub = {
    name: 'google',
    init(ctx) {
      ctx.api.google = {
        status: async () => ({ calendar: { state: 'pripojeno' } }),
        request: async (service, url) => {
          calls.push(url.includes('syncToken=') ? 'přírůstek' : 'okno');
          if (url.includes('syncToken=')) return { status: 400, ok: false, json: async () => ({ error: { code: 400 } }) };
          return { items: [{ id: 'a', summary: 'Celý den', start: { date: '2026-12-22' }, end: { date: '2026-12-23' } }], nextSyncToken: 'T1' };
        },
      };
    },
  };
  const app = await ready(t, { modules: [stub] });
  const cal = (await app.post('/api/kalendar/kalendare', { kind: 'google', name: 'Google', googleId: 'primary' })).json;
  await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`);
  calls.length = 0;
  await later(app, 31);
  const failed = app.ctx.col('calendars').get(cal.id);
  assert.deepEqual([calls, failed.state, failed.syncToken], [['přírůstek'], 'chyba', null]);
  await later(app, 61);
  const ok = app.ctx.col('calendars').get(cal.id);
  assert.deepEqual([calls, ok.state, ok.syncToken], [['přírůstek', 'okno'], 'ok', 'T1']);
});

test('Google: stránka událostí nad 8 MB se načte (strop 40 MB) a stránkuje se po 500', async t => {
  const item = i => {
    const day = new Date(Date.parse('2026-12-01T08:00:00Z') + (i % 400) * 86_400_000).toISOString().slice(0, 10);
    return {
      kind: 'calendar#event', id: `standup${i}_20261201T080000Z`, status: 'confirmed', summary: `Standup týmu ${i}`, description: 'Program: '.padEnd(3_000, 'abc '),
      location: 'Zasedačka 3', start: { dateTime: `${day}T09:00:00+01:00`, timeZone: 'Europe/Prague' }, end: { dateTime: `${day}T09:15:00+01:00`, timeZone: 'Europe/Prague' },
      recurringEventId: `standup${i}`, iCalUID: `standup${i}@example.com`, hangoutLink: 'https://meet.example.com/abc-defg-hij',
      attendees: Array.from({ length: 10 }, (_, k) => ({ email: `kolega${k}@example.com`, responseStatus: 'accepted', self: k === 0 })),
    };
  };
  const page = { items: Array.from({ length: 2_500 }, (_, i) => item(i)), nextSyncToken: 'T1' };
  const urls = [];
  // náhrada modulu google se stejným výchozím stropem odpovědi (8 MB) a stejnou chybou při jeho překročení
  const stub = {
    name: 'google',
    init(ctx) {
      ctx.api.google = {
        status: async () => ({ calendar: { state: 'pripojeno' } }),
        request: async (service, url, opts = {}) => {
          urls.push(url);
          const body = JSON.stringify(url.includes('/events') ? page : { items: [] });
          if (Buffer.byteLength(body) > Math.min(opts.maxBytes ?? 8 * 1024 * 1024, 40 * 1024 * 1024)) {
            throw Object.assign(new Error('Google je teď nedostupný nebo hlásí přetížení. Zkusí se to později.'), { name: 'GoogleError', code: 'TEMP' });
          }
          return JSON.parse(body);
        },
      };
    },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(page)) > 8 * 1024 * 1024, 'stránka je opravdu nad 8 MB');
  const app = await ready(t, { modules: [stub] });
  const cal = (await app.post('/api/kalendar/kalendare', { kind: 'google', name: 'Práce', googleId: 'primary' })).json;
  const s = (await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).json;
  assert.equal(s.state, 'ok', JSON.stringify(s.error));
  assert.equal(s.count, 2_500);
  assert.ok(urls.filter(u => u.includes('/events')).every(u => u.includes('maxResults=500')));
});

/** Počítá zápisy (otevření k připsání) do deníku kolekce. */
function countAppends(t, name) {
  const original = fsp.open;
  const counter = { n: 0 };
  fsp.open = async (file, flags, ...rest) => {
    if (String(file).endsWith(`${name}.log`) && (flags === 'r+' || flags === 'wx+')) counter.n++;
    return original(file, flags, ...rest);
  };
  t.after(() => { fsp.open = original; });
  return counter;
}

test('změna UID u velkého kalendáře: koš i návrat z koše jdou dávkou, ne zápisem po jednom výskytu (revize)', async t => {
  const N = 600;
  const pad = n => String(n).padStart(2, '0');
  const big = prefix => wrap(Array.from({ length: N }, (_, i) => {
    const d = `202612${pad(1 + Math.floor(i / 24))}T${pad(i % 24)}`;
    return vevent([`UID:${prefix}-${i}@example.com`, 'DTSTAMP:20261221T080000Z', `DTSTART:${d}0000Z`, `DTEND:${d}3000Z`, `SUMMARY:Schůzka ${i}`]);
  }).join(''));
  let feed = big('a');
  const app = await ready(t, { feed: () => feed });
  const cal = await addIcal(app);
  const col = app.ctx.col('events');
  assert.equal(col.count(), N);
  const writes = countAppends(t, 'events');
  // všechny UID se změnily: nové výskyty po dávkách, staré do koše jedním zápisem
  feed = big('b');
  assert.equal((await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).status, 200);
  assert.equal(col.count(), N);
  assert.equal(col.list({ deleted: true }).length, N);
  assert.ok(writes.n <= Math.ceil(N / 250) + 1, `zápisů do deníku: ${writes.n}`);
  // původní UID se vrátily: výskyty z koše zpět jedním zápisem, druhé do koše také
  writes.n = 0;
  feed = big('a');
  assert.equal((await app.post(`/api/kalendar/kalendare/${cal.id}/obnovit`)).status, 200);
  assert.deepEqual(col.list().map(e => e.uid).filter(u => u.startsWith('b-')), []);
  assert.equal(col.count(), N);
  assert.ok(writes.n <= Math.ceil(N / 250) + 2, `zápisů do deníku: ${writes.n}`);
});

test('iCal: nejvýš 3 přesměrování, čtvrté skončí srozumitelnou chybou bez adresy (revize)', async t => {
  let hops = 3;
  const hop = n => `https://kalendar.example.com/presmerovani/${n}`;
  const fetchImpl = fakeFetch(url => {
    if (url === ICS_URL) return new Response(null, { status: 302, headers: { location: hop(1) } });
    const n = Number(/presmerovani\/(\d+)$/.exec(url)?.[1]);
    if (!n) return null;
    return n < hops ? new Response(null, { status: 302, headers: { location: hop(n + 1) } }) : icsResponse(ics());
  });
  const app = await createTestApp({ modules: [kalendar], fetchImpl });
  t.after(app.close);
  await app.setup();
  const ok = await addIcal(app);
  assert.equal(ok.state, 'ok', JSON.stringify(ok.error));
  hops = 4;
  const r = await app.post(`/api/kalendar/kalendare/${ok.id}/obnovit`);
  assert.equal(r.json.state, 'chyba');
  assert.deepEqual([r.json.error.code, r.json.error.message], ['REDIRECTS', 'Server kalendáře přesměrovává příliš mnohokrát.']);
  assert.ok(!JSON.stringify(r.json).includes(SECRET));
});

test('hledání: vypnutý kalendář z výsledků zmizí, po zapnutí a přejmenování se index přepočte (revize)', async t => {
  const app = await ready(t);
  const cal = await addIcal(app);
  const hits = async q => (await app.get(`/api/hledat?q=${encodeURIComponent(q)}`)).json.items.filter(i => i.kind === 'udalost');
  assert.ok((await hits('keramiky')).length > 0);
  const off = await app.put(`/api/kalendar/kalendare/${cal.id}`, { rev: cal.rev, enabled: false });
  assert.equal(off.status, 200, off.text);
  await waitFor(async () => (await hits('keramiky')).length === 0);
  assert.deepEqual(await hits('keramiky'), [], 'vypnutý kalendář se nehledá');
  const on = await app.put(`/api/kalendar/kalendare/${cal.id}`, { rev: off.json.rev, enabled: true, name: 'Rodina Vymyšlená' });
  assert.equal(on.status, 200, on.text);
  await waitFor(async () => (await hits('Vymyšlená')).length > 0);
  assert.ok((await hits('Vymyšlená')).length > 0, 'nový název kalendáře se hledá');
  assert.ok((await hits('keramiky')).length > 0);
});

test('koš: jen události místních kalendářů, obnovení a smazání natrvalo s heslem', async t => {
  const app = await ready(t);
  const make = async body => (await app.post('/api/kalendar/udalosti', { date: '2027-01-15', ...body })).json;
  const late = await make({ title: 'Porada klubu', date: '2027-01-20', time: '18:00' }), early = await make({ title: 'Oslava', allDay: true }), kept = await make({ title: 'Zůstává', time: '09:00' });
  const cal = await addIcal(app);
  // výskyt z iCal v koši: tam ho dává synchronizace, v koši aplikace nemá co dělat
  const foreign = app.ctx.col('events').list(e => e.calendarId === cal.id)[0];
  await app.ctx.col('events').del(foreign.id);
  for (const e of [late, early]) assert.equal((await app.del(`/api/kalendar/udalosti/${e.id}`)).status, 200);

  const bin = (await app.get('/api/kalendar/udalosti?smazane=1')).json;
  assert.deepEqual(bin.map(e => [e.id, e.title, e.day, e.time, e.calendar]), [[early.id, 'Oslava', '2027-01-15', null, 'Moje události'], [late.id, 'Porada klubu', '2027-01-20', '18:00', 'Moje události']]);
  assert.ok(bin.every(e => typeof e.deletedAt === 'string'));
  assert.deepEqual((await app.get('/api/kalendar/udalosti')).json.map(e => e.id), [kept.id], 'bez ?smazane=1 živé místní události');

  assert.equal((await app.post(`/api/kalendar/udalosti/${late.id}/obnovit`)).status, 200);
  assert.equal((await app.get(`/api/kalendar/udalosti/${late.id}`)).json.title, 'Porada klubu');
  assert.equal((await app.del(`/api/kalendar/udalosti/${early.id}/natrvalo`)).json.code, 'SUDO');
  await app.sudo();
  assert.equal((await app.del(`/api/kalendar/udalosti/${late.id}/natrvalo`)).status, 404, 'natrvalo jen z koše');
  assert.equal((await app.del(`/api/kalendar/udalosti/${foreign.id}/natrvalo`)).status, 409, 'cizí událost ne');
  assert.equal((await app.del(`/api/kalendar/udalosti/${early.id}/natrvalo`)).status, 200);
  assert.deepEqual((await app.get('/api/kalendar/udalosti?smazane=1')).json, []);
  assert.equal(app.ctx.col('events').get(early.id), null);
});
