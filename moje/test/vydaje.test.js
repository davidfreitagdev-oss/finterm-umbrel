// Modul Výdaje přes HTTP: import s náhledem a kontrolou zůstatků, opakovaný a překrývající se import, neznámé CSV,
// PDF jen přes AI, cizí měna s kurzem ČNB, AI kategorie jen z názvů, hlídač zdražení, převody, zamčení a hranice ops.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import ucty from '../../finterm-terminal/hooks/moje/lib/mod/ucty.js';
import { createTestApp, fakeFetch } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bank');
const read = f => fs.readFileSync(path.join(DIR, f));
const CNB = '05.06.2026 #108\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|24,330\nUSA|dolar|1|USD|22,100\n';
const until = async (fn, what, ms = 5000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`nedočkal jsem se: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
};

/** Náhrada cizích modulů (ai, dokumenty) v ctx.api; stav pro kontrolu volání. */
function fakes(state) {
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.collection('documents', { comp: 'private', schema: { type: 'object', properties: { title: { type: ['string', 'null'] }, kind: { type: ['string', 'null'] }, ai: { type: ['object', 'null'], additionalProperties: true } } } });
      ctx.api.dokumenty = { add: async ({ buffer, name, kind }) => { const r = await ctx.col('documents').put({ title: name, kind, ai: null }); state.added.push({ kind, size: buffer.length }); return { id: r.id, duplicate: false }; } };
      ctx.api.ai = {
        enabled: () => state.ai,
        readDocument: async id => { state.read.push(id); return { ok: true }; },
        categorize: async list => { state.categorize.push(list); return { queued: 1 }; },
      };
    },
  };
}

async function app(t, { ai = false, fetchImpl } = {}) {
  const state = { ai, added: [], read: [], categorize: [], notes: [] };
  const a = await createTestApp({ modules: [fakes(state), vydaje, ucty], fetchImpl });
  t.after(a.close);
  await a.setup();
  const real = a.ctx.notify;
  a.ctx.notify = Object.assign(async (kind, o) => { state.notes.push({ kind, ...o }); return state.reply ?? { sent: true, reason: null, status: 'sent', results: [] }; }, { stop: () => real.stop(), quiet: () => false });
  a.state = state;
  a.importFile = (buf, name = 'vypis.csv') => a.request('POST', '/api/vydaje/import?comp=private', { body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } });
  a.importAndSave = async (file, assign = [{ index: 0 }], extra = {}) => {
    const p = await a.importFile(Buffer.isBuffer(file) ? file : read(file), Buffer.isBuffer(file) ? 'vypis.csv' : file);
    assert.equal(p.status, 200, p.text);
    const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: assign, ...extra });
    assert.equal(s.status, 200, s.text);
    return { preview: p.json, saved: s.json };
  };
  a.txns = async (q = '') => (await a.get(`/api/vydaje/pohyby${q}`)).json.items;
  return a;
}

test('import výpisu Fio: náhled, uložení, vlastní účet z hlavičky a opakovaný import nic nezdvojí', async t => {
  const a = await app(t);
  const p = await a.importFile(read('fio-vypis.csv'), 'Vypis_6.csv');
  assert.equal(p.status, 200, p.text);
  const st = p.json.statements[0];
  assert.equal(p.json.type, 'statements');
  assert.equal(st.bankName, 'Fio banka');
  assert.deepEqual(st.counts, { total: 10, fresh: 10, known: 0, possibleDup: 0, skipped: 0 });
  assert.equal(st.check.balance, true);
  assert.equal(st.account, '2900000001/2010');
  assert.equal(st.suggestedAccountId, null);
  const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'Fio běžný' } }] });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.json.added, 10);
  const accounts = (await a.get('/api/vydaje/ucty-vlastni')).json;
  assert.equal(accounts.length, 1);
  assert.deepEqual([accounts[0].name, accounts[0].number, accounts[0].currency, accounts[0].own, accounts[0].count], ['Fio běžný', '2900000001/2010', 'CZK', true, 10]);
  assert.deepEqual(accounts[0].coverage, [{ from: '2026-06-01', to: '2026-06-30' }]);
  assert.deepEqual(accounts[0].lastBalance, { date: '2026-06-30', amount: 33213.79 });
  const txns = await a.txns();
  const by = name => txns.find(x => (x.merchant ?? x.counterName) === name);
  assert.deepEqual([by('BILLA 123').category, by('BILLA 123').amount, by('BILLA 123').date, by('BILLA 123').booked], ['potraviny', -245.5, '2026-06-01', '2026-06-03']);
  assert.equal(by('SPOTIFY AB').category, 'predplatne');
  assert.deepEqual([by('SPOTIFY AB').origAmount, by('SPOTIFY AB').origCurrency, by('SPOTIFY AB').czk], [9.99, 'EUR', -251.2]);
  assert.equal(by('ALZA.CZ').category, 'nakupy');
  assert.equal(by('ALZA.CZ').amount, 1500);

  // stejný soubor znovu: všechno už známé, nic nepřibude
  const again = await a.importFile(read('fio-vypis.csv'));
  assert.deepEqual(again.json.statements[0].counts, { total: 10, fresh: 0, known: 10, possibleDup: 0, skipped: 0 });
  assert.equal(again.json.statements[0].suggestedAccountId, accounts[0].id);
  assert.ok(again.json.sameFile, 'stejný soubor už byl nahraný');
  const s2 = await a.post(`/api/vydaje/import/${again.json.id}/ulozit`, { statements: [{ index: 0 }] });
  assert.deepEqual([s2.json.added, s2.json.known], [0, 10]);
  assert.equal((await a.txns()).length, 10);
  assert.equal((await a.post(`/api/vydaje/import/${again.json.id}/ulozit`, { statements: [{ index: 0 }] })).json.code, 'PREVIEW_GONE');
  // měsíc: příjmy a výdaje z jednoho účtu
  const m = (await a.get('/api/vydaje/mesic?m=2026-06')).json;
  assert.equal(m.income, 45012.34);
  assert.equal(m.complete, true);
});

test('překryv výpisů: fio-pohyby-a a -b přidají jen SHELL; jiný formát téhož účtu je „možná duplicita“', async t => {
  const a = await app(t);
  assert.equal((await a.importAndSave('fio-pohyby-a.csv')).saved.added, 5);
  const b = await a.importAndSave('fio-pohyby-b.csv');
  assert.deepEqual([b.preview.statements[0].counts.fresh, b.preview.statements[0].counts.known, b.saved.added], [1, 4, 1]);
  assert.equal((await a.txns()).filter(x => x.merchant === 'DPP PID LITACKA').length, 3, 'tři stejné jízdenky zůstanou tři');

  // RB z CSV a pak totéž období z ABO bez kódu banky: účet se rozpozná, shodné pohyby jsou možné duplicity a výchozí volba je nevkládat
  const rb = await a.importAndSave('rb-pohyby.csv', [{ index: 0, account: { name: 'RB' } }]);
  const p = (await a.importFile(read('abo-edicni.gpc'), 'vypis.gpc')).json;
  assert.equal(p.statements[0].suggestedAccountId, rb.saved.accounts[0].id);
  assert.deepEqual(p.statements[0].counts, { total: 4, fresh: 2, known: 0, possibleDup: 2, skipped: 0 });
  const saved = (await a.post(`/api/vydaje/import/${p.id}/ulozit`, { statements: [{ index: 0, accountId: rb.saved.accounts[0].id }] })).json;
  assert.deepEqual([saved.added, saved.possibleDup], [2, 2]);
  // storno poplatku převezme kategorii poplatku
  const storno = (await a.txns()).find(x => x.kind === 'storno');
  assert.equal(storno.amount, 39);
});

test('nesedí zůstatky: import se zastaví a řekne proč', async t => {
  const a = await app(t);
  const broken = Buffer.from(read('fio-vypis.csv').toString('utf8').replace('33213,79', '33213,80'), 'utf8');
  const p = (await a.importFile(broken)).json;
  assert.equal(p.statements[0].check.balance, false);
  assert.equal(p.statements[0].check.diff, -1);
  const s = await a.post(`/api/vydaje/import/${p.id}/ulozit`, { statements: [{ index: 0 }] });
  assert.equal(s.status, 422);
  assert.equal(s.json.code, 'BALANCE');
  assert.match(s.json.error, /nedávají konečný zůstatek 33\s213,80\sKč \(rozdíl [−-]0,01\sKč\)/);
  assert.equal((await a.txns()).length, 0);
});

test('neznámé CSV: přiřazení sloupců, uložený profil a příště bez ptaní', async t => {
  const a = await app(t);
  const csv = Buffer.from('Den;Text;Suma;Měna\n03.06.2026;Kavárna U Příkladu;-89,50;CZK\n05.06.2026;Výplata;25 000,00;CZK\n', 'utf8');
  const p = (await a.importFile(csv, 'jina-banka.csv')).json;
  assert.equal(p.type, 'mapping');
  assert.deepEqual(p.header, ['Den', 'Text', 'Suma', 'Měna']);
  const bad = await a.post(`/api/vydaje/import/${p.id}/prirazeni`, { columns: { amount: 2 }, dateOrder: 'dmy', decimal: ',', expense: 'sign', currency: 'CZK' });
  assert.equal(bad.json.field, 'columns.date');
  assert.equal((await a.post(`/api/vydaje/import/${p.id}/prirazeni`, { columns: { date: 1 }, dateOrder: 'dmy', decimal: ',', expense: 'sign', currency: 'CZK', x: 1 })).status, 422, 'neznámé pole');
  const m = await a.post(`/api/vydaje/import/${p.id}/prirazeni`, { columns: { date: 0, counterName: 1, amount: 2, currency: 3 }, dateOrder: 'dmy', decimal: ',', expense: 'sign', currency: 'CZK', save: true, name: 'Moje jiná banka' });
  assert.equal(m.status, 200, m.text);
  assert.equal(m.json.statements[0].counts.fresh, 2);
  const s = await a.post(`/api/vydaje/import/${p.id}/ulozit`, { statements: [{ index: 0, account: { name: 'Jiná banka' } }] });
  assert.equal(s.json.added, 2);
  assert.equal((await a.get('/api/vydaje/profily')).json[0].name, 'Moje jiná banka');
  const next = (await a.importFile(csv)).json;
  assert.equal(next.type, 'statements');
  assert.equal(next.statements[0].counts.known, 2);
});

test('PDF výpis: bez AI vysvětlení, s AI návrh do Dokumentů a kontrola součtu před uložením', async t => {
  const a = await app(t);
  const pdf = Buffer.from('%PDF-1.7\nvymyšlený výpis');
  const p = (await a.importFile(pdf, 'vypis.pdf')).json;
  assert.deepEqual([p.type, p.ai, p.documents], ['pdf', false, true]);
  assert.equal((await a.post(`/api/vydaje/import/${p.id}/pdf`, {})).json.code, 'NO_AI');
  a.state.ai = true;
  const r = await a.post(`/api/vydaje/import/${p.id}/pdf`, {});
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(a.state.added, [{ kind: 'vypis', size: pdf.length }]);
  const imp = (await a.get('/api/vydaje/importy')).json[0];
  assert.deepEqual([imp.state, imp.docId], ['ceka-ai', a.state.read[0]]);
  // AI dočte dokument: návrh pohybů se zůstatky
  const docs = a.ctx.col('documents');
  const statement = { account: '19-123457/0800', currency: 'CZK', opening: 1000, closing: 650.5, from: '2026-06-01', to: '2026-06-30', txns: [{ date: '2026-06-03', amount: -349.5, counterName: 'Obchod Příklad', message: 'Platba kartou' }] };
  await docs.patch(imp.docId, { ai: { status: 'hotovo', data: { kind: 'vypis', statement }, unsure: [] } });
  const navrh = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${imp.id}`)).json; return x.state === 'navrh' && x; }, 'návrh');
  assert.equal(navrh.check.balance, true);
  assert.equal(navrh.proposal.txns[0].amount, -34950);
  const dnes = (await a.get('/api/dnes')).json.items.find(i => i.id === `vydaje:navrh:${imp.id}`);
  assert.equal(dnes.kind, 'navrh');
  const saved = await a.post(`/api/vydaje/importy/${imp.id}/ulozit`, { account: { name: 'Výpis z PDF' } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.added, 1);
  // nesedí součet → nejde uložit
  const p2 = (await a.importFile(Buffer.from('%PDF-1.7\njiný'), 'b.pdf')).json;
  const r2 = (await a.post(`/api/vydaje/import/${p2.id}/pdf`, {})).json;
  const imp2 = (await a.get('/api/vydaje/importy')).json.find(i => i.id === r2.importId);
  await docs.patch(imp2.docId, { ai: { status: 'hotovo', data: { statement: { ...statement, closing: 600 } }, unsure: [] } });
  await until(async () => (await a.get(`/api/vydaje/importy/${imp2.id}`)).json.state === 'navrh', 'druhý návrh');
  assert.equal((await a.post(`/api/vydaje/importy/${imp2.id}/ulozit`, { account: { name: 'X' } })).json.code, 'BALANCE');
  // dokument bez pohybů výpisu → srozumitelná chyba
  const p3 = (await a.importFile(Buffer.from('%PDF-1.7\ntřetí'), 'c.pdf')).json;
  const r3 = (await a.post(`/api/vydaje/import/${p3.id}/pdf`, {})).json;
  const imp3 = (await a.get('/api/vydaje/importy')).json.find(i => i.id === r3.importId);
  await docs.patch(imp3.docId, { ai: { status: 'hotovo', data: { kind: 'vypis', title: 'Výpis' }, unsure: [] } });
  const failed = await until(async () => { const x = (await a.get(`/api/vydaje/importy/${imp3.id}`)).json; return x.state === 'chyba' && x; }, 'chyba');
  assert.match(failed.error, /nenašel pohyby/);
});

test('cizí měna: účet v EUR (Wise), kurz z výpisu, jinak ČNB daného dne přes ctx.fetch', async t => {
  const fetchImpl = fakeFetch(url => (url.startsWith('https://www.cnb.cz/') ? new Response(CNB) : null));
  const a = await app(t, { fetchImpl });
  const { saved } = await a.importAndSave('wise.csv', [{ index: 0, account: { name: 'Wise EUR', currency: 'EUR' } }]);
  assert.equal(saved.added, 3);
  const txns = await until(async () => { const x = await a.txns(); return x.every(y => y.czk !== null) && x; }, 'kurzy');
  const card = txns.find(x => x.bankId === 'CARD-100000003'), transfer = txns.find(x => x.bankId === 'TRANSFER-100000002');
  assert.deepEqual([card.czk, card.rateSource], [-595, 'vypis']);
  assert.deepEqual([transfer.czk, transfer.rateSource, transfer.rate, transfer.rateDate], [-1216.5, 'cnb', 24.33, '2026-06-05']);
  assert.ok(fetchImpl.calls.every(c => c.url.startsWith('https://www.cnb.cz/') && /date=\d{2}\.\d{2}\.\d{4}$/.test(c.url)));
  // výpis v EUR do korunového účtu nejde
  const p = (await a.importFile(read('wise.csv'))).json;
  const k = (await a.get('/api/vydaje/ucty-vlastni')).json[0];
  const czk = (await a.post('/api/vydaje/ucty-vlastni', { name: 'Korunový', currency: 'CZK' })).json;
  assert.equal(k.currency, 'EUR');
  assert.equal((await a.post(`/api/vydaje/import/${p.id}/ulozit`, { statements: [{ index: 0, accountId: czk.id }] })).json.code, 'CURRENCY');
});

test('AI kategorie: posílají se jen názvy obchodníků, bez AI nic neodejde; ruční změna a pravidlo pro obchodníka', async t => {
  const a = await app(t);
  await a.importAndSave(Buffer.from('"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"\n"2900000001";"02.06.2026";"-120";"CZK";"";"";"Nákup: KRAMEK U PRIKLADU, BRNO, CZ, dne 1.6.2026, částka  120.00 CZK";"";"Karetní transakce"\n"2900000001";"09.06.2026";"-80";"CZK";"";"";"Nákup: KRAMEK U PRIKLADU, BRNO, CZ, dne 8.6.2026, částka  80.00 CZK";"";"Karetní transakce"\n', 'utf8'));
  // práce po importu (součty do ops, pak dotaz na AI) musí doběhnout, než se AI zapne
  await until(() => a.ctx.col('monthSummary').get('2026-06'), 'práce po prvním importu');
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(a.state.categorize, [], 'AI počítač není připojený');
  a.state.ai = true;
  await a.importAndSave(Buffer.from('"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"\n"2900000001";"20.06.2026";"-55";"CZK";"";"";"Nákup: KIOSK PRIKLAD, BRNO, CZ, dne 19.6.2026, částka  55.00 CZK";"";"Karetní transakce"\n', 'utf8'));
  await until(() => a.state.categorize.flat().length >= 2, 'dotaz na AI');
  const sent = a.state.categorize.flat();
  assert.deepEqual(sent.map(i => Object.keys(i).sort()), sent.map(() => ['key', 'merchant']));
  assert.deepEqual(sent.map(i => i.merchant).sort(), ['KIOSK PRIKLAD', 'KRAMEK U PRIKLADU']);
  assert.ok(!JSON.stringify(sent).match(/\d{2,}/), 'bez částek a dat');

  // ruční zařazení s pravidlem pro všechny platby obchodníka
  const t1 = (await a.txns()).find(x => x.merchant === 'KRAMEK U PRIKLADU');
  const r = await a.post(`/api/vydaje/pohyby/${t1.id}`, { category: 'restaurace', applyToSimilar: true, rev: t1.rev });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.applied, 1);
  assert.deepEqual((await a.txns()).filter(x => x.merchant === 'KRAMEK U PRIKLADU').map(x => [x.category, x.by]).sort(), [['restaurace', 'pravidlo'], ['restaurace', 'uzivatel']]);
  assert.equal((await a.get('/api/vydaje/pravidla')).json[0].value, 'kramek u prikladu');
  assert.equal((await a.post(`/api/vydaje/pohyby/${t1.id}`, { category: 'neexistuje' })).status, 422);
  assert.equal((await a.post(`/api/vydaje/pohyby/${t1.id}`, { category: 'auto', rev: 1 })).status, 409, 'stará verze');
});

const netflixCsv = amounts => Buffer.from(['"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"',
  ...amounts.map(([d, v]) => `"2900000001";"${d}";"-${v}";"CZK";"";"";"Nákup: NETFLIX.COM, AMSTERDAM, NL, dne ${d.replace(/^0/, '').replace('.0', '.')}, částka  ${v}.00 CZK";"";"Karetní transakce"`)].join('\n'), 'utf8');

test('hlídač zdražení: položka v Dnes s částkami, upozornění bez jmen a částek, souhrn měsíčně', async t => {
  const a = await app(t);
  await a.importAndSave(netflixCsv([['05.08.2026', 199], ['05.09.2026', 199], ['06.10.2026', 199], ['05.11.2026', 259]]));
  const rec = await until(async () => { const x = (await a.get('/api/vydaje/predplatne')).json; return x.items.length && x; }, 'opakovaná platba');
  assert.deepEqual([rec.items[0].name, rec.items[0].period, rec.items[0].rise, rec.items[0].lastAmount, rec.items[0].prevAmount], ['NETFLIX.COM', 30, true, 259, 199]);
  assert.equal(rec.monthly, 259);
  const note = await until(() => a.state.notes.find(n => n.kind === 'vydaje.hlidac'), 'upozornění');
  assert.equal(note.body, 'Jedna pravidelná platba zdražila. Podrobnosti najdete v aplikaci.');
  assert.doesNotMatch(`${note.title} ${note.body}`, /NETFLIX|\d/i);
  const item = (await a.get('/api/dnes')).json.items.find(i => i.id.startsWith('vydaje:zdrazeni:'));
  assert.equal(item.title, 'Zdražení: NETFLIX.COM');
  assert.match(item.sub, /199,00\sKč → 259,00\sKč \(\+30 %\)/);
  const done = await a.request(item.action.method, `/api${item.action.path}`, { json: item.action.body });
  assert.equal(done.status, 200, done.text);
  assert.equal((await a.get('/api/dnes')).json.items.some(i => i.id === item.id), false, 'po potvrzení zmizí');
});

test('B-DEN-06: neodsouhlasené zdražení zůstane v Dnes i po další platbě, upozornění přijde jednou; po „Beru na vědomí“ zmizí natrvalo', async t => {
  const a = await app(t);
  const old = [['05.08.2026', 199], ['05.09.2026', 199], ['06.10.2026', 199]];
  const rise = async () => (await a.get('/api/dnes')).json.items.find(i => i.id.startsWith('vydaje:zdrazeni:'));
  const rec = () => a.ctx.col('recurring').list()[0];
  await a.importAndSave(netflixCsv([...old, ['05.11.2026', 259]]));
  await until(rise, 'zdražení v Dnes');
  await until(() => a.state.notes.some(n => n.kind === 'vydaje.hlidac'), 'upozornění');
  await a.importAndSave(netflixCsv([['05.12.2026', 259]]));
  await until(() => rec().lastDate === '2026-12-05', 'přepočet po prosinci');
  const item = await rise();
  assert.ok(item, 'zdražení se bez „Beru na vědomí“ neztratí');
  assert.match(item.sub, /199,00\sKč → 259,00\sKč \(\+30 %\)/);
  assert.equal((await a.request(item.action.method, `/api${item.action.path}`, { json: item.action.body })).status, 200);
  assert.equal(await rise(), undefined);
  await a.importAndSave(netflixCsv([['05.01.2027', 259]]));
  await until(() => rec().lastDate === '2027-01-05', 'přepočet po lednu');
  assert.equal(await rise(), undefined, 'vzaté na vědomí se nevrátí');
  assert.equal((await a.get('/api/vydaje/predplatne')).json.items[0].needsAck, false);
  assert.equal(a.state.notes.filter(n => n.kind === 'vydaje.hlidac').length, 1, 'jedno upozornění');
});

test('hlídač zdražení: upozornění se označí jako odeslané jen při sent:true, jinak ho další běh zkusí znovu (revize)', async t => {
  const a = await app(t);
  a.state.reply = { sent: false, reason: 'no-channel', status: 'off', results: [] };
  await a.importAndSave(netflixCsv([['05.08.2026', 199], ['05.09.2026', 199], ['06.10.2026', 199], ['05.11.2026', 259]]));
  const hlidac = () => a.state.notes.filter(n => n.kind === 'vydaje.hlidac');
  await until(() => hlidac().length === 1, 'první pokus');
  const rec = () => a.ctx.col('recurring').list().find(r => r.rise);
  await until(() => rec(), 'opakovaná platba');
  assert.equal(rec().notified, null, 'bez kanálu se upozornění neoznačí jako odeslané');
  // ranní běh hlídače další den to zkusí znovu; teď upozornění odejde
  a.state.reply = { sent: true, reason: null, status: 'sent', results: [] };
  const nextMorning = async () => {
    a.clock.tick(24 * 3600_000);
    assert.equal((await a.unlock()).status, 200);
    a.app.scheduler.tick();
    await a.app.scheduler.idle();
  };
  await nextMorning();
  await until(() => hlidac().length === 2, 'druhý pokus');
  await until(() => rec().notified === rec().lastTxnId, 'označeno jako odeslané');
  await nextMorning();
  await new Promise(r => { setTimeout(r, 200); });
  assert.equal(hlidac().length, 2, 'odeslané se už neopakuje');
});

test('převody: dobití Revolutu je návrh dvojice, potvrzení se zapamatuje jako pravidlo', async t => {
  const a = await app(t);
  await a.importAndSave(Buffer.from('"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"\n"2900000001";"01.06.2026";"-2000";"CZK";"";"";"Nákup: REVOLUT**1234*, LONDON, GB, dne 1.6.2026, částka  2000.00 CZK";"";"Karetní transakce"\n', 'utf8'));
  await a.importAndSave('revolut-en.csv', [{ index: 0, account: { name: 'Revolut' } }]);
  const { pairs } = (await a.get('/api/vydaje/pohyby?stav=prevody')).json;
  assert.equal(pairs.length, 1);
  assert.deepEqual([pairs[0].out.amount, pairs[0].in.amount, pairs[0].in.accountName], [-2000, 2000, 'Revolut']);
  assert.equal((await a.post('/api/vydaje/prevody', { out: pairs[0].out.id, in: pairs[0].in.id, accept: true })).status, 200);
  const both = (await a.txns()).filter(x => x.pairId);
  assert.equal(both.length, 2);
  assert.ok(both.every(x => x.category === 'prevod' && x.by === 'uzivatel'));
  assert.equal((await a.get('/api/vydaje/pohyby?stav=prevody')).json.pairs.length, 0);
  assert.deepEqual((await a.get('/api/vydaje/pravidla')).json.map(r => [r.match, r.category]), [['merchant', 'prevod']]);
  const m = (await a.get('/api/vydaje/mesic?m=2026-06')).json;
  assert.equal(m.income, 0, 'dobití Revolutu není příjem');
  assert.equal(m.categories.some(c => c.id === 'prevod'), false, 'převod není výdaj');
});

test('zamčení a hranice částí: private nejde číst, Dnes ji nehlásí, v ops jsou jen součty měsíce', async t => {
  const a = await app(t);
  await a.importAndSave('fio-vypis.csv');
  await a.importAndSave('rb-pohyby.csv');
  const ops = await until(() => { const x = a.ctx.col('monthSummary').get('2026-06'); return x?.expenses === 16906.8 && x; }, 'součty v ops (převod mezi vlastními účty se nepočítá)');
  const { id, rev, createdAt, updatedAt, ...sums } = ops;
  assert.deepEqual(Object.keys(sums).sort(), ['complete', 'computedAt', 'count', 'expenses', 'income', 'left', 'month']);
  assert.deepEqual([sums.income, sums.expenses], [45012.34, 16906.8]);
  // hledání najde pohyb a odkaz vede na něj
  const found = (await a.get('/api/hledat?q=billa')).json.items;
  assert.equal(found[0].kind, 'platba');
  assert.match(found[0].link, /^#\/vydaje\/pohyby\/[0-9a-f]{32}$/);
  a.ctx.vault.close('private');
  assert.equal((await a.get('/api/vydaje/mesic')).status, 423);
  assert.equal((await a.get('/api/vydaje/pohyby')).status, 423);
  const dnes = (await a.get('/api/dnes')).json;
  assert.ok(dnes.locked >= 1);
  assert.equal(dnes.items.some(i => i.id.startsWith('vydaje:')), false);
  // nic ze soukromých dat v deníku ops ani v logu
  const opsFiles = fs.readdirSync(path.join(a.dir, 'db')).filter(f => ['monthSummary.log', 'settings.log'].includes(f));
  assert.ok(opsFiles.length >= 1);
  assert.equal(a.logs.join('\n').includes('BILLA'), false);
});

test('špatné číslo účtu: hláška řekne, co na něm opravit (vlastní účet i pravidlo)', async t => {
  const a = await app(t);
  const own = await a.post('/api/vydaje/ucty-vlastni', { name: 'Ukázkový účet', number: '19-2000145399/0800' });
  assert.equal(own.status, 200, own.text);
  for (const [number, want] of [['2000145399/800', /Kód banky za lomítkem má mít přesně 4 číslice/], ['12345678901234567/0800', /nejvýš 10 číslic/], ['účet 5', /jen číslice, pomlčku a lomítko/]]) {
    for (const [r, field] of [
      [await a.post('/api/vydaje/ucty-vlastni', { name: 'Druhý', number }), 'number'],
      [await a.put(`/api/vydaje/ucty-vlastni/${own.json.id}`, { rev: own.json.rev, number }), 'number'],
      [await a.post('/api/vydaje/pravidla', { match: 'account', value: number, category: 'restaurace' }), 'value'],
    ]) {
      assert.deepEqual([r.status, r.json.field], [422, field], r.text);
      assert.match(r.json.error, want);
      assert.ok(!r.json.error.includes(number), 'zadané číslo se v hlášce neopakuje');
    }
  }
});

test('vstupy a citlivé akce: velký soubor, neznámé pole, smazání účtu a importu jen s heslem', async t => {
  const a = await app(t);
  const { saved } = await a.importAndSave('fio-vypis.csv');
  assert.equal((await a.importFile(Buffer.alloc(10 * 1024 * 1024 + 1, 32))).status, 413);
  assert.equal((await a.post('/api/vydaje/ucty-vlastni', { name: 'X', heslo: 'y' })).status, 422);
  assert.equal((await a.post('/api/vydaje/ucty-vlastni', { name: 'X', number: 'nesmysl' })).json.field, 'number');
  assert.equal((await a.get('/api/vydaje/mesic?m=2026-13')).status, 422);
  assert.equal((await a.del(`/api/vydaje/importy/${saved.importId}`)).json.code, 'SUDO');
  assert.equal((await a.del(`/api/vydaje/ucty-vlastni/${saved.accounts[0].id}`)).json.code, 'SUDO');
  await a.sudo();
  assert.equal((await a.del(`/api/vydaje/importy/${saved.importId}`)).json.removed, 10);
  assert.equal((await a.txns()).length, 0);
  assert.equal((await a.del(`/api/vydaje/ucty-vlastni/${saved.accounts[0].id}`)).status, 200);
  assert.deepEqual((await a.get('/api/vydaje/ucty-vlastni')).json, []);
  // limity jen pro výdajové kategorie
  assert.equal((await a.put('/api/vydaje/limity', { category: 'mzda', amount: 100 })).status, 422);
  assert.equal((await a.put('/api/vydaje/limity', { category: 'restaurace', amount: 3000 })).status, 200);
  assert.deepEqual((await a.get('/api/vydaje/limity')).json.map(b => [b.category, b.amount]), [['restaurace', 3000]]);
});
