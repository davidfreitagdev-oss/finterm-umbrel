// Gmail API (jen čtení, oprávnění gmail.readonly) přes ctx.api.google.request. Zprávy do 2 MB se stahují celé (format=raw)
// a čtou stejným parserem jako IMAP; větší jen jako strom částí (format=full) bez příloh. Koncept přes API vytvořit nejde
// (oprávnění by umělo i odesílat), proto se u Gmailu nabízí kopírování, mailto: a odkaz na vlákno.
import { decodeB64, headersFromPairs, parseParams, safeName } from './mime.js';

export const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
export const RAW_LIMIT = 2 * 1024 * 1024;
// Strop odpovědi (JSON s base64url, tedy o třetinu víc než data). Bez něj platí 8 MB z ctx.fetch a příloha nad ~6 MB
// by skončila chybou velikosti, kterou připojení Google bere jako přechodnou poruchu a pozastaví se.
export const ATTACHMENT_MAX = 25 * 1024 * 1024;
const b64 = n => Math.ceil(n / 3) * 4;
const MAX_BYTES = { raw: b64(RAW_LIMIT * 2) + 64 * 1024, full: 16 * 1024 * 1024, attachment: b64(ATTACHMENT_MAX) + 64 * 1024 };

export class GmailError extends Error {
  constructor(code, status) {
    super(code === 'AUTH' ? 'Připojení ke Googlu je potřeba obnovit.' : code === 'RATE' ? 'Google dočasně omezil počet dotazů.' : code === 'NOT_FOUND' ? 'Zpráva už v Gmailu není.' : code === 'TOO_LARGE' ? 'Zpráva nebo příloha je příliš velká.' : 'Gmail neodpověděl.');
    this.name = 'GmailError';
    this.code = code;
    if (status) this.status = status;
  }
}

/** Sjednotí odpověď google.request: objekt s json() (jako ctx.fetch) nebo rovnou data. */
async function call(request, url, maxBytes) {
  let r;
  try { r = await request('mail', url, maxBytes ? { method: 'GET', maxBytes } : { method: 'GET' }); } catch (e) {
    if (e?.name === 'GmailError' || e?.code === 'LOCKED' || e?.code === 'ABORTED') throw e;
    if (e?.code === 'TOO_LARGE') throw new GmailError('TOO_LARGE');
    // chyby modulu google: NOT_CONNECTED, REAUTH, AUTH, CLIENT = znovu připojit; TEMP = přechodné
    const s = Number(e?.status ?? 0), c = String(e?.code ?? '');
    throw new GmailError(s === 401 || /^(NOT_CONNECTED|REAUTH|AUTH|CLIENT)$|znovu|grant/i.test(c) ? 'AUTH' : s === 429 || c === 'TEMP' ? 'RATE' : 'NETWORK', s || undefined);
  }
  if (r && typeof r.json === 'function' && 'status' in r) {
    if (r.status === 401 || r.status === 403) throw new GmailError(r.status === 403 ? 'RATE' : 'AUTH', r.status);
    if (r.status === 404) throw new GmailError('NOT_FOUND', 404);
    if (r.status === 429 || r.status >= 500) throw new GmailError('RATE', r.status);
    if (r.status >= 400) throw new GmailError('NETWORK', r.status);
    return r.json();
  }
  if (r === null || typeof r !== 'object') throw new GmailError('NETWORK');
  return r;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function createGmail(request) {
  return {
    async profile() { return call(request, `${API}/profile`); },

    /** ID zpráv přijatých i odeslaných od `afterSec` (bez spamu, koše a konceptů), nejvýš `max`. */
    async listIds({ afterSec, max = 300 }) {
      const q = `after:${Math.floor(afterSec)} -in:spam -in:trash -in:draft -in:chats`;
      const out = [];
      let token = null;
      for (let page = 0; page < 20 && out.length < max; page++) {
        const u = new URL(`${API}/messages`);
        u.searchParams.set('q', q);
        u.searchParams.set('maxResults', String(Math.min(100, max - out.length)));
        u.searchParams.set('includeSpamTrash', 'false');
        if (token) u.searchParams.set('pageToken', token);
        const r = await call(request, u.href);
        for (const m of r?.messages ?? []) if (ID.test(m?.id ?? '')) out.push({ id: m.id, threadId: ID.test(m.threadId ?? '') ? m.threadId : null });
        token = typeof r?.nextPageToken === 'string' && r.nextPageToken.length < 400 ? r.nextPageToken : null;
        if (!token) break;
      }
      return out;
    },

    async meta(id) {
      if (!ID.test(id)) throw new GmailError('NOT_FOUND');
      return call(request, `${API}/messages/${id}?format=minimal`);
    },

    async raw(id) {
      if (!ID.test(id)) throw new GmailError('NOT_FOUND');
      const r = await call(request, `${API}/messages/${id}?format=raw`, MAX_BYTES.raw);
      if (typeof r?.raw !== 'string') throw new GmailError('NETWORK');
      return { ...r, bytes: Buffer.from(r.raw, 'base64url') };
    },

    async full(id) {
      if (!ID.test(id)) throw new GmailError('NOT_FOUND');
      return call(request, `${API}/messages/${id}?format=full`, MAX_BYTES.full);
    },

    /** size = velikost přílohy podle struktury zprávy; nad 25 MB se nestahuje vůbec. */
    async attachment(id, attachmentId, { size = 0 } = {}) {
      if (!ID.test(id) || !/^[A-Za-z0-9_-]{1,2048}$/.test(String(attachmentId))) throw new GmailError('NOT_FOUND');
      if (size > ATTACHMENT_MAX) throw new GmailError('TOO_LARGE');
      const r = await call(request, `${API}/messages/${id}/attachments/${attachmentId}`, MAX_BYTES.attachment);
      if (typeof r?.data !== 'string') throw new GmailError('NETWORK');
      return Buffer.from(r.data, 'base64url');
    },
  };
}

/**
 * Strom částí z format=full ve tvaru, který čte mime.extract(). Hlavičky jsou už Unicode.
 * Přílohy mají prázdný obsah a v `attachmentId` odkaz pro pozdější stažení na žádost.
 */
export function payloadToMessage(payload) {
  let parts = 0;
  const node = (p, depth) => {
    parts++;
    const headers = headersFromPairs(p?.headers);
    const ct = parseParams(headers.get('content-type') || p?.mimeType || 'text/plain');
    const cd = parseParams(headers.get('content-disposition') || '');
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(String(p?.mimeType ?? '').toLowerCase()) ? String(p.mimeType).toLowerCase() : ct.value || 'text/plain';
    const fn = p?.filename || cd.params.filename || ct.params.name;
    const n = {
      path: `g:${String(p?.partId ?? '0').replace(/[^\d.]/g, '').slice(0, 40) || '0'}`, type, params: ct.params, disposition: cd.value || null,
      filename: fn ? safeName(fn) : null, cid: (headers.get('content-id') || '').replace(/^<|>$/g, '') || null, cte: 'binary', children: [], headers,
    };
    if (depth > 20 || parts > 200) { n.truncated = true; return n; }
    if (type.startsWith('multipart/') && Array.isArray(p?.parts)) { n.children = p.parts.slice(0, 200).map(c => node(c, depth + 1)); return n; }
    const body = p?.body ?? {};
    n.content = typeof body.data === 'string' ? decodeB64(Buffer.from(body.data.replace(/-/g, '+').replace(/_/g, '/'), 'latin1')) : Buffer.alloc(0);
    n.size = Number.isFinite(body.size) ? body.size : n.content.length;
    if (typeof body.attachmentId === 'string') n.attachmentId = body.attachmentId;
    return n;
  };
  const root = node(payload ?? {}, 0);
  return { headers: root.headers, root };
}
