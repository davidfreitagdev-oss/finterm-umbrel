// Obálka pro blízké: čtení a změny jen se sudo, předvyplnění z cizích kolekcí, varování před hesly, tisk a revize.
import test from 'node:test';
import assert from 'node:assert/strict';
import obalka, { secretHints } from '../../finterm-terminal/hooks/moje/lib/mod/obalka.js';
import { createTestApp, fakeClock } from './helpers.js';

const ANY = { type: 'object', properties: {}, additionalProperties: true };

/** Náhrada modulů Zdraví, Dokumenty a Úkoly: jejich kolekce s ukázkovými daty a termíny v ctx.api. */
function stubs({ terms = true } = {}) {
  const calls = { terms: new Map(), removed: [] };
  const mod = {
    name: 'nahrady',
    init(ctx) {
      ctx.collection('healthProfile', { comp: 'private', schema: ANY });
      ctx.collection('documents', { comp: 'private', schema: ANY, trash: true });
      if (terms) ctx.api.terminy = { upsert: async t => { calls.terms.set(t.sourceKey, t); }, remove: async k => { calls.terms.delete(k); calls.removed.push(k); } };
    },
  };
  return { mod, calls };
}

async function ready(t, opts = {}) {
  const s = stubs(opts);
  const app = await createTestApp({ modules: [s.mod, obalka], ...(opts.clock ? { clock: opts.clock } : {}) });
  t.after(app.close);
  const { recoveryKey } = await app.setup();
  await app.ctx.col('healthProfile').put({
    id: 'me',
    emergencyContacts: [{ name: 'Jana Příkladová', relation: 'manželka', phone: '+420 600 000 001' }, { name: 'Petr Příklad', relationship: 'bratr', tel: '600 000 002', email: 'petr@example.com' }],
    gp: { name: 'MUDr. Ukázka', phone: '600 000 003' },
  });
  await app.ctx.col('documents').putMany([
    { title: 'Nájemní smlouva', kind: 'smlouva', issuer: 'Bytové družstvo Ukázka', state: 'potvrzeno' },
    { title: 'Pojištění domácnosti', kind: 'pojistka', validTo: '2027-06-30', state: 'potvrzeno' },
    { title: 'Účtenka za kávu', kind: 'uctenka', state: 'potvrzeno' },
    { title: 'Návrh AI', kind: 'smlouva', state: 'navrh' },
  ]);
  return { app, recoveryKey, ...s };
}

const SECTIONS = {
  klic: 'Vytištěný klíč je v trezoru v ložnici, obálka s nápisem Moje.',
  smlouvy: 'Nájemní smlouva – originál v šanonu Byt.',
  ucty: 'Banka Ukázka: běžný účet 123456789/0800 a IBAN CZ65 0800 0000 1920 0014 5399.',
  digitalni: 'E-mail jan@example.com: po roce zrušit. Fotky stáhnout z úložiště.',
  prani: 'Kočku si vezme sestra.',
  kontakty: 'Jana Příkladová (manželka): +420 600 000 001',
};

test('rozpoznání hesel a záchranného klíče bez vracení nalezeného textu', () => {
  const none = ['Záchranný klíč je v trezoru.', 'Účet 19-123456789/0800, IBAN CZ6508000000192000145399.', 'Škoda-Octavia-2019, STK do 21.12.2026', 'POJ-2023/445566-A', 'https://example.com/ucet', 'Heslo zná manželka.', 'PIN: zná sestra'];
  for (const s of none) assert.deepEqual(secretHints(s), [], s);
  assert.deepEqual(secretHints('heslo: Kocour2024!'), [{ kind: 'heslo', line: 1 }]);
  assert.deepEqual(secretHints('Účty\nPIN 1234'), [{ kind: 'heslo', line: 2 }]);
  assert.deepEqual(secretHints('Tr0ub4dor&3 je to'), [{ kind: 'heslo', line: 1 }]);
  assert.deepEqual(secretHints('abandon ability able about above absent absorb abstract absurd abuse access accident'), [{ kind: 'heslo', line: 1 }]);
  assert.deepEqual(secretHints('ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789-AB'), [{ kind: 'heslo', line: 1 }], 'tvar klíče s chybnou kontrolou = varování');
  assert.equal(JSON.stringify(secretHints('heslo: Kocour2024!')).includes('Kocour'), false);
});

test('bez potvrzení heslem nic, s potvrzením předvyplnění z profilu a dokumentů', async t => {
  const { app } = await ready(t);
  const stav = (await app.get('/api/obalka/stav')).json;
  assert.deepEqual(stav, { filled: false, reviewedAt: null, reviewDue: null, printedAt: null, moduly: { terminy: true, zdravi: true, dokumenty: true } });
  for (const [m, p] of [['GET', '/api/obalka'], ['PUT', '/api/obalka'], ['POST', '/api/obalka/tisk'], ['POST', '/api/obalka/zkontrolovano'], ['DELETE', '/api/obalka']]) {
    const r = await app.request(m, p, m === 'GET' || m === 'DELETE' ? {} : { json: { sections: {} } });
    assert.equal(r.json.code, 'SUDO', `${m} ${p}`);
  }
  await app.sudo();
  const r = (await app.get('/api/obalka')).json;
  assert.equal(r.data, null);
  assert.deepEqual(r.suggestions.kontakty, ['Jana Příkladová (manželka): +420 600 000 001', 'Petr Příklad (bratr): 600 000 002, petr@example.com', 'MUDr. Ukázka (praktický lékař): 600 000 003']);
  assert.deepEqual(r.suggestions.smlouvy, ['Nájemní smlouva – smlouva (Bytové družstvo Ukázka); originál: [doplnit, kde je]', 'Pojištění domácnosti – pojistka (platí do 30. 6. 2027); originál: [doplnit, kde je]']);
  assert.deepEqual(r.sections.map(s => s.id), ['klic', 'smlouvy', 'ucty', 'digitalni', 'prani', 'kontakty']);
  // po 5 minutách potvrzení vyprší
  app.clock.tick(6 * 60_000);
  assert.equal((await app.get('/api/obalka')).json.code, 'SUDO');
});

test('uložení, varování před heslem, záchranný klíč se nikdy neuloží, revize v termínech', async t => {
  const { app, recoveryKey, calls } = await ready(t);
  await app.sudo();
  let r = await app.put('/api/obalka', { sections: SECTIONS });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.reviewedAt, '2026-12-21');
  assert.equal(r.json.reviewDue, '2027-12-21');
  assert.deepEqual(calls.terms.get('obalka:revize'), { sourceKey: 'obalka:revize', title: 'Zkontrolovat obálku pro blízké', neutral: 'Zkontrolujte obálku pro blízké', date: '2027-12-21', kind: 'jine', leadDays: [14, 1], link: '#/obalka' });
  const rev = r.json.data.rev;

  r = await app.put('/api/obalka', { sections: { ...SECTIONS, klic: `Klíč: ${recoveryKey.toLowerCase()}` }, rev, confirm: true });
  assert.equal(r.status, 422);
  assert.equal(r.json.code, 'KLIC');
  assert.equal(r.json.field, 'sections.klic');
  assert.equal(r.text.includes(recoveryKey), false, 'klíč se nevrací v hlášce');

  r = await app.put('/api/obalka', { sections: { ...SECTIONS, ucty: `${SECTIONS.ucty}\nheslo: Kocour2024!` }, rev });
  assert.equal(r.json.code, 'HESLO');
  assert.match(r.json.error, /Na 2\. řádku části „Účty a pojištění“/);
  r = await app.put('/api/obalka', { sections: { ...SECTIONS, ucty: `${SECTIONS.ucty}\nheslo: Kocour2024!` }, rev, confirm: true });
  assert.equal(r.status, 200, 'po výslovném potvrzení se uloží');
  assert.equal((await app.put('/api/obalka', { sections: SECTIONS, rev })).status, 409, 'starší verze nepřepíše novější');
  assert.equal((await app.put('/api/obalka', { sections: { tajne: 'x' } })).status, 422);
  assert.equal((await app.put('/api/obalka', { sections: { prani: 'x'.repeat(8001) } })).status, 422);

  const ops = JSON.stringify([...calls.terms.values()]) + app.logs.join('\n');
  for (const secret of ['trezoru', 'Kocour', 'Příkladová', 'Kočku']) assert.equal(ops.includes(secret), false, secret);

  r = await app.post('/api/obalka/tisk', {});
  assert.equal(r.status, 200);
  assert.equal(r.json.data.printedAt, '2026-12-21T09:00:00.000Z');
  const audit = (await app.get('/api/audit')).json.find(a => a.kind === 'obalka.tisk');
  assert.ok(audit);
  assert.deepEqual(audit.info, {});

  assert.equal((await app.del('/api/obalka')).status, 200);
  assert.equal(calls.terms.has('obalka:revize'), false);
  assert.equal((await app.get('/api/obalka/stav')).json.filled, false);
});

test('bez modulu Úkoly připomene revizi Dnes, při zamčení nic', async t => {
  const { app } = await ready(t, { terms: false, clock: fakeClock(Date.parse('2026-01-10T08:00:00.000Z')) });
  await app.sudo();
  await app.put('/api/obalka', { sections: SECTIONS });
  const items = async () => (await app.get('/api/dnes')).json.items.filter(i => i.id === 'obalka:revize');
  assert.deepEqual(await items(), []);
  app.clock.set(Date.parse('2026-12-30T08:00:00.000Z'));
  await app.unlock();
  const [item] = await items();
  assert.equal(item.title, 'Zkontrolujte obálku pro blízké');
  assert.equal(item.sub, 'Naposledy zkontrolovaná 10. 1. 2026. Jednou ročně je dobré ji projít.');
  await app.sudo();
  await app.post('/api/obalka/zkontrolovano', {});
  assert.deepEqual(await items(), []);
  app.ctx.vault.close('private');
  assert.equal((await app.get('/api/obalka/stav')).status, 423);
});

/* ---------- nálezy revize: klíč v jiném zápisu, termín revize, který se nezapsal ---------- */

const sleep = ms => new Promise(r => { setTimeout(r, ms); });

test('záchranný klíč se pozná i přes víc řádků, s čísly skupin, čárkami a lomítky; uložení se vždy odmítne', async t => {
  const { app, recoveryKey } = await ready(t);
  await app.sudo();
  const g = recoveryKey.replace(/[\s-]/g, '').match(/.{1,4}/g);
  assert.equal(g.length, 9);
  const variants = {
    'jeden řádek': recoveryKey,
    'malými písmeny bez mezer': g.join('').toLowerCase(),
    'tři řádky po třech skupinách jako na tištěném listu': [g.slice(0, 3), g.slice(3, 6), g.slice(6)].map(x => x.join(' ')).join('\n'),
    'každá skupina na svém řádku': g.join('\n'),
    'opsaná mřížka: číslo a skupina na zvláštních řádcích': g.map((x, i) => `${i + 1}.\n${x}`).join('\n'),
    'očíslované skupiny 1. ABCD 2. EFGH': g.map((x, i) => `${i + 1}. ${x}`).join(' '),
    'očíslované skupiny 1) ABCD': g.map((x, i) => `${i + 1}) ${x}`).join('\n'),
    'oddělené čárkou': g.join(', '),
    'oddělené lomítkem': g.join(' / '),
    'oddělené tečkou se středníkem': g.join('·'),
    'po dvou skupinách': [0, 2, 4, 6].map(i => g[i] + g[i + 1]).join(' ') + ` ${g[8]}`,
    'řádky bez mezer': [g.slice(0, 3).join(''), g.slice(3, 6).join(''), g.slice(6).join('')].join('\n'),
    'za popiskem bez diakritiky': `Klic: ${g.join(' ')}`,
  };
  for (const [what, text] of Object.entries(variants)) {
    const value = `Záchranný klíč (opis z tištěného listu):\n${text}\nKonec.`;
    // hlásí se řádek první skupiny klíče (u opsané mřížky je na 2. řádku jen číslo „1.“)
    const line = what.startsWith('opsaná mřížka') ? 3 : 2;
    assert.deepEqual(secretHints(value).filter(x => x.kind === 'klic'), [{ kind: 'klic', line }], what);
    const r = await app.put('/api/obalka', { sections: { ...SECTIONS, klic: value }, confirm: true });
    assert.equal(r.status, 422, what);
    assert.equal(r.json.code, 'KLIC', what);
    assert.match(r.json.error, new RegExp(`Na ${line}\\. řádku části „Kde je záchranný klíč“`), what);
    for (const x of g.slice(0, 8)) assert.equal(r.text.includes(x), false, `${what}: skupina klíče se nevrací`);
  }
  assert.equal((await app.get('/api/obalka')).json.data, null, 'nic se neuložilo');

  // běžný text, čísla účtů a telefonů ani seznam IBAN klíč nejsou
  for (const v of [...Object.values(SECTIONS), 'CZ65 0800 0000 1920 0014 5399\nCZ12 3456 7890 1234 5678 9012\nSK31 1200 0000 1987 4263 7541', '+420 600 000 001\n+420 600 000 002\n+420 600 000 003\n+420 600 000 004', 'Smlouva 1. ABCD-2023, 2. EFGH-2024, 3. pojistka POJ-2023/445566-A']) {
    assert.equal(secretHints(v).some(x => x.kind === 'klic'), false, v);
  }
  // opis s chybou v jednom znaku (tady v kontrolním, aby výsledek nebyl náhodný) = varování (heslo), ne tiché uložení
  const typo = [...g.join('')];
  typo[33] = typo[33] === 'X' ? 'Y' : 'X';
  assert.deepEqual(secretHints(typo.join('').match(/.{1,4}/g).join('\n')), [{ kind: 'heslo', line: 1 }]);
});

test('termín revize, který se při uložení nezapsal, se doplní po odemčení; do té doby připomene revizi Dnes', async t => {
  let fail = true;
  const terms = new Map();
  const api = { upsert: async x => { if (fail) throw new Error('dočasně nedostupné'); terms.set(x.sourceKey, x); }, remove: async k => { terms.delete(k); } };
  const app = await createTestApp({ modules: [{ name: 'nahrady', init(ctx) { ctx.api.terminy = api; } }, obalka], clock: fakeClock(Date.parse('2026-01-10T08:00:00.000Z')) });
  t.after(app.close);
  await app.setup();
  await app.sudo();
  const r = await app.put('/api/obalka', { sections: { prani: 'Kočku si vezme sestra.' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.terms, null, 'hlídač selhal');
  const revize = async () => (await app.get('/api/dnes')).json.items.filter(i => i.id === 'obalka:revize');
  assert.deepEqual(await revize(), [], 'revize je daleko');

  // 30. 12. 2026, revize do 10. 1. 2027, hlídač pořád nefunguje: připomene Dnes
  app.clock.set(Date.parse('2026-12-30T08:00:00.000Z'));
  assert.equal((await app.unlock()).status, 200);
  await sleep(50);
  const [item] = await revize();
  assert.equal(item?.title, 'Zkontrolujte obálku pro blízké');
  assert.equal(item.sub.includes('Kočk'), false, 'obsah obálky do Dnes nejde');

  // hlídač zase funguje: po odemčení se termín doplní a Dnes už revizi neukazuje (je v Termínech)
  fail = false;
  app.ctx.vault.close('private');
  await sleep(50);
  assert.equal((await app.unlock()).status, 200);
  for (let i = 0; i < 100 && !terms.has('obalka:revize'); i++) await sleep(20);
  assert.deepEqual(terms.get('obalka:revize'), { sourceKey: 'obalka:revize', title: 'Zkontrolovat obálku pro blízké', neutral: 'Zkontrolujte obálku pro blízké', date: '2027-01-10', kind: 'jine', leadDays: [14, 1], link: '#/obalka' });
  for (let i = 0; i < 100 && !app.ctx.col('obalka').get('obalka').terms; i++) await sleep(20);
  assert.match(app.ctx.col('obalka').get('obalka').terms, /^[0-9a-f]{32}$/);
  assert.deepEqual(await revize(), []);
});

test('modul Úkoly přibude až po uložení obálky: termín revize se doplní po odemčení i denní kontrolou', async t => {
  const terms = new Map();
  const api = { upsert: async x => { terms.set(x.sourceKey, x); }, remove: async k => { terms.delete(k); } };
  const app = await createTestApp({ modules: [obalka], clock: fakeClock(Date.parse('2026-01-10T08:00:00.000Z')) });
  t.after(app.close);
  await app.setup();
  await app.sudo();
  assert.equal((await app.put('/api/obalka', { sections: { prani: 'Kočku si vezme sestra.' } })).status, 200);
  app.ctx.api.terminy = api;
  // denní kontrola bez nového odemčení
  app.clock.set(Date.parse('2026-01-11T03:00:00.000Z'));
  app.app.scheduler.tick();
  await app.app.scheduler.idle();
  for (let i = 0; i < 100 && !terms.has('obalka:revize'); i++) await sleep(20);
  assert.equal(terms.get('obalka:revize')?.date, '2027-01-10');
  terms.clear();
  // termín zmizel z hlídače jinou cestou: otisk v záznamu sedí, nic se znovu neposílá (žádné zdvojování při každém odemčení)
  app.ctx.vault.close('private');
  await sleep(50);
  assert.equal((await app.unlock()).status, 200);
  await sleep(200);
  assert.equal(terms.size, 0);
});
