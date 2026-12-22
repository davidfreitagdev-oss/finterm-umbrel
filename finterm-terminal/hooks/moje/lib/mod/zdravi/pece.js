// Import přehledu vykázané péče od pojišťovny (CSV s rozpoznáním sloupců nebo ručním přiřazením) a balíčku FHIR (JSON).
// Žádná pojišťovna pevný strojový formát nezveřejňuje, proto se sloupce poznávají podle názvů a uživatel je může přiřadit sám.
// Výsledkem je návrh skupin (den + zařízení) k hromadnému potvrzení; nic se neukládá samo. Celé řádky souboru se neukládají
// (mohou obsahovat rodné číslo jako číslo pojištěnce). Text ze souboru je cizí: každá buňka projde cleanText.
import { createHash } from 'node:crypto';
import { HttpError, cleanText, isDay, localDay, normText } from '../../util.js';

export const MAX_ROWS = 20_000;
export const MAX_GROUPS = 5_000;
const MAX_COLS = 60;
const CELL = 300;
const MAX_PROCEDURES = 200;
const MAX_PARTS = 500;
const MAX_KEYS = 2_000;

const sha = s => createHash('sha256').update(s).digest('hex');

/** Text souboru: UTF-8 (i s BOM), UTF-16 LE s BOM, jinak Windows-1250, jak ho ukládají české programy. */
export function decodeText(buf) {
  let b = Buffer.from(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { /* jiné kódování */ }
  try { return new TextDecoder('windows-1250').decode(b); } catch { return b.toString('latin1'); }
}

/** CSV s uvozovkami podle RFC 4180; vrací pole řádků (pole buněk). */
export function parseCsv(text, delim) {
  const rows = [];
  // blank = buňka zatím jen z bílých znaků (dřív cell.trim() u každé uvozovky = kvadratický čas)
  let row = [], cell = '', quoted = false, blank = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
      continue;
    }
    if (c === '"' && blank) { quoted = true; cell = ''; blank = false; } else if (c === delim) { if (row.length < MAX_COLS) row.push(cell); cell = ''; blank = true; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      if (row.length < MAX_COLS) row.push(cell);
      cell = ''; blank = true;
      if (row.some(x => x.trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > MAX_ROWS + 20) break;
    } else { if (row.length < MAX_COLS) cell += c; if (blank && !/\s/.test(c)) blank = false; }
  }
  if (row.length < MAX_COLS) row.push(cell);
  if (row.some(x => x.trim() !== '')) rows.push(row);
  return rows.map(r => r.slice(0, MAX_COLS).map(x => cleanText(x).trim().slice(0, CELL)));
}

export function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim()).slice(0, 12).map(l => l.replace(/"[^"]*"/g, ''));
  let best = ';', bestScore = 0;
  for (const d of [';', '\t', ',', '|']) {
    const counts = lines.map(l => l.split(d).length - 1);
    const common = counts.filter(c => c > 0);
    if (!common.length) continue;
    const mode = common.sort((a, b) => common.filter(x => x === b).length - common.filter(x => x === a).length)[0];
    const score = counts.filter(c => c === mode).length * Math.min(mode, 10);
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

const ROLES = {
  date: ['datum', 'datum poskytnuti', 'datum poskytnuti pece', 'datum osetreni', 'datum vykonu', 'datum provedeni', 'datum od', 'den', 'od'],
  icp: ['icp', 'ic p', 'icz', 'cislo pracoviste', 'ic pracoviste', 'kod pracoviste', 'ico'],
  provider: ['poskytovatel', 'nazev poskytovatele', 'poskytovatel pece', 'zdravotnicke zarizeni', 'zarizeni', 'pracoviste', 'nazev pracoviste', 'lekar'],
  specialty: ['odbornost', 'odb', 'kod odbornosti', 'nazev odbornosti'],
  code: ['kod vykonu', 'kod polozky', 'kod', 'vykon', 'cislo vykonu'],
  name: ['nazev vykonu', 'popis vykonu', 'nazev polozky', 'popis', 'text', 'nazev'],
  count: ['pocet', 'pocet vykonu', 'mnozstvi', 'ks'],
  amount: ['castka', 'castka kc', 'kc', 'uhrada', 'uhrada kc', 'cena', 'hodnota', 'body', 'pocet bodu'],
  kind: ['druh pece', 'druh vykazane pece', 'typ pece', 'druh', 'typ'],
};
export const ROLE_NAMES = Object.keys(ROLES);

const headerKey = s => normText(s).replace(/[^a-z0-9]+/g, ' ').trim();

/** Přiřadí sloupcům role podle názvů. Přesná shoda má přednost před částečnou, delší název před kratším. */
export function guessMapping(header) {
  const scores = [];
  header.forEach((h, col) => {
    const k = headerKey(h);
    if (!k) return;
    for (const [role, syns] of Object.entries(ROLES)) {
      for (const s of syns) {
        if (k === s) scores.push({ col, role, score: 1000 + s.length });
        else if (k.startsWith(`${s} `) || k.endsWith(` ${s}`) || k.includes(` ${s} `)) scores.push({ col, role, score: s.length });
      }
    }
  });
  scores.sort((a, b) => b.score - a.score);
  const mapping = {}, used = new Set();
  for (const { col, role } of scores) {
    if (mapping[role] !== undefined || used.has(col)) continue;
    mapping[role] = col;
    used.add(col);
  }
  return mapping;
}

/** Den ze zápisu „3. 11. 2026“, „03.11.2026“, „2026-11-03“, „3/11/2026“ (i s časem za ním). */
export function parseDay(s) {
  const t = String(s ?? '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (m) return day(m[1], m[2], m[3]);
  m = /^(\d{1,2})\s*[./]\s*(\d{1,2})\s*[./]\s*(\d{4})(?!\d)/.exec(t);
  if (m) return day(m[3], m[2], m[1]);
  return null;
}
const day = (y, mo, d) => { const s = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; return isDay(s) ? s : null; };

/** Číslo z českého zápisu („-1 234,50“, „1.234,50“, „−12“); prázdné = null. */
export function parseNumber(s) {
  let t = String(s ?? '').normalize('NFKC').replace(/[\s ]/g, '').replace(/kč|czk|bodů|body|b\.?$/gi, '').replace('−', '-');
  if (!t) return null;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, '');
  t = t.replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

function special(kind, name) {
  const t = normText(`${kind ?? ''} ${name ?? ''}`);
  if (/kapitac/.test(t)) return 'kapitace';
  if (/agregovan/.test(t)) return 'agregace';
  if (/regulacni poplatek|poplatek za|doplatek/.test(t)) return 'poplatek';
  if (/^(?:leky|lek|lecive pripravky|lecivo|lekarna|recepty?|vydej leku|zdravotnicke prostredky)(?: |$)/.test(normText(kind ?? ''))) return 'lek';
  return null;
}

const vysetreni = (specialty, procedures) => /laborator|radiolog|biochem|hematolog|mikrobiolog|zobrazov/.test(normText(specialty))
  || (procedures.length > 0 && procedures.every(p => /^(8|9)\d{4}$/.test(p.code ?? '')));

const round2 = v => Math.round(v * 100) / 100;

/**
 * Z tabulky udělá návrh skupin (den + pracoviště). `known` = klíče řádků zapsaných dřívějšími importy (i těch v koši).
 * Klíč řádku je sha256(den|IČP|kód|počet|částka) a pořadí stejného řádku v souboru. Pojišťovna v klíči není: výběr
 * pojišťovny je nepovinný a stejný soubor s ní i bez ní nesmí dát dvě návštěvy.
 * Každý výkon nese své řádky (`parts`), takže pozdější přehled téhož dne doplní jen nové řádky a storno (záporný řádek)
 * dříve zapsaného výkonu se nabídne jako oprava (`state:'storno'`, skupina `correction`).
 * Bez rozpoznaných sloupců vyhodí 422 MAPPING s ukázkou prvních řádků, aby šlo sloupce přiřadit ručně.
 */
export function careFromTable(rows, { mapping: manual = null, known = new Set(), preventionCodes = new Map() } = {}) {
  if (!rows.length) throw new HttpError(422, 'Soubor neobsahuje žádné řádky.', { code: 'EMPTY' });
  let headerRow = 0, mapping;
  if (manual) {
    headerRow = Number.isInteger(manual.headerRow) ? manual.headerRow : -1;
    mapping = Object.fromEntries(ROLE_NAMES.filter(r => Number.isInteger(manual[r])).map(r => [r, manual[r]]));
  } else {
    let best = null;
    rows.slice(0, 15).forEach((r, i) => {
      const m = guessMapping(r);
      const n = Object.keys(m).length;
      if (m.date !== undefined && n >= 2 && (!best || n > best.n)) best = { i, m, n };
    });
    if (best) { headerRow = best.i; mapping = best.m; }
  }
  if (!mapping || mapping.date === undefined || (mapping.code === undefined && mapping.provider === undefined && mapping.icp === undefined && mapping.name === undefined)) {
    throw Object.assign(new HttpError(422, 'Sloupce souboru se nepodařilo rozpoznat. Přiřaďte je prosím ručně.', { code: 'MAPPING' }), {
      extra: { preview: rows.slice(0, 6).map(r => r.slice(0, 20)), columns: Math.min(MAX_COLS, Math.max(...rows.slice(0, 6).map(r => r.length))) },
    });
  }
  const header = headerRow >= 0 ? rows[headerRow] : [];
  const body = rows.slice(headerRow + 1, headerRow + 1 + MAX_ROWS);
  const cell = (r, role) => (mapping[role] !== undefined ? (r[mapping[role]] ?? '').trim() : '');
  const skipped = { bezData: 0, zvlastni: 0, opravy: 0, duplicity: 0 };

  // řádky se stejným dnem, pracovištěm a kódem se sečtou: oprava (záporný řádek) tak zruší původní výkon
  const lines = new Map(), seen = new Map();
  for (const r of body) {
    const date = parseDay(cell(r, 'date'));
    if (!date) { skipped.bezData++; continue; }
    const code = cell(r, 'code').replace(/\s+/g, '').toUpperCase().slice(0, 12) || null;
    const name = cell(r, 'name') || null;
    const provider = cell(r, 'provider') || null;
    const icp = cell(r, 'icp').replace(/\s+/g, '').slice(0, 20) || null;
    const specialty = cell(r, 'specialty') || null;
    const kind = cell(r, 'kind') || null;
    if (special(kind, name)) { skipped.zvlastni++; continue; }
    const count = parseNumber(cell(r, 'count')) ?? 1;
    const amount = parseNumber(cell(r, 'amount'));
    const base = sha(`${date}|${icp ?? ''}|${code ?? ''}|${count}|${amount ?? ''}`);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const key = `${base.slice(0, 40)}-${n}`;
    const lk = `${date}|${icp ?? normText(provider ?? '')}|${code ?? normText(name ?? '')}`;
    const line = lines.get(lk) ?? { date, code, name, provider, icp, specialty, count: 0, amount: null, parts: [], negative: false };
    line.count += count;
    if (amount !== null) line.amount = round2((line.amount ?? 0) + amount);
    if (count < 0 || (amount !== null && amount < 0)) line.negative = true;
    line.name ??= name; line.provider ??= provider; line.specialty ??= specialty;
    line.parts.push({ key, count, amount });
    lines.set(lk, line);
  }

  const groups = new Map();
  for (const line of lines.values()) {
    const old = line.parts.filter(p => known.has(p.key));
    const fresh = line.parts.filter(p => !known.has(p.key));
    // výkon zrušený stornem v témž souboru a dřív nezapsaný: není co zapsat ani opravit
    if (line.count <= 0 && !old.length) { skipped.opravy++; continue; }
    if (line.negative) skipped.opravy++;
    const delta = fresh.reduce((s, p) => s + p.count, 0);
    const state = !fresh.length ? 'znamy' : old.length && (delta < 0 || line.count <= 0) ? 'storno' : 'novy';
    const gk = `${line.date}|${line.icp ?? normText(line.provider ?? '')}`;
    let g = groups.get(gk);
    if (!g) {
      if (groups.size >= MAX_GROUPS) break;
      g = { id: sha(gk).slice(0, 24), kind: 'udalost', date: line.date, provider: line.provider, icp: line.icp, specialty: line.specialty, procedures: [], prevention: [] };
      groups.set(gk, g);
    }
    g.provider ??= line.provider;
    g.specialty ??= line.specialty;
    g.procedures.push({ code: line.code, name: line.name, count: line.count, amount: line.amount, state, parts: line.parts.slice(0, MAX_PARTS) });
    const prev = line.count > 0 && line.code && preventionCodes.get(line.code);
    if (prev && !g.prevention.includes(prev)) g.prevention.push(prev);
  }
  const out = [...groups.values()].map(g => {
    const procedures = g.procedures.slice(0, MAX_PROCEDURES);
    const keys = procedures.flatMap(p => p.parts.map(x => x.key)).slice(0, MAX_KEYS);
    const knownN = keys.filter(k => known.has(k)).length;
    const live = procedures.filter(p => p.count > 0);
    const amounts = live.filter(p => p.amount !== null);
    const type = vysetreni(g.specialty, live.length ? live : procedures) ? 'vysetreni' : 'navsteva';
    const title = g.provider || (g.specialty ? `Péče – ${g.specialty}` : 'Vykázaná péče');
    return {
      ...g, type, title: title.slice(0, 200), procedures, keys, known: knownN, already: knownN > 0 && knownN === keys.length,
      amount: amounts.length ? round2(amounts.reduce((s, p) => s + p.amount, 0)) : null,
      correction: procedures.some(p => p.state === 'storno'),
    };
  }).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  skipped.duplicity = out.filter(g => g.already).length;
  return { format: 'csv', columns: header.slice(0, MAX_COLS), mapping: { headerRow, ...mapping }, rows: body.length, skipped, groups: out };
}

const text = (v, max = 300) => { const t = typeof v === 'string' ? cleanText(v).trim() : ''; return t ? t.slice(0, max) : null; };
/** Den z FHIR: čas se zónou („…T23:30:00Z“, „…+02:00“) převede na den v Praze, samotné datum nechá, jak je. */
const fhirDay = v => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const d = localDay(s);
    if (d) return d;
  }
  return isDay(s.slice(0, 10)) ? s.slice(0, 10) : null;
};
const display = cc => text(cc?.text) ?? text(cc?.coding?.find(c => c?.display)?.display) ?? null;

/** Balíček FHIR (Bundle) z EZKarty nebo od lékaře: návštěvy, očkování a laboratorní výsledky. Struktura českých profilů není ověřená. */
export function careFromFhir(json, { known = new Set() } = {}) {
  if (json?.resourceType !== 'Bundle' || !Array.isArray(json.entry)) throw new HttpError(422, 'Soubor JSON není balíček FHIR (Bundle).', { code: 'FORMAT' });
  const groups = [];
  let skipped = 0;
  for (const e of json.entry.slice(0, MAX_ROWS)) {
    const r = e?.resource;
    if (!r || typeof r !== 'object') { skipped++; continue; }
    const key = sha(`fhir|${r.resourceType}|${r.id ?? JSON.stringify(r)}`).slice(0, 40);
    const id = key.slice(0, 24);
    const already = known.has(key);
    if (r.resourceType === 'Encounter') {
      const date = fhirDay(r.period?.start ?? r.actualPeriod?.start);
      if (!date) { skipped++; continue; }
      const provider = text(r.serviceProvider?.display, 200);
      const specialty = display(r.serviceType) ?? display(Array.isArray(r.type) ? r.type[0] : r.type);
      groups.push({ id, kind: 'udalost', type: 'navsteva', date, title: provider ?? specialty ?? 'Návštěva', provider, icp: null, specialty, procedures: [], amount: null, keys: [key], known: already ? 1 : 0, already, prevention: [] });
    } else if (r.resourceType === 'Immunization') {
      const date = fhirDay(r.occurrenceDateTime);
      if (!date) { skipped++; continue; }
      const product = display(r.vaccineCode) ?? 'Neuvedená vakcína';
      const disease = display(r.protocolApplied?.[0]?.targetDisease?.[0]);
      groups.push({ id, kind: 'ockovani', date, title: product, product, disease, batch: text(r.lotNumber, 60), doseNo: Number.isInteger(r.protocolApplied?.[0]?.doseNumberPositiveInt) ? r.protocolApplied[0].doseNumberPositiveInt : null, keys: [key], known: already ? 1 : 0, already });
    } else if (r.resourceType === 'Observation') {
      const date = fhirDay(r.effectiveDateTime ?? r.effectivePeriod?.start ?? r.issued);
      const name = display(r.code);
      if (!date || !name) { skipped++; continue; }
      const q = r.valueQuantity;
      const rr = r.referenceRange?.[0];
      const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
      groups.push({
        id, kind: 'nalez', date, title: name, name, value: num(q?.value), valueText: q ? null : text(r.valueString ?? display(r.valueCodeableConcept), 200), unit: text(q?.unit ?? q?.code, 40),
        lo: num(rr?.low?.value), hi: num(rr?.high?.value), refText: text(rr?.text, 120), flag: text(r.interpretation?.[0]?.coding?.[0]?.code, 20), keys: [key], known: already ? 1 : 0, already,
      });
    } else skipped++;
    if (groups.length >= MAX_GROUPS) break;
  }
  groups.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { format: 'fhir', columns: [], mapping: null, rows: json.entry.length, skipped: { bezData: skipped, zvlastni: 0, opravy: 0, duplicity: groups.filter(g => g.already).length }, groups };
}
