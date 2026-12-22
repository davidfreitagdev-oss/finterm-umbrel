// Tok 2: faktura e-mailem (IMAP i Gmail) → Pošta → ai.triage (invoice) → ucty.propose → potvrzení → termín splatnosti
// → import výpisu → párování → zaplaceno; další faktura s jiným číslem účtu → varování. Všechny skutečné moduly
// z lib/modules.js, falešný AI počítač, falešný IMAP, falešný Google (fetchImpl) a ntfy. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import { flowApp, until, assertNoLeak, fioStatement, importStatement, runScheduler } from './fixtures/toky-a.mjs';
import { taskOf, materialOf } from './fixtures/ai/moduly.mjs';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';

const USER = 'jan.priklad@example.com', PASS = 'heslo-pro-aplikace-42';
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com', CLIENT_SECRET = 'GOCSPX-ukazkovyTajnyKlic000000000';
const pdf = text => Buffer.from(`%PDF-1.4\n% vymyšlená faktura\n${text}\n%%EOF\n`);

const MAIL1 = 'Dobrý den,\nzasíláme fakturu č. 2026/0145 za vodné a stočné.\nDatum vystavení: 1. 12. 2026\nUhraďte prosím 4 840,00 Kč na účet 19-2000145399/0800, variabilní symbol 2026014501, do 14. 1. 2027.\nIČO 12345678.\nS pozdravem\nVodárny Příklad';
const MAIL2 = 'Dobrý den,\nzasíláme fakturu č. 2027/0012 za vodné a stočné.\nDatum vystavení: 2. 1. 2027\nUhraďte prosím 5 120,00 Kč na náš nový účet 2000145399/0800, variabilní symbol 2026014502, do 14. 4. 2027.\nIČO 12345678.\nS pozdravem\nVodárny Příklad';
const triageOf = text => ({
  category: 'zaplatit', priority: 2, summary: 'Faktura za vodné a stočné.', action: 'Zaplatit fakturu', needsReply: false, trip: [], aiInstruction: false,
  ...(text.includes('2026014501')
    ? { deadline: '2027-01-14', invoice: { vendor: 'Vodárny Příklad', ico: '12345678', amount: 4840, currency: 'CZK', issued: '2026-12-01', due: '2027-01-14', vs: '2026014501', account: '19-2000145399/0800' } }
    : { deadline: '2027-04-14', invoice: { vendor: 'Vodárny Příklad', ico: '12345678', amount: 5120, currency: 'CZK', issued: '2027-01-02', due: '2027-04-14', vs: '2026014502', account: '2000145399/0800' } }),
});
const PDF1 = 'FAKTURA – daňový doklad č. 2026/0145\nDodavatel: Vodárny Příklad, IČO 12345678\nDatum vystavení: 1. 12. 2026\nDatum splatnosti: 14. 1. 2027\nK úhradě: 4 840,00 Kč\nÚčet: 19-2000145399/0800\nVariabilní symbol: 2026014501';
const DOC1 = {
  kind: 'faktura', title: 'Faktura za vodné', date: '2026-12-01', issuer: 'Vodárny Příklad', summary: 'Faktura za vodné a stočné.', health: null, validTo: null, deadlines: [],
  invoice: { vendor: 'Vodárny Příklad', ico: '12345678', amount: 4840, currency: 'CZK', issued: '2026-12-01', due: '2027-01-14', vs: '2026014501', account: '19-2000145399/0800' },
};

/** Falešný Google: token a Gmail s jednou zprávou (raw = celá zpráva s přílohou). */
function fakeGmail(raw) {
  const codes = new Map();
  let seq = 0;
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
  const handler = async (url, init) => {
    const u = new URL(url);
    if (u.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(init.body);
      if (body.get('grant_type') === 'authorization_code') return json(200, { access_token: `ya29.x${++seq}`, expires_in: 3599, token_type: 'Bearer', scope: codes.get(body.get('code')), refresh_token: `1//r${seq}` });
      return json(200, { access_token: `ya29.x${++seq}`, expires_in: 3599, token_type: 'Bearer' });
    }
    if (u.hostname !== 'gmail.googleapis.com') return null;
    const p = u.pathname.replace('/gmail/v1/users/me', '');
    if (p === '/profile') return json(200, { emailAddress: USER });
    if (p === '/messages') return json(200, { messages: [{ id: 'g1', threadId: 'gt1' }] });
    if (p === '/messages/g1' && u.searchParams.get('format') === 'minimal') return json(200, { id: 'g1', threadId: 'gt1', labelIds: ['INBOX'], sizeEstimate: raw.length, internalDate: String(Date.parse('2027-01-02T08:00:00Z')) });
    if (p === '/messages/g1' && u.searchParams.get('format') === 'raw') return json(200, { id: 'g1', threadId: 'gt1', raw: raw.toString('base64url') });
    return json(404, {});
  };
  handler.codes = codes;
  return handler;
}

async function connectGoogle(a, codes) {
  const z = (await a.post('/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })).json;
  const auth = new URL(z.url), code = '4/0Akod-mail';
  codes.set(code, auth.searchParams.get('scope'));
  const back = new URL(auth.searchParams.get('redirect_uri'));
  for (const [k, v] of [['state', auth.searchParams.get('state')], ['code', code], ['scope', auth.searchParams.get('scope')]]) back.searchParams.set(k, v);
  await a.sudo(); const r = await a.post('/api/google/mail/dokoncit', { url: back.href });
  assert.equal(r.status, 200, r.text);
}

test('tok 2: faktura z IMAP → AI → návrh účtu → termín → výpis → zaplaceno; faktura z Gmailu s jiným účtem → varování (toky)', async t => {
  const imap = await startImapServer({
    user: USER, pass: PASS,
    boxes: { INBOX: box(41, [{ uid: 1, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg: mailMessage({ from: 'Vodárny Příklad <fakturace@vodarny.example>', to: `Jan Příklad <${USER}>`, subject: 'Faktura 2026/0145 za vodné', text: MAIL1, messageId: '<f145@vodarny.example>', attachments: [{ name: 'faktura-2026-0145.pdf', type: 'application/pdf', data: pdf('faktura 0145') }] }) }]) },
  });
  t.after(() => imap.close());
  const raw2 = mailMessage({ from: 'Vodárny Příklad <fakturace@vodarny.example>', to: `Jan Příklad <${USER}>`, subject: 'Faktura 2027/0012 za vodné', text: MAIL2, messageId: '<f012@vodarny.example>', date: Date.parse('2027-01-02T08:00:00Z') }).raw;
  const google = fakeGmail(raw2);
  const tasks = [];
  const env = await flowApp(t, {
    imap, google,
    worker: {
      ocr: async () => ({ pages: [{ n: 1, text: PDF1, source: 'text', conf: null }] }),
      llm: async input => {
        const task = taskOf(input);
        tasks.push(task);
        if (task === 'triage') return JSON.stringify(triageOf(materialOf(input).text));
        if (task === 'doc') return JSON.stringify(DOC1);
        throw new Error(`neočekávaná úloha ${task}`);
      },
    },
  });
  const { a, ctx } = env;

  // 1) IMAP → Pošta → AI třídění → návrh účtu (s fakturou v Dokumentech)
  await a.sudo(); assert.equal((await a.post('/api/posta/zdroje', { kind: 'imap', address: USER, host: 'imap.example.com', password: PASS })).status, 200);
  await a.post('/api/posta/nacist');
  const mail1 = await until(async () => (await a.get('/api/posta/zpravy')).json.items.find(m => m.subject.startsWith('Faktura 2026/0145')), 'e-mail z IMAP');
  const bill1 = await until(() => ctx.col('bills').list().find(b => b.mailId === mail1.id), 'návrh účtu z e-mailu');
  assert.deepEqual([bill1.state, bill1.vendor, bill1.amount, bill1.vs, bill1.due, bill1.account], ['navrh', 'Vodárny Příklad', 4840, '2026014501', '2027-01-14', '19-2000145399/0800']);
  assert.ok(!bill1.warnings.some(w => w.level === 'high'), JSON.stringify(bill1.warnings));
  assert.ok(tasks.includes('triage'));
  const docId = await until(() => ctx.col('bills').get(bill1.id).docId, 'faktura v Dokumentech');
  assert.equal(ctx.col('documents').get(docId).kind, 'faktura');
  await until(async () => (await a.get(`/api/posta/zpravy/${mail1.id}`)).json.flow?.invoice === 'navrzeno', 'stav faktury v Poště');
  const navrh = await until(async () => (await a.get('/api/dnes')).json.items.find(i => i.id === `ucty:navrh:${bill1.id}`), 'účet k potvrzení v Dnes');
  assert.equal(navrh.title, 'Účet k potvrzení: Vodárny Příklad');
  assert.ok(env.notes.some(n => n.kind === 'ucty.navrh' && n.body === 'Nový účet čeká na potvrzení.'));
  assert.equal(ctx.col('deadlines').list().some(d => d.sourceKey === `ucet:${bill1.id}`), false, 'návrh termín nezakládá');

  // 2) potvrzení → k úhradě, termín splatnosti v hlídači
  const conf = await a.post(`/api/ucty/${bill1.id}/potvrdit`, {});
  assert.equal(conf.status, 200, conf.text);
  assert.equal(conf.json.state, 'kuhrade');
  const term = await until(() => ctx.col('deadlines').list().find(d => d.sourceKey === `ucet:${bill1.id}`), 'termín splatnosti');
  assert.deepEqual([term.date, term.kind, term.neutral, term.state, term.link], ['2027-01-14', 'platba', 'Splatnost účtu', 'aktivni', `#/vydaje/ucty/${bill1.id}`]);
  // dokument téže faktury potvrzený později účet nezdvojí
  const doc = await until(async () => { const d = (await a.get(`/api/dokumenty/${docId}`)).json; return d.ai?.status === 'hotovo' ? d : null; }, 'návrh dokumentu');
  assert.equal((await a.post(`/api/dokumenty/${docId}/potvrdit`, { data: doc.ai.data })).status, 200);
  assert.equal(ctx.col('bills').list().length, 1, 'potvrzená faktura v Dokumentech je tentýž účet');

  // 3) import výpisu s platbou (VS + částka) → spárováno → zaplaceno, termín pryč
  const st = fioStatement({ no: 12, from: '2026-12-01', to: '2026-12-21', rows: [
    { date: '2026-12-05', amount: -312.4, msg: 'Nákup: POTRAVINY VZORNÉ, PRAHA, CZ, dne 4.12.2026, částka  312.40 CZK', type: 'Karetní transakce' },
    { date: '2026-12-21', amount: -4840, account: '2000145399', bank: '0800', name: 'VODARNY PRIKLAD', vs: '2026014501', msg: 'Faktura 2026/0145' },
  ] });
  await importStatement(a, st.buf, 'vypis-prosinec.csv');
  const paid = await until(() => { const b = ctx.col('bills').get(bill1.id); return b.state === 'zaplaceno' ? b : null; }, 'spárování s výpisem');
  assert.equal(paid.paidBy, 'vypis');
  assert.ok(paid.txnId && ctx.col('txns').get(paid.txnId).vs === '2026014501');
  await until(() => !ctx.col('deadlines').list().some(d => d.sourceKey === `ucet:${bill1.id}` && d.state === 'aktivni'), 'termín splatnosti zmizí');

  // 4) Gmail: další faktura od téhož dodavatele s jiným číslem účtu → varování, bez ověření nejde potvrdit
  await connectGoogle(a, google.codes);
  assert.equal((await a.post('/api/posta/zdroje', { kind: 'gmail' })).status, 200);
  const mail2 = await until(async () => (await a.get('/api/posta/zpravy')).json.items.find(m => m.subject.startsWith('Faktura 2027/0012')), 'e-mail z Gmailu', 15_000);
  const bill2 = await until(() => ctx.col('bills').list().find(b => b.mailId === mail2.id), 'návrh druhého účtu');
  assert.equal(bill2.state, 'navrh', 'jiné číslo účtu: jen návrh');
  const w = bill2.warnings.find(x => x.code === 'JINY_UCET');
  assert.ok(w && w.level === 'high', JSON.stringify(bill2.warnings));
  assert.match(w.text, /19-2000145399\/0800/);
  const dnes = (await a.get('/api/dnes')).json.items.find(i => i.id === `ucty:navrh:${bill2.id}`);
  assert.deepEqual([dnes.kind, dnes.title], ['varovani', 'Jiné číslo účtu: Vodárny Příklad']);
  const refuse = await a.post(`/api/ucty/${bill2.id}/potvrdit`, {});
  assert.deepEqual([refuse.status, refuse.json.code], [422, 'ACCOUNT_CONFIRM']);
  assert.deepEqual([(await a.post(`/api/ucty/${bill2.id}/zaplaceno`, {})).status], [409]);
  const warned = env.notes.find(n => n.kind === 'ucty.navrh' && /jiné číslo účtu/.test(n.body));
  assert.ok(warned, 'upozornění na jiné číslo účtu');

  // 5) výpis s platbou přijde dřív, než uživatel nové číslo ověří: návrh se nespáruje, potvrzení ho spáruje hned
  a.clock.set(Date.parse('2027-01-10T08:00:00.000Z'));
  if ((await a.get('/api/ucty')).status === 401) assert.equal((await a.unlock()).status, 200);
  const jan = fioStatement({ no: 1, from: '2027-01-01', to: '2027-01-10', opening: st.closing, rows: [
    { date: '2027-01-08', amount: -5120, account: '2000145399', bank: '0800', name: 'VODARNY PRIKLAD', vs: '2026014502', msg: 'Faktura 2027/0012' },
  ] });
  await importStatement(a, jan.buf, 'vypis-leden.csv');
  await new Promise(r => { setTimeout(r, 300); });
  assert.equal(ctx.col('bills').get(bill2.id).state, 'navrh', 'neověřené číslo účtu výpis nezaplatí');
  const ok2 = await a.post(`/api/ucty/${bill2.id}/potvrdit`, { accountVerified: true });
  assert.equal(ok2.status, 200, ok2.text);
  assert.deepEqual([ok2.json.state, ok2.json.accountConfirmed], ['kuhrade', true]);
  const paid2 = await until(() => { const b = ctx.col('bills').get(bill2.id); return b.state === 'zaplaceno' ? b : null; }, 'spárování po potvrzení');
  assert.equal(paid2.paidBy, 'vypis');
  await until(() => !ctx.col('deadlines').list().some(d => d.sourceKey === `ucet:${bill2.id}` && d.state === 'aktivni'), 'termín druhého účtu zmizí');
  assert.equal(ctx.col('bills').get(bill1.id).secondTxnId ?? null, null, 'platba druhé faktury není „zaplaceno dvakrát“ u první');

  // upozornění: bez dodavatele, částek, účtů a nákupů z výpisu; pohyby z výpisu (private) nejsou v ops
  for (const n of env.notes.filter(x => x.kind.startsWith('ucty'))) assert.doesNotMatch(`${n.title} ${n.body}`, /Vodárny|4 ?840|5 ?120|2000145399|\d/);
  await assertNoLeak(assert, env, ['POTRAVINY', '312,40', '312.4', 'Ukázková 1']);
  // tajné údaje služeb (heslo IMAP, klient a tokeny Googlu) se nevrací, nejsou v logu, auditu ani upozorněních
  const secrets = [PASS, CLIENT_SECRET, 'ya29.', '1//r'];
  const shown = JSON.stringify([(await a.get('/api/posta/zdroje')).json, (await a.get('/api/google')).json, (await a.get('/api/nastaveni')).json, (await a.get('/api/posta/stav')).json]);
  for (const s of secrets) assert.ok(!shown.includes(s), `tajný údaj ${s.slice(0, 4)}… v odpovědi`);
  const elsewhere = JSON.stringify([a.logs, (await a.get('/api/audit')).json, env.notes, env.ntfy]);
  for (const s of secrets) assert.ok(!elsewhere.includes(s), `tajný údaj ${s.slice(0, 4)}… v logu, auditu nebo upozornění`);
});

test('tok 2 bez přihlášení: faktura přijde se zamčenou soukromou částí → návrh účtu hned, dokument po odemčení pod týmž ID (toky)', async t => {
  const inbox = box(42, []);
  const imap = await startImapServer({ user: USER, pass: PASS, boxes: { INBOX: inbox } });
  t.after(() => imap.close());
  const env = await flowApp(t, {
    imap,
    worker: {
      ocr: async () => ({ pages: [{ n: 1, text: PDF1, source: 'text', conf: null }] }),
      llm: async input => (taskOf(input) === 'triage' ? JSON.stringify(triageOf(materialOf(input).text)) : JSON.stringify(DOC1)),
    },
  });
  const { a, ctx } = env;
  await a.sudo(); assert.equal((await a.post('/api/posta/zdroje', { kind: 'imap', address: USER, host: 'imap.example.com', password: PASS })).status, 200);
  await a.post('/api/posta/nacist');
  // uživatel se odhlásí (soukromá část se zavře), pak přijde faktura a Pošta ji načte na pozadí
  assert.equal((await a.post('/api/lock', { full: false })).status, 200);
  assert.deepEqual([ctx.vault.info().ops, ctx.vault.info().private], ['open', 'closed']);
  inbox.messages.push({ uid: 1, internalDate: Date.parse('2026-12-21T08:30:00Z'), msg: mailMessage({ from: 'Vodárny Příklad <fakturace@vodarny.example>', to: `Jan Příklad <${USER}>`, subject: 'Faktura 2026/0145 za vodné', text: MAIL1, messageId: '<f145b@vodarny.example>', attachments: [{ name: 'faktura-2026-0145.pdf', type: 'application/pdf', data: pdf('faktura 0145') }] }) });
  await runScheduler(a, 11 * 60_000);
  const bill = await until(() => ctx.col('bills').list()[0], 'návrh účtu bez přihlášení');
  assert.equal(bill.state, 'navrh');
  const mail = ctx.col('mails').get(bill.mailId);
  assert.ok(bill.docId && mail.files[0].docId === bill.docId, 'účet i e-mail znají ID budoucího dokumentu');

  // po odemčení vznikne dokument pod týmž ID, přečte se a jeho potvrzení účet nezdvojí
  assert.equal((await a.unlock()).status, 200);
  const doc = await until(async () => { const r = await a.get(`/api/dokumenty/${bill.docId}`); return r.status === 200 && r.json.ai?.status === 'hotovo' ? r.json : null; }, 'dokument po odemčení');
  assert.deepEqual([doc.kind, doc.source], ['faktura', { type: 'mail', ref: bill.mailId }]);
  assert.equal((await a.post(`/api/dokumenty/${bill.docId}/potvrdit`, { data: doc.ai.data })).status, 200);
  assert.equal(ctx.col('bills').list().length, 1);
  assert.equal(ctx.col('documents').list().length, 1);
});
