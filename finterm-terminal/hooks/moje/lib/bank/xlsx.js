// XLSX bez knihoven: vlastní čtení ZIP (jen node:zlib) s limity proti „zip bombám“ a první list jako pole řádků.
import zlib from 'node:zlib';
import { ImportError, excelDate, headerKey } from './text.js';
import { all, deepText, parseXml, text } from './xml.js';

export const ZIP_LIMITS = Object.freeze({ maxEntries: 2000, maxEntry: 30 * 1024 * 1024, maxTotal: 60 * 1024 * 1024, maxRatio: 400 });

const bad = why => new ImportError('ZIP_INVALID', `Soubor XLSX nejde přečíst (${why}).`);
const bomb = () => new ImportError('ZIP_TOO_LARGE', 'Soubor XLSX je po rozbalení příliš velký. Stáhněte z bankovnictví kratší období nebo CSV.');

/**
 * Seznam položek ZIP; obsah se rozbalí až na požádání `read(name)`. Velikosti se berou z centrálního adresáře
 * a ověřují se i při rozbalení (maxOutputLength), takže podvržená hlavička limit neobejde.
 */
export function openZip(buf, limits = ZIP_LIMITS) {
  const min = Math.max(0, buf.length - 22 - 65_535);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw bad('chybí konec archivu');
  const count = buf.readUInt16LE(eocd + 10), dirSize = buf.readUInt32LE(eocd + 12), dirStart = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirStart === 0xffffffff) throw bad('ZIP64 není podporovaný');
  if (count > limits.maxEntries) throw bomb();
  if (dirStart + dirSize > eocd) throw bad('poškozený adresář');
  const entries = new Map();
  let p = dirStart, declared = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad('poškozený adresář');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), packed = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), offset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw bad('šifrovaný archiv');
    if (size > limits.maxEntry || (declared += size) > limits.maxTotal) throw bomb();
    entries.set(name, { method, packed, size, offset });
  }
  let used = 0;
  function read(name) {
    const e = entries.get(name);
    if (!e) return null;
    if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) throw bad('poškozená položka');
    const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    if (start + e.packed > buf.length) throw bad('useknutý archiv');
    const data = buf.subarray(start, start + e.packed);
    let out;
    if (e.method === 0) out = data;
    else if (e.method === 8) {
      if (e.size > Math.max(e.packed, 1) * limits.maxRatio) throw bomb();
      try { out = zlib.inflateRawSync(data, { maxOutputLength: Math.min(limits.maxEntry, e.size || limits.maxEntry) }); } catch (x) {
        if (x?.code === 'ERR_BUFFER_TOO_LARGE' || x instanceof RangeError) throw bomb();
        throw bad('poškozená data');
      }
    } else throw bad('nepodporovaná komprese');
    if (out.length !== e.size) throw bad('nesouhlasí velikost');
    if ((used += out.length) > limits.maxTotal) throw bomb();
    return out;
  }
  return { names: [...entries.keys()], read };
}

const MAX_CELLS = 3_000_000; // 50 000 řádků výpisu × 60 sloupců

const columnIndex = ref => [...String(ref ?? '').replace(/\d/g, '').toUpperCase()].reduce((a, c) => a * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** První list sešitu jako pole řádků textů. Sériová data ve sloupcích s datem se převedou na 'RRRR-MM-DD hh:mm:ss'. */
export function readXlsx(buf, limits = ZIP_LIMITS) {
  const zip = openZip(buf, limits);
  const xml = name => { const b = zip.read(name); return b ? parseXml(b.toString('utf8')) : null; };
  const shared = xml('xl/sharedStrings.xml');
  const strings = shared ? all(shared, 'sst/si').map(deepText) : [];
  let sheetPath = null;
  const book = xml('xl/workbook.xml'), rels = xml('xl/_rels/workbook.xml.rels');
  const first = book && all(book, 'workbook/sheets/sheet')[0];
  if (first && rels) {
    const target = all(rels, 'Relationships/Relationship').find(r => r.a.Id === first.a.id)?.a.Target;
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`.replace(/\/\.\//g, '/');
  }
  if (!sheetPath || !zip.names.includes(sheetPath)) sheetPath = zip.names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))[0];
  if (!sheetPath) throw bad('sešit nemá list');
  const sheet = xml(sheetPath);
  // řídké buňky (jedna buňka ve sloupci ALL na řádek) by z malého souboru udělaly statisíce hustých řádků po 1 001 prvcích
  let cells = 0;
  const rows = all(sheet, 'worksheet/sheetData/row').map(r => {
    const out = [];
    for (const c of all(r, 'c')) {
      const i = columnIndex(c.a.r);
      if (i < 0 || i > 1000) continue;
      const v = text(c, 'v');
      out[i] = c.a.t === 's' ? strings[Number(v)] ?? '' : c.a.t === 'inlineStr' ? deepText(c) : c.a.t === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v ?? '';
    }
    if ((cells += out.length) > MAX_CELLS) throw bomb();
    return Array.from(out, x => x ?? '');
  });
  const header = rows.findIndex(r => r.some(c => /datum|date/.test(headerKey(c))) && r.some(c => /castka|amount|objem/.test(headerKey(c))));
  if (header >= 0) {
    const dateCols = new Set(rows[header].flatMap((c, i) => (/datum|date/.test(headerKey(c)) ? [i] : [])));
    for (const r of rows.slice(header + 1)) for (const i of dateCols) if (/^\d{4,6}(\.\d+)?$/.test(r[i] ?? '')) r[i] = excelDate(r[i]) ?? r[i];
  }
  return rows;
}
