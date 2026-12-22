// Přehledy – regrese z revize: tichá doba a restart (ranní a měsíční upozornění se neztratí), měsíční upozornění
// se skutečným modulem výdajů, výdaje počítané stejně jako modul Výdaje, ranní počty stejně jako kalendář a pošta,
// prošlé termíny zvlášť, FinTerm v auditu a odpojení s heslem.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import prehledy from '../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import kalendar from '../../finterm-terminal/hooks/moje/lib/mod/kalendar.js';
import posta from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

const HOOK = 'http://hooks.example.com/moje';
const at = s => Date.parse(s);

async function ready(t, { clock, modules }) {
  const app = await createTestApp({ modules, clock, fetchImpl: fakeFetch(() => ({ ok: true })) });
  t.after(app.close);
  await app.setup();
  return app;
}
const hooks = app => app.fetch.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.body).message);
/** Spustí naplánované úlohy v aktuálním čase hodin; po skoku hodin se znovu přihlásí (relace vyprší nečinností). */
async function runJobs(app) {
  if ((await app.get('/api/nastaveni')).status === 401) assert.equal((await app.unlock()).status, 200);
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
}
/** Počká, až podmínka platí (zápisy z posluchačů změn doběhnou chvíli po odpovědi); nejvýš 3 s. */
async function waitFor(fn, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 20));
  }
}
async function restartAt(app, ts) {
  app.clock.set(ts);
  await app.restart();
  assert.equal((await app.unlock()).status, 200);
}

test('ranní přehled nastavený do tiché doby: v tiché době se nic neoznačí, ani restart v noci ho neztratí', async t => {
  const clock = fakeClock(at('2026-12-21T04:30:00.000Z')); // 5:30 v Praze
  const app = await ready(t, { clock, modules: [ukoly, prehledy] });
  // výchozí tichá doba 22:00–07:00, ranní přehled v 6:00
  assert.equal((await app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK } }, brief: { enabled: true, time: '06:00' } })).status, 200);
  await app.post('/api/tasks', { title: 'Vyzvednout balík Jan Příklad', due: '2026-12-21', done: false });
  await runJobs(app);
  clock.set(at('2026-12-21T05:01:00.000Z')); // 6:01, tichá doba
  await runJobs(app);
  assert.deepEqual(hooks(app), []);
  assert.notEqual((await app.get('/api/prehledy')).json.brief.lastDay, '2026-12-21', 'v tiché době se den nezapíše');

  await restartAt(app, at('2026-12-21T05:30:00.000Z')); // restart v 6:30 (aktualizace, výpadek proudu)
  await runJobs(app);
  assert.deepEqual(hooks(app), []);
  clock.set(at('2026-12-21T06:02:00.000Z')); // 7:02, po tiché době
  await runJobs(app);
  clock.set(at('2026-12-21T06:40:00.000Z'));
  await runJobs(app);
  assert.deepEqual(hooks(app), ['Dnes: 1 úkol.'], 'po konci tiché doby přesně jednou');
  const s = (await app.get('/api/prehledy')).json.brief;
  assert.deepEqual([s.lastDay, s.lastStatus], ['2026-12-21', 'sent']);
});

test('měsíční přehled se skutečným modulem výdajů: bez výpisů upozornění 1. den, v tiché době počká i přes restart', async t => {
  const clock = fakeClock(at('2026-12-31T20:00:00.000Z')); // 31. 12. 21:00
  const app = await ready(t, { clock, modules: [ukoly, prehledy, vydaje] });
  assert.equal((await app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK } }, prehledy: { monthly: true } })).status, 200);
  await runJobs(app);
  clock.set(at('2027-01-01T05:10:00.000Z')); // 1. 1. 6:10, výchozí tichá doba do 7:00
  await runJobs(app);
  assert.ok(app.ctx.col('reports').get('mesic-2026-12'), 'přehled za prosinec vznikl');
  assert.deepEqual(hooks(app), [], 'v tiché době nic');

  await restartAt(app, at('2027-01-01T05:40:00.000Z'));
  await runJobs(app);
  clock.set(at('2027-01-01T06:05:00.000Z')); // 7:05
  await runJobs(app);
  clock.set(at('2027-01-01T07:00:00.000Z'));
  await runJobs(app);
  assert.deepEqual(hooks(app), ['Měsíční přehled je připravený: splněno 0 úkolů, 0 na další týden.']);
});

test('měsíční přehled, když výpisy nahráváte: 1. den nic, upozornění jednou po importu výpisu za měsíc', async t => {
  // výpis za listopad nahraný ještě v listopadu (za běžící měsíc se nic neohlašuje)
  const clock = fakeClock(at('2026-11-30T20:00:00.000Z'));
  const app = await ready(t, { clock, modules: [ukoly, prehledy, vydaje] });
  await app.put('/api/nastaveni', { notify: { channel: 'webhook', webhook: { url: HOOK }, quietFrom: '', quietTo: '' }, prehledy: { monthly: true } });
  const sums = app.ctx.col('monthSummary');
  await sums.put({ id: '2026-11', month: '2026-11', income: 1, expenses: 1, left: 0, count: 3, complete: true });
  await runJobs(app);
  clock.set(at('2026-12-31T20:00:00.000Z'));
  await runJobs(app);
  clock.set(at('2027-01-01T06:10:00.000Z'));
  await runJobs(app);
  assert.ok(app.ctx.col('reports').get('mesic-2026-12'));
  assert.deepEqual(hooks(app), [], 'čeká se na výpis za prosinec');
  clock.set(at('2027-01-03T09:00:00.000Z'));
  await runJobs(app);
  await sums.put({ id: '2026-12', month: '2026-12', income: 1, expenses: 1, left: 0, count: 3, complete: true });
  await waitFor(() => hooks(app).length > 0);
  await runJobs(app);
  assert.deepEqual(hooks(app), ['Měsíční přehled je připravený: splněno 0 úkolů, 0 na další týden.']);
  await sums.put({ id: '2026-12', month: '2026-12', income: 2, expenses: 1, left: 1, count: 4, complete: true });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(hooks(app).length, 1, 'jen jednou');
});

test('výdaje v přehledu se počítají stejně jako v modulu Výdaje (vratka, investice, zaúčtování)', async t => {
  const clock = fakeClock(at('2026-12-21T09:00:00.000Z'));
  const app = await ready(t, { clock, modules: [ukoly, prehledy, vydaje] });
  const acc = await app.ctx.col('accounts').put({ name: 'Běžný', currency: 'CZK', own: true });
  const base = { accountId: acc.id, importId: acc.id, currency: 'CZK', kind: 'karta' };
  const rows = [
    { date: '2026-12-02', amount: 40000, category: 'mzda' },
    { date: '2026-12-05', amount: -2000, category: 'potraviny' },
    { date: '2026-12-06', amount: 500, category: 'potraviny', kind: 'karta-vratka' },
    { date: '2026-12-10', amount: -10000, category: 'investice', kind: 'prevod' },
    { date: '2026-12-11', amount: -3000, category: 'prevod', kind: 'prevod' },
    { date: '2026-12-12', amount: -700, category: 'restaurace', excluded: true },
    { date: '2026-11-30', booked: '2026-12-01', amount: -800, category: 'restaurace' },
  ];
  await app.ctx.col('txns').putMany(rows.map((r, i) => ({ ...base, key: `k${i}`, n: i + 1, booked: r.date, czk: r.amount, ...r })));

  const compare = async () => {
    const v = (await app.get('/api/vydaje/mesic?m=2026-12')).json;
    const p = (await app.get('/api/prehledy/nahled?typ=mesic')).json.live.expenses;
    assert.deepEqual({ income: p.income, spent: p.spent, balance: p.balance }, { income: v.income, spent: v.expenses, balance: v.left }, 'stejná čísla jako stránka Výdaje');
    return p;
  };
  let p = await compare();
  assert.deepEqual({ income: p.income, spent: p.spent, balance: p.balance, savings: p.savings }, { income: 40000, spent: 1500, balance: 38500, savings: 10000 });
  assert.deepEqual(p.categories, [{ name: 'Potraviny', amount: 1500 }], 'investice a převod nejsou výdaj, vratka snižuje kategorii');
  assert.equal(p.count, 5, 'vyřazený pohyb a pohyb z listopadu se nepočítají');

  // pohyb provedený 30. 11., zaúčtovaný 1. 12.: podle nastavení modulu výdajů patří do prosince
  assert.equal((await app.put('/api/nastaveni', { vydaje: { monthBy: 'zauctovano' } })).status, 200);
  p = await compare();
  assert.equal(p.spent, 2300);
  assert.ok(p.categories.some(c => c.name.startsWith('Restaurace') && c.amount === 800));
});

test('ranní počty jako v modulech: vícedenní událost, vypnutý kalendář, zpravodaj, odložená zpráva, prošlý termín', async t => {
  const clock = fakeClock(at('2026-12-21T06:00:00.000Z')); // 7:00 v Praze
  const app = await ready(t, { clock, modules: [ukoly, prehledy, kalendar, posta] });
  const cal = app.ctx.col('calendars');
  const on = await cal.put({ kind: 'mistni', name: 'Zapnutý', color: 'c1', enabled: true, state: 'ok' });
  const off = await cal.put({ kind: 'mistni', name: 'Vypnutý', color: 'c2', enabled: false, state: 'ok' });
  const ev = (c, title, start, end, allDay, ref, extra = {}) => ({ calendarId: c.id, title, allDay, start, end, source: { type: 'mistni', ref }, ...extra });
  await app.ctx.col('events').putMany([
    ev(on, 'Dovolená', '2026-12-20', '2026-12-24', true, 'a'),
    ev(on, 'Porada', '2026-12-21T09:00:00.000Z', '2026-12-21T10:00:00.000Z', false, 'b'),
    ev(off, 'Ze skrytého kalendáře', '2026-12-21T10:00:00.000Z', '2026-12-21T11:00:00.000Z', false, 'c'),
    ev(off, 'Také ze skrytého', '2026-12-21T14:00:00.000Z', '2026-12-21T15:00:00.000Z', false, 'f'),
    ev(on, 'Odmítnutá', '2026-12-21T12:00:00.000Z', '2026-12-21T13:00:00.000Z', false, 'd', { declined: true }),
    ev(on, 'Zítra', '2026-12-22T09:00:00.000Z', '2026-12-22T10:00:00.000Z', false, 'e'),
  ]);
  const base = { sourceId: 'src1', dir: 'in', from: { name: 'A', addr: 'a@example.com' }, to: [], cc: [], files: [], subject: 'S', at: '2026-12-20T08:00:00.000Z', state: 'nova' };
  await app.ctx.col('mails').putMany([
    { ...base, remoteId: '1', threadId: '1' },
    { ...base, remoteId: '2', threadId: '2', ai: { status: 'hotovo', category: 'newsletter' } },
    { ...base, remoteId: '7', threadId: '7', ai: { status: 'hotovo', category: 'newsletter' } },
    { ...base, remoteId: '3', threadId: '3', state: 'odlozena', snoozeUntil: '2026-12-20T10:00:00.000Z' },
    { ...base, remoteId: '4', threadId: '4', state: 'odlozena', snoozeUntil: '2026-12-28T10:00:00.000Z' },
    { ...base, remoteId: '5', threadId: '5', bulk: true },
    { ...base, remoteId: '6', threadId: '6', dir: 'out' },
  ]);
  await app.ctx.api.terminy.upsert({ sourceKey: 'smlouva:stara', title: 'Zapomenutá výpověď', date: '2026-09-01', kind: 'smlouva' });

  const r = (await app.get('/api/prehledy/rano')).json;
  assert.equal(r.counts.events, 2, 'vícedenní dovolená a porada; ne vypnutý kalendář, odmítnutá ani zítřejší');
  assert.equal(r.counts.mails, (await app.get('/api/posta/pocet')).json.open);
  assert.equal(r.counts.mails, 2);
  assert.equal(r.counts.deadlines, 0, 'prošlý termín není „do týdne“');
  assert.equal(r.counts.deadlinesOverdue, 1);
  assert.equal(r.text, 'Dnes: 2 schůzky, 1 termín po termínu, 2 e-maily k vyřízení.');

  await app.ctx.api.terminy.upsert({ sourceKey: 'doklad:op', title: 'Občanka', date: '2026-12-24', kind: 'doklad' });
  assert.match((await app.get('/api/prehledy/rano')).json.text, /1 termín do týdne \(1 po termínu\)/);

  // týdenní přehled: události příští týden jen ze zapnutých kalendářů, k vyřízení jako v Poště
  const w = (await app.get('/api/prehledy/nahled?typ=tyden')).json.report;
  assert.equal(w.calendar.next, 2, 'dovolená zasahuje do 22.–24. 12. a zítřejší událost');
  assert.equal(w.mail.waiting, 2);
});
