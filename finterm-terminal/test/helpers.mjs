// Shared test helpers: the server with a fetch stub (no network), a headless Chromium/Edge driven over CDP, the pure tax block.
// Run from finterm-terminal/: node --test test/*.test.mjs   (Node 22, no dependencies; the browser tests are skipped without
// Edge/Chrome/Chromium, BROWSER_BIN picks one; APP_DIR tests another copy of the app)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';

export const APP_DIR = process.env.APP_DIR || join(import.meta.dirname, '..', 'app');
export const freePort = () => new Promise((ok, bad) => { const s = net.createServer(); s.on('error', bad); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(fn, ms = 10000, what = 'condition') {
  const t = Date.now(); let e;
  while (Date.now() - t < ms) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(50); }
  throw new Error('timeout: ' + what + (e ? ' – ' + e.message : ''));
}

// the block between the tax:pure markers of server.js, evaluated on its own (it has no I/O and no outside references)
export function taxPure() {
  const src = readFileSync(join(APP_DIR, 'server.js'), 'utf8');
  const a = src.indexOf('// tax:pure:begin'), b = src.indexOf('// tax:pure:end');
  if (a < 0 || b < a) throw new Error('tax:pure markers not found in server.js');
  const names = ['TAX_RULES', 'konecDoby', 'osvobozenoOd', 'casovyTest', 'taxSettle', 'parseCnbYear', 'cnbPick', 'cnbFixingDay', 'cnbDaily', 'cnbYearOf', 'cnbUniform', 'taxKindAuto', 'taxCountryGuess', 'taxCfg', 'taxFifo', 'taxTitles', 'taxRate16', 'taxPriloha4', 'taxCompute'];
  return new Function(src.slice(a, b) + `\nreturn { ${names.join(', ')} };`)();
}

// the server in a child process: own data directory, fetch() replaced by test/stub.cjs, so no request leaves the machine
export async function startServer(env = {}) {
  const port = +env.PORT || await freePort(), data = env.DATA_DIR || mkdtempSync(join(tmpdir(), 'finterm-test-'));
  const p = spawn(process.execPath, ['-r', join(import.meta.dirname, 'stub.cjs'), join(APP_DIR, 'server.js')], {
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TZ: 'Europe/Prague', PORT: String(port), HOST: '127.0.0.1', DATA_DIR: data, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
  const base = `http://127.0.0.1:${port}`;
  try { await until(async () => (await fetch(base + '/api/status')).ok, 15000, 'server start'); } catch (e) { p.kill(); throw new Error(`${e.message}\n${out}`); }
  return {
    port, base, data, p, log: () => out,
    stop: async ({ keep = false } = {}) => { const done = new Promise(r => p.once('exit', r)); p.kill(); await done; if (!keep) rmSync(data, { recursive: true, force: true }); },
  };
}

// fetch() cannot set Host or a custom Origin freely and hides some details; node:http can
export function raw(port, method, path, { headers = {}, body } = {}) {
  return new Promise((ok, bad) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, x => {
      let t = ''; x.setEncoding('utf8'); x.on('data', d => { t += d; });
      x.on('end', () => ok({ status: x.statusCode, headers: x.headers, text: t, json: () => JSON.parse(t) }));
    });
    r.on('error', bad); r.end(body);
  });
}
export const J = { 'content-type': 'application/json' };
export const cookieOf = r => (r.headers['set-cookie'] || [''])[0].split(';')[0];

const BROWSERS = [process.env.BROWSER_BIN, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
export const browserBin = () => BROWSERS.find(b => existsSync(b)) || null;

// headless browser with a temporary profile. hostMap maps umbrel.test to 127.0.0.1 and makes every other name unresolvable:
// the page is not a secure context (as on http://100.x.y.z) and nothing reaches the internet
export async function startBrowser(hostMap = 'MAP umbrel.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1') {
  const bin = browserBin(); if (!bin) throw new Error('no browser');
  const dir = mkdtempSync(join(tmpdir(), 'finterm-prof-')), port = await freePort();
  const p = spawn(bin, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--hide-scrollbars', `--host-resolver-rules=${hostMap}`, 'about:blank'], { stdio: 'ignore' });
  const v = await until(async () => (await fetch(`http://127.0.0.1:${port}/json/version`)).json(), 20000, 'browser');
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0; const wait = new Map(), subs = [];
  ws.onmessage = m => { const j = JSON.parse(m.data); if (j.id) { const w = wait.get(j.id); wait.delete(j.id); if (w) (j.error ? w[1](new Error(j.error.message)) : w[0](j.result)); } else subs.forEach(f => f(j)); };
  const send = (method, params = {}, sessionId) => new Promise((ok, bad) => { wait.set(++id, [ok, bad]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  async function page() {
    const { browserContextId } = await send('Target.createBrowserContext');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const S = (m, a) => send(m, a, sessionId), errors = [], consoleErrors = [];
    subs.push(j => {
      if (j.sessionId !== sessionId) return;
      if (j.method === 'Runtime.exceptionThrown') errors.push(j.params.exceptionDetails.exception?.description || j.params.exceptionDetails.text);
      if (j.method === 'Runtime.consoleAPICalled' && j.params.type === 'error') consoleErrors.push(j.params.args.map(a => a.value ?? a.description ?? '').join(' '));
      if (j.method === 'Page.javascriptDialogOpening') S('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
    await S('Page.enable'); await S('Runtime.enable');
    const ev = async (expression, userGesture = false) => { const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
    return {
      S, ev, errors, consoleErrors,
      size: (w, h, mobile = w < 768) => S('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile }),
      goto: async (url, ready) => { await S('Page.navigate', { url }); await until(() => ev(ready || 'document.readyState==="complete"'), 15000, 'page ' + url); },
      type: t => S('Input.insertText', { text: t }),
      key: async k => { const c = { Enter: 13, Escape: 27 }[k]; for (const type of ['keyDown', 'keyUp']) await S('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: c, ...(k === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) }); },
      click: async sel => {
        const b = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
        for (const type of ['mousePressed', 'mouseReleased']) await S('Input.dispatchMouseEvent', { type, x: b[0], y: b[1], button: 'left', clickCount: 1 });
      },
    };
  }
  return {
    page, version: v.Browser,
    stop: async () => {
      const done = new Promise(r => p.once('exit', r));
      await send('Browser.close').catch(() => {}); ws.close();
      await Promise.race([done, sleep(5000)]);
      for (let i = 0; i < 10; i++) { try { rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); } }
    },
  };
}
