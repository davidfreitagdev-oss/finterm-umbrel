// Převzetí API jádra ve Výdajích: přepočet kategorií a kurzy ČNB dávkou přes col.patchMany (tisíce pohybů jednoho
// obchodníka = jeden zápis do deníku) a hlídač zdražení nad výsledkem ctx.notify {sent, reason}: odložené upozornění
// (tichá doba) se po restartu neposílá podruhé. Vymyšlená data, žádná síť, falešné hodiny.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import vydaje from '../../finterm-terminal/hooks/moje/lib/mod/vydaje.js';
import ucty from '../../finterm-terminal/hooks/moje/lib/mod/ucty.js';
import { createTestApp, fakeFetch } from './helpers.js';

const until = async (fn, what, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`nedočkal jsem se: ${what}`);
    await new Promise(r => { setTimeout(r, 20); });
  }
};

const fakes = {
  name: 'nahrady',
  init(ctx) {
    ctx.api.dokumenty = { add: async () => ({ id: 'x', duplicate: false }) };
    ctx.api.ai = { enabled: () => false, readDocument: async () => ({ ok: true }), categorize: async () => ({ queued: 0 }) };
  },
};

/** Náhrada ctx.notify: zapisuje volání, odpovídá podle `state.reply`; tichou dobu a frontu řídí `state.quiet` a `state.deferred`. */
function fakeNotify(a, state) {
  const real = a.ctx.notify;
  a.ctx.notify = Object.assign(async (kind, o) => { state.notes.push({ kind, ...o }); return state.reply; }, {
    stop: () => real.stop(), quiet: () => state.quiet, status: () => ({ deferred: state.deferred }),
  });
}

async function app(t, { fetchImpl } = {}) {
  const a = await createTestApp({ modules: [fakes, vydaje, ucty], fetchImpl });
  t.after(a.close);
  await a.setup();
  a.state = { notes: [], reply: { sent: true, reason: null, status: 'sent', results: [] }, quiet: false, deferred: 0 };
  fakeNotify(a, a.state);
  a.importAndSave = async (buf, account = { name: 'Běžný' }) => {
    const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'vypis.csv' }, timeout: 60_000 });
    assert.equal(p.status, 200, p.text);
    const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0, account }] }, { timeout: 60_000 });
    assert.equal(s.status, 200, s.text);
    return s.json;
  };
  return a;
}

/** Počítá zápisy (otevření k připsání) do deníku kolekce. */
function countAppends(t, name) {
  const original = fsp.open;
  const counter = { n: 0 };
  fsp.open = async (file, flags, ...rest) => {
    if (/[\\/]txns\.log$/.test(String(file)) && name === 'txns' && (flags === 'r+' || flags === 'wx+')) counter.n++;
    return original(file, flags, ...rest);
  };
  t.after(() => { fsp.open = original; });
  return counter;
}

const pad = n => String(n).padStart(2, '0');
const HEAD = '"Zdrojový účet";"Datum";"Objem";"Měna";"Protiúčet";"Kód banky";"Zpráva pro příjemce";"Poznámka";"Typ"';
/** Karetní platby jednoho vymyšleného obchodníka ve zvolené měně. */
const cards = (n, { currency = 'CZK', merchant = 'OBCHOD PRIKLAD', month: only = null } = {}) => Buffer.from([HEAD, ...Array.from({ length: n }, (_, i) => {
  const day = 1 + (i % 28), month = only ?? 1 + Math.floor(i / 28) % 12, v = 100 + i;
  return `"2900000001";"${pad(day)}.${pad(month)}.2026";"-${v}";"${currency}";"";"";"Nákup: ${merchant}, PRAHA, CZ, dne ${day}.${month}.2026, částka  ${v}.00 ${currency}";"";"Karetní transakce"`;
})].join('\n'), 'utf8');

test('pravidlo kategorie pro obchodníka se stovkami plateb: přepočet jedním zápisem do deníku (převzetí)', async t => {
  const N = 400;
  const a = await app(t);
  assert.equal((await a.importAndSave(cards(N))).added, N);
  await new Promise(r => { setTimeout(r, 300); }); // práce po importu doběhne
  const writes = countAppends(t, 'txns');
  const t0 = performance.now();
  const r = await a.post('/api/vydaje/pravidla', { match: 'merchant', value: 'OBCHOD PRIKLAD', category: 'nakupy' }, { timeout: 60_000 });
  const ms = Math.round(performance.now() - t0);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.applied, N);
  assert.equal(a.ctx.col('txns').list(x => x.category === 'nakupy' && x.by === 'pravidlo').length, N);
  t.diagnostic(`přepočet ${N} pohybů: ${writes.n} zápisů do deníku, ${ms} ms`);
  assert.ok(writes.n <= 1, `zápisů do deníku: ${writes.n}`);
});

test('pravidlo kategorie: pohyb, který uživatel mezitím změnil, přepočet nepřepíše (převzetí)', async t => {
  const a = await app(t);
  await a.importAndSave(cards(3));
  await new Promise(r => { setTimeout(r, 300); });
  const txns = a.ctx.col('txns');
  const [first] = txns.list();
  const own = await a.post(`/api/vydaje/pohyby/${first.id}`, { rev: first.rev, category: 'domacnost' });
  assert.equal(own.status, 200, own.text);
  const r = await a.post('/api/vydaje/pravidla', { match: 'merchant', value: 'OBCHOD PRIKLAD', category: 'nakupy' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([txns.get(first.id).category, txns.get(first.id).by], ['domacnost', 'uzivatel']);
  assert.equal(txns.list(x => x.category === 'nakupy').length, 2);
});

test('kurzy ČNB pro stovky plateb v cizí měně: jeden zápis do deníku (převzetí)', async t => {
  const N = 300;
  const CNB = '05.06.2026 #108\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|24,330\n';
  const fetchImpl = fakeFetch(url => (url.startsWith('https://www.cnb.cz/') ? new Response(CNB) : null));
  const a = await app(t, { fetchImpl });
  const writes = countAppends(t, 'txns');
  assert.equal((await a.importAndSave(cards(N, { currency: 'EUR', month: 6 }), { name: 'Účet v eurech', currency: 'EUR' })).added, N);
  await until(() => a.ctx.col('txns').list(x => x.czk === null).length === 0, 'kurzy');
  const one = a.ctx.col('txns').list()[0];
  assert.deepEqual([one.rateSource, one.rate], ['cnb', 24.33]);
  t.diagnostic(`import a kurzy ${N} pohybů: ${writes.n} zápisů do deníku`);
  // uložení výpisu + kurzy (kurzy ČNB se doplňují za posledních 60 dní s platbou); dřív jeden zápis na každý pohyb
  assert.ok(writes.n <= 4, `zápisů do deníku: ${writes.n}`);
});

const netflix = amounts => Buffer.from([HEAD, ...amounts.map(([d, v]) => `"2900000001";"${d}";"-${v}";"CZK";"";"";"Nákup: NETFLIX.COM, AMSTERDAM, NL, dne ${d}, částka  ${v}.00 CZK";"";"Karetní transakce"`)].join('\n'), 'utf8');

test('hlídač zdražení: upozornění odložené v tiché době se po restartu znovu neposílá a po odeslání fronty se označí (převzetí)', async t => {
  const a = await createTestApp({ modules: [fakes, vydaje, ucty] });
  t.after(a.close);
  await a.setup();
  const state = { notes: [], reply: { sent: false, reason: 'quiet', status: 'deferred', results: [] }, quiet: true, deferred: 1 };
  fakeNotify(a, state);
  const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: netflix([['05.08.2026', 199], ['05.09.2026', 199], ['06.10.2026', 199], ['05.11.2026', 259]]), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'vypis.csv' } });
  assert.equal((await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: [{ index: 0 }] })).status, 200);
  const hlidac = () => state.notes.filter(n => n.kind === 'vydaje.hlidac');
  await until(() => hlidac().length === 1, 'první pokus');
  const rec = () => a.ctx.col('recurring').list().find(r => r.rise);
  await until(() => rec()?.queued, 'zapamatováno jako odložené');
  assert.equal(rec().notified, null, 'odložené ještě není odeslané');
  assert.equal(rec().queued, rec().lastTxnId);

  const morning = async () => {
    a.clock.tick(24 * 3600_000);
    assert.equal((await a.unlock()).status, 200);
    a.app.scheduler.tick();
    await a.app.scheduler.idle();
    await new Promise(r => { setTimeout(r, 200); });
  };
  // další běh pořád v tiché době (fronta čeká): neposílá znovu a neoznačí
  await morning();
  assert.equal(hlidac().length, 1, 'odložené se během tiché doby neposílá podruhé');
  assert.equal(rec().notified, null);

  // restart: jádro zapomnělo odeslané klíče, fronta odešla po otevření části; hlídač už nic neposílá
  await a.restart();
  Object.assign(state, { reply: { sent: true, reason: null, status: 'sent', results: [] }, quiet: false, deferred: 0 });
  fakeNotify(a, state);
  await morning();
  assert.equal(hlidac().length, 1, 'po restartu bez druhého upozornění');
  await until(() => rec().notified === rec().lastTxnId, 'označeno jako odeslané');
  await morning();
  assert.equal(hlidac().length, 1);
});

test('hlídač zdražení: odpověď „duplicate“ (totéž znění už odešlo) se označí jako odeslané, „error“ ne (převzetí)', async t => {
  const a = await app(t);
  a.state.reply = { sent: false, reason: 'error', status: 'failed', results: [] };
  await a.importAndSave(netflix([['05.08.2026', 199], ['05.09.2026', 199], ['06.10.2026', 199], ['05.11.2026', 259]]), undefined);
  const hlidac = () => a.state.notes.filter(n => n.kind === 'vydaje.hlidac');
  await until(() => hlidac().length === 1, 'první pokus');
  const rec = () => a.ctx.col('recurring').list().find(r => r.rise);
  await until(() => rec(), 'opakovaná platba');
  await new Promise(r => { setTimeout(r, 100); });
  assert.deepEqual([rec().notified, rec().queued], [null, null], 'chyba odeslání: nic se neoznačí');
  a.state.reply = { sent: false, reason: 'duplicate', status: 'duplicate', results: [] };
  a.clock.tick(24 * 3600_000);
  assert.equal((await a.unlock()).status, 200);
  a.app.scheduler.tick();
  await a.app.scheduler.idle();
  await until(() => rec().notified === rec().lastTxnId, 'označeno');
  assert.equal(hlidac().length, 2);
});
