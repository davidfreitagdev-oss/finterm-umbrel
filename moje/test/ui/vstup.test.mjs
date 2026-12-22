// Vstup přes FinTerm: obrazovka bez propustky, výměna lístku z adresy, propustka u každého volání (i nahrávání, obnova zálohy
// a zamčení), její vypršení uprostřed práce bez ztráty rozepsaného, druhá karta, návrat na stejnou stránku, bez localStorage.
// Skutečné createApp, před ním prostředník s vlastními pravidly vstupu (platnost propustek řídí test). Poslední test jde proti
// skutečné ochraně serveru.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startBrowser, browserBin, startProxy, until, sleep, HOST, HOST_RULES, SMALL_TARGETS } from './lib.mjs';
import { startApp, login, makeTicket, makePass, PASSWORD, TOKEN_KEY } from './app.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const KEY = 'moje.vstup';
let a, px, b, p;
// napodobenina vstupu: platné propustky a lístky drží test
const gate = { passes: new Set(), tickets: new Map(), limited: false, refused: [] };
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const rules = [
  { match: req => req.url === '/api/vstup', action: (req, res) => {
    let t = '';
    req.on('data', d => { t += d; });
    req.on('end', () => {
      const pass = gate.tickets.get(JSON.parse(t).listek);
      if (gate.limited) return json(res, 429, { error: 'Příliš mnoho neplatných pokusů.', code: 'POKUSY', retryAfter: 90 });
      if (!pass) return json(res, 403, { error: 'Lístek z FinTermu neplatí nebo už vypršel.', code: 'LISTEK' });
      gate.tickets.delete(JSON.parse(t).listek);
      gate.passes.add(pass);
      return json(res, 200, { propustka: pass, do: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    });
  } },
  { match: req => req.url.startsWith('/api/') && !gate.passes.has(req.headers['x-moje-vstup']), action: (req, res) => {
    gate.refused.push(`${req.method} ${req.url.split('?')[0]}`);
    req.resume();
    json(res, 403, { error: 'Otevřete Moje přes FinTerm.', code: 'VSTUP' });
  } },
];
const ticket = (id, pass = `p-${id}`) => { gate.tickets.set(`l-${id}`, pass); return `#vstup=l-${id}`; };
const shot = async (page, name) => { if (process.env.SHOTS) fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), await page.shot()); };
const stored = page => page.ev(`localStorage.getItem('${KEY}')`);
const entries = async page => (await page.S('Page.getNavigationHistory')).entries.map(e => e.url);

before(async () => {
  if (skip) return;
  a = await startApp({ propustka: false });
  px = await startProxy(a.port);
  px.rules.push(...rules);
  // adresy z domácí sítě: umbrel.local a samotné jméno bez tečky
  b = await startBrowser(`MAP umbrel.local 127.0.0.1, MAP umbrel 127.0.0.1, ${HOST_RULES}`);
  p = await b.page();
});
after(async () => { await b?.stop(); await px?.stop(); await a?.stop(); });

test('bez propustky: jediná cesta je tlačítko na FinTerm, nic se nepřesměruje samo', { skip }, async () => {
  for (const [w, hgt] of [[390, 844], [1440, 900]]) {
    await p.size(w, hgt);
    await p.goto(`${px.url}?w=${w}`, `!!document.querySelector('.lock-card')`);
    await p.waitText('.lock-card', 'Otevřete Moje přes FinTerm');
    assert.deepEqual(await p.ev(`[...document.querySelectorAll('#app a, #app button')].map(e=>[e.textContent.trim(), e.href, e.target])`), [['Otevřít přes FinTerm', `http://${HOST}:8420/#moje`, '']]);
    assert.equal(await p.count('.lock-card .notice'), 0, 'běžný první vstup není chyba');
    assert.deepEqual(await p.ev(SMALL_TARGETS), []);
    assert.equal(await p.ev(`(()=>{const m=document.querySelector('main.lock');return m.scrollWidth-m.clientWidth})()`), 0);
    await sleep(200);
    await shot(p, `vstup-${w}`);
  }
  await sleep(500);
  assert.match(await p.ev('location.href'), new RegExp(`:${px.port}/`), 'stránka zůstala na místě');
});

test('lístek z adresy: vymění se za propustku a nezůstane v adrese ani v historii', { skip }, async () => {
  await p.size(1440, 900);
  await p.goto(`${px.url}?listek=1${ticket('1')}`, `!!document.querySelector('.lock-card')`);
  await p.waitText('.lock-card', 'Vítejte v části Moje');
  assert.equal(await p.ev('location.hash'), '');
  assert.equal(await p.ev('location.search'), '?listek=1');
  assert.equal(await stored(p), 'p-1');
  assert.ok(!(await entries(p)).some(u => u.includes('vstup=')), 'lístek není v historii karty');
  // obnovení stránky už lístek nepotřebuje
  await p.goto(`${px.url}?listek=2`, `!!document.querySelector('.lock-card')`);
  await p.waitText('.lock-card', 'Vítejte v části Moje');
});

test('použitý lístek a příliš mnoho pokusů: srozumitelný důvod a znovu tlačítko na FinTerm', { skip }, async () => {
  const q = await b.page();
  try {
    await q.size(390, 844);
    await q.goto(`${px.url}?znovu=1#vstup=l-1`, `!!document.querySelector('.lock-card')`);
    await q.waitText('.lock-card .notice', 'dá se použít jen jednou a do minuty');
    await shot(q, 'vstup-pouzity-listek-390');
    gate.limited = true;
    await q.goto(`${px.url}?znovu=2#vstup=l-1`, `!!document.querySelector('.lock-card')`);
    await until(async () => /Zkuste to znovu za 2\sminuty/.test(await q.text('.lock-card .notice')), 8000, 'kdy to zkusit znovu');
    gate.limited = false;
    // lístek vložený do adresy už otevřené stránky (dokument se nenačítá znovu)
    await q.ev(`window.__puvodni=1;location.hash=${JSON.stringify(ticket('2'))};true`);
    await q.waitText('.lock-card', 'Vítejte v části Moje');
    assert.equal(await q.ev('window.__puvodni'), 1);
    assert.equal(await q.ev('location.hash'), '');
    assert.ok(!(await entries(q)).some(u => u.includes('vstup=')));
  } finally { gate.limited = false; await q.close(); }
});

test('obnova ze zálohy: soubor odejde s propustkou, bez ní se ukáže návod', { skip }, async () => {
  const send = () => p.ev(`(()=>{const i=document.querySelector('.lock-card input[type=file]'),d=new DataTransfer();d.items.add(new File(['to neni zaloha'],'a.mojezaloha'));i.files=d.files;i.dispatchEvent(new Event('change'));return true})()`);
  gate.refused.length = 0;
  await p.clickText('Obnovit ze zálohy', '.lock-card');
  await p.wait('.lock-card input[type=file]');
  await send();
  await p.wait('.lock-card .notice.tone-bad');
  assert.ok(px.log.some(l => l.url === '/api/obnova'));
  assert.deepEqual(gate.refused, []);
  gate.passes.clear();
  await send();
  await p.wait('.is-entry');
  gate.passes.add('p-1');
  await p.goto(`${px.url}?obnova=1`, `!!document.querySelector('.lock-card')`);
  await p.waitText('.lock-card', 'Vítejte v části Moje');
});

test('první nastavení: propustka vyprší při psaní hesla a psaní se neztratí', { skip }, async () => {
  await p.clickText('Založit nový trezor');
  await p.wait('.pw input');
  const [first, second] = await p.ev(`[...document.querySelectorAll('.pw input')].map(e=>'#'+CSS.escape(e.id))`);
  await p.fill(first, PASSWORD);
  await p.fill(second, PASSWORD);
  gate.passes.clear();
  await p.clickText('Pokračovat', '.lock-card');
  await p.waitText('#modal-root .modal', 'Obnovte vstup přes FinTerm');
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('.pw input')].map(e=>e.value)`), [PASSWORD, PASSWORD]);
  gate.passes.add('p-1');
  await p.clickText('Zkusit znovu', '#modal-root');
  await p.gone('#modal-root .modal');
  await p.clickText('Pokračovat', '.lock-card');
  await p.waitText('.lock-card', 'Uložte si záchranný klíč', 15_000);
  // klíč na obrazovce drží kartu (beforeunload se ptá), další testy proto pokračují v jiné kartě téhož prohlížeče
  const next = await b.page({ like: p });
  await p.close();
  p = next;
  await p.size(1440, 900);
});

test('vypršení uprostřed práce: rozepsaný formulář zůstane a propustku obnoví druhá karta', { skip }, async () => {
  const token = await login(a, p, { hash: '#/dnes' });
  // sessionStorage patří adrese prostředníka
  await p.goto(`${px.url}?prace=1`);
  await p.ev(`sessionStorage.setItem(${JSON.stringify(TOKEN_KEY)}, ${JSON.stringify(token)}); true`);
  await p.goto(`${px.url}?prace=2#/test`, `!!document.querySelector('#test-form input')`);
  const title = `#test-form .field[data-name="title"] input`;
  await p.fill(title, 'Rozepsaný text');
  gate.passes.clear();
  // požadavek na pozadí okno ukáže; zavřené ho další požadavek na pozadí znovu neotevře, uložení ano
  await p.ev(`import('/js/core/api.js').then(m=>m.api.get('/worker',{background:true})).catch(()=>true)`);
  await p.waitText('#modal-root .modal', 'rozepsaný text zůstává');
  await p.size(390, 844);
  await sleep(200);
  await shot(p, 'vstup-vyprsel-390');
  assert.deepEqual(await p.ev(SMALL_TARGETS), []);
  await p.size(1440, 900);
  await sleep(200);
  await shot(p, 'vstup-vyprsel-1440');
  await p.click('#modal-root .modal-h .btn-icon');
  await p.gone('#modal-root .modal');
  await p.ev(`import('/js/core/api.js').then(m=>m.api.get('/worker',{background:true})).catch(()=>true)`);
  assert.equal(await p.count('#modal-root .modal'), 0);
  await p.clickText('Uložit záznam', '#test-form');
  await p.waitText('#modal-root .modal', 'Obnovte vstup přes FinTerm');
  assert.deepEqual(await p.ev(`[...document.querySelectorAll('#modal-root a')].map(e=>[e.href,e.target,e.rel])`), [[`http://${HOST}:8420/#moje`, '_blank', 'noopener']]);
  await p.clickText('Zkusit znovu', '#modal-root');
  await p.waitText('#modal-root .modal', 'Vstup zatím obnovený není');
  assert.equal(await p.ev(`document.querySelector(${JSON.stringify(title)}).value`), 'Rozepsaný text');

  const q = await b.page({ like: p });
  try {
    await q.size(1440, 900);
    await q.goto(`${px.url}?druha=1${ticket('3')}`, `!!document.querySelector('.lock-card input[type=password]')`);
    await p.gone('#modal-root .modal', 20_000); // karta na pozadí má při vytíženém počítači málo výkonu
  } finally { await q.close(); }
  await p.waitText('#toasts', 'Vstup je obnovený');
  assert.equal(await p.ev(`document.querySelector(${JSON.stringify(title)}).value`), 'Rozepsaný text');
  await p.clickText('Uložit záznam', '#test-form');
  await until(() => p.ev(`window.__rec?.title==='Rozepsaný text'`), 5000, 'uložený záznam');
});

test('návrat do karty: vstup, který se na pozadí nepodařilo ověřit, se převezme hned po návratu', { skip }, async () => {
  gate.passes.clear();
  await p.clickText('Uložit záznam', '#test-form');
  await p.waitText('#modal-root .modal', 'Obnovte vstup přes FinTerm');
  // karta na pozadí server nezastihne (uspaný telefon, vytížený počítač)
  px.rules.unshift({ match: req => req.url === '/api/stav', action: (req, res) => res.destroy() });
  const q = await b.page({ like: p });
  try {
    await q.goto(`${px.url}icon.svg`);
    gate.passes.add('p-navrat');
    await q.ev(`localStorage.setItem('${KEY}', 'p-navrat');true`);
    await until(async () => (await p.text('#modal-root .modal [role=status]')).includes('Server neodpovídá'), 8000, 'neúspěch na pozadí');
    px.rules.shift();
    await sleep(300);
    assert.equal(await p.count('#modal-root .modal'), 1);
    await p.S('Page.bringToFront');
    await p.gone('#modal-root .modal');
  } finally { await q.close(); }
});

test('obnovená propustka z jiné karty: požadavek se starou se jednou zopakuje bez okna', { skip }, async () => {
  gate.passes.clear();
  gate.passes.add('p-4');
  // propustka se změní, až když je požadavek na cestě
  const n = gate.refused.length;
  const code = await p.ev(`import('/js/core/api.js').then(m=>{const r=m.api.get('/testy');localStorage.setItem('${KEY}','p-4');return r}).then(r=>Array.isArray(r), e=>e.code)`);
  assert.equal(code, true);
  assert.equal(gate.refused.length, n + 1);
  assert.equal(await p.count('#modal-root .modal'), 0);
});

test('propustku nese každé volání: nahrání, stažení, obnova zálohy i zamčení', { skip }, async () => {
  gate.refused.length = 0;
  await p.goto(`${px.url}?soubor=1#/test`, `!!document.querySelector('#blob-btn')`);
  await p.click('#blob-btn');
  await until(() => p.ev(`!!window.__blobUrl`), 8000, 'nahraný a stažený soubor');
  const n = px.log.length;
  await p.ev(`import('/js/core/lock.js').then(m=>m.lockNow({full:true})).then(()=>true)`);
  await p.waitText('.lock-card .notice', 'Vše je zamčené');
  assert.ok(px.log.slice(n).some(l => l.url === '/api/lock'));
  await p.goto(`${px.url}?soubor=2`, `!!document.querySelector('.lock-card input[type=password]')`);
  assert.deepEqual(gate.refused, []);
});

test('návrat přes FinTerm v téže kartě skončí na stejné stránce, bez filtru z adresy', { skip }, async () => {
  gate.passes.clear();
  await p.goto(`${px.url}?navrat=1#/test/neco?od=2026-01-01`, `!!document.querySelector('.is-entry')`);
  await p.goto(`${px.url}${ticket('5')}`, `!!document.querySelector('.lock-card input[type=password]')`);
  assert.equal(await p.ev('location.hash'), '#/test/neco');
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#test-form', 10_000);
  assert.deepEqual(p.errors, []);
});

test('bez localStorage: vstup platí do obnovení stránky', { skip }, async () => {
  const q = await b.page();
  try {
    await q.S('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Úložiště je zakázané', 'SecurityError'); } });` });
    await q.goto(`${px.url}?pamet=1${ticket('6')}`, `!!document.querySelector('.lock-card input[type=password]')`);
    await q.fill('.lock-card input[type=password]', PASSWORD);
    await q.key('Enter');
    await q.wait('#nav', 10_000);
    await q.goto(`${px.url}?pamet=2`, `!!document.querySelector('.is-entry')`);
    assert.deepEqual(q.errors, []);
  } finally { await q.close(); }
});

test('adresa FinTermu: vždy http, IPv6 v závorkách, adresa bez portu', { skip: false }, async () => {
  const saved = [globalThis.location, globalThis.addEventListener];
  const url = new URL('../../../finterm-terminal/hooks/moje/public/js/core/vstup.js', import.meta.url).href;
  try {
    globalThis.addEventListener = () => {};
    let i = 0;
    for (const [here, out] of [['http://100.64.0.5:8421/', 'http://100.64.0.5:8420/#moje'], ['http://[fd7a:115c::5]:8421/', 'http://[fd7a:115c::5]:8420/#moje'], ['https://umbrel.local/', 'http://umbrel.local:8420/#moje'], ['http://umbrel/', 'http://umbrel:8420/#moje']]) {
      globalThis.location = new URL(here);
      assert.equal((await import(`${url}?adresa=${i++}`)).fintermUrl('#moje'), out);
    }
    globalThis.location = { hostname: 'fd7a:115c::5', hash: '' };
    assert.equal((await import(`${url}?adresa=${i}`)).fintermUrl(), 'http://[fd7a:115c::5]:8420/', 'prohlížeč bez závorek');
  } finally {
    if (saved[0] === undefined) delete globalThis.location; else globalThis.location = saved[0];
    if (saved[1] === undefined) delete globalThis.addEventListener; else globalThis.addEventListener = saved[1];
  }
});

test('skutečná ochrana serveru: bez vstupu nic, lístek pustí dál, prošlá propustka vrátí obrazovku vstupu', { skip }, async () => {
  const r = await startApp({ propustka: true });
  const q = await b.page({ pass: false });
  try {
    await q.size(390, 844);
    await q.goto(`${r.url}?a=1`, `!!document.querySelector('.lock-card')`);
    await q.waitText('.lock-card', 'Otevřete Moje přes FinTerm');
    assert.equal(await q.count('.lock-card .notice'), 0);
    await q.goto(`${r.url}?a=2#vstup=${makePass()}`, `!!document.querySelector('.lock-card')`);
    await q.waitText('.lock-card .notice', 'už neplatí');
    const used = makeTicket();
    await q.goto(`${r.url}?a=3#vstup=${used}`, `!!document.querySelector('.lock-card')`);
    await q.waitText('.lock-card', 'Vítejte v části Moje');
    assert.match(await stored(q), /^p1\./);
    await login(r, q, { hash: '#/dnes' });
    assert.equal(await q.count('.lock-card'), 0);
    await q.ev(`localStorage.setItem('${KEY}', ${JSON.stringify(makePass(-1000))}); true`);
    await q.goto(`${r.url}?a=4#vstup=${used}`, `!!document.querySelector('.is-entry')`);
    await q.waitText('.lock-card .notice', 'už neplatí');
    assert.deepEqual(q.errors, []);
  } finally { await q.close(); await r.stop(); }
});

test('domácí síť: vysvětlení o Tailscale zůstane, po povolení stačí Zkusit znovu; zamčení s prošlou propustkou řekne, co s tím', { skip }, async () => {
  // skutečné pořadí odpovědí: 421 dostane jen výměna lístku, /api/stav bez propustky končí 403 VSTUP
  const r = await startApp({ propustka: true });
  const q = await b.page({ pass: false });
  const api = (method, target, body, token) => fetch(`http://127.0.0.1:${r.port}/api${target}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(async x => { assert.equal(x.status, 200, target); return x.json(); });
  const title = () => q.text('.lock-card h1');
  const unlock = async () => { await q.fill('.lock-card input[type=password]', PASSWORD); await q.key('Enter'); await q.wait('#nav', 10_000); };
  try {
    await q.size(390, 844);
    await q.goto(`http://umbrel.local:${r.port}/?d=1#vstup=${makeTicket()}`, `!!document.querySelector('.lock-card')`);
    await q.waitText('.lock-card', 'Otevřete Moji stránku přes Tailscale');
    await sleep(600);
    assert.equal(await title(), 'Otevřete Moji stránku přes Tailscale', 'vysvětlení nepřepsala obrazovka vstupu');
    assert.deepEqual(await q.ev(SMALL_TARGETS), []);
    await shot(q, 'vstup-domaci-sit-390');
    await q.ev(`document.querySelector('.lock-card').dataset.stara='1';true`);
    await q.clickText('Zkusit znovu', '.lock-card');
    await until(() => q.ev(`!!document.querySelector('.lock-card')&&!document.querySelector('.lock-card').dataset.stara`), 8000, 'nový pokus');
    await sleep(600);
    assert.equal(await title(), 'Otevřete Moji stránku přes Tailscale', 'nový pokus na stejné adrese');

    const { token } = await api('POST', '/setup', { password: PASSWORD });
    await api('POST', '/potvrdit', { password: PASSWORD }, token);
    await api('PUT', '/nastaveni', { allowLan: true }, token);
    await q.clickText('Zkusit znovu', '.lock-card');
    await q.wait('.lock-card input[type=password]');
    assert.match(await stored(q), /^p1\./, 'odmítnutá adresa lístek nespotřebovala');
    await unlock();

    await q.ev(`localStorage.setItem('${KEY}', ${JSON.stringify(makePass(-1000))});import('/js/core/lock.js').then(m=>m.lockNow({full:true})).then(()=>true)`);
    await q.waitText('.lock-card .notice', 'server zůstal odemčený');
    assert.doesNotMatch(await q.text('.lock-card .notice'), /Zkontrolujte připojení/);
    assert.deepEqual(await q.ev(`[...document.querySelectorAll('.lock-card .notice a')].map(e=>[e.textContent.trim(),e.href])`), [['Otevřít přes FinTerm', 'http://umbrel.local:8420/#moje']]);
    assert.deepEqual(await q.ev(SMALL_TARGETS), []);
    await shot(q, 'zamceni-bez-vstupu-390');
    assert.equal((await api('GET', '/stav')).private, 'open');
    await q.goto(`http://umbrel.local:${r.port}/?d=2#vstup=${makeTicket()}`, `!!document.querySelector('.lock-card input[type=password]')`);
    await unlock();
    await q.ev(`import('/js/core/lock.js').then(m=>m.lockNow({full:true})).then(()=>true)`);
    await q.waitText('.lock-card .notice', 'Vše je zamčené');
    assert.equal((await api('GET', '/stav')).private, 'closed');

    // samotné jméno bez tečky neprojde ani s povolenou domácí sítí
    await q.goto(`http://umbrel:${r.port}/?d=3#vstup=${makeTicket()}`, `!!document.querySelector('.lock-card')`);
    await q.waitText('.lock-card', 'jméno bez tečky');
    await sleep(600);
    assert.equal(await title(), 'Otevřete Moji stránku přes Tailscale');
    assert.deepEqual(q.errors, []);
  } finally { await q.close(); await r.stop(); }
});

test('bez tajemství na jiné adrese než loopback: obrazovka řekne, co s tím', { skip }, async () => {
  const text = 'Moje nedostala od Umbrelu tajný klíč, proto data nevydá. Restartujte FinTerm v Umbrelu.';
  const q = await b.page();
  try {
    await q.fake({ '/api/stav': { status: 403, json: { error: text, code: 'VSTUP' } } });
    await q.goto(`${px.url}?klic=1`, `!!document.querySelector('.is-entry')`);
    await q.waitText('.lock-card .notice', text);
  } finally { await q.close(); }
});

test('bez chyb a výjimek na stránce', { skip }, () => {
  assert.deepEqual(p.errors, []);
  // ERR_EMPTY_RESPONSE = přerušené spojení z testu návratu do karty
  assert.deepEqual(p.logs.filter(l => !/Cross-Origin-Opener-Policy|ERR_EMPTY_RESPONSE|status of (400|403|413|422|429)/.test(l)), []);
});
