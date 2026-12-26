// Modul Pošta nad skutečným createApp: zdroje IMAP (falešný server) a Gmail (falešné API přes náhradu google.request),
// seznamy, stavy, odložení, „Kdo čeká na odpověď“, hledání, Dnes, AI (náhrada modulu ai), faktury, cesty, datová schránka,
// koncept přes APPEND, přílohy, mazání zdroje se sudo, úklid po 180 a 365 dnech. Žádná síť, falešné hodiny.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestApp, fakeClock, PASSWORD } from './helpers.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { parseMessage, decodeWords, parseAddresses } from '../../finterm-terminal/hooks/moje/lib/mail/mime.js';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42';
const T0 = Date.parse('2026-12-21T09:00:00.000Z');
const DAY = 86_400_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000, what = 'podmínka') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`nedočkal jsem se: ${what}`); await sleep(20); }
}

/** Náhrady cizích modulů v ctx.api; zapisují, co dostaly. */
function stubs(state) {
  const calls = state.calls = { triage: [], replies: [], docs: [], ucty: [], cesty: [], terminy: [], removed: [], gmail: [] };
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.api.ai = { enabled: () => state.ai, triage: async id => { calls.triage.push(id); }, replies: async (id, o) => { calls.replies.push([id, o]); } };
      ctx.api.dokumenty = { add: async o => { calls.docs.push(o); return { id: `d${calls.docs.length}`.padEnd(32, '0'), duplicate: false }; } };
      ctx.api.ucty = { propose: async o => { calls.ucty.push(o); return { id: 'u1' }; } };
      ctx.api.cesty = { propose: async (items, source) => { calls.cesty.push({ items, source }); return { ok: true }; } };
      ctx.api.terminy = { upsert: async o => { calls.terminy.push(o); return { id: 't1' }; }, remove: async k => { calls.removed.push(k); } };
      if (state.gmail) {
        ctx.api.google = {
          status: async () => ({ mail: { state: 'pripojeno', account: USER } }),
          request: async (service, url) => {
            assert.equal(service, 'mail');
            calls.gmail.push(url);
            const u = new URL(url), p = u.pathname.replace('/gmail/v1/users/me', '');
            if (p === '/profile') return { emailAddress: USER };
            if (p === '/messages') return { messages: Object.entries(state.gmail).map(([id, m]) => ({ id, threadId: m.thread })) };
            const m = /^\/messages\/(\w+)$/.exec(p);
            const g = m && state.gmail[m[1]];
            if (!g) return { status: 404, ok: false, json: async () => ({}) };
            if (u.searchParams.get('format') === 'minimal') return { id: m[1], threadId: g.thread, labelIds: g.labels, sizeEstimate: g.raw.length, internalDate: String(g.at) };
            return { id: m[1], threadId: g.thread, raw: g.raw.toString('base64url') };
          },
        };
      }
    },
  };
}

async function setupApp({ boxes, ai = false, gmail = null, server = {} } = {}) {
  const srv = await startImapServer({ user: USER, pass: PASS, boxes, ...server });
  const state = { ai, gmail };
  const clock = fakeClock(T0);
  const t = await createTestApp({ clock, modules: [stubs(state), createPosta({ connect: () => srv.connect(), timeout: 3000 })] });
  await t.setup();
  return { t, srv, state, clock, close: async () => { await t.close(); await srv.close(); } };
}

const at = d => Date.parse(`2026-12-${d}T08:00:00Z`);
function mailbox() {
  return {
    INBOX: box(11, [
      { uid: 1, internalDate: at('10'), msg: mailMessage({ from: 'Jana Nováková <jana@example.org>', subject: 'Schůzka v úterý', text: 'Dobrý den, hodí se vám úterý v 10:00?', messageId: '<s1@example.org>', date: at('10') }) },
      { uid: 2, internalDate: at('20'), msg: mailMessage({ from: 'Obchod <news@shop.example>', subject: 'Slevy týdne', text: 'Nabídka', headers: { 'List-Unsubscribe': '<mailto:off@shop.example>' }, messageId: '<n1@shop.example>' }) },
      { uid: 3, internalDate: at('20'), msg: mailMessage({ from: 'Dodavatel <fakturace@dodavatel.example>', subject: 'Faktura 2026/118', text: 'V příloze posíláme fakturu.', messageId: '<f1@dodavatel.example>', attachments: [{ name: 'faktura.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 faktura 118') }] }) },
      { uid: 4, internalDate: at('20'), msg: { raw: fs.readFileSync(path.join(HERE, 'fixtures', 'mail', '12-phishing.eml')) } },
      { uid: 5, internalDate: at('20'), msg: mailMessage({ from: 'Banka <info@banka.example>', subject: 'Váš ověřovací kód', text: 'Váš jednorázový kód je 482913.', messageId: '<o1@banka.example>' }) },
      { uid: 6, internalDate: at('20'), msg: mailMessage({ from: 'ISDS <notifikace@datovka.gov.cz>', subject: 'Nova zprava v datove schrance', text: 'Do datove schranky byla dodana zprava.', messageId: '<isds1@datovka.gov.cz>' }) },
      { uid: 7, internalDate: at('20'), msg: { raw: fs.readFileSync(path.join(HERE, 'fixtures', 'mail', 'cesty', 'let-zpatecni-jsonld.eml')) } },
      { uid: 8, internalDate: at('12'), msg: mailMessage({ from: 'Petr <petr@example.net>', replyTo: 'Petr Jinde <petr@jinde.example>', subject: 'Dotaz', text: 'Pošlete mi to prosím.', messageId: '<d1@example.net>' }) },
    ]),
    'Odeslan&AOE-': box(12, [
      { uid: 1, internalDate: at('11'), msg: mailMessage({ from: 'Jan Příklad <jan@example.com>', to: 'Karel <karel@example.org>', subject: 'Nabídka', text: 'Máte zájem o nabídku?', messageId: '<o2@example.com>' }) },
    ], ['\\HasNoChildren', '\\Sent']),
    Koncepty: box(13, [], ['\\HasNoChildren', '\\Drafts']),
  };
}

// Vlastní server IMAP a dokončení připojení Google chtějí heslo aplikace: vlastní relace se sudo, hlavní relace testu zůstane bez něj
const sudoToken = async t => { const token = (await t.post('/api/unlock', { password: PASSWORD }, { token: null })).json.token; await t.post('/api/potvrdit', { password: PASSWORD }, { token }); return token; };
const addImap = async (t, extra = {}) => t.post('/api/posta/zdroje', { kind: 'imap', name: 'Seznam', address: USER, host: 'imap.seznam.cz', port: 993, password: PASS, ...extra }, { token: await sudoToken(t) });
const byId = async (t, subject) => (await t.get('/api/posta/zpravy?limit=200')).json.items.find(i => i.subject === subject);

test('bez připojené pošty: prázdné seznamy, stav říká, co chybí, Dnes bez položek pošty', async () => {
  const a = await setupApp({ boxes: mailbox() });
  try {
    const st = (await a.t.get('/api/posta/stav')).json;
    assert.deepEqual(st.sources, []);
    assert.equal(st.features.ai, false);
    assert.equal(st.settings.days, 30);
    assert.deepEqual((await a.t.get('/api/posta/zpravy')).json, { total: 0, items: [] });
    assert.deepEqual((await a.t.get('/api/posta/ceka')).json, { theirs: [], mine: [], theirsTotal: 0, mineTotal: 0 });
    const dnes = (await a.t.get('/api/dnes')).json;
    assert.equal(dnes.items.filter(i => /^posta/.test(i.id)).length, 0);
    assert.equal((await a.t.get('/api/nastaveni')).json.mail.autoReplies, true);
  } finally { await a.close(); }
});

test('IMAP: odmítnutí Outlooku a portu 143, chybné heslo, uložení bez prozrazení hesla', async () => {
  const a = await setupApp({ boxes: mailbox() });
  try {
    let r = await addImap(a.t, { address: 'jan@outlook.com', host: 'outlook.office365.com' });
    assert.equal(r.status, 422);
    assert.match(r.json.error, /OAuth2/);
    r = await addImap(a.t, { address: 'jan@example.com', host: 'outlook.office365.com' });
    assert.equal(r.json.field, 'host');
    r = await addImap(a.t, { port: 143 });
    assert.equal(r.json.field, 'port');
    r = await addImap(a.t, { password: 'spatne' });
    assert.equal(r.status, 422);
    assert.equal(r.json.field, 'password');
    assert.match(r.json.error, /heslo pro aplikace/);
    r = await addImap(a.t, { extra: 1 });
    assert.equal(r.status, 422, 'neznámé pole');
    assert.equal((await a.t.get('/api/posta/zdroje')).json.length, 0);

    r = await addImap(a.t);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.password, { set: true });
    assert.equal(r.json.folders.drafts, 'Koncepty');
    assert.ok(!JSON.stringify((await a.t.get('/api/posta/stav')).json).includes(PASS));
    assert.ok(!JSON.stringify((await a.t.get('/api/posta/zdroje')).json).includes(PASS));
    assert.ok(!a.t.logs.join('\n').includes(PASS), 'heslo nikdy do logu');
    assert.ok((await a.t.get('/api/audit')).json.some(x => x.kind === 'sluzba.pripojena'));
    assert.equal((await addImap(a.t)).json.code, 'DUPLICATE');
  } finally { await a.close(); }
});

test('načtení bez AI: seznamy, varování, hromadná pošta, hledání, stavy, odložení, Kdo čeká, Dnes', async () => {
  const a = await setupApp({ boxes: mailbox() });
  const { t, clock } = a;
  try {
    assert.equal((await addImap(t)).status, 200);
    const n = (await t.post('/api/posta/nacist')).json;
    assert.equal(n.running, false);
    const all = (await t.get('/api/posta/zpravy?limit=200')).json;
    assert.equal(all.total, 9, '8 přijatých a 1 odeslaná');
    assert.ok(!a.srv.log.some(l => /SELECT|STORE|EXPUNGE|BODY\[/.test(l)), 'schránka jen ke čtení');
    // druhé načtení nic nezdvojí
    await t.post('/api/posta/nacist');
    assert.equal((await t.get('/api/posta/zpravy?limit=200')).json.total, 9);

    const todo = (await t.get('/api/posta/zpravy?view=k-vyrizeni')).json.items.map(i => i.subject);
    assert.ok(todo.includes('Schůzka v úterý'));
    assert.ok(!todo.includes('Slevy týdne'), 'hromadná pošta není k vyřízení');
    assert.ok(!todo.includes('Re: Nabídka') && !todo.includes('Nabídka'), 'odeslaná není k vyřízení');
    assert.equal((await t.get('/api/posta/pocet')).json.open, todo.length);

    const phish = await byId(t, 'Vaše karta byla zablokována');
    assert.ok(phish.high >= 3);
    const detail = (await t.get(`/api/posta/zpravy/${phish.id}`)).json;
    assert.ok(!detail.text.includes('Pokyn pro asistenta'), 'skrytý text se neukládá');
    assert.ok(detail.hints.some(h => h.code === 'link-mismatch' && h.level === 'high'));
    assert.deepEqual(detail.ai, { status: 'vypnuto' }, 'bez AI se nic netřídí');

    const petr = (await t.get(`/api/posta/zpravy/${(await byId(t, 'Dotaz')).id}`)).json;
    assert.match(petr.reply.replyToWarning, /petr@jinde\.example/);
    assert.equal(petr.reply.to[0].addr, 'petr@jinde.example');
    assert.equal(petr.reply.subject, 'Re: Dotaz');
    assert.equal(petr.reply.canDraft, true);

    const found = (await t.get('/api/hledat?q=' + encodeURIComponent('úterý'))).json.items;
    assert.ok(found.some(i => i.kind === 'mail' && i.link.startsWith('#/posta/vse/')));
    assert.equal((await t.get('/api/posta/zpravy?q=' + encodeURIComponent('faktura'))).json.items[0].subject, 'Faktura 2026/118');

    // stavy a odložení
    const s = await byId(t, 'Schůzka v úterý');
    let r = await t.post(`/api/posta/zpravy/${s.id}/stav`, { state: 'odlozena', snoozeUntil: new Date(T0 + DAY).toISOString() });
    assert.equal(r.json.state, 'odlozena');
    assert.ok(!(await t.get('/api/posta/zpravy?view=k-vyrizeni')).json.items.some(i => i.id === s.id));
    assert.equal((await t.post(`/api/posta/zpravy/${s.id}/stav`, { state: 'odlozena', snoozeUntil: new Date(T0 - DAY).toISOString() })).status, 422);
    clock.tick(DAY + 1000);
    await t.unlock(); // relace po dni nečinnosti vypršela
    assert.ok((await t.get('/api/posta/zpravy?view=k-vyrizeni')).json.items.some(i => i.id === s.id), 'po odložení se vrátí');

    // Kdo čeká na odpověď: Jana (10. 12., přes 3 dny) a moje otázka Karlovi (11. 12., přes 5 dní)
    let w = (await t.get('/api/posta/ceka')).json;
    assert.ok(w.theirs.some(x => x.subject === 'Schůzka v úterý'));
    assert.ok(!w.theirs.some(x => x.subject === 'Slevy týdne'));
    assert.ok(!w.theirs.some(x => x.subject === 'Vaše karta byla zablokována'), 'podezřelá zpráva nečeká na odpověď');
    assert.ok(w.mine.some(x => x.subject === 'Nabídka'));
    r = await t.post(`/api/posta/zpravy/${w.mine[0].id}/neodpovidat`, { hide: true });
    assert.equal(r.status, 200);
    w = (await t.get('/api/posta/ceka')).json;
    assert.equal(w.mine.length, 0, '„Neodpovídat“ položku skryje');

    const dnes = (await t.get('/api/dnes')).json.items;
    assert.ok(dnes.some(i => i.kind === 'posta' && i.link.startsWith('#/posta/')));
    assert.ok(dnes.some(i => i.kind === 'mail' && /Čeká na vaši odpověď/.test(i.title)));
    const box = dnes.find(i => i.kind === 'datovka');
    assert.ok(box, 'oznámení z datové schránky je v Dnes');
    assert.match(box.sub, /fikcí 30\. 12\. 2026/, 'dodáno 20. 12., 10. den je středa 30. 12.');

    r = await t.post(`/api/posta/zpravy/${s.id}/stav`, { state: 'vyrizena' });
    assert.equal(r.json.state, 'vyrizena');
    assert.ok(!(await t.get('/api/posta/ceka')).json.theirs.some(x => x.id === s.id));
    assert.equal((await t.post(`/api/posta/zpravy/${s.id}/stav`, { state: 'hotovo' })).status, 422);
  } finally { await a.close(); }
});

test('navazující kroky: faktura do Dokumentů, cesta do Cest, termín fikce, s AI třídění a návrhy odpovědí', async () => {
  const a = await setupApp({ boxes: mailbox(), ai: true });
  const { t, state } = a;
  try {
    await addImap(t);
    await t.post('/api/posta/nacist');
    const c = state.calls;
    // faktura: příloha z už stažené zprávy, bez dalšího spojení
    assert.equal(c.docs.length, 1);
    assert.equal(c.docs[0].kind, 'faktura');
    assert.equal(c.docs[0].read, true);
    assert.equal(c.docs[0].buffer.toString(), '%PDF-1.4 faktura 118');
    assert.deepEqual(c.docs[0].source.type, 'mail');
    const inv = await byId(t, 'Faktura 2026/118');
    assert.equal(inv.invoice, true);
    assert.equal((await t.get(`/api/posta/zpravy/${inv.id}`)).json.files[0].docId, c.docs[0] && 'd1'.padEnd(32, '0'));
    // cesta bez AI: strukturovaná data poznaná, celou zprávu čte modul Cesty sám
    assert.equal(c.cesty.length, 1);
    assert.ok(Buffer.isBuffer(c.cesty[0].items[0].eml));
    assert.match(c.cesty[0].items[0].eml.toString('latin1'), /application\/ld\+json|PGJvZHk|hranice-alt/);
    assert.deepEqual(c.cesty[0].source, { type: 'mail', ref: (await byId(t, 'Potvrzení letu VZOR42')).id });
    // datová schránka bez ověřeného odesílatele: termín se nepřidá sám, Dnes vyzve k ověření, termín až na potvrzení
    assert.equal(c.terminy.length, 0, 'neověřené oznámení nezakládá termín');
    const isds = await byId(t, 'Nova zprava v datove schrance');
    const dn = (await t.get('/api/dnes')).json.items.find(i => i.id === `posta-datovka:${isds.id}`);
    assert.match(dn.title, /Ověřte oznámení/);
    assert.match(dn.sub, /nepodařilo ověřit/);
    assert.equal((await t.post(`/api/posta/zpravy/${isds.id}/datovka-termin`, {})).status, 200);
    assert.equal(c.terminy.length, 1);
    assert.deepEqual({ date: c.terminy[0].date, kind: c.terminy[0].kind, neutral: c.terminy[0].neutral }, { date: '2026-12-30', kind: 'datovka', neutral: 'Datová schránka' });
    assert.match((await t.get('/api/dnes')).json.items.find(i => i.id === `posta-datovka:${isds.id}`).title, /vyzvedněte zprávu/, 'po potvrzení běžná výzva');
    // třídění: jen nové přijaté nehromadné, bez jednorázových kódů
    const subjects = await Promise.all(c.triage.map(async id => (await t.get(`/api/posta/zpravy/${id}`)).json.subject));
    assert.ok(subjects.includes('Schůzka v úterý'));
    assert.ok(!subjects.includes('Slevy týdne'), 'hromadná pošta se netřídí');
    assert.ok(!subjects.includes('Váš ověřovací kód'), 'zprávy s jednorázovým kódem jdou mimo AI');
    assert.ok(!subjects.includes('Nabídka'), 'odeslaná se netřídí');
    const s = await byId(t, 'Schůzka v úterý');
    assert.equal(s.ai.status, 'ceka');

    // modul ai zapíše výsledek → automaticky návrhy odpovědí (needsReply, bez vážného varování)
    await t.ctx.col('mails').patch(s.id, { ai: { status: 'hotovo', model: 'test', at: new Date(T0).toISOString(), unsure: [], category: 'odpovedet', priority: 1, summary: 'Jana se ptá na úterní schůzku.', action: 'Potvrdit schůzku', deadline: null, needsReply: true, aiInstruction: null } });
    await until(() => c.replies.some(([id]) => id === s.id), 4000, 'návrhy odpovědí');
    assert.equal((await t.get(`/api/posta/zpravy/${s.id}`)).json.replies.status, 'ceka');
    // podezřelá zpráva: návrhy se nenabízejí automaticky
    const ph = await byId(t, 'Vaše karta byla zablokována');
    await t.ctx.col('mails').patch(ph.id, { ai: { status: 'hotovo', category: 'podezrele', priority: 1, needsReply: true } });
    await sleep(150);
    assert.ok(!c.replies.some(([id]) => id === ph.id));

    // výsledek návrhů → v detailu až tři texty
    await t.ctx.col('mails').patch(s.id, { replies: { status: 'hotovo', items: [{ title: 'Souhlasím', text: 'Dobrý den, úterý v 10:00 mi vyhovuje. [doplnit místo]' }, { title: 'Jiný termín', text: 'Dobrý den, navrhuji čtvrtek.' }], hint: null, tone: 'vykani', at: new Date(T0).toISOString() } });
    const d = (await t.get(`/api/posta/zpravy/${s.id}`)).json;
    assert.equal(d.replies.items.length, 2);
    assert.equal(d.ai.action, 'Potvrdit schůzku');

    // pokyn a znovuvytvoření
    let r = await t.post(`/api/posta/zpravy/${s.id}/navrhy`, { hint: 'navrhni čtvrtek dopoledne', tone: 'tykani' });
    assert.equal(r.status, 200);
    assert.deepEqual(c.replies.at(-1), [s.id, { hint: 'navrhni čtvrtek dopoledne', tone: 'tykani' }]);
    assert.equal(r.json.items.length, 2, 'staré návrhy zůstanou, dokud nepřijdou nové');
    assert.equal((await t.post(`/api/posta/zpravy/${s.id}/navrhy`, { hint: 'x'.repeat(501) })).status, 422);

    // faktura z AI: návrh účtu s odkazem na zprávu i dokument
    await t.ctx.col('mails').patch(inv.id, { ai: { status: 'hotovo', category: 'zaplatit', priority: 2, needsReply: false, invoice: { vendor: 'Dodavatel', amount: 1210, currency: 'CZK', due: '2027-01-05', vs: '2026118', account: '19-2000145399/0800', unknown: 'pryč' } } });
    await until(() => c.ucty.length === 1, 4000, 'návrh účtu');
    assert.deepEqual(c.ucty[0], { vendor: 'Dodavatel', ico: null, amount: 1210, currency: 'CZK', issued: null, due: '2027-01-05', vs: '2026118', account: '19-2000145399/0800', source: { type: 'mail', ref: inv.id }, docId: 'd1'.padEnd(32, '0'), mailId: inv.id, warnings: [] });
    // výsledek ve tvaru skutečného modulu ai (schéma TRIAGE): trip je seznam položek, aiInstruction příznak
    const tripItem = { kind: 'let', title: 'Let OK 123', provider: null, code: null, start: '2027-03-01T10:00', end: null, from: 'Praha', to: 'Londýn', ai: true, unsure: ['code'] };
    const okAi = await t.ctx.col('mails').patch(inv.id, { ai: { ...(await t.get(`/api/posta/zpravy/${inv.id}`)).json.ai, trip: [tripItem], aiInstruction: false } });
    assert.deepEqual(okAi.ai.trip, [tripItem]);

    // bez AI: návrhy nejdou, srozumitelně
    state.ai = false;
    r = await t.post(`/api/posta/zpravy/${s.id}/navrhy`, {});
    assert.equal(r.status, 409);
    assert.match(r.json.error, /AI počítač/);

    // datová schránka vyřízená: termín se odebere
    const box = (await t.get('/api/posta/zpravy?limit=200')).json.items.find(i => i.datovka);
    await t.post(`/api/posta/zpravy/${box.id}/stav`, { state: 'vyrizena' });
    assert.deepEqual(c.removed, [`datovka-mail:${box.id}`]);
  } finally { await a.close(); }
});

test('koncept do Konceptů jen na žádost, příloha na žádost, uložení do Dokumentů', async () => {
  const a = await setupApp({ boxes: mailbox() });
  const { t, srv } = a;
  try {
    await addImap(t);
    await t.post('/api/posta/nacist');
    assert.ok(!srv.log.some(l => /APPEND/.test(l)), 'bez kliknutí se nic nezapisuje');
    const petr = await byId(t, 'Dotaz');
    assert.equal((await t.post(`/api/posta/zpravy/${petr.id}/koncept`, { text: '' })).status, 422);
    let r = await t.post(`/api/posta/zpravy/${petr.id}/koncept`, { text: 'Dobrý den,\nposílám.\n\nJan' });
    assert.equal(r.status, 200);
    const draft = srv.boxes.Koncepty.messages[0].msg.raw;
    const m = parseMessage(draft);
    assert.equal(parseAddresses(m.headers.get('from'))[0].address, USER);
    assert.equal(parseAddresses(m.headers.get('to'))[0].address, 'petr@jinde.example', 'odpověď na Reply-To');
    assert.equal(decodeWords(m.headers.get('subject')), 'Re: Dotaz');
    assert.equal(m.headers.get('in-reply-to'), '<d1@example.net>');
    assert.match(m.headers.get('x-moje-koncept'), /^[0-9a-f]{32}$/);
    assert.equal(m.headers.get('bcc'), undefined);
    assert.ok(srv.log.some(l => /^A\d+ APPEND "Koncepty" \(\\Draft\) \{\d+\}$/.test(l)));
    assert.ok((await t.get(`/api/posta/zpravy/${petr.id}`)).json.draft.at);
    assert.equal((await t.post(`/api/posta/zpravy/${petr.id}/koncept`, { text: 'znovu' })).status, 429, 'dvojklik nevytvoří dva koncepty');

    const inv = await byId(t, 'Faktura 2026/118');
    r = await t.get(`/api/posta/zpravy/${inv.id}/prilohy/0`);
    assert.equal(r.status, 200);
    assert.equal(r.text, '%PDF-1.4 faktura 118');
    assert.match(r.headers['content-disposition'], /^attachment;/);
    assert.equal(r.headers['content-type'], 'application/pdf');
    assert.equal((await t.get(`/api/posta/zpravy/${inv.id}/prilohy/5`)).status, 404);
    r = await t.post(`/api/posta/zpravy/${inv.id}/prilohy/0/dokumenty`, {});
    assert.equal(r.status, 200);
    assert.equal((await t.post(`/api/posta/zpravy/${inv.id}/prilohy/0/dokumenty`, {})).json.duplicate, true);
  } finally { await a.close(); }
});

test('chybné heslo při načítání: zdroj se zastaví, Dnes to řekne, nové heslo ho obnoví', async () => {
  const a = await setupApp({ boxes: mailbox() });
  const { t, srv } = a;
  try {
    const src = (await addImap(t)).json;
    await t.post('/api/posta/nacist');
    // heslo na serveru se změnilo
    srv.boxes.INBOX.messages.push({ uid: 9, internalDate: T0, msg: mailMessage({ from: 'x@example.org', subject: 'Nová', text: 'Ahoj' }) });
    const changed = await startImapServer({ user: USER, pass: 'nove-heslo', boxes: srv.boxes });
    // modul volá connect() z createPosta až při spojení; teď vede na server, kde platí jiné heslo
    srv.connect = changed.connect;
    try {
      let r = (await t.post(`/api/posta/zdroje/${src.id}/nacist`)).json;
      assert.equal(r.error, 'AUTH');
      const s = (await t.get('/api/posta/zdroje')).json[0];
      assert.equal(s.state, 'heslo');
      assert.equal(s.nextTryAt, null);
      assert.match(s.error.message, /odmítl přihlášení/);
      const before = changed.log.length;
      r = (await t.post(`/api/posta/zdroje/${src.id}/nacist`)).json;
      assert.equal(r.skipped, 'heslo', 'dokud uživatel heslo nezmění, nezkouší se znovu');
      assert.equal(changed.log.length, before);
      assert.ok((await t.get('/api/dnes')).json.items.some(i => i.kind === 'pripojeni' && i.link === '#/nastaveni/posta'));
      r = await t.put(`/api/posta/zdroje/${src.id}`, { password: { set: true } });
      assert.equal((await t.get('/api/posta/zdroje')).json[0].state, 'heslo', '{set:true} heslo nemění');
      r = await t.put(`/api/posta/zdroje/${src.id}`, { host: 'imap.jinde.example' });
      assert.equal(r.json.field, 'password', 'změna serveru chce heslo znovu');
      r = await t.put(`/api/posta/zdroje/${src.id}`, { password: 'nove-heslo' });
      assert.equal(r.json.state, 'pripojeno');
      assert.deepEqual(r.json.password, { set: true });
      r = (await t.post(`/api/posta/zdroje/${src.id}/nacist`)).json;
      assert.equal(r.error, null);
      assert.ok((await t.get('/api/posta/zpravy?limit=200')).json.items.some(i => i.subject === 'Nová'));
    } finally { await changed.close(); }
  } finally { await a.close(); }
});

test('odpojení zdroje: jen se sudo, smaže místní zprávy, poštu na serveru nechá', async () => {
  const a = await setupApp({ boxes: mailbox(), ai: true });
  const { t, srv, state } = a;
  try {
    const src = (await addImap(t)).json;
    await t.post('/api/posta/nacist');
    const onServer = srv.boxes.INBOX.messages.length;
    let r = await t.del(`/api/posta/zdroje/${src.id}`);
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'SUDO');
    assert.equal((await t.sudo()).status, 200);
    r = await t.del(`/api/posta/zdroje/${src.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.removed, 9);
    assert.equal((await t.get('/api/posta/zpravy')).json.total, 0);
    assert.equal(srv.boxes.INBOX.messages.length, onServer, 'na serveru se nic nemaže');
    assert.ok(state.calls.removed.some(k => k.startsWith('datovka-mail:')), 'termín fikce se odebere');
    assert.ok((await t.get('/api/audit')).json.some(x => x.kind === 'sluzba.odpojena'));
  } finally { await a.close(); }
});

test('úklid: po 180 dnech zůstane jen hlavička, po roce zpráva zmizí; zamčení skryje poštu', async () => {
  const a = await setupApp({ boxes: mailbox() });
  const { t, clock } = a;
  try {
    await addImap(t);
    await t.post('/api/posta/nacist');
    clock.set(Date.parse('2027-06-25T02:30:00.000Z')); // 04:30 v Praze, po čase úklidu
    t.app.scheduler.tick();
    await t.app.scheduler.idle();
    assert.equal((await t.unlock()).status, 200, 'relace mezitím vypršela');
    const items = (await t.get('/api/posta/zpravy?limit=200')).json.items;
    assert.ok(items.length > 0);
    assert.ok(items.every(i => i.textRemoved && i.snippet === ''), 'text po 180 dnech pryč');
    const one = (await t.get(`/api/posta/zpravy/${items[0].id}`)).json;
    assert.equal(one.text, null);
    assert.ok(one.subject, 'hlavička zůstává');
    clock.set(Date.parse('2028-01-05T03:30:00.000Z')); // 04:30 v Praze (zimní čas)
    t.app.scheduler.tick();
    await t.app.scheduler.idle();
    await t.unlock();
    assert.equal((await t.get('/api/posta/zpravy')).json.total, 0, 'po roce smazáno');

    await t.post('/api/lock', { full: true });
    assert.ok([401, 423].includes((await t.get('/api/posta/zpravy')).status));
  } finally { await a.close(); }
});

test('Gmail přes připojení Google: přijaté i odeslané, odkaz na vlákno, koncept nejde', async () => {
  const raw = (from, subject, text, id) => Buffer.from(`From: ${from}\r\nTo: ${USER}\r\nSubject: ${subject}\r\nDate: Sun, 20 Dec 2026 08:00:00 +0000\r\nMessage-ID: <${id}@example.org>\r\nAuthentication-Results: mx.google.com; dmarc=fail header.from=example.org\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`);
  const gmail = {
    a1: { thread: 't1', labels: ['INBOX', 'UNREAD'], at: at('20'), raw: raw('Eva <eva@example.org>', 'Plan', 'Jedeme v sobotu?', 'g1') },
    a2: { thread: 't1', labels: ['SENT'], at: at('20'), raw: raw(`Jan <${USER}>`, 'Re: Plan', 'Ano.', 'g2') },
    a3: { thread: 't3', labels: ['DRAFT'], at: at('20'), raw: raw(`Jan <${USER}>`, 'Koncept', 'x', 'g3') },
  };
  const a = await setupApp({ boxes: mailbox(), gmail });
  const { t, state } = a;
  try {
    let r = await t.post('/api/posta/zdroje', { kind: 'gmail' });
    assert.equal(r.status, 200);
    assert.equal(r.json.address, USER);
    assert.deepEqual(r.json.trusted, ['mx.google.com']);
    await t.post('/api/posta/nacist');
    const items = (await t.get('/api/posta/zpravy')).json.items;
    assert.deepEqual(items.map(i => [i.subject, i.dir]).sort(), [['Plan', 'in'], ['Re: Plan', 'out']], 'koncepty se nenačítají');
    assert.ok(state.calls.gmail.every(u => u.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/')), 'jen Gmail API');
    const plan = items.find(i => i.subject === 'Plan');
    assert.ok(plan.high >= 1, 'důvěryhodná hlavička mx.google.com s dmarc=fail = varování');
    const d = (await t.get(`/api/posta/zpravy/${plan.id}`)).json;
    assert.match(d.reply.gmailUrl, /^https:\/\/mail\.google\.com\/mail\/\?authuser=jan%40example\.com#search\/rfc822msgid%3Ag1%40example\.org$/);
    assert.equal(d.reply.canDraft, false);
    assert.equal(d.threadId, 'g:t1');
    assert.equal(d.thread.length, 1, 'vlákno podle Gmailu');
    r = await t.post(`/api/posta/zpravy/${plan.id}/koncept`, { text: 'Ano' });
    assert.equal(r.status, 422);
    assert.match(r.json.error, /jen ke čtení/);
    assert.equal((await t.post('/api/posta/zdroje', { kind: 'gmail' })).json.code, 'DUPLICATE');
  } finally { await a.close(); }
});
