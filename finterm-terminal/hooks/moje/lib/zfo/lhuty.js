// Lhůty u datových zpráv: předvolby podle podkladů (stav k 21. 12. 2026), pracovní dny a fikce doručení.
// Lhůta se nikdy neodhaduje z textu zprávy; počítá se jen z volby uživatele. Rozhoduje poučení v dokumentu.
import { addDays, addMonths, isDay, localDay } from '../util.js';

export const DEADLINE_NOTE = 'Rozhoduje poučení v dokumentu.';

/** from: 'accepted' = od doručení (výchozí), 'delivered' = od dodání do schránky. */
export const PRESETS = Object.freeze([
  { id: 'odvolani', label: 'Rozhodnutí úřadu – odvolání', days: 15, law: '§ 83 odst. 1 zákona č. 500/2004 Sb.' },
  { id: 'odpor-prikaz', label: 'Příkaz úřadu (např. pokuta) – odpor', days: 8, law: '§ 150 odst. 3 zákona č. 500/2004 Sb.' },
  { id: 'odvolani-fu', label: 'Rozhodnutí finančního úřadu – odvolání', days: 30, law: '§ 109 odst. 4 zákona č. 280/2009 Sb.' },
  { id: 'platebni-rozkaz', label: 'Platební rozkaz – zaplatit nebo podat odpor', days: 15, law: '§ 172 a § 174a zákona č. 99/1963 Sb.' },
  { id: 'rozsudek', label: 'Rozsudek v občanské věci – odvolání', days: 15, law: '§ 204 zákona č. 99/1963 Sb.' },
  { id: 'trestni-prikaz', label: 'Trestní příkaz – odpor', days: 8, law: '§ 314g zákona č. 141/1961 Sb.' },
  { id: 'exekuce', label: 'Vyrozumění o zahájení exekuce – splnit a zaplatit zálohu', days: 30, law: '§ 46 odst. 6 zákona č. 120/2001 Sb.' },
  { id: 'duchod', label: 'Rozhodnutí o důchodu – námitky', days: 30, law: '§ 88 zákona č. 582/1991 Sb.' },
  { id: 'spravni-zaloba', label: 'Konečné rozhodnutí úřadu – správní žaloba', months: 2, law: '§ 72 zákona č. 150/2002 Sb.' },
  { id: 'kasacni', label: 'Rozsudek správního soudu – kasační stížnost', days: 14, law: '§ 106 zákona č. 150/2002 Sb.', span: '2 týdny' },
  { id: 'kontrolni-hlaseni', label: 'Výzva ke kontrolnímu hlášení DPH – následné hlášení', days: 17, from: 'delivered', law: '§ 101g odst. 3 zákona č. 235/2004 Sb.' },
  { id: 'vlastni', label: 'Jiná lhůta – datum zadám podle poučení' },
  { id: 'zadna', label: 'Bez lhůty' },
]);
export const PRESET_IDS = PRESETS.map(p => p.id);

/** Velikonoční neděle (gregoriánský výpočet) jako 'RRRR-MM-DD'. */
export function easter(year) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const x = h + l - 7 * m + 114;
  return `${year}-${String(Math.floor(x / 31)).padStart(2, '0')}-${String((x % 31) + 1).padStart(2, '0')}`;
}

const FIXED = ['01-01', '05-01', '05-08', '07-05', '07-06', '09-28', '10-28', '11-17', '12-24', '12-25', '12-26'];

/** Pracovní den v Česku: ne sobota, neděle ani státní svátek (včetně Velkého pátku a Velikonočního pondělí). */
export function isWorkday(day) {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  if (FIXED.includes(day.slice(5))) return false;
  const e = easter(Number(day.slice(0, 4)));
  return day !== addDays(e, -2) && day !== addDays(e, 1);
}

/** Konec lhůty připadající na nepracovní den se posouvá na nejbližší další pracovní den. */
export function nextWorkday(day) {
  let d = day;
  for (let n = 0; n < 14 && !isWorkday(d); n++) d = addDays(d, 1);
  return d;
}

/** Fikce doručení: 10. den po dodání (den dodání se nepočítá), z nepracovního dne na další pracovní. */
export const fictionDay = delivered => nextWorkday(addDays(delivered, 10));

/** Den, od kterého se lhůta počítá; null, když ve zprávě chybí. */
export function baseDay(preset, { delivered, accepted }) {
  const t = preset.from === 'delivered' ? delivered : accepted ?? delivered;
  return t ? localDay(t) : null;
}

/** Konec lhůty podle předvolby, nebo null (vlastní datum, bez lhůty, chybí den doručení). */
export function computeDeadline(presetId, msg) {
  const p = PRESETS.find(x => x.id === presetId);
  if (!p || (!p.days && !p.months)) return null;
  const base = baseDay(p, msg);
  if (!isDay(base)) return null;
  // den doručení se nepočítá; u měsíců konec připadá na den se stejným číslem (chybějící = poslední den měsíce)
  return { date: nextWorkday(p.days ? addDays(base, p.days) : addMonths(base, p.months)), base };
}
