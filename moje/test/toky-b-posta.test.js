// Tok 7 (toky): e-mail přes IMAP → AI třídění → až 3 návrhy odpovědi (ai.replies) → uživatel si návrh nanejvýš uloží
// jako koncept do vlastní schránky; nic se neodešle. „Kdo čeká na odpověď“ (moje i cizí vlákna) v Poště i v Dnes.
// Druhý test hledá v kódu serveru i rozhraní cestu k odeslání e-mailu (SMTP, Gmail send) nebo k platbě.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { flowApp, until, assertNoLeak } from './fixtures/toky-a.mjs';
import { taskOf } from './fixtures/ai/moduly.mjs';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';
import { SCOPES } from '../../finterm-terminal/hooks/moje/lib/mod/google.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, '..', '..', 'finterm-terminal', 'hooks', 'moje');
const USER = 'jan.priklad@example.com', PASS = 'heslo-pro-aplikace-77';
const TRIAGE = {
  category: 'odpovedet', priority: 2, summary: 'Jana se ptá, zda se hodí čtvrtek 7. 1. v 10:00.', action: 'Odpovědět na termín schůzky',
  deadline: null, needsReply: true, invoice: null, trip: [], aiInstruction: false,
};
const reply = n => ({ title: `Návrh ${n}`, text: n === 1 ? 'Dobrý den, čtvrtek 7. 1. v 10:00 mi vyhovuje.' : `Dobrý den, děkuji za zprávu, ozvu se (${n}).` });

test('tok 7: e-mail → AI → nejvýš 3 návrhy odpovědi, nic se neodešle; koncept jen na pokyn; kdo čeká na odpověď (toky)', async t => {
  const at = d => Date.parse(`2026-12-${d}T08:00:00Z`);
  const imap = await startImapServer({
    user: USER, pass: PASS,
    boxes: {
      INBOX: box(51, [{ uid: 1, internalDate: at(16), msg: mailMessage({ from: 'Jana Nováková <jana@example.org>', to: `Jan Příklad <${USER}>`, subject: 'Schůzka kvůli rekonstrukci', text: 'Dobrý den, hodí se vám čtvrtek 7. 1. v 10:00?\nJana', messageId: '<s1@example.org>', date: at(16) }) }]),
      'Odeslan&AOE-': box(52, [{ uid: 1, internalDate: at(14), msg: mailMessage({ from: `Jan Příklad <${USER}>`, to: 'Karel <karel@example.org>', subject: 'Dotaz na nabídku', text: 'Máte zájem o nabídku?', messageId: '<o1@example.com>', date: at(14) }) }], ['\\HasNoChildren', '\\Sent']),
      Koncepty: box(53, [], ['\\HasNoChildren', '\\Drafts']),
    },
  });
  t.after(() => imap.close());
  const asked = [];
  const env = await flowApp(t, {
    imap,
    worker: {
      llm: async input => {
        const task = taskOf(input);
        asked.push(task);
        if (task === 'triage') return JSON.stringify(TRIAGE);
        assert.equal(task, 'replies');
        // první odpověď má 4 návrhy (víc, než smí); server ji odmítne a nechá AI odpovědět znovu
        const n = asked.filter(x => x === 'replies').length === 1 ? 4 : 3;
        return JSON.stringify({ items: Array.from({ length: n }, (_, i) => reply(i + 1)) });
      },
    },
  });
  const { a, ctx } = env;

  // 1) IMAP → Pošta → AI třídění
  await a.sudo(); assert.equal((await a.post('/api/posta/zdroje', { kind: 'imap', address: USER, host: 'imap.example.com', password: PASS })).status, 200);
  await a.post('/api/posta/nacist');
  const mail = await until(async () => (await a.get('/api/posta/zpravy')).json.items.find(m => m.subject === 'Schůzka kvůli rekonstrukci'), 'e-mail z IMAP');
  await until(() => ctx.col('mails').get(mail.id).ai?.status === 'hotovo', 'AI třídění');
  assert.equal(ctx.col('mails').get(mail.id).ai.needsReply, true);

  // 2) návrhy odpovědi: nejvýš 3, jen uložené u e-mailu
  const req = await a.post(`/api/posta/zpravy/${mail.id}/navrhy`, {});
  assert.equal(req.status, 200, req.text);
  assert.equal(req.json.status, 'ceka');
  const done = await until(() => { const r = ctx.col('mails').get(mail.id).replies; return r?.status === 'hotovo' || r?.status === 'chyba' ? r : null; }, 'návrhy odpovědi');
  assert.equal(done.status, 'hotovo', done.error ?? '');
  assert.equal(done.items.length, 3, 'nejvýš 3 návrhy');
  assert.equal(done.items[0].text, reply(1).text);
  assert.ok(asked.filter(x => x === 'replies').length >= 2, 'odpověď se 4 návrhy server nepřijal');
  const detail = (await a.get(`/api/posta/zpravy/${mail.id}`)).json;
  assert.equal(detail.replies.items.length, 3);

  // nic se neodeslalo: do schránky žádný zápis, žádná síť kromě falešného IMAP, Sent beze změny
  assert.ok(!imap.log.some(l => /\b(APPEND|STORE|COPY|MOVE|EXPUNGE|SELECT)\b/.test(l)), imap.log.filter(l => /APPEND|STORE|COPY|MOVE|EXPUNGE|SELECT/.test(l)).join(' | '));
  assert.deepEqual(a.fetch.calls.filter(c => !c.url.startsWith('https://ntfy.example.test/')).map(c => c.url), [], 'žádný síťový požadavek mimo upozornění');
  assert.equal(imap.boxes['Odeslan&AOE-'].messages.length, 1);
  assert.equal(imap.boxes.Koncepty.messages.length, 0);

  // 3) koncept jen na výslovný pokyn: jediný zápis je APPEND do Konceptů s příznakem \Draft
  const draft = await a.post(`/api/posta/zpravy/${mail.id}/koncept`, { text: done.items[0].text });
  assert.equal(draft.status, 200, draft.text);
  assert.equal(draft.json.folder, 'Koncepty');
  const writes = imap.log.filter(l => /\b(APPEND|STORE|COPY|MOVE|EXPUNGE|SELECT)\b/.test(l));
  assert.equal(writes.length, 1, writes.join(' | '));
  assert.match(writes[0], /^A\d+ APPEND "Koncepty" \(\\Draft\) \{\d+\}$/);
  assert.equal(imap.boxes.Koncepty.messages.length, 1);
  assert.equal(imap.boxes['Odeslan&AOE-'].messages.length, 1, 'odeslaná pošta beze změny');
  // Gmail: ani modul se spojením na Google nesmí poslat zprávu (jen čtení)
  await assert.rejects(ctx.api.google.request('mail', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', body: {} }), e => e.code === 'METHOD');
  await assert.rejects(ctx.api.google.request('mail', 'https://gmail.googleapis.com/gmail/v1/users/me/drafts/send', { method: 'POST', body: {} }), e => e.code === 'METHOD');

  // 4) kdo čeká na odpověď: Jana (přes 3 dny bez odpovědi) a moje otázka Karlovi (přes 5 dní)
  const w = (await a.get('/api/posta/ceka')).json;
  assert.deepEqual(w.theirs.map(x => x.subject), ['Schůzka kvůli rekonstrukci']);
  assert.deepEqual(w.mine.map(x => x.subject), ['Dotaz na nabídku']);
  const dnes = (await a.get('/api/dnes')).json.items;
  assert.ok(dnes.some(i => i.id === `posta-ceka:${mail.id}` && i.title === 'Čeká na vaši odpověď: Schůzka kvůli rekonstrukci'));
  // vyřízeno a „Neodpovídat“ položky ze seznamu odeberou
  assert.equal((await a.post(`/api/posta/zpravy/${mail.id}/stav`, { state: 'vyrizena' })).status, 200);
  assert.equal((await a.post(`/api/posta/zpravy/${w.mine[0].id}/neodpovidat`, { hide: true })).status, 200);
  assert.deepEqual((await a.get('/api/posta/ceka')).json, { theirs: [], mine: [], theirsTotal: 0, mineTotal: 0 });

  // heslo ke schránce nikde v odpovědích, logu, auditu ani upozorněních (v ops je jen ve zdroji kvůli načítání na pozadí)
  assert.ok(!JSON.stringify((await a.get('/api/posta/zdroje')).json).includes(PASS));
  await assertNoLeak(assert, env, [PASS], { allowOps: ['mailSources'] });
});

/** Všechny soubory .js a .mjs pod složkou. */
function sources(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') out.push(...sources(p)); } else if (/\.(m?js)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('tok 7: v kódu není cesta k odeslání e-mailu ani k platbě (toky)', () => {
  const files = sources(APP);
  assert.ok(files.length > 50, 'test našel zdrojové soubory');
  const rel = f => path.relative(APP, f).split(path.sep).join('/');
  // síťové moduly smí importovat jen jádro (server, ctx.fetch) a klient IMAP; notify.js jen isIP
  const NET = /\bfrom\s+['"](?:node:)?(net|tls|http|https|http2|dgram|dns|child_process)['"]|\bimport\(\s*['"](?:node:)?(net|tls|http|https|http2|dgram|dns|child_process)['"]|require\(\s*['"](?:node:)?(net|tls|http|https|http2|dgram|dns|child_process)['"]/g;
  const ALLOWED = { 'lib/fetch.js': ['http', 'https', 'net'], 'lib/http.js': ['http', 'net'], 'lib/mail/imap.js': ['tls', 'net'], 'lib/notify.js': ['net'] };
  const found = {};
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(NET)) (found[rel(f)] ??= new Set()).add(m[1] ?? m[2] ?? m[3]);
  }
  for (const [file, mods] of Object.entries(found)) {
    for (const m of mods) assert.ok(ALLOWED[file]?.includes(m), `${file} importuje síťový modul ${m}`);
  }
  assert.match(fs.readFileSync(path.join(APP, 'lib', 'notify.js'), 'utf8'), /import \{ isIP \} from 'node:net';/, 'notify.js z node:net bere jen isIP');
  // žádné odesílání pošty (SMTP, Gmail send/compose) ani zadávání plateb (PISP, payments API)
  const SEND = /smtp|nodemailer|sendmail|messages\/send|drafts\/send|gmail\.(?:send|compose|modify|insert)|\bpisp\b|payment[-_ ]?initiation|\/payments?\b/i;
  const hits = files.filter(f => SEND.test(fs.readFileSync(f, 'utf8'))).map(rel);
  assert.deepEqual(hits, [], 'kód s odesíláním pošty nebo platbou');
  // Google jen ke čtení
  for (const [service, scopes] of Object.entries(SCOPES)) {
    for (const s of scopes) assert.match(s, /\.readonly$/, `${service}: oprávnění ${s} není jen ke čtení`);
  }
  // IMAP klient: jediný zapisující příkaz je APPEND (koncept); STORE, COPY, MOVE, EXPUNGE ani SELECT nesmí odejít
  const imapSrc = fs.readFileSync(path.join(APP, 'lib', 'mail', 'imap.js'), 'utf8');
  const allowed = /const ALLOWED = \/\^\(\?:([^)]*)\)/.exec(imapSrc)?.[1].split('|') ?? [];
  assert.deepEqual(allowed, ['CAPABILITY', 'AUTHENTICATE PLAIN', 'LOGIN', 'ID', 'LIST', 'XLIST', 'EXAMINE', 'UID SEARCH', 'UID FETCH', 'APPEND', 'LOGOUT']);
});
