// Co v textu obálky vypadá jako heslo nebo záchranný klíč. Stejná pravidla používá stránka (varování při psaní)
// i server (lib/mod/obalka.js, který navíc ověří kontrolní znaky klíče). Bez DOM a bez importů, aby šel načíst v obou.
// Vrací jen druh a číslo řádku, nikdy nalezený text: ten je tajný.

export const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_LEN = 34;

/** Velká písmena, číslice místo O/I/L jako při zadávání klíče; null, když řetězec nejde přečíst jako Base32. */
function asKey(s) {
  const k = s.replace(/O/g, '0').replace(/[IL]/g, '1');
  return [...k].every(c => B32.includes(c)) && /\d/.test(k) && /[A-Z]/.test(k) ? k : null;
}

/**
 * Úseky čistě latinkových písmen a číslic, mezi kterými je jen oddělovač (mezera, konec řádku, čárka, lomítko, pomlčka…).
 * Slovo s diakritikou nebo jiným písmem úsek přeruší, takže běžná věta klíč nesloží. Čísla skupin („1.“, „2)“)
 * jsou označená, aby šla vynechat: tištěný list ukazuje klíč jako očíslované skupiny.
 */
function chains(value) {
  const out = [];
  let cur = [];
  const flush = () => { if (cur.length) out.push(cur); cur = []; };
  String(value ?? '').replace(/\r\n?/g, '\n').split('\n').forEach((raw, i) => {
    const line = raw.normalize('NFKC').replace(/\p{Cf}/gu, '').toUpperCase();
    const parts = line.match(/[0-9A-Z]+|[^0-9A-Z]+/g) ?? [];
    parts.forEach((part, k) => {
      if (/^[0-9A-Z]/.test(part)) {
        const after = parts[k + 1] ?? '';
        cur.push({ t: part, line: i + 1, num: /^\d{1,2}$/.test(part) && /^[.)]/.test(after) });
      } else if (/[\p{L}\p{N}]/u.test(part)) flush();
    });
  });
  flush();
  return out;
}

/**
 * Kandidáti na záchranný klíč (34 znaků) složení z po sobě jdoucích skupin stejné délky (poslední smí být kratší),
 * i přes konce řádků, čárky, lomítka a čísla skupin. [{key, line}]
 */
export function keyCandidates(value) {
  const found = new Map();
  for (const chain of chains(value)) {
    for (const toks of [chain, chain.filter(x => !x.num)]) {
      for (let i = 0; i < toks.length; i++) {
        const g = toks[i].t.length;
        if (g < 2 || g > KEY_LEN) continue;
        let s = '';
        for (let j = i; j < toks.length && s.length < KEY_LEN; j++) {
          const len = toks[j].t.length;
          if (len > g) break;
          s += toks[j].t;
          if (len < g) break;
        }
        const key = s.length === KEY_LEN ? asKey(s) : null;
        if (key && !found.has(`${key}|${toks[i].line}`)) found.set(`${key}|${toks[i].line}`, { key, line: toks[i].line });
      }
    }
  }
  return [...found.values()];
}

// malá písmena, velká písmena, číslice, zvláštní znaky (běžná interpunkce se nepočítá)
const classes = t => [/\p{Ll}/u, /\p{Lu}/u, /\d/, /[^\p{L}\p{N}\s.,:;()\-/]/u].filter(re => re.test(t)).length;

/** Hesla a tvar klíče na jednom řádku. isKey(k) rozhodne, zda je 34 znaků platný klíč (stránka kontrolu nemá). */
function lineHint(line, isKey) {
  // tvar klíče: skupiny po čtyřech znacích Base32, celkem asi 34 znaků
  for (const m of line.matchAll(/[0-9A-Za-z]{4}(?:[\s\p{Pd}]{0,3}[0-9A-Za-z]{2,4}){6,9}/gu)) {
    const s = asKey(m[0].normalize('NFKC').toUpperCase().replace(/[\s\p{Pd}]/gu, ''));
    if (s && s.length >= 32 && s.length <= 36) return s.length === KEY_LEN && isKey(s) ? 'klic' : 'heslo';
  }
  // „heslo: …“, „PIN 1234“ a podobně
  const labelled = /(?:^|[^\p{L}])(?:heslo|hesla|password|passwd|pwd|pin|puk|passcode|seed)\s*[:=]?\s*(\S{4,})/iu.exec(line);
  if (labelled && (/\d|[^\p{L}\p{N}]/u.test(labelled[1]) || classes(labelled[1]) >= 2)) return 'heslo';
  for (const token of line.split(/\s+/)) {
    const t = token.replace(/^[„"'(]+|[“"'),.;:!?]+$/g, '');
    if (t.length < 8 || t.length > 128 || /:\/\/|^www\.|@.+\./i.test(t)) continue;
    // IBAN a čísla účtů nejsou hesla
    if (/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(t) || /^[\d\s/-]+$/.test(t)) continue;
    const natural = t.split(/[-./,_]/).filter(Boolean).every(p => /^\p{L}+$/u.test(p) || /^\d+$/.test(p));
    const longRandom = t.length >= 20 && /^[A-Za-z0-9+/=_-]+$/.test(t) && /\d/.test(t) && /[A-Za-z]/.test(t);
    if ((classes(t) >= 3 && !natural) || longRandom) return 'heslo';
  }
  // 12 a více krátkých anglických slov za sebou = obnovovací fráze peněženky
  if (/(?:^|\s)(?:[a-z]{3,8}\s+){11,}[a-z]{3,8}(?:\s|$)/.test(line)) return 'heslo';
  return null;
}

/**
 * [{kind:'klic'|'heslo', line}] seřazené podle řádku, na řádek nejvýš jedna položka (klíč má přednost).
 * Klíč rozepsaný přes víc řádků nebo s čísly skupin hlásí řádek, kde začíná.
 */
export function secretHints(value, isKey = () => true) {
  const byLine = new Map();
  const add = (kind, line) => { if (byLine.get(line) !== 'klic') byLine.set(line, kind); };
  for (const c of keyCandidates(value)) add(isKey(c.key) ? 'klic' : 'heslo', c.line);
  String(value ?? '').replace(/\r\n?/g, '\n').split('\n').forEach((line, i) => {
    const kind = lineHint(line, isKey);
    if (kind) add(kind, i + 1);
  });
  return [...byLine].sort((a, b) => a[0] - b[0]).map(([line, kind]) => ({ kind, line }));
}
