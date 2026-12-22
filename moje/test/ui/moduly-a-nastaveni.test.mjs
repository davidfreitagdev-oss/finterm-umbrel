// Nastavení → Upozornění a Nastavení → Pošta v bezhlavém Edge: změna uloženého cíle upozornění (G2) a serveru nebo
// uživatele schránky (G4) chce heslo. Stránka to předem řekne, po 403 SUDO se jádro zeptá na heslo a uložení pak projde.
// Data jsou vymyšlená, server IMAP je falešný, nic se neodesílá.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep } from './lib.mjs';
import { startApp, login, PASSWORD } from './app.mjs';
import { createPosta } from '../../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import { startImapServer, mailMessage, box } from '../fixtures/mail/imap-server.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const USER = 'jan.priklad@example.com', MAILPASS = 'heslo-pro-aplikace-42';

let a, b, p, srv, api;

function stubs() {
  return { name: 'nahrady', init(ctx) { ctx.api.ai = { enabled: () => false, triage: async () => {}, replies: async () => {} }; } };
}

/** Samostatná relace pro přípravu dat přes API (se sudo), aby relace prohlížeče sudo neměla. */
async function apiSession() {
  const base = `http://127.0.0.1:${a.port}`;
  const r = await fetch(`${base}/api/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  const { token } = await r.json();
  const call = async (method, target, body) => {
    const res = await fetch(`${base}${target}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { call, sudo: () => call('POST', '/api/potvrdit', { password: PASSWORD }) };
}

before(async () => {
  if (skip) return;
  srv = await startImapServer({
    user: USER, pass: MAILPASS,
    boxes: { INBOX: box(31, [{ uid: 1, internalDate: Date.now() - 86_400_000, msg: mailMessage({ from: 'Jana Příkladová <jana@example.org>', subject: 'Pozdrav', text: 'Dobrý den.' }) }]) },
  });
  a = await startApp({ modules: [stubs(), createPosta({ connect: () => srv.connect(), timeout: 4000 })] });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
  await login(a, p, { hash: '#/dnes' });
  api = await apiSession();
});
after(async () => { await b?.stop(); await a?.stop(); await srv?.close(); });

const go = async (hash, ready = '#main .set-body > *') => {
  await p.ev(`location.hash='${hash}'`);
  await until(() => p.ev(`!!document.querySelector(${JSON.stringify(ready)}) && !document.querySelector('#main .loading')`), 10_000, hash);
  await sleep(120);
};

/** Dotaz jádra na heslo (může ležet nad oknem formuláře): okno, heslo, Enter. */
async function confirmPassword() {
  await until(() => p.ev(`(()=>{const m=[...document.querySelectorAll('.modal')].find(x=>x.querySelector('h2')?.textContent.includes('Potvrďte heslem'));if(!m)return false;m.dataset.sudoOkno='1';return true})()`), 8000, 'dotaz na heslo');
  const field = '.modal[data-sudo-okno] input[type=password]';
  await until(() => p.ev(`!!document.activeElement?.matches(${JSON.stringify(field)})`), 3000, 'fokus v poli hesla');
  await p.fill(field, PASSWORD);
  await p.key('Enter');
}

test('Upozornění: u nastaveného kanálu nápověda o hesle, změna tématu se po zadání hesla uloží (LA1)', { skip }, async () => {
  // první nastavení kanálu heslo nechce
  let r = await api.call('PUT', '/api/nastaveni', { notify: { channel: 'ntfy', ntfy: { url: 'https://ntfy.example.org', topic: 'moje-puvodni-tema', token: '' } } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await go('#/nastaveni/upozorneni');
  assert.match(await p.text('#main'), /Změnu uloženého cíle \(adresy, tématu, tokenu, chatu\) nebo kanálu, i vypnutí upozornění, potvrdíte heslem\./);
  await p.fill('[data-name="ntfyTopic"] input', 'moje-nove-tema-42');
  await p.ev(`document.querySelector('[data-name="ntfyTopic"] input').form.querySelector('button[type=submit]').click(); true`);
  await confirmPassword();
  await p.waitText('#toasts', 'Uloženo');
  await p.gone('.modal');
  r = await api.call('GET', '/api/nastaveni');
  assert.equal(r.json.notify.ntfy.topic, 'moje-nove-tema-42');
  assert.deepEqual(p.errors, []);
});

test('Upozornění: bez nastaveného kanálu se nápověda o hesle neukáže', { skip }, async () => {
  assert.equal((await api.sudo()).status, 200);
  assert.equal((await api.call('PUT', '/api/nastaveni', { notify: { channel: 'none' } })).status, 200);
  await go('#/nastaveni/posta');
  await go('#/nastaveni/upozorneni');
  assert.match(await p.text('#main'), /Kam posílat upozornění/);
  assert.doesNotMatch(await p.text('#main'), /Změnu uloženého cíle/);
});

test('Pošta: úprava schránky ukáže nápovědu, změna uživatele se po zadání hesla uloží (LA2)', { skip }, async () => {
  let r = await api.call('POST', '/api/posta/zdroje', { kind: 'imap', name: 'Osobní', address: USER, host: 'imap.seznam.cz', port: 993, password: MAILPASS });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const id = r.json.id;
  // nová relace prohlížeče: potvrzení heslem z předchozího testu platí 5 minut jen pro starou relaci
  await login(a, p, { hash: '#/nastaveni/posta', ready: '#main .set-body > *' });
  await go('#/nastaveni/posta');
  await p.click('[aria-label="Akce pro Osobní"]');
  await p.clickText('Upravit');
  await p.waitText('.modal', 'Změnu serveru, portu nebo uživatelského jména potvrdíte heslem.');
  await p.fill('.modal [data-name="user"] input', 'jan.jiny@example.com');
  await p.clickText('Uložit', '.modal');
  await confirmPassword();
  await p.waitText('#toasts', 'Uloženo');
  await p.gone('.modal');
  r = await api.call('GET', '/api/posta/stav');
  assert.equal(r.json.sources.find(s => s.id === id).user, 'jan.jiny@example.com');
  assert.ok(!(await p.text('body')).includes(MAILPASS), 'heslo ke schránce se nezobrazí');
  assert.deepEqual(p.errors, []);
});
