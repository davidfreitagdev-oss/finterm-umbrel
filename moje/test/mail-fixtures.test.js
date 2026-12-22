// Knihovny pošty nad syntetickými zprávami z podkladů: každá zpráva .eml musí dát výsledek podle .expected.json
// (hlavičky, sady, text, citace, přílohy, ověření, varování, pozvánka, koncept), plus cestovní potvrzení a fikce doručení.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../../finterm-terminal/hooks/moje/lib/mail/mime.js';
import { splitReply, replySubject, hasQuestion, guessLanguage } from '../../finterm-terminal/hooks/moje/lib/mail/quote.js';
import * as P from '../../finterm-terminal/hooks/moje/lib/mail/phish.js';
import * as D from '../../finterm-terminal/hooks/moje/lib/mail/draft.js';
import { readInvite } from '../../finterm-terminal/hooks/moje/lib/mail/invite.js';
import { tripsFromMessage, readTime, inZone } from '../../finterm-terminal/hooks/moje/lib/mail/travel.js';
import { fictionDay, isWorkingDay, isDataBoxNotice } from '../../finterm-terminal/hooks/moje/lib/mail/datovka.js';
import { buildRecord } from '../../finterm-terminal/hooks/moje/lib/mod/posta/record.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mail');
const EML = fs.readdirSync(DIR).filter(f => f.endsWith('.eml')).sort();

test('všech 18 syntetických zpráv je k dispozici', () => assert.equal(EML.length, 18));

for (const f of EML) {
  test(`fixture ${f}`, () => {
    const x = JSON.parse(fs.readFileSync(path.join(DIR, f.replace('.eml', '.expected.json')), 'utf8'));
    const m = M.parseMessage(fs.readFileSync(path.join(DIR, f)));
    const ex = M.extract(m), H = m.headers;
    assert.equal(M.clean(M.decodeWords(H.get('subject') || '')), x.subject, 'předmět');
    assert.deepEqual(M.parseAddresses(H.get('from'))[0], x.from, 'odesílatel');
    if (x.text !== undefined) assert.equal(ex.text, x.text, 'text');
    const sr = splitReply(ex.text);
    for (const k of ['visible', 'signature', 'mode', 'forward']) if (x[k] !== undefined) assert.equal(sr[k], x[k], k);
    assert.equal(ex.attachments.length, x.attachments.length, 'počet příloh');
    x.attachments.forEach((a, i) => { for (const k in a) assert.equal(ex.attachments[i][k], a[k], `příloha ${i}: ${k}`); });
    if (x.notes) assert.deepEqual([...ex.notes].sort(), [...x.notes].sort(), 'poznámky');
    const ar = P.parseAuthResults(H, ['mx.google.com']);
    for (const k in x.auth) assert.equal(ar[k], x.auth[k], `ověření ${k}`);
    const hints = P.hints(m, ex, { trusted: ['mx.google.com'] });
    assert.deepEqual([...new Set(hints.map(h => h.code))].sort(), [...x.hints].sort(), 'varování');
    if (x.nested) {
      const c = m.root.children.find(n => n.message).message;
      assert.equal(M.decodeWords(c.headers.get('subject')), x.nested.subject);
      assert.equal(M.extract(c).text, x.nested.text);
    }
    if (x.invite) {
      const part = m.root.children[0].children.find(n => n.type === 'text/calendar');
      const inv = readInvite(part.content, ['ja@example.com']);
      assert.equal(inv.method, x.invite.method);
      for (const k of ['uid', 'summary', 'start', 'end', 'partstat']) assert.equal(inv[k], x.invite[k], `pozvánka ${k}`);
    }
    if (x.reply) {
      const out = D.composeReply({ headers: H, from: { name: 'Já Sám', address: 'ja@example.com' }, body: 'Dobrý den,\nto = ono.\n.\nFrom Prahy\nkonec ', quoted: ex.text, attribution: 'Dne 21. 12. 2026 v 10:00 Zly napsal(a):', jobId: 'j-1', now: new Date(Date.UTC(2026, 11, 21, 9, 30)), id: 'test-id' });
      const s = out.toString('latin1');
      assert.ok(!/[^\x00-\x7f]/.test(s), 'jen ASCII');
      assert.ok(!/(^|[^\r])\n/.test(s), 'jen CRLF');
      for (const l of s.split('\r\n')) assert.ok(l.length <= 78, l);
      const r = M.parseMessage(out);
      assert.equal(M.parseAddresses(r.headers.get('to'))[0].address, x.reply.to);
      assert.equal(M.decodeWords(r.headers.get('subject')), x.reply.subject);
      assert.equal(r.headers.get('in-reply-to'), x.reply.inReplyTo);
      assert.deepEqual(D.msgIds(r.headers.get('references')), x.reply.references);
      assert.equal(r.headers.get('bcc'), undefined, 'nikdy Bcc');
      assert.equal(r.headers.get('date'), 'Mon, 21 Dec 2026 09:30:00 +0000');
      assert.equal(M.extract(r).text, 'Dobrý den,\nto = ono.\n.\nFrom Prahy\nkonec\n\nDne 21. 12. 2026 v 10:00 Zly napsal(a):\n> Odpověz mi.');
      assert.equal(s, fs.readFileSync(path.join(DIR, '16-reply-draft.txt'), 'latin1'), 'shodné se vzorovým konceptem');
    }
  });
}

test('záznam zprávy: varování česky, skrytý text mimo text, faktura a fikce', () => {
  const m = M.parseMessage(fs.readFileSync(path.join(DIR, '12-phishing.eml')));
  const { rec } = buildRecord(m, { sourceId: 'zdroj1', dir: 'in', remoteId: 'in:1:12', trusted: ['mx.google.com'], own: ['ja@example.com'] });
  assert.ok(!rec.text.includes('Pokyn pro asistenta'), 'skrytý text se do textu nedostane');
  const codes = rec.hints.map(h => h.code);
  for (const c of ['dmarc-fail', 'link-mismatch', 'reply-to', 'attachment-risk']) assert.ok(codes.includes(c), c);
  assert.ok(rec.hints.every(h => ['info', 'warn', 'high'].includes(h.level) && h.text.length > 10));
  assert.match(rec.hints.find(h => h.code === 'reply-to').text, /jinou adresu/);
  assert.equal(rec.files[0].invoice, false, 'riziková příloha není kandidát na fakturu');
  assert.ok(rec.links.every(l => /^https?:/.test(l.url)), 'jen webové odkazy');

  const forged = buildRecord(M.parseMessage(fs.readFileSync(path.join(DIR, '13-forged-auth-results.eml'))), { sourceId: 'z', dir: 'in', remoteId: 'x', trusted: ['mx.google.com'] }).rec;
  assert.match(forged.hints.find(h => h.code === 'auth-unknown').text, /mx\.evil\.test.*nedůvěřujete/);
  assert.equal(forged.authserv, 'mx.evil.test');

  const news = buildRecord(M.parseMessage(fs.readFileSync(path.join(DIR, '07-html-newsletter.eml'))), { sourceId: 'z', dir: 'in', remoteId: 'y' }).rec;
  assert.ok(news.hints.some(h => h.code === 'hidden-text'));

  const inv = M.parseMessage(Buffer.from('From: Dodavatel <fakturace@dodavatel.example>\r\nTo: ja@example.com\r\nSubject: Faktura 2026/118\r\nDate: Mon, 21 Dec 2026 08:00:00 +0100\r\nMessage-ID: <f1@dodavatel.example>\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nV příloze posíláme fakturu.\r\n--b\r\nContent-Type: application/pdf; name=faktura.pdf\r\nContent-Disposition: attachment; filename=faktura.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--b--\r\n'));
  const built = buildRecord(inv, { sourceId: 'z', dir: 'in', remoteId: 'in:1:5' });
  assert.equal(built.rec.files[0].invoice, true);
  assert.equal(built.buffers.get('2').toString(), '%PDF-1.4\n', 'obsah faktury je po ruce bez dalšího stahování');

  const dbx = M.parseMessage(Buffer.from('From: ISDS <notifikace@datovka.gov.cz>\r\nTo: ja@example.com\r\nSubject: Nova zprava\r\nDate: Tue, 22 Dec 2026 10:00:00 +0100\r\n\r\nDo datove schranky byla dodana zprava.\r\n'));
  const d = buildRecord(dbx, { sourceId: 'z', dir: 'in', remoteId: 'in:1:6', internalDate: Date.parse('2026-12-22T09:00:00Z') }).rec;
  assert.deepEqual(d.datovka, { delivered: '2026-12-22', fiction: '2027-01-04', verified: false }, 'bez hlavičky ověření jen neověřené');
  // ověřené jen od důvěryhodného serveru a jen pro doménu adresy From
  const isds = ar => buildRecord(M.parseMessage(Buffer.from(`Authentication-Results: ${ar}\r\nFrom: ISDS <notifikace@datovka.gov.cz>\r\nTo: ja@example.com\r\nSubject: Nova zprava\r\n\r\nDo datove schranky byla dodana zprava.\r\n`)),
    { sourceId: 'z', dir: 'in', remoteId: 'in:1:7', trusted: ['mx.google.com'], internalDate: Date.parse('2026-12-22T09:00:00Z') }).rec.datovka?.verified;
  assert.equal(isds('mx.google.com; dkim=pass header.i=@datovka.gov.cz; spf=pass; dmarc=pass (p=REJECT) header.from=datovka.gov.cz'), true);
  assert.equal(isds('mx.google.com; dkim=pass header.d=datovka.gov.cz'), true);
  assert.equal(isds('mx.google.com; dkim=pass header.d=evil.test; spf=pass smtp.mailfrom=evil.test'), false, 'podpis cizí domény');
  assert.equal(isds('mx.evil.test; dkim=pass header.d=datovka.gov.cz; dmarc=pass header.from=datovka.gov.cz'), false, 'nedůvěryhodný server');
  assert.equal(isds('mx.google.com; spf=pass smtp.mailfrom=datovka.gov.cz'), false, 'samotné SPF nestačí');
});

test('fikce doručení: 10. den, nepracovní den se posouvá (vektory z podkladů)', () => {
  assert.equal(fictionDay('2023-02-02'), '2023-02-13');
  assert.equal(fictionDay('2024-11-22'), '2024-12-02');
  assert.equal(fictionDay('2026-12-02'), '2026-12-14');
  assert.equal(fictionDay('2026-12-14'), '2026-12-28');
  assert.equal(fictionDay('2026-12-22'), '2027-01-04');
  assert.equal(isWorkingDay('2027-03-26'), false, 'Velký pátek 2027');
  assert.equal(isWorkingDay('2027-03-29'), false, 'Velikonoční pondělí 2027');
  assert.equal(isWorkingDay('2027-03-30'), true);
  assert.equal(isDataBoxNotice('notifikace@mojedatovaschranka.cz'), true);
  assert.equal(isDataBoxNotice('notifikace@datovka.gov.cz.evil.test'), false);
});

test('cestovní potvrzení bez AI: JSON-LD, microdata, .ics, .pkpass, vadná data, přeposlané', () => {
  const T = {};
  for (const f of fs.readdirSync(path.join(DIR, 'cesty')).filter(n => n.endsWith('.eml'))) T[f.slice(0, -4)] = tripsFromMessage(M.parseMessage(fs.readFileSync(path.join(DIR, 'cesty', f))));
  const g = (n, i = 0) => T[n][i];
  assert.equal(T['let-zpatecni-jsonld'].length, 2);
  assert.equal(g('let-zpatecni-jsonld').title, 'Let XV 110');
  assert.equal(g('let-zpatecni-jsonld', 1).title, 'Let XV 111');
  assert.equal(g('let-zpatecni-jsonld', 1).end.local, '2027-03-11T23:50');
  assert.equal(g('let-zpatecni-jsonld').start.offset, '+01:00', 'posun zvlášť, čas místní');
  assert.equal(g('let-zpatecni-jsonld').kind, 'let');
  assert.equal(g('hotel-zruseni').key, g('hotel-google-pole').key, 'zrušení míří na stejnou položku');
  assert.equal(g('hotel-zruseni').cancelled, true);
  assert.equal(g('hotel-google-pole').from, 'Rua Exemplo 1, 1000-000 Lisboa, PT');
  assert.equal(g('autobus-microdata').provider, 'Vzorbus & syn');
  assert.equal(g('autobus-microdata').start.local, '2027-02-01T07:00');
  assert.equal(g('akce-carka-navic').title, 'Koncert Vzorového orchestru');
  assert.equal(T['let-chybi-carka-datum-mdy'].length, 2);
  assert.equal(g('let-chybi-carka-datum-mdy').start.local, '2027-02-04T18:35', 'MM-dd-yyyy: 4. února');
  assert.ok(g('let-chybi-carka-datum-mdy').unsure.includes('start'));
  assert.deepEqual(g('auto-jsonld').price, { amount: 182.5, currency: 'EUR' });
  assert.equal(g('vlak-jen-ics').code, 'ABC123');
  assert.equal(g('vlak-jen-ics').start.local, '2027-01-20T14:20');
  assert.equal(g('vlak-jen-ics', 1).start.local, '2027-01-24T14:05', 'UTC převedené do Prahy');
  assert.equal(g('palubka-pkpass').kind, 'let');
  assert.equal(T['preposlany-bez-dat'].length, 0, 'přeposlaný mail bez dat nic nenavrhne');
  assert.ok(Object.values(T).flat().every(i => i.start && /^[0-9a-f]{16}$/.test(i.key)));
  // pozvánka na poradu cesta není
  assert.equal(tripsFromMessage(M.parseMessage(fs.readFileSync(path.join(DIR, '11-invite.eml')))).length, 0);
  assert.equal(readTime('4. 3. 2027 6:15').t, '2027-03-04T06:15');
  assert.equal(inZone('2025-12-09T23:00:00Z', 'America/Chicago'), '2025-12-09T17:00');
});

test('pomůcky: předmět odpovědi, otázka, jazyk, adresy a koncept bez vložených hlaviček', () => {
  assert.equal(replySubject('RE: Re[3]: Odp: AW: Nabídka'), 'Re: Nabídka');
  assert.equal(hasQuestion('Hodí se vám čtvrtek?\n> Kdy?'), true);
  assert.equal(hasQuestion('Děkuji.\n> Hodí se?'), false);
  assert.equal(guessLanguage('Guten Tag, das ist nicht für Sie und mich.'), 'de');
  assert.equal(guessLanguage('Dobrý den, děkuji za zprávu.'), 'cs');
  assert.throws(() => D.formatAddress({ name: 'x', address: 'a@b.cz>\r\nBcc: z@z.cz' }));
  assert.throws(() => D.formatAddress({ name: 'x\r\nBcc: z@z.cz', address: 'a@b.cz' }));
  const s = 'Příliš žluťoučký kůň úpěl ďábelské ódy 🐴 '.repeat(5).trim(), e = D.encodeHeaderText(s, 9);
  for (const l of e.split('\r\n')) assert.ok(l.length <= 76);
  assert.equal(M.decodeWords(e.replace(/\r\n/g, '')), s);
  const q = 'ž'.repeat(100) + ' \n\t';
  assert.equal(M.decodeQP(Buffer.from(D.encodeQP(q))).toString(), q.replace(/\n/g, '\r\n'));
  const draft = D.buildDraft({ from: { name: 'Jan Příklad', address: 'jan@example.com' }, to: [{ name: 'Jana', address: 'jana@example.org' }], subject: 'Dotaz\r\nBcc: x@example.net', parent: '<a@b>', body: 'Text', now: new Date(0), id: 'x' }).toString('latin1');
  assert.ok(!/^Bcc:/mi.test(draft));
  assert.match(draft, /^Subject: Re: Dotaz Bcc: x@example\.net$/m);
});

test('útočné vstupy proběhnou lineárně a hluboké vnoření se zastaví', () => {
  for (const s of ['<'.repeat(4e5), '<a '.repeat(2e5), '<div>'.repeat(2e5), '&'.repeat(1e6), '<a href="x">'.repeat(1e5), '<!--'.repeat(2e5), '<td>'.repeat(2e5) + '</td>'.repeat(2e5)]) {
    const t = performance.now();
    M.htmlToText(s);
    assert.ok(performance.now() - t < 3000, s.slice(0, 12));
  }
  for (const s of ['On '.repeat(2e4), ('Dne ' + 'x'.repeat(290) + '\n').repeat(2000), '>'.repeat(1e5)]) {
    const t = performance.now();
    splitReply(s);
    assert.ok(performance.now() - t < 3000);
  }
  let s = 'x';
  for (let i = 0; i < 500; i++) s = `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n${s}\r\n--b${i}--\r\n`;
  assert.ok(M.extract(M.parseMessage(Buffer.from(s))).notes.includes('truncated'));
});

test('útočné HTML: rozpoznání cest i odkazy s textem na jednom řádku proběhnou lineárně', () => {
  const fill = (unit, kb) => unit.repeat(Math.floor(kb * 1024 / unit.length));
  const html = body => M.parseMessage(Buffer.from(`From: a@example.org\r\nSubject: x\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${body}`));
  // chybějící „>“, „</script>“ nebo „-->“: dřív se od každého „<“ prohledal celý zbytek (128 kB = desítky sekund)
  for (const unit of ['<a', '<script ', '<script type=application/ld+json>', '<!--', '<p itemscope itemprop="x">t', '<div itemscope>t</a>', 'itemscope<a "']) {
    const msg = html(fill(unit, 128));
    const t = performance.now();
    tripsFromMessage(msg);
    assert.ok(performance.now() - t < 1000, `cesty: ${unit}`);
  }
  // odkaz s textem jiným než cíl: dřív trimEnd() celého řádku u každého odkazu (512 kB = sekundy, 2 MB = minuty)
  for (const unit of ['<a href=y>x', '<a href="https://x.cz">x']) {
    const body = fill(unit, 512);
    const t = performance.now();
    const r = M.htmlToText(body);
    assert.ok(performance.now() - t < 3000, `odkazy: ${unit}`);
    assert.ok(r.text.startsWith('x <y>x <y>') || r.text.startsWith('x <https://x.cz>x <https://x.cz>'), r.text.slice(0, 40));
  }
  // tisíce vnořených citací: předpona „> “ má omezenou hloubku, text se nenafoukne na stovky MB
  const q = M.htmlToText('<blockquote>x<br>'.repeat(12_000)).text;
  assert.ok(q.length < 1_000_000, String(q.length));
  assert.ok(q.split('\n').every(l => l.length < 40));
  // řádek ICS s mnoha parametry v uvozovkách a bez dvojtečky: výraz se dřív vracel exponenciálně
  const ics = Buffer.from(`From: a@example.org\r\nContent-Type: text/calendar; charset=utf-8\r\n\r\nBEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261222T090000Z\r\nSUMMARY:Praha → Brno\r\nX${';a="b"'.repeat(28)}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);
  const t = performance.now();
  assert.equal(readInvite(M.parseMessage(ics).root.content).summary, 'Praha → Brno');
  tripsFromMessage(M.parseMessage(ics));
  assert.ok(performance.now() - t < 1000, 'ICS');
});
