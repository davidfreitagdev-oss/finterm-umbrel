// Tok 8 (toky): zamčení a restart uprostřed toků. Po /api/lock nevrací žádná trasa soukromá data; rozpracovaná
// úloha AI se zapečetí a po odemčení dokončí, čekající úloha se po restartu a odemčení zařadí znovu; upozornění
// odložené v tiché době přežije restart a odejde jednou. Žádný soukromý název (lék, diagnóza, obchodník, částka)
// není v části ops, v upozorněních, v logu ani v auditu. Všechny skutečné moduly, falešný AI počítač i IMAP.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flowApp, until, assertNoLeak, fioStatement, importStatement, runScheduler, NTFY } from './fixtures/toky-a.mjs';
import { taskOf, materialOf } from './fixtures/ai/moduly.mjs';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';
import { request } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, '..', '..', 'finterm-terminal', 'hooks', 'moje');
const USER = 'jan.priklad@example.com', PASS = 'heslo-pro-aplikace-88';
const NOTE_HELD = 'Kardiolog říkal zvýšit Tensiprilan na 10 mg.';
const NOTE_WAITING = 'Zítra koupit Tensiprilan v lékárně.';
// co nesmí do části ops, upozornění, logu ani auditu
const PRIVATE = ['Tensiprilan', 'hypertenze', 'I10', 'kardiolog', 'Ukázková', 'LEKARNA', 'KONVICE', '1 234,50', '1234.5', 'zvýšit', 'koupit'];
const OPEN_API = new Set(['POST /api/vstup', 'GET /api/stav', 'POST /api/setup', 'POST /api/unlock', 'POST /api/obnova']);

/** Všechny trasy /api ze zdrojů jádra a modulů (ctx.route s doslovnou cestou a ctx.crud). */
function apiRoutes() {
  const files = [];
  const walk = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) files.push(p); } };
  walk(path.join(APP, 'lib'));
  files.push(path.join(APP, 'server.js'));
  const out = new Map();
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/\broute\(\s*'(GET|POST|PUT|PATCH|DELETE)',\s*'(\/api\/[^']+)'/g)) out.set(`${m[1]} ${m[2]}`, [m[1], m[2]]);
    for (const m of text.matchAll(/\bcrud\(\s*'(\/api\/[^']+)'/g)) {
      for (const [method, p] of [['GET', ''], ['GET', '/:id'], ['POST', ''], ['PUT', '/:id'], ['DELETE', '/:id'], ['POST', '/:id/obnovit'], ['DELETE', '/:id/natrvalo']]) out.set(`${method} ${m[1]}${p}`, [method, `${m[1]}${p}`]);
    }
  }
  return [...out.values()];
}

/** Zaznamená volání ctx.notify (po restartu je ctx nový) a předá je skutečnému jádru. */
function watchNotify(a, notes) {
  const real = a.ctx.notify;
  a.ctx.notify = Object.assign(async (kind, o = {}) => { notes.push({ kind, title: o.title ?? null, body: o.body ?? null, detail: o.detail ?? null }); return real(kind, o); }, real);
}

test('tok 8: zamčení a restart uprostřed toků: trasy bez dat, AI a odložená upozornění pokračují, nic soukromého neunikne (toky)', async t => {
  const inbox = box(61, []);
  const imap = await startImapServer({ user: USER, pass: PASS, boxes: { INBOX: inbox } });
  t.after(() => imap.close());
  let release;
  const gate = new Promise(r => { release = r; });
  let held = false;
  const llmTexts = [];
  const env = await flowApp(t, {
    imap,
    notify: { ...NTFY, quietFrom: '22:00', quietTo: '07:00' },
    worker: {
      llm: async input => {
        const task = taskOf(input);
        const text = materialOf(input)?.text ?? '';
        llmTexts.push(text);
        if (task === 'triage') return JSON.stringify({ category: 'informace', priority: 3, summary: 'Oznámení o nové zprávě.', action: null, deadline: null, needsReply: false, invoice: null, trip: [], aiInstruction: false });
        assert.equal(task, 'note');
        if (text.includes('zvýšit')) { held = true; await gate; return JSON.stringify({ kind: 'poznamka', title: 'Kardiolog říkal zvýšit Tensiprilan', due: null, symptoms: [] }); }
        return JSON.stringify({ kind: 'ukol', title: 'Koupit Tensiprilan', due: '2026-12-22', symptoms: [] });
      },
    },
  });
  const { a } = env;

  // 1) soukromá data: zdravotní událost s kontrolou, lék, výpis z účtu, dvě poznámky pro AI
  assert.equal((await a.post('/api/zdravi/udalosti', { date: '2026-12-15', type: 'navsteva', title: 'Kardiologie', doctor: 'MUDr. Jana Ukázková', specialty: 'kardiologie', diagnoses: [{ code: 'I10', name: 'Esenciální hypertenze' }], followUp: { date: '2027-01-04', text: 'kontrola tlaku' } })).status, 200);
  assert.equal((await a.post('/api/zdravi/leky', { name: 'Tensiprilan', dose: '5 mg' })).status, 200);
  const st = fioStatement({ no: 3, from: '2026-12-01', to: '2026-12-20', rows: [{ date: '2026-12-18', amount: -1234.5, msg: 'Nákup: LEKARNA U ZLATE KONVICE, PRAHA, CZ, dne 17.12.2026, částka 1234.50 CZK', type: 'Karetní transakce' }] });
  await importStatement(a, st.buf, 'vypis-prosinec.csv');
  await a.sudo(); assert.equal((await a.post('/api/posta/zdroje', { kind: 'imap', address: USER, host: 'imap.example.com', password: PASS })).status, 200);
  await runScheduler(a, 60_000);
  const heldId = (await a.post('/api/poznamky', { text: NOTE_HELD })).json.id;
  await until(() => held, 'AI počítač pracuje na první poznámce');
  const waitingId = (await a.post('/api/poznamky', { text: NOTE_WAITING })).json.id;
  assert.equal(a.ctx.col('notes').get(waitingId).ai.status, 'ceka');
  await until(() => a.ctx.col('deadlines').list().some(d => d.sourceKey.startsWith('kontrola:')), 'termín kontroly ze Zdraví');

  // 2) zamčení (odhlášení): soukromá část se zavře, provozní běží dál na pozadí
  const oldToken = a.token;
  assert.equal((await a.post('/api/lock', { full: false })).status, 200);
  assert.deepEqual([a.ctx.vault.info().ops, a.ctx.vault.info().private], ['open', 'closed']);
  const stav = (await a.get('/api/stav', { token: null })).json;
  assert.deepEqual(Object.keys(stav).sort(), ['app', 'hostOk', 'ops', 'private', 'retryIn', 'setup', 'version']);

  // žádná trasa /api nevrací data: se starým tokenem ani bez tokenu (kromě tras bez relace, které data nemají)
  const routes = apiRoutes();
  assert.ok(routes.length > 150, `rozbor našel trasy (${routes.length})`);
  const leaks = [];
  for (const [method, pattern] of routes) {
    const target = pattern.replace(/:[^/]+/g, '0123456789abcdef0123456789abcdef');
    for (const token of [oldToken, null]) {
      let r = await request(a.port, method, target, { token, ...(method === 'GET' ? {} : { json: {} }) });
      // nahrávací trasy (tělo je soubor) odmítnou JSON už podle typu; zkusit je se souborem
      if (r.status === 415) r = await request(a.port, method, target, { token, body: Buffer.from('x'), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'x.bin' } });
      const text = r.body?.toString('utf8') ?? r.text ?? '';
      if (PRIVATE.some(w => text.toLowerCase().includes(w.toLowerCase()))) leaks.push(`${method} ${pattern}: soukromý údaj`);
      if (OPEN_API.has(`${method} ${pattern}`)) continue;
      if (r.status !== 401) leaks.push(`${method} ${pattern} (${token ? 'starý token' : 'bez tokenu'}): ${r.status}`);
    }
  }
  assert.deepEqual(leaks, []);

  // 3) rozpracovaná úloha doběhne při zavřené části: výsledek se zapečetí, nic dalšího soukromého AI nedostane
  const seen = llmTexts.length;
  release();
  await until(() => env.sim.log.some(l => l.outcome === 'ok' && JSON.stringify(l.input).includes('zvýšit')), 'výsledek první poznámky odeslaný');
  assert.throws(() => a.ctx.col('notes').get(heldId), e => e.code === 'LOCKED' || e.name === 'LockedError', 'poznámky jsou zavřené');

  // večer v tiché době přijde oznámení z datové schránky: upozornění se odloží (zapečetí), nic neodejde
  a.clock.set(Date.parse('2026-12-21T22:30:00.000Z'));
  inbox.messages.push({ uid: 1, internalDate: Date.parse('2026-12-21T22:20:00Z'), msg: mailMessage({ from: 'ISDS <notifikace@datovka.gov.cz>', to: `Jan Příklad <${USER}>`, subject: 'Nova zprava v datove schrance', text: 'Do datove schranky byla dodana zprava.', messageId: '<isds-z1@datovka.gov.cz>', date: Date.parse('2026-12-21T22:20:00Z') }) });
  await runScheduler(a, 11 * 60_000);
  await until(() => env.notes.some(n => n.kind === 'posta'), 'upozornění z Pošty');
  const sentBefore = env.ntfy.length;
  await runScheduler(a, 10 * 60_000);
  assert.equal(env.ntfy.length, sentBefore, 'v tiché době nic neodešlo');
  assert.ok(!llmTexts.slice(seen).some(x => PRIVATE.some(w => x.includes(w))), 'při zavřené části nedostal AI počítač nic soukromého');

  // 4) restart uprostřed (tichá doba trvá), odemčení: zapečetěný výsledek se použije, čekající poznámka se zařadí znovu
  await a.restart();
  const notes2 = [];
  watchNotify(a, notes2);
  assert.equal((await a.unlock()).status, 200);
  await runScheduler(a, 60_000);
  const sorted = id => until(() => { const n = a.ctx.col('notes').get(id); return n?.ai?.status === 'hotovo' ? n : null; }, `návrh AI ${id} po restartu`);
  assert.equal((await sorted(heldId)).ai.title, 'Kardiolog říkal zvýšit Tensiprilan');
  assert.equal(llmTexts.filter(x => x.includes('zvýšit')).length, 1, 'použil se zapečetěný výsledek, AI se neptala znovu');
  if (a.ctx.col('notes').get(waitingId).ai.status !== 'hotovo') await runScheduler(a, 10 * 60_000);
  assert.deepEqual([(await sorted(waitingId)).ai.kind, a.ctx.col('notes').get(waitingId).ai.due], ['ukol', '2026-12-22']);
  assert.equal(a.ctx.col('tasks').count(), 0, 'návrh AI úkol nezaložil');
  assert.equal(env.ntfy.filter(n => /datov/i.test(n.body + n.title)).length, 0, 'po restartu v tiché době stále nic');

  // 5) konec tiché doby: odložené upozornění odejde právě jednou, s neutrálním textem
  a.clock.set(Date.parse('2026-12-22T06:05:00.000Z'));
  if ((await a.get('/api/nastaveni')).status === 401) assert.equal((await a.unlock()).status, 200);
  await a.ctx.notify.flush();
  await runScheduler(a);
  const box1 = await until(() => { const x = env.ntfy.filter(n => /datov/i.test(n.body + n.title)); return x.length ? x : null; }, 'odložené upozornění po tiché době');
  await runScheduler(a, 60_000);
  await new Promise(r => { setTimeout(r, 200); });
  assert.equal(env.ntfy.filter(n => /datov/i.test(n.body + n.title)).length, 1, 'odešlo jednou');
  assert.doesNotMatch(box1[0].body, /zprava v datove|schrance byla/i, 'bez textu e-mailu');

  // 6) nikde nic soukromého (i přes restart): ops, upozornění před i po restartu, ntfy, log, audit.
  // monthSummary je povolená výjimka (MODULY.md kap. 1): jen měsíční součty; s jedinou platbou se součet rovná částce.
  for (const s of a.ctx.col('monthSummary').list()) {
    assert.deepEqual(Object.keys(s).sort(), ['complete', 'computedAt', 'count', 'createdAt', 'expenses', 'id', 'income', 'left', 'month', 'rev', 'updatedAt']);
  }
  await assertNoLeak(assert, { ...env, ctx: a.ctx, notes: [...env.notes, ...notes2] }, PRIVATE, { allowOps: ['mailSources', 'monthSummary'] });
});
