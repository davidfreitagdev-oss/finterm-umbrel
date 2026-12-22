// Opravy revize modulů (část B) – Účty: párování plateb z výpisu. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import ucty from '../../finterm-terminal/hooks/moje/lib/mod/ucty.js';
import { createTestApp } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bank');
const until = async (fn, what, ms = 6000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`nedočkal jsem se: ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
};

async function app(t) {
  const removed = [];
  const fake = { name: 'nahrady', init(ctx) { ctx.api.terminy = { upsert: async () => {}, remove: async k => { removed.push(k); } }; } };
  const a = await createTestApp({ modules: [fake, vydaje, ucty] });
  t.after(a.close);
  await a.setup();
  a.removed = removed;
  a.propose = input => a.ctx.api.ucty.propose(input);
  a.bill = async id => (await a.get(`/api/ucty/${id}`)).json;
  // kb-plus.csv: 15. 6. 2026 inkaso -499,50 Kč, VS 5500123, na účet 2000000009/0300 (O2)
  a.importKb = async () => {
    const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: fs.readFileSync(path.join(DIR, 'kb-plus.csv')), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'kb-plus.csv' } });
    assert.equal(p.status, 200, p.text);
    const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account: { name: 'KB' } }] });
    assert.equal(s.status, 200, s.text);
  };
  return a;
}

test('M3-U1: platba na účet jednoho dodavatele nezaplatí účet jiného dodavatele se stejným VS a částkou', async t => {
  const a = await app(t);
  const o2 = await a.propose({ vendor: 'O2 Czech Republic', amount: 499.5, vs: '5500123', due: '2026-06-20', account: '2000000009/0300', confirmed: true });
  const voda = await a.propose({ vendor: 'Vodárny Příklad', amount: 499.5, vs: '5500123', due: '2026-06-15', account: '19-2000145399/0800', confirmed: true });
  assert.deepEqual([o2.state, voda.state], ['kuhrade', 'kuhrade']);
  await a.importKb();
  const paid = await until(async () => [await a.bill(o2.id), await a.bill(voda.id)].find(b => b.state === 'zaplaceno'), 'spárování');
  assert.equal(paid.id, o2.id, 'zaplatit se má účet dodavatele, na jehož účet platba šla');
  const [b1, b2] = [await a.bill(o2.id), await a.bill(voda.id)];
  assert.deepEqual([b1.state, b1.paidBy, !!b1.txnId], ['zaplaceno', 'vypis', true]);
  assert.deepEqual([b2.state, b2.txnId ?? null], ['kuhrade', null], 'účet s jiným číslem účtu zůstane k úhradě');
  assert.ok(!a.removed.includes(`ucet:${voda.id}`), 'splatnost nezaplaceného účtu z Termínů nezmizí');
});

for (const [label, account] of [['IBAN', 'CZ0603000000002000000009'], ['bez kódu banky', '2000000009'], ['s předčíslím, které výpis neuvádí', '19-2000000009/0300'], ['bez čísla účtu', null]]) {
  test(`M3-U1: stejný účet v jiném zápisu (${label}) platbu spáruje dál`, async t => {
    const a = await app(t);
    const r = await a.propose({ vendor: 'O2 Czech Republic', amount: 499.5, vs: '5500123', due: '2026-06-15', account, confirmed: true });
    assert.equal(r.state, 'kuhrade');
    await a.importKb();
    const bill = await until(async () => { const b = await a.bill(r.id); return b.state === 'zaplaceno' && b; }, 'spárování');
    assert.equal(bill.paidBy, 'vypis');
  });
}
