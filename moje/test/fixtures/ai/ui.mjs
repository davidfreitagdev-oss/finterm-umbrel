// Pomůcky pro testy stránek AI, Dokumentů a Zeptat se v bezhlavém Edge: aplikace se stránkami jádra a jen těmito
// stránkami (rozpracované stránky jiných modulů test neovlivní), trezor založený přes API, klient pro falešný worker.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../../finterm-terminal/hooks/moje/server.js';
import { listFiles, render, PUBLIC_DIR } from '../../../tools/files-json.mjs';
import { FAST_KDF, PASSWORD, request } from '../../helpers.js';
import { HOST, until, sleep, SMALL_TARGETS } from '../../ui/lib.mjs';

const PAGES = ['dnes.js', 'nastaveni.js', 'nastaveni-zabezpeceni.js', 'nastaveni-zalohy.js', 'nastaveni-o-aplikaci.js', 'zeptat.js', 'dokumenty.js', 'dokumenty-kontrola.js', 'nastaveni-ai.js'];

export { PASSWORD };

/** Aplikace nad dočasnou složkou; `client` je přihlášený klient API (pro data a falešný worker). */
export async function startMine({ modules = [], ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-ui-ai-'));
  const pub = path.join(root, 'public');
  fs.cpSync(PUBLIC_DIR, pub, { recursive: true });
  fs.writeFileSync(path.join(pub, 'js', 'pages', 'index.js'), `${PAGES.map(f => `import './${f}';`).join('\n')}\n`);
  fs.writeFileSync(path.join(pub, 'files.json'), render(listFiles(pub)));
  const logs = [];
  const app = await createApp({ dataDir: path.join(root, 'data'), env: {}, log: m => logs.push(String(m)), modules, kdf: FAST_KDF, publicDir: pub, ...options });
  const broken = app.ctx.modules.find(m => !m.ok);
  if (broken) throw broken.error;
  const { port } = await app.start(0, '127.0.0.1');
  const setup = await request(port, 'POST', '/api/setup', { json: { password: PASSWORD } });
  if (setup.status !== 200) throw new Error(`test: založení trezoru ${setup.status}`);
  const token = setup.json.token;
  const client = {
    port, token,
    get: target => request(port, 'GET', target, { token }),
    post: (target, json = {}) => request(port, 'POST', target, { json, token }),
    put: (target, json) => request(port, 'PUT', target, { json, token }),
    del: target => request(port, 'DELETE', target, { token }),
    upload: (body, name, comp = 'private') => request(port, 'POST', `/api/blobs?comp=${comp}`, { body, token, headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } }),
    sudo: () => request(port, 'POST', '/api/potvrdit', { json: { password: PASSWORD }, token }),
  };
  return {
    app, ctx: app.ctx, port, logs, client, url: `http://${HOST}:${port}/`, root,
    stop: async () => { await app.stop(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); },
  };
}

export async function unlock(p) {
  await p.wait('.lock-card input[type=password]', 15_000);
  await p.fill('.lock-card input[type=password]', PASSWORD);
  await p.key('Enter');
  await p.wait('#nav', 15_000);
}

/** Přejde na adresu a počká, až se stránka vykreslí (zmizí „Načítám…“). */
export async function open(p, hash, ready) {
  // stejná adresa nevyvolá hashchange: stránka se překreslí přes router
  await p.ev(`(async()=>{if(location.hash===${JSON.stringify(hash)}){(await import('/js/core/router.js')).refresh()}else{location.hash=${JSON.stringify(hash)}}return true})()`);
  await until(() => p.ev(`(()=>{const b=document.querySelector('#main .page-b');return !!b && !b.querySelector(':scope > .loading') && b.childElementCount>0})()`), 10_000, `stránka ${hash}`);
  if (ready) await p.wait(ready, 10_000);
  await sleep(80);
}

/** Vodorovné posouvání a malé dotykové cíle na aktuální stránce. */
export async function layoutProblems(p, what, { touch = false } = {}) {
  const m = await p.ev(`(()=>{const d=document.documentElement,main=document.querySelector('#main');return {doc:d.scrollWidth-innerWidth,main:main.scrollWidth-main.clientWidth}})()`);
  const out = [];
  if (m.doc > 0 || m.main > 0) out.push(`${what}: vodorovné posouvání ${JSON.stringify(m)}`);
  if (touch) for (const s of await p.ev(SMALL_TARGETS)) out.push(`${what}: ${s}`);
  return out;
}

/** Na telefonu (dotyk) i na počítači: stránka se vejde a dotykové cíle mají aspoň 40 px. */
export async function checkSizes(p, hash, ready, { widths = [360, 1440] } = {}) {
  const problems = [];
  for (const w of widths) {
    const phone = w < 768;
    await p.size(w, phone ? 740 : 900, phone);
    await p.S('Emulation.setTouchEmulationEnabled', phone ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    await open(p, hash, ready);
    await sleep(150);
    problems.push(...await layoutProblems(p, `${w}px ${hash}`, { touch: phone }));
  }
  await p.S('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.size(1440, 900, false);
  return problems;
}

/** Vloží soubor do prvního pole pro výběr souborů (jako výběr v dialogu). */
export async function chooseFile(p, file, selector = '.filedrop input[type=file][multiple]') {
  const { result } = await p.S('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
  if (!result?.objectId) throw new Error(`test: pole ${selector} nenalezeno`);
  await p.S('DOM.setFileInputFiles', { files: [file], objectId: result.objectId });
}

/** Zamčení z rozhraní: obsah stránky zmizí z DOM. */
export async function lockAndCheck(p, secrets) {
  await p.ev(`import('/js/core/lock.js').then(m=>m.lockNow({full:false})).then(()=>true)`);
  await p.wait('.lock-card', 10_000);
  const left = await p.ev(`(()=>{const t=document.body.textContent;return ${JSON.stringify(secrets)}.filter(s=>t.includes(s))})()`);
  const blobs = await p.ev(`[...document.querySelectorAll('img')].filter(i=>i.src.startsWith('blob:')).length`);
  return { left, blobs, page: await p.count('#main .page-b') };
}
