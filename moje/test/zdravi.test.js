// Zdraví: profil, léky se zásobou, výsledky a převody, prevence, termíny, zpráva z dokumentu, import péče, příprava k lékaři,
// časová osa, Dnes, hledání a zamčení. Vše s falešnými hodinami a bez sítě; cizí moduly jsou malé náhrady v ctx.api.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestApp, fakeClock } from './helpers.js';
import zdravi, { birthNumberIn } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';
import { loadData } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi/data.js';
import { createLabIndex, parseLabValue, parseRange, toCanonical, outOfRange } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi/labs.js';
import { preventionPlan, vaccinationPlan, vaccineFamily } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi/plan.js';
import { careFromTable, parseCsv, detectDelimiter, decodeText } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi/pece.js';
import { stockState, withHistory } from '../../finterm-terminal/hooks/moje/lib/mod/zdravi/meds.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = name => fs.readFileSync(path.join(HERE, 'fixtures', 'zdravi', name));
const DATA = loadData();

// Jednoduchý převod do Windows-1250 pro znaky ve fixtuře: české programy tak přehled ukládají.
const CP1250 = { á: 0xe1, é: 0xe9, í: 0xed, ó: 0xf3, ú: 0xfa, ů: 0xf9, ý: 0xfd, č: 0xe8, ď: 0xef, ě: 0xec, ň: 0xf2, ř: 0xf8, š: 0x9a, ť: 0x9d, ž: 0x9e, Á: 0xc1, É: 0xc9, Í: 0xcd, Ó: 0xd3, Ú: 0xda, Ů: 0xd9, Ý: 0xdd, Č: 0xc8, Ď: 0xcf, Ě: 0xcc, Ň: 0xd2, Ř: 0xd8, Š: 0x8a, Ť: 0x8d, Ž: 0x8e, '–': 0x96 };
const cp1250 = s => Buffer.from([...s].map(c => (c.charCodeAt(0) < 128 ? c.charCodeAt(0) : CP1250[c] ?? 0x3f)));

function fakeTerminy(store) {
  return { name: 'terminy-test', init(ctx) { ctx.api.terminy = { upsert: async v => { store.set(v.sourceKey, structuredClone(v)); }, remove: async k => { store.delete(k); } }; } };
}
function fakeAi(calls, { enabled = true } = {}) {
  return {
    name: 'ai-test',
    init(ctx) {
      ctx.api.ai = {
        enabled: () => enabled,
        // jako skutečný ai.js: příprava dostane stav 'ceka' a úloha pak volá summary({prepId})
        visit: async id => {
          calls.push(id);
          await ctx.col('visitPreps').patch(id, { ai: { status: 'ceka', at: new Date(ctx.clock()).toISOString(), error: null } });
          const sum = ctx.api.zdravi.summary({ prepId: id });
          calls.summaries = [...(calls.summaries ?? []), sum];
          await ctx.col('visitPreps').patch(id, { ai: { status: 'hotovo', model: 'test', at: new Date(ctx.clock()).toISOString(), unsure: [], questions: ['Mám pokračovat v užívání léku?', { text: 'Kdy je další kontrola?' }], timeline: [{ date: '2026-11-03', text: 'Bolest hlavy začala' }] } });
        },
      };
    },
  };
}
function fakeDocs(links) {
  return {
    name: 'dokumenty-test',
    init(ctx) {
      ctx.collection('documents', { comp: 'private', trash: true, schema: { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string' }, date: { type: ['string', 'null'] }, issuer: { type: ['string', 'null'] }, state: { type: 'string' } }, required: ['title'] } });
      ctx.api.dokumenty = { link: async (docId, l) => { links.push([docId, l]); } };
    },
  };
}

async function ready(t, { modules = [], clock = fakeClock() } = {}) {
  const app = await createTestApp({ modules: [...modules, zdravi], clock });
  t.after(app.close);
  await app.setup();
  return app;
}
const ok = (r, status = 200) => { assert.equal(r.status, status, r.text); return r.json; };

test('pomůcky: převody jednotek, čtení hodnot a mezí podle podkladů', () => {
  const ix = createLabIndex(DATA.analytes);
  const conv = (name, v, unit) => { const a = ix.match(name, unit); return a ? Math.round(toCanonical(a, v, unit) * 100) / 100 : undefined; };
  assert.equal(conv('Glukóza', 100, 'mg/dl'), 5.55);
  assert.equal(conv('Glukóza', 126, 'mg/dl'), 6.99);
  assert.equal(Math.round(conv('HbA1c', 6.5, '% (DCCT/NGSP)')), 48);
  assert.equal(Math.round(conv('HbA1c', 7.0, '% (DCCT/NGSP)')), 53);
  assert.equal(conv('HbA1c', 4.8, '% (IFCC)'), 48);
  assert.equal(toCanonical(ix.match('HbA1c', '%'), 6.5, '%'), null, 'HbA1c v % bez určení normy se nepřevádí');
  assert.equal(conv('Cholesterol', 200, 'mg/dl'), 5.17);
  assert.equal(conv('Triglyceridy', 150, 'mg/dl'), 1.69);
  assert.equal(conv('Kreatinin', 1.0, 'mg/dl'), 88.42);
  assert.equal(conv('ALT', 40, 'U/l'), 0.67);
  assert.equal(conv('eGFR', 90, 'ml/min'), 1.5);
  assert.equal(conv('Hemoglobin', 14, 'g/dl'), 140);
  assert.equal(Math.round(conv('ACR', 30, 'mg/g') * 10) / 10, 3.4);
  assert.equal(ix.match('K', null), null, 'zkratka bez jednotky se nepáruje');
  assert.equal(ix.match('S_K', 'mmol/l').code, 'K');
  assert.equal(ix.match('Neutrofily', '10^9/l').code, 'NEUABS');
  assert.equal(ix.match('Neutrofily', '1').code, 'NEUTR');
  assert.equal(ix.match('Neutrofily', null), null);
  assert.equal(ix.match('U_Bílkovina', 'g/l').code, 'UPROT');
  assert.equal(ix.match('glukosa', 'μmol/l'), ix.match('Glukóza', 'µmol/l'), 'µ ve dvou podobách');
  assert.deepEqual(parseLabValue('6,1'), { value: 6.1, valueText: null });
  assert.deepEqual(parseLabValue('<0,5'), { value: null, valueText: '<0,5' });
  assert.deepEqual(parseLabValue('neg.'), { value: null, valueText: 'neg.' });
  for (const s of ['3,9 - 5,6', '3,9–5,6', '3,9 — 5,6', '(3,9;5,6)']) assert.deepEqual(parseRange(s), { lo: 3.9, hi: 5.6 }, s);
  assert.deepEqual(parseRange('< 5,0'), { lo: null, hi: 5 });
  assert.deepEqual(parseRange('do 5,0'), { lo: null, hi: 5 });
  assert.deepEqual(parseRange('> 90'), { lo: 90, hi: null });
  assert.equal(outOfRange({ value: 6.1, lo: 3.9, hi: 5.6 }), true);
  assert.equal(outOfRange({ value: 5.1, lo: null, hi: null }), null, 'bez meze ze zprávy se nic neříká');
});

test('pomůcky: plán prevence podle testovacích vektorů z podkladů', () => {
  const plan = (birthDate, sex, today, recs = {}, extra = {}) => preventionPlan({ items: DATA.prevention, today, profile: { birthDate, sex, ...extra }, records: new Map(Object.entries(recs).map(([k, v]) => [k, { code: k, ...v }])) });
  const get = (p, code) => p.find(i => i.code === code);
  // muž, 44 let: TOKS ani koloskopie dnes ne, od 22. 12. ano
  assert.equal(get(plan('1981-12-22', 'M', '2026-12-21'), 'TOKS').status, 'pozdeji');
  assert.equal(get(plan('1981-12-22', 'M', '2026-12-21'), 'TOKS').dueFrom, '2026-12-22');
  assert.notEqual(get(plan('1981-12-22', 'M', '2026-12-22'), 'TOKS').status, 'pozdeji');
  assert.notEqual(get(plan('1981-12-22', 'M', '2026-12-22'), 'KOLO').status, 'pozdeji');
  // muž, 74 let, TOKS 30. 12. 2024: možný od 30. 12. 2026, nárok končí 9. 1. 2027
  const old = get(plan('1952-01-10', 'M', '2026-12-21', { TOKS: { lastDone: '2024-12-30' } }), 'TOKS');
  assert.deepEqual([old.dueFrom, old.eligibleTo, old.status], ['2026-12-30', '2027-01-09', 'blizi-se']);
  // žena 46 let, mamografie 10. 2. 2025 → další od 10. 2. 2027
  assert.equal(get(plan('1980-06-01', 'F', '2026-12-21', { MAMO: { lastDone: '2025-02-10' } }), 'MAMO').dueFrom, '2027-02-10');
  // muž 52 let, PSA 0,8 dne 5. 5. 2024 → další 5. 5. 2028
  assert.equal(get(plan('1974-03-01', 'M', '2026-12-21', { PROSTATA: { confirmed: true, lastDone: '2024-05-05', result: 0.8 } }), 'PROSTATA').dueFrom, '2028-05-05');
  const psa = preventionPlan({ items: DATA.prevention, today: '2026-12-21', profile: { birthDate: '1974-03-01', sex: 'M' }, records: new Map([['PROSTATA', { code: 'PROSTATA', confirmed: true }]]), psa: { date: '2024-05-05', value: 0.8 } });
  assert.equal(get(psa, 'PROSTATA').dueFrom, '2028-05-05', 'PSA z výsledků');
  assert.equal(get(plan('1974-03-01', 'M', '2026-12-21'), 'PROSTATA').status, 'potvrdit', 'dobrovolný program se nezapne sám');
  // plíce: 25 balíčkoroků, dnes ne (52 let), od 1. 1. 2027 ano
  const smoker = { smoking: { state: 'byvaly', packYears: 25 } };
  assert.equal(get(plan('1974-03-01', 'M', '2026-12-21', {}, smoker), 'PLICE'), undefined);
  assert.equal(get(plan('1974-03-01', 'M', '2026-12-21', {}, smoker), 'PLICE27').status, 'pozdeji');
  assert.ok(!['pozdeji', 'netyka', 'potvrdit'].includes(get(plan('1974-03-01', 'M', '2027-01-01', {}, smoker), 'PLICE27').status));
  assert.equal(get(plan('1974-03-01', 'M', '2027-01-01'), 'PLICE27').status, 'potvrdit', 'bez kouření v profilu se musí potvrdit');
  // prohlídka 1. 2. 2025 → připomenout od 1. 1. 2027 (23 měsíců)
  assert.equal(get(plan('1990-01-01', 'M', '2026-12-21', { VPP: { lastDone: '2025-02-01' } }), 'VPP').dueFrom, '2027-01-01');
  // koloskopie v posledních 10 letech vypíná TOKS
  assert.equal(get(plan('1970-01-01', 'M', '2026-12-21', { KOLO: { lastDone: '2022-01-01' } }), 'TOKS').status, 'netyka');
  // bez profilu se nic nepočítá
  assert.ok(preventionPlan({ items: DATA.prevention, today: '2026-12-21', profile: {} }).every(i => i.status === 'nevim'));
  assert.equal(get(plan('1980-06-01', 'M', '2026-12-21'), 'MAMO'), undefined, 'podle pohlaví');
});

test('pomůcky: očkování, zásoba léku, historie dávky, rodné číslo', () => {
  assert.equal(vaccineFamily(DATA.vaccines, { product: 'Encepur', disease: null }), 'KE_ENC');
  assert.equal(vaccineFamily(DATA.vaccines, { product: 'FSME-IMMUN 0,5 ml', disease: null }), 'KE_FSME');
  assert.equal(vaccineFamily(DATA.vaccines, { product: 'Boostrix', disease: null }), 'DTAP');
  const v = vaccinationPlan({ items: DATA.vaccines, today: '2026-12-21', profile: { birthDate: '1980-06-01' }, doses: [{ code: 'TET', date: '2016-05-01' }, { code: 'KE_FSME', date: '2026-10-01', doseNo: 1 }] });
  const tet = v.find(x => x.code === 'TET'), ke = v.find(x => x.code === 'KE_FSME');
  assert.deepEqual([tet.dueFrom, tet.dueBy], ['2026-05-01', '2031-05-01'], 'tetanus po 10 až 15 letech');
  assert.deepEqual([ke.dueFrom, ke.dueBy], ['2026-11-01', '2027-01-01'], 'druhá dávka za 1 až 3 měsíce');
  const none = vaccinationPlan({ items: DATA.vaccines, today: '2026-12-21', profile: { birthDate: '1980-06-01' } });
  assert.equal(none.find(x => x.code === 'TET').status, 'nevim');
  assert.equal(none.find(x => x.code === 'KE_FSME').status, 'info', 'bez zápisu se klíšťová nepřipomíná');

  const med = { schedule: { rano: 1, vecer: 1 }, stock: { count: 30, at: '2026-12-10' } };
  assert.deepEqual(stockState(med, '2026-12-21'), { perDay: 2, left: 8, daysLeft: 4, runOut: '2026-12-25' });
  assert.equal(stockState({ schedule: { text: 'podle potřeby' }, stock: { count: 10, at: '2026-12-10' } }, '2026-12-21'), null);
  const h = withHistory({ dose: '10 mg', schedule: { rano: 1 } }, { dose: '5 mg', schedule: { rano: 1 }, history: [] }, '2026-12-21');
  assert.deepEqual(h.history, [{ date: '2026-12-21', dose: '5 mg', schedule: { rano: 1 }, note: null }]);

  assert.equal(birthNumberIn({ note: 'RČ 736028/5163' }), 'note');
  assert.equal(birthNumberIn({ contacts: [{ phone: '+420 777 123 456' }] }), null);
  assert.equal(birthNumberIn({ note: '777123456' }), null);
});

test('import péče: kódování, rozpoznání hlavičky, sloučení dne a zařízení, kapitace a opravy', () => {
  const text = decodeText(cp1250(FIX('pece.csv').toString('utf8')));
  assert.match(text, /Poskytovatel;Odbornost;Kód výkonu/);
  const rows = parseCsv(text, detectDelimiter(text));
  const r = careFromTable(rows, { insurer: '111', preventionCodes: new Map([['01022', 'VPP'], ['00901', 'ZUB'], ['63050', 'GYN'], ['09127', 'EKG']]) });
  assert.equal(r.mapping.headerRow, 3);
  assert.deepEqual(r.groups.map(g => [g.date, g.provider, g.procedures.length]), [
    ['2026-11-03', 'Ordinace Příklad s.r.o.', 3],
    ['2026-09-15', 'Zubní ordinace Ukázka', 2],
    ['2026-06-20', 'Laboratoř Vymyšlená', 1],
    ['2025-02-02', 'Gynekologie Ukázková', 1],
  ]);
  assert.deepEqual(r.skipped, { bezData: 0, zvlastni: 1, opravy: 1, duplicity: 0 });
  assert.deepEqual(r.groups[0].prevention, ['VPP', 'EKG']);
  assert.equal(r.groups[2].type, 'vysetreni');
  assert.equal(JSON.stringify(r).includes('0000000000'), false, 'číslo pojištěnce se do návrhu nedostane');
  assert.equal(JSON.stringify(r).includes('Jan Příklad'), false);
});

test('profil: uložení, rodné číslo se neukládá, souběžná změna', async t => {
  const app = await ready(t);
  const empty = ok(await app.get('/api/zdravi/profil'));
  assert.equal(empty.rev, null);
  const saved = ok(await app.put('/api/zdravi/profil', { rev: null, name: 'Jan Příklad', birthDate: '1952-01-10', sex: 'M', allergies: [{ name: 'Penicilin', reaction: 'vyrážka', severity: 'stredni' }], contacts: [{ name: 'Eva Příkladová', relation: 'manželka', phone: '+420 777 000 000' }] }));
  assert.equal(saved.age, 74);
  const bad = await app.put('/api/zdravi/profil', { rev: saved.rev, emergencyNote: 'rodné číslo 736028/5163' });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.code, 'BIRTH_NUMBER');
  assert.equal(bad.json.field, 'emergencyNote');
  assert.equal((await app.put('/api/zdravi/profil', { rev: saved.rev - 1, wishes: 'x' })).status, 409);
  assert.equal((await app.put('/api/zdravi/profil', { rev: saved.rev, neznamePole: 1 })).status, 422);
  const merged = ok(await app.put('/api/zdravi/profil', { rev: saved.rev, bloodType: 'A+', age: 74 }));
  assert.equal(merged.name, 'Jan Příklad', 'částečná změna nesmaže ostatní');
  assert.equal(merged.bloodType, 'A+');
  assert.equal(JSON.stringify(ok(await app.get('/api/zdravi/profil'))).includes('736028'), false);
});

test('léky: zásoba, Dnes, neutrální termín, historie dávky, doplnění a koš', async t => {
  const terms = new Map();
  const app = await ready(t, { modules: [fakeTerminy(terms)] });
  const med = ok(await app.post('/api/zdravi/leky', { name: 'Lék Ukázka 5 mg', dose: '5 mg', schedule: { rano: 1, vecer: 1 }, stock: { count: 10, at: null }, since: '2026-01-01' }));
  assert.equal(med.stock.at, '2026-12-21');
  assert.deepEqual(med.history, []);
  const listed = ok(await app.get('/api/zdravi/leky'))[0];
  assert.deepEqual(listed.stockState, { perDay: 2, left: 10, daysLeft: 5, runOut: '2026-12-26' });
  assert.equal(listed.scheduleText, '1-0-1-0');

  const dnes = ok(await app.get('/api/dnes'));
  const item = dnes.items.find(i => i.id === `zdravi-lek-${med.id}`);
  assert.equal(item.kind, 'lek');
  assert.match(item.title, /Lék Ukázka/);
  assert.match(item.sub, /5 dní, do 26\. 12\. 2026 · objednejte recept/);
  assert.equal(item.urgency, 2);

  await app.ctx.api.zdravi.syncDeadlines();
  const term = terms.get(`lek:${med.id}`);
  assert.deepEqual({ ...term, link: undefined }, { sourceKey: `lek:${med.id}`, title: 'Doplnit zásobu léku', neutral: 'Připomínka z části Moje', date: '2026-12-26', kind: 'zdravi', leadDays: [7, 2], link: undefined });
  assert.equal(JSON.stringify([...terms.values()]).includes('Ukázka'), false, 'název léku nesmí do části ops');

  const changed = ok(await app.put(`/api/zdravi/leky/${med.id}`, { rev: med.rev, dose: '10 mg' }));
  assert.equal(changed.name, 'Lék Ukázka 5 mg');
  assert.deepEqual(changed.history.map(h => [h.date, h.dose]), [['2026-12-21', '5 mg']]);
  const forged = ok(await app.put(`/api/zdravi/leky/${med.id}`, { rev: changed.rev, history: [] }));
  assert.equal(forged.history.length, 1, 'historii spravuje server');

  const filled = ok(await app.post(`/api/zdravi/leky/${med.id}/zasoba`, { add: 30 }));
  assert.equal(filled.stockState.left, 40);
  assert.equal(filled.stockState.runOut, '2027-01-10');
  assert.equal((await app.post(`/api/zdravi/leky/${med.id}/zasoba`, {})).status, 422);
  assert.equal((await app.post(`/api/zdravi/leky/${med.id}/zasoba`, { add: -1 })).status, 422);
  assert.equal(ok(await app.get('/api/dnes')).items.some(i => i.id === `zdravi-lek-${med.id}`), false, 'se zásobou na 20 dní z Dnes zmizí');

  ok(await app.del(`/api/zdravi/leky/${med.id}`));
  await app.ctx.api.zdravi.syncDeadlines();
  assert.equal(terms.has(`lek:${med.id}`), false, 'smazaný lék nemá termín');
  ok(await app.post(`/api/zdravi/leky/${med.id}/obnovit`));
  ok(await app.del(`/api/zdravi/leky/${med.id}`));
  assert.equal((await app.del(`/api/zdravi/leky/${med.id}/natrvalo`)).json.code, 'SUDO');
  assert.equal(app.logs.join('\n').includes('Ukázka'), false);
});

test('výsledky: graf jen ze stejné jednotky, meze ze zprávy, orientační jen s označením', async t => {
  const app = await ready(t);
  ok(await app.put('/api/zdravi/profil', { rev: null, birthDate: '1980-06-01', sex: 'F' }));
  const a = ok(await app.post('/api/zdravi/nalezy', { date: '2025-03-01', name: 'Glukóza', value: 100, unit: 'mg/dl', refText: '70 - 100' }));
  assert.equal(a.code, 'GLC');
  assert.deepEqual([a.lo, a.hi], [70, 100]);
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-11-03', name: 'S_Glukóza', value: 6.1, unit: 'mmol/l', lo: 3.9, hi: 5.6, flag: 'H' }));
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-11-03', name: 'HbA1c', value: 6.5, unit: '%' }));
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-11-03', name: 'Hemoglobin', value: null, valueText: '<0,5', unit: 'g/l' }));
  const list = ok(await app.get('/api/zdravi/vysledky')).items;
  const glc = list.find(i => i.key === 'GLC');
  assert.equal(glc.count, 2);
  assert.equal(glc.last.out, true);
  assert.equal(glc.outCount, 1);
  const detail = ok(await app.get('/api/zdravi/vysledky/GLC'));
  assert.equal(detail.chart.unit, 'mmol/l');
  assert.deepEqual(detail.chart.points.map(([d, v]) => [d, Math.round(v * 100) / 100]), [['2025-03-01', 5.55], ['2026-11-03', 6.1]]);
  assert.deepEqual(detail.chart.ref, { lo: 3.9, hi: 5.6, kind: 'zprava', date: '2026-11-03' });
  assert.equal(detail.chart.converted, true);
  assert.equal(detail.rows[1].converted.unit, 'mmol/l');
  const hba = ok(await app.get('/api/zdravi/vysledky/HBA1C'));
  assert.equal(hba.chart.unit, '%', 'nepřevedené procento jako vlastní řada');
  assert.equal(hba.chart.ref, null, 'orientační mez v mmol/mol se k procentům nepřidá');
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-06-01', name: 'Cholesterol', value: 5.4, unit: 'mmol/l' }));
  const chol = ok(await app.get('/api/zdravi/vysledky/CHOL'));
  assert.equal(chol.chart.ref.kind, 'orientacni');
  assert.equal(ok(await app.get('/api/zdravi/vysledky')).items.find(i => i.key === 'CHOL').last.out, null, 'orientační mez nehodnotí');
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-06-01', name: 'Vymyšlený marker (%)', value: 12, unit: '%' }));
  const own = ok(await app.get('/api/zdravi/vysledky')).items.find(i => i.name.startsWith('Vymyšlený'));
  assert.match(own.key, /^n-[a-z0-9-]+$/);
  ok(await app.get(`/api/zdravi/vysledky/${own.key}`));
  assert.equal((await app.get('/api/zdravi/vysledky/neexistuje')).status, 404);
  assert.equal((await app.post('/api/zdravi/nalezy', { date: '2026-06-01', name: 'x', value: 'abc' })).status, 422);
});

test('prevence: plán, ruční zápis, potvrzení podmínky, termíny jen s neutrálním textem', async t => {
  const terms = new Map();
  const app = await ready(t, { modules: [fakeTerminy(terms)] });
  const none = ok(await app.get('/api/zdravi/prevence'));
  assert.equal(none.needsProfile, true);
  assert.equal(none.rulesVersion, '2026-12-21');
  assert.equal(none.stale, false);
  ok(await app.put('/api/zdravi/profil', { rev: null, birthDate: '1952-01-10', sex: 'M' }));
  ok(await app.put('/api/zdravi/prevence/TOKS', { lastDone: '2024-12-30' }));
  const plan = ok(await app.get('/api/zdravi/prevence'));
  const toks = plan.items.find(i => i.code === 'TOKS');
  assert.deepEqual([toks.status, toks.dueFrom, toks.eligibleTo, toks.lastSource], ['blizi-se', '2026-12-30', '2027-01-09', 'rucne']);
  assert.equal(plan.items.some(i => i.code === 'MAMO'), false);
  assert.ok(plan.sources.V70.startsWith('https://'));
  assert.equal((await app.put('/api/zdravi/prevence/NEZNAMY', { lastDone: '2024-01-01' })).status, 404);
  assert.equal((await app.put('/api/zdravi/prevence/TOKS', { lastDone: '2027-05-01' })).status, 422, 'budoucí datum');
  assert.equal((await app.put('/api/zdravi/prevence/TOKS', { lastDone: '2024-01-01', x: 1 })).status, 422);

  await app.ctx.api.zdravi.syncDeadlines();
  assert.deepEqual(terms.get('prevence:TOKS'), { sourceKey: 'prevence:TOKS', title: 'Preventivní prohlídka', neutral: 'Připomínka z části Moje', date: '2027-01-09', from: '2026-12-30', kind: 'zdravi', leadDays: [10, 7], link: '#/zdravi/prevence' }, 'termín je konec období (tady konec nároku), připomíná se od jeho začátku');
  assert.equal(terms.has('prevence:PROSTATA'), false, 'nepotvrzený program nemá termín');
  assert.equal([...terms.keys()].filter(k => k.startsWith('prevence:')).every(k => !['prevence:LIPIDY', 'prevence:KO', 'prevence:EKG'].includes(k)), true, 'součásti prohlídky nemají vlastní termín');

  ok(await app.put('/api/zdravi/prevence/TOKS', { disabled: true }));
  await app.ctx.api.zdravi.syncDeadlines();
  assert.equal(terms.has('prevence:TOKS'), false);
  assert.equal(ok(await app.get('/api/zdravi/prevence')).items.find(i => i.code === 'TOKS').status, 'netyka');

  // vypnutí připomínek v nastavení uklidí všechny termíny zdraví
  ok(await app.put('/api/zdravi/prevence/ZUB', { lastDone: '2026-03-01' }));
  await app.ctx.api.zdravi.syncDeadlines();
  assert.ok(terms.has('prevence:ZUB'));
  ok(await app.put('/api/nastaveni', { zdravi: { terminy: false } }));
  await app.ctx.api.zdravi.syncDeadlines();
  assert.equal([...terms.keys()].length, 0);
  assert.equal(ok(await app.get('/api/zdravi/prehled')).settings.terminy, false);
});

test('zpráva z dokumentu: událost, výsledky, léky, propojení a kontrola; opakované potvrzení nezdvojí', async t => {
  const terms = new Map(), links = [];
  const app = await ready(t, { modules: [fakeTerminy(terms), fakeDocs(links)] });
  // čerstvá zpráva (do 30 dní): chybějící léky se zapíšou jako užívané; starší zprávu hlídá zdravi-revize.test.js
  const doc = await app.ctx.col('documents').put({ title: 'Zpráva z interny', kind: 'zdravotni', date: '2026-12-10', issuer: 'Poliklinika Ukázka', state: 'potvrzeno' });
  const health = {
    visitDate: '2026-12-10', doctor: 'MUDr. Jana Ukázková', facility: 'Poliklinika Ukázka', specialty: 'interna',
    diagnoses: [{ code: 'R73.0', name: 'Abnormální výsledek glukózového testu' }],
    meds: [{ name: 'Lék Příklad', dose: '500 mg', schedule: '1-0-1' }],
    labs: [{ name: 'Glukóza', value: '6,1', unit: 'mmol/l', lo: 3.9, hi: 5.6, refText: '3,9 - 5,6', flag: 'H' }, { name: 'Cholesterol', value: 5.2, unit: 'mmol/l', refText: '2,9–5,0' }],
    recommendations: ['Kontrola glukózy za 3 měsíce'], followUp: { date: '2027-02-03', text: 'kontrola glukózy' },
  };
  const r = await app.ctx.api.zdravi.applyReport(doc.id, { health });
  assert.deepEqual(r, { eventId: `doc-${doc.id}`, labs: 2, meds: 1, followUp: true });
  const ev = ok(await app.get(`/api/zdravi/udalosti/doc-${doc.id}`));
  assert.equal(ev.type, 'navsteva');
  assert.deepEqual(ev.docIds, [doc.id]);
  assert.match(ev.text, /Doporučení:\n– Kontrola glukózy/);
  assert.deepEqual(links, [[doc.id, { col: 'healthEvents', id: `doc-${doc.id}` }]]);
  const labs = ok(await app.get('/api/zdravi/nalezy'));
  assert.deepEqual(labs.map(l => [l.code, l.value, l.lo, l.hi, l.flag]).sort(), [['CHOL', 5.2, 2.9, 5, null], ['GLC', 6.1, 3.9, 5.6, 'H']]);
  assert.equal(ok(await app.get('/api/zdravi/leky'))[0].source.ref, doc.id);
  await app.ctx.api.zdravi.syncDeadlines();
  assert.equal(terms.get(`kontrola:doc-${doc.id}`).title, 'Kontrola u lékaře');
  assert.equal(JSON.stringify([...terms.values()]).match(/glukóz|Ukázková|interna/i), null);

  // opakované potvrzení s jedním výsledkem: nic se nezdvojí, chybějící výsledek se přesune do koše
  await app.ctx.api.zdravi.applyReport(doc.id, { health: { ...health, labs: health.labs.slice(0, 1) } });
  assert.equal(ok(await app.get('/api/zdravi/nalezy')).length, 1);
  assert.equal(ok(await app.get('/api/zdravi/leky')).length, 1);
  assert.equal(ok(await app.get('/api/zdravi/udalosti')).length, 1);
  await assert.rejects(app.ctx.api.zdravi.applyReport('../x', {}), TypeError);

  // tvar, jaký posílá modul dokumenty: údaje zprávy rozbalené nahoře spolu s datem, názvem a vydavatelem dokumentu
  const flat = await app.ctx.col('documents').put({ title: 'Výsledky z odběru', kind: 'zdravotni', date: '2026-10-10', issuer: 'Laboratoř Ukázka', state: 'potvrzeno' });
  const r2 = await app.ctx.api.zdravi.applyReport(flat.id, { date: '2026-10-10', title: 'Výsledky z odběru', issuer: 'Laboratoř Ukázka', labs: [{ name: 'TSH', value: '2,1', unit: 'mU/l', refText: '0,27–4,2' }] });
  const ev2 = ok(await app.get(`/api/zdravi/udalosti/${r2.eventId}`));
  assert.deepEqual([ev2.date, ev2.title, ev2.facility, ev2.type], ['2026-10-10', 'Výsledky z odběru', 'Laboratoř Ukázka', 'vysetreni']);
  const tsh = ok(await app.get('/api/zdravi/nalezy')).find(l => l.docId === flat.id);
  assert.deepEqual([tsh.code, tsh.value, tsh.lo, tsh.hi, tsh.lab], ['TSH', 2.1, 0.27, 4.2, 'Laboratoř Ukázka']);

  const osa = ok(await app.get('/api/zdravi/osa'));
  assert.equal(osa.documents, true);
  assert.deepEqual(osa.items.map(i => i.kind).sort(), ['lek', 'nalez', 'nalez', 'udalost', 'udalost'], 'propojený dokument se neopakuje');
  await app.ctx.col('documents').put({ title: 'Očkovací průkaz', kind: 'zdravotni', date: '2026-01-05', issuer: null, state: 'potvrzeno' });
  await app.ctx.col('documents').put({ title: 'Faktura', kind: 'faktura', date: '2026-01-05', issuer: null, state: 'potvrzeno' });
  assert.deepEqual(ok(await app.get('/api/zdravi/osa')).items.filter(i => i.kind === 'dokument').map(i => i.title), ['Očkovací průkaz']);
});

test('import péče: CSV ve Windows-1250, potvrzení vybraných skupin, bez zdvojení, ruční přiřazení sloupců, FHIR', async t => {
  const app = await ready(t);
  ok(await app.put('/api/zdravi/profil', { rev: null, birthDate: '1980-06-01', sex: 'F' }));
  const up = ok(await app.upload(cp1250(FIX('pece.csv').toString('utf8')), { name: 'prehled.csv' }));
  const imp = ok(await app.post('/api/zdravi/import', { blobId: up.blobId, insurer: '111', fileName: 'prehled.csv' }));
  assert.equal(imp.state, 'navrh');
  assert.equal(imp.groups.length, 4);
  assert.equal(JSON.stringify(imp).includes('0000000000'), false);
  assert.equal(ok(await app.get('/api/dnes')).items.find(i => i.id === `zdravi-import-${imp.id}`).kind, 'navrh');

  const pick = imp.groups.filter(g => g.date !== '2025-02-02').map(g => g.id);
  assert.deepEqual(ok(await app.post(`/api/zdravi/import/${imp.id}/potvrdit`, { groups: pick })), { events: 3, vaccinations: 0, labs: 0, cancelled: 0 });
  assert.equal((await app.post(`/api/zdravi/import/${imp.id}/potvrdit`, { groups: pick })).status, 409);
  const events = ok(await app.get('/api/zdravi/udalosti'));
  assert.equal(events.length, 3);
  assert.ok(events.every(e => e.source.type === 'pojistovna' && e.source.keys.length));
  const prev = ok(await app.get('/api/zdravi/prevence'));
  assert.deepEqual(['VPP', 'ZUB'].map(c => [prev.items.find(i => i.code === c).lastDone, prev.items.find(i => i.code === c).lastSource]), [['2026-11-03', 'pojistovna'], ['2026-09-15', 'pojistovna']]);

  // stejný soubor podruhé: potvrzené skupiny jsou označené, gynekologie zůstává k potvrzení
  const up2 = ok(await app.upload(cp1250(FIX('pece.csv').toString('utf8')), { name: 'prehled.csv' }));
  const again = ok(await app.post('/api/zdravi/import', { blobId: up2.blobId, insurer: '111' }));
  assert.deepEqual(again.groups.map(g => g.already), [true, true, true, false]);
  assert.equal(again.skipped.duplicity, 3);
  assert.deepEqual(ok(await app.post(`/api/zdravi/import/${again.id}/potvrdit`, { groups: again.groups.map(g => g.id) })), { events: 1, vaccinations: 0, labs: 0, cancelled: 0 });
  assert.equal(ok(await app.get('/api/zdravi/udalosti')).length, 4);

  // soubor bez hlavičky: 422 s ukázkou, pak ruční přiřazení
  const up3 = ok(await app.upload(FIX('bez-hlavicky.csv'), { name: 'x.csv' }));
  const need = await app.post('/api/zdravi/import', { blobId: up3.blobId });
  assert.equal(need.status, 422);
  assert.equal(need.json.code, 'MAPPING');
  assert.equal(need.json.preview.length, 2);
  const mapped = ok(await app.post('/api/zdravi/import', { blobId: up3.blobId, mapping: { headerRow: -1, date: 0, provider: 1, code: 2, count: 3 } }));
  assert.equal(mapped.groups.length, 2);
  ok(await app.post(`/api/zdravi/import/${mapped.id}/zahodit`));
  assert.equal(ok(await app.get(`/api/zdravi/import/${mapped.id}`)).state, 'zahozeno');
  assert.equal(ok(await app.get('/api/zdravi/import')).items.length, 3);

  const pdf = ok(await app.upload(Buffer.from('%PDF-1.7\nvymyšlené'), { name: 'a.pdf' }));
  assert.equal((await app.post('/api/zdravi/import', { blobId: pdf.blobId })).json.code, 'PDF');
  assert.equal((await app.post('/api/zdravi/import', { blobId: '0'.repeat(32) })).status, 404);
  assert.equal((await app.post('/api/zdravi/import', { blobId: up3.blobId, mapping: { date: 99 } })).status, 422);

  const fh = ok(await app.upload(FIX('balicek.fhir.json'), { name: 'balicek.json' }));
  const f = ok(await app.post('/api/zdravi/import', { blobId: fh.blobId }));
  assert.deepEqual(f.groups.map(g => g.kind).sort(), ['nalez', 'ockovani', 'udalost']);
  assert.deepEqual(ok(await app.post(`/api/zdravi/import/${f.id}/potvrdit`, { groups: f.groups.map(g => g.id) })), { events: 1, vaccinations: 1, labs: 1, cancelled: 0 });
  const vac = ok(await app.get('/api/zdravi/ockovani'))[0];
  assert.deepEqual([vac.code, vac.product, vac.batch, vac.doseNo], ['KE_ENC', 'Encepur pro dospělé', 'TEST123', 1]);
  const lab = ok(await app.get('/api/zdravi/nalezy'))[0];
  assert.deepEqual([lab.code, lab.value, lab.lo, lab.hi], ['GLC', 5.4, 3.9, 5.6]);
});

test('k lékaři: podklad bez AI, otázky od AI jako návrh, převzetí do podkladu', async t => {
  const calls = [];
  const app = await ready(t, { modules: [fakeAi(calls)] });
  ok(await app.put('/api/zdravi/profil', { rev: null, name: 'Jan Příklad', birthDate: '1980-06-01', sex: 'M', allergies: [{ name: 'Penicilin', reaction: null, severity: null }] }));
  ok(await app.post('/api/zdravi/udalosti', { date: '2026-10-01', type: 'navsteva', title: 'Kontrola', specialty: 'neurologie' }));
  ok(await app.post('/api/zdravi/denik', { date: '2026-11-02', mood: 2, pain: 6, symptoms: [{ name: 'Bolest hlavy', severity: 2 }], note: 'horší ráno' }));
  ok(await app.post('/api/zdravi/denik', { date: '2026-11-05', mood: 3, pain: 4, symptoms: [{ name: 'Bolest hlavy', severity: 3 }, { name: 'Únava', severity: 1 }] }));
  ok(await app.post('/api/zdravi/denik', { date: '2026-09-01', pain: 9, symptoms: [{ name: 'Starší příznak', severity: 3 }] }));
  const prep = ok(await app.post('/api/zdravi/k-lekari', { date: '2026-12-22', doctor: 'MUDr. Ukázka', specialty: 'Neurologie', reason: 'Bolesti hlavy' }));
  assert.equal(prep.ai, null);
  assert.deepEqual(prep.include, { meds: true, allergies: true, diagnoses: true, labs: true, diary: true, timeline: true });
  const sheet = ok(await app.get(`/api/zdravi/k-lekari/${prep.id}/podklad`));
  assert.equal(sheet.person.name, 'Jan Příklad');
  assert.equal(sheet.summary.diary.since, '2026-10-01', 'deník od poslední návštěvy stejné odbornosti');
  assert.deepEqual(sheet.summary.diary.symptoms, [{ name: 'Bolest hlavy', days: 2, maxSeverity: 3 }, { name: 'Únava', days: 1, maxSeverity: 1 }]);
  assert.deepEqual(sheet.summary.diary.pain, { max: 6, avg: 5, days: 2 });
  assert.equal(ok(await app.get('/api/dnes')).items.find(i => i.id === `zdravi-k-lekari-${prep.id}`).title, 'Zítra k lékaři');

  const done = ok(await app.post(`/api/zdravi/k-lekari/${prep.id}/ai`));
  assert.deepEqual([...calls], [prep.id]);
  assert.equal(calls.summaries[0].prep.reason, 'Bolesti hlavy');
  assert.equal(done.ai.status, 'hotovo');
  assert.deepEqual(done.questions, [], 'návrh AI se do podkladu nezapíše sám');
  const forged = ok(await app.put(`/api/zdravi/k-lekari/${prep.id}`, { rev: done.rev, ai: null, note: 'poznámka' }));
  assert.equal(forged.ai.status, 'hotovo', 'pole ai spravuje modul ai');
  const taken = ok(await app.post(`/api/zdravi/k-lekari/${prep.id}/prevzit`, { questions: ['Mám pokračovat v užívání léku?', 'mám pokračovat v užívání léku?'], timeline: [{ date: '2026-11-03', text: 'Bolest hlavy začala' }] }));
  assert.deepEqual(taken.questions, ['Mám pokračovat v užívání léku?']);
  assert.equal(taken.timeline.length, 1);
  assert.equal((await app.post(`/api/zdravi/k-lekari/${prep.id}/prevzit`, { questions: [''] })).status, 422);
});

test('k lékaři bez AI modulu a s vypnutým AI: srozumitelná chyba, ne pád', async t => {
  const app = await ready(t);
  const prep = ok(await app.post('/api/zdravi/k-lekari', { reason: 'Kontrola' }));
  const r = await app.post(`/api/zdravi/k-lekari/${prep.id}/ai`);
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'AI_OFF');
  const p = ok(await app.get('/api/zdravi/prehled'));
  assert.deepEqual(p.services, { ai: false, aiModule: false, terminy: false, dokumenty: false });
  assert.deepEqual(Object.keys(app.ctx.api.zdravi), ['applyReport', 'summary', 'addDiary'], 'rozhraní přesně podle tabulky');
  assert.deepEqual(await app.ctx.api.zdravi.syncDeadlines(), undefined);
  assert.equal((await app.post('/api/zdravi/k-lekari', {})).status, 422, 'důvod návštěvy je povinný');

  const off = await createTestApp({ modules: [fakeAi([], { enabled: false }), zdravi] });
  t.after(off.close);
  await off.setup();
  const p2 = ok(await off.post('/api/zdravi/k-lekari', { reason: 'Kontrola' }));
  assert.equal((await off.post(`/api/zdravi/k-lekari/${p2.id}/ai`)).json.code, 'AI_OFF');
});

test('deník, lékárnička, očkování a přehled; hledání jen v otevřené části', async t => {
  const app = await ready(t);
  const d = ok(await app.post('/api/zdravi/denik', { mood: 4, energy: 3, pain: 0, symptoms: [{ name: 'Rýma', severity: 1 }], tags: ['nachlazení'] }));
  assert.equal(d.date, '2026-12-21');
  assert.match(d.at, /^2026-12-21T09:00:00\.000Z$/);
  assert.equal((await app.post('/api/zdravi/denik', { mood: 6 })).status, 422);
  ok(await app.post('/api/zdravi/lekarnicka', { name: 'Paralen Ukázka', count: 10, unit: 'tbl', expires: '2026-10-01' }));
  ok(await app.post('/api/zdravi/lekarnicka', { name: 'Obvaz', expires: '2027-01-10' }));
  const v = ok(await app.post('/api/zdravi/ockovani', { date: '2025-04-01', disease: 'Klíšťová encefalitida', product: 'FSME-IMMUN', doseNo: 1 }));
  assert.equal(v.code, 'KE_FSME');
  assert.equal((await app.post('/api/zdravi/ockovani', { date: '2025-04-01', disease: 'Tetanus' })).status, 422, 'název vakcíny je povinný');
  const dnes = ok(await app.get('/api/dnes'));
  assert.equal(dnes.items.find(i => i.id === 'zdravi-lekarnicka').sub, '1 položka po datu použitelnosti');
  const p = ok(await app.get('/api/zdravi/prehled'));
  assert.deepEqual([p.cabinet.expired, p.cabinet.soon, p.diary.count], [1, 1, 1]);
  assert.deepEqual(p.profile.missing, ['datum narození', 'pohlaví', 'alergie', 'kontakt pro případ nouze']);
  assert.equal(ok(await app.get('/api/zdravi/pocet')).n, 1);

  await app.ctx.search('rýma');
  const found = ok(await app.get('/api/hledat?q=paralen')).items;
  assert.equal(found[0].link, '#/zdravi/leky/lekarnicka');
  assert.equal(ok(await app.get('/api/hledat?q=nachlazeni')).items[0].link, `#/zdravi/denik/${d.id}`);

  // zamčená část: trasy 423, Dnes ji počítá jako zamčenou, hledání nic nevrátí
  app.ctx.vault.close('private');
  assert.equal((await app.get('/api/zdravi/prehled')).status, 423);
  assert.equal((await app.get('/api/zdravi/profil')).status, 423);
  assert.equal((await app.post('/api/zdravi/denik', { mood: 3 })).status, 423);
  const locked = await app.get('/api/dnes');
  if (locked.status === 200) {
    assert.ok(locked.json.locked >= 1);
    assert.equal(locked.json.items.some(i => String(i.id).startsWith('zdravi')), false);
  }
  assert.deepEqual(await app.ctx.search('paralen'), []);
  await assert.rejects(async () => app.ctx.api.zdravi.summary(), e => e.code === 'LOCKED');
});

test('zamčená část: zpráva z dokumentu a termíny počkají, nic nespadne', async t => {
  const terms = new Map();
  const clock = fakeClock();
  const app = await ready(t, { modules: [fakeTerminy(terms)], clock });
  ok(await app.post('/api/zdravi/leky', { name: 'Lék Zámek', schedule: { rano: 1 }, stock: { count: 3 } }));
  app.ctx.vault.close('private');
  await assert.rejects(app.ctx.api.zdravi.applyReport('docZamek1', { visitDate: '2026-12-20', labs: [{ name: 'Glukóza', value: 6.1, unit: 'mmol/l' }], meds: [{ name: 'Lék Zámek 2' }] }), e => e.code === 'LOCKED');
  assert.deepEqual(await app.ctx.api.zdravi.syncDeadlines(), undefined);
  assert.equal(terms.size, 0);
  assert.equal(app.logs.join('\n').includes('Zámek'), false);
  // po odemčení: zpráva se nezapsala napůl, termín léku dorazí
  ok(await app.unlock());
  assert.equal((await app.get('/api/zdravi/udalosti/doc-docZamek1')).status, 404);
  assert.deepEqual(ok(await app.get('/api/zdravi/nalezy')), []);
  assert.deepEqual(ok(await app.get('/api/zdravi/leky')).map(m => m.name), ['Lék Zámek']);
  await app.ctx.api.zdravi.syncDeadlines();
  assert.equal([...terms.keys()].filter(k => k.startsWith('lek:')).length, 1);
});

test('hledání: naměřená hodnota má desetinnou čárku; telefon lékaře s poznámkou dostane srozumitelnou hlášku', async t => {
  const app = await ready(t);
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-11-02', name: 'Glukóza', value: 5.4, unit: 'mmol/l' }));
  ok(await app.post('/api/zdravi/nalezy', { date: '2026-11-02', name: 'Leukocyty', value: 7, unit: '10^9/l' }));
  const title = async q => ok(await app.get(`/api/hledat?q=${q}`)).items.map(i => i.title);
  await app.ctx.search('glukoza');
  assert.deepEqual(await title('glukoza'), ['Glukóza 5,4 mmol/l']);
  assert.deepEqual(await title('leukocyty'), ['Leukocyty 7 10^9/l']);
  const bad = await app.put('/api/zdravi/profil', { gp: { name: 'MUDr. Ukázka', phone: '123 456 789 sestra' } });
  assert.deepEqual([bad.status, bad.json.field], [422, 'gp.phone']);
  assert.match(bad.json.error, /Telefon smí mít jen číslice/);
  assert.doesNotMatch(bad.text, /sestra/);
});
