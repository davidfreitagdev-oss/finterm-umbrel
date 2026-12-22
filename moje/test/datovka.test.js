// Modul Datová schránka: nahrání ZFO, duplicity a verze, přílohy do Dokumentů, lhůty, termíny, Dnes, hledání a koš.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import datovka from '../../finterm-terminal/hooks/moje/lib/mod/datovka.js';
import { createTestApp, fakeClock } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'datovka');
const fixture = name => fs.readFileSync(path.join(DIR, name));
const sleep = ms => new Promise(r => { setTimeout(r, ms); });
async function waitFor(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`nedočkal jsem se: ${what}`);
    await sleep(20);
  }
}

/** Náhrada modulů Dokumenty a Úkoly v ctx.api; zapisuje volání. */
function stubs({ docs = true, terms = true } = {}) {
  const calls = { docs: [], links: [], terms: new Map(), upserts: 0, removed: [] };
  let n = 0;
  const api = {
    dokumenty: { add: async o => { const id = `doc${++n}`.padEnd(32, '0'); calls.docs.push({ ...o, id }); return { id, duplicate: false }; }, link: async (docId, ref) => { calls.links.push([docId, ref]); } },
    terminy: { upsert: async t => { calls.upserts++; calls.terms.set(t.sourceKey, t); }, remove: async k => { calls.terms.delete(k); calls.removed.push(k); } },
  };
  const mod = { name: 'nahrady', init(ctx) { if (docs) ctx.api.dokumenty = api.dokumenty; if (terms) ctx.api.terminy = api.terminy; } };
  return { mod, calls, api };
}

async function ready(t, opts = {}) {
  const s = stubs(opts);
  const app = await createTestApp({ modules: [s.mod, datovka], ...(opts.clock ? { clock: opts.clock } : {}) });
  t.after(app.close);
  await app.setup();
  return { app, ...s };
}

async function upload(app, name, comp = 'private') {
  const r = await app.upload(fixture(name), { name, comp });
  assert.equal(r.status, 200, r.text);
  return r.json;
}
async function load(app, ...names) {
  const files = [];
  for (const n of names) files.push({ blobId: (await upload(app, n)).blobId, name: n });
  const r = await app.post('/api/datovka/nahrat', { files });
  assert.equal(r.status, 200, r.text);
  return r.json.results;
}

test('nahrání: obálka, přílohy do Dokumentů, připomínka přerazítkování s neutrálním textem', async t => {
  const { app, calls } = await ready(t);
  const [res] = await load(app, 'prijata-isds-ber.zfo');
  assert.equal(res.ok, true);
  assert.equal(res.status, 'new');
  assert.equal(res.subject, 'Rozhodnutí o místním poplatku č. 1/2026');
  const rec = (await app.get(`/api/datovka/${res.id}`)).json;
  assert.equal(rec.dmId, '9900000001');
  assert.equal(rec.dir, 'prijata');
  assert.equal(rec.how, 'prihlasenim');
  assert.equal(rec.seal, 'sedi');
  assert.equal(rec.integrity, 'ok');
  assert.equal(rec.deadline, null, 'lhůta se nikdy neodhaduje');
  assert.equal(rec.restampAt, '2031-12-21');
  assert.equal(rec.size, fixture('prijata-isds-ber.zfo').length);
  assert.deepEqual(rec.files.map(f => [f.name, f.docId !== null]), [['Rozhodnutí č.j. 1-2026.pdf', true], ['příloha.txt', true]]);
  assert.equal(calls.docs.length, 2);
  assert.equal(calls.docs[0].kind, 'datovka');
  assert.deepEqual(calls.docs[0].source, { type: 'datovka', ref: res.id });
  assert.equal(calls.docs[0].date, '2026-12-03');
  assert.ok(Buffer.isBuffer(calls.docs[0].buffer) && calls.docs[0].buffer.subarray(0, 5).toString() === '%PDF-');
  assert.match(calls.docs[0].title, /Rozhodnutí o místním poplatku/);

  const term = calls.terms.get(`datovka:${res.id}:razitko`);
  assert.deepEqual({ ...term }, { sourceKey: `datovka:${res.id}:razitko`, title: 'Přerazítkovat datovou zprávu', neutral: 'Přerazítkovat datovou zprávu', date: '2031-12-21', kind: 'datovka', leadDays: [60, 14, 1], link: `#/datovka/zpravy/${res.id}` });
  // do části ops (termíny) ani do logu nesmí odejít předmět, odesílatel ani názvy příloh
  const ops = JSON.stringify([...calls.terms.values()]);
  for (const secret of ['Vzorov', 'poplatk', 'Rozhodnut', 'MUVZ']) {
    assert.equal(ops.includes(secret), false, `termín obsahuje ${secret}`);
    assert.equal(app.logs.join('\n').includes(secret), false, `log obsahuje ${secret}`);
  }
});

test('duplicity podle čísla zprávy a druhu, nové kódování = nová verze, chybné soubory s vysvětlením', async t => {
  const { app, calls } = await ready(t);
  const [first] = await load(app, 'prijata-isds-ber.zfo');
  const again = await load(app, 'prijata-isds-ber.zfo', 'prijata-der.zfo', 'prijata-isds-ber.zfo', 'dorucenka-fikce.zfo');
  assert.deepEqual(again.map(r => r.status), ['duplicate', 'version', 'duplicate', 'new']);
  assert.equal(again[1].id, first.id);
  const rec = (await app.get(`/api/datovka/${first.id}`)).json;
  assert.equal(rec.versions.length, 1);
  assert.equal(rec.sha256 !== rec.versions[0].sha256, true);
  assert.equal(calls.docs.length, 2, 'stejné přílohy se do Dokumentů neukládají znovu');
  assert.equal((await app.get('/api/datovka')).json.length, 2);

  const bad = await load(app, 'formular-software602.zfo', 'neuplna.zfo', 'nepodepsana.xml');
  assert.deepEqual(bad.map(r => [r.ok, r.code ?? r.status]), [[false, 'FORMULAR'], [false, 'NEUPLNY'], [true, 'version']]);
  assert.match(bad[0].message, /formulář Software602/);

  const opsBlob = await upload(app, 'odeslana-isds-ber.zfo', 'ops');
  const r = (await app.post('/api/datovka/nahrat', { files: [{ blobId: opsBlob.blobId, name: 'x.zfo' }, { blobId: 'a'.repeat(32), name: 'y.zfo' }] })).json.results;
  assert.deepEqual(r.map(x => x.code), ['CAST', 'NENALEZEN']);
  assert.equal((await app.post('/api/datovka/nahrat', { files: Array.from({ length: 21 }, () => ({ blobId: 'a'.repeat(32) })) })).status, 422);
  assert.equal((await app.post('/api/datovka/nahrat', { files: [{ blobId: 'a'.repeat(32), cesta: '/etc' }] })).status, 422);
  assert.equal((await app.post('/api/datovka', { subject: 'ručně' })).status, 422, 'zpráva vzniká jen nahráním');

  // Software602 formulář jde uložit jako obyčejný dokument
  const form = await upload(app, 'formular-software602.zfo');
  const asDoc = await app.post('/api/datovka/jako-dokument', { blobId: form.blobId, name: 'formular.zfo' });
  assert.equal(asDoc.status, 200, asDoc.text);
  assert.equal(calls.docs.at(-1).kind, 'jine');
});

test('lhůty jen z předvoleb s poznámkou, termín v hlídači, vlastní datum a bez lhůty', async t => {
  const { app, calls } = await ready(t);
  const [m] = await load(app, 'prijata-isds-ber.zfo');
  const presets = (await app.get(`/api/datovka/${m.id}/lhuty`)).json;
  assert.equal(presets.note, 'Rozhoduje poučení v dokumentu.');
  assert.equal(presets.presets.find(p => p.id === 'odvolani').date, '2026-12-18');
  assert.equal(presets.presets.find(p => p.id === 'kontrolni-hlaseni').date, '2026-12-21');
  assert.equal(presets.presets.find(p => p.id === 'vlastni').date, null);

  let r = await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'odvolani' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.deadline, r.json.deadlineType, r.json.deadlineBase], ['2026-12-18', 'odvolani', '2026-12-03']);
  assert.deepEqual(calls.terms.get(`datovka:${m.id}:lhuta`), { sourceKey: `datovka:${m.id}:lhuta`, title: 'Lhůta u datové zprávy', neutral: 'Blíží se lhůta u datové zprávy', date: '2026-12-18', kind: 'datovka', leadDays: [7, 3, 1], link: `#/datovka/zpravy/${m.id}` });

  assert.equal((await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'vlastni' })).json.field, 'date');
  assert.equal((await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'hadam' })).status, 422);
  assert.equal((await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'odvolani', rev: 1 })).status, 409);
  r = await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'vlastni', date: '2027-01-08' });
  assert.equal(r.json.deadline, '2027-01-08');
  assert.equal(calls.terms.get(`datovka:${m.id}:lhuta`).date, '2027-01-08');
  r = await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'zadna' });
  assert.equal(r.json.deadline, null);
  assert.equal(calls.terms.has(`datovka:${m.id}:lhuta`), false, 'bez lhůty se termín odebere');
  r = await app.del(`/api/datovka/${m.id}/lhuta`);
  assert.equal(r.json.deadlineType, null);

  // poznámka: jen toto pole jde upravit
  const cur = (await app.get(`/api/datovka/${m.id}`)).json;
  assert.equal((await app.put(`/api/datovka/${m.id}`, { note: 'Odvolání podáno.', rev: cur.rev })).json.note, 'Odvolání podáno.');
  assert.equal((await app.put(`/api/datovka/${m.id}`, { note: 'x', subject: 'jiný', rev: cur.rev + 1 })).status, 422);
});

test('přílohy ke stažení, původní ZFO, ZFO v příloze a přílohy bez modulu Dokumenty', async t => {
  const { app, calls } = await ready(t, { docs: false });
  const [outer] = await load(app, 'vnorena-zfo.zfo');
  const rec = (await app.get(`/api/datovka/${outer.id}`)).json;
  assert.equal(rec.files[0].docId, null, 'bez Dokumentů zůstane příloha v původním souboru');
  assert.equal(calls.docs.length, 0);

  const file = await app.get(`/api/datovka/${outer.id}/prilohy/0`);
  assert.equal(file.status, 200);
  assert.match(file.headers['content-disposition'], /^attachment; .*zprava_9900000001\.zfo/);
  assert.match(file.headers['content-security-policy'], /^sandbox/);
  assert.equal((await app.get(`/api/datovka/${outer.id}/prilohy/1`)).status, 404);
  assert.equal((await app.get(`/api/datovka/${outer.id}/prilohy/abc`)).status, 404);
  const orig = await app.get(`/api/datovka/${outer.id}/soubor`);
  assert.ok(orig.body.equals(fixture('vnorena-zfo.zfo')));
  assert.match(orig.headers['content-disposition'], /zprava_9900000003\.zfo/);
  assert.equal((await app.get(`/api/datovka/${outer.id}/soubor?verze=0`)).status, 404);

  const inner = await app.post(`/api/datovka/${outer.id}/prilohy/0/nacist`, {});
  assert.equal(inner.status, 200, inner.text);
  assert.equal(inner.json.status, 'new');
  const innerRec = (await app.get(`/api/datovka/${inner.json.id}`)).json;
  assert.equal(innerRec.dmId, '9900000001');
  assert.deepEqual(innerRec.source, { type: 'priloha', ref: outer.id });
  assert.equal((await app.post(`/api/datovka/${outer.id}/prilohy/0/nacist`, {})).json.status, 'duplicate');
  assert.equal((await app.post(`/api/datovka/${outer.id}/dokumenty`, {})).status, 409);
  const stav = (await app.get('/api/datovka/stav')).json;
  assert.deepEqual(stav.moduly, { dokumenty: false, terminy: true, ai: false });
  assert.ok(stav.presets.some(p => p.id === 'zadna'));
});

test('Dnes: výzva k volbě lhůty, bez Úkolů lhůty a přerazítkování, nic při zamčení', async t => {
  const { app } = await ready(t, { terms: false, clock: fakeClock(Date.parse('2026-12-05T08:00:00.000Z')) });
  // skok hodin o dny ukončí relaci po nečinnosti; po každém skoku se odemyká znovu
  const jump = async iso => { app.clock.set(Date.parse(iso)); assert.equal((await app.unlock()).status, 200); };
  const dnes = async () => (await app.get('/api/dnes')).json.items.filter(i => i.id.startsWith('datovka:'));
  const [m] = await load(app, 'prijata-isds-ber.zfo');
  await load(app, 'odeslana-isds-ber.zfo');
  let items = await dnes();
  assert.deepEqual(items.map(i => i.title), ['Zkontrolujte lhůtu u datové zprávy'], 'odeslaná zpráva lhůtu nehlídá');
  assert.match(items[0].sub, /Rozhodnutí o místním poplatku.*Městský úřad/);
  await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'odvolani' });
  items = await dnes();
  assert.deepEqual(items.map(i => [i.title, i.urgency]), [['Lhůta u datové zprávy', 1]]);
  assert.match(items[0].sub, /do 18\. 12\. 2026\. Rozhoduje poučení v dokumentu\./);
  await jump('2026-12-17T08:00:00.000Z');
  assert.equal((await dnes()).find(i => i.id === `datovka:lhuta:${m.id}`).urgency, 3);
  await jump('2026-12-21T08:00:00.000Z');
  assert.deepEqual((await dnes()).map(i => [i.title, i.urgency]), [['Lhůta u datové zprávy uplynula', 3]]);
  await jump('2031-11-20T08:00:00.000Z');
  assert.deepEqual((await dnes()).map(i => i.title), ['Přerazítkovat datovou zprávu', 'Přerazítkovat datovou zprávu'], 'přijatá i odeslaná zpráva');

  app.ctx.vault.close('private');
  await sleep(50);
  const closed = (await app.get('/api/dnes')).json;
  assert.equal(closed.items.some(i => i.id.startsWith('datovka:')), false);
  assert.ok(closed.locked >= 1);
  assert.equal((await app.get('/api/datovka')).status, 423);
});

test('kontrola souboru, hledání, koš a vymazání natrvalo se sudo, termíny po obnovení', async t => {
  const { app, calls } = await ready(t);
  const [m] = await load(app, 'prijata-isds-ber.zfo');
  await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'odvolani' });
  assert.equal(calls.terms.size, 2);

  const found = await waitFor(async () => (await app.get('/api/hledat?q=poplatku')).json.items.find(i => i.kind === 'datovka'), 'hledání');
  assert.equal(found.link, `#/datovka/zpravy/${m.id}`);

  let rec = (await app.post(`/api/datovka/${m.id}/kontrola`, {})).json;
  assert.equal(rec.integrity, 'ok');
  const blobFile = path.join(app.dir, 'blobs', rec.blobId);
  const raw = fs.readFileSync(blobFile);
  raw[raw.length - 5] ^= 0xff;
  fs.writeFileSync(blobFile, raw);
  rec = (await app.post(`/api/datovka/${m.id}/kontrola`, {})).json;
  assert.equal(rec.integrity, 'zmena');
  assert.ok((await app.get('/api/dnes')).json.items.some(i => i.id === `datovka:soubor:${m.id}` && i.urgency === 3));

  assert.equal((await app.del(`/api/datovka/${m.id}`)).status, 200);
  await waitFor(() => calls.terms.size === 0, 'odebrání termínů po smazání');
  assert.equal((await app.post(`/api/datovka/${m.id}/obnovit`, {})).status, 200);
  await waitFor(() => calls.terms.size === 2, 'termíny po obnovení');

  await app.del(`/api/datovka/${m.id}`);
  assert.equal((await app.del(`/api/datovka/${m.id}/natrvalo`)).json.code, 'SUDO');
  await app.sudo();
  assert.equal((await app.del(`/api/datovka/${m.id}/natrvalo`)).status, 200);
  await waitFor(() => !fs.existsSync(blobFile), 'smazání souboru ZFO');
  assert.equal(calls.terms.size, 0);
});

test('termíny se doplní po odemčení, když modul Úkoly přibude později; opakované odemčení nic nepřepisuje', async t => {
  const { app, calls, api } = await ready(t, { terms: false });
  const [m] = await load(app, 'prijata-isds-ber.zfo');
  app.ctx.api.terminy = api.terminy;
  app.ctx.vault.close('private');
  await sleep(50);
  assert.equal((await app.unlock()).status, 200);
  await waitFor(() => calls.terms.has(`datovka:${m.id}:razitko`), 'termín po odemčení');
  const before = calls.upserts;
  app.ctx.vault.close('private');
  await sleep(50);
  await app.unlock();
  await sleep(300);
  assert.equal(calls.upserts, before, 'beze změny se termíny neposílají znovu');
});

/* ---------- hlavní soubor, souběh a cizí časy (nálezy revize) ---------- */

const sha = b => crypto.createHash('sha256').update(b).digest('hex');

test('hlavní soubor podle kvality: XML, pozměněný soubor ani starší pečeť nevytlačí zapečetěné ZFO, novější pečeť ano', async t => {
  const { app, calls } = await ready(t, { clock: fakeClock(Date.parse('2026-12-22T09:00:00.000Z')) });
  const get = async id => (await app.get(`/api/datovka/${id}`)).json;
  const [a] = await load(app, 'prijata-isds-ber.zfo');
  let rec = await get(a.id);
  assert.deepEqual([rec.format, rec.seal, rec.restampAt], ['zfo', 'sedi', '2031-12-21']);

  // o rok a čtvrt později nahrané nepodepsané XML téže zprávy: jen verze, razítko i stažení zůstanou ze ZFO
  app.clock.set(Date.parse('2028-03-01T09:00:00.000Z'));
  assert.equal((await app.unlock()).status, 200);
  const [b] = await load(app, 'nepodepsana.xml');
  assert.deepEqual([b.status, b.id], ['version', a.id]);
  rec = await get(a.id);
  assert.deepEqual([rec.format, rec.seal, rec.sha256, rec.restampAt], ['zfo', 'sedi', sha(fixture('prijata-isds-ber.zfo')), '2031-12-21']);
  assert.deepEqual(rec.versions.map(v => [v.format, v.seal]), [['xml', 'zadna']]);
  await waitFor(() => calls.terms.get(`datovka:${a.id}:razitko`)?.date === '2031-12-21', 'termín přerazítkování beze změny');
  const dl = await app.get(`/api/datovka/${a.id}/soubor`);
  assert.match(dl.headers['content-disposition'], /zprava_9900000001\.zfo/);
  assert.ok(dl.body.equals(fixture('prijata-isds-ber.zfo')));
  assert.equal((await app.get(`/api/datovka/${a.id}/soubor?verze=0`)).headers['content-disposition'].includes('.xml'), true, 'XML jde stáhnout jako verzi');

  // soubor, jehož obsah pečeti neodpovídá, také ne
  await load(app, 'pozmenena.zfo');
  rec = await get(a.id);
  assert.deepEqual([rec.seal, rec.sha256, rec.versions.length], ['sedi', sha(fixture('prijata-isds-ber.zfo')), 2]);

  // novější pečeť (přerazítkování) se stane hlavním souborem a posune připomínku
  await load(app, 'prijata-novejsi-pecet.zfo');
  rec = await get(a.id);
  assert.deepEqual([rec.sha256, rec.sealedAt, rec.restampAt], [sha(fixture('prijata-novejsi-pecet.zfo')), '2026-12-22T00:25:59.000Z', '2031-12-22']);
  await waitFor(() => calls.terms.get(`datovka:${a.id}:razitko`)?.date === '2031-12-22', 'termín z novější pečeti');

  // starší stažení nahrané až po přerazítkovaném zůstane jen verzí
  const [d] = await load(app, 'prijata-der.zfo');
  assert.equal(d.status, 'version');
  rec = await get(a.id);
  assert.deepEqual([rec.sha256, rec.restampAt, rec.versions.length], [sha(fixture('prijata-novejsi-pecet.zfo')), '2031-12-22', 4]);
  assert.equal(new Set([rec.sha256, ...rec.versions.map(v => v.sha256)]).size, 5);
  assert.equal((await app.get(`/api/datovka/${a.id}/prilohy/0`)).status, 200, 'přílohy odpovídají hlavnímu souboru');
  assert.equal(calls.docs.length, 2, 'přílohy verzí se do Dokumentů znovu neukládají');
});

test('jen XML: bez připomínky přerazítkování; pozdější ZFO se stane hlavním souborem', async t => {
  const { app, calls } = await ready(t, { clock: fakeClock(Date.parse('2026-12-22T09:00:00.000Z')) });
  const [x] = await load(app, 'nepodepsana.xml');
  let rec = (await app.get(`/api/datovka/${x.id}`)).json;
  assert.deepEqual([rec.format, rec.seal, rec.restampAt], ['xml', 'zadna', null], 'XML razítko nemá');
  await sleep(50);
  assert.equal(calls.terms.has(`datovka:${x.id}:razitko`), false);
  const [z] = await load(app, 'prijata-isds-ber.zfo');
  assert.deepEqual([z.status, z.id], ['version', x.id]);
  rec = (await app.get(`/api/datovka/${x.id}`)).json;
  assert.deepEqual([rec.format, rec.seal, rec.restampAt, rec.versions.map(v => v.format)], ['zfo', 'sedi', '2031-12-21', ['xml']]);
  await waitFor(() => calls.terms.get(`datovka:${x.id}:razitko`)?.date === '2031-12-21', 'termín po nahrání ZFO');
});

test('nová verze nahraná během volby lhůty a poznámky je nepřepíše', async t => {
  let gate = null, entered = null, n = 0;
  const terms = new Map();
  const mod = {
    name: 'nahrady',
    init(ctx) {
      ctx.api.dokumenty = {
        add: async () => {
          n++;
          if (n <= 2) throw new Error('dočasně nedostupné');
          entered?.();
          await gate;
          return { id: `doc${n}`.padEnd(32, '0'), duplicate: false };
        },
      };
      ctx.api.terminy = { upsert: async x => { terms.set(x.sourceKey, x); }, remove: async k => { terms.delete(k); } };
    },
  };
  const app = await createTestApp({ modules: [mod, datovka] });
  t.after(app.close);
  await app.setup();
  const [m] = await load(app, 'prijata-isds-ber.zfo');
  assert.deepEqual((await app.get(`/api/datovka/${m.id}`)).json.files.map(f => f.docId), [null, null]);

  let open;
  gate = new Promise(r => { open = r; });
  const inside = new Promise(r => { entered = r; });
  const blob = (await upload(app, 'prijata-der.zfo')).blobId;
  const importing = app.post('/api/datovka/nahrat', { files: [{ blobId: blob, name: 'b.zfo' }] });
  await inside; // nahrávání čeká na Dokumenty
  const cur = (await app.get(`/api/datovka/${m.id}`)).json;
  const l = await app.post(`/api/datovka/${m.id}/lhuta`, { preset: 'odvolani', rev: cur.rev });
  assert.equal(l.status, 200, l.text);
  const note = await app.put(`/api/datovka/${m.id}`, { note: 'Odvolání podáno 10. 1.', rev: l.json.rev });
  assert.equal(note.status, 200, note.text);
  open();
  const done = (await importing).json.results[0];
  assert.equal(done.status, 'version');

  const rec = (await app.get(`/api/datovka/${m.id}`)).json;
  assert.deepEqual([rec.deadline, rec.deadlineType, rec.deadlineBase, rec.note], ['2026-12-18', 'odvolani', '2026-12-03', 'Odvolání podáno 10. 1.']);
  assert.equal(rec.sha256, sha(fixture('prijata-der.zfo')));
  assert.equal(rec.files.every(f => f.docId), true, 'přílohy nové verze jsou v Dokumentech');
  await sleep(50);
  assert.equal(terms.get(`datovka:${m.id}:lhuta`)?.date, '2026-12-18', 'termín lhůty v Úkolech zůstal');
});

test('dávka: zpráva s nesmyslným časem (rok 9999) neshodí ostatní soubory', async t => {
  const { app } = await ready(t);
  const xml = (id, time) => Buffer.from(`<q:MessageDownloadResponse xmlns:q="http://isds.czechpoint.cz/v20/message"><q:dmReturnedMessage><p:dmDm xmlns:p="http://isds.czechpoint.cz/v20"><p:dmID>${id}</p:dmID><p:dmAnnotation>Vymyšlená zpráva</p:dmAnnotation></p:dmDm><q:dmDeliveryTime>${time}</q:dmDeliveryTime><q:dmAcceptanceTime>${time}</q:dmAcceptanceTime></q:dmReturnedMessage></q:MessageDownloadResponse>`);
  const files = [];
  for (const [name, buf] of [['dobra.xml', xml('9900000111', '2026-12-01T10:00:00+01:00')], ['divna.xml', xml('9900000112', '9999-12-31T23:59:59-14:00')], ['zprava.zfo', fixture('prijata-isds-ber.zfo')]]) {
    files.push({ blobId: (await app.upload(buf, { name })).json.blobId, name });
  }
  const r = await app.post('/api/datovka/nahrat', { files });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.results.map(x => [x.name, x.ok, x.status]), [['dobra.xml', true, 'new'], ['divna.xml', true, 'new'], ['zprava.zfo', true, 'new']]);
  const odd = (await app.get(`/api/datovka/${r.json.results[1].id}`)).json;
  assert.deepEqual([odd.delivered, odd.accepted], [null, null], 'čas mimo rozsah se nepřevezme');
  assert.equal((await app.get('/api/datovka')).json.length, 3);
});
