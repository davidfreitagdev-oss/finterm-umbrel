// Seznam souborů, které server smí servírovat. Po každé změně složky public:  node moje/tools/files-json.mjs
//   --check  jen ověří a při rozdílu skončí chybou
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLIC_DIR = fileURLToPath(new URL('../../finterm-terminal/hooks/moje/public/', import.meta.url));
const NAME = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;

/** Relativní cesty všech souborů ve složce (s lomítky, seřazené), bez files.json. */
export function listFiles(dir = PUBLIC_DIR) {
  const out = [];
  const walk = (full, rel) => {
    for (const e of fs.readdirSync(full, { withFileTypes: true })) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (name === 'files.json') continue;
      if (!NAME.test(e.name)) throw new Error(`Název „${name}“ server neumí vydat. Použijte jen písmena bez diakritiky, číslice, tečku, pomlčku a podtržítko.`);
      if (e.isDirectory()) walk(path.join(full, e.name), name);
      else if (e.isFile()) out.push(name);
      else throw new Error(`„${name}“ není obyčejný soubor.`);
    }
  };
  walk(dir, '');
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const render = files => `${JSON.stringify(files, null, 1)}\n`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = path.join(PUBLIC_DIR, 'files.json');
  const text = render(listFiles());
  const old = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  if (process.argv.includes('--check')) {
    if (old !== text) { console.error('public/files.json neodpovídá složce, spusťte node moje/tools/files-json.mjs'); process.exit(1); }
  } else if (old !== text) {
    fs.writeFileSync(target, text);
    console.log(`public/files.json: ${JSON.parse(text).length} souborů`);
  }
}
