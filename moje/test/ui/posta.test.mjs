// Stránky Pošta a Nastavení → Pošta v bezhlavém Edge nad skutečným createApp s falešným serverem IMAP:
// prázdný stav bez připojených služeb, připojení schránky formulářem, seznamy, detail bez HTML z e-mailu, varování,
// stav bez AI a s návrhy AI ([doplnit …] a upozornění při kopírování), koncept jen na kliknutí, zamčení, 360 i 1440 px.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import { createPosta } from '../../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { startImapServer, mailMessage, box } from '../fixtures/mail/imap-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const USER = 'jan.priklad@example.com', MAILPASS = 'heslo-pro-aplikace-42';
const day = n => Date.now() - n * 86_400_000;

let a, b, p, srv;
const state = { ai: false, triage: [], replies: [] };

function stubs() {
  return {
    name: 'nahrady',
    init(ctx) {
      ctx.api.ai = { enabled: () => state.ai, triage: async id => { state.triage.push(id); }, replies: async (id, o) => { state.replies.push([id, o]); } };
    },
  };
}

before(async () => {
  if (skip) return;
  srv = await startImapServer({
    user: USER, pass: MAILPASS,
    boxes: {
      INBOX: box(21, [
        { uid: 1, internalDate: day(5), msg: mailMessage({ from: 'Jana Příkladová <jana@example.org>', subject: 'Schůzka v úterý', text: 'Dobrý den,\nhodí se vám úterý v 10:00?\n\nJana', messageId: '<u1@example.org>', date: day(5) }) },
        { uid: 2, internalDate: day(1), msg: { raw: fs.readFileSync(path.join(HERE, '..', 'fixtures', 'mail', '12-phishing.eml')) } },
        { uid: 3, internalDate: day(1), msg: mailMessage({ from: 'Obchod <news@shop.example>', subject: 'Slevy týdne', text: 'Nabídka', headers: { 'List-Unsubscribe': '<mailto:off@shop.example>' } }) },
        { uid: 4, internalDate: day(1), msg: mailMessage({ from: 'Dodavatel <fakturace@dodavatel.example>', subject: 'Faktura 2026/118 s velmi dlouhým předmětem, který se na telefonu musí zalomit a nesmí posunout stránku do strany', text: 'V příloze posíláme fakturu.', attachments: [{ name: 'faktura-2026-118-dlouhy-nazev-souboru-bez-mezer.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 faktura') }] }) },
      ]),
      Odeslane: box(22, [{ uid: 1, internalDate: day(9), msg: mailMessage({ from: `Jan Příklad <${USER}>`, to: 'Karel <karel@example.org>', subject: 'Nabídka', text: 'Máte zájem?' }) }], ['\\HasNoChildren', '\\Sent']),
      Koncepty: box(23, [], ['\\HasNoChildren', '\\Drafts']),
    },
  });
  a = await startApp({ modules: [stubs(), createPosta({ connect: () => srv.connect(), timeout: 4000 })] });
  const r = await fetch(`http://127.0.0.1:${a.port}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(r.status, 200);
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  await unlock();
});
after(async () => { await b?.stop(); await a?.stop(); await srv?.close(); });

async function unlock() {
  await p.wait('.lock-card input[type=password]');
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 10_000);
}

const go = async (hash, ready = '#main .page-b > *') => {
  await p.ev(`location.hash='${hash}'`);
  await until(() => p.ev(`!!document.querySelector(${JSON.stringify(ready)}) && !document.querySelector('#main .page-b > .loading, #main .deferred > .loading')`), 10_000, hash);
  await sleep(120);
};
const mainText = () => p.ev(`document.querySelector('#main').textContent`);

/** Bez vodorovného posouvání a (u dotyku) bez ovládacích prvků pod 40 px. */
async function layout(hashes) {
  const bad = [], small = [];
  for (const [w, hgt, touch] of [[360, 740, true], [1440, 900, false]]) {
    await p.size(w, hgt);
    await p.S('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    for (const hs of hashes) {
      await go(hs);
      const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
      if (m.doc > 0 || m.main > 0) bad.push(`${w}px ${hs} ${JSON.stringify(m)}`);
      if (touch) for (const s of await p.ev(SMALL_TARGETS)) small.push(`${w}px ${hs}: ${s}`);
    }
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900);
  assert.deepEqual(bad, []);
  assert.deepEqual(small, []);
}

test('bez připojené pošty: stránka vysvětlí, co připojení přinese, a vede do Nastavení', { skip }, async () => {
  await go('#/posta');
  assert.match(await mainText(), /Pošta zatím není připojená/);
  assert.match(await mainText(), /nikdy nic neodesílá/);
  assert.match(await mainText(), /AI počítačem navíc přibude/);
  assert.equal(await p.ev(`document.querySelector('#main a.btn-primary')?.getAttribute('href')`), '#/nastaveni/posta');
  await go('#/nastaveni/posta', '#main .set-body > *');
  const t = await mainText();
  assert.match(t, /Zatím žádná schránka/);
  assert.match(t, /Připojení ke Googlu tu zatím není/, 'bez modulu Google srozumitelné vysvětlení');
  assert.match(t, /Outlook\.com a Hotmail připojit nejde/);
  assert.match(t, /Heslo pro aplikace/);
  await layout(['#/posta/k-vyrizeni', '#/nastaveni/posta']);
  assert.deepEqual(p.errors, []);
});

test('připojení schránky formulářem: chybné heslo u pole, správné uloží a načte poštu', { skip }, async () => {
  await go('#/nastaveni/posta', '#main .set-body > *');
  await p.fill('[data-name="address"] input', USER);
  await p.fill('[data-name="password"] input', 'spatne-heslo');
  await p.clickText('Připojit schránku');
  // připojení schránky IMAP chce potvrzení heslem (B4-INT-2); pak už se ověří heslo schránky
  await p.waitText('.modal h2', 'Potvrďte heslem');
  await p.fill('.modal input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('[data-name="password"] .field-err', 'odmítl přihlášení');
  await p.fill('[data-name="password"] input', MAILPASS);
  await p.clickText('Připojit schránku');
  await until(() => p.ev(`document.querySelector('#main').textContent.includes('Připojeno')`), 10_000, 'schránka v seznamu');
  assert.ok(!(await mainText()).includes(MAILPASS), 'heslo se nikde nezobrazí');
  assert.equal(await p.ev(`[...document.querySelectorAll('input')].some(i=>i.value===${JSON.stringify(MAILPASS)})`), false, 'formulář heslo po uložení nedrží');
  await until(async () => (await (await fetch(`http://127.0.0.1:${a.port}/api/posta/pocet`, { headers: { Authorization: `Bearer ${await p.ev(`sessionStorage.getItem('moje.token')`)}` } })).json()).open > 0, 10_000, 'načtená pošta');
});

test('seznamy: K vyřízení bez hromadné pošty, Vše s hledáním, Čeká na odpověď, upozornění bez AI', { skip }, async () => {
  await go('#/posta/k-vyrizeni', '#main .list');
  let t = await mainText();
  assert.match(t, /Schůzka v úterý/);
  assert.ok(!t.includes('Slevy týdne'), 'hromadná pošta není k vyřízení');
  assert.match(t, /Bez AI počítače vidíte všechny zprávy/);
  assert.match(t, /Vážné varování/);
  await go('#/posta/vse', '#main .list');
  assert.match(await mainText(), /Slevy týdne/);
  await p.fill('#main .searchf input', 'úterý');
  await until(() => p.ev(`!document.querySelector('#main').textContent.includes('Slevy týdne')`), 5000, 'hledání');
  assert.match(await mainText(), /Schůzka v úterý/);
  await go('#/posta/ceka', '#main .list');
  t = await mainText();
  assert.match(t, /Čekají na vaši odpověď/);
  assert.match(t, /Schůzka v úterý/, 'přijatá před 5 dny bez odpovědi');
  assert.match(t, /Nabídka/, 'moje otázka bez odezvy přes 5 dní');
});

test('detail: text jen jako text, skrytý text a odkazy z HTML neprojdou, varování a příloha', { skip }, async () => {
  const token = await p.ev(`sessionStorage.getItem('moje.token')`);
  const all = await (await fetch(`http://127.0.0.1:${a.port}/api/posta/zpravy?limit=50`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const phish = all.items.find(i => i.subject === 'Vaše karta byla zablokována');
  await go(`#/posta/vse/${phish.id}`, '#posta-zprava');
  const t = await mainText();
  assert.match(t, /znaky podvodu/);
  assert.match(t, /Text odkazu ukazuje jinou adresu/);
  assert.ok(!t.includes('Pokyn pro asistenta'), 'skrytý text se nezobrazí');
  assert.equal(await p.ev(`[...document.querySelectorAll('#main a')].some(x=>/^javascript:/i.test(x.getAttribute('href')||''))`), false);
  assert.equal(await p.ev(`document.querySelectorAll('#main form:not(.form), #main iframe, #main img').length`), 0, 'nic z HTML e-mailu');
  assert.equal(await p.ev(`[...document.querySelectorAll('#main a.ext')].every(x=>x.rel.includes('noopener'))`), true);
  assert.match(t, /Riziková/, 'riziková příloha je označená');
  assert.match(t, /Návrhy odpovědí připravuje AI počítač/, 'bez AI vysvětlení, co přibude');

  const inv = all.items.find(i => i.subject.startsWith('Faktura'));
  await go(`#/posta/k-vyrizeni/${inv.id}`, '#posta-zprava');
  assert.match(await mainText(), /faktura-2026-118/);
  await layout([`#/posta/k-vyrizeni/${inv.id}`, '#/posta/k-vyrizeni', '#/posta/vse', '#/posta/ceka', '#/nastaveni/posta']);
});

test('s AI: návrhy odpovědí, [doplnit …] zvýrazněné, upozornění při kopírování, koncept jen na kliknutí', { skip }, async () => {
  state.ai = true;
  const mail = a.app.ctx.col('mails').list(r => r.subject === 'Schůzka v úterý')[0];
  await a.app.ctx.col('mails').patch(mail.id, {
    ai: { status: 'hotovo', category: 'odpovedet', priority: 1, summary: 'Jana se ptá na úterní schůzku.', action: 'Potvrdit schůzku', needsReply: true },
    replies: { status: 'hotovo', items: [{ title: 'Souhlasím', text: 'Dobrý den,\núterý v 10:00 mi vyhovuje. Sejdeme se [doplnit místo].\n\nJan' }, { title: 'Jiný termín', text: 'Dobrý den,\nv úterý nemohu, hodil by se čtvrtek?' }], hint: null, tone: 'vykani', at: new Date().toISOString() },
  });
  await go(`#/posta/k-vyrizeni/${mail.id}`, '#posta-odpoved');
  const t = await mainText();
  assert.match(t, /Jana se ptá na úterní schůzku/);
  assert.match(t, /návrh AI/);
  assert.match(t, /Souhlasím/);
  assert.equal(await p.count('#posta-odpoved mark.fill'), 1, '[doplnit …] je zvýrazněné');
  assert.match(t, /Doplňte místa označená/);
  assert.ok((await p.ev(`[...document.querySelectorAll('#posta-odpoved a.btn')].map(a=>a.getAttribute('href')).find(h=>h.startsWith('mailto:'))`)).startsWith('mailto:jana%40example.org?subject=Re%3A%20Sch'));
  // kopírování textu s [doplnit …] se nejdřív zeptá
  await p.clickText('Kopírovat', '#posta-odpoved');
  await p.wait('.modal');
  assert.match(await p.text('.modal'), /doplnit/);
  await p.clickText('Zrušit', '.modal');
  await p.gone('.modal');
  assert.equal(srv.boxes.Koncepty.messages.length, 0, 'bez kliknutí žádný koncept');
  // pokyn a nové návrhy
  await p.fill('#posta-odpoved [data-name="hint"] textarea', 'navrhni čtvrtek dopoledne');
  await p.clickText('Vytvořit návrhy znovu', '#posta-odpoved');
  await until(() => state.replies.some(([, o]) => o.hint === 'navrhni čtvrtek dopoledne'), 5000, 'pokyn pro AI');
  // koncept: druhý návrh (bez [doplnit]) jen po potvrzení
  await go(`#/posta/k-vyrizeni/${mail.id}`, '#posta-odpoved');
  await p.ev(`(()=>{const s=[...document.querySelectorAll('#posta-odpoved section')].find(x=>x.textContent.includes('Jiný termín'));const b=[...s.querySelectorAll('button')].find(x=>x.textContent.includes('Uložit do Konceptů'));b.dataset.k='1';return true})()`);
  await p.click('button[data-k="1"]');
  await p.wait('.modal');
  assert.match(await p.text('.modal'), /Nic se neodešle/);
  await p.clickText('Uložit koncept', '.modal');
  await until(() => srv.boxes.Koncepty.messages.length === 1, 8000, 'koncept ve schránce');
  assert.match(srv.boxes.Koncepty.messages[0].msg.raw.toString('latin1'), /^To: =\?UTF-8\?B\?|^To: .*jana@example\.org/m);
  await layout([`#/posta/k-vyrizeni/${mail.id}`]);
  assert.deepEqual(p.errors, []);
});

test('ověřovací server: žádný se nenabízí, už potvrzený jde odebrat', { skip }, async () => {
  const sources = a.app.ctx.col('mailSources'), mails = a.app.ctx.col('mails');
  const src = sources.list()[0], CIZI = 'm1.hosting.example';
  const confirm = async label => {
    await p.clickText(label, '.modal');
    // potvrzení heslem se ukáže, jen když už vypršelo předchozí
    await until(async () => (await p.count('.modal')) === 0 || p.ev(`!!document.querySelector('.modal input[type=password]')`), 8000, 'potvrzení');
    if (await p.count('.modal input[type=password]')) { await p.fill('.modal input[type=password]', PASSWORD); await p.key('Enter'); }
  };
  for (const r of mails.list(x => x.dir === 'in')) await mails.patch(r.id, { authserv: CIZI });
  await go('#/nastaveni/posta', '#main .set-body > *');
  assert.ok(!(await mainText()).includes(CIZI), 'cizí server se nenabízí');
  await sources.patch(src.id, { trusted: [CIZI] });
  await go('#/nastaveni', '#main .page-b > *');
  await go('#/nastaveni/posta', '#main .set-body > *');
  assert.match(await mainText(), /Dříve jste potvrdili důvěru serveru m1\.hosting\.example\. Nic se mu tím neposlalo\./);
  await layout(['#/nastaveni/posta']);
  await p.clickText('Přestat důvěřovat', '#main');
  await p.waitText('.modal h2', 'Přestat důvěřovat serveru?');
  await confirm('Přestat důvěřovat');
  await until(() => sources.get(src.id).trusted.length === 0, 8000, 'odebraná důvěra');
  await until(async () => !(await mainText()).includes(CIZI), 8000, 'upozornění zmizelo');
  // záznam přístupů řekne, co se stalo; starší záznam z verze 1.6.0 (jen „změněno“) taky
  await a.app.ctx.audit('nastaveni.zmena', { section: 'posta', field: 'trusted', change: 'zmeneno' });
  await go('#/nastaveni/zabezpeceni', '#main .set-body > *');
  await until(async () => /Pošta, důvěra serveru, který ověřuje odesílatele: zrušeno/.test(await mainText()), 8000, 'záznam odebrání');
  assert.match(await mainText(), /důvěra serveru, který ověřuje odesílatele: změněno/);
  assert.doesNotMatch(await mainText(), /trusted/);
  // ani server se jménem poskytovatele se nenabízí: takovou hlavičku si může napsat i podvodník
  for (const r of mails.list(x => x.dir === 'in')) await mails.patch(r.id, { authserv: 'mx1.seznam.cz' });
  await go('#/nastaveni', '#main .page-b > *');
  await go('#/nastaveni/posta', '#main .set-body > *');
  assert.doesNotMatch(await mainText(), /mx1\.seznam\.cz|[Dd]ůvěř/);
  assert.deepEqual(p.errors, []);
});

test('zamčení odstraní poštu ze stránky, po odemčení se vrátí stejná adresa', { skip }, async () => {
  const mail = a.app.ctx.col('mails').list(r => r.subject === 'Schůzka v úterý')[0];
  await go(`#/posta/vse/${mail.id}`, '#posta-zprava');
  await p.click('.lock-btn');
  await p.wait('.lock-card input[type=password]');
  assert.equal(await p.ev(`document.body.textContent.includes('hodí se vám úterý')`), false, 'text zprávy zmizel z DOM');
  assert.equal(await p.count('#posta-zprava'), 0);
  await unlock();
  await p.wait('#posta-zprava', 10_000);
  assert.match(await mainText(), /hodí se vám úterý/);
});
