// Tok 4: výpisy CSV za 4+ měsíce → Výdaje → měsíční přehled po kategoriích → hlídač zdražení (předplatné a záloha na
// energie) → upozornění s neutrálním textem → Přehledy (měsíční i týdenní). Všechny skutečné moduly z lib/modules.js
// a ntfy. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import { flowApp, until, assertNoLeak, fioStatement, importStatement, runScheduler, NTFY } from './fixtures/toky-a.mjs';

const MONTHS = [['2026-08', '2026-08-31'], ['2026-09', '2026-09-30'], ['2026-10', '2026-10-31'], ['2026-11', '2026-11-30'], ['2026-12', '2026-12-21']];
const card = (date, merchant, city, amount) => {
  const [y, m, d] = date.split('-').map(Number);
  return { date, amount: -amount, msg: `Nákup: ${merchant}, ${city}, dne ${d}.${m}.${y}, částka  ${amount.toFixed(2)} CZK`, type: 'Karetní transakce' };
};
function monthRows(m, last) {
  const dec = m === '2026-12';
  return [
    { date: `${m}-01`, amount: 45000, account: '5500000001', bank: '0100', name: 'UKÁZKOVÁ FIRMA S.R.O.', vs: m.replace('-', '').slice(0, 6), msg: `Mzda ${m}` },
    card(`${m}-05`, 'NETFLIX.COM', 'AMSTERDAM, NL', dec ? 259 : 199),
    card(`${m}-08`, 'ALBERT 1234', 'PRAHA, CZ', 850 + Number(m.slice(5)) * 10),
    { date: `${m}-15`, amount: dec ? -1900 : -1500, account: '1234567890', bank: '0300', name: 'ČEZ PRODEJ, A.S.', vs: '8800123456', msg: 'Záloha elektřina' },
    card(`${m}-18`, 'SHELL 12', 'PRAHA, CZ', 1200),
    ...(dec ? [card(last, 'ALBERT 1234', 'PRAHA, CZ', 412.5)] : []),
  ];
}

test('tok 4: výpisy za 5 měsíců → měsíc po kategoriích → hlídač zdražení → neutrální upozornění → měsíční a týdenní přehled (toky)', async t => {
  const env = await flowApp(t);
  const { a, ctx } = env;
  const s = await a.put('/api/nastaveni', { prehledy: { monthly: true }, weekly: { enabled: true, day: 7, time: '18:00' } });
  assert.equal(s.status, 200, s.text);
  await runScheduler(a); // Přehledy si zapamatují, odkdy běží

  // 1) pět navazujících výpisů Fio (srpen až 21. prosince)
  let opening = 20_000;
  for (const [i, [m, last]] of MONTHS.entries()) {
    const st = fioStatement({ no: i + 8, from: `${m}-01`, to: last, opening, rows: monthRows(m, last) });
    const r = await importStatement(a, st.buf, `vypis-${m}.csv`);
    assert.equal(r.preview.statements?.[0]?.balanceOk ?? true, true);
    opening = st.closing;
  }
  assert.equal(ctx.col('txns').count(), 4 * 5 + 6);

  // 2) měsíční přehled po kategoriích (listopad)
  const nov = (await a.get('/api/vydaje/mesic?m=2026-11')).json;
  assert.equal(nov.income, 45000);
  const cat = Object.fromEntries(nov.categories.map(c => [c.id ?? c.category, c.spent]));
  assert.deepEqual([cat.predplatne, cat.potraviny, cat.energie, cat.auto], [199, 960, 1500, 1200], JSON.stringify(nov.categories));
  assert.equal(nov.expenses, 199 + 960 + 1500 + 1200);
  assert.ok(nov.months.includes('2026-08') && nov.months.includes('2026-12'));
  const sums = ctx.col('monthSummary').get('2026-11');
  assert.equal(sums.complete, true, 'výpis pokrývá celý listopad');

  // 3) hlídač zdražení: předplatné i záloha na energie
  const rec = await until(async () => { const x = (await a.get('/api/vydaje/predplatne')).json; return x.items.filter(r => r.rise).length === 2 ? x : null; }, 'zdražení obou plateb');
  const rise = Object.fromEntries(rec.items.filter(r => r.rise).map(r => [r.category, [r.prevAmount, r.lastAmount]]));
  assert.deepEqual(rise, { predplatne: [199, 259], energie: [1500, 1900] });
  const note = await until(() => env.notes.find(n => n.kind === 'vydaje.hlidac'), 'upozornění hlídače');
  assert.equal(note.body, 'Pravidelné platby, které zdražily: 2. Podrobnosti najdete v aplikaci.');
  await until(() => ctx.col('recurring').list(r => r.rise).every(r => r.notified === r.lastTxnId), 'zdražení označené jako ohlášené');
  const dnes = (await a.get('/api/dnes')).json.items.filter(i => i.id.startsWith('vydaje:zdrazeni:')).map(i => i.title).sort();
  assert.deepEqual(dnes, ['Zdražení: NETFLIX.COM', 'Zdražení: ČEZ PRODEJ, A.S.']);

  // 4) měsíční přehled za listopad: vznikl po importu, upozornění jednou a obecně
  const month = await until(() => ctx.col('reports').get('mesic-2026-11'), 'měsíční přehled');
  assert.equal(month.type, 'mesic');
  const mesic = await until(() => env.notes.find(n => n.kind === 'mesic'), 'upozornění na měsíční přehled');
  assert.match(mesic.body, /^Měsíční přehled je připravený/);
  const open = (await a.get('/api/prehledy/mesic-2026-11')).json;
  assert.equal(open.live.complete, true);
  assert.deepEqual([open.live.expenses.income, open.live.expenses.spent], [45000, 199 + 960 + 1500 + 1200]);
  assert.ok(open.live.expenses.categories.some(c => c.name === 'Potraviny'));

  // 5) týdenní přehled v neděli 18:00 (21.–27. 12.), výdaje se dopočítají až při otevření
  await runScheduler(a, Date.parse('2026-12-27T17:05:00.000Z') - a.clock());
  if ((await a.get('/api/nastaveni')).status === 401) assert.equal((await a.unlock()).status, 200);
  await runScheduler(a, 60_000);
  const week = await until(() => ctx.col('reports').get('tyden-2026-12-27'), 'týdenní přehled');
  assert.equal(week.from, '2026-12-21');
  const tyden = await until(() => env.notes.find(n => n.kind === 'tyden'), 'upozornění na týdenní přehled');
  assert.match(tyden.body, /^Týdenní přehled je připravený/);
  const wopen = (await a.get('/api/prehledy/tyden-2026-12-27')).json;
  assert.equal(wopen.live.expenses.spent, 412.5);

  // nic ze soukromé části v uložených přehledech, upozorněních, logu ani auditu
  const stored = JSON.stringify(ctx.col('reports').list());
  assert.doesNotMatch(stored, /NETFLIX|ALBERT|ČEZ|Potraviny|45000|412|259|1900/);
  for (const n of env.notes) assert.doesNotMatch(`${n.title} ${n.body}`, /NETFLIX|ČEZ|ALBERT|259|1 ?900|199|1 ?500/);
  assert.ok(env.ntfy.length >= 3, 'upozornění odešla přes ntfy');
  await assertNoLeak(assert, env, ['NETFLIX', 'ALBERT', 'SHELL', 'ČEZ', 'UKÁZKOVÁ FIRMA', 'Potraviny', 'Ukázková 1']);
});

test('tok 4 v tiché době: zdražení a měsíční přehled počkají, po restartu i po konci tiché doby odejdou jednou (toky)', async t => {
  // 10:00 v Praze, tichá doba 9–11
  const env = await flowApp(t, { notify: { ...NTFY, quietFrom: '09:00', quietTo: '11:00' } });
  const { a, ctx } = env;
  assert.equal((await a.put('/api/nastaveni', { prehledy: { monthly: true } })).status, 200);
  await runScheduler(a);
  let opening = 20_000;
  for (const [i, [m, last]] of MONTHS.entries()) {
    const st = fioStatement({ no: i + 8, from: `${m}-01`, to: last, opening, rows: monthRows(m, last) });
    await importStatement(a, st.buf, `vypis-${m}.csv`);
    opening = st.closing;
  }
  const rises = () => ctx.col('recurring').list(r => r.rise);
  await until(() => rises().length === 2 && rises().every(r => r.queued === r.lastTxnId), 'zdražení odložené do konce tiché doby');
  assert.ok(rises().every(r => r.notified === null), 'odložené upozornění ještě není ohlášené');
  assert.ok(await until(() => ctx.col('reports').get('mesic-2026-11'), 'měsíční přehled'));
  assert.equal(env.ntfy.length, 0, 'v tiché době nic neodešlo');

  // restart v tiché době: nic se neztratí ani nezdvojí
  await a.restart();
  assert.equal((await a.unlock()).status, 200);
  await runScheduler(a, 60_000);
  await new Promise(r => { setTimeout(r, 300); });
  assert.equal(env.ntfy.length, 0);

  // konec tiché doby (11:05): odložené zdražení a měsíční přehled odejdou, každé jednou
  a.clock.set(Date.parse('2026-12-21T10:05:00.000Z'));
  if ((await a.get('/api/nastaveni')).status === 401) assert.equal((await a.unlock()).status, 200);
  await a.ctx.notify.flush();
  await runScheduler(a);
  await until(() => env.ntfy.length >= 2, 'upozornění po tiché době');
  assert.ok(a.ctx.col('reports').get('mesic-2026-11').notifiedAt, 'měsíční přehled ohlášený');
  await new Promise(r => { setTimeout(r, 200); });
  assert.equal(env.ntfy.length, 2, 'odložené zdražení (jedna souhrnná zpráva) a měsíční přehled');
  const after = env.ntfy.length;

  // další ranní běh hlídače odložené zdražení jen označí, znovu ho neposílá
  await runScheduler(a, Date.parse('2026-12-22T07:05:00.000Z') - a.clock());
  if ((await a.get('/api/nastaveni')).status === 401) assert.equal((await a.unlock()).status, 200);
  await runScheduler(a, 60_000);
  await until(() => a.ctx.col('recurring').list(r => r.rise).every(r => r.notified === r.lastTxnId), 'odložené zdražení označené jako ohlášené');
  await new Promise(r => { setTimeout(r, 200); });
  assert.equal(env.ntfy.length, after, 'nic se neposlalo podruhé');
});
