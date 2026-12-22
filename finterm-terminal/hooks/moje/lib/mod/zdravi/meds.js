// Léky: denní spotřeba z dávkování a odhad, kdy dojde zásoba. Nic se nedoporučuje, jen se počítá z toho, co zadal uživatel.
import { addDays, diffDays, isDay } from '../../util.js';

const SLOTS = ['rano', 'poledne', 'vecer', 'noc'];

/** Kusů za den podle dávkování; null, když z rozpisu nejde spočítat (jen text). */
export function dailyDose(schedule) {
  if (!schedule) return null;
  let sum = 0, any = false;
  for (const k of SLOTS) {
    const v = schedule[k];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) { sum += v; any = true; }
  }
  if (!any) return null;
  const every = Number.isInteger(schedule.everyDays) && schedule.everyDays > 1 ? schedule.everyDays : 1;
  return sum / every;
}

export const isActive = (med, today) => !med.deletedAt && (!med.until || med.until >= today) && (!med.since || med.since <= today);

/**
 * Stav zásoby k dnešku: {perDay, left (kusů), daysLeft, runOut (den, kdy dojde)} nebo null, když chybí zásoba nebo dávkování.
 * Zásoba {count, at} = počet kusů k danému dni; od něj se odečítá denní spotřeba.
 */
export function stockState(med, today) {
  const perDay = dailyDose(med.schedule);
  const s = med.stock;
  if (!perDay || !s || typeof s.count !== 'number' || !isDay(s.at)) return null;
  const used = Math.max(0, diffDays(s.at, today)) * perDay;
  const left = Math.max(0, Math.round((s.count - used) * 100) / 100);
  const daysTotal = Math.floor(s.count / perDay + 1e-9);
  const runOut = addDays(s.at, daysTotal);
  return { perDay, left, daysLeft: Math.max(0, diffDays(today, runOut)), runOut };
}

/** Text dávkování „1-0-1-0“ nebo volný text. */
export function scheduleText(schedule) {
  if (!schedule) return null;
  const nums = SLOTS.map(k => schedule[k]);
  const parts = [];
  if (nums.some(v => typeof v === 'number' && v > 0)) parts.push(nums.map(v => (typeof v === 'number' ? String(v).replace('.', ',') : '0')).join('-'));
  if (Number.isInteger(schedule.everyDays) && schedule.everyDays > 1) parts.push(`každý ${schedule.everyDays}. den`);
  if (schedule.text) parts.push(schedule.text);
  return parts.join(', ') || null;
}

const sameSchedule = (a, b) => SLOTS.every(k => (a?.[k] ?? null) === (b?.[k] ?? null)) && (a?.everyDays ?? null) === (b?.everyDays ?? null) && (a?.text ?? null) === (b?.text ?? null);

/** Při změně síly nebo dávkování přidá předchozí stav do historie (nejnovější na konci, nejvýš 100 položek). */
export function withHistory(next, old, today) {
  const history = Array.isArray(old?.history) ? [...old.history] : [];
  if (old && ((old.dose ?? null) !== (next.dose ?? null) || !sameSchedule(old.schedule, next.schedule))) {
    history.push({ date: today, dose: old.dose ?? null, schedule: old.schedule ?? null, note: null });
  }
  return { ...next, history: history.slice(-100) };
}
