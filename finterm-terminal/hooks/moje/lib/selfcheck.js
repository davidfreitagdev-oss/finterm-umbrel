// Samokontrola provozu (SPEC kap. Úložiště): neutrální ano/ne bez cest a bez obsahu.
// Jádro ji spočítá po startu a znovu na žádost přihlášeného (GET /api/nastaveni/bezpecnost).
// null = na této platformě nejde zjistit (Windows při vývoji, chybějící /proc).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const POSIX = process.platform !== 'win32';
const CODE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // hooks/moje, v kontejneru /app
const MAX_ENTRIES = 50_000; // procházení datové složky má strop; nad něj se výsledek nehlásí jako jistý

async function writable(dir) {
  try { await fsp.access(dir, fs.constants.W_OK); return true; } catch { return false; }
}

/** Všechny složky 0700 a soubory 0600 (bez práv pro skupinu a ostatní)? null = nejde zjistit nebo příliš mnoho položek. */
async function privateTree(root) {
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let list;
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { return null; }
    for (const d of list) {
      if (++seen > MAX_ENTRIES) return null;
      const p = path.join(dir, d.name);
      let st;
      try { st = await fsp.lstat(p); } catch { continue; } // mezitím smazaný dočasný soubor
      if (st.mode & 0o077) return false;
      if (st.isDirectory()) stack.push(p);
    }
  }
  return true;
}

/** Kořen souborového systému připojený jen pro čtení (read_only v docker-compose)? */
async function rootReadOnly() {
  try {
    const mounts = await fsp.readFile('/proc/self/mounts', 'utf8');
    const root = mounts.split('\n').map(l => l.split(' ')).filter(f => f[1] === '/').at(-1);
    return root ? root[3].split(',').includes('ro') : null;
  } catch { return null; }
}

/**
 * → {dataDirPrivate, filesPrivate, notRoot, codeReadOnly, rootReadOnly, compactionOk}, každé true/false/null.
 * `compactionFailing` = počet kolekcí, jejichž poslední zhuštění selhalo (událost store:compaction).
 */
export async function selfCheck({ dataDir, compactionFailing = 0, codeDir = CODE_DIR }) {
  let dataDirPrivate = null;
  if (POSIX) { try { dataDirPrivate = ((await fsp.stat(dataDir)).mode & 0o077) === 0; } catch { dataDirPrivate = false; } }
  return {
    dataDirPrivate,
    filesPrivate: POSIX ? await privateTree(dataDir) : null,
    notRoot: typeof process.getuid === 'function' ? process.getuid() !== 0 : null,
    codeReadOnly: !(await writable(codeDir)) && !(await writable(path.join(codeDir, 'lib'))),
    rootReadOnly: POSIX ? await rootReadOnly() : null,
    compactionOk: compactionFailing === 0,
  };
}

/** Zaregistruje trasu a sledování zhuštění; výsledek po startu se spočítá jednou a zapíše jen do logu (bez cest). */
export function registerSelfCheck(ctx) {
  const failing = new Set();
  ctx.on('store:compaction', ev => { if (ev?.ok) failing.delete(ev.collection); else if (ev?.collection) failing.add(ev.collection); });
  const run = () => selfCheck({ dataDir: ctx.dataDir, compactionFailing: failing.size });
  // po startu: jen souhrn do logu, ať je problém vidět i bez otevření Nastavení
  setImmediate(() => {
    run().then(r => {
      const bad = Object.entries(r).filter(([, v]) => v === false).map(([k]) => k);
      if (bad.length) ctx.log(`samokontrola: nesplněno ${bad.join(', ')}`);
    }, () => {});
  }).unref?.();
  ctx.route('GET', '/api/nastaveni/bezpecnost', async () => ({ checkedAt: new Date(ctx.clock()).toISOString(), ...(await run()) }));
}
