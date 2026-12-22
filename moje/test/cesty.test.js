// Modul Cesty nad skutečnou aplikací: návrhy z potvrzení, potvrzení a zrušení, cesty, kontrola dokladů, termíny, Dnes a hledání.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cesty from '../../finterm-terminal/hooks/moje/lib/mod/cesty.js';
import { createTestApp } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cesty');
const read = n => fs.readFileSync(path.join(DIR, n));
const until = async (fn, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); } throw new Error('nedočkal jsem se'); };
const MAIL_ID = 'a'.repeat(32);
const DOC_ID = 'd'.repeat(32);

/** Náhrady cizích modulů: Dokumenty (část private), Pošta (kolekce mails), termíny z Úkolů. */
function stand(state) {
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.collection('documents', { comp: 'private', trash: true, schema: { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string' }, validTo: { type: ['string', 'null'] }, date: { type: ['string', 'null'] }, tags: { type: 'array', items: { type: 'string' } } }, required: ['title'] } });
      ctx.collection('mails', { comp: 'ops', schema: { type: 'object', properties: { subject: { type: 'string' }, text: { type: 'string' }, at: { type: 'string' }, from: { type: 'object', properties: { name: { type: ['string', 'null'] }, addr: { type: 'string' } } } } } });
      ctx.api.terminy = {
        upsert: async d => { state.upserts.push(structuredClone(d)); state.deadlines.set(d.sourceKey, d); },
        remove: async k => { state.removed.push(k); state.deadlines.delete(k); },
      };
      ctx.api.dokumenty = {
        add: async d => { state.docs.push({ name: d.name, kind: d.kind, size: d.buffer.length, read: d.read }); return { id: DOC_ID, duplicate: false }; },
        link: async (docId, target) => { state.links.push([docId, target]); return { ok: true }; },
      };
    },
  };
}

async function ready(t, { withStand = true } = {}) {
  const state = { upserts: [], removed: [], deadlines: new Map(), docs: [], links: [] };
  const app = await createTestApp({ modules: [...(withStand ? [stand(state)] : []), cesty] });
  t.after(app.close);
  await app.setup();
  return { app, state, propose: (...a) => app.ctx.api.cesty.propose(...a) };
}
const items = app => app.ctx.col('tripItems').list();
/** Nahrání potvrzení jako v rozhraní: bajty souboru (application/octet-stream), název v X-File-Name, ?ulozit=1. */
const recognize = (app, name, body, { save = false, query = '', headers = {} } = {}) =>
  app.request('POST', `/api/cesty/rozpoznat?comp=ops${save ? '&ulozit=1' : ''}${query}`, { body, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), ...headers } });
const pick = it => Object.fromEntries(['kind', 'title', 'provider', 'number', 'code', 'start', 'end', 'from', 'fromCode', 'to', 'toCode', 'address', 'phone', 'seat', 'persons', 'price', 'url', 'note', 'tripId', 'state'].map(k => [k, it?.[k] ?? (k === 'persons' ? [] : null)]));
const byKind = (app, kind) => items(app).filter(i => i.kind === kind);

test('návrhy z e-mailu: vždy návrh s původem, palubní vstupenka se sloučí, zahozený se nevrátí', async t => {
  const { app, propose } = await ready(t);
  const r = await propose([{ eml: read('let-zpatecni-jsonld.eml') }], { type: 'mail', ref: MAIL_ID });
  assert.deepEqual(r, { found: 2, created: 2, updated: 0, changed: 0, duplicate: 0, skipped: 0, orphan: 0 });
  const [a, b] = byKind(app, 'let').sort((x, y) => x.start.local.localeCompare(y.start.local));
  assert.equal(a.state, 'navrh');
  assert.deepEqual(a.source, { type: 'mail', ref: MAIL_ID, via: 'jsonld' });
  assert.deepEqual(a.start, { local: '2027-03-04T06:15', offset: '+01:00', tz: null });
  assert.equal(b.number, 'XV 111');

  const pass = await propose([{ eml: read('palubka-pkpass.eml') }], { type: 'mail', ref: 'b'.repeat(32) });
  assert.equal(pass.updated, 1, 'palubní vstupenka doplní stejný let');
  assert.equal(byKind(app, 'let').length, 2);
  assert.equal(app.ctx.col('tripItems').get(a.id).start.tz, 'Europe/Prague');

  const ov = (await app.get('/api/cesty/prehled')).json;
  assert.equal(ov.proposals, 2);
  assert.deepEqual(ov.services, { posta: true, dokumenty: true, ukladani: true, terminy: true });
  assert.equal((await app.get('/api/cesty/pocet')).json.proposals, 2);
  const today = (await app.get('/api/dnes')).json.items.find(i => i.id === 'cesty:navrhy');
  assert.equal(today.title, 'Cesty: 2 položky čekají na potvrzení');
  assert.equal(today.link, '#/cesty/navrhy');

  assert.equal((await app.post(`/api/cesty-polozky/${b.id}/zahodit`)).status, 200);
  assert.equal(app.ctx.col('tripItems').get(b.id).deletedAt !== undefined, true, 'zahozený návrh je v koši');
  assert.equal((await propose([{ eml: read('let-zpatecni-jsonld.eml') }], { type: 'mail', ref: MAIL_ID })).skipped, 1, 'zahozený návrh se z dalšího e-mailu nevrátí');
  assert.equal((await propose([{ eml: read('preposlany-bez-dat.eml') }], { type: 'mail', ref: MAIL_ID })).found, 0);
});

test('potvrzení, změna z novějšího potvrzení jen jako návrh, zrušení hotelu', async t => {
  const { app, propose } = await ready(t);
  await propose([{ eml: read('hotel-google-pole.eml') }], { type: 'mail', ref: MAIL_ID });
  const [hotel] = byKind(app, 'ubytovani');
  const ok = await app.post(`/api/cesty-polozky/${hotel.id}/potvrdit`, { fields: { note: 'Snídaně v ceně' } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.state, 'potvrzeno');
  assert.equal(ok.json.note, 'Snídaně v ceně');
  assert.equal((await app.post(`/api/cesty-polozky/${hotel.id}/potvrdit`, {})).status, 409);

  const c = await propose([{ eml: read('hotel-zruseni.eml') }], { type: 'mail', ref: 'c'.repeat(32) });
  assert.equal(c.changed, 1);
  let h = app.ctx.col('tripItems').get(hotel.id);
  assert.equal(h.state, 'potvrzeno', 'cizí e-mail potvrzenou položku sám nezruší');
  assert.equal(h.change.state, 'zruseno');
  assert.equal((await app.get('/api/cesty/pocet')).json.proposals, 1);
  assert.equal((await app.post(`/api/cesty-polozky/${hotel.id}/potvrdit`, { accept: false })).json.change, null);
  assert.equal(app.ctx.col('tripItems').get(hotel.id).state, 'potvrzeno');

  await propose([{ eml: read('hotel-zruseni.eml') }], { type: 'mail', ref: 'c'.repeat(32) });
  h = (await app.post(`/api/cesty-polozky/${hotel.id}/potvrdit`, { accept: true })).json;
  assert.equal(h.state, 'zruseno');
  assert.equal(h.change, null);

  // potvrzený let a palubní vstupenka bez sémantiky (nejistý čas nástupu, jiný zápis místa): žádná změna
  await propose([{ eml: read('let-zpatecni-jsonld.eml') }], { type: 'mail', ref: MAIL_ID });
  for (const f of byKind(app, 'let')) await app.post(`/api/cesty-polozky/${f.id}/potvrdit`, {});
  const bare = await propose([{ pkpass: read('palubka-bez-semantiky.pkpass') }], { type: 'soubor', ref: 'palubka.pkpass' });
  assert.equal(bare.duplicate, 1, JSON.stringify(bare));
});

test('nahrání souboru: rozpoznání, uložení originálu do Dokumentů s odkazem zpět na položky, meze vstupu', async t => {
  const { app, state } = await ready(t);
  const file = read('vlak-jen-ics.eml');
  const r = await recognize(app, 'jizdenka.eml', file, { save: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.created, 2);
  assert.equal(r.json.saved, true);
  assert.deepEqual(state.docs, [{ name: 'jizdenka.eml', kind: 'jine', size: file.length, read: false }]);
  const trains = byKind(app, 'vlak');
  assert.deepEqual(trains.map(i => i.docIds), [[DOC_ID], [DOC_ID]]);
  assert.deepEqual(trains[0].source, { type: 'soubor', ref: 'jizdenka.eml', via: 'ics' });
  // regrese: dokument dřív o položkách nevěděl (dokumenty.link se nevolal)
  assert.deepEqual(state.links.map(([d, l]) => [d, l.col, l.id]).sort(), trains.map(i => [DOC_ID, 'tripItems', i.id]).sort());

  const none = await recognize(app, 'nic.txt', Buffer.from('nic tu není'), { save: true });
  assert.deepEqual([none.status, none.json.found, none.json.saved], [200, 0, false]);
  assert.equal(state.docs.length, 1, 'soubor bez rezervace se do Dokumentů neukládá');
  assert.equal((await recognize(app, 'x.eml', Buffer.alloc(0))).status, 422);
  assert.equal((await recognize(app, 'x.eml', file, { query: '&navic=1' })).json.code, 'INVALID');
  assert.equal((await recognize(app, 'x.eml', file, { headers: { 'Content-Type': 'application/json' } })).status, 415);
  const long = await recognize(app, `‮${'x'.repeat(300)}.eml`, read('let-zpatecni-jsonld.eml'));
  assert.equal(long.status, 200, long.text);
  assert.ok(byKind(app, 'let').every(i => [...i.source.ref].length <= 200 && !i.source.ref.includes('‮')), 'název souboru zkrácený a bez řídicích znaků');
  assert.equal(state.docs.length, 1);
});

test('nahrání: jen bajty do 8 MB v limitu souběhu jádra, JSON s obsahem souboru neprojde (SPEC kap. 6)', async t => {
  // regrese: trasa dřív brala JSON až ~11 MB s base64 a mimo limit „nejvýš 2 nahrání současně“
  const { app } = await ready(t);
  const data = read('vlak-jen-ics.eml').toString('base64');
  const asJson = await app.post('/api/cesty/rozpoznat', { name: 'jizdenka.eml', data: data + ' '.repeat(2 * 1024 * 1024), save: false });
  assert.equal(asJson.status, 415, 'JSON s obsahem souboru se nepřijme');
  const small = await app.post('/api/cesty/rozpoznat', { name: 'jizdenka.eml', data, save: false });
  assert.equal(small.status, 415);
  const big = await recognize(app, 'velky.eml', Buffer.alloc(8 * 1024 * 1024 + 1, 0x41));
  assert.equal(big.status, 413);
  assert.equal(items(app).length, 0);

  // dvě rozpracovaná nahrání obsadí místa, třetí dostane 429
  const sockets = [];
  for (let i = 0; i < 2; i++) {
    const socket = net.connect(app.port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`POST /api/cesty/rozpoznat?comp=ops HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/octet-stream\r\nX-File-Name: a.eml\r\nContent-Length: 100000\r\n\r\nxxx`);
    sockets.push(socket);
  }
  try {
    const busy = await until(async () => { const r = await recognize(app, 'treti.eml', read('vlak-jen-ics.eml')); return r.status === 429 ? r : null; });
    assert.equal(busy.json.code, 'BUSY');
  } finally { for (const s of sockets) s.destroy(); }
  const after = await until(async () => { const r = await recognize(app, 'jizdenka.eml', read('vlak-jen-ics.eml')); return r.status === 200 ? r : null; });
  assert.equal(after.json.created, 2);
});

test('rozbor nepřátelského e-mailu (8 MB, hluboké značky) neblokuje server a platná rezervace se najde', async t => {
  // regrese: microdata prošla zásobník u každého textu a zavírací značky, e-mail zastavil server na ~7 s
  const { app, propose } = await ready(t);
  let html = '<div itemscope>' + '<b>'.repeat(200);
  while (html.length < 1_990_000) html += '</x>';
  let deep = '<div itemscope itemtype="x/FlightReservation">' + '<span itemprop="a">'.repeat(199);
  while (deep.length < 1_990_000) deep += 'a<i>';
  const b64 = s => Buffer.from(s).toString('base64').replace(/.{76}/g, '$&\r\n');
  const ld = '<script type="application/ld+json">{"@type":"FlightReservation","reservationNumber":"AB1234","reservationFor":{"@type":"Flight","flightNumber":"110","airline":{"iataCode":"XV"},"departureAirport":{"iataCode":"PRG"},"arrivalAirport":{"iataCode":"LIS"},"departureTime":"2027-03-04T06:15:00+01:00"}}</script>';
  let eml = 'From: a@example.com\r\nSubject: x\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary="q"\r\n\r\n';
  eml += `--q\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${ld}\r\n`;
  for (const part of [html, deep, html]) eml += `--q\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(part)}\r\n`;
  eml += '--q--\r\n';
  const buf = Buffer.from(eml);
  assert.ok(buf.length > 7 * 1024 * 1024 && buf.length <= 8 * 1024 * 1024);
  let last = performance.now(), gap = 0;
  const tick = setInterval(() => { const n = performance.now(); gap = Math.max(gap, n - last); last = n; }, 5);
  const health = [], asked = [];
  const probe = setInterval(() => { const t0 = performance.now(); asked.push(app.get('/healthz').then(() => health.push(performance.now() - t0))); }, 50);
  let r;
  try { r = await propose([{ eml: buf }], { type: 'mail', ref: MAIL_ID }); } finally {
    clearInterval(tick);
    clearInterval(probe);
    await Promise.allSettled(asked);
  }
  assert.equal(r.created, 1, JSON.stringify(r));
  assert.equal(byKind(app, 'let')[0].number, 'XV 110');
  assert.ok(gap < 400, `hlavní vlákno stálo ${Math.round(gap)} ms`);
  assert.ok(health.length && Math.max(...health) < 800, `healthz odpovídal až za ${Math.round(Math.max(...health))} ms`);
});

test('ruční položky, cesta ze seskupení, kontrola dokladů jen při odemčení a nic z ní v ops', async t => {
  const { app, state } = await ready(t);
  const post = b => app.post('/api/cesty-polozky', b);
  const flight = await post({ kind: 'let', title: 'Let do Lisabonu', number: 'XV 110', from: 'Praha', fromCode: 'PRG', to: 'Lisabon', toCode: 'LIS', start: { local: '2027-01-04T06:15' }, end: { local: '2027-01-04T08:45' } });
  assert.equal(flight.status, 200, flight.text);
  assert.equal(flight.json.state, 'potvrzeno');
  assert.deepEqual(flight.json.source, { type: 'rucne', ref: null, via: 'rucne' });
  const hotel = (await post({ kind: 'ubytovani', title: 'Hotel Příklad', start: { local: '2027-01-04' }, end: { local: '2027-01-06' } })).json;
  const back = (await post({ kind: 'let', title: 'Zpět', number: 'XV 111', from: 'Lisabon', fromCode: 'LIS', to: 'Praha', toCode: 'PRG', start: { local: '2027-01-08T19:30' } })).json;
  assert.equal((await post({ kind: 'let', title: 'x', start: { local: '2027-02-30' } })).status, 422);
  assert.equal((await post({ kind: 'let', title: 'x', start: { local: '2027-02-01' }, tripId: 'f'.repeat(32) })).json.field, 'tripId');
  assert.equal((await post({ kind: 'let', title: 'x', start: { local: '2027-02-01' }, heslo: 'x' })).status, 422);
  assert.equal((await post({ kind: 'raketa', title: 'x', start: { local: '2027-02-01' } })).status, 422);

  const ov = (await app.get('/api/cesty/prehled')).json;
  const s = ov.suggestions.find(x => x.type === 'nova');
  assert.deepEqual(s.itemIds.sort(), [flight.json.id, hotel.id, back.id].sort());
  const g = await app.post('/api/cesty/seskupit', { title: s.title, itemIds: s.itemIds });
  assert.equal(g.status, 200, g.text);
  const tripId = g.json.trip.id;
  assert.equal(g.json.trip.title, 'Lisabon');
  assert.ok(items(app).every(i => i.tripId === tripId));

  // dokument v soukromé části
  await app.ctx.col('documents').put({ title: 'Cestovní pas Jana Příkladu', kind: 'doklad', validTo: '2027-01-07', date: null, tags: [] });
  const k = (await app.get(`/api/cesty/${tripId}/kontrola`)).json;
  assert.equal(k.locked, false);
  assert.deepEqual(k.range, { from: '2027-01-04', to: '2027-01-08' });
  assert.ok(k.findings.some(f => f.code === 'noc' && f.from === '2027-01-06' && f.to === '2027-01-07'));
  assert.match(k.findings.find(f => f.code === 'doklad').text, /Cestovní pas Jana Příkladu platí jen do 7\. 1\. 2027/);
  assert.ok(k.findings.some(f => f.code === 'pojisteni-chybi'));

  // termín cesty přes Úkoly, bez údajů z dokumentů
  await until(() => state.deadlines.has(`cesta:${tripId}`));
  assert.deepEqual(state.deadlines.get(`cesta:${tripId}`), { sourceKey: `cesta:${tripId}`, title: 'Cesta: Lisabon', neutral: 'Blíží se cesta', date: '2027-01-04', kind: 'jine', leadDays: [7, 1], link: `#/cesty/prehled/${tripId}` });
  const dnes = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'cesta');
  assert.ok(dnes.some(i => i.id === `cesta:${tripId}` && /Začíná za 14 dní \(4\. 1\. 2027\)/.test(i.sub)), JSON.stringify(dnes));
  assert.ok(dnes.some(i => /chybí ubytování/.test(i.title)));
  assert.ok(dnes.some(i => /zkontrolujte doklady/.test(i.title) && /neplatí po celou cestu/.test(i.sub)), 'neplatný doklad se v Dnes ohlásí');
  assert.ok(!JSON.stringify(dnes).includes('Cestovní pas'), 'název dokladu ze soukromé části do Dnes nejde');

  const ops = JSON.stringify([items(app), app.ctx.col('trips').list(), state.upserts, app.ctx.settings.get()]);
  assert.ok(!ops.includes('Cestovní pas') && !ops.includes('Příkladu'), 'nic z dokumentů v části ops');

  app.ctx.vault.close('private');
  const locked = (await app.get(`/api/cesty/${tripId}/kontrola`)).json;
  assert.equal(locked.locked, true);
  assert.ok(locked.findings.some(f => f.code === 'zamceno'));
  assert.ok(!JSON.stringify(locked).includes('Cestovní pas'));
  const dnesLocked = JSON.stringify((await app.get('/api/dnes')).json.items);
  assert.ok(!dnesLocked.includes('Cestovní pas'), 'při zamčené soukromé části nic z dokumentů v Dnes');

  // smazání cesty: termín cesty pryč, položky dostanou vlastní termíny
  assert.equal((await app.del(`/api/cesty/${tripId}`)).status, 200);
  await until(() => state.removed.includes(`cesta:${tripId}`));
  await until(() => state.deadlines.has(`cesta-polozka:${flight.json.id}`));
  assert.equal(state.deadlines.get(`cesta-polozka:${flight.json.id}`).title, 'Let: Let do Lisabonu');
});

test('originál k návrhu, hledání, zamčená část a modul bez ostatních modulů', async t => {
  const { app, propose } = await ready(t);
  await app.ctx.col('mails').put({ id: MAIL_ID, subject: 'Potvrzení letu VZOR42', text: 'Let XV 110 <b>Praha</b> – Lisabon', at: '2026-12-21T08:00:00.000Z', from: { name: 'Aerolinky Příklad', addr: 'info@example.com' } });
  await propose([{ eml: read('let-zpatecni-jsonld.eml') }], { type: 'mail', ref: MAIL_ID });
  const [a] = byKind(app, 'let');
  const src = (await app.get(`/api/cesty-polozky/${a.id}/zdroj`)).json;
  assert.equal(src.type, 'mail');
  assert.equal(src.title, 'Potvrzení letu VZOR42');
  assert.equal(src.text, 'Let XV 110 <b>Praha</b> – Lisabon', 'text e-mailu jde jen jako text');
  assert.match(src.evidence, /FlightReservation/);

  const found = (await app.get('/api/hledat?q=lisabon')).json.items;
  assert.ok(found.some(f => f.link === `#/cesty/polozky/${a.id}` && f.kind === 'cesta'));

  app.ctx.vault.close('all');
  assert.equal((await app.get('/api/cesty/prehled')).status, 423);
});

test('bez Pošty, Dokumentů a Úkolů: vše funguje a přehled to řekne', async t => {
  const { app, propose } = await ready(t, { withStand: false });
  const r = await propose([{ kind: 'vlak', title: 'Brno → Praha', from: 'Brno', to: 'Praha', start: '2026-12-22T08:00' }], { type: 'ai', ref: null });
  assert.equal(r.created, 1);
  const [it] = items(app);
  assert.equal(it.source.via, 'ai');
  assert.equal(it.state, 'navrh');
  const ov = (await app.get('/api/cesty/prehled')).json;
  assert.deepEqual(ov.services, { posta: false, dokumenty: false, ukladani: false, terminy: false });
  await app.post(`/api/cesty-polozky/${it.id}/potvrdit`, {});
  const trip = (await app.post('/api/cesty', { title: 'Výlet' })).json;
  await app.post('/api/cesty/seskupit', { tripId: trip.id, itemIds: [it.id] });
  const k = (await app.get(`/api/cesty/${trip.id}/kontrola`)).json;
  assert.ok(k.findings.some(f => f.code === 'bez-dokumentu'));
  const save = await recognize(app, 'a.ics', read('jizda.ics'), { save: true });
  assert.deepEqual([save.status, save.json.created, save.json.saved], [200, 2, false]);
  const dnes = (await app.get('/api/dnes')).json.items;
  assert.ok(dnes.some(i => i.id === `cesta:${trip.id}` && /Začíná zítra/.test(i.sub)), JSON.stringify(dnes));
  assert.equal(app.logs.join('\n').includes('Brno'), false, 'nic z dat v logu');
});

test('smazaná cesta: položky jdou dál zrušit, potvrdit i přijmout změnu; nová neexistující cesta neprojde', async t => {
  // regrese: po smazání cesty skončilo každé uložení položky 422 „Taková cesta neexistuje.“
  const { app, propose } = await ready(t);
  await propose([{ eml: read('hotel-google-pole.eml') }], { type: 'mail', ref: MAIL_ID });
  let [h] = byKind(app, 'ubytovani');
  await app.post(`/api/cesty-polozky/${h.id}/potvrdit`, {});
  const trip = (await app.post('/api/cesty', { title: 'Lisabon' })).json;
  await app.post('/api/cesty/seskupit', { tripId: trip.id, itemIds: [h.id] });
  // návrh v téže cestě
  await propose([{ eml: read('let-zpatecni-jsonld.eml') }], { type: 'mail', ref: 'b'.repeat(32) });
  const [flight] = byKind(app, 'let');
  await app.post('/api/cesty/seskupit', { tripId: trip.id, itemIds: [flight.id] });
  assert.equal((await app.del(`/api/cesty/${trip.id}`)).status, 200);
  h = app.ctx.col('tripItems').get(h.id);
  assert.equal(h.tripId, trip.id, 'odkaz zůstává kvůli obnovení cesty z koše');

  const note = await app.put(`/api/cesty-polozky/${h.id}`, { ...pick(h), note: 'Snídaně v ceně', rev: h.rev });
  assert.equal(note.status, 200, note.text);
  assert.equal(note.json.tripId, trip.id);
  const c = await propose([{ eml: read('hotel-zruseni.eml') }], { type: 'mail', ref: 'c'.repeat(32) });
  assert.equal(c.changed, 1);
  const accept = await app.post(`/api/cesty-polozky/${h.id}/potvrdit`, { accept: true });
  assert.equal(accept.status, 200, accept.text);
  assert.equal(accept.json.state, 'zruseno');
  const ok = await app.post(`/api/cesty-polozky/${flight.id}/potvrdit`, {});
  assert.equal(ok.status, 200, ok.text);
  h = app.ctx.col('tripItems').get(h.id);
  const cancelled = await app.put(`/api/cesty-polozky/${h.id}`, { ...pick(h), state: 'potvrzeno', rev: h.rev });
  assert.equal(cancelled.status, 200, cancelled.text);

  // obnovená cesta má položky zpět
  assert.equal((await app.post(`/api/cesty/${trip.id}/obnovit`)).status, 200);
  assert.equal((await app.get('/api/cesty/prehled')).json.trips.find(x => x.id === trip.id).count, 2);
  // jiná neexistující nebo smazaná cesta se zadat nedá
  await app.del(`/api/cesty/${trip.id}`);
  const other = (await app.post('/api/cesty', { title: 'Jiná' })).json;
  await app.del(`/api/cesty/${other.id}`);
  h = app.ctx.col('tripItems').get(h.id);
  const moved = await app.put(`/api/cesty-polozky/${h.id}`, { ...pick(h), tripId: other.id, rev: h.rev });
  assert.deepEqual([moved.status, moved.json.field], [422, 'tripId']);
  const f = app.ctx.col('tripItems').get(flight.id);
  assert.equal((await app.post(`/api/cesty-polozky/${f.id}/potvrdit`, { tripId: 'f'.repeat(32) })).status, 409, 'potvrzená položka');
});

test('zrušení dřív než rezervace: zapamatuje se a rezervace přijde se zrušením k potvrzení', async t => {
  // regrese: zrušení bez rezervace se zahodilo („dříve zahozené“) a pozdější rezervace vznikla jako platný návrh
  const { app, propose } = await ready(t);
  const first = await propose([{ eml: read('hotel-zruseni.eml') }], { type: 'mail', ref: MAIL_ID });
  assert.deepEqual([first.orphan, first.skipped, first.created], [1, 0, 0]);
  assert.equal(items(app).length, 0, 'samotné zrušení položku nezaloží');
  const booking = await propose([{ eml: read('hotel-google-pole.eml') }], { type: 'mail', ref: 'b'.repeat(32) });
  assert.equal(booking.created, 1);
  const [h] = byKind(app, 'ubytovani');
  assert.equal(h.state, 'navrh');
  assert.equal(h.change?.state, 'zruseno', 'rezervace nese zrušení k potvrzení');
  assert.deepEqual(h.change.source, { type: 'mail', ref: MAIL_ID, via: 'jsonld' });
  assert.equal(app.ctx.col('tripCancels').list().length, 0, 'zapamatované zrušení se spotřebuje');
  assert.equal((await app.get('/api/cesty/pocet')).json.proposals, 1);
  const src = (await app.get(`/api/cesty-polozky/${h.id}/zdroj`)).json;
  assert.equal(src.type, 'mail');
  const done = await app.post(`/api/cesty-polozky/${h.id}/potvrdit`, { accept: true });
  assert.deepEqual([done.status, done.json.state, done.json.change], [200, 'zruseno', null]);

  // stejné pořadí přes nahrání souborů: zrušení abecedně dřív než potvrzení
  const { app: app2 } = await ready(t);
  const a = await recognize(app2, 'hotel-cancellation.eml', read('hotel-zruseni.eml'));
  assert.deepEqual([a.json.orphan, a.json.skipped], [1, 0]);
  const b = await recognize(app2, 'hotel-confirmation.eml', read('hotel-google-pole.eml'));
  assert.equal(b.json.created, 1);
  assert.equal(byKind(app2, 'ubytovani')[0].change.state, 'zruseno');
  // „Ponechat beze změny“ nechá rezervaci jako běžný návrh
  const kept = await app2.post(`/api/cesty-polozky/${byKind(app2, 'ubytovani')[0].id}/zahodit`);
  assert.deepEqual([kept.json.state, kept.json.change], ['navrh', null]);
});
