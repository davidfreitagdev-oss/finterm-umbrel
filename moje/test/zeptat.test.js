// Zeptat se: hledání vždy, s AI odpověď jen z očíslovaných úryvků a s citacemi; bez citace se neukazuje jako fakt.
import test from 'node:test';
import assert from 'node:assert/strict';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import zeptat, { searchQuery } from '../../finterm-terminal/hooks/moje/lib/mod/zeptat.js';
import { createTestApp } from './helpers.js';
import { connectWorkerSim } from './worker-sim.mjs';
import { taskOf, materialOf, until } from './fixtures/ai/moduly.mjs';

/** Malý modul se záznamy k hledání (vymyšlené návštěvy a účty). */
function zaznamy() {
  return {
    name: 'zaznamy-test',
    init(ctx) {
      ctx.collection('navstevy', { comp: 'private', schema: { type: 'object', additionalProperties: true, properties: {} } });
      ctx.searchable('navstevy', r => ({ title: r.title, text: r.text, date: r.date, kind: 'zdravi', link: `#/zdravi/casova-osa/${r.id}` }));
    },
  };
}

async function app(t, worker) {
  const a = await createTestApp({ modules: [zaznamy(), ai, zeptat] });
  t.after(a.close);
  await a.setup();
  const col = a.ctx.col('navstevy');
  await col.put({ id: 'z1', title: 'Zubní prohlídka', text: 'Preventivní prohlídka u zubaře MUDr. Příklad, bez nálezu. Zaplaceno 450 Kč.', date: '2026-09-14' });
  await col.put({ id: 'z2', title: 'Praktický lékař', text: 'Kontrola tlaku 128/82, vše v pořádku.', date: '2026-10-02' });
  const sim = worker ? await connectWorkerSim(a, worker) : null;
  if (sim) t.after(sim.stop);
  return { a, sim, ctx: a.ctx };
}

const waitDone = (a, id) => until(async () => { const r = (await a.get(`/api/zeptat/${id}`)).json; return ['ceka', 'bezi'].includes(r.ai.status) ? null : r; });

test('dotaz pro hledání: bez slov otázky, jinak celá otázka', () => {
  assert.equal(searchQuery('Kdy jsem byl naposledy u zubaře?'), 'zubaře');
  assert.equal(searchQuery('Kolik stála prohlídka?'), 'stála prohlídka');
  assert.equal(searchQuery('kdy a kde'), 'kdy a kde');
});

test('bez AI počítače: úryvky se uloží, odpověď nevznikne', async t => {
  const { a, ctx } = await app(t);
  const r = await a.post('/api/zeptat', { q: 'Kdy jsem byl naposledy u zubaře?' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ai.status, 'vypnuto');
  assert.equal(r.json.aiEnabled, undefined);
  assert.equal(r.json.answer, null);
  assert.equal(r.json.hits[0].title, 'Zubní prohlídka');
  assert.equal(r.json.hits[0].link, '#/zdravi/casova-osa/z1');
  assert.equal(r.json.hits[0].n, 1);
  assert.equal(typeof r.json.hits[0].snippet, 'string');
  assert.equal(ctx.jobs.status().waiting, 0);
  assert.equal((await a.post('/api/zeptat', { q: '' })).status, 422);
  assert.equal((await a.post('/api/zeptat', { q: 'x'.repeat(301) })).status, 422);
  assert.equal((await a.post('/api/zeptat', { q: 'ok', ai: true })).status, 422);
});

test('s AI: odpověď s citacemi; neexistující citace a neověřená čísla se označí', async t => {
  const asked = [];
  const { a, sim } = await app(t, { llm: async input => { asked.push(input); return JSON.stringify({ answer: 'Naposledy jste byl u zubaře 14. 9. 2026 a zaplatil jste 540 Kč.', cites: [1, 7], notFound: false }); } });
  const r = (await a.post('/api/zeptat', { q: 'Kdy jsem byl naposledy u zubaře?' })).json;
  assert.equal(r.ai.status, 'ceka');
  await sim.done(1);
  const done = await waitDone(a, r.id);
  assert.equal(taskOf(asked[0]), 'ask');
  assert.match(asked[0].messages.at(-1).content, /^Otázka majitele: Kdy jsem byl naposledy u zubaře\?/);
  assert.match(materialOf(asked[0]).text, /^\[1\] Zubní prohlídka \(2026-09-14\)/);
  assert.equal(done.ai.status, 'hotovo');
  assert.deepEqual(done.cites, [1]);
  assert.equal(done.answer, 'Naposledy jste byl u zubaře 14. 9. 2026 a zaplatil jste [neověřený údaj] Kč.');
  assert.deepEqual(done.unsure.sort(), ['answer', 'cites']);
  assert.equal(done.notFound, false);
  const list = (await a.get('/api/zeptat')).json;
  assert.equal(list.items.length, 1);
  assert.equal(list.aiEnabled, true);
});

test('s AI: „v datech jsem to nenašel“ je platná odpověď bez citací; bez úryvků se AI vůbec neptá', async t => {
  const { a, sim } = await app(t, { llm: async () => JSON.stringify({ answer: '', cites: [2], notFound: true }) });
  const none = (await a.post('/api/zeptat', { q: 'Jaké mám číslo pasu?' })).json;
  assert.deepEqual([none.hits, none.answer, none.notFound, none.ai.status], [[], 'V datech jsem to nenašel.', true, 'hotovo']);
  const r = (await a.post('/api/zeptat', { q: 'Kdo mi dělal prohlídku u zubaře?' })).json;
  assert.ok(r.hits.length >= 1);
  await sim.done(1);
  const done = await waitDone(a, r.id);
  assert.deepEqual([done.answer, done.cites, done.notFound], ['V datech jsem to nenašel.', [], true]);
  assert.equal(sim.log.length, 1, 'otázka bez úryvků AI počítač nezatížila');
});

test('historie: znovu, do koše, obnovit, natrvalo jen s heslem, smazat vše', async t => {
  const { a } = await app(t);
  const one = (await a.post('/api/zeptat', { q: 'Kontrola tlaku' })).json;
  const two = (await a.post('/api/zeptat', { q: 'Zubní prohlídka' })).json;
  const again = await a.post(`/api/zeptat/${one.id}/znovu`, {});
  assert.equal(again.status, 200);
  assert.equal((await a.del(`/api/zeptat/${one.id}`)).status, 200);
  assert.deepEqual((await a.get('/api/zeptat')).json.items.map(x => x.id), [two.id]);
  assert.equal((await a.get('/api/zeptat?smazane=1')).json.items.length, 1);
  assert.equal((await a.post(`/api/zeptat/${one.id}/obnovit`, {})).status, 200);
  await a.del(`/api/zeptat/${one.id}`);
  assert.equal((await a.del(`/api/zeptat/${one.id}/natrvalo`)).json.code, 'SUDO');
  await a.sudo();
  assert.equal((await a.del(`/api/zeptat/${one.id}/natrvalo`)).status, 200);
  assert.equal((await a.del('/api/zeptat')).json.count, 1);
  assert.equal((await a.get('/api/zeptat')).json.items.length, 0);
});
