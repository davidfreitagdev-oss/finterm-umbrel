// Přibalená data o analytech, prevenci a očkování. Jen se čtou; soubory spravuje podklad v lib/data.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data');

let cache = null;

function read(name) {
  return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
}

/** {analytes, analyteMeta, prevention, preventionMeta, vaccines, vaccineMeta}; načte se jednou. */
export function loadData() {
  if (cache) return cache;
  const a = read('analyty.json');
  const p = read('prevence.json');
  const o = read('ockovani.json');
  cache = Object.freeze({
    analytes: a.analytes,
    analyteMeta: a.meta,
    prevention: p.items,
    preventionMeta: p.meta,
    vaccines: o.items,
    vaccineMeta: o.meta,
  });
  return cache;
}
