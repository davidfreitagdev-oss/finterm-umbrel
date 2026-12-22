// Tok 3: potvrzení cesty e-mailem (.ics a .pkpass v příloze i cesta, kterou přečte AI) → cesty.propose → potvrzení →
// cesta → termín odjezdu → kontrola platnosti dokladů z Dokumentů. Všechny skutečné moduly z lib/modules.js,
// falešný AI počítač, falešný IMAP a ntfy. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flowApp, until, assertNoLeak, runScheduler } from './fixtures/toky-a.mjs';
import { taskOf, materialOf } from './fixtures/ai/moduly.mjs';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const eml = name => ({ raw: fs.readFileSync(path.join(HERE, 'fixtures', 'mail', 'cesty', name)) });
const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42';
const HOTEL_MAIL = 'Dobrý den,\npotvrzujeme Vaši rezervaci v hotelu Hotel Vzorový Ostrava.\nPříjezd: 20. 1. 2027 od 15:00\nOdjezd: 24. 1. 2027 do 10:00\nKód rezervace: HX4521\nAdresa: Nádražní 12, Ostrava\nTěšíme se na Vás.';
const HOTEL_TRIP = { kind: 'ubytovani', title: 'Hotel Vzorový Ostrava', provider: 'Hotel Vzorový', code: 'HX4521', start: '2027-01-20T15:00', end: '2027-01-24T10:00', from: null, to: 'Ostrava' };
const pdf = text => Buffer.from(`%PDF-1.4\n% vymyšlený doklad\n${text}\n%%EOF\n`);

test('tok 3: jízdenka .ics, palubenka .pkpass a hotel přes AI → cesta, termín odjezdu, kontrola dokladů (toky)', async t => {
  const at = Date.parse('2026-12-20T08:00:00Z');
  const imap = await startImapServer({
    user: USER, pass: PASS,
    boxes: { INBOX: box(51, [
      { uid: 1, internalDate: at, msg: eml('vlak-jen-ics.eml') },
      { uid: 2, internalDate: at, msg: eml('palubka-pkpass.eml') },
      { uid: 3, internalDate: at, msg: mailMessage({ from: 'Hotel Vzorový <rezervace@hotel-vzorovy.example>', subject: 'Potvrzení rezervace HX4521', text: HOTEL_MAIL, messageId: '<hx4521@hotel-vzorovy.example>' }) },
    ]) },
  });
  t.after(() => imap.close());
  const env = await flowApp(t, {
    imap,
    worker: {
      llm: async input => {
        assert.equal(taskOf(input), 'triage');
        const hotel = materialOf(input).text.includes('HX4521');
        return JSON.stringify({ category: 'informace', priority: 3, summary: hotel ? 'Potvrzení rezervace hotelu.' : 'Potvrzení cesty.', action: null, deadline: null, needsReply: false, invoice: null, aiInstruction: false, trip: hotel ? [HOTEL_TRIP] : [] });
      },
    },
  });
  const { a, ctx } = env;
  await a.sudo(); assert.equal((await a.post('/api/posta/zdroje', { kind: 'imap', address: USER, host: 'imap.example.com', password: PASS })).status, 200);
  await a.post('/api/posta/nacist');

  // 1) návrhy: vlak tam a zpět z .ics, let z .pkpass, hotel z výstupu AI
  const items = () => ctx.col('tripItems').list();
  const all = await until(() => { const x = items(); return x.filter(i => i.kind === 'vlak').length === 2 && x.some(i => i.kind === 'let') && x.some(i => i.kind === 'ubytovani') ? x : null; }, 'návrhy cest z e-mailů');
  assert.ok(all.every(i => i.state === 'navrh' && i.source.type === 'mail'), 'z e-mailu vždy jen návrh');
  const via = Object.fromEntries(all.map(i => [i.kind, i.source.via]));
  assert.deepEqual([via.vlak, via.let, via.ubytovani], ['ics', 'pkpass', 'ai']);
  const hotel = all.find(i => i.kind === 'ubytovani');
  assert.deepEqual([hotel.title, hotel.code, hotel.start.local, hotel.end.local], ['Hotel Vzorový Ostrava', 'HX4521', '2027-01-20T15:00', '2027-01-24T10:00']);
  const trains = all.filter(i => i.kind === 'vlak').sort((x, y) => x.start.local.localeCompare(y.start.local));
  assert.deepEqual(trains.map(i => i.start.local.slice(0, 10)), ['2027-01-20', '2027-01-24']);
  const flight = all.find(i => i.kind === 'let');
  assert.equal((await a.get('/api/cesty/pocet')).json.proposals, 4);
  assert.equal(ctx.col('deadlines').list().some(d => d.sourceKey.startsWith('cesta')), false, 'návrhy termín nezakládají');

  // 2) potvrzení a seskupení do cesty podle návrhu aplikace
  for (const it of [...trains, hotel, flight]) {
    const r = await a.post(`/api/cesty-polozky/${it.id}/potvrdit`, {});
    assert.equal(r.status, 200, r.text);
  }
  const ov = (await a.get('/api/cesty/prehled')).json;
  const sug = ov.suggestions.find(s => s.type === 'nova' && s.itemIds.includes(hotel.id));
  assert.ok(sug, JSON.stringify(ov.suggestions));
  assert.deepEqual([...sug.itemIds].sort(), [trains[0].id, trains[1].id, hotel.id].sort());
  assert.deepEqual([sug.from, sug.to], ['2027-01-20', '2027-01-24']);
  const g = await a.post('/api/cesty/seskupit', { title: sug.title || 'Ostrava', itemIds: sug.itemIds });
  assert.equal(g.status, 200, g.text);
  const tripId = g.json.trip.id;

  // 3) termín odjezdu cesty a samostatného letu v hlídači, neutrální text pro upozornění
  const dl = await until(() => {
    const x = ctx.col('deadlines').list();
    // položky přesunuté do cesty mají termín cesty, jejich vlastní termíny zmizí
    return x.find(d => d.sourceKey === `cesta:${tripId}`) && x.filter(d => d.sourceKey.startsWith('cesta-polozka:')).map(d => d.sourceKey).join() === `cesta-polozka:${flight.id}` ? x : null;
  }, 'termíny cest');
  const tripTerm = dl.find(d => d.sourceKey === `cesta:${tripId}`);
  assert.deepEqual([tripTerm.date, tripTerm.neutral, tripTerm.state, tripTerm.link], ['2027-01-20', 'Blíží se cesta', 'aktivni', `#/cesty/prehled/${tripId}`]);
  assert.equal(dl.find(d => d.sourceKey === `cesta-polozka:${flight.id}`).date, flight.start.local.slice(0, 10));

  // 4) kontrola dokladů: pas z Dokumentů platí kratší dobu, než trvá cesta
  const f = (await a.upload(pdf('pas'), { comp: 'private', name: 'pas.pdf' })).json;
  const passId = (await a.post('/api/dokumenty', { files: [{ blobId: f.blobId, name: f.name }], read: false })).json.items[0].id;
  const confirmPass = validTo => a.post(`/api/dokumenty/${passId}/potvrdit`, { data: { title: 'Cestovní pas č. 99887766', kind: 'doklad', date: null, validTo } });
  assert.equal((await confirmPass('2027-01-22')).status, 200);
  const check = (await a.get(`/api/cesty/${tripId}/kontrola`)).json;
  assert.equal(check.locked, false);
  const bad = check.findings.find(x => x.code === 'doklad');
  assert.ok(bad && bad.level === 'warn', JSON.stringify(check.findings));
  assert.match(bad.text, /22\. ?1\. ?2027/);
  const today = (await a.get('/api/dnes')).json.items.find(i => i.id.startsWith(`cesta:${tripId}:doklad`));
  assert.ok(today, 'varování o dokladu v Dnes');
  assert.equal(today.sub, 'Některý doklad v Dokumentech neplatí po celou cestu. Podrobnosti jsou v kontrole cesty.');
  assert.doesNotMatch(`${today.title} ${today.sub}`, /pas|99887766/i);
  // prodloužený pas: kontrola projde
  assert.equal((await confirmPass('2031-05-31')).status, 200);
  const good = (await a.get(`/api/cesty/${tripId}/kontrola`)).json;
  assert.ok(good.findings.some(x => x.code === 'doklad-ok') && !good.findings.some(x => x.code === 'doklad'), JSON.stringify(good.findings));

  // 5) týden před odjezdem upozornění jen s obecným textem
  await runScheduler(a, Date.parse('2027-01-13T08:00:00.000Z') - a.clock());
  if ((await a.get('/api/nastaveni')).status === 401) assert.equal((await a.unlock()).status, 200);
  await runScheduler(a, 60_000);
  const note = await until(() => env.notes.find(n => n.kind === 'termin'), 'upozornění na cestu');
  assert.equal(note.body, 'Blíží se cesta: za 7 dní');
  assert.ok(env.ntfy.length >= 1);

  await assertNoLeak(assert, env, ['99887766', 'Cestovní pas']);
});
