// Minimální klient IMAP (RFC 3501 + ID, SASL-IR, SPECIAL-USE, UIDPLUS, X-GM-EXT-1) jen nad node:tls.
// Jediná výjimka z pravidla „síť jen přes ctx.fetch“: spojení jde jen na hostitele a port zadané uživatelem,
// vždy přímé TLS s ověřením certifikátu (žádné STARTTLS, žádný nešifrovaný port), s časovými limity a limity velikosti.
// Klient umí jen příkazy povolené v MODULY.md kap. 4; schránku jen čte (EXAMINE, BODY.PEEK). Jediný zápis je APPEND
// konceptu, a to jen na kliknutí uživatele. Heslo se po přihlášení zahodí a nikdy nejde do chybové hlášky.
import tls from 'node:tls';
import net from 'node:net';

/* ---------- modifikované UTF-7 (RFC 3501, 5.1.3) ---------- */

export const mutf7enc = s => s.replace(/&|[^\x20-\x7e]+/g, m => (m === '&' ? '&-' : '&' + Buffer.from(m, 'utf16le').swap16().toString('base64').replace(/=+$/, '').replace(/\//g, ',') + '-'));
export const mutf7dec = s => s.replace(/&([A-Za-z0-9+,]*)-/g, (m, b) => {
  if (!b) return '&';
  const r = Buffer.from(b.replace(/,/g, '/'), 'base64');
  return r.length % 2 ? m : Buffer.from(r).swap16().toString('utf16le');
});

/* ---------- rámcování: bajty → odpovědi [řádek, literál, řádek, …] ---------- */

export const DEFAULT_LIMITS = Object.freeze({ maxLine: 1 << 20, maxLiteral: 30 << 20, maxResponse: 40 << 20 });

export class Framer {
  constructor(onResponse, limits = {}) {
    const { maxLine, maxLiteral, maxResponse } = { ...DEFAULT_LIMITS, ...limits };
    Object.assign(this, { onResponse, maxLine, maxLiteral, maxResponse, chunks: [], len: 0, need: 0, segs: [], total: 0, dead: false });
  }

  push(chunk) {
    if (this.dead) return;
    while (chunk.length && !this.dead) {
      if (this.need > 0) {
        // uvnitř literálu se jen počítají bajty; text zprávy smí obsahovat „A0007 OK“ i „* 1 EXISTS“
        const t = chunk.subarray(0, this.need);
        this.chunks.push(t);
        this.need -= t.length;
        chunk = chunk.subarray(t.length);
        if (this.need === 0) { this.segs.push(Buffer.concat(this.chunks)); this.chunks = []; this.len = 0; }
        continue;
      }
      const nl = chunk.indexOf(10);
      if (nl < 0) {
        this.chunks.push(chunk);
        this.len += chunk.length;
        if (this.len > this.maxLine) this.fail('LINE');
        return;
      }
      this.chunks.push(chunk.subarray(0, nl + 1));
      chunk = chunk.subarray(nl + 1);
      const line = Buffer.concat(this.chunks);
      this.chunks = [];
      this.len = 0;
      if (line.length > this.maxLine) return this.fail('LINE');
      this.total += line.length;
      // literál se hledá jen na konci řádku; ohlášená velikost se kontroluje dřív, než se začne stahovat
      const m = /\{(\d{1,10})\+?\}\r?\n$/.exec(line.subarray(-16).toString('latin1'));
      if (m) {
        const n = +m[1];
        if (n > this.maxLiteral || this.total + n > this.maxResponse) return this.fail('LITERAL');
        this.total += n;
        this.segs.push(line.subarray(0, line.length - m[0].length));
        this.need = n;
        if (n === 0) this.segs.push(Buffer.alloc(0));
        continue;
      }
      this.segs.push(line.subarray(0, line.length - (line[line.length - 2] === 13 ? 2 : 1)));
      const r = this.segs;
      this.segs = [];
      this.total = 0;
      this.onResponse(r);
    }
  }

  fail(code) {
    this.dead = true;
    this.chunks = [];
    this.segs = [];
    this.onResponse(null, imapError(code === 'LINE' ? 'Server poslal příliš dlouhý řádek.' : 'Odpověď serveru přesahuje povolenou velikost.', 'TOO_LARGE'));
  }
}

/* ---------- tokeny: atom → text, "…" → {q}, literál → Buffer, (…) → pole, NIL → null ---------- */

export function parseTokens(segs) {
  let si = 0, s = segs[0].toString('latin1'), i = 0, count = 0;
  const next = () => { const lit = segs[si + 1]; si += 2; s = (segs[si] || Buffer.alloc(0)).toString('latin1'); i = 0; return lit; };
  const list = (close, depth) => {
    const out = [];
    if (depth > 60) throw imapError('Odpověď serveru je příliš vnořená.', 'PROTOCOL');
    for (;;) {
      if (++count > 500000) throw imapError('Odpověď serveru má příliš mnoho položek.', 'PROTOCOL');
      if (i >= s.length) {
        if (si + 1 < segs.length) { out.push(next()); continue; }
        if (close) throw imapError('Odpověď serveru je neúplná.', 'PROTOCOL');
        return out;
      }
      const c = s[i];
      if (c === ' ') { i++; continue; }
      if (c === close) { i++; return out; }
      if (c === '(') { i++; out.push(list(')', depth + 1)); continue; }
      if (c === '"') {
        let v = '';
        for (i++; i < s.length && s[i] !== '"'; i++) { if (s[i] === '\\') i++; v += s[i] ?? ''; }
        i++;
        out.push({ q: v });
        continue;
      }
      // atom; BODY[HEADER.FIELDS (FROM TO)]<0> je jeden atom
      const st = i;
      let br = 0;
      while (i < s.length) {
        const d = s[i];
        if (d === '[') br++;
        else if (d === ']' && br) br--;
        else if (!br && (d === ' ' || d === '(' || d === ')' || d === '"')) break;
        i++;
      }
      if (i === st) { i++; continue; }
      const a = s.slice(st, i);
      out.push(a.toUpperCase() === 'NIL' ? null : a);
    }
  };
  return list('', 0);
}

export const str = t => (t === null || t === undefined ? '' : Buffer.isBuffer(t) ? t.toString('latin1') : typeof t === 'object' && 'q' in t ? t.q : String(t));

/** * n FETCH (KEY val KEY val) → Map; klíč BODY[...] je bez .PEEK, tak jak ho vrací server. */
export function fetchAttrs(list) {
  const m = new Map();
  for (let i = 0; i + 1 < list.length; i += 2) m.set(str(list[i]).toUpperCase(), list[i + 1]);
  return m;
}

/* ---------- BODYSTRUCTURE → listy s číslem části ---------- */

export function bodyParts(b, path = '') {
  if (!Array.isArray(b)) return [];
  if (Array.isArray(b[0])) {
    const out = [];
    for (let i = 0; Array.isArray(b[i]); i++) out.push(...bodyParts(b[i], path ? `${path}.${i + 1}` : `${i + 1}`));
    return out;
  }
  const type = `${str(b[0])}/${str(b[1])}`.toLowerCase(), params = {};
  if (Array.isArray(b[2])) for (let i = 0; i + 1 < b[2].length; i += 2) params[str(b[2][i]).toLowerCase()] = str(b[2][i + 1]);
  const dx = b.find((x, i) => i > 6 && Array.isArray(x) && x.length <= 2 && /^(attachment|inline)$/i.test(str(x[0]))), dp = {};
  if (dx && Array.isArray(dx[1])) for (let i = 0; i + 1 < dx[1].length; i += 2) dp[str(dx[1][i]).toLowerCase()] = str(dx[1][i + 1]);
  return [{ path: path || '1', type, params, encoding: str(b[5]).toLowerCase(), size: +str(b[6]) || 0, disposition: dx ? str(dx[0]).toLowerCase() : null, dispositionParams: dp }];
}

const MON = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
export const imapDate = d => `${d.getUTCDate()}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
export function quote(s) {
  if (/[^\x20-\x7e]/.test(s)) throw imapError('Tento text musí jít jako literál.', 'PROTOCOL');
  return '"' + s.replace(/[\\"]/g, '\\$&') + '"';
}
export function uidSet(a) {
  a = [...new Set(a)].sort((x, y) => x - y);
  const r = [];
  for (let i = 0; i < a.length;) {
    let j = i;
    while (a[j + 1] === a[j] + 1) j++;
    r.push(i === j ? a[i] : `${a[i]}:${a[j]}`);
    i = j + 1;
  }
  return r.join(',');
}

export function imapError(message, code, extra = {}) {
  return Object.assign(new Error(message), { name: 'ImapError', code, ...extra });
}

// Jen tyto příkazy smějí odejít (MODULY.md kap. 4). SELECT, STORE, EXPUNGE, COPY, MOVE, DELETE … nikdy.
const ALLOWED = /^(?:CAPABILITY|AUTHENTICATE PLAIN|LOGIN|ID|LIST|XLIST|EXAMINE|UID SEARCH|UID FETCH|APPEND|LOGOUT)(?: |$)/;
const HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

// Kódy odpovědi na přihlášení (RFC 5530): tyto znamenají odmítnutí účtu, tyto jen dočasnou nedostupnost.
export const AUTH_CODES = new Set(['AUTHENTICATIONFAILED', 'AUTHORIZATIONFAILED', 'EXPIRED', 'PRIVACYREQUIRED', 'CONTACTADMIN']);
const TRANSIENT_LOGIN = new Set(['UNAVAILABLE', 'INUSE']);

export const validHost = h => typeof h === 'string' && (HOST.test(h) || net.isIPv4(h));
export const validPort = p => Number.isInteger(p) && p >= 1 && p <= 65535;

const MAX_UNTAGGED = 20_000; // necílených odpovědí na jeden příkaz (LIST se stejně krátí na 2 000 složek)
const CMD_DEADLINE = 10; // celý příkaz nejvýš 10× časový limit nečinnosti (výchozí 30 s → 5 min)

export class Imap {
  /**
   * {host, port, user, pass, timeout, limits, socket?, tlsConnect?}
   * socket = hotový duplexní proud (jen testy); tlsConnect = náhrada tls.connect (jen testy). Bez nich vždy TLS s ověřením.
   */
  constructor({ host, port = 993, user, pass, timeout = 30_000, socket = null, tlsConnect = tls.connect, limits }) {
    if (!socket && !validHost(host)) throw imapError('Neplatný název serveru.', 'CONFIG');
    if (!validPort(port)) throw imapError('Neplatný port.', 'CONFIG');
    Object.assign(this, { host, port, user, pass, timeout, sock: socket, tlsConnect, tag: 0, cur: null, caps: new Set(), alerts: [], mailbox: null, closed: null, limits });
  }

  async connect() {
    const greet = new Promise((res, rej) => { this.greetRes = res; this.greetRej = rej; });
    this.framer = new Framer((r, e) => (e ? this.kill(e) : this.onResponse(r)), this.limits);
    if (!this.sock) {
      this.sock = this.tlsConnect({ host: this.host, port: this.port, servername: net.isIP(this.host) ? undefined : this.host, minVersion: 'TLSv1.2', rejectUnauthorized: true });
    }
    this.sock.on('data', d => { try { this.framer.push(d); } catch (e) { this.kill(e); } });
    this.sock.on('error', e => this.kill(socketError(e)));
    this.sock.on('close', () => this.kill(imapError('Server ukončil spojení.', 'NETWORK')));
    this.arm();
    const g = await greet;
    this.disarm();
    if (/^PREAUTH/i.test(g)) { this.kill(imapError('Server se ohlásil jako už přihlášený (PREAUTH), spojení odmítnuto.', 'PROTOCOL')); throw this.closed; }
    if (!/^OK/i.test(g)) { this.kill(imapError('Server odmítl spojení.', 'REFUSED')); throw this.closed; }
    if (!this.caps.size) await this.cmd('CAPABILITY');
  }

  arm() { clearTimeout(this.tm); this.tm = setTimeout(() => this.kill(imapError('Server neodpověděl včas.', 'TIMEOUT')), this.timeout); }
  disarm() { clearTimeout(this.tm); clearTimeout(this.dl); }

  kill(e) {
    if (this.closed) return;
    this.closed = e;
    this.pass = null;
    this.disarm();
    this.sock?.destroy();
    this.greetRej?.(e);
    if (this.cur) { const c = this.cur; this.cur = null; c.rej(e); }
  }

  setCaps(s) { this.caps = new Set(s.trim().toUpperCase().split(/\s+/).filter(x => x !== 'CAPABILITY')); }

  onResponse(segs) {
    this.arm();
    const head = segs[0].toString('latin1');
    if (head.startsWith('+')) { this.cur?.cont?.(head); return; }
    const m = /^(\S+) ([\s\S]*)$/.exec(head);
    if (!m) return;
    const code = /^\S+ \[([^\]]*)\]/.exec(m[2])?.[1] || '';
    if (/^CAPABILITY /i.test(code)) this.setCaps(code.slice(11));
    // [ALERT] se podle RFC 3501, 7.1 musí ukázat uživateli
    if (/^ALERT/i.test(code) && this.alerts.length < 5) this.alerts.push(m[2].replace(/^\S+ \[[^\]]*\]\s*/, '').replace(/[^\x20-\x7e\u00a0-\uffff]/g, ' ').slice(0, 300));
    if (m[1] === '*') {
      if (this.greetRes) { const f = this.greetRes; this.greetRes = null; f(m[2]); return; }
      if (/^CAPABILITY /i.test(m[2])) this.setCaps(m[2]);
      if (this.cur) {
        // necílené odpovědi jednoho příkazu mají společný strop: framer hlídá jen jednu odpověď a server by jinak
        // zaplavením (např. 300 MB „* LIST“) vyčerpal paměť celého procesu
        const c = this.cur;
        c.bytes += segs.reduce((a, b) => a + b.length, 0);
        if (c.un.length >= MAX_UNTAGGED || c.bytes > (this.limits?.maxResponse ?? DEFAULT_LIMITS.maxResponse)) {
          this.kill(imapError('Odpověď serveru přesahuje povolenou velikost.', 'TOO_LARGE'));
          return;
        }
        c.un.push(segs);
      }
      return;
    }
    if (this.cur && m[1] === this.cur.tag) {
      const c = this.cur;
      this.cur = null;
      this.disarm();
      const status = m[2].split(' ')[0].toUpperCase();
      if (status === 'OK') c.res({ text: m[2], code, untagged: c.un });
      // text serveru se nevrací: může obsahovat cokoli; stačí stav a kód odpovědi
      else c.rej(imapError(`Server odpověděl ${status}.`, code.split(' ')[0].toUpperCase() || status, { status }));
    }
  }

  /** parts: texty a Buffery; Buffer jde jako synchronizační literál (čeká se na „+“). */
  cmd(...parts) {
    if (this.closed) return Promise.reject(this.closed);
    if (this.cur) return Promise.reject(imapError('Příkaz už běží.', 'PROTOCOL'));
    const first = parts.filter(p => typeof p === 'string').join('');
    if (!ALLOWED.test(first)) return Promise.reject(imapError('Nepovolený příkaz IMAP.', 'FORBIDDEN'));
    const tag = 'A' + String(++this.tag).padStart(4, '0'), q = [];
    let line = tag + ' ';
    for (const p of parts) {
      if (Buffer.isBuffer(p)) { q.push(Buffer.from(`${line}{${p.length}}\r\n`, 'latin1')); q.push(p); line = ''; }
      else {
        if (/[\r\n\0]/.test(p)) return Promise.reject(imapError('Zakázaný znak v příkazu.', 'FORBIDDEN'));
        line += p;
      }
    }
    return new Promise((res, rej) => {
      let i = 0;
      const last = Buffer.from(line + '\r\n', 'latin1');
      const step = () => { if (i < q.length) { this.sock.write(q[i]); i += 2; } else this.sock.write(last); };
      this.cur = { tag, un: [], bytes: 0, res, rej, cont: h => { if (this.cur.onCont) return this.cur.onCont(h); if (i >= 2) { this.sock.write(q[i - 1]); step(); } } };
      this.arm();
      // pevný termín celého příkazu: časovač nečinnosti prodlužuje každá odpověď, takže kapání „* 1 EXISTS“ by příkaz držel donekonečna
      clearTimeout(this.dl);
      this.dl = setTimeout(() => this.kill(imapError('Server neodpověděl včas.', 'TIMEOUT')), this.timeout * CMD_DEADLINE);
      step();
    });
  }

  async login() {
    const u = Buffer.from(String(this.user ?? ''), 'utf8'), p = Buffer.from(String(this.pass ?? ''), 'utf8');
    try {
      if (u.includes(0) || p.includes(0)) throw imapError('Jméno nebo heslo obsahuje nepovolený znak.', 'CONFIG');
      if (this.caps.has('AUTH=PLAIN')) {
        // authzid NUL authcid NUL heslo; příkazový řádek je pak čisté ASCII bez uvozovek
        const tok = Buffer.concat([Buffer.alloc(1), u, Buffer.alloc(1), p]).toString('base64');
        if (this.caps.has('SASL-IR')) await this.cmd('AUTHENTICATE PLAIN ' + tok);
        else {
          const r = this.cmd('AUTHENTICATE PLAIN');
          this.cur.onCont = () => { this.cur.onCont = () => this.sock.write('*\r\n'); this.sock.write(tok + '\r\n'); };
          await r;
        }
      } else if (!this.caps.has('LOGINDISABLED')) {
        const arg = b => (b.every(x => x >= 0x20 && x < 0x7f) ? quote(b.toString()) : b);
        await this.cmd('LOGIN ', arg(u), ' ', arg(p));
      } else throw imapError('Server nepřijímá heslo, vyžaduje přihlášení OAuth2.', 'OAUTH_REQUIRED');
    } catch (e) {
      // Odmítnuté přihlášení (NO/BAD s jakýmkoli kódem, třeba „NO [ALERT] Please log in via your web browser“) zastaví
      // účet: další pokusy hrozí zablokováním. Znovu se zkouší jen u kódů, které jsou prokazatelně přechodné (RFC 5530).
      if (e.status === 'NO' || e.status === 'BAD') e.code = TRANSIENT_LOGIN.has(e.code) ? 'UNAVAILABLE' : AUTH_CODES.has(e.code) ? e.code : 'AUTHENTICATIONFAILED';
      throw e;
    } finally {
      this.pass = null;
      p.fill(0);
    }
    await this.cmd('CAPABILITY'); // schopnosti se po přihlášení mění
    if (this.caps.has('ID')) await this.cmd('ID ("name" "Moje" "version" "1.0")').catch(() => {});
  }

  async list() {
    const xl = !this.caps.has('SPECIAL-USE') && !this.caps.has('X-GM-EXT-1') && this.caps.has('XLIST');
    const r = await this.cmd((xl ? 'XLIST' : 'LIST') + ' "" "*"');
    return r.untagged.map(parseTokens).filter(t => /^X?LIST$/i.test(str(t[1]))).slice(0, 2000).map(t => {
      const raw = str(t[4]);
      return { flags: (t[2] || []).map(f => str(f).toLowerCase()), delim: t[3] === null ? null : str(t[3]), raw, name: mutf7dec(raw) };
    });
  }

  /** Název složky jde vždy jako literál, když obsahuje znaky mimo ASCII. */
  #mailbox(raw) { return /^[\x20-\x7e]*$/.test(raw) ? [quote(raw)] : [Buffer.from(raw, 'latin1')]; }

  async examine(raw) {
    const r = await this.cmd('EXAMINE ', ...this.#mailbox(raw)), o = { raw, exists: 0, uidvalidity: 0, uidnext: 0 };
    for (const s of r.untagged) {
      const t = s[0].toString('latin1');
      let m;
      if ((m = /^\* (\d+) EXISTS/i.exec(t))) o.exists = +m[1];
      if ((m = /\[UIDVALIDITY (\d+)\]/i.exec(t))) o.uidvalidity = +m[1];
      if ((m = /\[UIDNEXT (\d+)\]/i.exec(t))) o.uidnext = +m[1];
    }
    // RFC 3501, 6.3.2: bez [READ-ONLY] není jisté, že server nic nezmění
    if (!/^READ-ONLY/i.test(r.code)) { this.kill(imapError('Složka nebyla otevřena jen pro čtení.', 'PROTOCOL')); throw this.closed; }
    this.mailbox = o;
    return o;
  }

  async search(criteria) {
    const r = await this.cmd('UID SEARCH ' + criteria), a = [];
    for (const s of r.untagged) {
      const m = /^\* SEARCH ?(.*)$/i.exec(s[0].toString('latin1'));
      if (m) for (const x of m[1].split(' ')) if (/^\d+$/.test(x)) a.push(+x);
    }
    return a.sort((x, y) => x - y);
  }

  /** → Map(uid → Map(klíč → hodnota)); páruje se podle UID, server smí poslat i nevyžádané FETCH. */
  async fetch(set, items) {
    if (/BODY\[/i.test(items) || /RFC822(?!\.SIZE|\.HEADER)/i.test(items)) throw imapError('Povolené je jen čtení bez označení přečtení (BODY.PEEK).', 'FORBIDDEN');
    if (!/^[\d:,*]+$/.test(set)) throw imapError('Neplatná sada UID.', 'PROTOCOL');
    const r = await this.cmd(`UID FETCH ${set} (${items})`), m = new Map();
    for (const s of r.untagged) {
      const t = parseTokens(s);
      if (/^FETCH$/i.test(str(t[2])) && Array.isArray(t[3])) {
        const a = fetchAttrs(t[3]), u = +str(a.get('UID'));
        if (u) m.set(u, new Map([...(m.get(u) || []), ...a]));
      }
    }
    return m;
  }

  async append(raw, msg, flags = '\\Draft') {
    const r = await this.cmd('APPEND ', ...this.#mailbox(raw), ` (${flags}) `, msg);
    const m = /^APPENDUID (\d+) (\d+)/i.exec(r.code);
    return m ? { uidvalidity: +m[1], uid: +m[2] } : null;
  }

  async logout() {
    try { await this.cmd('LOGOUT'); } catch { /* spojení končí tak jako tak */ }
    this.kill(imapError('Odhlášeno.', 'CLOSED'));
  }
}

function socketError(e) {
  const c = String(e?.code ?? '');
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|HOSTNAME|ALTNAME/i.test(c)) return imapError('Certifikát serveru se nepodařilo ověřit.', 'TLS');
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return imapError('Server s tímto názvem neexistuje.', 'DNS');
  if (c === 'ECONNREFUSED') return imapError('Server spojení odmítl.', 'REFUSED');
  if (c === 'ETIMEDOUT') return imapError('Server neodpověděl včas.', 'TIMEOUT');
  if (/EPROTO|WRONG_VERSION|SSL/i.test(c) || /wrong version|ssl/i.test(String(e?.message))) return imapError('Server na tomto portu nemluví přes TLS.', 'TLS');
  return imapError('Spojení se serverem pošty se přerušilo.', 'NETWORK', { sys: c.slice(0, 40) });
}

/* ---------- složky ---------- */

const DRAFTS = new Set(['drafts', 'draft', 'koncepty', 'rozepsané', 'rozepsane', 'entwürfe', 'entwurf']);
const SENT = new Set(['sent', 'sent items', 'sent mail', 'sent messages', 'odeslané', 'odeslane', 'odeslaná pošta', 'odeslana posta', 'odeslaná', 'gesendet', 'gesendete elemente', 'gesendete objekte']);
const usable = list => list.filter(b => !b.flags.includes('\\noselect') && !b.flags.includes('\\nonexistent'));
const leaf = b => b.name.split(b.delim || '/').at(-1).toLowerCase();

/** Koncepty: příznak SPECIAL-USE/XLIST → známé názvy → nic (uživatel vybere v Nastavení). Složka se nikdy nezakládá. */
export const findDrafts = list => usable(list).find(b => b.flags.includes('\\drafts')) || usable(list).find(b => DRAFTS.has(leaf(b))) || null;
export const findSent = list => usable(list).find(b => b.flags.includes('\\sent')) || usable(list).find(b => SENT.has(leaf(b))) || null;
export const findInbox = list => usable(list).find(b => b.raw.toUpperCase() === 'INBOX') || usable(list).find(b => b.flags.includes('\\inbox')) || null;

/**
 * Přírůstková synchronizace složky (RFC 3501, 2.3.1.1).
 * st = {uidvalidity, lastUid} | null → {fresh, uids, state}; lastUid se posouvá jen o to, co se opravdu vezme.
 */
export async function syncPlan(imap, raw, st, { sinceDays = 30, max = 200, now = Date.now() } = {}) {
  const b = await imap.examine(raw);
  if (!b.uidvalidity) throw imapError('Server nevrátil UIDVALIDITY.', 'PROTOCOL');
  const fresh = !st || st.uidvalidity !== b.uidvalidity;
  let uids;
  if (fresh) uids = await imap.search('SINCE ' + imapDate(new Date(now - sinceDays * 86_400_000)));
  else if (b.uidnext && b.uidnext <= st.lastUid + 1) uids = [];
  else uids = (await imap.search(`UID ${st.lastUid + 1}:*`)).filter(u => u > st.lastUid); // „n:*“ vrací vždy i poslední zprávu
  let take = uids.slice(0, max);
  if (fresh && uids.length > max) take = uids.slice(-max);
  return { fresh, uids: take, more: !fresh && uids.length > max, state: { uidvalidity: b.uidvalidity, lastUid: take.at(-1) ?? (fresh ? Math.max(0, b.uidnext - 1) : st.lastUid) } };
}
