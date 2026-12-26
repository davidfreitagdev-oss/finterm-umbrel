// Regresní testy nálezů revize modulu Pošta: zpráva s hodnotou mimo meze schématu nezastaví načítání (IMAP i Gmail),
// strop odpovědi Gmailu u příloh, odmítnuté přihlášení s [ALERT] zastaví účet, [ALERT] při připojení se ukáže,
// výsledek třídění AI ve skutečném tvaru projde, oznámení z datové schránky od neověřeného odesílatele jen jako výzva,
// volba „nevybráno“ u složek vydrží další načtení. Žádná síť: falešný server IMAP, falešný Google přes fetchImpl.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import google from '../../finterm-terminal/hooks/moje/lib/mod/google.js';
import { parseMessage } from '../../finterm-terminal/hooks/moje/lib/mail/mime.js';
import { buildRecord } from '../../finterm-terminal/hooks/moje/lib/mod/posta/record.js';
import { MAIL } from '../../finterm-terminal/hooks/moje/lib/mod/posta/schema.js';
import { validate } from '../../finterm-terminal/hooks/moje/lib/schema.js';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';

const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42';
const T0 = Date.parse('2026-12-21T09:00:00.000Z');
const at = d => Date.parse(`2026-12-${d}T08:00:00Z`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000, what = 'podmínka') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`nedočkal jsem se: ${what}`); await sleep(20); }
}

function stubs(state) {
  const calls = state.calls = { docs: [], terminy: [], removed: [], gmail: [] };
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.api.ai = { enabled: () => false, triage: async () => {}, replies: async () => {} };
      ctx.api.dokumenty = { add: async o => { calls.docs.push(o); return { id: `d${calls.docs.length}`.padEnd(32, '0'), duplicate: false }; } };
      ctx.api.terminy = { upsert: async o => { calls.terminy.push(o); return { id: 't1' }; }, remove: async k => { calls.removed.push(k); } };
      if (state.gmail) {
        ctx.api.google = {
          status: async () => ({ mail: { state: 'pripojeno', account: USER } }),
          request: async (service, url) => {
            calls.gmail.push(url);
            const u = new URL(url), p = u.pathname.replace('/gmail/v1/users/me', '');
            if (p === '/profile') return { emailAddress: USER };
            if (p === '/messages') return { messages: Object.keys(state.gmail).map(id => ({ id, threadId: `t${id}` })) };
            const id = p.split('/')[2], raw = state.gmail[id];
            if (u.searchParams.get('format') === 'minimal') return { id, threadId: `t${id}`, labelIds: ['INBOX'], sizeEstimate: raw.length, internalDate: String(at('20')) };
            return { id, raw: raw.toString('base64url') };
          },
        };
      }
    },
  };
}

async function setupApp({ boxes, gmail = null, server = {}, host = 'imap.seznam.cz' } = {}) {
  const srv = await startImapServer({ user: USER, pass: PASS, boxes, ...server });
  const state = { gmail };
  const t = await createTestApp({ clock: fakeClock(T0), modules: [stubs(state), createPosta({ connect: () => srv.connect(), timeout: 3000 })] });
  await t.setup();
  const add = async (extra = {}) => { await t.sudo(); return t.post('/api/posta/zdroje', { kind: 'imap', name: 'Schránka', address: USER, host, port: 993, password: PASS, ...extra }); };
  return { t, srv, state, add, close: async () => { await t.close(); await srv.close(); } };
}

/* ---------- zprávy s hodnotami mimo meze schématu ---------- */

const LONG_ID = `<${'a'.repeat(240)}@${'b'.repeat(70)}.example>`; // 320 znaků: projde msgIds, ne schéma (300)
const cal = (extra, method = 'REQUEST') => `MIME-Version: 1.0\r\nContent-Type: text/calendar; method=REQUEST; charset=utf-8\r\n\r\nBEGIN:VCALENDAR\r\nMETHOD:${method}\r\nBEGIN:VEVENT\r\nUID:u1\r\nDTSTART:20261222T090000Z\r\nSUMMARY:Porada\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`;
const POISON = {
  'Message-ID 320 znaků': `Message-ID: ${LONG_ID}\r\nContent-Type: text/plain\r\n\r\nx`,
  'In-Reply-To 320 znaků': `Message-ID: <ok1@example.org>\r\nIn-Reply-To: ${LONG_ID}\r\nContent-Type: text/plain\r\n\r\nx`,
  'References 320 znaků': `Message-ID: <ok2@example.org>\r\nReferences: ${LONG_ID}\r\nContent-Type: text/plain\r\n\r\nx`,
  'bez Message-ID, dlouhý předmět a adresa': `Subject: ${'P'.repeat(260)}\r\nContent-Type: text/plain\r\n\r\nx`,
  'SEQUENCE:200000': `Message-ID: <s1@example.org>\r\n${cal('SEQUENCE:200000\r\n')}`,
  'SEQUENCE:-1': `Message-ID: <s2@example.org>\r\n${cal('SEQUENCE:-1\r\n')}`,
  'PARTSTAT dlouhý': `Message-ID: <s3@example.org>\r\n${cal(`ATTENDEE;PARTSTAT=X-${'A'.repeat(40)}:mailto:${USER}\r\n`)}`,
  'STATUS dlouhý': `Message-ID: <s4@example.org>\r\n${cal(`STATUS:${'C'.repeat(40)}\r\n`)}`,
  'METHOD dlouhý': `Message-ID: <s5@example.org>\r\n${cal('', `X-${'M'.repeat(30)}`)}`,
};
const poisonRaw = (name, rest) => Buffer.from(`From: ${name.startsWith('bez') ? `${'b'.repeat(60)}@${'c'.repeat(200)}.example` : 'Pozvanka <org@example.org>'}\r\nTo: ${USER}\r\n${/^Subject:/m.test(rest) ? '' : `Subject: ${name}\r\n`}${rest}`);

test('záznam z cizí zprávy je vždy v mezích schématu MAIL (Message-ID, vlákno, pozvánka)', () => {
  for (const [name, rest] of Object.entries(POISON)) {
    const { rec } = buildRecord(parseMessage(poisonRaw(name, rest)), { sourceId: 'zdroj1', dir: 'in', remoteId: 'in:1:1', own: [USER], internalDate: at('20') });
    const r = validate(MAIL, rec);
    assert.ok(r.ok, `${name}: ${r.errors[0]?.path} – ${r.errors[0]?.message}`);
  }
  const { rec } = buildRecord(parseMessage(poisonRaw('SEQUENCE:200000', POISON['SEQUENCE:200000'])), { sourceId: 'z', dir: 'in', remoteId: 'x', own: [USER] });
  assert.equal(rec.invite.sequence, 100000);
  const long = buildRecord(parseMessage(poisonRaw('Message-ID 320 znaků', POISON['Message-ID 320 znaků'])), { sourceId: 'z', dir: 'in', remoteId: 'y' }).rec;
  assert.equal(long.messageId, null, 'příliš dlouhé ID se nepoužije');
});

test('IMAP: zprávy mimo meze schématu nezastaví složku, ostatní se uloží a UID se posune', async () => {
  const names = Object.keys(POISON);
  const msgs = [{ uid: 1, internalDate: at('15'), msg: mailMessage({ from: 'Jana <jana@example.org>', subject: 'Normální 1', text: 'Dobrý den', messageId: '<n1@example.org>' }) }];
  names.forEach((n, i) => msgs.push({ uid: 2 + i, internalDate: at('16'), msg: { raw: poisonRaw(n, POISON[n]) } }));
  msgs.push({ uid: 50, internalDate: at('17'), msg: mailMessage({ from: 'Petr <petr@example.org>', subject: 'Normální 3', text: 'Dobrý den', messageId: '<n3@example.org>' }) });
  const a = await setupApp({ boxes: { INBOX: box(11, msgs) } });
  try {
    const src = (await a.add()).json;
    let r = (await a.t.post(`/api/posta/zdroje/${src.id}/nacist`)).json;
    assert.equal(r.error, null);
    const list = (await a.t.get('/api/posta/zpravy?limit=200')).json;
    assert.equal(list.total, msgs.length, 'uloží se všechny zprávy včetně normálních okolo');
    const s = a.t.ctx.col('mailSources').get(src.id);
    assert.equal(s.state, 'pripojeno');
    assert.equal(s.sync.in.lastUid, 50, 'UID se posunulo za poslední zprávu');
    r = (await a.t.post(`/api/posta/zdroje/${src.id}/nacist`)).json;
    assert.deepEqual([r.error, r.count], [null, 0], 'další běh nic neopakuje a neselže');
    const inv = list.items.find(i => i.subject === 'SEQUENCE:200000');
    assert.equal((await a.t.get(`/api/posta/zpravy/${inv.id}`)).json.invite.sequence, 100000);
  } finally { await a.close(); }
});

test('Gmail: zpráva s Message-ID nad mez nezastaví načítání, gmailAfter se posune', async () => {
  const mk = (id, subj) => Buffer.from(`From: Eva <eva@example.org>\r\nTo: ${USER}\r\nSubject: ${subj}\r\nMessage-ID: ${id}\r\nContent-Type: text/plain\r\n\r\nahoj\r\n`);
  const gmail = { a1: mk('<ok1@example.org>', 'Normální'), a2: mk(LONG_ID, 'Otrava'), a3: mk('<ok3@example.org>', 'Normální 3') };
  const a = await setupApp({ boxes: { INBOX: box(1, []) }, gmail });
  try {
    const src = (await a.t.post('/api/posta/zdroje', { kind: 'gmail' })).json;
    const r = (await a.t.post(`/api/posta/zdroje/${src.id}/nacist`)).json;
    assert.equal(r.error, null);
    assert.equal((await a.t.get('/api/posta/zpravy')).json.total, 3);
    assert.ok(a.t.ctx.col('mailSources').get(src.id).gmailAfter > 0);
  } finally { await a.close(); }
});

/* ---------- Gmail: přílohy nad 6 MB přes skutečný modul google ---------- */

test('Gmail přes skutečné připojení Google: faktura 7 MB se uloží, příloha nad 25 MB se nestahuje, nic se nepozastaví', async () => {
  const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com', CLIENT_SECRET = 'GOCSPX-ukazkovyTajnyKlic000000000';
  const SIZE = 7_000_000, HUGE = 26 * 1024 * 1024;
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
  const b64 = s => Buffer.from(s).toString('base64url');
  const codes = new Map(), api = [];
  let seq = 0;
  const part = (partId, name, size, att) => ({ partId, mimeType: 'application/pdf', filename: name, headers: [{ name: 'Content-Type', value: `application/pdf; name=${name}` }, { name: 'Content-Disposition', value: `attachment; filename=${name}` }], body: { size, attachmentId: att } });
  const fetchImpl = fakeFetch(async (url, init) => {
    const u = new URL(url);
    if (u.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(init.body);
      if (body.get('grant_type') === 'authorization_code') return json(200, { access_token: `ya29.x${++seq}`, expires_in: 3599, token_type: 'Bearer', scope: codes.get(body.get('code')), refresh_token: '1//r' });
      return json(200, { access_token: `ya29.x${++seq}`, expires_in: 3599, token_type: 'Bearer' });
    }
    api.push(u.pathname + u.search);
    const p = u.pathname.replace('/gmail/v1/users/me', '');
    if (p === '/profile') return json(200, { emailAddress: USER });
    if (p === '/messages') return json(200, { messages: [{ id: 'm1', threadId: 't1' }] });
    if (p === '/messages/m1' && u.searchParams.get('format') === 'minimal') return json(200, { id: 'm1', threadId: 't1', labelIds: ['INBOX'], sizeEstimate: SIZE + HUGE, internalDate: String(T0 - 3600_000) });
    if (p === '/messages/m1' && u.searchParams.get('format') === 'full') {
      return json(200, { id: 'm1', threadId: 't1', payload: { partId: '', mimeType: 'multipart/mixed', headers: [{ name: 'From', value: 'Dodavatel <fakturace@dodavatel.example>' }, { name: 'To', value: USER }, { name: 'Subject', value: 'Faktura 2026/7' }, { name: 'Message-ID', value: '<f7@dodavatel.example>' }], body: { size: 0 }, parts: [
        { partId: '0', mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }], body: { size: 10, data: b64('V příloze faktura.') } },
        part('1', 'faktura.pdf', SIZE, 'att1'), part('2', 'archiv-faktur.pdf', HUGE, 'att2')] } });
    }
    if (p === '/messages/m1/attachments/att1') return json(200, { size: SIZE, data: Buffer.alloc(SIZE, 0x25).toString('base64url') });
    return json(404, {});
  });
  const state = {};
  const t = await createTestApp({ clock: fakeClock(T0), fetchImpl, modules: [google, stubs(state), createPosta()] });
  try {
    await t.setup();
    const z = (await t.post('/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
    const auth = new URL(z.url), code = '4/0Akod1';
    codes.set(code, auth.searchParams.get('scope'));
    const back = new URL(auth.searchParams.get('redirect_uri'));
    for (const [k, v] of [['state', auth.searchParams.get('state')], ['code', code], ['scope', auth.searchParams.get('scope')]]) back.searchParams.set(k, v);
    await t.sudo(); assert.equal((await t.post('/api/google/mail/dokoncit', { url: back.href })).status, 200);
    assert.equal((await t.post('/api/posta/zdroje', { kind: 'gmail' })).status, 200);
    await until(async () => (await t.get('/api/posta/zpravy')).json.total === 1, 8000, 'zpráva z Gmailu');
    await until(() => state.calls.docs.length >= 1, 8000, 'faktura v Dokumentech');
    assert.equal(state.calls.docs.length, 1, 'jen faktura do 25 MB');
    assert.equal(state.calls.docs[0].buffer.length, SIZE, 'celá faktura');
    const m = (await t.get('/api/posta/zpravy')).json.items[0];
    let r = await t.get(`/api/posta/zpravy/${m.id}/prilohy/0`);
    assert.equal(r.status, 200);
    assert.equal(r.body.length, SIZE);
    r = await t.get(`/api/posta/zpravy/${m.id}/prilohy/1`);
    assert.equal(r.status, 413);
    assert.match(r.json.error, /25 MB/);
    assert.ok(!api.some(x => x.includes('att2')), 'příloha nad 25 MB se vůbec nestahuje');
    const n = (await t.post('/api/posta/nacist')).json;
    assert.equal(n.results[0].error, null, 'připojení Google se nepozastavilo');
    assert.ok(!t.logs.some(l => /RATE/.test(l)), t.logs.filter(l => /posta|google/.test(l)).join('; '));
  } finally { await t.close(); }
});

/* ---------- přihlášení ---------- */

test('IMAP: odmítnuté přihlášení s [ALERT] zastaví účet a ukáže text serveru; [UNAVAILABLE] se zkusí později', async () => {
  const boxes = { INBOX: box(11, [{ uid: 1, internalDate: at('15'), msg: mailMessage({ from: 'Jana <jana@example.org>', subject: 'A', text: 'x', messageId: '<a@example.org>' }) }]) };
  const a = await setupApp({ boxes });
  try {
    const src = (await a.add()).json;
    await a.t.post(`/api/posta/zdroje/${src.id}/nacist`);
    const run = async resp => {
      const bad = await startImapServer({ user: USER, pass: PASS, boxes, handle: c => (/^AUTHENTICATE PLAIN \S+$/.test(c) ? [`TAG ${resp}\r\n`] : null) });
      a.srv.connect = bad.connect;
      try {
        await a.t.put(`/api/posta/zdroje/${src.id}`, { password: PASS }); // jako nové heslo: stav se obnoví a spustí se načtení
        await until(() => a.t.ctx.col('mailSources').get(src.id).state !== 'pripojeno', 4000, 'výsledek přihlášení');
        const logins = () => bad.log.filter(l => /AUTHENTICATE/.test(l)).length;
        const before = logins();
        const again = (await a.t.post(`/api/posta/zdroje/${src.id}/nacist`)).json;
        return { s: (await a.t.get('/api/posta/zdroje')).json[0], again, tries: logins() - before };
      } finally { await bad.close(); }
    };
    let x = await run('NO [ALERT] Please log in via your web browser (Failure)');
    assert.equal(x.s.state, 'heslo', 'účet se zastaví');
    assert.equal(x.s.error.code, 'AUTH');
    assert.equal(x.s.nextTryAt, null);
    assert.deepEqual(x.s.alerts, ['Please log in via your web browser (Failure)'], 'text [ALERT] pro uživatele');
    assert.equal(x.again.skipped, 'heslo');
    assert.equal(x.tries, 0, 'žádný další pokus o přihlášení');
    x = await run('NO [UNAVAILABLE] Temporary failure');
    assert.equal(x.s.state, 'chyba', 'přechodná nedostupnost účet nezastaví');
    assert.equal(x.s.error.code, 'UNAVAILABLE');
    assert.match(x.s.error.message, /dočasně nedostupný/);
    assert.ok(x.s.nextTryAt);
  } finally { await a.close(); }
});

test('IMAP: [ALERT] od serveru při připojování schránky je v chybové hlášce', async () => {
  const a = await setupApp({ boxes: { INBOX: box(1, []) }, server: { alert: true } });
  try {
    const r = await a.add({ password: 'spatne-heslo' });
    assert.equal(r.status, 422);
    assert.equal(r.json.field, 'password');
    assert.match(r.json.error, /odmítl přihlášení.*Server schránky k tomu píše: „Prihlaseni z noveho zarizeni“/);
    assert.ok(!r.json.error.includes('spatne-heslo'));
  } finally { await a.close(); }
});

/* ---------- výsledek AI ve skutečném tvaru ---------- */

test('výsledek třídění AI se 45 nejistými poli a cestami jako seznamem projde schématem pošty', () => {
  const unsure = ['deadline', 'invoice.amount', 'invoice.issued', 'invoice.due', 'invoice.vs', 'invoice.ico', 'invoice.account', 'invoice.vendor', 'summary', 'action'];
  for (let i = 0; i < 5; i++) for (const f of ['start', 'end', 'code', 'title', 'provider', 'from', 'to']) unsure.push(`trip[${i}].${f}`);
  assert.equal(unsure.length, 45);
  const trip = Array.from({ length: 5 }, (_, i) => ({ kind: 'let', title: `Let ${i}`, provider: null, code: null, start: '2027-03-01', end: null, from: 'Praha', to: 'Londýn', ai: true, unsure: ['code'] }));
  const rec = { sourceId: 'z1', remoteId: 'in:1:1', threadId: 'm:<a@b>', dir: 'in', from: { name: null, addr: 'a@example.org' }, subject: 'x', at: '2026-12-20T08:00:00.000Z', state: 'nova',
    ai: { status: 'hotovo', model: 'm', at: '2026-12-21T09:00:00.000Z', error: null, unsure, category: 'informace', priority: 2, summary: 'Potvrzení.', action: null, deadline: null, needsReply: false, invoice: null, trip, aiInstruction: false } };
  const r = validate(MAIL, rec);
  assert.ok(r.ok, `${r.errors[0]?.path} – ${r.errors[0]?.message}`);
});

/* ---------- datová schránka ---------- */

const isdsRaw = (ar, id) => Buffer.from(`Authentication-Results: ${ar}\r\nFrom: ISDS <notifikace@datovka.gov.cz>\r\nTo: ${USER}\r\nSubject: Nova zprava v datove schrance\r\nMessage-ID: <${id}>\r\nContent-Type: text/plain\r\n\r\nDo datove schranky byla dodana zprava.\r\n`);

test('datová schránka: podvržené oznámení nezaloží termín a v Dnes je jen výzva k ověření', async () => {
  const a = await setupApp({ boxes: { INBOX: box(11, [{ uid: 1, internalDate: at('21'), msg: { raw: isdsRaw('mx.seznam.example; spf=fail smtp.mailfrom=evil.test; dmarc=fail header.from=datovka.gov.cz', 'x@evil.test') } }]) } });
  try {
    await a.add();
    await a.t.post('/api/posta/nacist');
    const m = (await a.t.get('/api/posta/zpravy')).json.items[0];
    const d = (await a.t.get(`/api/posta/zpravy/${m.id}`)).json;
    assert.deepEqual(d.datovka, { delivered: '2026-12-21', fiction: '2026-12-31', verified: false, confirmed: false });
    assert.deepEqual(a.state.calls.terminy, [], 'žádný termín z neověřeného e-mailu');
    const dn = (await a.t.get('/api/dnes')).json.items.filter(i => i.kind === 'datovka');
    assert.equal(dn.length, 1);
    assert.equal(dn[0].title, 'Ověřte oznámení z datové schránky');
    assert.match(dn[0].sub, /ne přes odkaz v e-mailu/);
    // vrácení z vyřízených termín nezaloží, potvrzení ano
    await a.t.post(`/api/posta/zpravy/${m.id}/stav`, { state: 'vyrizena' });
    await a.t.post(`/api/posta/zpravy/${m.id}/stav`, { state: 'nova' });
    assert.deepEqual(a.state.calls.terminy, []);
    const r = await a.t.post(`/api/posta/zpravy/${m.id}/datovka-termin`, {});
    assert.equal(r.status, 200);
    assert.equal(a.state.calls.terminy.length, 1);
    assert.equal(a.state.calls.terminy[0].date, '2026-12-31');
    const after = (await a.t.get(`/api/posta/zpravy/${m.id}`)).json.datovka;
    assert.deepEqual([after.verified, after.confirmed], [false, true], 'potvrdil uživatel, ne server');
    assert.equal((await a.t.post(`/api/posta/zpravy/${m.id}/datovka-termin`, { x: 1 })).status, 422, 'vstup má schéma');
  } finally { await a.close(); }
});

test('datová schránka: oznámení ověřené důvěryhodným serverem (DMARC) založí termín samo', async () => {
  const a = await setupApp({ host: 'imap.gmail.com', boxes: { INBOX: box(11, [{ uid: 1, internalDate: at('21'), msg: { raw: isdsRaw('mx.google.com; dkim=pass header.i=@datovka.gov.cz; spf=pass smtp.mailfrom=datovka.gov.cz; dmarc=pass (p=REJECT) header.from=datovka.gov.cz', 'ok@datovka.gov.cz') } }]) } });
  try {
    await a.add();
    await a.t.post('/api/posta/nacist');
    const m = (await a.t.get('/api/posta/zpravy')).json.items[0];
    assert.equal(m.datovka.verified, true);
    assert.equal(a.state.calls.terminy.length, 1);
    assert.equal(a.state.calls.terminy[0].sourceKey, `datovka-mail:${m.id}`);
    assert.match((await a.t.get('/api/dnes')).json.items.find(i => i.kind === 'datovka').title, /vyzvedněte zprávu/);
  } finally { await a.close(); }
});

/* ---------- složky ---------- */

test('volba „nevybráno“ u odeslané pošty a Konceptů vydrží další načtení', async () => {
  const boxes = {
    INBOX: box(11, [{ uid: 1, internalDate: at('15'), msg: mailMessage({ from: 'Jana <jana@example.org>', subject: 'A', text: 'x', messageId: '<a@example.org>' }) }]),
    'Odeslan&AOE-': box(12, [{ uid: 1, internalDate: at('16'), msg: mailMessage({ from: `Jan <${USER}>`, to: 'k@example.org', subject: 'Odeslaná', text: 'y?', messageId: '<o@example.com>' }) }], ['\\HasNoChildren', '\\Sent']),
    Koncepty: box(13, [], ['\\HasNoChildren', '\\Drafts']),
  };
  const a = await setupApp({ boxes });
  try {
    const src = (await a.add()).json;
    await a.t.post(`/api/posta/zdroje/${src.id}/nacist`);
    let r = await a.t.put(`/api/posta/zdroje/${src.id}`, { folders: { sent: null, drafts: null } });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.folders.sent, r.json.folders.drafts], ['', '']);
    boxes['Odeslan&AOE-'].messages.push({ uid: 2, internalDate: at('20'), msg: mailMessage({ from: `Jan <${USER}>`, to: 'k@example.org', subject: 'Další odeslaná', text: 'z', messageId: '<o2@example.com>' }) });
    const before = a.srv.log.length;
    await a.t.post(`/api/posta/zdroje/${src.id}/nacist`);
    const s = (await a.t.get('/api/posta/zdroje')).json[0];
    assert.deepEqual([s.folders.sent, s.folders.drafts], ['', ''], 'načtení volbu nepřepíše');
    assert.ok(!a.srv.log.slice(before).some(l => /Odeslan/.test(l)), 'odeslaná pošta se nenačítá');
    const one = (await a.t.get('/api/posta/zpravy?limit=200')).json.items.find(i => i.subject === 'A');
    assert.equal((await a.t.get(`/api/posta/zpravy/${one.id}`)).json.reply.canDraft, false);
    // znovu vybraná složka platí
    r = await a.t.put(`/api/posta/zdroje/${src.id}`, { folders: { sent: 'Odeslan&AOE-' } });
    assert.deepEqual([r.json.folders.sent, r.json.folders.drafts], ['Odeslan&AOE-', '']);
    await a.t.post(`/api/posta/zdroje/${src.id}/nacist`);
    assert.ok((await a.t.get('/api/posta/zpravy?limit=200')).json.items.some(i => i.subject === 'Další odeslaná'));
    assert.equal((await a.t.put(`/api/posta/zdroje/${src.id}`, { folders: { sent: 'Neexistuje' } })).status, 422);
  } finally { await a.close(); }
});
