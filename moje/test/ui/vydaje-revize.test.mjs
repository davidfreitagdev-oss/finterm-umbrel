// Regrese z revize stránky Výdaje v bezhlavém Edge/Chrome: „Beru na vědomí“ u skončené platby, výpisy téhož účtu
// v jednom souboru (jedno přiřazení účtu), návrh pohybů z PDF vedle originálu s nejistými údaji k rozhodnutí; 360 px.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import vydaje from '../../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import ucty from '../../../finterm-terminal/hooks/moje/lib/mod/ucty.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'bank');
const state = { texts: new Map() };
let a, b, p, token, base;

/** Náhrada modulů Dokumenty a AI: dokument, jeho přečtený text a zapnutý AI počítač. */
const fakes = {
  name: 'nahrady',
  init(ctx) {
    ctx.collection('documents', { comp: 'private', schema: { type: 'object', properties: { title: { type: ['string', 'null'] }, kind: { type: ['string', 'null'] }, ai: { type: ['object', 'null'], additionalProperties: true } } } });
    ctx.api.dokumenty = {
      add: async ({ name, kind }) => { const r = await ctx.col('documents').put({ title: name, kind, ai: null }); return { id: r.id, duplicate: false }; },
      text: id => state.texts.get(id) ?? null,
    };
    ctx.api.ai = { enabled: () => true, readDocument: async () => ({ ok: true }), categorize: async () => ({ queued: 0 }) };
  },
};

const api = async (method, url, body, raw) => {
  const r = await fetch(base + url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const settled = () => p.ev(`document.querySelector('#main .page-b')?.childElementCount > 0 && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`);
async function goto(hash) {
  await p.ev(`document.querySelectorAll('#toasts .toast').forEach(t=>t.remove());true`);
  await p.ev(`import('/js/core/ui.js').then(m=>{document.querySelectorAll('form.form').forEach(f=>{f.dirty=false});document.querySelectorAll('[data-unsaved]').forEach(x=>delete x.dataset.unsaved);m.closeAllModals();return true})`);
  await p.ev(`(()=>{const b=document.querySelector('#main .page-b');if(b)b.dataset.stara='1';return true})()`);
  await p.ev(`import('/js/core/router.js').then(m=>{m.go(${JSON.stringify(hash)});return true})`);
  await until(async () => (await p.ev('location.hash')) === hash && (await p.ev(`!document.querySelector('#main .page-b')?.dataset.stara`)) && settled(), 8000, hash);
  await sleep(100);
}
async function drop(name, buf) {
  await p.ev(`(()=>{const bin=atob(${JSON.stringify(buf.toString('base64'))});const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);
    const dt=new DataTransfer();dt.items.add(new File([u],${JSON.stringify(name)}));
    document.querySelector('#main .drop').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return true})()`);
}
const overflow = () => p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return d.scrollWidth-innerWidth>0||main.scrollWidth-main.clientWidth>0})()`);

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [fakes, vydaje, ucty] });
  base = `http://127.0.0.1:${a.port}`;
  const r = await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(r.status, 200);
  token = (await r.json()).token;
  b = await startBrowser();
  p = await b.page();
  await p.size(360, 740);
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await p.goto(a.url, `!!document.querySelector('.lock-card input[type=password]')`);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 10_000);
});
after(async () => { await b?.stop(); await a?.stop(); });

test('Předplatná: „Beru na vědomí“ u skončené platby zmizí po kliknutí', { skip }, async () => {
  const fio = rows => Buffer.from(['"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"',
    ...rows.map(([d, v, m]) => `"2900000001";"${d}";"-${v}";"CZK";"";"";"Nákup: ${m}, PRAHA, CZ, dne ${d.replace(/^0/, '').replace('.0', '.')}, částka  ${v}.00 CZK";"";"Karetní transakce"`)].join('\n'), 'utf8');
  const imp = await api('POST', '/api/vydaje/import?comp=private', undefined, fio([['05.07.2026', 199, 'NETFLIX.COM'], ['05.08.2026', 199, 'NETFLIX.COM'], ['05.09.2026', 199, 'NETFLIX.COM'], ['10.12.2026', 50, 'JINY OBCHOD']]));
  assert.equal(imp.status, 200);
  const s = await api('POST', `/api/vydaje/import/${imp.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'Fio' }, from: '2026-07-01', to: '2026-12-20' }] });
  assert.equal(s.status, 200);
  await until(async () => (await api('GET', '/api/vydaje/predplatne')).json.items.some(i => i.state === 'skoncilo'), 6000, 'skončená platba');
  await goto('#/vydaje/predplatne');
  const ended = () => p.ev(`(()=>{const c=[...document.querySelectorAll('#main .card')].find(x=>x.textContent.includes('Skončené'));return c?[...c.querySelectorAll('button')].map(b=>b.textContent.trim()):null})()`);
  assert.deepEqual(await ended(), ['Beru na vědomí', 'Nehlídat']);
  await p.ev(`(()=>{const c=[...document.querySelectorAll('#main .card')].find(x=>x.textContent.includes('Skončené'));[...c.querySelectorAll('button')].find(b=>b.textContent.includes('Beru na vědomí')).dataset.x='1';return true})()`);
  await p.click('[data-x="1"]');
  await until(async () => JSON.stringify(await ended()) === JSON.stringify(['Nehlídat']), 6000, 'tlačítko zmizí');
  assert.equal(await overflow(), false);
});

test('Import: výpisy téhož účtu v jednom souboru mají jedno přiřazení účtu a uloží se do jednoho účtu', { skip }, async () => {
  // dva výpisy KB téhož účtu, které na sebe nenavazují (chybí výpis mezi nimi)
  const gpc = Buffer.from(fs.readFileSync(path.join(FIX, 'abo-kb-vnitrni.gpc')).toString('latin1').replace('00000000555000+00000000545100', '00000000600000+00000000590100'), 'latin1');
  await goto('#/vydaje/import');
  await drop('kb.gpc', gpc);
  await p.waitText('#main', 'Náhled: kb.gpc');
  assert.match(await p.text('#main'), /Stejný účet jako výpis 1, uloží se do něj/);
  assert.equal(await p.count('#main .field[data-name="acc0"] select'), 1);
  assert.equal(await p.count('#main .field[data-name="acc1"]'), 0, 'u druhého výpisu se účet nevybírá');
  assert.equal(await overflow(), false);
  await p.fill('#main .field[data-name="name0"] input', 'KB běžný');
  await p.clickText('Uložit pohyby', '#main');
  await p.waitText('#main', 'Výpis je uložený');
  const accs = (await api('GET', '/api/vydaje/ucty-vlastni')).json.filter(x => x.number === '1230000001/0100');
  assert.deepEqual(accs.map(x => [x.name, x.count]), [['KB běžný', 3]]);
  // navazující výpisy jsou v náhledu jen jeden
  await goto('#/vydaje/import');
  await drop('kb2.gpc', fs.readFileSync(path.join(FIX, 'abo-kb-vnitrni.gpc')));
  await p.waitText('#main', 'Náhled: kb2.gpc');
  assert.doesNotMatch(await p.text('#main'), /Výpis 2/);
});

test('PDF: návrh vedle originálu, nejistá pole se musí rozhodnout, opravený výpis se uloží', { skip }, async () => {
  const pdf = await api('POST', '/api/vydaje/import?comp=private', undefined, Buffer.from('%PDF-1.7\nvymyšlený výpis'));
  const r = await api('POST', `/api/vydaje/import/${pdf.json.id}/pdf`, {});
  assert.equal(r.status, 200);
  const imp = (await api('GET', '/api/vydaje/importy')).json.find(i => i.id === r.json.importId);
  state.texts.set(imp.docId, 'Výpis z účtu 19-123457/0800 za červen 2026\n03.06.2026  Obchod Příklad  -349,50\n04.06.2026  Kavárna U Příkladu  -100,00\nPočáteční zůstatek 1 000,00  Konečný zůstatek 550,50');
  await a.app.ctx.col('documents').patch(imp.docId, { ai: { status: 'hotovo', data: { kind: 'vypis', statement: { account: '19-123457/0800', currency: 'CZK', opening: 1000, closing: 550.5, from: '2026-06-01', to: '2026-06-30', txns: [
    { date: '2026-06-03', amount: -349.5, counterName: 'Obchod Příklad', message: 'Platba kartou' },
    { date: '2026-06-14', amount: -100, counterName: 'Kavárna U Prikladu', message: 'Platba kartou' },
  ] } }, unsure: ['statement.txns[1].date'] } });
  await until(async () => (await api('GET', `/api/vydaje/importy/${imp.id}`)).json.state === 'navrh', 6000, 'návrh');

  await goto('#/vydaje/import');
  await p.clickText('Zkontrolovat', '#main');
  await p.wait('#modal-root .review');
  const t = await p.text('#modal-root');
  assert.match(t, /Originál/);
  assert.match(t, /Kavárna U Příkladu\s+-100,00/, 'text originálu je v okně');
  assert.match(t, /Zbývá rozhodnout 1 nejisté pole/);
  assert.equal(await p.ev(`[...document.querySelectorAll('#modal-root .rv-foot button')].find(b=>b.textContent.includes('Uložit pohyby')).disabled`), true, 'uložit nejde, dokud nejisté pole není rozhodnuté');
  assert.equal(await p.ev(`document.querySelector('#modal-root .modal').scrollWidth <= document.querySelector('#modal-root .modal').clientWidth`), true);
  assert.deepEqual(await p.ev(SMALL_TARGETS), []);
  // nejisté datum opravit podle originálu (4. 6., ne 14. 6.)
  await p.click('#modal-root .rv-row.is-unsure .rv-edit');
  await p.wait('#modal-root .rv-row.is-unsure .rv-val input, #modal-root .rv-edit input');
  await p.ev(`(()=>{const i=document.querySelector('#modal-root .rv-edit input');i.value='2026-06-04';i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  await p.clickText('Použít', '#modal-root .rv-edit');
  await until(() => p.ev(`![...document.querySelectorAll('#modal-root .rv-foot button')].find(b=>b.textContent.includes('Uložit pohyby')).disabled`), 5000, 'uložit jde');
  await p.clickText('Uložit pohyby', '#modal-root .rv-foot');
  await p.gone('#modal-root .modal');
  const txns = (await api('GET', '/api/vydaje/pohyby?m=2026-06')).json.items.filter(x => x.importId !== undefined && x.counterName && /Příklad|Prikladu/.test(x.counterName));
  assert.deepEqual(txns.map(x => [x.date, x.amount]).sort(), [['2026-06-03', -349.5], ['2026-06-04', -100]]);
});

test('PDF (R-R1): pohyb bez data od AI zůstane v návrhu, mezisoučet jde odškrtnutím Zapsat vynechat', { skip }, async () => {
  const pdf = await api('POST', '/api/vydaje/import?comp=private', undefined, Buffer.from('%PDF-1.7\nvymyšlený výpis s mezisoučtem'));
  const r = await api('POST', `/api/vydaje/import/${pdf.json.id}/pdf`, {});
  assert.equal(r.status, 200);
  const imp = (await api('GET', '/api/vydaje/importy')).json.find(i => i.id === r.json.importId);
  state.texts.set(imp.docId, 'Výpis z účtu 19-123457/0800 za červenec 2026\n03.07.2026\nObchod Příklad  -349,50\nPekárna U Příkladu  -100,00\nMezisoučet  -100,00\nPočáteční zůstatek 1 000,00  Konečný zůstatek 550,50');
  // součet nerozhodne: pekárna i mezisoučet mají -100,00 a AI ani jednomu datum neuvedla
  await a.app.ctx.col('documents').patch(imp.docId, { ai: { status: 'hotovo', data: { kind: 'vypis', statement: { account: '19-123457/0800', currency: 'CZK', opening: 1000, closing: 550.5, from: '2026-07-01', to: '2026-07-31', txns: [
    { date: '2026-07-03', amount: -349.5, counterName: 'Obchod Příklad' },
    { date: null, amount: -100, counterName: 'Pekárna U Příkladu' },
    { date: null, amount: -100, counterName: 'Mezisoučet' },
  ] } }, unsure: [] } });
  await until(async () => (await api('GET', `/api/vydaje/importy/${imp.id}`)).json.state === 'navrh', 6000, 'návrh');

  await goto('#/vydaje/import');
  await p.clickText('Zkontrolovat', '#main');
  await p.wait('#modal-root .review');
  assert.match(await p.text('#modal-root'), /vynechte odškrtnutím Zapsat/);
  // Zapsat mají jen řádky bez data od AI
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('#modal-root fieldset.rv-group')].filter(f=>f.querySelector('.rv-inc input')).map(f=>f.querySelector('legend').textContent)`), ['Pohyb 2', 'Pohyb 3']);
  await p.ev(`(()=>{const f=[...document.querySelectorAll('#modal-root fieldset.rv-group')].find(f=>f.querySelector('legend').textContent==='Pohyb 3');f.querySelector('.rv-inc input').click();return true})()`);
  await p.click('#modal-root .rv-row.is-unsure .rv-edit');
  await p.wait('#modal-root .rv-edit input');
  await p.ev(`(()=>{const i=document.querySelector('#modal-root .rv-edit input');i.value='2026-07-03';i.dispatchEvent(new Event('input',{bubbles:true}));i.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  await p.clickText('Použít', '#modal-root .rv-edit');
  await until(() => p.ev(`![...document.querySelectorAll('#modal-root .rv-foot button')].find(b=>b.textContent.includes('Uložit pohyby')).disabled`), 5000, 'uložit jde');
  await p.clickText('Uložit pohyby', '#modal-root .rv-foot');
  await p.gone('#modal-root .modal');
  const txns = (await api('GET', '/api/vydaje/pohyby?m=2026-07')).json.items.filter(x => /Příklad|Mezisoučet/.test(x.counterName ?? ''));
  assert.deepEqual(txns.map(x => [x.date, x.amount, x.counterName]).sort(), [['2026-07-03', -100, 'Pekárna U Příkladu'], ['2026-07-03', -349.5, 'Obchod Příklad']]);
});

test('bez chyb v konzoli a bez nezachycených výjimek', { skip }, () => {
  assert.deepEqual(p.errors, []);
  const other = p.logs.filter(l => !/Cross-Origin-Opener-Policy|status of (401|403|404|409|422|423)|ERR_FILE_NOT_FOUND/.test(l));
  assert.deepEqual(other, []);
});
