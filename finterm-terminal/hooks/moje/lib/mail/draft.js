// Koncept odpovědi (RFC 5322, 2047): čisté ASCII, řádky CRLF do 78 znaků. Hlavičky skládá aplikace sama;
// AI ani text zprávy nikdy neurčují příjemce, předmět ani jiné hlavičky. Bcc se nevytváří nikdy. Aplikace koncept nikdy neodesílá.
import { randomUUID } from 'node:crypto';
import { decodeWords, parseAddresses, clean } from './mime.js';
import { replySubject } from './quote.js';

const BAD = /[\r\n\0\u2028\u2029]/;

/** RFC 2047 base64; slovo nejvýš 75 znaků, znak se nedělí (45 bajtů na slovo). */
export function encodeHeaderText(s, first = 10) {
  s = String(s ?? '').replace(/[\r\n\t\0\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
  if (/^[\x20-\x7e]*$/.test(s) && !s.includes('=?') && s.length + first <= 76) return s;
  const w = [];
  let cur = '', n = 0;
  for (const ch of s) {
    const l = Buffer.byteLength(ch);
    if (n + l > 45) { w.push(cur); cur = ''; n = 0; }
    cur += ch;
    n += l;
  }
  if (cur) w.push(cur);
  return w.map(x => `=?UTF-8?B?${Buffer.from(x).toString('base64')}?=`).join('\r\n ');
}

const ADDRESS = /^[^\s<>@,;:"()[\]\\\x00-\x20\x7f]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export const isAddress = a => typeof a === 'string' && ADDRESS.test(a) && !/[^\x21-\x7e]/.test(a);

export function formatAddress({ name, address }) {
  if (!isAddress(address)) throw new Error('neplatná adresa');
  if (!name) return address;
  if (BAD.test(name)) throw new Error('zakázaný znak ve jménu');
  const plain = /^[A-Za-z0-9 !#$%&'*+/=?^_`{|}~-]+$/.test(name) && !name.includes('=?');
  const quoted = !plain && /^[\x20-\x7e]+$/.test(name) && !name.includes('=?');
  return (plain ? name : quoted ? '"' + name.replace(/[\\"]/g, '\\$&') + '"' : encodeHeaderText(name)) + `\r\n <${address}>`;
}

/** quoted-printable; vstup \n, výstup CRLF, řádek nejvýš 76 znaků; „From “ a samotná tečka zakódované. */
export function encodeQP(text) {
  return String(text).replace(/\r\n?/g, '\n').split('\n').map(line => {
    const b = Buffer.from(line, 'utf8'), toks = [];
    b.forEach((c, i) => toks.push((c >= 33 && c <= 126 && c !== 61) || ((c === 32 || c === 9) && i < b.length - 1) ? String.fromCharCode(c) : '=' + c.toString(16).toUpperCase().padStart(2, '0')));
    if (/^From /.test(line)) toks[0] = '=46';
    if (line === '.') toks[0] = '=2E';
    let out = '', cur = '';
    for (const t of toks) { if (cur.length + t.length > 75) { out += cur + '=\r\n'; cur = ''; } cur += t; }
    return out + cur;
  }).join('\r\n');
}

const DAYS = 'Sun Mon Tue Wed Thu Fri Sat'.split(' '), MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
export const mailDate = d => `${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${d.toISOString().slice(11, 19)} +0000`;

// Cizí Message-ID je nedůvěryhodný vstup: jen <…@…> z tisknutelného ASCII bez mezer a dalších závorek.
const MSGID = /<[\x21-\x3b\x3d\x3f-\x7e]{1,250}@[\x21-\x3b\x3d\x3f-\x7e]{1,250}>/g;
export const msgIds = s => (String(s || '').match(MSGID) || []).filter(x => (x.match(/@/g) || []).length === 1);

/**
 * Sestaví koncept z již ověřených údajů.
 * {from:{name,address}, to:[{name,address}], subject (dekódovaný původní předmět), parent (Message-ID), references:[…], inReplyTo:[…],
 *  body, quoted, attribution, draftId, now, id} → Buffer
 */
export function buildDraft({ from, to, subject, parent = null, references = [], inReplyTo = [], body, quoted = '', attribution = '', draftId, now = new Date(), id = randomUUID() }) {
  const recipients = (to ?? []).filter(a => a?.address);
  if (!recipients.length) throw new Error('není komu odpovědět');
  const par = msgIds(parent)[0];
  let refs = msgIds([references].flat().join(' '));
  if (!refs.length) { const irt = msgIds([inReplyTo].flat().join(' ')); if (irt.length === 1) refs = irt; } // RFC 5322, 3.6.4
  if (par) refs = [...refs.filter(x => x !== par), par];
  if (refs.length > 30) refs = [refs[0], ...refs.slice(-29)];
  const h = [
    `From: ${formatAddress(from)}`,
    `To: ${recipients.slice(0, 20).map(formatAddress).join(',\r\n ')}`,
    `Subject: ${encodeHeaderText(replySubject(clean(subject)), 9)}`,
    `Date: ${mailDate(now)}`,
    `Message-ID: <${id}@${from.address.split('@')[1]}>`,
  ];
  if (par) h.push(`In-Reply-To: ${par}`);
  if (refs.length) h.push(`References: ${refs.join('\r\n ')}`);
  // podle této hlavičky se po přerušeném spojení pozná, že koncept už ve schránce je
  if (draftId) { if (!/^[A-Za-z0-9-]{1,64}$/.test(draftId)) throw new Error('neplatné id'); h.push(`X-Moje-Koncept: ${draftId}`); }
  h.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable');
  const own = String(body ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trimEnd();
  const cite = quoted ? `\n\n${clean(attribution)}\n` + String(quoted).split('\n').map(l => (l[0] === '>' ? '>' + l : '> ' + l)).join('\n') : '';
  return Buffer.from(h.join('\r\n') + '\r\n\r\n' + encodeQP(own + cite + '\n'), 'latin1');
}

/** Koncept z hlaviček původní zprávy (Reply-To, jinak From). */
export function composeReply({ headers, from, body, quoted = '', attribution = '', jobId, now, id }) {
  const reply = parseAddresses(headers.get('reply-to')).filter(a => a.address);
  const to = reply.length ? reply : parseAddresses(headers.get('from')).filter(a => a.address);
  return buildDraft({
    from, to, subject: decodeWords(headers.get('subject') || ''), parent: headers.get('message-id'), references: headers.all('references'),
    inReplyTo: headers.get('in-reply-to'), body, quoted, attribution, draftId: jobId, now, id,
  });
}
