// Kategorizace bez AI podle lib/data/kategorie.json: pravidlo uživatele > vlastní účet > druh pohybu > MCC > klíčová slova > nezařazené.
// Klíčová slova se porovnávají jako celá slova a vyhrává nejdelší shoda (Bolt Food = jídlo, Bolt = doprava).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripDia, accountKey } from './text.js';

const DATA = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../data/kategorie.json', import.meta.url)), 'utf8'));

export const CATEGORIES = DATA.kategorie.map(k => ({ id: k.id, name: k.nazev, type: k.typ }));
export const CATEGORY = new Map(CATEGORIES.map(k => [k.id, k]));
export const typeOf = id => CATEGORY.get(id)?.type ?? 'vydaj';

/** ' slova bez diakritiky ' s mezerou na krajích, vše mimo a-z0-9 je mezera. */
export const normWords = s => ` ${stripDia(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

const STRIP = DATA.odstranitPredHledanim.vyrazy.map(v => new RegExp(v, 'g'));
/** Název obchodníka pro porovnání: bez brány (GOPAY *), právní formy, „děkujeme“ a čísel o 3 a více číslicích. */
export function cleanMerchant(s) {
  return STRIP.reduce((a, re) => a.replace(re, ' ').replace(/ +/g, ' ').trim(), normWords(s).trim());
}

const WORDS = [];
DATA.pravidla.forEach((rule, i) => {
  for (const w of rule.slova) {
    const prefix = w.endsWith('*');
    WORDS.push({ word: prefix ? w.slice(0, -1) : w, prefix, rule, i });
  }
});
WORDS.sort((a, b) => b.word.length - a.word.length || a.i - b.i);

const MCC = new Map();
for (const [cat, codes] of Object.entries(DATA.mcc)) if (Array.isArray(codes)) for (const c of codes) MCC.set(c, cat);

const isCard = kind => kind === 'karta' || kind === 'karta-vratka';

/**
 * Kategorie pohybu {kind, amount, merchant, counterName, counterAccount, message, bankType, mcc}.
 * opts: {own: Set klíčů vlastních účtů, rules: [{id, match:'merchant'|'account', value, category}]}
 * → {category, by:'pravidlo'|null, ruleId, unsure, fallback}
 */
export function categorize(t, { own = new Set(), rules = [] } = {}) {
  const counter = accountKey(t.counterAccount);
  const name = cleanMerchant([t.merchant, t.counterName].filter(Boolean).join(' '));
  for (const r of rules) {
    if ((r.match === 'account' && counter && r.value === counter) || (r.match === 'merchant' && name && r.value === name)) return { category: r.category, by: 'pravidlo', ruleId: r.id ?? null, unsure: false, fallback: false };
  }
  // vlastní účet z ABO bývá uložený bez kódu banky, porovná se pak jen číslo
  if (counter && (own.has(counter) || own.has(counter.split('/')[0]))) return { category: 'prevod', by: 'pravidlo', ruleId: null, unsure: false, fallback: false };
  const byKind = DATA.druhy[t.kind];
  if (typeof byKind === 'string') return { category: t.kind === 'urok' && t.amount < 0 ? 'poplatky' : byKind, by: 'pravidlo', ruleId: null, unsure: false, fallback: false };
  if (t.mcc && MCC.has(String(t.mcc))) return { category: MCC.get(String(t.mcc)), by: 'pravidlo', ruleId: null, unsure: false, fallback: false };
  const card = isCard(t.kind), expense = t.amount < 0 || card;
  const ob = ` ${name} `, msg = normWords([t.message, t.bankType ?? t.type].filter(Boolean).join(' '));
  for (const w of WORDS) {
    const dir = w.rule.smer ?? 'vydaj', neutral = typeOf(w.rule.kategorie) === 'neutralni';
    if (!neutral && (dir === 'prijem') === expense) continue;
    if (w.rule.jenKarta && !card) continue;
    const hay = w.rule.kde === 'obchodnik' ? ob : w.rule.kde === 'zprava' ? msg : ob + msg;
    if (hay.includes(` ${w.word}${w.prefix ? '' : ' '}`)) return { category: w.rule.kategorie, by: 'pravidlo', ruleId: null, unsure: !!w.rule.potvrdit, fallback: false };
  }
  return { category: expense ? 'ostatni' : 'prijem', by: null, ruleId: null, unsure: false, fallback: true };
}

/** Kategorie, které smí navrhnout AI (jen výdajové; převod, investice a příjmy rozhoduje člověk). */
export const AI_CATEGORIES = CATEGORIES.filter(k => k.type === 'vydaj' && k.id !== 'ostatni' && k.id !== 'hotovost').map(k => k.id);
