// Načítání přes IMAP: jen EXAMINE a BODY.PEEK, po dávkách, přírůstkově podle UID. Zprávy do 1 MB celé,
// větší jen textové části (nejvýš 256 kB) a seznam příloh ze struktury. Přílohy se stahují jen na žádost nebo u faktur.
import { Imap, syncPlan, uidSet, bodyParts, str, findDrafts, findSent, findInbox, imapError } from '../../mail/imap.js';
import { parseMessage, parseHeaders, decodeB64, decodeQP, safeName } from '../../mail/mime.js';

export const WHOLE_LIMIT = 1024 * 1024;
const TEXT_PART_LIMIT = 256 * 1024;
const HEADER_BATCH = 50;
export const ATTACHMENT_LIMIT = 25 * 1024 * 1024;

/** Gmail zobrazuje heslo aplikace po čtveřicích; mezery pryč jen tam a jen když zbude 16 písmen. */
export function normalizePassword(host, pass) {
  const p = String(pass ?? '');
  if (/^imap\.gmail\.com$/i.test(String(host)) && /^[a-z]{16}$/.test(p.replace(/\s+/g, ''))) return p.replace(/\s+/g, '');
  return p;
}

/** Připojí se a přihlásí. connect(opts) je jen pro testy (vrací hotový proud místo TLS). */
export async function openImap(src, { connect, timeout = 30_000, tlsConnect } = {}) {
  const socket = connect ? await connect({ host: src.host, port: src.port }) : null;
  const imap = new Imap({ host: src.host, port: src.port ?? 993, user: src.user || src.address, pass: src.password, socket, timeout, tlsConnect });
  try {
    await imap.connect();
    await imap.login();
  } catch (e) {
    imap.kill(e);
    throw Object.assign(e, { alerts: imap.alerts });
  }
  return imap;
}

/**
 * Složky podle LIST/XLIST; uložené volby uživatele mají přednost. '' = uživatel zvolil „nevybráno“ (odeslaná pošta
 * se nenačítá, koncepty se neukládají) a nesmí se přepsat nalezenou složkou; null = nenastaveno, hledá se samo.
 */
export async function detectFolders(imap, saved = {}) {
  const list = await imap.list();
  const has = raw => raw && list.some(b => b.raw === raw && !b.flags.includes('\\noselect'));
  const pick = (raw, find) => (raw === '' ? '' : has(raw) ? raw : find(list)?.raw ?? null);
  return {
    inbox: findInbox(list)?.raw ?? 'INBOX',
    sent: pick(saved.sent, findSent),
    drafts: pick(saved.drafts, findDrafts),
    all: list.filter(b => !b.flags.includes('\\noselect')).slice(0, 200).map(b => ({ raw: b.raw, name: b.name })),
  };
}

const HEADER_ITEMS = gm => `UID INTERNALDATE RFC822.SIZE BODYSTRUCTURE${gm ? ' X-GM-THRID' : ''} BODY.PEEK[HEADER]`;

/** Velká zpráva: hlavičky + jedna textová část (raději prostý text) + seznam příloh ze struktury. */
async function fetchLarge(imap, uid, attrs) {
  const parts = bodyParts(attrs.get('BODYSTRUCTURE'));
  const headerBuf = attrs.get('BODY[HEADER]');
  const head = Buffer.isBuffer(headerBuf) ? headerBuf : Buffer.from(str(headerBuf), 'latin1');
  const textual = parts.filter(p => /^text\/(plain|html)$/.test(p.type) && p.disposition !== 'attachment');
  const pick = textual.find(p => p.type === 'text/plain') ?? textual[0] ?? null;
  const attachments = parts.filter(p => p !== pick && !textual.includes(p)).slice(0, 50).map(p => ({
    path: p.path, type: p.type, filename: p.dispositionParams.filename || p.params.name ? safeName(p.dispositionParams.filename || p.params.name) : null,
    size: p.encoding === 'base64' ? Math.floor(p.size * 3 / 4) : p.size, inline: p.disposition === 'inline' && !p.dispositionParams.filename,
  }));
  if (!pick) return { msg: parseMessage(Buffer.concat([head, Buffer.from('\r\n')])), attachments };
  const single = parts.length === 1 && pick.path === '1';
  const sec = single ? 'TEXT' : pick.path;
  const got = (await imap.fetch(String(uid), `UID ${single ? '' : `BODY.PEEK[${pick.path}.MIME] `}BODY.PEEK[${sec}]<0.${TEXT_PART_LIMIT}>`)).get(uid);
  const body = got?.get(`BODY[${sec}]<0>`);
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(str(body), 'latin1');
  if (single) return { msg: parseMessage(Buffer.concat([head, bodyBuf])), attachments };
  const mime = got?.get(`BODY[${pick.path}.MIME]`);
  const mimeBuf = Buffer.isBuffer(mime) ? mime : Buffer.from(`Content-Type: ${pick.type}; charset=${pick.params.charset ?? 'utf-8'}\r\nContent-Transfer-Encoding: ${pick.encoding}\r\n\r\n`, 'latin1');
  const inner = parseMessage(Buffer.concat([mimeBuf, bodyBuf]));
  inner.root.path = pick.path;
  const headers = parseHeaders(head);
  return { msg: { headers, root: { path: '', type: 'multipart/mixed', params: {}, disposition: null, filename: null, cid: null, cte: '7bit', children: [inner.root], headers } }, attachments };
}

/**
 * Načte novinky jedné složky. onBatch(items) uloží dávku a teprve pak se posune stav (lastUid).
 * items: [{uid, msg, size, internalDate, gmailThread, attachments?}]
 */
export async function syncFolder(imap, raw, state, { sinceDays, max, now, onBatch, onState, deadline }) {
  const plan = await syncPlan(imap, raw, state, { sinceDays, max, now });
  const gm = imap.caps.has('X-GM-EXT-1');
  let cur = { ...plan.state, lastUid: plan.fresh ? 0 : state.lastUid };
  let count = 0;
  for (let i = 0; i < plan.uids.length; i += HEADER_BATCH) {
    if (deadline && Date.now() > deadline) throw imapError('Načítání trvalo příliš dlouho, pokračuje se příště.', 'SLOW');
    const batch = plan.uids.slice(i, i + HEADER_BATCH);
    const heads = await imap.fetch(uidSet(batch), HEADER_ITEMS(gm));
    const items = [];
    for (const uid of batch) {
      const a = heads.get(uid);
      if (!a) continue;
      const size = +str(a.get('RFC822.SIZE')) || 0;
      const internalDate = Date.parse(str(a.get('INTERNALDATE')));
      const gmailThread = gm && a.has('X-GM-THRID') ? str(a.get('X-GM-THRID')).replace(/\D/g, '').slice(0, 30) || null : null;
      try {
        let msg, attachments, raw = null;
        if (size <= WHOLE_LIMIT) {
          const b = (await imap.fetch(String(uid), 'UID BODY.PEEK[]')).get(uid)?.get('BODY[]');
          if (b === undefined) continue;
          raw = Buffer.isBuffer(b) ? b : Buffer.from(str(b), 'latin1');
          msg = parseMessage(raw);
        } else ({ msg, attachments } = await fetchLarge(imap, uid, a));
        items.push({ uid, msg, raw, size, internalDate: Number.isFinite(internalDate) ? internalDate : null, gmailThread, attachments });
      } catch (e) {
        if (e?.name === 'ImapError' && imap.closed) throw e;
        // jedna nečitelná zpráva nesmí zastavit celou složku
      }
    }
    await onBatch(items, { fresh: plan.fresh, uidvalidity: plan.state.uidvalidity });
    count += items.length;
    cur = { uidvalidity: plan.state.uidvalidity, lastUid: Math.max(cur.lastUid, batch.at(-1)) };
    await onState(cur);
  }
  if (cur.lastUid !== plan.state.lastUid || cur.uidvalidity !== plan.state.uidvalidity) await onState(plan.state);
  return { count, more: plan.more, fresh: plan.fresh };
}

/** Jedna příloha na žádost: obsah části a hlavička MIME kvůli přenosovému kódování. */
export async function fetchPart(imap, raw, uidvalidity, uid, path) {
  if (!/^\d+(?:\.\d+){0,20}$/.test(path)) throw imapError('Neplatné číslo části.', 'PROTOCOL');
  const box = await imap.examine(raw);
  if (box.uidvalidity !== uidvalidity) throw imapError('Složka se na serveru změnila; načtěte poštu znovu.', 'STALE');
  const parts = bodyParts((await imap.fetch(String(uid), 'UID RFC822.SIZE BODYSTRUCTURE')).get(uid)?.get('BODYSTRUCTURE'));
  const p = parts.find(x => x.path === path);
  if (p && p.size > ATTACHMENT_LIMIT * 1.4) throw imapError('Příloha je příliš velká.', 'TOO_LARGE');
  const got = (await imap.fetch(String(uid), `UID BODY.PEEK[${path}.MIME] BODY.PEEK[${path}]`)).get(uid);
  const body = got?.get(`BODY[${path}]`);
  if (body === undefined) throw imapError('Příloha už na serveru není.', 'NOT_FOUND');
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(str(body), 'latin1');
  const mime = got.get(`BODY[${path}.MIME]`);
  const cte = (/content-transfer-encoding:\s*([\w-]+)/i.exec(Buffer.isBuffer(mime) ? mime.toString('latin1') : str(mime))?.[1] ?? p?.encoding ?? '7bit').toLowerCase();
  const out = cte === 'base64' ? decodeB64(buf) : cte === 'quoted-printable' ? decodeQP(buf) : buf;
  if (out.length > ATTACHMENT_LIMIT) throw imapError('Příloha je příliš velká.', 'TOO_LARGE');
  return out;
}

/**
 * Koncept do složky Konceptů. Když spojení spadne po odeslání, před dalším pokusem se hledá podle X-Moje-Koncept,
 * aby nevznikly dva koncepty.
 */
export async function appendDraft(imap, drafts, buf, draftId) {
  try {
    return { ...(await imap.append(drafts, buf)), dup: false };
  } catch (e) {
    if (e?.code === 'TOO_LARGE' || e?.code === 'FORBIDDEN') throw e;
    throw Object.assign(e, { ambiguous: true, draftId });
  }
}

export async function draftExists(imap, drafts, draftId) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(draftId)) return false;
  await imap.examine(drafts);
  return (await imap.search(`HEADER X-Moje-Koncept "${draftId}"`)).length > 0;
}
