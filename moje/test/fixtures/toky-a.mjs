// Pomůcky integračních testů toků (test/toky-a-*.test.js): aplikace se VŠEMI skutečnými moduly z lib/modules.js,
// falešný AI počítač (test/worker-sim.mjs), falešné služby (IMAP, Google přes fetchImpl, ntfy) a kontrola, že soukromá
// data nejsou v části ops, v upozorněních, v logu ani v auditu. Data jsou vymyšlená.
import modules from '../../../finterm-terminal/hooks/moje/lib/modules.js';
import { createPosta } from '../../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { createTestApp, fakeClock, fakeFetch } from '../helpers.js';
import { connectWorkerSim } from '../worker-sim.mjs';

export const T0 = Date.parse('2026-12-21T09:00:00.000Z');
export const NTFY_URL = 'https://ntfy.example.test/moje-toky';
const HOSTS = [new URL(NTFY_URL).host, 'oauth2.googleapis.com', 'gmail.googleapis.com'];
export const NTFY = { channel: 'ntfy', ntfy: { url: NTFY_URL }, quietFrom: '', quietTo: '' };

const sleep = ms => new Promise(r => { setTimeout(r, ms); });
export async function until(fn, what = 'podmínka', ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`test: nedočkal jsem se: ${what}`);
    await sleep(20);
  }
}

/**
 * Pozorovatel (ne náhrada): zapamatuje si, do které části patří která kolekce. Žádné ctx.api nemění.
 * Jádro zakládá před moduly kolekce settings a audit (obě ops).
 */
function observer(comps) {
  return {
    name: 'toky-pozorovatel',
    init(ctx) {
      comps.set('settings', 'ops').set('audit', 'ops');
      const orig = ctx.collection;
      ctx.collection = (name, o) => { comps.set(name, o?.comp); return orig(name, o); };
    },
  };
}

/** Všechny skutečné moduly v pořadí z lib/modules.js; Pošta je tentýž modul, jen se spojením na falešný IMAP. */
export function allModules({ imap = null, comps }) {
  return [observer(comps), ...modules.map(m => (m.name === 'posta' && imap ? createPosta({ connect: () => imap.connect(), timeout: 3000 }) : m))];
}

/**
 * Aplikace se všemi moduly. `google(url, init)` = falešný Google (vrací Response nebo null), ntfy odpoví 200.
 * `worker` = obsluhy falešného AI počítače (bez něj AI zůstane vypnutá).
 */
export async function flowApp(t, { imap = null, google = null, worker = null, clock = fakeClock(T0), notify = NTFY } = {}) {
  const comps = new Map();
  const ntfy = [];
  const fetchImpl = fakeFetch(async (url, init) => {
    if (url.startsWith(NTFY_URL)) { ntfy.push({ title: String(init.headers?.Title ?? ''), body: Buffer.isBuffer(init.body) ? init.body.toString('utf8') : String(init.body ?? '') }); return { ok: true }; }
    return google ? google(url, init) : null;
  });
  const a = await createTestApp({ modules: allModules({ imap, comps }), clock, fetchImpl });
  t.after(a.close);
  await a.setup();
  const loaded = a.ctx.modules.filter(m => m.ok).map(m => m.name);
  for (const m of modules) if (!loaded.includes(m.name)) throw new Error(`test: modul ${m.name} se nezavedl`);
  if (notify) {
    const r = await a.put('/api/nastaveni', { notify });
    if (r.status !== 200) throw new Error(`test: nastavení upozornění ${r.status} ${r.text}`);
  }
  // pozorování ctx.notify bez náhrady: volání se zapíše a předá skutečnému jádru
  const notes = [];
  const real = a.ctx.notify;
  a.ctx.notify = Object.assign(async (kind, o = {}) => { notes.push({ kind, title: o.title ?? null, body: o.body ?? null, detail: o.detail ?? null }); return real(kind, o); }, real);
  const sim = worker ? await connectWorkerSim(a, worker) : null;
  if (sim) t.after(sim.stop);
  return { a, ctx: a.ctx, sim, comps, ntfy, notes };
}

/** Všechny záznamy (i v koši) všech kolekcí části ops jako jeden text. */
export function opsDump(ctx, comps) {
  const out = [];
  for (const [name, comp] of comps) {
    if (comp !== 'ops') continue;
    const col = ctx.col(name);
    if (!col) continue;
    out.push(`## ${name}`, JSON.stringify(col.list()), JSON.stringify(col.list({ deleted: true })));
  }
  return out.join('\n');
}

/**
 * Soukromé údaje (`words`, bez ohledu na velikost písmen) nesmí být v části ops (kromě vyjmenovaných kolekcí),
 * v upozorněních (volání ctx.notify i to, co odešlo na ntfy), v logu ani v auditu. Síť jen k falešným službám toku.
 */
export async function assertNoLeak(assert, { a, ctx, comps, ntfy, notes }, words, { allowOps = [] } = {}) {
  const lower = s => s.toLowerCase();
  const ops = opsDump({ col: n => (allowOps.includes(n) ? null : ctx.col(n)) }, comps);
  const audit = JSON.stringify((await a.get('/api/audit')).json);
  // síť jen ke známým (falešným) službám toku
  const hosts = [...new Set(a.fetch.calls.map(c => new URL(c.url).host))];
  assert.deepEqual(hosts.filter(h => !HOSTS.includes(h)), [], 'požadavek na neočekávanou adresu');
  const places = { ops, upozorneni: JSON.stringify(notes), ntfy: JSON.stringify(ntfy), log: a.logs.join('\n'), audit };
  for (const w of words) {
    for (const [where, text] of Object.entries(places)) {
      assert.ok(!lower(text).includes(lower(w)), `„${w}“ nesmí být v ${where}: ${where === 'ops' ? text.split('\n').filter(l => lower(l).includes(lower(w))).map(l => l.slice(0, 300)).join(' | ') : ''}`);
    }
  }
}

/**
 * Výpis Fio (CSV s hlavičkou a zůstatky, jako test/fixtures/bank/fio-vypis.csv) z účtu 2900000001/2010.
 * rows: [{date:'2026-12-21', amount:-4840, vs, name, account, bank, msg, type}]
 */
export function fioStatement({ no, from, to, opening = 50_000, rows }) {
  const cz = d => d.split('-').reverse().join('.');
  const r2 = v => Math.round(v * 100) / 100;
  const num = v => r2(v).toFixed(2).replace('.', ',');
  const q = s => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const inc = r2(rows.filter(r => r.amount > 0).reduce((s, r) => s + r.amount, 0));
  const out = r2(rows.filter(r => r.amount < 0).reduce((s, r) => s + r.amount, 0));
  const closing = r2(opening + inc + out);
  const head = ['ID operace', 'Datum', 'Objem', 'Měna', 'Protiúčet', 'Název protiúčtu', 'Kód banky', 'Název banky', 'KS', 'VS', 'SS', 'Poznámka', 'Zpráva pro příjemce', 'Typ', 'Provedl', 'Upřesnění', 'Poznámka', 'BIC', 'ID pokynu'];
  const lines = [
    q(`Výpis č. ${no}/2026 z účtu "2900000001/2010"`), q('Majitel účtu: Jan Příklad, Ukázková 1, Praha'), q(`Období: ${cz(from)} - ${cz(to)}`),
    q(`Počáteční stav účtu k ${cz(from)}: ${num(opening)} CZK`), q(`Koncový stav účtu k ${cz(to)}: ${num(closing)} CZK`),
    q(`Suma příjmů: ${num(inc)} CZK`), q(`Suma výdajů: ${num(out)} CZK`), '', head.map(q).join(';'),
    ...rows.map((r, i) => [`26${String(no).padStart(2, '0')}${String(i + 1).padStart(7, '0')}`, cz(r.date), num(r.amount), 'CZK', r.account ?? '', r.name ?? '', r.bank ?? '', '', '', r.vs ?? '', '', r.msg ?? '', r.msg ?? '', r.type ?? (r.amount < 0 ? 'Bezhotovostní platba' : 'Bezhotovostní příjem'), '', '', '', '', ''].map(q).join(';')),
  ];
  return { buf: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8')]), closing };
}

/** Nahraje výpis do Výdajů (náhled → uložení do prvního účtu z výpisu). */
export async function importStatement(a, buf, name = 'vypis.csv', assign = [{ index: 0 }]) {
  const p = await a.request('POST', '/api/vydaje/import?comp=private', { body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } });
  if (p.status !== 200) throw new Error(`test: náhled výpisu ${p.status} ${p.text}`);
  const s = await a.post(`/api/vydaje/import/${p.json.id}/ulozit`, { statements: assign });
  if (s.status !== 200) throw new Error(`test: uložení výpisu ${s.status} ${s.text}`);
  return { preview: p.json, saved: s.json };
}

/** Spustí plánovač (denní a pravidelné úlohy) po posunu hodin. */
export async function runScheduler(a, ms = 0) {
  if (ms) a.clock.tick(ms);
  a.app.scheduler.tick();
  await a.app.scheduler.idle();
}
