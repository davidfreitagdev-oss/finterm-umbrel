// Vstup importu: druh souboru podle obsahu (ne přípony), kódování, rozpoznání banky a kontroly výpisu.
import { ImportError, decode, hasCents } from './text.js';
import { analyzeUnknown, detectCsv, detectRows, parseKnown, parseMapped, splitCsv, MAX_ROWS } from './csv.js';
import { isAbo, parseAbo } from './abo.js';
import { parseXml } from './xml.js';
import { isCsobTxt, parseCamt, parseCsobTxt, parseMoneta } from './formats.js';
import { readXlsx } from './xlsx.js';

export const MAX_FILE = 10 * 1024 * 1024;

/**
 * Bajty souboru → jeden z výsledků:
 *  {type:'statements', format, bank, encoding, statements:[…]}
 *  {type:'mapping', encoding, delimiter, headerIndex, header, sample, fingerprint, suggestion}  (neznámý CSV)
 *  {type:'pdf'}                                                                                  (jen přes AI počítač)
 * `profiles` = uložená přiřazení sloupců podle otisku hlavičky. Chyba = ImportError s českou hláškou.
 */
export function parseFile(buf, { profiles = [] } = {}) {
  if (!buf?.length) throw new ImportError('EMPTY', 'Soubor je prázdný.');
  if (buf.length > MAX_FILE) throw new ImportError('TOO_LARGE', 'Soubor je větší než 10 MB. Stáhněte z bankovnictví kratší období.');
  if (buf[0] === 0x50 && buf[1] === 0x4b) return finish(fromRows(readXlsx(buf)), 'xlsx');
  if (buf.subarray(0, 1024).toString('latin1').includes('%PDF-')) return { type: 'pdf' };
  const { text, encoding } = decode(buf);
  const body = text.replace(/^﻿/, '').trimStart();
  if (body.startsWith('<')) {
    const root = parseXml(body);
    const name = root.d[0]?.n;
    if (name === 'Document') return finish({ statements: parseCamt(root), format: 'camt053' }, encoding);
    if (name === 'statement') return finish({ statements: parseMoneta(root), format: 'moneta-xml' }, encoding);
    throw new ImportError('UNKNOWN_XML', 'Tento druh XML aplikace nezná. Podporované jsou výpisy camt.053 a XML z MONETA.');
  }
  if (isAbo(body)) return finish({ statements: parseAbo(body), format: 'abo' }, encoding);
  if (isCsobTxt(body)) return finish({ statements: parseCsobTxt(body), format: 'csob-txt' }, encoding);
  const known = detectCsv(text);
  if (known) return finish({ statements: [parseKnown(known)], format: known.profile.id, bank: known.profile.bank }, encoding);
  const unknown = analyzeUnknown(text);
  const saved = profiles.find(p => p.fingerprint === unknown.fingerprint);
  if (saved) {
    const st = parseMapped(unknown.rows, unknown.headerIndex, saved);
    return finish({ statements: [st], format: 'csv-vlastni', profileId: saved.id ?? null }, encoding);
  }
  const { rows: _rows, ...rest } = unknown;
  return { type: 'mapping', encoding, ...rest };
}

/** Neznámý CSV podle přiřazení z obrazovky (znovu z bajtů, nic z prvního čtení se nepamatuje). */
export function parseWithMapping(buf, mapping) {
  const { text, encoding } = decode(buf);
  const rows = splitCsv(text, mapping.delimiter);
  if (!Number.isInteger(mapping.headerIndex) || mapping.headerIndex < 0 || mapping.headerIndex >= rows.length) throw new ImportError('MAPPING', 'Řádek hlavičky v souboru není.');
  if (rows.length > MAX_ROWS + 50) throw new ImportError('TOO_MANY_ROWS', 'Soubor má příliš mnoho řádků.');
  return finish({ statements: [parseMapped(rows, mapping.headerIndex, mapping)], format: 'csv-vlastni' }, encoding);
}

function fromRows(rows) {
  const hit = detectRows(rows);
  if (!hit) throw new ImportError('UNKNOWN_FORMAT', 'Sešit XLSX nemá známé sloupce výpisu. Stáhněte z bankovnictví CSV.');
  return { statements: [parseKnown({ ...hit, rows })], format: `xlsx-${hit.profile.id}`, bank: hit.profile.bank };
}

/** Rozdělí výpis bez čísla účtu podle měn (Revolut má v jednom souboru víc měn), doplní kontroly. */
function finish({ statements, format, bank = null, profileId = null }, encoding) {
  const out = [];
  for (const st of statements) {
    const currencies = [...new Set(st.txns.map(t => t.currency))];
    if (!st.account && currencies.length > 1) {
      for (const c of currencies) out.push({ ...st, currency: c, txns: st.txns.filter(t => t.currency === c), skipped: c === currencies[0] ? st.skipped : [], opening: null, closing: null });
    } else out.push({ ...st, currency: st.currency ?? currencies[0] ?? null });
  }
  for (const st of out) {
    st.bank ??= bank;
    const bad = [st.currency, ...st.txns.map(t => t.currency)].find(c => c && !hasCents(c));
    if (bad) throw new ImportError('CURRENCY', `Měnu ${bad} (bez haléřů) aplikace zatím neumí. Pohyby v této měně vynechte z exportu.`);
    st.check = checkStatement(st);
  }
  if (!out.length || out.every(s => !s.txns.length && !s.skipped.length)) throw new ImportError('NO_TXNS', 'Ve výpisu nejsou žádné pohyby.');
  return { type: 'statements', format, bank, encoding: encoding ?? 'xlsx', profileId, statements: out };
}

/**
 * Kontroly před uložením: počáteční zůstatek + součet pohybů = konečný (když soubor zůstatky má), počet položek
 * proti hlavičce a průběžné zůstatky (Revolut, Wise). Nesoulad zůstatků import zastaví, ostatní jen upozorní.
 */
export function checkStatement(st) {
  const sum = st.txns.reduce((a, t) => a + t.amount, 0);
  const out = { balance: null, diff: null, count: null, running: null };
  if (Number.isInteger(st.opening) && Number.isInteger(st.closing)) {
    out.diff = st.opening + sum - st.closing;
    out.balance = out.diff === 0;
  }
  if (st.expectedCount !== null && st.expectedCount !== undefined) out.count = st.expectedCount === st.txns.length + st.skipped.length || st.expectedCount === st.txns.length;
  out.running = runningCheck(st.txns);
  return out;
}

/** Průběžné zůstatky souhlasí v pořadí souboru nebo v obráceném (Wise řadí od nejnovějšího)? null = nejde ověřit. */
export function runningCheck(txns) {
  const groups = new Map();
  for (const t of txns) {
    const g = t.balanceGroup ?? t.currency;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(t);
  }
  let checked = false;
  for (const list of groups.values()) {
    if (list.filter(t => Number.isInteger(t.balance)).length < 2) continue;
    checked = true;
    const fits = order => {
      let last = null, since = 0;
      for (const t of order) {
        since += t.amount;
        if (!Number.isInteger(t.balance)) continue;
        if (last !== null && last + since !== t.balance) return false;
        last = t.balance;
        since = 0;
      }
      return true;
    };
    // v obráceném pořadí patří zůstatek k poslednímu pohybu svého řádku, proto se pohyby řádku drží pohromadě
    if (!fits(list) && !fits(reverseRows(list))) return false;
  }
  return checked ? true : null;
}

function reverseRows(list) {
  const rows = [];
  for (const t of list) {
    if (rows.length && !Number.isInteger(rows.at(-1).at(-1).balance)) rows.at(-1).push(t);
    else rows.push([t]);
  }
  return rows.reverse().flat();
}
