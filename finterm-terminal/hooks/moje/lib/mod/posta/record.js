// Z rozebrané zprávy záznam pro kolekci `mails`. Společné pro IMAP i Gmail. Ukládá se jen to, co potřebuje seznam,
// hledání, varování, vlákna a návrhy odpovědí; text je omezený a skrytý text HTML se do něj nikdy nedostane.
import { parseAddresses, decodeWords, clean, cleanBlock, extract, leaves } from '../../mail/mime.js';
import { splitReply, hasQuestion, guessLanguage } from '../../mail/quote.js';
import { hints as phishHints, toRecordHints, authservId, senderVerified } from '../../mail/phish.js';
import { msgIds } from '../../mail/draft.js';
import { readInvite } from '../../mail/invite.js';
import { tripsFromMessage } from '../../mail/travel.js';
import { isDataBoxNotice, fictionDay } from '../../mail/datovka.js';
import { localDay } from '../../util.js';

export const TEXT_MAX = 64_000;
const QUOTE_MAX = 20_000;
const INVOICE_WORDS = /faktur|invoice|vy[uú][cč]tov[aá]n|z[aá]loh|da[nň]ov[yý] doklad|rechnung/i;
const INVOICE_TYPES = /^(application\/pdf|application\/xml|text\/xml|application\/x-isdoc|image\/(jpeg|png|webp|heic))$/;
const OTP = /(jednor[aá]zov|ov[eě][rř]ovac[ií]|verification|one-time|bezpe[cč]nostn[ií]) k[oó]d|\b(code|k[oó]d)\b[^\n]{0,40}\b\d{4,8}\b|\b\d{6}\b[^\n]{0,40}\b(code|k[oó]d)\b/i;

const trimTo = (s, n) => (s.length > n ? s.slice(0, n) : s);
const one = s => clean(s).trim();
const addr = a => ({ name: one(a.name).slice(0, 200) || null, addr: a.address ? one(a.address).toLowerCase().slice(0, 320) : null });
// Message-ID z cizí zprávy smí mít až 500 znaků; delší než mez schématu se nepoužije (zkrácené ID by nic nespárovalo)
export const ID_MAX = 300;
const ids = s => msgIds(s).filter(x => x.length <= ID_MAX);
const count = v => (Number.isFinite(v) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(v))) : 0);
const MAX_TIME = Date.UTC(9999, 11, 31);

/** Klíč vlákna: Gmail vlákno, jinak první Message-ID řetězce odpovědí, jinak vlastní Message-ID, jinak předmět. Vždy do 400 znaků. */
export function threadKey({ gmailThread, references, inReplyTo, messageId, subject, counterpart }) {
  if (gmailThread) return `g:${gmailThread}`.slice(0, 400);
  const root = references?.[0] ?? inReplyTo ?? messageId;
  if (root) return `m:${root}`.slice(0, 400);
  return `s:${String(subject ?? '').toLowerCase().replace(/^(?:(?:re|odp|aw|fwd?|tr)(?:\[\d+\])?\s*:\s*)+/i, '').trim().slice(0, 200)}|${counterpart ?? ''}`.slice(0, 400);
}

/** Hromadná pošta podle List-Unsubscribe / Precedence (MODULY.md kap. 4). */
export const isBulk = headers => !!headers.get('list-unsubscribe') || /^(bulk|list|junk)$/i.test((headers.get('precedence') || '').trim());

/** Text se jménem a adresou pro zobrazení: „Jana Nováková <jana@example.org>“. */
export const who = a => (a ? (a.name && a.addr ? `${a.name} <${a.addr}>` : a.name || a.addr || '') : '');

/**
 * msg = parseMessage(), opts: {sourceId, dir, remoteId, gmailThread, size, internalDate, own:[…], known:Map, trusted:[…], attachments?:[…] (přepíše přílohy u velkých zpráv)}
 * → {rec, buffers: Map(part → Buffer) kandidátů na fakturu, trips:[…]}
 */
export function buildRecord(msg, opts) {
  const H = msg.headers;
  const ex = extract(msg);
  if (opts.attachments) ex.attachments = opts.attachments;
  const from = parseAddresses(H.get('from'))[0] ?? { name: '', address: '' };
  const fromMe = opts.dir === 'out';
  const hintList = toRecordHints(phishHints(msg, ex, { trusted: opts.trusted ?? [], own: opts.own ?? [], known: opts.known, fromMe }));
  const split = splitReply(cleanBlock(ex.text));
  const messageId = ids(H.get('message-id'))[0] ?? null;
  const references = ids(H.all('references').join(' ')).slice(-30);
  const inReplyTo = ids(H.get('in-reply-to'))[0] ?? null;
  const subject = one(decodeWords(H.get('subject') || '')).slice(0, 500);
  const dateHeader = Date.parse(String(H.get('date') ?? '').replace(/\([^)]*\)/g, ''));
  const okTime = v => Number.isFinite(v) && v >= 0 && v <= MAX_TIME;
  // čas doručení serveru je spolehlivější než Date z hlavičky, který nastavuje odesílatel
  const at = okTime(opts.internalDate) ? opts.internalDate : okTime(dateHeader) ? dateHeader : Date.now();
  const to = parseAddresses(H.get('to')).slice(0, 50).map(addr), cc = parseAddresses(H.get('cc')).slice(0, 50).map(addr);
  const replyTo = parseAddresses(H.get('reply-to')).filter(a => a.address).slice(0, 10).map(addr);
  const counterpart = fromMe ? to[0]?.addr : addr(from).addr;

  const links = [];
  for (const l of ex.links) {
    if (l.hidden || links.length >= 100) continue;
    let u;
    try { u = new URL(l.href); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    links.push({ text: one(l.text).slice(0, 200), url: u.href.slice(0, 2000), host: u.hostname.slice(0, 253) });
  }

  const nameOrSubject = INVOICE_WORDS.test(subject);
  const buffers = new Map();
  const files = [];
  for (const a of ex.attachments) {
    if (files.length >= 50) break;
    const name = a.filename ?? (a.type === 'text/calendar' ? 'pozvanka.ics' : a.type === 'message/rfc822' ? 'zprava.eml' : 'priloha');
    const invoice = !a.inline && INVOICE_TYPES.test(a.type) && (INVOICE_WORDS.test(name) || nameOrSubject) && !hintList.some(h => h.code === 'attachment-risk' && h.text.includes(name));
    files.push({ name: String(name).slice(0, 180), mime: String(a.type).slice(0, 100), size: count(a.size), part: String(a.path).slice(0, 80), inline: !!a.inline, invoice, docId: null });
  }
  if (files.some(f => f.invoice)) {
    for (const p of leaves(msg.root)) {
      const f = files.find(x => x.invoice && x.part === p.path);
      if (f && p.content?.length) buffers.set(f.part, p.content);
    }
  }

  // pozvánka: text/calendar a často stejná příloha invite.ics; stačí první čitelná
  let invite = null;
  const me = (opts.own ?? []).map(x => x.toLowerCase());
  for (const p of leaves(msg.root)) {
    if (invite) break;
    if (p.type === 'text/calendar' || (p.type === 'application/ics' && p.content?.length)) invite = readInvite(p.content, me);
  }

  const text = split.visible;
  const rec = {
    sourceId: opts.sourceId,
    remoteId: String(opts.remoteId).slice(0, 300),
    threadId: threadKey({ gmailThread: opts.gmailThread, references, inReplyTo, messageId, subject, counterpart }),
    messageId, references, inReplyTo,
    dir: opts.dir,
    from: addr(from), to, cc, replyTo,
    subject,
    at: new Date(at).toISOString(),
    text: trimTo(text, TEXT_MAX),
    quote: split.quoted ? trimTo(split.quoted, QUOTE_MAX) : null,
    signature: split.signature ? trimTo(split.signature, 2000) : null,
    quoteMode: split.mode,
    links, files, hints: hintList,
    notes: ex.notes.slice(0, 10).map(n => String(n).slice(0, 60)),
    bulk: isBulk(H),
    otp: OTP.test(`${subject}\n${text.slice(0, 2000)}`),
    question: fromMe && hasQuestion(split.visible),
    lang: guessLanguage(text),
    size: count(opts.size),
    state: fromMe ? 'vyrizena' : 'nova',
    snoozeUntil: null, doneAt: null, waitHidden: false, textRemoved: false,
    authserv: authservId(H),
    ai: null, replies: null, invite,
    datovka: null,
    flow: { invoice: null, trips: null, datovka: null },
    draft: null,
  };
  if (!fromMe && isDataBoxNotice(rec.from.addr) && !hintList.some(h => h.level === 'high')) {
    const delivered = localDay(at);
    // adresu From napíše kdokoli: termín fikce vznikne sám jen u ověřeného odesílatele, jinak ho potvrdí uživatel
    rec.datovka = { delivered, fiction: fictionDay(delivered), verified: senderVerified(H, opts.trusted ?? [], rec.from.addr) };
  }
  // potvrzení rezervace bývá i hromadně rozesílané, proto bez ohledu na List-Unsubscribe
  let trips = [];
  try { trips = tripsFromMessage(msg); } catch { trips = []; }
  return { rec, buffers, trips };
}
