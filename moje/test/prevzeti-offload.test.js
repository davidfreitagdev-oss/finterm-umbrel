// Převzetí ctx.offload: rozbor iCal, potvrzení cest a ZFO běží ve vlákně jádra (lib/offload.js), ne ve vlastních
// worker_threads modulů. Spec, mapování chyb, zastavení jen vlastních rozborů, dávky výskytů a velká datová zpráva.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOffload, OffloadError } from '../../finterm-terminal/hooks/moje/lib/offload.js';
import { createIcalParser, ParseError } from '../../finterm-terminal/hooks/moje/lib/ical/index.js';
import { createTravelParser, TravelParseError } from '../../finterm-terminal/hooks/moje/lib/travel/index.js';
import * as travel from '../../finterm-terminal/hooks/moje/lib/travel.js';
import { ZFO_OFFLOAD_BYTES, ZfoError, readZfo, readZfoOffload } from '../../finterm-terminal/hooks/moje/lib/zfo.js';
import { HttpError } from '../../finterm-terminal/hooks/moje/lib/util.js';
import datovka from '../../finterm-terminal/hooks/moje/lib/mod/datovka.js';
import { createTestApp } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, '..', 'finterm-terminal', 'hooks', 'moje', 'lib');
const fixture = (dir, name) => fs.readFileSync(path.join(ROOT, 'test', 'fixtures', dir, name));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const WINDOW = { from: Date.UTC(2026, 9, 1), to: Date.UTC(2028, 0, 1), fromDay: '2026-10-01', toDay: '2028-01-01' };

/** Skutečný offload jádra se záznamem volání (spec a volby). */
function recorded() {
  const real = createOffload();
  const calls = [];
  const offload = (spec, data, opts) => { calls.push({ spec, opts }); return real.offload(spec, data, opts); };
  return { offload, calls, real };
}

function ics(n) {
  const t = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const base = Date.UTC(2026, 11, 1, 8);
  const ev = Array.from({ length: n }, (_, i) => ['BEGIN:VEVENT', `UID:v${i}@priklad.example`, `DTSTART:${t(base + i * 3_600_000)}`, `DTEND:${t(base + i * 3_600_000 + 1_800_000)}`, `SUMMARY:Vymyšlená ${i}`, 'END:VEVENT'].join('\r\n'));
  return Buffer.from(['BEGIN:VCALENDAR', 'VERSION:2.0', ...ev, 'END:VCALENDAR', ''].join('\r\n'));
}

test('moduly nemají vlastní worker_threads: rozbory jdou jen přes ctx.offload', () => {
  for (const f of ['ical/worker.js', 'travel/worker.js']) assert.equal(fs.existsSync(path.join(LIB, f)), false, `${f} zůstal`);
  const files = ['ical/index.js', 'ical/job.js', 'ical/ical.js', 'travel/index.js', 'travel/job.js', 'travel.js', 'zfo.js', 'zfo/job.js', 'mod/kalendar.js', 'mod/cesty.js', 'mod/datovka.js'];
  for (const f of files) {
    const s = fs.readFileSync(path.join(LIB, f), 'utf8');
    assert.equal(/worker_threads|new Worker\(/.test(s), false, `${f}: vlastní vlákno`);
  }
  assert.match(fs.readFileSync(path.join(LIB, 'mod/kalendar.js'), 'utf8'), /createIcalParser\(ctx\.offload\)/);
  assert.match(fs.readFileSync(path.join(LIB, 'mod/cesty.js'), 'utf8'), /createTravelParser\(ctx\.offload\)/);
  assert.match(fs.readFileSync(path.join(LIB, 'mod/datovka.js'), 'utf8'), /readZfoOffload\(ctx\.offload/);
});

test('iCal přes offload: spec uvnitř lib, výskyty po dávkách (2 500 = 3 dávky), stejný otisk bez rozboru', async () => {
  const { offload, calls } = recorded();
  const chunks = [];
  const spy = (spec, data, opts) => offload(spec, data, { ...opts, onChunk: c => { chunks.push(c.length); opts.onChunk(c); } });
  const parser = createIcalParser(spy);
  const r = await parser.parse(ics(2500), WINDOW);
  assert.equal(r.events.length, 2500);
  assert.deepEqual(chunks, [1000, 1000, 500]);
  assert.equal(new Set(r.events.map(e => e.uid)).size, 2500);
  assert.deepEqual(calls.map(c => c.spec), ['ical/job.js#parseIcal']);
  assert.deepEqual([calls[0].opts.timeoutMs, calls[0].opts.maxOldGenMb, calls[0].opts.signal instanceof AbortSignal], [120_000, 640, true]);
  const same = await parser.parse(ics(2500), { ...WINDOW, prevHash: r.hash });
  assert.deepEqual(same, { ok: true, same: true, hash: r.hash });
});

test('iCal: chyby offloadu jsou ParseError s českou hláškou, programové chyby projdou beze změny', async () => {
  const fail = code => () => Promise.reject(new OffloadError(code));
  for (const [code, want] of [['BUSY', 'BUSY'], ['MEMORY', 'MEMORY'], ['TIMEOUT', 'TIMEOUT'], ['NOT_ICS', 'NOT_ICS'], ['DEEP', 'DEEP'], ['SPEC', 'PARSE'], ['FAILED', 'PARSE']]) {
    await assert.rejects(createIcalParser(fail(code)).parse(Buffer.from('x'), WINDOW), e => e instanceof ParseError && e.code === want && !/[A-Z]{4}/.test(e.message), code);
  }
  const bug = new TypeError('chyba v kódu');
  await assert.rejects(createIcalParser(() => Promise.reject(bug)).parse(Buffer.from('x'), WINDOW), e => e === bug);
  assert.throws(() => createIcalParser(), TypeError);
});

test('stop() modulu ukončí jen jeho rozbory; druhý modul ve stejné frontě doběhne', async () => {
  const { offload } = recorded();
  const cal = createIcalParser(offload);
  const trips = createTravelParser(offload);
  const heavy = Buffer.from(['BEGIN:VCALENDAR', ...Array.from({ length: 300 }, (_, i) => `BEGIN:VEVENT\r\nUID:h${i}\r\nDTSTART;VALUE=DATE:19000101\r\nRRULE:FREQ=YEARLY;COUNT=99999999;BYMONTH=1,2,3,4,5,6,7,8,9,10,11,12;BYDAY=MO,TU,WE,TH,FR,SA,SU\r\nSUMMARY:Těžké\r\nEND:VEVENT`), 'END:VCALENDAR', ''].join('\r\n'));
  const running = cal.parse(heavy, WINDOW);
  const queued = cal.parse(ics(3), WINDOW);
  const other = trips.parse([{ ics: fixture('cesty', 'jizda.ics').toString('utf8') }], { now: Date.UTC(2026, 11, 21) });
  await new Promise(r => setTimeout(r, 100));
  cal.stop();
  await assert.rejects(running, e => e instanceof ParseError && e.code === 'ABORTED');
  await assert.rejects(queued, e => e instanceof ParseError && e.code === 'ABORTED');
  const [found] = await other;
  assert.deepEqual(found, travel.fromIcs(fixture('cesty', 'jizda.ics').toString('utf8')).filter(Boolean));
  assert.ok(found.length > 0);
  // po zastavení jde další rozbor normálně
  assert.equal((await cal.parse(ics(2), WINDOW)).events.length, 2);
});

test('cesty přes offload: stejný výsledek jako přímý rozbor, e-mail i palubní vstupenka; chyby jako TravelParseError', async () => {
  const { offload, calls } = recorded();
  const parser = createTravelParser(offload);
  const now = Date.UTC(2026, 11, 21);
  const eml = fixture('cesty', 'let-zpatecni-jsonld.eml');
  const pk = fixture('cesty', 'palubka-semantika.pkpass');
  const [a, b, c] = await parser.parse([{ eml }, { pkpass: pk }, { file: { name: 'x.txt', buffer: Buffer.from('nic') } }], { now });
  assert.deepEqual(a, travel.fromMail(eml, { now }).filter(Boolean));
  assert.deepEqual(b, [travel.fromPkpass(pk, { now })].filter(Boolean));
  assert.ok(a.length === 2 && b.length === 1);
  assert.deepEqual(c, []);
  assert.deepEqual(calls.map(x => [x.spec, x.opts.timeoutMs, x.opts.maxOldGenMb]), [['travel/job.js#parseSources', 20_000, 512]]);
  assert.deepEqual(await parser.parse([]), []);
  for (const [code, want] of [['BUSY', 'BUSY'], ['TIMEOUT', 'TIMEOUT'], ['BUDGET', 'BUDGET'], ['FAILED', 'PARSE']]) {
    await assert.rejects(createTravelParser(() => Promise.reject(new OffloadError(code))).parse([{ html: 'x' }]), e => e instanceof TravelParseError && e.code === want, code);
  }
});

test('ZFO přes offload: stejný výsledek jako readZfo (přílohy jako Buffer), hlášky ZfoError zůstanou', async () => {
  const { offload, calls } = recorded();
  for (const name of ['prijata-isds-ber.zfo', 'dorucenka-fikce.zfo', 'vnorena-zfo.zfo']) {
    const buf = fixture('datovka', name);
    const z = await readZfoOffload(offload, buf, { data: true }, { minBytes: 0 });
    assert.deepEqual(z, readZfo(buf, { data: true }), name);
    for (const f of z.files) assert.ok(Buffer.isBuffer(f.data) && sha(f.data) === f.sha256, name);
  }
  const one = await readZfoOffload(offload, fixture('datovka', 'prijata-isds-ber.zfo'), { data: 1 }, { minBytes: 0 });
  assert.deepEqual(one.files.map(f => !!f.data), [false, true]);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.spec === 'zfo/job.js#readZfoJob'));
  for (const [name, buf] of [['formulář', fixture('datovka', 'formular-software602.zfo')], ['nesmysl', Buffer.from('nesmysl')], ['bez dmID', Buffer.from('<q:dmReturnedMessage><p:dmDm></p:dmDm></q:dmReturnedMessage>')]]) {
    let direct;
    try { readZfo(buf); } catch (e) { direct = e; }
    assert.ok(direct instanceof ZfoError, name);
    await assert.rejects(readZfoOffload(offload, buf, {}, { minBytes: 0 }), e => e instanceof ZfoError && e.code === direct.code && e.message === direct.message, name);
  }
});

test('ZFO: malý soubor se přečte bez vlákna, velký přes offload; přetížení = 503, čas a paměť = SLOZITY', async () => {
  const never = () => { throw new Error('offload se nemá volat'); };
  const small = fixture('datovka', 'prijata-isds-ber.zfo');
  assert.equal((await readZfoOffload(never, small, { data: true })).dmId, '9900000001');
  await assert.rejects(readZfoOffload(never, Buffer.alloc(0)), e => e instanceof ZfoError && e.code === 'PRAZDNY');
  assert.equal(ZFO_OFFLOAD_BYTES, 4 * 1024 * 1024);
  const big = Buffer.alloc(ZFO_OFFLOAD_BYTES, 0x30);
  const fail = code => () => Promise.reject(new OffloadError(code));
  await assert.rejects(readZfoOffload(fail('BUSY'), big), e => e instanceof HttpError && e.status === 503 && e.code === 'BUSY');
  await assert.rejects(readZfoOffload(fail('ABORTED'), big), e => e instanceof HttpError && e.status === 503);
  await assert.rejects(readZfoOffload(fail('TIMEOUT'), big), e => e instanceof ZfoError && e.code === 'SLOZITY');
  await assert.rejects(readZfoOffload(fail('MEMORY'), big), e => e instanceof ZfoError && e.code === 'SLOZITY');
  await assert.rejects(readZfoOffload(fail('FAILED'), big), e => e instanceof ZfoError && e.code === 'POSKOZENY');
  await assert.rejects(readZfoOffload(async () => ({ ok: false, code: 'neplatný kód', message: '' }), big), e => e instanceof ZfoError && e.code === 'POSKOZENY' && /poškozený/.test(e.message));
});

test('Datová schránka: zpráva nad 4 MB se načte přes offload, přílohy jdou stáhnout beze změny', async t => {
  const docs = { name: 'nahrady', init(ctx) { ctx.api.terminy = { upsert: async () => {}, remove: async () => {} }; } };
  const app = await createTestApp({ modules: [docs, datovka] });
  t.after(app.close);
  await app.setup();
  const parts = [crypto.randomBytes(3 * 1024 * 1024), Buffer.from('Vymyšlená příloha bez osobních údajů.')];
  const file = (b, i) => `<p:dmFile dmMimeType="application/pdf" dmFileDescr="priloha-${i + 1}.pdf" dmFileMetaType="${i ? 'enclosure' : 'main'}"><p:dmEncodedContent>${b.toString('base64')}</p:dmEncodedContent></p:dmFile>`;
  const xml = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><q:MessageDownloadResponse xmlns:q="http://isds.czechpoint.cz/v20/message"><q:dmReturnedMessage><p:dmDm xmlns:p="http://isds.czechpoint.cz/v20"><p:dmID>9900000777</p:dmID><p:dmSender>Úřad Ukázkov</p:dmSender><p:dmAnnotation>Vymyšlená velká zpráva</p:dmAnnotation><p:dmFiles>${parts.map(file).join('')}</p:dmFiles></p:dmDm><q:dmDeliveryTime>2026-12-02T09:14:05.120+01:00</q:dmDeliveryTime><q:dmMessageStatus>6</q:dmMessageStatus></q:dmReturnedMessage></q:MessageDownloadResponse>`);
  assert.ok(xml.length > ZFO_OFFLOAD_BYTES);
  const up = await app.upload(xml, { name: 'velka.xml' });
  assert.equal(up.status, 200, up.text);
  const r = await app.post('/api/datovka/nahrat', { files: [{ blobId: up.json.blobId, name: 'velka.xml' }] });
  assert.equal(r.status, 200, r.text);
  const [res] = r.json.results;
  assert.deepEqual([res.ok, res.status, res.subject], [true, 'new', 'Vymyšlená velká zpráva']);
  for (const [i, want] of parts.entries()) {
    const got = await app.get(`/api/datovka/${res.id}/prilohy/${i}`);
    assert.equal(got.status, 200);
    assert.equal(sha(got.body), sha(want), `příloha ${i + 1}`);
  }
  const again = await app.post('/api/datovka/nahrat', { files: [{ blobId: up.json.blobId, name: 'velka.xml' }] });
  assert.equal(again.json.results[0].status, 'duplicate');
});
