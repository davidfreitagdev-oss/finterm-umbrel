import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSearch } from '../../finterm-terminal/hooks/moje/lib/search.js';
import { LockedError } from '../../finterm-terminal/hooks/moje/lib/util.js';

const cleanups = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

/** Malá náhrada úložiště: kolekce v paměti, stejné události a LockedError jako skutečné. */
function setup({ open = 'open' } = {}) {
  const t = { now: Date.parse('2026-12-21T12:00:00Z'), logs: [], open: { ops: open, private: open }, reads: 0 };
  const listeners = new Map();
  const cols = new Map();
  const fire = (name, data = {}) => { for (const fn of listeners.get(name) ?? []) fn(data); };
  t.search = createSearch({
    clock: () => t.now,
    log: (...a) => t.logs.push(a.join(' ')),
    vault: { info: () => ({ exists: true, ...t.open }) },
    on: (name, fn) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
    col: (name) => cols.get(name)?.api,
  });
  cleanups.push(() => t.search.stop());
  t.col = (name, comp, fn = (r) => ({ title: r.title, text: r.text, date: r.date, kind: r.kind ?? name, link: `#/${name}/${r.id}` })) => {
    const recs = new Map();
    const read = () => { if (t.open[comp] !== 'open') throw new LockedError(comp); return recs; };
    const api = {
      comp,
      get: (id) => { t.reads += 1; return structuredClone(read().get(id) ?? null); },
      list: () => [...read().values()].filter((r) => !r.deletedAt).map((r) => structuredClone(r)),
    };
    cols.set(name, { api });
    t.search.searchable(name, fn);
    return {
      put: (rec) => { const before = recs.get(rec.id) ?? null; recs.set(rec.id, rec); fire(`change:${name}`, { id: rec.id, before, after: rec }); },
      purge: (id) => { const before = recs.get(id); recs.delete(id); fire(`change:${name}`, { id, before, after: null }); },
      seed: (...list) => { for (const r of list) recs.set(r.id, r); },
    };
  };
  t.set = (comp, state) => { t.open[comp] = state; fire(`${state === 'open' ? 'open' : 'close'}:${comp}`); };
  t.ids = (q, opts) => t.search.search(q, opts).map((r) => r.ref);
  return t;
}

const settle = async (t) => { while (t.search.status().some((s) => s.waiting)) await new Promise((r) => { setImmediate(r); }); };
const cut = ({ text, marks }) => marks.map(([a, b]) => text.slice(a, b));

test('výsledek: tvar, odkaz a pozice shod v původním textu', () => {
  const t = setup();
  const c = t.col('ukoly', 'ops');
  c.put({ id: 'a1', title: 'Zaplatit fakturu', text: 'Přišla FAKTURA od vodáren,\n  splatnost pátek.', date: '2026-12-20', kind: 'ukol' });
  const [r, ...rest] = t.search.search('faktura');
  assert.equal(rest.length, 0);
  assert.deepEqual(r, {
    ref: 'ukoly/a1', title: 'Zaplatit fakturu', titleMarks: [[9, 16]],
    snippet: { text: 'Přišla FAKTURA od vodáren, splatnost pátek.', marks: [[7, 14]] },
    date: '2026-12-20', kind: 'ukol', link: '#/ukoly/a1', score: r.score,
  });
  assert.ok(r.score > 0);
});

test('bez ohledu na diakritiku, velikost písmen, rozložené znaky a měkké spojovníky', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  c.put({ id: '1', title: 'Žluťoučký kůň'.normalize('NFD'), text: 'pří­liš' });
  for (const q of ['žluťoučký', 'ZLUTOUCKY', 'zlut', 'kun', 'kůň'.normalize('NFD'), 'příliš', 'prilis']) assert.deepEqual(t.ids(q), ['x/1'], q);
  const [r] = t.search.search('prilis kun');
  assert.deepEqual(cut(r.snippet), ['pří­liš']);
  assert.deepEqual(cut({ text: r.title, marks: r.titleMarks }), ['kůň'.normalize('NFD')]);
});

test('české tvary slov', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  for (const [indexed, queries] of [
    ['faktuře', ['faktura', 'faktury', 'fakturou', 'fakturách']],
    ['Praze', ['Praha', 'Prahy', 'Prahou']],
    ['účet', ['účtu', 'účty', 'účtem', 'účtů']],
    ['účtu', ['účet', 'účtem']],
    ['lékařská zpráva', ['lékařské zprávy', 'lékařskou zprávu', 'zprávách']],
    ['problém', ['problémy', 'problémů']],
    ['červen', ['června', 'červnu']],
    ['nájem', ['nájmu', 'nájmem']],
    ['pronájmu', ['pronájem']],
    ['matce', ['matka', 'matky', 'matkou']],
    ['schůzek', ['schůzka', 'schůzky', 'schůzce']],
  ]) {
    c.put({ id: '1', title: indexed, text: '' });
    for (const q of queries) assert.deepEqual(t.ids(q), ['x/1'], `${q} → ${indexed}`);
  }
  c.put({ id: '1', title: 'lékař porada Pracovna', text: '' });
  for (const q of ['léky', 'port', 'praha']) assert.deepEqual(t.ids(q), [], q);
});

test('předpona slova ano, konec nebo střed slova ne; jedno písmeno jen přesně', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  c.put({ id: '1', title: 'Paracetamol 500 mg', text: 'vitamin D, VS 2026001234' });
  for (const q of ['para', 'paracet', '50', '2026', '2026001234', 'd', 'vitamin d']) assert.deepEqual(t.ids(q), ['x/1'], q);
  for (const q of ['cetamol', '01234', 'v', 'm']) assert.deepEqual(t.ids(q), [], q);
});

test('přesná shoda je výš než jiný tvar a ten výš než předpona; titulek výš než text', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  c.put({ id: 'predpona', title: 'Fakturace', text: '' });
  c.put({ id: 'tvar', title: 'Faktury', text: '' });
  c.put({ id: 'presne', title: 'Faktura', text: '' });
  assert.deepEqual(t.ids('faktura'), ['x/presne', 'x/tvar', 'x/predpona']);
  const d = t.col('y', 'ops');
  d.put({ id: 'text', title: 'Poznámka', text: 'zubař' });
  d.put({ id: 'titulek', title: 'Zubař', text: 'poznámka' });
  assert.deepEqual(t.ids('zubar'), ['y/titulek', 'y/text']);
});

test('vzácnější slovo váží víc, novější záznam má přednost, ale nepřebije lepší shodu', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  for (let i = 0; i < 20; i++) c.put({ id: `b${i}`, title: 'běžné', text: 'výplň' });
  c.put({ id: 'stary', title: 'smlouva', text: '', date: '2020-01-01' });
  c.put({ id: 'novy', title: 'smlouva', text: '', date: '2026-12-20' });
  c.put({ id: 'bezdata', title: 'smlouva', text: '' });
  assert.deepEqual(t.ids('smlouva')[0], 'x/novy');
  const by = Object.fromEntries(t.search.search('smlouva').map((r) => [r.ref, r.score]));
  assert.ok(by['x/novy'] <= by['x/bezdata'] * 1.5 + 1e-3 && by['x/stary'] >= by['x/bezdata']);
  c.put({ id: 'okraj', title: 'jiné', text: `smlouva ${'slovo '.repeat(200)}`, date: '2026-12-21' });
  assert.equal(t.ids('smlouva').at(-1), 'x/okraj');
});

test('víc slov: nejdřív záznamy se všemi, jinak s nejvíc shodami', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  c.put({ id: '1', title: 'pojištění auta', text: '' });
  c.put({ id: '2', title: 'pojištění domu', text: '' });
  c.put({ id: '3', title: 'auto', text: '' });
  assert.deepEqual(t.ids('pojisteni auta'), ['x/1']);
  assert.deepEqual(t.ids('pojištění lodi').sort(), ['x/1', 'x/2']);
});

test('změny: úprava, koš, obnova a smazání se projeví hned', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  const rec = { id: '1', title: 'původní', text: '' };
  c.put(rec);
  assert.deepEqual(t.ids('původní'), ['x/1']);
  c.put({ ...rec, title: 'upravený' });
  assert.deepEqual(t.ids('původní'), []);
  assert.deepEqual(t.ids('upravený'), ['x/1']);
  c.put({ ...rec, title: 'upravený', deletedAt: '2026-12-21T12:00:00.000Z' });
  assert.deepEqual(t.ids('upravený'), []);
  c.put({ ...rec, title: 'upravený' });
  assert.deepEqual(t.ids('upravený'), ['x/1']);
  c.purge('1');
  assert.deepEqual(t.ids('upravený'), []);
  assert.equal(t.search.status()[0].docs, 0);
});

test('zavřená část z hledání zmizí i z paměti a po otevření se index sestaví znovu', async () => {
  const t = setup();
  const priv = t.col('dokumenty', 'private');
  const ops = t.col('posta', 'ops');
  priv.put({ id: 'd', title: 'Tajná zpráva', text: '' });
  ops.put({ id: 'p', title: 'Veřejná zpráva', text: '' });
  assert.deepEqual(t.ids('zpráva').sort(), ['dokumenty/d', 'posta/p']);
  t.set('private', 'closed');
  assert.deepEqual(t.search.status(), [{ collection: 'dokumenty', open: false, docs: 0, waiting: 0 }, { collection: 'posta', open: true, docs: 1, waiting: 0 }]);
  assert.deepEqual(t.ids('zpráva'), ['posta/p']);
  assert.deepEqual(t.ids('zpráva', { comp: 'private' }), []);
  t.set('private', 'open');
  await settle(t);
  assert.equal(t.search.status()[0].docs, 1);
  assert.deepEqual(t.ids('tajná'), ['dokumenty/d']);
  assert.deepEqual(t.ids('zpráva', { comp: 'ops' }), ['posta/p']);
});

test('zavření uprostřed indexování: rozdělaný index se zahodí a nic se nevrátí', async () => {
  const t = setup({ open: 'closed' });
  const c = t.col('x', 'private');
  c.seed(...Array.from({ length: 3000 }, (_, i) => ({ id: `r${i}`, title: `záznam ${i}`, text: 'slovo '.repeat(50) })));
  t.set('private', 'open');
  await new Promise((r) => { setImmediate(r); });
  t.open.private = 'closed';
  assert.deepEqual(t.ids('záznam'), [], 'i když událost ještě nepřišla');
  t.set('private', 'closed');
  for (let i = 0; i < 5; i++) await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(t.search.status(), [{ collection: 'x', open: false, docs: 0, waiting: 0 }]);
  t.set('private', 'open');
  assert.equal(t.ids('záznam', { limit: 100 }).length, 100, 'hledání na dokončení nečeká, doplní si ho');
  assert.deepEqual(t.ids('2999'), ['x/r2999']);
});

test('velký počet záznamů se indexuje po částech', async () => {
  const t = setup({ open: 'closed' });
  const c = t.col('x', 'ops');
  c.seed(...Array.from({ length: 5000 }, (_, i) => ({ id: `r${i}`, title: `záznam ${i}`, text: 'slovo '.repeat(100) })));
  t.set('ops', 'open');
  let slices = 0;
  while (t.search.status()[0].waiting) { await new Promise((r) => { setImmediate(r); }); slices += 1; }
  assert.ok(slices > 1, `${slices}`);
  assert.equal(t.search.status()[0].docs, 5000);
});

test('filtr druhů, limit a prázdný dotaz', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  for (let i = 0; i < 30; i++) c.put({ id: `${i}`, title: 'slovo', text: '', kind: i % 2 ? 'lichy' : 'sudy' });
  assert.equal(t.search.search('slovo').length, 20);
  assert.equal(t.search.search('slovo', { limit: 5 }).length, 5);
  assert.equal(t.search.search('slovo', { limit: 1000 }).length, 30);
  assert.ok(t.search.search('slovo', { kinds: ['lichy'], limit: 100 }).every((r) => r.kind === 'lichy'));
  assert.equal(t.search.search('slovo', { kinds: ['lichy'], limit: 100 }).length, 15);
  for (const q of ['', '   ', '.,-!', null, undefined, 5]) assert.deepEqual(t.search.search(q), []);
});

test('úryvek: okno kolem shody, celá slova, pozice sedí', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  const fill = (n) => Array.from({ length: n }, (_, i) => `výplň${i}`).join(' ');
  c.put({ id: '1', title: 'T', text: `Zmínka o smlouvě. ${fill(200)} Smlouva o pronájmu bytu \u{1F600} ${fill(200)}` });
  const [{ snippet }] = t.search.search('smlouva pronájem');
  assert.ok(snippet.text.startsWith('…') && snippet.text.endsWith('…'));
  assert.ok(snippet.text.length <= 210);
  assert.deepEqual(cut(snippet), ['Smlouva', 'pronájmu']);
  assert.ok(/^…(výplň\d+ )+Smlouva/.test(snippet.text));

  const [only] = t.search.search('T');
  assert.deepEqual(only.snippet.marks, []);
  assert.ok(only.snippet.text.startsWith('Zmínka o smlouvě.'));
});

test('úryvek nerozpůlí znak ani u textu bez mezer', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  c.put({ id: '1', title: 'T', text: '\u{1F600}'.repeat(300) });
  c.put({ id: '2', title: 'U', text: `${'\u{1F600}'.repeat(151)}slovo${'\u{1F600}'.repeat(300)}` });
  for (const q of ['t', 'slovo', 'u']) {
    const [{ snippet }] = t.search.search(q);
    assert.ok(snippet.text.isWellFormed(), q);
  }
  assert.deepEqual(cut(t.search.search('slovo')[0].snippet), ['slovo']);
});

test('cizí HTML projde jako prostý text, cizí odkaz se zahodí', () => {
  const t = setup();
  const c = t.col('x', 'ops', (r) => ({ title: r.title, text: r.text, link: r.link }));
  c.put({ id: '1', title: '<b>ahoj</b>', text: '<img src=x onerror=alert(1)> ahoj', link: 'javascript:alert(1)' });
  const [r] = t.search.search('ahoj');
  assert.equal(r.title, '<b>ahoj</b>');
  assert.deepEqual(cut({ text: r.title, marks: r.titleMarks }), ['ahoj']);
  assert.ok(r.snippet.text.includes('<img') && !r.snippet.text.includes('<mark'));
  assert.deepEqual([r.link, r.date, r.kind], [null, null, null]);
});

test('vadný záznam nevyřadí ostatní a do logu nejde obsah', () => {
  const t = setup();
  const c = t.col('x', 'ops', (r) => {
    if (r.id === 'zly') throw new Error(`Tajné: ${r.title}`);
    return r.id === 'skryty' ? null : { title: r.title, text: null };
  });
  c.put({ id: 'zly', title: 'slovo Božena', text: '' });
  c.put({ id: 'skryty', title: 'slovo', text: '' });
  c.put({ id: 'dobry', title: 'slovo', text: '' });
  assert.deepEqual(t.ids('slovo'), ['x/dobry']);
  assert.ok(t.logs.length > 0 && !t.logs.join('\n').includes('Božen'));
});

test('názvy vlastností objektů nejsou zvláštní slova a kolekce se zapojí jen jednou', () => {
  const t = setup();
  const c = t.col('x', 'ops');
  c.put({ id: '__proto__', title: 'constructor toString', text: '__proto__ hasOwnProperty' });
  for (const q of ['constructor', 'tostring', 'proto', 'hasownproperty']) assert.deepEqual(t.ids(q), ['x/__proto__'], q);
  assert.throws(() => t.search.searchable('x', () => null), TypeError);
  assert.throws(() => t.search.searchable('y'), TypeError);
});

test('rychlost: 5 000 dokumentů po 150 slovech, dotaz do 200 ms', async () => {
  const t = setup({ open: 'closed' });
  const c = t.col('x', 'ops');
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const vocab = Array.from({ length: 20_000 }, () => Array.from({ length: 3 + rnd(3) }, () => 'bcdfghjklmnprstvz'[rnd(17)] + 'aeiouy'[rnd(6)]).join(''));
  c.seed(...Array.from({ length: 5000 }, (_, i) => ({ id: `r${i}`, title: vocab[rnd(20_000)], text: Array.from({ length: 150 }, () => vocab[rnd(20_000)]).join(' ') })));
  t.set('ops', 'open');
  await settle(t);
  t.search.search('zahrivani');
  const start = performance.now();
  for (const q of ['ba', vocab[1], `${vocab[2]} ${vocab[3]}`, vocab[4].slice(0, 4)]) t.search.search(q);
  assert.ok((performance.now() - start) / 4 < 200, `${performance.now() - start}`);
});
