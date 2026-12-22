// Opravy revize modulů (část B) – Zdraví. Data jsou vymyšlená (rodné číslo je jen tvarově platné).
import test from 'node:test';
import assert from 'node:assert/strict';
import zdravi from '../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';
import { createTestApp } from './helpers.js';

let RC = null;
for (let i = 0; i < 10000 && !RC; i++) { const s = `750101${String(i).padStart(4, '0')}`; if (BigInt(s) % 11n === 0n) RC = s; }

async function app(t, modules = [zdravi]) {
  const a = await createTestApp({ modules });
  t.after(a.close);
  await a.setup();
  return a;
}

const stored = a => JSON.stringify(a.ctx.col('healthImports').list());

test('M4-Z1: import péče neuloží jméno souboru se jménem a číslem pojištěnce', async t => {
  const a = await app(t);
  const csv = `Pojištěnec;Jan Vymyšlený;${RC}\n\nDatum;Poskytovatel;IČP;Kód výkonu;Název výkonu;Počet;Body\n01.11.2026;MUDr. Příklad;12345678;01021;Komplexní vyšetření;1;500\n`;
  const up = (await a.upload(Buffer.from(csv), { name: 'prehled.csv' })).json;
  const r = await a.post('/api/zdravi/import', { blobId: up.blobId, insurer: '111', fileName: `vypis_Jan_Vymysleny_${RC}.csv` });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.groups.length, 1);
  for (const body of [stored(a), JSON.stringify((await a.get('/api/zdravi/import')).json), JSON.stringify((await a.get(`/api/zdravi/import/${r.json.id}`)).json)]) {
    assert.ok(!body.includes(RC), 'číslo pojištěnce');
    assert.ok(!/Vymy[sš]len/.test(body), 'jméno pojištěnce');
  }
  // hlavičku rozpoznanou importem si záznam ponechá
  assert.deepEqual(r.json.columns.slice(0, 2), ['Datum', 'Poskytovatel']);
});

test('M4-Z1: ruční přiřazení s „první řádek je hlavička“ neuloží řádek dat se jménem a číslem pojištěnce', async t => {
  const a = await app(t);
  const csv = `Jan Vymyšlený;${RC};x;y\n01.11.2026;MUDr. Příklad;01021;1\n`;
  const up = (await a.upload(Buffer.from(csv), { name: 'b.csv' })).json;
  const m1 = await a.post('/api/zdravi/import', { blobId: up.blobId });
  assert.equal(m1.json.code, 'MAPPING');
  const m2 = await a.post('/api/zdravi/import', { blobId: up.blobId, mapping: { headerRow: 0, date: 0, provider: 1, code: 2, count: 3 } });
  assert.equal(m2.status, 200, m2.text);
  assert.deepEqual(m2.json.columns, []);
  const body = stored(a) + JSON.stringify((await a.get('/api/zdravi/import')).json);
  assert.ok(!body.includes(RC), 'číslo pojištěnce');
  assert.ok(!/Vymy[sš]len/.test(body), 'jméno pojištěnce');
});

test('M4-Z1: import uložený dřív se jménem souboru a hlavičkou se po otevření části vyčistí', async t => {
  const a = await app(t);
  const old = await a.ctx.col('healthImports').put({ at: '2026-11-02T10:00:00.000Z', insurer: '111', fileName: `vypis_Jan_Vymysleny_${RC}.csv`, blobId: null, format: 'csv',
    columns: ['Jan Vymyšlený', RC, 'x', 'y'], mapping: { headerRow: 0, date: 0, provider: 1 }, rows: 1, skipped: { bezData: 0, zvlastni: 0, opravy: 0, duplicity: 0 }, groups: [], state: 'potvrzeno', confirmedAt: null, created: null });
  await a.restart();
  assert.equal((await a.unlock()).status, 200);
  const rec = await (async () => {
    for (let i = 0; i < 200; i++) { const x = (await a.get(`/api/zdravi/import/${old.id}`)).json; if (x.fileName === null) return x; await new Promise(r => setTimeout(r, 25)); }
    return (await a.get(`/api/zdravi/import/${old.id}`)).json;
  })();
  assert.deepEqual([rec.fileName, rec.columns, rec.state], [null, [], 'potvrzeno']);
});

test('M4-Z2: zpráva připojená k ručně zapsané události po potvrzení v Dokumentech druhou událost nezaloží, jen doplní prázdné údaje', async t => {
  const { default: dokumenty } = await import('../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js');
  const a = await app(t, [dokumenty, zdravi]);
  const up = await a.upload(Buffer.from('Ambulantní zpráva\nKardiologie\n'), { name: 'zprava.txt' });
  const id = (await a.post('/api/dokumenty', { files: [{ blobId: up.json.blobId, name: 'zprava.txt' }], kind: 'zdravotni' })).json.items[0].id;
  const ev = (await a.post('/api/zdravi/udalosti', { date: '2026-12-10', type: 'navsteva', title: 'Kardiolog (ručně)', specialty: 'kardiologie', text: 'Moje poznámka.', diagnoses: [], meds: [], procedures: [], amount: null })).json;
  assert.equal((await a.post(`/api/zdravi/udalosti/${ev.id}/dokumenty`, { docId: id })).status, 200);
  const data = { title: 'Kontrola u kardiologa', kind: 'zdravotni', date: '2026-12-10', issuer: null, summary: 'Kontrola bez nálezu.', validTo: null,
    health: { visitDate: '2026-12-10', doctor: 'MUDr. Vzorová', facility: 'Poliklinika Příklad', specialty: 'Kardiologie', diagnoses: [{ code: 'I10', name: 'Hypertenze' }], meds: [], recommendations: [], labs: [{ name: 'Cholesterol', value: 5.1, unit: 'mmol/l' }], followUp: null } };
  for (let i = 0; i < 2; i++) {
    const r = await a.post(`/api/dokumenty/${id}/potvrdit`, { data });
    assert.equal(r.status, 200, r.text);
  }
  const evs = a.ctx.col('healthEvents').list();
  assert.deepEqual(evs.map(e => e.id), [ev.id], 'jediná událost: ta zapsaná ručně');
  const e = evs[0];
  assert.deepEqual([e.title, e.specialty, e.text, e.date], ['Kardiolog (ručně)', 'kardiologie', 'Moje poznámka.', '2026-12-10'], 'co zapsal uživatel, zůstane');
  assert.deepEqual([e.doctor, e.facility, e.diagnoses.map(x => x.code), e.docIds], ['MUDr. Vzorová', 'Poliklinika Příklad', ['I10'], [id]], 'prázdné údaje doplní zpráva');
  const labs = a.ctx.col('labs').list();
  assert.ok(labs.length === 1 && labs[0].eventId === ev.id, `výsledek patří k ruční události: ${JSON.stringify(labs.map(l => l.eventId))}`);
  const doc = (await a.get(`/api/dokumenty/${id}`)).json;
  assert.deepEqual(doc.links.filter(l => l.col === 'healthEvents').map(l => l.id), [ev.id]);
});

test('M4-Z2: bez připojení k ruční události založí potvrzení zprávy vlastní událost jako dřív', async t => {
  const { default: dokumenty } = await import('../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js');
  const a = await app(t, [dokumenty, zdravi]);
  const up = await a.upload(Buffer.from('Ambulantní zpráva\n'), { name: 'zprava.txt' });
  const id = (await a.post('/api/dokumenty', { files: [{ blobId: up.json.blobId, name: 'zprava.txt' }], kind: 'zdravotni' })).json.items[0].id;
  await a.post('/api/zdravi/udalosti', { date: '2026-12-10', type: 'navsteva', title: 'Jiná návštěva', diagnoses: [], meds: [], procedures: [], amount: null });
  const r = await a.post(`/api/dokumenty/${id}/potvrdit`, { data: { title: 'Kontrola', kind: 'zdravotni', date: '2026-12-11', issuer: null, summary: null, validTo: null, health: { visitDate: '2026-12-11', doctor: 'MUDr. Vzorová' } } });
  assert.equal(r.status, 200, r.text);
  const own = a.ctx.col('healthEvents').get(`doc-${id}`);
  assert.deepEqual([own?.title, own?.doctor, own?.docIds], ['Kontrola', 'MUDr. Vzorová', [id]]);
  assert.equal(a.ctx.col('healthEvents').list().length, 2);
});
