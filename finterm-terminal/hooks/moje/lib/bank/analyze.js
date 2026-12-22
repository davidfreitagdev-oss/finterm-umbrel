// Výpočty nad uloženými pohyby: měsíc, rok, hlídač zdražení (opakované platby), návrhy převodů mezi vlastními účty.
// Vše v haléřích (celá čísla); vstupní `amount`/`czk` jsou čísla se dvěma desetinnými místy podle SPEC kap. 0.
import { addDays, addMonths, diffDays } from '../util.js';
import { accountKey, centsOfNumber, headerKey } from './text.js';
import { CATEGORY, cleanMerchant, typeOf } from './categorize.js';

export const c = n => (n === null || n === undefined ? null : centsOfNumber(n));
const median = list => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
export const monthOf = day => day?.slice(0, 7) ?? null;
export const monthStart = m => `${m}-01`;
export const monthEnd = m => addDays(addMonths(`${m}-01`, 1), -1);
export const prevMonths = (m, n) => Array.from({ length: n }, (_, i) => addMonths(`${m}-01`, -(i + 1)).slice(0, 7));
/** Den, podle kterého pohyb patří do měsíce: provedení (výchozí) nebo zaúčtování. */
export const dayOf = (t, by = 'provedeno') => (by === 'zauctovano' ? t.booked : t.date ?? t.booked);
export const displayName = t => t.merchant || t.counterName || t.message || null;

/* ---------- pokrytí výpisy ---------- */

/** Sloučí intervaly {from, to}; sousední dny se spojí. */
export function mergeRanges(list) {
  const s = list.filter(r => r?.from && r?.to && r.from <= r.to).map(r => ({ from: r.from, to: r.to })).sort((a, b) => (a.from < b.from ? -1 : 1));
  const out = [];
  for (const r of s) {
    const last = out.at(-1);
    if (last && r.from <= addDays(last.to, 1)) { if (r.to > last.to) last.to = r.to; } else out.push(r);
  }
  return out;
}

/** Pokrytí jednoho měsíce účtem: {full, from, to, days, total} (dny do dneška, když měsíc běží). */
export function monthCoverage(coverage, month, today) {
  const start = monthStart(month), end = monthEnd(month) < today ? monthEnd(month) : today;
  if (end < start) return { full: true, from: null, to: null, days: 0, total: 0 };
  const total = diffDays(start, end) + 1;
  let days = 0, from = null, to = null;
  for (const r of mergeRanges(coverage ?? [])) {
    const a = r.from > start ? r.from : start, b = r.to < end ? r.to : end;
    if (a > b) continue;
    days += diffDays(a, b) + 1;
    from ??= a;
    to = b;
  }
  return { full: days >= total, from, to, days, total };
}

/* ---------- měsíc ---------- */

function sums(list) {
  const byCat = new Map();
  for (const t of list) byCat.set(t.category, (byCat.get(t.category) ?? 0) + c(t.czk));
  let income = 0, expenses = 0, transfers = 0, savings = 0;
  for (const [cat, v] of byCat) {
    const type = typeOf(cat);
    if (type === 'prijem') income += v;
    else if (type === 'vydaj') expenses -= v;
    else if (cat === 'investice') savings -= v;
    else transfers += v;
  }
  return { byCat, income, expenses, transfers, savings };
}

/**
 * Měsíční přehled. opts: {txns, accounts, budgets, recurring (výsledek detectRecurring), today, monthBy}.
 * Výdaje jsou kladné číslo v haléřích; vratky kategorii snižují, převody a spoření se nepočítají.
 */
export function monthSummary(month, { txns, accounts = [], budgets = [], recurring = [], today, monthBy = 'provedeno' }) {
  const live = txns.filter(t => !t.excluded);
  const byMonth = new Map();
  for (const t of live) {
    const m = monthOf(dayOf(t, monthBy));
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(t);
  }
  const inMonth = byMonth.get(month) ?? [];
  const counted = inMonth.filter(t => t.czk !== null && t.czk !== undefined);
  const s = sums(counted);
  const left = s.income - s.expenses;
  const history = prevMonths(month, 6).filter(m => (byMonth.get(m) ?? []).length);
  const histSums = history.map(m => sums((byMonth.get(m) ?? []).filter(t => t.czk !== null && t.czk !== undefined)));

  const cats = new Set([...s.byCat.keys(), ...histSums.flatMap(h => [...h.byCat.keys()])].filter(k => typeOf(k) === 'vydaj'));
  const categories = [...cats].map(id => {
    const spent = -(s.byCat.get(id) ?? 0);
    const med = histSums.length ? median(histSums.map(h => -(h.byCat.get(id) ?? 0))) : null;
    return { id, name: CATEGORY.get(id)?.name ?? id, spent, median: med, diff: med === null ? null : spent - med, count: counted.filter(t => t.category === id).length };
  }).filter(x => x.spent !== 0 || x.count).sort((a, b) => b.spent - a.spent);

  const expenseTxns = counted.filter(t => typeOf(t.category) === 'vydaj' && c(t.czk) < 0);
  const merchants = new Map();
  for (const t of expenseTxns) {
    const name = displayName(t) ?? 'Bez názvu', key = cleanMerchant(name) || name;
    const m = merchants.get(key) ?? { name, amount: 0, count: 0 };
    m.amount -= c(t.czk);
    m.count++;
    merchants.set(key, m);
  }
  const topMerchants = [...merchants.values()].sort((a, b) => b.amount - a.amount).slice(0, 5);

  const recurringIds = new Set(recurring.flatMap(r => r.txnIds ?? []));
  const pastByCat = new Map();
  for (const m of history) for (const t of byMonth.get(m) ?? []) {
    if (typeOf(t.category) !== 'vydaj' || t.czk === null || c(t.czk) >= 0) continue;
    if (!pastByCat.has(t.category)) pastByCat.set(t.category, []);
    pastByCat.get(t.category).push(-c(t.czk));
  }
  const extraordinary = expenseTxns.filter(t => {
    if (recurringIds.has(t.id)) return false;
    const v = -c(t.czk), past = pastByCat.get(t.category) ?? [];
    return past.length >= 3 ? v >= 200_000 && v >= 3 * median(past) : v >= 500_000;
  }).sort((a, b) => c(a.czk) - c(b.czk)).slice(0, 5).map(t => ({ id: t.id, date: t.date, name: displayName(t), amount: -c(t.czk), category: t.category }));

  // Odhad konce běžícího měsíce = utraceno + pevné platby, které ještě přijdou + medián zbytku měsíce z minulých měsíců.
  let forecast = null;
  const end = monthEnd(month);
  if (today >= monthStart(month) && today < end) {
    const dayNo = Number(today.slice(8, 10));
    const restRecurring = recurring.filter(r => r.state === 'aktivni' && !r.ignored && r.nextDate > today && r.nextDate <= end).reduce((a, r) => a + r.lastAmount, 0);
    const rests = history.map(m => (byMonth.get(m) ?? []).filter(t => typeOf(t.category) === 'vydaj' && t.czk !== null && !recurringIds.has(t.id) && Number(dayOf(t, monthBy).slice(8, 10)) > dayNo).reduce((a, t) => a - c(t.czk), 0));
    const rest = median(rests);
    forecast = { spent: s.expenses, recurring: restRecurring, variable: rest, total: s.expenses + restRecurring + (rest ?? 0), basis: history.length };
  }

  const limits = budgets.filter(b => CATEGORY.has(b.category) && b.amount > 0).map(b => {
    const limit = c(b.amount), spent = -(s.byCat.get(b.category) ?? 0);
    return { category: b.category, name: CATEGORY.get(b.category).name, limit, spent, pct: limit ? spent / limit : null, over: spent > limit };
  });

  const incomplete = [];
  for (const a of accounts.filter(x => x.own !== false)) {
    const active = (a.coverage ?? []).some(r => r.to >= monthStart(prevMonths(month, 3).at(-1)) && r.from <= end) || inMonth.some(t => t.accountId === a.id);
    if (!active) continue;
    const cov = monthCoverage(a.coverage, month, today);
    if (!cov.full) incomplete.push({ accountId: a.id, name: a.name, from: cov.from, to: cov.to });
  }

  const largeTransfers = expenseTxns.filter(t => t.category === 'ostatni' && t.counterAccount && -c(t.czk) >= 1_000_000)
    .map(t => ({ id: t.id, date: t.date, counterAccount: t.counterAccount, name: t.counterName, amount: -c(t.czk) }));

  return {
    month, monthBy, count: inMonth.length, income: s.income, expenses: s.expenses, left, savingsRate: s.income > 0 ? left / s.income : null,
    transfers: s.transfers, savings: s.savings, categories, topMerchants, extraordinary, forecast, limits,
    complete: incomplete.length === 0 && inMonth.length > 0, incomplete, pendingFx: inMonth.length - counted.length,
    uncategorized: counted.filter(t => t.category === 'ostatni').length, unsure: counted.filter(t => t.unsure).length, largeTransfers, historyMonths: history.length,
  };
}

/** Rok po měsících: příjmy, výdaje a výdaje podle kategorií (nejvýš 6 největších, zbytek „Ostatní“). */
export function yearSummary(year, { txns, monthBy = 'provedeno' }) {
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const per = months.map(m => sums(txns.filter(t => !t.excluded && t.czk !== null && t.czk !== undefined && monthOf(dayOf(t, monthBy)) === m)));
  const totals = new Map();
  for (const s of per) for (const [k, v] of s.byCat) if (typeOf(k) === 'vydaj') totals.set(k, (totals.get(k) ?? 0) - v);
  const top = [...totals.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k);
  const rest = [...totals.keys()].filter(k => !top.includes(k));
  const series = top.map(k => ({ id: k, name: CATEGORY.get(k)?.name ?? k, values: per.map(s => -(s.byCat.get(k) ?? 0)) }));
  if (rest.length) series.push({ id: 'zbytek', name: 'Ostatní kategorie', values: per.map(s => rest.reduce((a, k) => a - (s.byCat.get(k) ?? 0), 0)) });
  return { year, months: months.map((m, i) => ({ month: m, income: per[i].income, expenses: per[i].expenses, left: per[i].income - per[i].expenses, count: [...per[i].byCat.values()].length ? 1 : 0 })), series };
}

/* ---------- hlídač zdražení ---------- */

const PERIODS = [[7, 2], [14, 3], [30, 5], [91, 12], [365, 20]];
const SETTLEMENT = /\b(vyuctovani|nedoplatek|preplatek|doplatek|vyrovnani)\b/;
const MONTH_DAYS = 30.4375;
// Měsíční, čtvrtletní a roční platba jde podle kalendáře (stejný den, nejvýš konec měsíce), ne po pevném počtu dní.
const PERIOD_MONTHS = { 30: 1, 91: 3, 365: 12 };
// Zdražení, které uživatel nevzal na vědomí, se hlásí i po dalších platbách za novou cenu, nejdéle rok od změny.
const RISE_DAYS = 365;

/** Klíč opakované platby: protiúčet, jinak očištěný název obchodníka. */
export function recurringKey(t) {
  const acc = accountKey(t.counterAccount);
  if (acc && !/^[A-Z]{2}\d{2}/.test(acc)) return `a:${acc}`;
  const name = cleanMerchant(t.merchant || t.counterName || '');
  return name ? `m:${name}` : null;
}

/** Kolik posledních hodnot drží pohromadě (největší nejvýš 1,5× nejmenší), počítáno od indexu `end` dozadu. */
function stableRun(values, end) {
  if (end < 0) return 0;
  let lo = values[end], hi = values[end], i = end;
  while (i > 0) {
    const v = values[i - 1], nlo = Math.min(lo, v), nhi = Math.max(hi, v);
    if (nhi > 1.5 * nlo) break;
    lo = nlo;
    hi = nhi;
    i--;
  }
  return end - i + 1;
}

/**
 * Opakované platby: aspoň 3 cykly s rozestupem 7/14/30/90/365 dní (s tolerancí) a stálou částkou.
 * Posuzuje se jen poslední souvislý úsek řady: jeden vynechaný cyklus (nebo chybějící výpis) řadu nepřeruší, delší
 * přestávka začne novou. Částka platí ta poslední ustálená: jednorázová změna je zdražení či zlevnění, trvalá skoková
 * změna (záloha 1 500 → 2 500 Kč) řadu nevyřadí. Nahodilé částky opakovanou platbou nejsou.
 * Vyúčtování (doplatek, přeplatek) se k řadě přidá, ale do porovnání ceny nevstupuje; víc plateb v jednom cyklu se
 * nepočítá jako zdražení (pravidelná je ta nejbližší obvyklé částce).
 * Zdražení se porovnává s cenou před poslední výraznou změnou (riseTxnId = první platba za novou cenu), i když od ní
 * přišlo víc plateb; zdražení vzaté na vědomí po další platbě zmizí.
 * opts: {today, coverageEnd: Map accountId → poslední den pokrytý výpisem, riseSeen: Map klíč řady → riseTxnId vzaté na vědomí}
 */
export function detectRecurring(txns, { today, coverageEnd = new Map(), riseSeen = new Map() }) {
  const groups = new Map();
  for (const t of txns) {
    if (t.excluded || t.czk === null || t.czk === undefined || c(t.czk) >= 0) continue;
    if (typeOf(t.category) !== 'vydaj' || t.category === 'hotovost') continue;
    const key = recurringKey(t);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const out = [];
  for (const [key, list] of groups) {
    if (list.length < 3) continue;
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const settlements = list.filter(t => SETTLEMENT.test(headerKey(`${t.message ?? ''} ${t.bankType ?? t.type ?? ''}`)));
    const regular = list.filter(t => !settlements.includes(t));
    if (regular.length < 3) continue;
    for (const [P, tol] of PERIODS) {
      const all = [];
      for (const t of regular) {
        if (!all.length || diffDays(all.at(-1)[0].date, t.date) >= P - tol) all.push([t]);
        else all.at(-1).push(t);
      }
      if (all.length < 3) continue;
      // poslední souvislý úsek: rozestup P, nebo jednou vynechaný cyklus (2P); jinak tam řada začíná znovu
      let start = all.length - 1, normal = 0, skipped = 0;
      for (let i = all.length - 1; i > 0; i--) {
        const g = diffDays(all[i - 1][0].date, all[i][0].date);
        if (g >= P - tol && g <= P + tol) normal++;
        else if (g >= 2 * P - 2 * tol && g <= 2 * P + 2 * tol) skipped++;
        else break;
        start = i - 1;
      }
      const cycles = all.slice(start);
      // vynechaný cyklus jen výjimečně (platba co 14 dní není týdenní s vynechanými týdny)
      if (cycles.length < 3 || skipped * 2 > normal) continue;
      const inSeg = cycles.flat();
      const singles = median(cycles.filter(cy => cy.length === 1).map(cy => -c(cy[0].czk))) ?? median(inSeg.map(t => -c(t.czk)));
      const reps = cycles.map(cy => cy.reduce((best, t) => (Math.abs(-c(t.czk) - singles) < Math.abs(-c(best.czk) - singles) ? t : best)));
      const extras = cycles.flatMap((cy, i) => cy.filter(t => t !== reps[i]));
      const orig = reps.every(t => t.origCurrency && t.origCurrency === reps[0].origCurrency && t.origAmount);
      const value = t => (orig ? Math.abs(c(t.origAmount)) : -c(t.czk));
      // ustálená částka: aspoň 3 poslední platby drží pohromadě, nebo předtím aspoň 2 ustálené a pak 1–2 nové
      const values = reps.map(value), recent = stableRun(values, values.length - 1), before = stableRun(values, values.length - 1 - recent);
      if (recent < 3 && before < 2) break;
      const last = reps.at(-1), end = reps.length - 1;
      const toCzk = orig ? (-c(last.czk)) / value(last) : 1;
      const step = (from, to) => {
        const czk = Math.round((to - from) * toCzk), pct = from ? (to - from) / from : null;
        return { czk, pct, rise: pct !== null && pct >= 0.03 && czk >= 2000, drop: pct !== null && pct <= -0.03 && czk <= -2000 };
      };
      let at = end;
      for (let i = end; i > 0; i--) {
        if (i < end && (diffDays(reps[i].date, today) > RISE_DAYS || reps[i].id === riseSeen.get(key))) break;
        const s = step(values[i - 1], values[i]);
        if (s.rise && step(values[i - 1], values[end]).rise) at = i;
        if (s.rise || s.drop) break;
      }
      const prev = reps[at - 1], change = step(values[at - 1], values[end]);
      const months = PERIOD_MONTHS[P];
      const lastDate = last.date, nextDate = months ? addMonths(lastDate, months) : addDays(lastDate, P);
      const seenUntil = coverageEnd.get(last.accountId) ?? lastDate;
      const deadline = addDays(nextDate, tol + Math.max(3, Math.round(P * 0.2)));
      const ended = seenUntil > deadline && today > deadline;
      const name = displayName(last) ?? key.slice(2);
      out.push({
        key, name, counterAccount: last.counterAccount ?? null, category: last.category, period: P, cycles: cycles.length,
        firstDate: reps[0].date, lastDate, nextDate, lastAmount: -c(last.czk), prevAmount: -c(prev.czk),
        compare: orig ? { currency: last.origCurrency, last: value(last), prev: value(prev) } : null,
        changePct: change.pct, changeCzk: change.czk, rise: change.rise, drop: change.drop, riseTxnId: change.rise ? reps[at].id : null,
        state: ended ? 'skoncilo' : 'aktivni', isNew: cycles.length <= 3 && diffDays(reps[0].date, today) <= 3 * P + 2 * tol,
        monthly: Math.round(months ? -c(last.czk) / months : (-c(last.czk) * MONTH_DAYS) / P), lastTxnId: last.id, accountId: last.accountId,
        txnIds: [...reps, ...extras, ...settlements.filter(t => t.date >= reps[0].date)].map(t => t.id).slice(-48),
        settlements: settlements.slice(-6).map(t => ({ date: t.date, amount: -c(t.czk) })),
        history: reps.slice(-12).map(t => ({ date: t.date, amount: -c(t.czk) })),
      });
      break;
    }
  }
  return out.sort((a, b) => b.monthly - a.monthly);
}

/* ---------- převody mezi vlastními účty ---------- */

/**
 * Návrhy dvojic: různé účty, stejná měna, opačná částka, nejvýš 3 dny od sebe, aspoň jeden bez protiúčtu.
 * Jistě rozpoznané převody (vlastní účet) a už spárované pohyby se nenavrhují.
 */
export function proposePairs(txns) {
  const open = txns.filter(t => !t.excluded && !t.pairId && t.amount !== 0);
  const certain = t => t.category === 'prevod' && !t.unsure && t.by !== null;
  const byAmount = new Map();
  for (const t of open) {
    const k = `${t.currency}|${Math.abs(c(t.amount))}`;
    if (!byAmount.has(k)) byAmount.set(k, []);
    byAmount.get(k).push(t);
  }
  const cands = [];
  for (const list of byAmount.values()) {
    const out = list.filter(t => t.amount < 0), inn = list.filter(t => t.amount > 0);
    for (const a of out) for (const b of inn) {
      if (a.accountId === b.accountId || (a.counterAccount && b.counterAccount)) continue;
      if (certain(a) && certain(b)) continue;
      if ((a.pairRejected ?? []).includes(b.id) || (b.pairRejected ?? []).includes(a.id)) continue;
      const gap = Math.abs(diffDays(a.date, b.date));
      if (gap <= 3) cands.push({ out: a, in: b, gap });
    }
  }
  cands.sort((x, y) => x.gap - y.gap || (x.out.date < y.out.date ? -1 : 1));
  const used = new Set(), res = [];
  for (const p of cands) {
    if (used.has(p.out.id) || used.has(p.in.id)) continue;
    used.add(p.out.id);
    used.add(p.in.id);
    res.push(p);
  }
  return res;
}
