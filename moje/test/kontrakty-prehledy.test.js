// Kontrakt Přehledy ↔ Pošta a Kalendář se skutečnými moduly: počty e-mailů k vyřízení a schůzek počítá modul, který
// pravidla vlastní (posta.todoCount, kalendar.count); Přehledy je jen volají. Bez modulu sekce chybí. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import prehledy from '../../finterm-terminal/hooks/moje/lib/mod/prehledy.js';
import kalendar from '../../finterm-terminal/hooks/moje/lib/mod/kalendar.js';
import posta from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

async function ready(t, modules, now = '2026-12-21T06:00:00.000Z') {
  const app = await createTestApp({ modules, clock: fakeClock(Date.parse(now)), fetchImpl: fakeFetch(() => ({ ok: true })) });
  t.after(app.close);
  await app.setup();
  return app;
}

test('Přehledy počítají e-maily a schůzky přes posta.todoCount a kalendar.count, stejně jako Dnes v Kalendáři (revize)', async t => {
  // 7:00:30 v Praze; připomínka bez délky v 7:00:00 je v Kalendáři (Dnes) ještě minutu vidět
  const app = await ready(t, [ukoly, prehledy, kalendar, posta], '2026-12-21T06:00:30.000Z');
  assert.equal(typeof app.ctx.api.posta?.todoCount, 'function');
  assert.equal(typeof app.ctx.api.kalendar?.count, 'function');
  const cal = await app.ctx.col('calendars').put({ kind: 'mistni', name: 'Moje', color: 'c1', enabled: true, state: 'ok' });
  const ev = (title, start, end, allDay, ref) => ({ calendarId: cal.id, title, allDay, start, end, source: { type: 'mistni', ref } });
  await app.ctx.col('events').putMany([
    ev('Připomínka: vzít léky', '2026-12-21T06:00:00.000Z', '2026-12-21T06:00:00.000Z', false, 'a'),
    ev('Porada', '2026-12-21T09:00:00.000Z', '2026-12-21T10:00:00.000Z', false, 'b'),
    ev('Výlet', '2026-12-26', '2026-12-28', true, 'c'),
  ]);
  const base = { sourceId: 'src1', dir: 'in', from: { name: 'A', addr: 'a@example.com' }, to: [], cc: [], files: [], subject: 'S', at: '2026-12-20T08:00:00.000Z', state: 'nova' };
  await app.ctx.col('mails').putMany([
    { ...base, remoteId: '1', threadId: '1' },
    { ...base, remoteId: '2', threadId: '2', bulk: true },
    { ...base, remoteId: '3', threadId: '3', state: 'vyrizena' },
  ]);

  const dnes = (await app.get('/api/dnes')).json.items.filter(i => i.kind === 'schuzka');
  const rano = (await app.get('/api/prehledy/rano')).json.counts;
  const now = app.clock();
  assert.equal(rano.mails, app.ctx.api.posta.todoCount({ now }));
  assert.equal(rano.mails, 1);
  assert.equal(rano.events, app.ctx.api.kalendar.count('2026-12-21', '2026-12-22', { notBefore: now }));
  assert.equal(rano.events, dnes.filter(i => !/^zítra/.test(i.sub ?? '')).length, 'stejně jako Dnes v Kalendáři');
  assert.equal(rano.events, 2, 'připomínka (ještě minutu) a porada');

  const week = (await app.get('/api/prehledy/nahled?typ=tyden')).json.report;
  assert.equal(week.mail.waiting, 1);
  assert.equal(week.calendar.next, app.ctx.api.kalendar.count('2026-12-22', '2026-12-29'));
  assert.equal(week.calendar.next, 1, 'výlet v příštím týdnu');
  assert.throws(() => app.ctx.api.kalendar.count('včera', '2026-12-22'), TypeError);
});

test('Přehledy bez Pošty a Kalendáře: sekce e-mailů a schůzek chybí, nic nespadne', async t => {
  const app = await ready(t, [ukoly, prehledy]);
  const rano = (await app.get('/api/prehledy/rano')).json.counts;
  assert.equal('mails' in rano, false);
  assert.equal('events' in rano, false);
  const week = (await app.get('/api/prehledy/nahled?typ=tyden')).json.report;
  assert.equal(week.mail, undefined);
  assert.equal(week.calendar, undefined);
});
