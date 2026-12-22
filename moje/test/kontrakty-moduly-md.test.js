// Dokumentace kontraktů odpovídá kódu: tabulka `ctx.api` v docs/MODULY.md kap. 1 uvádí přesně funkce, které moduly
// vystavují v `ctx.api.<modul> = {…}` (lib/mod/*.js), a u každé správný modul ve sloupci „Poskytuje“.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOD = path.join(ROOT, '..', 'finterm-terminal/hooks/moje/lib/mod');
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').trim();

/** Z kódu: {'dokumenty.add': 'dokumenty', 'terminy.upsert': 'ukoly', …} (funkce → soubor modulu). */
export function apiInCode(dir = MOD) {
  const out = new Map();
  const files = [];
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) { for (const g of fs.readdirSync(p)) if (g.endsWith('.js')) files.push([f, path.join(p, g)]); } else if (f.endsWith('.js')) files.push([f.slice(0, -3), p]);
  }
  for (const [mod, p] of files) {
    const src = fs.readFileSync(p, 'utf8');
    for (const m of src.matchAll(/ctx\.api\.([a-z]+)\s*=\s*\{([^}]*)\}/g)) {
      for (const part of m[2].split(',').map(s => s.trim()).filter(Boolean)) out.set(`${m[1]}.${part.split(':')[0].trim()}`, mod);
    }
  }
  return out;
}

/** Z dokumentace: tabulka pod nadpisem „### `ctx.api`“ → {'dokumenty.add': 'dokumenty', …}. */
export function apiInDocs(file = path.join(ROOT, 'docs/MODULY.md')) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex(l => l.startsWith('### `ctx.api`'));
  assert.ok(start >= 0, 'v MODULY.md chybí oddíl ### `ctx.api`');
  const out = new Map();
  let inTable = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('#') || (inTable && !line.startsWith('|'))) break;
    if (!line.startsWith('|')) continue;
    inTable = true;
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map(s => s.trim());
    if (cells[0] === 'Funkce' || /^-+$/.test(cells[0])) continue;
    const provider = plain(cells[1] ?? '');
    for (const code of cells[0].matchAll(/`([^`]+)`/g)) {
      for (const m of code[1].matchAll(/\b([a-z]+)\.([a-zA-Z]+)\(/g)) out.set(`${m[1]}.${m[2]}`, provider);
    }
  }
  return out;
}

test('MODULY.md kap. 1: tabulka ctx.api uvádí přesně funkce z ctx.api.<modul> = {…} a správného poskytovatele', () => {
  const code = apiInCode(), docs = apiInDocs();
  assert.ok(code.size >= 20, `v kódu jsem našel jen ${code.size} funkcí ctx.api`);
  const missing = [...code.keys()].filter(k => !docs.has(k)).sort();
  const extra = [...docs.keys()].filter(k => !code.has(k)).sort();
  const wrong = [...code].filter(([k, mod]) => docs.has(k) && docs.get(k) !== mod).map(([k, mod]) => `${k}: kód ${mod}, docs ${docs.get(k)}`);
  assert.deepEqual({ missing, extra, wrong }, { missing: [], extra: [], wrong: [] });
});
