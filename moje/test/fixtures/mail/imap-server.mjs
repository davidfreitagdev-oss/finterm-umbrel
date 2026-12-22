// Falešný server IMAP pro testy pošty: skutečný protokol přes TCP na 127.0.0.1, odpovědi rozsekané na náhodné kousky.
// Umí jen to, co klient smí používat (MODULY.md kap. 4), a zapisuje každý příkaz, aby testy ověřily, že nic jiného neodešlo.
import net from 'node:net';

const MON = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const imapDate = ts => { const d = new Date(ts); return `${String(d.getUTCDate()).padStart(2, '0')}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()} ${d.toISOString().slice(11, 19)} +0000`; };
const q = s => `"${String(s).replace(/[\\"]/g, '\\$&')}"`;

/**
 * Zpráva s popsanými částmi, aby server uměl BODYSTRUCTURE i BODY[n]. Bez příloh jedna část text/plain.
 * {from, to, cc, replyTo, subject, date, messageId, inReplyTo, references, text, headers:{}, attachments:[{name, type, data:Buffer}], pad}
 */
export function mailMessage(o) {
  const h = [`From: ${o.from}`, `To: ${o.to ?? 'Jan Příklad <jan@example.com>'}`];
  if (o.cc) h.push(`Cc: ${o.cc}`);
  if (o.replyTo) h.push(`Reply-To: ${o.replyTo}`);
  h.push(`Subject: =?UTF-8?B?${Buffer.from(o.subject ?? '').toString('base64')}?=`, `Date: ${new Date(o.date ?? Date.parse('2026-12-20T08:00:00Z')).toUTCString().replace('GMT', '+0000')}`);
  if (o.messageId) h.push(`Message-ID: ${o.messageId}`);
  if (o.inReplyTo) h.push(`In-Reply-To: ${o.inReplyTo}`);
  if (o.references) h.push(`References: ${o.references}`);
  for (const [k, v] of Object.entries(o.headers ?? {})) h.push(`${k}: ${v}`);
  h.push('MIME-Version: 1.0');
  const text = Buffer.from((o.text ?? '').replace(/\r?\n/g, '\r\n') + (o.pad ? '\r\n' + 'x'.repeat(o.pad) : ''), 'utf8');
  const textPart = { type: 'TEXT', sub: 'PLAIN', params: ['CHARSET', 'UTF-8'], enc: '8BIT', body: text };
  if (!o.attachments?.length) {
    const head = Buffer.from([...h, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', ''].join('\r\n'), 'utf8');
    return { raw: Buffer.concat([head, text]), header: head, parts: [{ ...textPart, path: '1', mime: Buffer.from('Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n') }], single: true };
  }
  const b = 'hranice-' + Math.random().toString(36).slice(2);
  const parts = [{ ...textPart, path: '1', mime: Buffer.from('Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n') }];
  o.attachments.forEach((a, i) => {
    const [type, sub] = a.type.toUpperCase().split('/');
    const body = Buffer.from(a.data.toString('base64').replace(/.{76}/g, '$&\r\n'), 'latin1');
    parts.push({ path: String(i + 2), type, sub, params: ['NAME', a.name], enc: 'BASE64', body, filename: a.name, mime: Buffer.from(`Content-Type: ${a.type}; name="${a.name}"\r\nContent-Disposition: attachment; filename="${a.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n`) });
  });
  const head = Buffer.from([...h, `Content-Type: multipart/mixed; boundary="${b}"`, '', ''].join('\r\n'), 'utf8');
  const chunks = [head];
  for (const p of parts) chunks.push(Buffer.from(`--${b}\r\n`), p.mime, p.body, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${b}--\r\n`));
  return { raw: Buffer.concat(chunks), header: head, parts, boundary: b };
}

function structure(m) {
  const leaf = p => {
    const params = `(${p.params.map(q).join(' ')})`;
    const dsp = p.filename ? `("ATTACHMENT" ("FILENAME" ${q(p.filename)}))` : 'NIL';
    return p.type === 'TEXT' ? `(${q(p.type)} ${q(p.sub)} ${params} NIL NIL ${q(p.enc)} ${p.body.length} ${p.body.toString('latin1').split('\n').length} NIL ${dsp} NIL)`
      : `(${q(p.type)} ${q(p.sub)} ${params} NIL NIL ${q(p.enc)} ${p.body.length} NIL ${dsp} NIL)`;
  };
  if (m.single) return leaf(m.parts[0]);
  return `(${m.parts.map(leaf).join('')} "MIXED" ("BOUNDARY" ${q(m.boundary)}) NIL NIL)`;
}

/**
 * boxes: {název: {uidvalidity, flags:[…], messages:[{uid, internalDate, msg:mailMessage()|{raw}}]}}
 * opts: {user, pass, caps, greeting, chunk, gmail, failAuth, alert, readWrite, dropAfterAppend, silent}
 */
export async function startImapServer(opts = {}) {
  const o = { user: 'jan@example.com', pass: 'heslo-pro-aplikace', caps: 'IMAP4rev1 SASL-IR AUTH=PLAIN ID UIDPLUS', chunk: 7, ...opts };
  const boxes = o.boxes ?? {};
  const log = [];
  const sockets = new Set();
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

  const server = net.createServer(s => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
    let buf = Buffer.alloc(0), need = 0, line = '', lits = [], authed = false, selected = null;
    const send = parts => {
      const b = Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8'))));
      for (let i = 0; i < b.length;) {
        const n = 1 + Math.floor(rnd() * o.chunk);
        if (s.destroyed) return;
        s.write(b.subarray(i, i + n));
        i += n;
      }
    };
    if (!o.silent) send([(o.greeting ?? `* OK [CAPABILITY ${o.caps}] Testovaci server`) + '\r\n']);
    s.on('data', d => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (need) {
          if (buf.length < need) return;
          lits.push(buf.subarray(0, need));
          buf = buf.subarray(need);
          need = 0;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const l = buf.subarray(0, nl).toString('latin1');
        buf = buf.subarray(nl + 2);
        line += l;
        const m = /\{(\d+)\}$/.exec(l);
        if (m) {
          need = +m[1];
          send(['+ jedeme\r\n']);
          continue;
        }
        const cmd = line, L = lits;
        line = '';
        lits = [];
        handle(cmd, L);
      }
    });

    const store = (cmd, data) => {
      const name = /APPEND ("(?:[^"\\]|\\.)*"|\S+)/.exec(cmd)?.[1].replace(/^"|"$/g, '');
      const box = boxes[name];
      if (!box) return null;
      const uid = Math.max(0, ...box.messages.map(x => x.uid)) + 1;
      box.messages.push({ uid, internalDate: Date.now(), msg: { raw: Buffer.from(data) }, flags: ['\\Draft'] });
      return { uid, box };
    };

    function handle(cmd, L) {
      log.push(cmd);
      const sp = cmd.indexOf(' '), tag = cmd.slice(0, sp), c = cmd.slice(sp + 1);
      const ok = (text = 'hotovo') => send([`${tag} OK ${text}\r\n`]);
      if (o.handle) { const r = o.handle(c, L, tag); if (r === false) { s.destroy(); return; } if (r) { send(r.map(x => (typeof x === 'string' ? x.replaceAll('TAG', tag) : x))); return; } }
      if (/^CAPABILITY$/i.test(c)) return send([`* CAPABILITY ${o.caps}\r\n`]), ok();
      if (/^AUTHENTICATE PLAIN \S+$/.test(c) || /^LOGIN /.test(c)) {
        let u, p;
        if (/^AUTHENTICATE/.test(c)) [, u, p] = Buffer.from(c.split(' ')[2], 'base64').toString('utf8').split('\0');
        else { const t = c.slice(6); const parts = []; let rest = t, li = 0; while (rest) { const mm = /^"((?:[^"\\]|\\.)*)"\s?|^\{\d+\}\s?/.exec(rest); if (!mm) break; parts.push(mm[1] !== undefined ? mm[1].replace(/\\(.)/g, '$1') : L[li++].toString('utf8')); rest = rest.slice(mm[0].length); } [u, p] = parts; }
        if (o.failAuth || u !== o.user || p !== o.pass) return send([...(o.alert ? ['* NO [ALERT] Prihlaseni z noveho zarizeni\r\n'] : []), `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`]);
        authed = true;
        return ok('vitejte');
      }
      if (!authed && !/^LOGOUT/.test(c) && !/^ID /.test(c)) return send([`${tag} BAD nejdriv prihlaseni\r\n`]);
      if (/^ID /.test(c)) return send(['* ID ("name" "Testovaci")\r\n']), ok();
      if (/^X?LIST "" "\*"$/.test(c)) {
        const out = Object.entries(boxes).map(([name, b]) => `* ${c.startsWith('X') ? 'XLIST' : 'LIST'} (${(b.flags ?? ['\\HasNoChildren']).join(' ')}) "/" ${q(name)}\r\n`);
        if (o.gmail) out.push('* LIST (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n');
        return send(out), ok();
      }
      let m;
      if ((m = /^EXAMINE "((?:[^"\\]|\\.)*)"$/.exec(c))) {
        const b = boxes[m[1]];
        if (!b) return send([`${tag} NO neni\r\n`]);
        selected = b;
        const next = Math.max(0, ...b.messages.map(x => x.uid)) + 1;
        return send([`* ${b.messages.length} EXISTS\r\n* OK [UIDVALIDITY ${b.uidvalidity}] ok\r\n* OK [UIDNEXT ${next}] ok\r\n`]), ok(o.readWrite ? '[READ-WRITE] ok' : '[READ-ONLY] ok');
      }
      if ((m = /^UID SEARCH (.+)$/.exec(c))) {
        const b = selected;
        if (!b) return send([`${tag} BAD nic neni otevrene\r\n`]);
        const crit = m[1];
        let res = [];
        if ((m = /^SINCE (\d+)-(\w{3})-(\d{4})$/.exec(crit))) { const t = Date.UTC(+m[3], MON.indexOf(m[2]), +m[1]); res = b.messages.filter(x => x.internalDate >= t).map(x => x.uid); }
        else if ((m = /^UID (\d+):\*$/.exec(crit))) { res = b.messages.filter(x => x.uid >= +m[1]).map(x => x.uid); const last = b.messages.at(-1); if (last && !res.includes(last.uid)) res.push(last.uid); }
        else if ((m = /^HEADER X-Moje-Koncept "([\w-]+)"$/.exec(crit))) res = b.messages.filter(x => x.msg.raw.toString('latin1').includes(`X-Moje-Koncept: ${m[1]}`)).map(x => x.uid);
        else if (crit === 'ALL') res = b.messages.map(x => x.uid);
        return send([`* SEARCH${res.length ? ' ' + res.join(' ') : ''}\r\n`]), ok();
      }
      if ((m = /^UID FETCH ([\d:,*]+) \((.+)\)$/.exec(c))) {
        const b = selected;
        const want = new Set();
        for (const part of m[1].split(',')) { const [a, z] = part.split(':'); const lo = +a, hi = z === '*' ? Infinity : z ? +z : lo; for (const x of b.messages) if (x.uid >= lo && x.uid <= hi) want.add(x.uid); }
        const items = m[2];
        const out = [];
        let seq = 0;
        for (const x of b.messages) {
          seq++;
          if (!want.has(x.uid)) continue;
          const raw = x.msg.raw;
          const attrs = [`UID ${x.uid}`];
          if (/INTERNALDATE/.test(items)) attrs.push(`INTERNALDATE "${imapDate(x.internalDate)}"`);
          if (/RFC822\.SIZE/.test(items)) attrs.push(`RFC822.SIZE ${raw.length}`);
          if (/X-GM-THRID/.test(items)) attrs.push(`X-GM-THRID ${x.thrid ?? '1278455344230334865'}`);
          if (/BODYSTRUCTURE/.test(items)) attrs.push(`BODYSTRUCTURE ${x.msg.parts ? structure(x.msg) : '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" 10 1 NIL NIL NIL)'}`);
          const lit = [];
          for (const it of items.matchAll(/BODY\.PEEK\[([^\]]*)\](?:<(\d+)\.(\d+)>)?/g)) {
            const sec = it[1];
            let data;
            if (sec === '') data = raw;
            else if (sec === 'HEADER') data = x.msg.header ?? raw.subarray(0, raw.indexOf('\r\n\r\n') + 4);
            else if (sec === 'TEXT') data = raw.subarray(raw.indexOf('\r\n\r\n') + 4);
            else if (/\.MIME$/.test(sec)) data = x.msg.parts?.find(p => p.path === sec.slice(0, -5))?.mime;
            else data = x.msg.parts?.find(p => p.path === sec)?.body;
            if (!data) continue;
            if (it[2] !== undefined) data = data.subarray(+it[2], +it[2] + +it[3]);
            lit.push([`BODY[${sec}]${it[2] !== undefined ? `<${it[2]}>` : ''}`, data]);
          }
          out.push(`* ${seq} FETCH (${attrs.join(' ')}`);
          for (const [k, data] of lit) out.push(` ${k} {${data.length}}\r\n`, data);
          out.push(')\r\n');
        }
        if (o.unsolicited) out.unshift('* 9 FETCH (FLAGS (\\Seen))\r\n* 4 EXISTS\r\n');
        return send(out), ok();
      }
      if (/^APPEND /.test(c)) {
        const r = store(c, L[0] ?? Buffer.alloc(0));
        if (!r) return send([`${tag} NO [TRYCREATE] neni\r\n`]);
        // uloží a spadne dřív, než odpoví: pro klienta nejasný výsledek
        if (o.dropAfterAppend) { o.dropAfterAppend = false; s.destroy(); return; }
        return send([`* ${r.box.messages.length} EXISTS\r\n`]), ok(`[APPENDUID ${r.box.uidvalidity} ${r.uid}] ulozeno`);
      }
      if (/^LOGOUT$/.test(c)) { send(['* BYE nashledanou\r\n', `${tag} OK konec\r\n`]); s.end(); return; }
      send([`${tag} BAD neznamy prikaz\r\n`]);
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port, log, boxes,
    connect: () => net.connect(port, '127.0.0.1'),
    close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

/** Schránka se zprávami ve tvaru, kterému server rozumí. */
export function box(uidvalidity, messages, flags) {
  return { uidvalidity, flags, messages: messages.map((m, i) => ({ uid: m.uid ?? i + 1, internalDate: m.internalDate ?? Date.parse('2026-12-20T08:00:00Z'), msg: m.msg ?? m, thrid: m.thrid })) };
}
