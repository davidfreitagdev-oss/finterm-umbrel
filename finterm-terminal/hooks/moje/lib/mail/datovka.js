// Oznámení z datové schránky v e-mailu (notifikace@datovka.gov.cz, dříve notifikace@mojedatovaschranka.cz).
// Z data dodání se spočítá den doručení fikcí (zákon č. 300/2008 Sb., § 17 odst. 4; postup ISDS od 2. 1. 2023):
// den dodání se nepočítá, 10. den, a když je nepracovní, první další pracovní den. Lhůty z dokumentu se nehádají.
import { addDays } from '../util.js';

const SENDERS = /^notifikace@(?:datovka\.gov\.cz|mojedatovaschranka\.cz)$/i;

/** Velikonoční neděle (gregoriánský kalendář, anonymní algoritmus). */
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Státní svátky a ostatní svátky ČR (zákon č. 245/2000 Sb.), kdy se nepracuje. */
export function holidays(y) {
  const fixed = ['01-01', '05-01', '05-08', '07-05', '07-06', '09-28', '10-28', '11-17', '12-24', '12-25', '12-26'].map(d => `${y}-${d}`);
  const e = easter(y);
  return new Set([...fixed, addDays(e, -2), addDays(e, 1)]);
}

export function isWorkingDay(day) {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && !holidays(Number(day.slice(0, 4))).has(day);
}

export function nextWorkingDay(day) {
  let d = day;
  for (let i = 0; i < 30 && !isWorkingDay(d); i++) d = addDays(d, 1);
  return d;
}

/** Den doručení fikcí ze dne dodání (YYYY-MM-DD). */
export const fictionDay = delivered => nextWorkingDay(addDays(delivered, 10));

/** Je zpráva oznámením ISDS? Rozhoduje jen adresa odesílatele; podvrh odhalí varování (DMARC, jiná doména odpovědi). */
export const isDataBoxNotice = fromAddress => SENDERS.test(String(fromAddress ?? '').trim());
