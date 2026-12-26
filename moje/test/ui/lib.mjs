// Pomůcky pro testy rozhraní: bezhlavý Edge/Chrome přes CDP (vlastní dočasný profil, bez sítě) a aplikace nad createApp.
// Převzato z testů FinTermu a rozšířeno o čekání na prvky, klikání podle selektoru a snímky.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';

export const HOST = 'moje.tail0000.ts.net';
// jen tento název vede na 127.0.0.1, vše ostatní je nedosažitelné: stránka tak není zabezpečený kontext (jako http://100.x.y.z) a nic nejde ven
export const HOST_RULES = `MAP ${HOST} 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`;

export const freePort = () => new Promise((ok, bad) => { const s = net.createServer(); s.on('error', bad); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
export const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Jak dlouho smí oznámení zakrývat prvek, na který test kliká (příchod oznámení a posun rozvržení), než test selže. */
export const TOAST_COVER_MS = 700;
export async function until(fn, ms = 10_000, what = 'podmínka') {
  const t = Date.now();
  let e;
  while (Date.now() - t < ms) {
    try { const v = await fn(); if (v) return v; } catch (x) { e = x; }
    await sleep(50);
  }
  throw new Error(`nedočkal jsem se: ${what}${e ? ` – ${e.message}` : ''}`);
}

const BROWSERS = [process.env.BROWSER_BIN, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
export const browserBin = () => BROWSERS.find(b => fs.existsSync(b)) ?? null;

/**
 * Propustky pro spuštěné servery: port → propustka (zapisuje startApp z app.mjs, startProxy ji převezme). Stránka ji pak má
 * v localStorage ještě před prvním skriptem aplikace, jako by se do Moje vstoupilo přes FinTerm. page({pass: false}) = bez ní.
 */
export const PASSES = new Map();
const passScript = (port, pass) => `if(location.port===${JSON.stringify(String(port))}){
  try{if(localStorage.getItem('moje.vstup')===null)localStorage.setItem('moje.vstup',${JSON.stringify(pass)})}catch{}
  window.__testFetch=(u,o={})=>{const headers=new Headers(o.headers);if(!headers.has('X-Moje-Vstup'))headers.set('X-Moje-Vstup',${JSON.stringify(pass)});return fetch(u,{...o,headers})};
}`;
/**
 * Holé fetch(…) ve výrazu, který si test pouští ve stránce, propustku dostane. Volání samotné aplikace se nemění: chybějící hlavička
 * by se jinak v testech neprojevila.
 */
const testFetch = js => js.replace(/(?<![\w.$])fetch\(/g, '(window.__testFetch||fetch)(');
// prostředník předává požadavek beze změny, i když si app.mjs http.request obalí
const plainRequest = http.request;

const importers = () => { try { return fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('Importer_')); } catch { return []; } };
/** Kolikrát je v souboru text (bez čtení obsahu do výstupu); chybějící soubor = 0. */
function occurrences(file, needle) {
  let b;
  try { b = fs.readFileSync(file); } catch { return 0; }
  let n = 0;
  for (let i = b.indexOf(needle); i >= 0; i = b.indexOf(needle, i + 1)) n++;
  return n;
}

/**
 * Spustí prohlížeč s dočasným profilem; stop() ho zavře a profil smaže.
 * Edge při založení profilu zkouší import dat z jiných prohlížečů a kopie si dává do TEMP (Importer_*): TEMP proto
 * míří do dočasného profilu, a co by přesto vzniklo v systémovém TEMP, stop() smaže. stop() selže, když History
 * dočasného profilu obsahuje adresy file:// (testy je nikdy neotevírají, takže by šlo o import ze skutečného profilu).
 * Edge proto běží v režimu InPrivate: import do profilu nezapíše a historie se neukládá (ověřeno: bez něj 323× file://
 * v History dočasného profilu). BROWSER_ARGS = další přepínače (ladění). Bez Edge: BROWSER_BIN = Chromium nebo Chrome.
 */
export async function startBrowser(hostRules = HOST_RULES) {
  const bin = browserBin();
  if (!bin) throw new Error('Nenašel jsem Edge ani Chrome (nastavte BROWSER_BIN).');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-ui-prof-'));
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const importersBefore = new Set(importers());
  const port = await freePort();
  const p = spawn(bin, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--disable-component-update', '--disable-features=Translate,MediaRouter,OptimizationHints', '--hide-scrollbars', '--mute-audio', `--host-resolver-rules=${hostRules}`, ...(/msedge/i.test(bin) ? ['--inprivate'] : []), ...(process.env.BROWSER_ARGS ?? '').split(' ').filter(Boolean), 'about:blank'], { stdio: 'ignore', env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp } });
  const exited = new Promise(r => p.once('exit', r));
  const v = await until(async () => (await fetch(`http://127.0.0.1:${port}/json/version`)).json(), 20_000, 'prohlížeč');
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0;
  const wait = new Map(), subs = [];
  ws.onmessage = m => {
    const j = JSON.parse(m.data);
    if (j.id) { const w = wait.get(j.id); wait.delete(j.id); if (w) (j.error ? w[1](new Error(j.error.message)) : w[0](j.result)); } else subs.forEach(f => f(j));
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, bad) => { wait.set(++id, [ok, bad]); ws.send(JSON.stringify({ id, method, params, sessionId })); });

  /** {pass:false} = bez předem vložené propustky; {like: stránka} = další karta téhož prohlížeče (společné localStorage). */
  async function page({ pass = true, like } = {}) {
    const browserContextId = like?.browserContextId ?? (await send('Target.createBrowserContext')).browserContextId;
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const S = (m, a) => send(m, a, sessionId);
    const errors = [], logs = [];
    subs.push(j => {
      if (j.sessionId !== sessionId) return;
      if (j.method === 'Runtime.exceptionThrown') errors.push(j.params.exceptionDetails.exception?.description || j.params.exceptionDetails.text);
      if (j.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(j.params.type)) logs.push(`${j.params.type}: ${j.params.args.map(a => a.value ?? a.description).join(' ')}`);
      // u chyb sítě i adresa (cesta bez dotazu), ať je z výpisu jasné, který požadavek selhal
      if (j.method === 'Log.entryAdded' && j.params.entry.level === 'error') logs.push(`log: ${j.params.entry.text}${j.params.entry.url ? ` [${j.params.entry.url.replace(/^[a-z]+:\/\/[^/]+/i, '').split('?')[0]}]` : ''}`);
    });
    await S('Page.enable');
    await S('Runtime.enable');
    await S('Log.enable');
    // skripty stránky mají adresu s verzí (/v/<otisk>/js/…); test musí dostat tytéž instance modulů, ne druhé z /js/…
    const own = s => s.replace(/\bimport\('\.?\/js\//g, "import(document.querySelector('script[src$=\"js/app.js\"]').src.slice(0,-6)+'");
    const ev = async (expression, userGesture = false) => {
      expression = own(expression);
      const r = await S('Runtime.evaluate', { expression: PASSES.size ? testFetch(expression) : expression, awaitPromise: true, returnByValue: true, userGesture });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const q = sel => JSON.stringify(sel);
    // Střed prvku, na který myš opravdu trefí: bod se ověří přes elementFromPoint. Bez ověření klik po posunu rozvržení
    // (okno, které se zmenší kvůli oznámení) nebo přes zakrývající prvek padl na clonu okna a ta otevřela „Zahodit rozepsané?“.
    // Zakrytí oznámením se nečeká: oznámení zmizí samo až za 5–12 s a uživatel by tu akci také neviděl. Po krátké lhůtě
    // (příchod oznámení, dorovnání posunu) test selže se jménem oznámení, ať se překrytí opraví v rozhraní, ne čekáním v testu.
    const center = async sel => {
      let last = null, toastSince = 0;
      try {
        const at = await until(async () => {
          const r = await ev(`(()=>{const e=document.querySelector(${q(sel)});if(!e)return null;e.scrollIntoView({block:'center',inline:'nearest'});const r=e.getBoundingClientRect();if(!r.width||!r.height)return null;const x=r.x+r.width/2,y=r.y+r.height/2,t=document.elementFromPoint(x,y);const ok=!!t&&(t===e||e.contains(t)||t.closest?.('label')?.control===e);return {at:[x,y],ok,toast:!ok&&!!t?.closest?.('#toasts'),cover:ok||!t?null:(t.tagName.toLowerCase()+(t.id?'#'+t.id:'')+(t.className&&typeof t.className==='string'?'.'+t.className.trim().split(/\\s+/).join('.'):''))}})()`);
          last = r;
          if (r?.toast) { toastSince ||= Date.now(); if (Date.now() - toastSince > TOAST_COVER_MS) return 'toast'; } else toastSince = 0;
          return r?.ok ? r.at : null;
        }, 8000, `prvek ${sel}`);
        if (at === 'toast') throw new Error(`prvek ${sel} zakrývá oznámení ${last.cover} déle než ${TOAST_COVER_MS} ms (oznámení nesmí zakrýt akci; test na ně nečeká)`);
        return at;
      } catch (e) {
        if (last?.cover) e.message += ` (zakrývá ho ${last.cover})`;
        throw e;
      }
    };
    const passed = new Set();
    const usePass = async url => {
      const port = Number(/^http:\/\/[^/]*:(\d+)/.exec(url)?.[1]);
      if (!pass || passed.has(port) || !PASSES.has(port)) return;
      passed.add(port);
      await S('Page.addScriptToEvaluateOnNewDocument', { source: passScript(port, PASSES.get(port)) });
    };
    const P = {
      S, ev, errors, logs, targetId, browserContextId,
      size: (w, h, mobile = w < 768) => S('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile, screenWidth: w, screenHeight: h }),
      goto: async (url, ready) => { await usePass(url); await S('Page.navigate', { url }); await until(() => ev(ready || 'document.readyState==="complete"'), 15_000, `stránka ${url}`); },
      shot: async (full = false) => Buffer.from((await S('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full })).data, 'base64'),
      wait: (sel, ms = 8000) => until(() => ev(`!!document.querySelector(${q(sel)})`), ms, `prvek ${sel}`),
      waitText: (sel, text, ms = 8000) => until(() => ev(`(document.querySelector(${q(sel)})?.textContent||'').includes(${q(text)})`), ms, `text „${text}“ v ${sel}`),
      gone: async (sel, ms = 8000) => {
        try { await until(() => ev(`!document.querySelector(${q(sel)})`), ms, `zmizení ${sel}`); } catch (e) {
          // co zůstalo otevřené: okna a oznámení (rozliší pomalý server od kliknutí mimo tlačítko)
          e.message += ` ${await ev(`JSON.stringify({okna:[...document.querySelectorAll('.modal')].map(m=>m.querySelector('.modal-t')?.textContent||m.getAttribute('aria-label')||'?'),oznameni:[...document.querySelectorAll('#toasts .toast')].map(t=>t.textContent.trim().slice(0,80))})`).catch(() => '')}`;
          throw e;
        }
      },
      text: sel => ev(`document.querySelector(${q(sel)})?.textContent ?? null`),
      count: sel => ev(`document.querySelectorAll(${q(sel)}).length`),
      type: t => S('Input.insertText', { text: t }),
      key: async (k, mods = 0) => {
        const codes = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, k: 75, End: 35, Home: 36 };
        for (const type of ['keyDown', 'keyUp']) await S('Input.dispatchKeyEvent', { type, key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, windowsVirtualKeyCode: codes[k] ?? 0, modifiers: mods, ...(k === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) });
      },
      click: async sel => {
        const [x, y] = await center(sel);
        // stisk a uvolnění bez čekání mezi nimi: posun rozvržení mezi nimi by klik zahodil (jiný cíl stisku a uvolnění)
        await Promise.all(['mousePressed', 'mouseReleased'].map(type => S('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })));
      },
      /** Klikne na tlačítko nebo odkaz podle viditelného textu. */
      clickText: async (text, scope = 'body') => {
        const sel = await until(() => ev(`(()=>{const all=[...document.querySelectorAll(${q(scope)} + ' button, ' + ${q(scope)} + ' a')].filter(e=>e.offsetParent!==null&&e.textContent.trim().replace(/\\s+/g,' ').includes(${q(text)}));if(!all.length)return null;const e=all[0];e.dataset.cdp=String(Math.random()).slice(2);return '[data-cdp="'+e.dataset.cdp+'"]'})()`), 8000, `tlačítko „${text}“`);
        await P.click(sel);
      },
      fill: async (sel, value) => {
        await P.click(sel);
        await ev(`(()=>{const e=document.querySelector(${q(sel)});e.select?.();})()`);
        await S('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
        await ev(`(()=>{const e=document.querySelector(${q(sel)});if(e.value){e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
        await P.type(value);
      },
      close: () => send('Target.closeTarget', { targetId }),
      /**
       * Podvržené odpovědi API přímo ve stránce, od příštího načtení: {'/api/moduly': {status: 200, json: {...}}} (cesta bez dotazu).
       * Odpověď nevzniká v síti, takže ani 404 nezapíše chybu do konzole. window.__fakeHits = adresy, na které se odpovědělo.
       */
      fake: map => S('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{const map=${JSON.stringify(map)};const real=window.fetch.bind(window);window.__fakeHits=[];window.fetch=(u,o)=>{const r=map[String(u).split('?')[0]];if(!r)return real(u,o);window.__fakeHits.push(String(u));return Promise.resolve(new Response(JSON.stringify(r.json??null),{status:r.status??200,headers:{'Content-Type':'application/json'}}));};})();` }),
    };
    return P;
  }

  return {
    page, version: v.Browser, dir,
    stop: async () => {
      await send('Browser.close').catch(() => {});
      ws.close();
      await Promise.race([exited, sleep(5000)]);
      if (p.exitCode === null) p.kill();
      const fileUrls = occurrences(path.join(dir, 'Default', 'History'), 'file://') + occurrences(path.join(dir, 'Default', 'History-journal'), 'file://');
      // Edge drží soubor v tmp profilu ještě několik sekund po konci hlavního procesu (naměřeno 6–8 s): čeká se až 20 s
      for (let i = 0; i < 66; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); } }
      // pojistka, kdyby prohlížeč TEMP nepřevzal: jen nové a prázdné (cizí rozdělaný import se nesmaže)
      for (const n of importers()) if (!importersBefore.has(n)) { try { fs.rmdirSync(path.join(os.tmpdir(), n)); } catch { /* neprázdná nebo cizí */ } }
      if (fileUrls) throw new Error(`dočasný profil prohlížeče obsahoval ${fileUrls}× file:// v historii (import ze skutečného profilu)`);
      return { fileUrls };
    },
  };
}

/**
 * Prostředník před aplikací pro testy výpadků: pravidla {match(req), action(req, res, forward)} se zkoušejí popořadě,
 * jinak se požadavek předá dál. log = [{method, url}].
 */
export async function startProxy(targetPort) {
  const rules = [];
  const log = [];
  const forward = (req, res) => {
    const up = plainRequest({ host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers: req.headers }, ur => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
    up.on('error', () => res.destroy());
    req.pipe(up);
  };
  const server = http.createServer((req, res) => {
    log.push({ method: req.method, url: req.url });
    const r = rules.find(x => x.match(req));
    if (r) r.action(req, res, () => forward(req, res)); else forward(req, res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  if (PASSES.has(targetPort)) PASSES.set(port, PASSES.get(targetPort));
  return {
    port, rules, log, url: `http://${HOST}:${port}/`,
    stop: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** Výraz pro stránku: viditelné ovládací prvky menší než 40 × 40 px (SPEC kap. 11), jako seznam popisů. */
export const SMALL_TARGETS = `(()=>{
  const sel = 'button, a.btn, a.brand, a.tb-a, a.nav-a, a.set-back, a.set-link, a.more-link, a.more-a, a.dn-a, a.line, .appsw a, .lock-alt a, summary, label.chk, label.radio, select.in, input.in, a.rowlink';
  const out = [];
  for (const e of document.querySelectorAll(sel)) {
    if (e.closest('[hidden], [inert], .sr, .sheet, #print-root') || e.classList.contains('skip')) continue;
    const r = e.getBoundingClientRect(), cs = getComputedStyle(e);
    if (!r.width || !r.height || cs.visibility === 'hidden') continue;
    if (r.height < 39.5 || r.width < 39.5) out.push((e.getAttribute('class') || e.tagName) + ' „' + (e.textContent.trim() || e.getAttribute('aria-label') || '').slice(0, 30) + '“ ' + Math.round(r.width) + '×' + Math.round(r.height));
  }
  return out;
})()`;
