// Kontrakt stránka ↔ modul: každá stránka s odznakem (registerPage … badge) volá trasu, kterou registruje právě
// serverový modul té stránky, a odznak dostane jen čísla (žádný text z dat). Každý modul běží sám, takže trasa
// nesmí záviset na jiném modulu. Data jsou vymyšlená.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import modules from '../../finterm-terminal/hooks/moje/lib/modules.js';
import { createTestApp } from './helpers.js';

const PAGES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../finterm-terminal/hooks/moje/public/js/pages');

/** Stránky s odznakem: {file, id, module, paths} podle zdrojového kódu stránky. */
function badgedPages() {
  const out = [];
  for (const file of fs.readdirSync(PAGES).filter(f => f.endsWith('.js')).sort()) {
    const src = fs.readFileSync(path.join(PAGES, file), 'utf8');
    for (const m of src.matchAll(/registerPage\(\{([\s\S]*?)\n\s*\}\);/g)) {
      const body = m[1];
      const at = body.search(/\bbadge\s*:/);
      if (at < 0) continue;
      const id = body.match(/\bid:\s*'([^']+)'/)?.[1];
      const explicit = body.match(/\bmodule:\s*(null|'([^']+)')/);
      const module = explicit ? (explicit[1] === 'null' ? null : explicit[2]) : id;
      // tělo odznaku: od `badge:` po další klíč nebo metodu na úrovni registerPage, nebo konec bloku
      const rest = body.slice(at);
      const end = rest.slice(1).search(/\n {2}(?:async\s+)?[a-zA-Z]+\s*[:(]/);
      const fn = end < 0 ? rest : rest.slice(0, end + 1);
      const paths = [...fn.matchAll(/api\.get\(\s*'([^']+)'/g)].map(x => x[1]);
      out.push({ file, id, module, paths });
    }
  }
  return out;
}

/** Všechny listy odpovědi (čísla, texty, …) s cestou. */
function leaves(v, at = '') {
  if (v === null || typeof v !== 'object') return [[at, v]];
  return Object.entries(v).flatMap(([k, x]) => leaves(x, `${at}.${k}`));
}

const PAGES_WITH_BADGE = badgedPages();

test('odznaky: seznam stránek s odznakem je načtený ze zdrojů stránek', () => {
  const ids = PAGES_WITH_BADGE.map(p => p.id).sort();
  // pojistka proti tichému rozbití rozboru zdrojů: tyto stránky odznak mají
  for (const id of ['cesty', 'dokumenty', 'posta', 'ukoly', 'zdravi']) assert.ok(ids.includes(id), `stránka ${id} má mít odznak (${ids.join(', ')})`);
  for (const p of PAGES_WITH_BADGE) {
    assert.ok(p.paths.length > 0, `${p.file}: odznak nevolá žádnou trasu přes api.get`);
    assert.ok(p.module, `${p.file}: stránka s odznakem musí patřit serverovému modulu`);
  }
});

for (const page of PAGES_WITH_BADGE) {
  test(`odznak stránky ${page.id}: trasu má modul ${page.module} sám a vrací jen čísla`, async t => {
    const mod = modules.find(m => m.name === page.module);
    assert.ok(mod, `serverový modul ${page.module} neexistuje`);
    const a = await createTestApp({ modules: [mod] });
    t.after(a.close);
    await a.setup();
    for (const p of page.paths) {
      const r = await a.get(`/api${p}`);
      assert.equal(r.status, 200, `GET /api${p} → ${r.status} ${JSON.stringify(r.json)}`);
      const bad = leaves(r.json).filter(([, v]) => !(v === null || (Number.isInteger(v) && v >= 0)));
      assert.deepEqual(bad, [], `GET /api${p} smí vracet jen nezáporná celá čísla nebo null`);
    }
  });
}

test('odznak bez modulu: trasa chybí (404), stránku proto rozhraní nevolá', async t => {
  const a = await createTestApp({ modules: [] });
  t.after(a.close);
  await a.setup();
  for (const page of PAGES_WITH_BADGE) {
    for (const p of page.paths) assert.equal((await a.get(`/api${p}`)).status, 404, `/api${p} bez modulu ${page.module}`);
  }
});
