// Jedna věc = jedna položka: účet a docházející lék hlásí v Dnes, v Kalendáři a v ranním souhrnu jen jeden modul.
// Prevence a očkování mají v Dnes stejný stav jako na stránce Zdraví. Skutečné moduly, vymyšlená data, čas 21. 12. 2026.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import ucty from '../../finterm-terminal/hooks/moje/lib/mod/ucty.js';
import kalendar from '../../finterm-terminal/hooks/moje/lib/mod/kalendar.js';
import prehledy from '../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';
import zdravi from '../../finterm-terminal/hooks/moje/lib/mod/zdravi.js';
import { createTestApp } from './helpers.js';

async function ready(t) {
  const app = await createTestApp({ modules: [ukoly, ucty, kalendar, prehledy, zdravi] });
  t.after(app.close);
  await app.setup();
  return app;
}
const ok = r => { assert.equal(r.status, 200, r.text); return r.json; };
const dnes = async app => ok(await app.get('/api/dnes')).items;
const bill = (app, vendor, amount, due) => app.ctx.api.ucty.propose({ vendor, amount, due, currency: 'CZK', confirmed: true });

test('B-DEN-03: účet k úhradě je v Dnes, v Kalendáři i v ranním souhrnu jednou a „Zaplaceno“ ho uzavře', async t => {
  const app = await ready(t);
  const late = await bill(app, 'Vodárny Příklad', 1890, '2026-12-19');
  await bill(app, 'Odpady Příklad', 640, '2026-12-22');
  await bill(app, 'Pojišťovna Příklad', 900, '2026-12-27');
  await app.ctx.api.terminy.upsert({ sourceKey: 'doklad:op', title: 'Občanka', date: '2026-12-23', kind: 'doklad' });
  assert.equal(app.ctx.col('deadlines').count(), 4, 'hlídač termínů splatnost dál zná (upozornění předem)');

  const items = await dnes(app);
  assert.deepEqual(items.filter(i => /Příklad/.test(i.title)).map(i => [i.title, i.action.label]), [
    ['Zaplatit Vodárny Příklad', 'Zaplaceno'], ['Zaplatit Odpady Příklad', 'Zaplaceno'], ['Zaplatit Pojišťovna Příklad', 'Zaplaceno']]);
  assert.equal(items.filter(i => i.kind === 'termin').length, 1, 'ostatní termíny zůstávají');

  const cal = ok(await app.get('/api/kalendar?od=2026-12-14&do=2026-12-31')).items;
  assert.deepEqual(cal.map(i => [i.layer, i.title]).sort(), [['platby', 'Odpady Příklad'], ['platby', 'Pojišťovna Příklad'], ['platby', 'Vodárny Příklad'], ['terminy', 'Občanka']]);

  // účet za 6 dní se mezi „účty k úhradě“ (do 3 dnů) nepočítá, proto zůstává mezi termíny do týdne
  const { counts } = ok(await app.get('/api/prehledy/rano'));
  assert.deepEqual([counts.bills, counts.deadlines, counts.deadlinesOverdue], [2, 2, 0]);

  ok(await app.post(`/api/ucty/${late.id}/zaplaceno`));
  assert.equal((await dnes(app)).some(i => i.title.includes('Vodárny')), false);
});

test('B-DEN-03: docházející lék je v Dnes jednou; při zavřené soukromé části zůstane neutrální termín', async t => {
  const app = await ready(t);
  ok(await app.post('/api/zdravi/leky', { name: 'Lék Příklad', schedule: { rano: 1 }, stock: { count: 4, at: null }, since: '2026-01-01' }));
  await app.ctx.api.zdravi.syncDeadlines();
  assert.equal(app.ctx.col('deadlines').list(d => d.sourceKey.startsWith('lek:')).length, 1);
  assert.deepEqual((await dnes(app)).map(i => i.title), ['Dochází lék Lék Příklad']);
  app.ctx.vault.close('private');
  const locked = await dnes(app);
  assert.equal(locked.length, 1);
  assert.equal(locked[0].kind, 'termin');
  assert.doesNotMatch(JSON.stringify(locked), /Příklad/);
});

test('B-DEN-04: prevence a očkování v období nejsou v Dnes „po termínu“; po jeho konci ano, stejně jako ve Zdraví', async t => {
  const app = await ready(t);
  ok(await app.put('/api/zdravi/profil', { rev: null, birthDate: '1980-03-01', sex: 'M' }));
  ok(await app.post('/api/zdravi/ockovani', { disease: 'Tetanus', product: 'Tetanol pur', date: '2015-05-01' }));
  ok(await app.put('/api/zdravi/prevence/ZUB', { lastDone: '2026-01-11' }));
  await app.ctx.api.zdravi.syncDeadlines();
  const plan = ok(await app.get('/api/zdravi/prevence')).items.find(i => i.code === 'ZUB');
  assert.equal(plan.status, 'blizi-se');
  assert.ok(plan.dueFrom < '2026-12-21' && plan.dueBy > '2026-12-21');

  const health = (await dnes(app)).filter(i => i.kind === 'termin');
  assert.deepEqual(health.map(i => [i.title, i.urgency]).sort(), [['Očkování', 1], ['Preventivní prohlídka', 1]]);
  for (const i of health) { assert.match(i.sub, /^Zdraví · je čas od /); assert.doesNotMatch(i.sub, /po termínu/); }
  assert.match(health.find(i => i.title === 'Očkování').sub, /od 1\. 5\. 2025, nejpozději 1\. 5\. 2030$/);
  const over = ok(await app.get('/api/zdravi/prehled')).prevention;
  assert.deepEqual([over.bliziSe, over.poTerminu], [2, 0], 'přehled počítá prevenci i očkování');

  // po konci období je po termínu na obou místech
  ok(await app.put('/api/zdravi/prevence/ZUB', { lastDone: '2025-01-11' }));
  await app.ctx.api.zdravi.syncDeadlines();
  const late = (await dnes(app)).find(i => i.title === 'Preventivní prohlídka');
  assert.equal(late.urgency, 3);
  assert.match(late.sub, /po termínu/);
  assert.equal(ok(await app.get('/api/zdravi/prevence')).items.find(i => i.code === 'ZUB').status, 'po-terminu');
});

test('B-DEN-11: týdenní přehled počítá účet splatný v den, kdy vzniká', async t => {
  const app = await ready(t);
  await bill(app, 'Vodárny Příklad', 1890, '2026-12-19');
  await bill(app, 'Odpady Příklad', 640, '2026-12-21');
  await bill(app, 'Pojišťovna Příklad', 900, '2026-12-28');
  await bill(app, 'Daleko Příklad', 100, '2026-12-29');
  const { report } = ok(await app.get('/api/prehledy/nahled?typ=tyden'));
  assert.deepEqual([report.to, report.bills.due, report.bills.overdue], ['2026-12-21', 2, 1]);
  assert.deepEqual(report.bills.sums, [{ currency: 'CZK', amount: 1540 }]);
});
