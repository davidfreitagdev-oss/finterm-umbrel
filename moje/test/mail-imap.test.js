// Klient IMAP proti falešnému serveru: rámcování po 1, 3, 50 a 5000 bajtech, jen povolené příkazy, jen čtení,
// TLS s ověřením certifikátu, limity, časové limity, chyby přihlášení, synchronizace podle UID a koncept.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Imap, Framer, mutf7enc, mutf7dec, uidSet, imapDate, quote, findDrafts, findSent, syncPlan, bodyParts } from '../../finterm-terminal/hooks/moje/lib/mail/imap.js';
import { openImap, detectFolders, syncFolder, fetchPart, appendDraft, draftExists, normalizePassword } from '../../finterm-terminal/hooks/moje/lib/mod/posta/imapsync.js';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';

const USER = 'jan@example.com', PASS = 'těžké "heslo" 42';
const FORBIDDEN = /^\S+ (SELECT|STORE|EXPUNGE|COPY|MOVE|DELETE|CREATE|RENAME|SUBSCRIBE|CLOSE)\b|BODY\[|RFC822(?!\.SIZE)/i;
// zpráva, jejíž obsah se tváří jako protokol: rámcování ho nesmí vyhodnotit
const TRICKY = { raw: Buffer.from('Subject: x\r\nFrom: a@example.org\r\n\r\nradek\r\nA0007 OK podvrh\r\n* 1 EXISTS)\r\n{5}\r\n', 'latin1') };

function boxes() {
  return {
    INBOX: box(7, [
      { msg: mailMessage({ from: 'Jana <jana@example.org>', subject: 'Schůzka', text: 'Dobrý den, hodí se čtvrtek?', messageId: '<a1@example.org>' }) },
      { msg: TRICKY },
      { msg: mailMessage({ from: 'Účtárna <ucet@example.net>', subject: 'Faktura 12', text: 'V příloze.', attachments: [{ name: 'faktura.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 obsah faktury') }] }) },
    ]),
    'Odeslan&AOE-': box(3, [{ msg: mailMessage({ from: 'Jan Příklad <jan@example.com>', to: 'jana@example.org', subject: 'Re: Schůzka', text: 'Ano.' }) }], ['\\HasNoChildren', '\\Sent']),
    Koncepty: box(5, [], ['\\HasNoChildren', '\\Drafts']),
  };
}

const client = (srv, extra = {}) => new Imap({ host: 'imap.example.com', user: USER, pass: PASS, socket: srv.connect(), timeout: 2000, ...extra });

for (const chunk of [1, 3, 50, 5000]) {
  test(`celý průchod, odpovědi po ${chunk} B`, async () => {
    const srv = await startImapServer({ user: USER, pass: PASS, chunk, boxes: boxes(), caps: 'IMAP4rev1 SASL-IR AUTH=PLAIN ID UIDPLUS SPECIAL-USE X-GM-EXT-1', unsolicited: true });
    try {
      const i = client(srv);
      await i.connect();
      await i.login();
      assert.equal(i.pass, null, 'heslo se po přihlášení zahodí');
      const list = await i.list();
      assert.equal(findDrafts(list).raw, 'Koncepty');
      assert.equal(findSent(list).name, 'Odeslaná');
      const plan = await syncPlan(i, 'INBOX', null, { now: Date.parse('2026-12-21T09:00:00Z') });
      assert.deepEqual(plan, { fresh: true, uids: [1, 2, 3], more: false, state: { uidvalidity: 7, lastUid: 3 } });
      assert.deepEqual((await syncPlan(i, 'INBOX', plan.state)).uids, [], 'nic nového = žádné hledání');
      const m = await i.fetch(uidSet(plan.uids), 'UID RFC822.SIZE BODYSTRUCTURE X-GM-THRID BODY.PEEK[]');
      assert.deepEqual([...m.keys()], [1, 2, 3], 'párování podle UID, nevyžádané FETCH nevadí');
      assert.ok(m.get(2).get('BODY[]').equals(TRICKY.raw), 'literál se jen počítá');
      assert.equal(String(m.get(1).get('X-GM-THRID')), '1278455344230334865', '64bitové číslo jako text');
      assert.deepEqual(bodyParts(m.get(3).get('BODYSTRUCTURE')).map(b => [b.path, b.type, b.disposition, b.dispositionParams.filename]), [['1', 'text/plain', null, undefined], ['2', 'application/pdf', 'attachment', 'faktura.pdf']]);
      assert.deepEqual(await i.append('Koncepty', Buffer.from('Subject: k\r\n\r\nx\r\n')), { uidvalidity: 5, uid: 1 });
      await i.logout();
      const auth = srv.log.find(l => /AUTHENTICATE/.test(l));
      assert.equal(Buffer.from(auth.split(' ')[3], 'base64').toString(), `\0${USER}\0${PASS}`);
      assert.deepEqual(srv.log.filter(l => FORBIDDEN.test(l)), [], 'jen čtení a povolené příkazy');
    } finally { await srv.close(); }
  });
}

test('LOGIN s literálem pro heslo mimo ASCII, AUTHENTICATE bez SASL-IR', async () => {
  const srv = await startImapServer({ user: USER, pass: PASS, caps: 'IMAP4rev1', greeting: '* OK ahoj' });
  try {
    const i = client(srv);
    await i.connect();
    await i.login();
    assert.match(srv.log.find(l => /LOGIN/.test(l)), /^A\d+ LOGIN "jan@example\.com" \{\d+\}$/);
    await i.logout();
  } finally { await srv.close(); }
  const srv2 = await startImapServer({ user: USER, pass: PASS, caps: 'IMAP4rev1 AUTH=PLAIN', handle: c => (c === 'AUTHENTICATE PLAIN' ? ['+ \r\n'] : null) });
  try {
    const i = client(srv2);
    await i.connect();
    const p = i.login();
    p.catch(() => {});
    await new Promise(r => setTimeout(r, 150));
    assert.match(srv2.log.at(-1), /^[A-Za-z0-9+/=]+$/, 'údaje až po výzvě „+“');
    i.kill(new Error('konec'));
  } finally { await srv2.close(); }
});

test('Outlook (LOGINDISABLED): nic se neposílá, chyba OAUTH_REQUIRED', async () => {
  const srv = await startImapServer({ greeting: '* OK [CAPABILITY IMAP4rev1 AUTH=XOAUTH2 LOGINDISABLED SASL-IR] Microsoft' });
  try {
    const i = client(srv);
    await i.connect();
    await assert.rejects(i.login(), { code: 'OAUTH_REQUIRED' });
    assert.equal(srv.log.length, 0);
  } finally { await srv.close(); }
});

test('chybné heslo: kód AUTHENTICATIONFAILED, [ALERT] pro uživatele, heslo nikde v chybě', async () => {
  const srv = await startImapServer({ user: USER, pass: 'jine', alert: true });
  try {
    const i = client(srv);
    await i.connect();
    const err = await i.login().catch(e => e);
    assert.equal(err.code, 'AUTHENTICATIONFAILED');
    assert.equal(err.status, 'NO');
    assert.ok(!JSON.stringify({ m: err.message, s: err.stack }).includes('heslo" 42'));
    assert.equal(i.alerts.length, 1);
    assert.match(i.alerts[0], /noveho zarizeni/);
  } finally { await srv.close(); }
});

test('časové limity, PREAUTH, obří literál, nekonečný řádek, pád spojení, chybějící READ-ONLY', async () => {
  let srv = await startImapServer({ silent: true });
  await assert.rejects(client(srv, { timeout: 100 }).connect(), { code: 'TIMEOUT' });
  await srv.close();

  srv = await startImapServer({ greeting: '* PREAUTH hotovo' });
  await assert.rejects(client(srv).connect(), /PREAUTH/);
  await srv.close();

  srv = await startImapServer({ user: USER, pass: PASS, handle: c => (/^UID FETCH/.test(c) ? ['* 1 FETCH (UID 1 BODY[] {999999999}\r\nabc'] : null), boxes: boxes() });
  let i = client(srv);
  await i.connect(); await i.login(); await i.examine('INBOX');
  await assert.rejects(i.fetch('1', 'BODY.PEEK[]'), { code: 'TOO_LARGE' });
  await srv.close();

  srv = await startImapServer({ user: USER, pass: PASS, chunk: 5000, boxes: boxes(), handle: c => (/^UID SEARCH/.test(c) ? ['* SEARCH ' + '1 '.repeat(200_000)] : null) });
  i = client(srv, { limits: { maxLine: 100_000 } });
  await i.connect(); await i.login(); await i.examine('INBOX');
  await assert.rejects(i.search('ALL'), { code: 'TOO_LARGE' });
  await srv.close();

  srv = await startImapServer({ user: USER, pass: PASS, boxes: boxes(), handle: c => (/^UID SEARCH/.test(c) ? false : null) });
  i = client(srv);
  await i.connect(); await i.login(); await i.examine('INBOX');
  await assert.rejects(i.search('ALL'), { code: 'NETWORK' });
  await srv.close();

  srv = await startImapServer({ user: USER, pass: PASS, boxes: boxes(), readWrite: true });
  i = client(srv);
  await i.connect(); await i.login();
  await assert.rejects(i.examine('INBOX'), /jen pro čtení/);
  await srv.close();
});

test('zakázané příkazy a vložení příkazu se ani neodešlou', async () => {
  const srv = await startImapServer({ user: USER, pass: PASS, boxes: boxes() });
  try {
    const i = client(srv);
    await i.connect(); await i.login();
    await assert.rejects(i.fetch('1', 'BODY[]'), { code: 'FORBIDDEN' });
    await assert.rejects(i.fetch('1', 'RFC822'), { code: 'FORBIDDEN' });
    await assert.rejects(i.cmd('SELECT INBOX'), { code: 'FORBIDDEN' });
    await assert.rejects(i.cmd('STORE 1 +FLAGS (\\Deleted)'), { code: 'FORBIDDEN' });
    await assert.rejects(i.cmd('UID SEARCH ALL\r\nA9 DELETE INBOX'), { code: 'FORBIDDEN' });
    assert.throws(() => quote('a\r\nb'));
    assert.equal(quote('a"\\b'), '"a\\"\\\\b"');
    assert.deepEqual(srv.log.filter(l => FORBIDDEN.test(l)), []);
  } finally { await srv.close(); }
});

test('spojení: vždy TLS s ověřením certifikátu, jen zadaný hostitel a port', async () => {
  const srv = await startImapServer({ user: USER, pass: PASS });
  try {
    let seen = null;
    const i = new Imap({ host: 'imap.example.com', port: 993, user: USER, pass: PASS, timeout: 2000, tlsConnect: o => { seen = o; return net.connect(srv.port, '127.0.0.1'); } });
    await i.connect();
    assert.deepEqual(seen, { host: 'imap.example.com', port: 993, servername: 'imap.example.com', minVersion: 'TLSv1.2', rejectUnauthorized: true });
    i.kill(new Error('konec'));
  } finally { await srv.close(); }
  assert.throws(() => new Imap({ host: 'imap.example.com:993' }), { code: 'CONFIG' });
  assert.throws(() => new Imap({ host: 'imap.example.com', port: 0 }), { code: 'CONFIG' });
  assert.throws(() => new Imap({ host: 'a b' }), { code: 'CONFIG' });
});

test('synchronizace složky: přírůstek podle UID, „n:*“ nevrátí starou zprávu, změna UIDVALIDITY', async () => {
  const b = boxes();
  const srv = await startImapServer({ user: USER, pass: PASS, boxes: b });
  try {
    const i = await openImap({ host: 'imap.example.com', port: 993, user: USER, password: PASS }, { connect: () => srv.connect(), timeout: 2000 });
    const states = [], got = [];
    const run = st => syncFolder(i, 'INBOX', st, { sinceDays: 30, max: 200, now: Date.parse('2026-12-21T09:00:00Z'), onBatch: async items => got.push(...items.map(x => x.uid)), onState: async s => states.push(s) });
    await run(null);
    assert.deepEqual(got, [1, 2, 3]);
    assert.deepEqual(states.at(-1), { uidvalidity: 7, lastUid: 3 });
    got.length = 0;
    await run({ uidvalidity: 7, lastUid: 3 });
    assert.deepEqual(got, [], 'nic nového');
    b.INBOX.messages.push({ uid: 4, internalDate: Date.parse('2026-12-21T08:00:00Z'), msg: mailMessage({ from: 'x@example.org', subject: 'Nová', text: 'Ahoj' }) });
    await run({ uidvalidity: 7, lastUid: 3 });
    assert.deepEqual(got, [4]);
    got.length = 0;
    await run({ uidvalidity: 7, lastUid: 4 });
    assert.deepEqual(got, [], 'UID 4:* vrací i poslední zprávu, ale ta se odfiltruje');
    b.INBOX.uidvalidity = 8;
    await run({ uidvalidity: 7, lastUid: 4 });
    assert.deepEqual(got, [1, 2, 3, 4], 'jiné UIDVALIDITY = načíst znovu');
    await i.logout();
  } finally { await srv.close(); }
});

test('velká zpráva: jen textová část a seznam příloh, příloha až na žádost', async () => {
  const big = mailMessage({ from: 'Jana <jana@example.org>', subject: 'Velká', text: 'Krátký text', attachments: [{ name: 'fotky.zip', type: 'application/zip', data: Buffer.alloc(1_200_000, 7) }, { name: 'faktura.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 faktura') }] });
  const srv = await startImapServer({ user: USER, pass: PASS, boxes: { INBOX: box(9, [{ msg: big }]) } });
  try {
    const i = await openImap({ host: 'imap.example.com', user: USER, password: PASS }, { connect: () => srv.connect(), timeout: 4000 });
    const items = [];
    await syncFolder(i, 'INBOX', null, { sinceDays: 30, max: 10, now: Date.parse('2026-12-21T09:00:00Z'), onBatch: async x => items.push(...x), onState: async () => {} });
    assert.equal(items.length, 1);
    assert.ok(!srv.log.some(l => /BODY\.PEEK\[\]/.test(l)), 'celá velká zpráva se nestahuje');
    assert.deepEqual(items[0].attachments.map(a => [a.path, a.filename]), [['2', 'fotky.zip'], ['3', 'faktura.pdf']]);
    const pdf = await fetchPart(i, 'INBOX', 9, 1, '3');
    assert.equal(pdf.toString(), '%PDF-1.4 faktura');
    await assert.rejects(fetchPart(i, 'INBOX', 8, 1, '3'), { code: 'STALE' });
    await assert.rejects(fetchPart(i, 'INBOX', 9, 1, '3]<0>'), { code: 'PROTOCOL' });
    await i.logout();
  } finally { await srv.close(); }
});

test('koncept: APPEND do Konceptů, po pádu spojení se nejdřív hledá podle X-Moje-Koncept', async () => {
  const b = boxes();
  const srv = await startImapServer({ user: USER, pass: PASS, boxes: b, dropAfterAppend: true });
  try {
    const src = { host: 'imap.example.com', user: USER, password: PASS };
    let i = await openImap(src, { connect: () => srv.connect(), timeout: 2000 });
    const msg = Buffer.from('Subject: Re: x\r\nX-Moje-Koncept: abc123\r\n\r\ntext\r\n');
    const err = await appendDraft(i, 'Koncepty', msg, 'abc123').catch(e => e);
    assert.equal(err.ambiguous, true);
    i = await openImap(src, { connect: () => srv.connect(), timeout: 2000 });
    assert.equal(await draftExists(i, 'Koncepty', 'abc123'), true, 'koncept už ve schránce je, druhý by byl navíc');
    assert.equal(await draftExists(i, 'Koncepty', 'jiny'), false);
    await i.logout();
    assert.equal(b.Koncepty.messages.length, 1);
    const folders = await (async () => { const x = await openImap(src, { connect: () => srv.connect() }); try { return await detectFolders(x); } finally { await x.logout(); } })();
    assert.deepEqual([folders.inbox, folders.sent, folders.drafts], ['INBOX', 'Odeslan&AOE-', 'Koncepty']);
  } finally { await srv.close(); }
});

test('pomůcky: modifikované UTF-7, sady UID, datum, heslo Gmailu, rámcování bez literálu v těle', () => {
  for (const [a, b] of [['~peter/mail/台北/日本語', '~peter/mail/&U,BTFw-/&ZeVnLIqe-'], ['A&B', 'A&-B'], ['Odeslaná pošta', 'Odeslan&AOE- po&AWE-ta'], ['Koš', 'Ko&AWE-']]) {
    assert.equal(mutf7enc(a), b);
    assert.equal(mutf7dec(b), a);
  }
  assert.equal(uidSet([5, 1, 2, 3, 9, 8, 8]), '1:3,5,8:9');
  assert.equal(imapDate(new Date('2026-12-01T00:00:00Z')), '1-Dec-2026');
  assert.equal(normalizePassword('imap.gmail.com', 'abcd efgh ijkl mnop'), 'abcdefghijklmnop');
  assert.equal(normalizePassword('imap.seznam.cz', 'abcd efgh ijkl mnop'), 'abcd efgh ijkl mnop', 'jinde se heslo nemění');
  const out = [];
  const f = new Framer(r => out.push(r.map(x => x.toString())));
  f.push(Buffer.from('* 1 FETCH (BODY[] {12}\r\nA1 OK\r\n* BYE)\r\nA1 OK hotovo\r\n'));
  assert.deepEqual(out, [['* 1 FETCH (BODY[] ', 'A1 OK\r\n* BYE', ')'], ['A1 OK hotovo']]);
});
