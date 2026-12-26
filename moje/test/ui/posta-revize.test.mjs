// Regresní testy nálezů revize stránky Pošta v bezhlavém Edge: rozepsaná odpověď se při čekání na AI samočinně
// nepřekreslí (a odchod ze stránky ji hlídá), dlouhé adresy bez mezer nerozšíří stránku na 360 px, výzva k cestě
// z výsledku AI ve skutečném tvaru (seznam položek), oznámení z datové schránky od neověřeného odesílatele.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import { createPosta } from '../../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { startImapServer, mailMessage, box } from '../fixtures/mail/imap-server.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const USER = 'jan.priklad.s.velmi.dlouhou.adresou.bez.mezer@example.com', MAILPASS = 'heslo-pro-aplikace-42';
const HOST = 'imap.velmi-dlouhy-nazev-serveru-poskytovatele-posty.example.com';
const LONG_URL = `https://www.example.org/${'cesta/'.repeat(40)}?token=${'x'.repeat(120)}`;
const ago = h => Date.now() - h * 3600_000;

let a, b, p, srv;
const terms = [];

before(async () => {
  if (skip) return;
  const html = `<p>Dobrý den, podrobnosti najdete na webu.</p><p><a href="${LONG_URL}">${LONG_URL}</a></p><p><a href="https://${'sub.'.repeat(30)}example.org/">odkaz</a></p>`;
  const long = Buffer.from(`From: "Odesílatel" <${'odesilatel.s.dlouhou.adresou.'.repeat(4)}x@example.org>\r\nTo: ${USER}\r\nSubject: Dlouhý odkaz\r\nMessage-ID: <l1@example.org>\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n`);
  const isds = Buffer.from(`Authentication-Results: mx.seznam.example; dmarc=fail header.from=datovka.gov.cz\r\nFrom: ISDS <notifikace@datovka.gov.cz>\r\nTo: ${USER}\r\nSubject: Nova zprava v datove schrance\r\nMessage-ID: <isds@evil.test>\r\nContent-Type: text/plain\r\n\r\nDo datove schranky byla dodana zprava.\r\n`);
  srv = await startImapServer({
    user: USER, pass: MAILPASS,
    boxes: {
      INBOX: box(21, [
        { uid: 1, internalDate: ago(2), msg: mailMessage({ from: 'Jana Příkladová <jana@example.org>', subject: 'Schůzka v úterý', text: 'Dobrý den,\nhodí se vám úterý v 10:00?\n\nJana', messageId: '<u1@example.org>' }) },
        { uid: 2, internalDate: ago(2), msg: { raw: long } },
        { uid: 3, internalDate: ago(2), msg: mailMessage({ from: 'Aerolinie <info@let.example>', subject: 'Potvrzení letu', text: 'Let OK 123 z Prahy do Londýna 1. 3. 2027 v 10:00.', messageId: '<t1@let.example>' }) },
        { uid: 4, internalDate: ago(2), msg: { raw: isds } },
      ]),
      Koncepty: box(23, [], ['\\HasNoChildren', '\\Drafts']),
    },
  });
  const stub = {
    name: 'nahrady',
    init(ctx) {
      ctx.api.ai = { enabled: () => true, triage: async () => {}, replies: async () => {} };
      ctx.api.terminy = { upsert: async o => { terms.push(o); return { id: 't1' }; }, remove: async () => {} };
    },
  };
  a = await startApp({ modules: [stub, createPosta({ connect: () => srv.connect(), timeout: 4000 })] });
  const r = await fetch(`http://127.0.0.1:${a.port}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(r.status, 200);
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 10_000);
  const token = await p.ev(`sessionStorage.getItem('moje.token')`);
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  // připojení schránky IMAP chce potvrzení heslem (B4-INT-2)
  assert.equal((await fetch(`http://127.0.0.1:${a.port}/api/potvrdit`, { method: 'POST', headers: H, body: JSON.stringify({ password: PASSWORD }) })).status, 200);
  const add = await fetch(`http://127.0.0.1:${a.port}/api/posta/zdroje`, { method: 'POST', headers: H, body: JSON.stringify({ kind: 'imap', address: USER, host: HOST, password: MAILPASS }) });
  assert.equal(add.status, 200);
  // navazující kroky po uložení (AI ve stavu „ceka“) musí doběhnout, jinak by přepsaly záznamy upravené v testech
  await until(() => { const l = a.app.ctx.col('mails').list(); return l.length === 4 && l.every(r => r.ai?.status === 'ceka'); }, 10_000, 'načtená pošta');
});
after(async () => { await b?.stop(); await a?.stop(); await srv?.close(); });

const mail = subject => a.app.ctx.col('mails').list(r => r.subject === subject)[0];
const go = async (hash, ready = '#main .page-b > *') => {
  await p.ev(`location.hash='${hash}'`);
  await until(() => p.ev(`!!document.querySelector(${JSON.stringify(ready)}) && !document.querySelector('#main .page-b > .loading')`), 10_000, hash);
  await sleep(150);
};
const OWN = `[...document.querySelectorAll('#posta-odpoved textarea')].find(t=>/Vlastní odpověď/.test(t.getAttribute('aria-label')||''))`;

test('čekání na AI: bez rozepsaného textu se detail po dokončení obnoví sám, rozepsanou odpověď nepřekreslí', { skip, timeout: 90_000 }, async () => {
  const m = mail('Schůzka v úterý');
  await a.app.ctx.col('mails').patch(m.id, { ai: { status: 'ceka' } });
  await go(`#/posta/k-vyrizeni/${m.id}`, '#posta-odpoved');
  assert.match(await p.text('#main'), /AI počítač zprávu třídí/);
  // 1) nic rozepsaného: po dokončení třídění se stránka obnoví sama (needsReply false: návrhy odpovědí se nezačnou)
  await a.app.ctx.col('mails').patch(m.id, { ai: { status: 'hotovo', category: 'odpovedet', priority: 2, summary: 'Jana se ptá na úterní schůzku.', action: 'Odpovědět Janě', needsReply: false } });
  await until(() => p.ev(`document.querySelector('#main').textContent.includes('Jana se ptá na úterní schůzku')`), 20_000, 'samočinné obnovení');

  // 2) rozepsaná vlastní odpověď: jádro ji hlídá a samočinné obnovení ji nesmaže
  await a.app.ctx.col('mails').patch(m.id, { ai: { status: 'ceka' } });
  await p.ev(`location.hash='#/posta/vse'`);
  await go(`#/posta/k-vyrizeni/${m.id}`, '#posta-odpoved');
  const draft = 'Dobrý den, úterý mi vyhovuje, jen potvrdím místo.';
  await p.ev(`(()=>{const t=${OWN};t.focus();t.value=${JSON.stringify(draft)};t.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  assert.equal(await p.ev(`[...document.querySelectorAll('form.form, [data-unsaved]')].some(f => (f.tagName === 'FORM' ? f.dirty : true))`), true, 'rozepsaný text hlídá jádro');
  await sleep(16_500);
  assert.equal(await p.ev(`${OWN}?.value ?? null`), draft, 'po 16,5 s s AI ve stavu „ceka“ text zůstal');
  await a.app.ctx.col('mails').patch(m.id, { ai: { status: 'hotovo', category: 'odpovedet', priority: 2, summary: 'Druhé shrnutí.', needsReply: false } });
  await until(() => p.ev(`document.querySelector('#main').textContent.includes('Shrnutí a návrhy odpovědí jsou hotové')`), 20_000, 'výzva k obnovení');
  assert.equal(await p.ev(`${OWN}?.value ?? null`), draft, 'po dokončení AI text zůstal, jen se nabídne obnovení');
  // ruční obnovení se nejdřív zeptá
  await p.clickText('Obnovit', '#main');
  await p.wait('.modal');
  assert.match(await p.text('.modal'), /Zahodit rozepsané/);
  await p.clickText('Zpět k úpravám', '.modal');
  await p.gone('.modal');
  assert.equal(await p.ev(`${OWN}?.value ?? null`), draft);
  // úklid: text pryč, ať další přechod neblokuje dotaz
  await p.ev(`(()=>{const t=${OWN};t.value='';t.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
  assert.deepEqual(p.errors, []);
});

test('360 px: dlouhý odkaz, adresa schránky a název serveru bez mezer stránku do strany nerozšíří', { skip, timeout: 60_000 }, async () => {
  const m = mail('Dlouhý odkaz');
  const bad = [], small = [];
  await p.size(360, 740);
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  try {
    for (const [hs, ready] of [[`#/posta/vse/${m.id}`, '#posta-zprava'], ['#/nastaveni/posta', '#main .set-body > *']]) {
      await go(hs, ready);
      const w = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (w.doc > 0 || w.main > 0) bad.push(`${hs} ${JSON.stringify(w)}`);
      // zalomení řeší CSS jádra (overflow-wrap: anywhere), ne vložené prvky <wbr>
      if (await p.ev(`document.querySelectorAll('#main wbr').length`)) bad.push(`${hs} <wbr>`);
      for (const s of await p.ev(SMALL_TARGETS)) small.push(`${hs}: ${s}`);
    }
  } finally {
    await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
    await p.size(1440, 900);
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
  // celý cíl odkazu zůstává v odkazu, text se jen zkrátí
  await go(`#/posta/vse/${m.id}`, '#posta-zprava');
  assert.equal(await p.ev(`[...document.querySelectorAll('#main a.ext')].some(x => x.href === ${JSON.stringify(LONG_URL)})`), true);
});

test('výsledek AI s cestou jako seznamem položek: výzva, že do Cest se nic nepřidalo', { skip }, async () => {
  const m = mail('Potvrzení letu');
  const trip = [{ kind: 'let', title: 'Let OK 123', provider: null, code: null, start: '2027-03-01T10:00', end: null, from: 'Praha', to: 'Londýn', ai: true, unsure: [] }];
  await a.app.ctx.col('mails').patch(m.id, { ai: { status: 'hotovo', model: 'test', at: new Date().toISOString(), unsure: [], category: 'informace', priority: 3, summary: 'Potvrzení letu.', action: null, deadline: null, needsReply: false, invoice: null, trip, aiInstruction: false } });
  await go(`#/posta/vse/${m.id}`, '#posta-zprava');
  const t = await p.text('#main');
  assert.match(t, /AI v této zprávě našla údaje o cestě \(1\s+položka\)/);
  assert.match(t, /Cesty teď nejsou k dispozici/);
});

test('oznámení z datové schránky od neověřeného odesílatele: výzva k ověření, termín jen na kliknutí', { skip }, async () => {
  const m = mail('Nova zprava v datove schrance');
  assert.equal(terms.length, 0, 'termín se nepřidal sám');
  await go(`#/posta/vse/${m.id}`, '#posta-zprava');
  const t = await p.text('#main');
  assert.match(t, /Ověřte oznámení z datové schránky/);
  assert.match(t, /ne přes odkaz v tomto e-mailu/);
  await p.clickText('Přidat termín fikce', '#main');
  await until(() => terms.length === 1, 5000, 'termín po kliknutí');
  await p.waitText('#main', 'Datová schránka hlásí novou zprávu', 8000);
  // termín založený v době, kdy se serveru ještě důvěřovalo: text to řekne a potvrzení nic nepřidává dvakrát
  const rec = a.app.ctx.col('mails').get(m.id), open = async () => { await go('#/posta/vse'); await go(`#/posta/vse/${m.id}`, '#posta-zprava'); return p.text('#main'); };
  await a.app.ctx.col('mails').patch(m.id, { datovka: { ...rec.datovka, verified: true } });
  const u = await open();
  assert.match(u, /Termín fikce k němu vznikl už dřív\./);
  assert.doesNotMatch(u, /termín se nepřidal|se termín nepřidal|Přidat termín fikce/);
  await a.app.ctx.col('mails').patch(m.id, { state: 'vyrizena' });
  assert.doesNotMatch(await open(), /Oznámení je pravé|Přidat termín fikce/, 'u vyřízené zprávy se termín nenabízí');
  await a.app.ctx.col('mails').patch(m.id, { state: 'nova' });
  await open();
  await p.clickText('Oznámení je pravé', '#main');
  await p.waitText('#main', 'Datová schránka hlásí novou zprávu', 8000);
  assert.equal(a.app.ctx.col('mails').get(m.id).datovka.verified, false, 'potvrdil uživatel');
  assert.equal(new Set(terms.map(x => x.sourceKey)).size, 1, 'pořád jeden a tentýž termín');
  assert.deepEqual(p.errors, []);
});
