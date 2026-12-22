// Nastavení → Google v bezhlavém Edge/Chrome: průvodce s anglickými názvy a odkazy ze serveru, připojení přes soubor JSON
// klienta, souhlas v nové kartě a vložení adresy (chyba u pole, pak úspěch), odpojení s heslem, návrat k rozpracovanému
// připojení a nový začátek bez opisování tajného klíče. Google je falešný.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import { fakeFetch } from '../helpers.js';
import google from '../../../finterm-terminal/hooks/moje/lib/mod/google.js';
import { createZarizeni } from '../../../finterm-terminal/hooks/moje/lib/mod/zarizeni.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-ukazkovyTajnyKlic000000000';
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const revoked = [];
const fetchImpl = fakeFetch(async (url, init) => {
  const u = new URL(url);
  if (u.href === 'https://oauth2.googleapis.com/token') {
    const q = new URLSearchParams(init.body);
    if (q.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client' });
    return json(200, { access_token: 'ya29.ui', expires_in: 3599, scope: 'https://www.googleapis.com/auth/gmail.readonly', refresh_token: '1//rui' });
  }
  if (u.href === 'https://oauth2.googleapis.com/revoke') { revoked.push(new URLSearchParams(init.body).get('token')); return json(200, {}); }
  if (u.pathname === '/gmail/v1/users/me/profile') return json(200, { emailAddress: 'jan.priklad@example.com' });
  return json(404, {});
});
let a, b, p;
let shift = 0; // posun hodin aplikace (vypršení potvrzení heslem)

before(async () => {
  if (skip) return;
  a = await startApp({ modules: [google, createZarizeni()], fetchImpl, clock: () => Date.now() + shift });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
});
after(async () => { await b?.stop(); await a?.stop(); });

async function login() {
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  const ok = await p.ev(`fetch('/api/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:${JSON.stringify(PASSWORD)}})}).then(r=>r.json()).then(j=>{sessionStorage.setItem('moje.token', j.token); return !!j.token})`);
  assert.ok(ok);
  await p.goto(`${a.url}?znovu=1#/nastaveni/google`, `!!document.querySelector('#nav')`);
}
const modalHas = text => until(() => p.ev(`[...document.querySelectorAll('.modal')].some(e=>e.textContent.includes(${JSON.stringify(text)}))`), 10_000, `okno s „${text}“`);

test('výchozí stav: tři nepřipojené služby, průvodce s přesnými názvy a upozorněním na osobní režim', { skip }, async () => {
  await login();
  await p.waitText('#main', 'Průvodce: projekt Google Cloud v osobním režimu', 10_000);
  for (const id of ['health', 'calendar', 'mail']) assert.match(await p.text(`#google-${id}`), /Nepřipojeno/);
  const text = await p.text('#main');
  // volba pro AI jen s podmínkou, kdy ji nechat vypnutou, a s vysvětlením pro poštu s AI počítačem
  assert.match(text, /Use this client for an AI-powered agent nechte nezaškrtnuté, pokud data z projektu nebude číst AI\. Později to nejde změnit\./);
  assert.match(text, /Pošta a AI počítač:.*poštu z Gmailu pak čte AI.*Google MCP/s);
  for (const s of ['Desktop app', 'Create a new project', 'Use this client for an AI-powered agent', 'I agree to the Google API Services: User Data Policy', 'Download JSON', 'APIs & Services → Library', 'Enable', 'Osobní režim (Personal) se volí jen při založení projektu', 'Google Auth Platform → Audience', 'jen čte']) assert.ok(text.includes(s), `chybí „${s}“`);
  const links = await p.ev(`[...document.querySelectorAll('#google-pruvodce a.ext')].map(x=>[x.getAttribute('href'), x.target, x.rel])`);
  assert.ok(links.some(([href]) => href === 'https://console.cloud.google.com/auth/overview/personal'));
  for (const [href, target, rel] of links) { assert.match(href, /^https:\/\//); assert.equal(target, '_blank'); assert.match(rel, /noopener/); }
  for (const [w, hgt] of [[360, 760], [1440, 900]]) {
    await p.size(w, hgt);
    await p.goto(`${a.url}?znovu=1#/nastaveni/google`, `!!document.querySelector('#google-mail')`);
    await sleep(200);
    assert.equal(await p.ev(`(()=>{const d=document.documentElement,m=document.querySelector('#main');return Math.max(d.scrollWidth-innerWidth, m.scrollWidth-m.clientWidth)})()`), 0, `posouvání do strany při ${w} px`);
    if (w < 400) assert.deepEqual(await p.ev(SMALL_TARGETS), [], 'dotykové cíle');
  }
  assert.deepEqual(p.errors, []);
});

test('připojení: soubor JSON vyplní klienta, souhlas v nové kartě, chybná adresa u pole, správná připojí', { skip }, async () => {
  await p.clickText('Připojit', '#google-mail');
  await modalHas('ID klienta (Client ID)');
  await p.ev(`(()=>{const i=document.querySelector('.modal input[type=file]');const dt=new DataTransfer();dt.items.add(new File([JSON.stringify({installed:{client_id:${JSON.stringify(CLIENT_ID)},client_secret:${JSON.stringify(CLIENT_SECRET)},redirect_uris:['http://localhost']}})],'client.json',{type:'application/json'}));i.files=dt.files;i.dispatchEvent(new Event('change'));return true})()`);
  await until(() => p.ev(`document.querySelector('.modal input[name=clientId]')?.value === ${JSON.stringify(CLIENT_ID)}`), 5000, 'vyplněné ID klienta');
  await p.clickText('Pokračovat k souhlasu', '.modal');
  await modalHas('Otevřít souhlas Googlu');
  const href = await p.ev(`document.querySelector('.modal a.ext').getAttribute('href')`);
  assert.equal(await p.ev(`document.querySelector('.modal a.ext').target`), '_blank');
  const auth = new URL(href);
  assert.equal(auth.origin, 'https://accounts.google.com');
  assert.equal(auth.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly');
  await p.fill('.modal textarea[name=url]', 'http://127.0.0.1:8421/?state=spatne&code=4/0Akod');
  await p.clickText('Dokončit připojení', '.modal');
  // dokončení ukládá klienta a účet: chce potvrzení heslem (B4-INT-3)
  await until(() => p.ev(`[...document.querySelectorAll('.modal h2')].some(e=>e.textContent.includes('Potvrďte heslem'))`), 8000, 'dotaz na heslo');
  await p.fill('.modal input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.waitText('.modal [data-name=url] .field-err', 'nesouhlasí kontrolní kód');
  await p.fill('.modal textarea[name=url]', `http://127.0.0.1:8421/?state=${auth.searchParams.get('state')}&code=4/0Akod&scope=${encodeURIComponent(auth.searchParams.get('scope'))}`);
  await p.clickText('Dokončit připojení', '.modal');
  await p.gone('.modal');
  await p.waitText('#google-mail', 'Připojeno', 10_000);
  assert.match(await p.text('#google-mail'), /jan\.priklad@example\.com/);
  assert.equal(await p.ev(`document.body.textContent.includes(${JSON.stringify(CLIENT_SECRET)}) || document.body.textContent.includes('1//rui')`), false, 'tajné údaje se do prohlížeče nevracejí');
});

test('odpojení: potvrzení, heslo, odvolání u Googlu', { skip }, async () => {
  shift += 6 * 60_000; // potvrzení heslem z připojení (platí 5 min) vyprší: odpojení se musí zeptat znovu
  await p.clickText('Odpojit', '#google-mail');
  await modalHas('Odpojit Gmail?');
  await p.clickText('Odpojit', '.modal');
  await until(() => p.ev(`[...document.querySelectorAll('.modal h2')].some(e=>e.textContent.includes('Potvrďte heslem'))`), 8000, 'dotaz na heslo');
  await until(() => p.ev(`document.activeElement?.type === 'password'`), 5000, 'fokus v poli hesla');
  await p.type(PASSWORD);
  await p.key('Enter');
  await p.waitText('#google-mail', 'Nepřipojeno', 10_000);
  assert.deepEqual(revoked, ['1//rui']);
  assert.deepEqual(p.errors, []);
});

test('odmítnuté širší oprávnění u druhého připojení téhož projektu: hláška řekne, co přestalo platit, a stránka to ukáže', { skip }, async () => {
  const api = (method, path, body) => p.ev(`(async()=>{const r=await fetch(${JSON.stringify(path)},{method:${JSON.stringify(method)},headers:{'Content-Type':'application/json',Authorization:'Bearer '+sessionStorage.getItem('moje.token')},body:${body === undefined ? 'undefined' : JSON.stringify(JSON.stringify(body))}});return {status:r.status, json: await r.json().catch(()=>null)}})()`);
  const start = await api('POST', '/api/google/mail/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const state = new URL(start.json.url).searchParams.get('state');
  assert.equal((await api('POST', '/api/potvrdit', { password: PASSWORD })).status, 200);
  assert.equal((await api('POST', '/api/google/mail/dokoncit', { url: `http://127.0.0.1:8421/?state=${state}&code=4/0Akod` })).status, 200);
  await p.ev(`window.dispatchEvent(new Event('moje:refresh'))`);
  await p.waitText('#google-mail', 'Připojeno', 10_000);
  revoked.length = 0;
  // Kalendář ze stejného projektu; falešný Google vrátí oprávnění Gmailu, tedy širší, než Kalendář žádá
  await p.clickText('Připojit', '#google-calendar');
  await modalHas('ID klienta (Client ID)');
  await p.clickText('Pokračovat k souhlasu', '.modal');
  await modalHas('Otevřít souhlas Googlu');
  const auth = new URL(await p.ev(`document.querySelector('.modal a.ext').getAttribute('href')`));
  await p.fill('.modal textarea[name=url]', `http://127.0.0.1:8421/?state=${auth.searchParams.get('state')}&code=4/0Akod`);
  await p.clickText('Dokončit připojení', '.modal');
  await p.waitText('.modal [data-name=url] .field-err', 'širší oprávnění', 10_000);
  assert.match(await p.text('.modal [data-name=url] .field-err'), /Gmail/);
  assert.deepEqual(revoked, ['1//rui']);
  await p.clickText('Zrušit', '.modal');
  await p.gone('.modal');
  await p.waitText('#google-mail', 'Je potřeba znovu připojit', 10_000);
  assert.match(await p.text('#google-calendar'), /Nepřipojeno/);
  assert.deepEqual(p.errors, []);
});

test('zavřené okno: stránka nabídne tentýž souhlas, nový začátek nechce tajný klíč znovu; neplatné ID klienta má návod u pole', { skip }, async () => {
  const other = '555555555555-zyxwvutsrqponmlkjihgfedcba543210.apps.googleusercontent.com'; // klient bez uloženého připojení
  const consent = async () => { await modalHas('Otevřít souhlas Googlu'); return p.ev(`document.querySelector('.modal a.ext').getAttribute('href')`); };
  const param = (u, k) => new URL(u).searchParams.get(k);
  await p.clickText('Připojit', '#google-calendar');
  await modalHas('ID klienta (Client ID)');
  await p.fill('.modal input[name=clientId]', 'muj-klient');
  await p.fill('.modal input[name=clientSecret]', `${CLIENT_SECRET} `); // mezera z kopírování nevadí
  await p.clickText('Pokračovat k souhlasu', '.modal');
  await p.waitText('.modal [data-name=clientId] .field-err', 'končí na .apps.googleusercontent.com');
  await p.fill('.modal input[name=clientId]', other);
  await p.clickText('Pokračovat k souhlasu', '.modal');
  const first = await consent();
  assert.equal(param(first, 'client_id'), other);
  await p.clickText('Zrušit', '.modal');
  await p.gone('.modal');

  await p.waitText('#google-calendar', 'Rozpracované připojení čeká', 10_000);
  await p.clickText('Vložit adresu', '#google-calendar');
  await modalHas('Připojení už je rozpracované');
  assert.equal(await consent(), first, 'tentýž odkaz, tedy i tentýž state a PKCE');
  await p.clickText('Začít připojení znovu', '.modal');
  await modalHas('můžete pole nechat prázdné');
  assert.deepEqual(await p.ev(`['clientId','clientSecret'].map(n=>document.querySelector('.modal input[name='+n+']').value)`), [other, '']);
  await p.clickText('Pokračovat k souhlasu', '.modal');
  const second = await consent();
  assert.equal(param(second, 'client_id'), other);
  assert.notEqual(param(second, 'state'), param(first, 'state'));

  // nepovedený souhlas: znovu bez opisování klíče
  await p.fill('.modal textarea[name=url]', `http://127.0.0.1:8421/?error=access_denied&state=${param(second, 'state')}`);
  await p.clickText('Dokončit připojení', '.modal');
  await p.waitText('.modal [data-name=url] .field-err', 'Souhlas nebyl udělen', 10_000);
  await p.clickText('Začít připojení znovu', '.modal');
  await modalHas('můžete pole nechat prázdné');
  await p.clickText('Pokračovat k souhlasu', '.modal');
  assert.notEqual(param(await consent(), 'state'), param(second, 'state'));
  await p.clickText('Zrušit', '.modal');
  await p.gone('.modal');
  assert.equal(await p.ev(`document.body.innerHTML.includes(${JSON.stringify(CLIENT_SECRET)})`), false, 'tajný klíč na stránce nezůstává');
  assert.deepEqual(p.errors, []);
});
