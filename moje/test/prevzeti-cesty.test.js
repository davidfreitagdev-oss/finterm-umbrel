// Cesty: trasa originálu k návrhu vrací vše, co potřebuje review({proposal}) – kdo návrh připravil (parser nebo AI,
// u změny podle zdroje změny), nejistá pole a varování s pevnými texty.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cesty from '../../finterm-terminal/hooks/moje/lib/mod/cesty.js';
import { createTestApp } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cesty');
const read = n => fs.readFileSync(path.join(DIR, n));
const MAIL_ID = 'a'.repeat(32);

async function ready(t) {
  const app = await createTestApp({ modules: [cesty] });
  t.after(app.close);
  await app.setup();
  return { app, propose: (...a) => app.ctx.api.cesty.propose(...a), items: () => app.ctx.col('tripItems').list() };
}

test('originál k návrhu: proposal, nejistá pole a varování pro review', async t => {
  const { app, propose, items } = await ready(t);
  await propose([{ eml: read('let-zpatecni-jsonld.eml') }], { type: 'mail', ref: MAIL_ID });
  const [a, b] = items().filter(i => i.kind === 'let');
  let src = (await app.get(`/api/cesty-polozky/${a.id}/zdroj`)).json;
  assert.deepEqual(src.proposal, { source: 'parser', via: 'jsonld' });
  assert.deepEqual([src.unsure, src.warnings], [[], []]);
  assert.match(src.evidence, /FlightReservation/);

  // nejistá pole z rozpoznání
  await app.ctx.col('tripItems').patch(b.id, { unsure: ['start', 'end'] });
  src = (await app.get(`/api/cesty-polozky/${b.id}/zdroj`)).json;
  assert.deepEqual(src.unsure, ['start', 'end']);
  assert.deepEqual(src.warnings.map(w => [w.code, w.fields]), [['nejiste', ['start', 'end']]]);

  // změna potvrzené položky přišla přes AI: návrh je od AI, i když položka byla z potvrzení
  await app.ctx.col('tripItems').patch(a.id, { state: 'potvrzeno', change: { state: null, fields: { seat: '12A' }, source: { type: 'ai', ref: null, via: 'ai' }, at: '2026-12-21T09:00:00.000Z' } });
  src = (await app.get(`/api/cesty-polozky/${a.id}/zdroj`)).json;
  assert.deepEqual(src.proposal, { source: 'ai', via: 'ai' });
  assert.deepEqual(src.warnings.map(w => [w.code, w.fields]), [['zmena', ['seat']]]);

  // zrušení rezervace
  await app.ctx.col('tripItems').patch(a.id, { change: { state: 'zruseno', fields: {}, source: { type: 'mail', ref: MAIL_ID, via: 'jsonld' }, at: '2026-12-21T09:00:00.000Z' } });
  src = (await app.get(`/api/cesty-polozky/${a.id}/zdroj`)).json;
  assert.deepEqual(src.proposal, { source: 'parser', via: 'jsonld' });
  assert.deepEqual(src.warnings.map(w => w.code), ['zruseni']);
  for (const w of src.warnings) assert.ok(typeof w.text === 'string' && w.text.length > 10 && !w.text.includes('12A'));
  assert.equal((await app.get(`/api/cesty-polozky/${'f'.repeat(32)}/zdroj`)).status, 404);
});
