// Plán prevence a očkování podle věku a pohlaví. Data jsou připomínka k ověření u lékaře, ne nárokové rozhodnutí.
// Stavy: v-terminu, blizi-se, po-terminu, nevim (chybí poslední provedení), potvrdit (podmínka, kterou musí potvrdit
// uživatel), pozdeji (nárok teprve vznikne), netyka (uživatel vyřadil nebo nahrazeno alternativou).
import { addDays, addMonths, isDay, normText } from '../../util.js';

const SOON_DAYS = 30;
const GRACE_DAYS = 90;
const VACCINE_SOON_DAYS = 45;

export function ageAt(birth, day) {
  if (!isDay(birth) || !isDay(day)) return null;
  const [y1, m1, d1] = birth.split('-').map(Number);
  const [y2, m2, d2] = day.split('-').map(Number);
  return y2 - y1 - (m2 < m1 || (m2 === m1 && d2 < d1) ? 1 : 0);
}

export const birthday = (birth, age) => addMonths(birth, 12 * age);
const latest = list => list.filter(isDay).sort().at(-1) ?? null;
const earliest = list => list.filter(isDay).sort()[0] ?? null;

/** Stav podle dnů: po dueBy je po termínu, měsíc před dueFrom se blíží. */
function statusOf(today, dueFrom, dueBy, soon = SOON_DAYS) {
  if (!dueFrom) return 'v-terminu';
  if (dueBy && today > dueBy) return 'po-terminu';
  if (today >= addDays(dueFrom, -soon)) return 'blizi-se';
  return 'v-terminu';
}

/** Kouření zadané v profilu splňuje podmínku programu plic (aspoň 20 balíčkoroků, kuřák nebo bývalý kuřák). */
function profileConfirms(item, profile) {
  if (item.code === 'PLICE' || item.code === 'PLICE27') {
    const s = profile?.smoking;
    return !!s && (s.state === 'kurak' || s.state === 'byvaly') && Number(s.packYears) >= 20;
  }
  return false;
}

/** Další termín položek s rozpisem podle věku (lipidy, krevní obraz, EKG). */
function scheduleNext(schedule, birth, last) {
  const out = [];
  for (const s of schedule) {
    if (s.atAge !== undefined) {
      const b = birthday(birth, s.atAge);
      if (!last || b > last) out.push(b);
    } else if (s.intervalMonths && last) {
      const d = addMonths(last, s.intervalMonths);
      const a1 = ageAt(birth, last), a2 = ageAt(birth, d);
      const inRule = a => a >= (s.fromAge ?? 0) && (s.toAge === undefined || s.toAge === null || a <= s.toAge);
      if (inRule(a1) || inRule(a2)) out.push(d);
    }
  }
  return earliest(out);
}

function psaMonths(item, result) {
  if (result === null || result === undefined || !Number.isFinite(result)) return undefined;
  for (const r of item.intervalByResult ?? []) {
    if ((r.gte === undefined || result >= r.gte) && (r.lt === undefined || result < r.lt)) return r.months;
  }
  return undefined;
}

/**
 * Plán prevence.
 *  items: položky z prevence.json; today: den; profile: {birthDate, sex, smoking, menopauseYear}
 *  records: Map kód → záznam z kolekce prevention ({lastDone, never, confirmed, disabled, nextDate, result})
 *  done: Map kód výkonu → [{date}] z vykázané péče; psa: {date, value} poslední PSA v µg/l
 */
export function preventionPlan({ items, today, profile, records = new Map(), done = new Map(), psa = null }) {
  const birth = isDay(profile?.birthDate) ? profile.birthDate : null;
  const sex = profile?.sex === 'F' || profile?.sex === 'M' ? profile.sex : null;
  const out = [];
  for (const item of items) {
    if (sex && item.sex !== '*' && item.sex !== sex) continue;
    if (item.validTo && today > item.validTo) continue;
    const rec = records.get(item.code) ?? null;
    const codes = [...(item.vykony ?? []), ...(item.vykony2027 ?? [])];
    const fromCare = codes.flatMap(c => (done.get(c) ?? []).map(x => ({ ...x, code: c })));
    const careLast = fromCare.map(x => x.date).sort().at(-1) ?? null;
    let last = latest([rec?.lastDone, careLast]);
    let lastSource = last && last === rec?.lastDone ? 'rucne' : last ? 'pojistovna' : null;
    let result = rec?.result ?? null;
    if (item.code === 'PROSTATA' && psa?.date && (!last || psa.date >= last)) { last = psa.date; lastSource = 'vysledky'; result = psa.value; }
    const base = {
      code: item.code, name: item.name, sex: item.sex, ageFrom: item.ageFrom ?? null, ageTo: item.ageTo ?? null, ages: item.ages ?? null,
      intervalMonths: item.intervalMonths ?? null, condition: item.condition ?? null, source: item.source ?? null, auto: item.auto !== false,
      mergeWith: item.mergeWith ?? null, alternativeTo: item.alternativeTo ?? null, validFrom: item.validFrom ?? null, validTo: item.validTo ?? null,
      validFromVerified: item.validFromVerified !== false, pendingChange: item.pendingChange ?? null, schedule: item.schedule ?? null, once: !!item.once,
      lastDone: last, lastSource, never: !!rec?.never, result, note: rec?.note ?? null, nextDate: rec?.nextDate ?? null,
      confirmed: !!rec?.confirmed, confirmedBy: rec?.confirmed ? 'uzivatel' : null, disabled: !!rec?.disabled,
      eligibleFrom: null, eligibleTo: null, dueFrom: null, dueBy: null, status: 'nevim', reason: null,
    };
    const push = (status, reason, extra = {}) => out.push({ ...base, ...extra, status, reason });

    if (!birth || !sex) { push('nevim', 'Doplňte v profilu datum narození a pohlaví, podle nich se plán spočítá.'); continue; }
    if (rec?.disabled) { push('netyka', 'Označili jste, že se vás netýká.'); continue; }

    // věkové okno
    let eligibleFrom, eligibleTo;
    if (item.ages) {
      const windows = item.ages.map(a => ({ a, from: birthday(birth, a), to: addDays(birthday(birth, a + 1), -1) }));
      const current = windows.find(w => today >= w.from && today <= w.to);
      const next = windows.find(w => w.from > today);
      const w = current ?? next;
      if (!w) continue;
      const doneIn = last && last >= w.from && last <= w.to;
      Object.assign(base, { eligibleFrom: w.from, eligibleTo: w.to });
      if (!current) { push('pozdeji', `Nárok ve věku ${item.ages.join(', ')} let.`, { dueFrom: w.from }); continue; }
      if (doneIn) { push('v-terminu', 'V tomto věku už provedeno.', { dueFrom: next?.from ?? null }); continue; }
      if (!last && !rec?.never) { push('nevim', 'Zapište, zda a kdy jste test absolvovala.', { dueFrom: w.from, dueBy: w.to }); continue; }
      push(statusOf(today, w.from, w.to), null, { dueFrom: w.from, dueBy: w.to });
      continue;
    }
    if (item.code === 'OSTEO_FRAX_F' && item.ageFrom === null) {
      const y = Number(profile?.menopauseYear);
      if (!Number.isInteger(y)) {
        if (ageAt(birth, today) > item.ageTo) continue;
        push('potvrdit', 'Program je od 1 roku po menopauze. Zadejte v profilu rok menopauzy.');
        continue;
      }
      eligibleFrom = `${y + 1}-01-01`;
    } else eligibleFrom = birthday(birth, item.ageFrom ?? 0);
    if (item.validFrom && item.validFrom > eligibleFrom) eligibleFrom = item.validFrom;
    eligibleTo = item.ageTo !== null && item.ageTo !== undefined ? addDays(birthday(birth, item.ageTo + 1), -1) : null;
    if (item.validTo && (!eligibleTo || item.validTo < eligibleTo)) eligibleTo = item.validTo;
    if (eligibleTo && (today > eligibleTo || eligibleFrom > eligibleTo)) continue;
    Object.assign(base, { eligibleFrom, eligibleTo });

    if (today < eligibleFrom) { push('pozdeji', null, { dueFrom: eligibleFrom }); continue; }
    const confirmed = base.confirmed || profileConfirms(item, profile);
    if (!base.confirmed && confirmed) base.confirmedBy = 'profil';
    base.confirmed = confirmed;
    if (!base.auto && !confirmed) { push('potvrdit', item.condition ? `Týká se vás? ${item.condition}.` : 'Potvrďte, že se vás program týká.'); continue; }

    if (!last && !rec?.never) { push('nevim', 'Kdy jste byli naposledy? Doplňte datum, termín se pak spočítá.'); continue; }

    let dueFrom = null, dueBy = null, reason = null;
    if (rec?.nextDate) { dueFrom = rec.nextDate; dueBy = addDays(rec.nextDate, GRACE_DAYS); reason = 'Termín zadaný podle lékaře.'; } else if (item.once) {
      if (last) { push('v-terminu', 'Jednou za život – provedeno.'); continue; }
      dueFrom = eligibleFrom;
      dueBy = eligibleTo ?? addMonths(eligibleFrom, 12);
    } else if (item.schedule) {
      dueFrom = last ? scheduleNext(item.schedule, birth, last) : eligibleFrom;
      dueBy = dueFrom ? addDays(dueFrom, GRACE_DAYS) : null;
    } else if (item.intervalByResult && item.code === 'PROSTATA') {
      if (!last) { dueFrom = eligibleFrom; dueBy = addMonths(eligibleFrom, 12); } else {
        const months = psaMonths(item, result);
        if (months === undefined) { push('nevim', 'Zapište výsledek PSA (µg/l), podle něj se určí další termín.'); continue; }
        if (months === null) { push('v-terminu', 'Další postup určuje urolog.'); continue; }
        dueFrom = addMonths(last, months);
        dueBy = addDays(dueFrom, GRACE_DAYS);
      }
    } else if (item.intervalByVykon && last) {
      const code = fromCare.filter(x => x.date === last).map(x => x.code).find(c => item.intervalByVykon[c]);
      if (!code) { push('v-terminu', 'Další termín určí lékař podle výsledku. Zapište ho, až ho budete znát.'); continue; }
      dueFrom = addMonths(last, item.intervalByVykon[code]);
      dueBy = addDays(dueFrom, GRACE_DAYS);
    } else if (item.intervalMonths) {
      const remind = item.remindAfterMonths ?? item.intervalMonths;
      if (last) {
        dueFrom = addMonths(last, remind);
        dueBy = item.intervalMonths > remind ? addMonths(last, item.intervalMonths) : addDays(dueFrom, GRACE_DAYS);
      } else {
        dueFrom = eligibleFrom;
        dueBy = addMonths(eligibleFrom, item.intervalMonths);
      }
    } else if (last) { push('v-terminu', 'Další termín určí lékař. Zapište ho, až ho budete znát.'); continue; } else {
      dueFrom = eligibleFrom;
      dueBy = addMonths(eligibleFrom, 12);
    }
    if (eligibleTo && dueFrom && dueFrom > eligibleTo) { push('v-terminu', 'Další termín by připadl až po konci nároku.', { dueFrom: null }); continue; }
    push(statusOf(today, dueFrom, dueBy), reason, { dueFrom, dueBy });
  }

  // TOKS a koloskopie se vylučují: koloskopie v posledních 10 letech vypíná TOKS, pravidelný TOKS koloskopii.
  const toks = out.find(i => i.code === 'TOKS'), kolo = out.find(i => i.code === 'KOLO');
  if (toks && kolo) {
    if (kolo.lastDone && addMonths(kolo.lastDone, 120) > today && toks.status !== 'netyka') Object.assign(toks, { status: 'netyka', reason: 'Nahrazeno screeningovou koloskopií.', dueFrom: null, dueBy: null });
    else if (toks.lastDone && ['v-terminu', 'blizi-se', 'po-terminu'].includes(toks.status) && kolo.status === 'nevim') Object.assign(kolo, { status: 'netyka', reason: 'Je to alternativa k TOKS, který absolvujete.', dueFrom: null, dueBy: null });
  }
  return out;
}

/** Kód rodiny očkování: věkové varianty (TET60, KE_FSME60, KE_ENC50, PNEU65, PNEU_RISK) patří k základnímu kódu. */
export const familyOf = code => (code === 'DTAP' ? 'TET' : String(code).replace(/(?:60|50|65|_RISK)$/, ''));

/** Rodina podle názvu vakcíny nebo nemoci; JINE, když nejde poznat. */
export function vaccineFamily(items, { product, disease }) {
  const p = normText(product);
  if (p) {
    for (const it of items) for (const x of it.products ?? []) {
      const n = normText(x).replace(/\s*\(.*\)$/, '');
      if (n && (p === n || p.startsWith(n) || (p.length >= 4 && n.startsWith(p)))) return it.code === 'DTAP' ? 'DTAP' : familyOf(it.code);
    }
  }
  const d = normText(disease);
  if (d) {
    const hit = items.find(it => normText(it.disease) === d);
    if (hit) return hit.code === 'DTAP' ? 'DTAP' : familyOf(hit.code);
  }
  return 'JINE';
}

function variantAt(variants, age) {
  const hit = variants.find(v => (v.ageFrom ?? 0) <= age && (v.ageTo === null || v.ageTo === undefined || age <= v.ageTo));
  if (hit) return hit;
  return age < Math.min(...variants.map(v => v.ageFrom ?? 0)) ? variants[0] : variants.at(-1);
}

function seasonOf(today, s) {
  const y = Number(today.slice(0, 4));
  const start = `${y}-${s.from}`, end = `${y}-${s.to}`;
  return today >= start ? { start, end, next: `${y + 1}-${s.from}` } : { start: `${y - 1}-${s.from}`, end: `${y - 1}-${s.to}`, next: start };
}

/**
 * Plán očkování po rodinách. Bez záznamu se připomíná jen tetanus (od 25 let) a pneumokok (od 65 let);
 * ostatní jsou jen přehled, dokud si uživatel nějakou dávku nezapíše.
 */
export function vaccinationPlan({ items, today, profile, doses = [] }) {
  const birth = isDay(profile?.birthDate) ? profile.birthDate : null;
  const age = birth ? ageAt(birth, today) : null;
  const families = new Map();
  for (const it of items) {
    const f = familyOf(it.code);
    if (!families.has(f)) families.set(f, []);
    families.get(f).push(it);
  }
  const out = [];
  for (const [family, variants] of families) {
    const mine = doses.filter(d => familyOf(d.code) === family).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const last = mine.at(-1) ?? null;
    const ageLast = last && birth ? ageAt(birth, last.date) : age;
    const v = variantAt(variants.filter(x => x.code !== 'DTAP'), ageLast ?? 0) ?? variants[0];
    const info = {
      code: family, name: v.disease, products: [...new Set(variants.flatMap(x => x.products ?? []))], paid: v.paid ?? null,
      paidCondition: v.paidCondition ?? null, contribution: v.contribution ?? null, certainty: v.certainty ?? null, note: v.note ?? null,
      source: v.source ?? null, ageFrom: Math.min(...variants.map(x => x.ageFrom ?? 0)), doses: mine.length, lastDone: last?.date ?? null,
      lastProduct: last?.product ?? null, dueFrom: null, dueBy: null, status: 'info', reason: null, tracked: mine.length > 0,
    };
    const push = (status, reason, extra = {}) => out.push({ ...info, ...extra, status, reason });
    if (!last) {
      if (family === 'TET' && age !== null && age >= 25) push('nevim', 'Kdy jste byli naposledy očkováni proti tetanu? Přeočkování je po 10 až 15 letech.', { tracked: true });
      else if (family === 'PNEU' && age !== null && age >= 65) push('nevim', 'Od 65 let je hrazená jedna dávka. Zapište ji, pokud ji máte.', { tracked: true });
      else if (age === null || age >= info.ageFrom) push('info', null);
      continue;
    }
    const start = (base, spec) => addDays(addMonths(base, spec.afterMonthsMin ?? spec.afterMonths ?? spec.afterMonthsFromFirst ?? 0), (spec.afterWeeks ?? 0) * 7);
    const end = (base, spec) => addMonths(base, spec.afterMonthsMax ?? spec.afterMonths ?? spec.afterMonthsFromFirst ?? 0);
    const primary = v.primary ?? variants.find(x => x.primary)?.primary ?? [];
    const booster = last.booster === true || (last.doseNo === null || last.doseNo === undefined ? family === 'TET' : false);
    const n = last.doseNo ?? mine.length;
    let dueFrom = null, dueBy = null, reason = null;
    if (v.seasonal) {
      const s = seasonOf(today, v.seasonal);
      const inSeason = last.date >= s.start;
      if (today >= s.start && today <= s.end && !inSeason) { dueFrom = s.start; dueBy = s.end; reason = 'Očkuje se každou sezonu.'; } else { dueFrom = s.next; dueBy = addDays(s.next, 90); reason = 'Další sezona.'; }
    } else if (!booster && primary.length > 1 && n < primary.length) {
      const spec = primary[n];
      const base = spec.afterMonthsFromFirst !== undefined ? mine[0].date : last.date;
      dueFrom = start(base, spec);
      const until = end(base, spec);
      dueBy = until > dueFrom ? until : addDays(dueFrom, 30);
      reason = `Další dávka základního očkování (${n + 1}. z ${primary.length}).`;
    } else if (!booster && v.firstBooster?.afterMonths && n === primary.length) {
      dueFrom = addMonths(last.date, v.firstBooster.afterMonths);
      dueBy = addDays(dueFrom, VACCINE_SOON_DAYS);
      reason = 'První přeočkování po základním očkování.';
    } else if (v.boosterMonthsMin) {
      dueFrom = addMonths(last.date, v.boosterMonthsMin);
      dueBy = v.boosterMonthsMax && v.boosterMonthsMax > v.boosterMonthsMin ? addMonths(last.date, v.boosterMonthsMax) : addDays(dueFrom, VACCINE_SOON_DAYS);
      reason = v.boosterMonthsMax && v.boosterMonthsMax > v.boosterMonthsMin ? `Přeočkování po ${v.boosterMonthsMin / 12} až ${v.boosterMonthsMax / 12} letech.` : `Přeočkování po ${Math.round(v.boosterMonthsMin / 12 * 10) / 10} letech.`;
    } else if (v.sequential && n === 1) {
      push('v-terminu', `Očkováno. ${v.sequential.text.replace(/^./, c => c.toUpperCase())}; úhradu ověřte.`);
      continue;
    } else {
      push('v-terminu', 'Očkování je podle zápisů dokončené.');
      continue;
    }
    push(statusOf(today, dueFrom, dueBy, VACCINE_SOON_DAYS), reason, { dueFrom, dueBy, tracked: true });
  }
  return out;
}
