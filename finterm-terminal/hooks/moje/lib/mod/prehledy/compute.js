// Výpočty přehledů z kolekcí. `col(name)` vrací kolekci nebo undefined (modul chybí); zamčená část vyhodí LockedError.
// buildReport čte jen kolekce části `ops`; soukromá data (výdaje) počítá jen livePrivate při otevření přehledu.
import fs from 'node:fs';
import { LockedError, addDays, cleanText, dayStart, isDay, localDay, round2, sumMoney } from '../../util.js';
import { plural, safeTitle } from '../ukoly/common.js';

const LIST = 20;
// kategorie výdajů (data jádra): název a typ prijem/vydaj/neutralni; bez souboru se ukáže kód a vše je výdaj
const CATEGORIES = (() => {
  try {
    const d = JSON.parse(fs.readFileSync(new URL('../../data/kategorie.json', import.meta.url), 'utf8'));
    return new Map((d.kategorie ?? []).map(k => [k.id, { name: k.nazev, type: k.typ }]));
  } catch { return new Map(); }
})();
const categoryType = id => CATEGORIES.get(id)?.type ?? 'vydaj';
const BASELINE_DAYS = 60;
const MIN_PERIOD_DAYS = 3;
const MIN_BASE_DAYS = 14;

/** Kolekce jiného modulu: chybějící modul nebo zamčená část = null, ne chyba. */
export function safeList(col, name, filter) {
  const c = col(name);
  if (!c) return null;
  try { return c.list(filter); } catch (e) { if (e instanceof LockedError) return null; throw e; }
}

const dayOf = v => (isDay(v) ? v : typeof v === 'string' || Number.isFinite(v) ? localDay(v) : null);
const title = (v, max = 200) => { const s = cleanText(String(v ?? '')).replace(/\s+/g, ' ').trim(); return s ? [...s].slice(0, max).join('') : null; };
const byDay = key => (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function median(values) {
  const v = values.filter(x => x !== null).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
const mean = values => { const v = values.filter(x => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

/**
 * Počty z cizích modulů přes jejich ctx.api (pravidla „K vyřízení“ a výběr událostí patří Poště a Kalendáři).
 * Chybějící modul (funkce) nebo zamčená část = null, sekce se vynechá.
 */
function viaApi(fn, ...args) {
  if (typeof fn !== 'function') return null;
  try {
    const n = fn(...args);
    return Number.isInteger(n) && n >= 0 ? n : null;
  } catch (e) {
    if (e instanceof LockedError || e?.code === 'LOCKED') return null;
    throw e;
  }
}
/** E-maily k vyřízení stejně jako v Poště (posta.todoCount). */
const mailTodoCount = (api, now) => viaApi(api?.posta?.todoCount, { now });
/** Události zapnutých kalendářů ve dnech fromDay až toDay (bez něj), jako v Kalendáři (kalendar.count). */
const eventCount = (api, fromDay, toDay, opts) => viaApi(api?.kalendar?.count, fromDay, toDay, opts);

/** Uložitelný přehled za období `from`–`to` (oba dny včetně). Jen data z části ops. `api` = ctx.api (Pošta, Kalendář). */
export function buildReport(col, { from, to, today, now = dayStart(today), api = {} }) {
  const inRange = d => d !== null && d >= from && d <= to;
  const nextTo = addDays(to, 7);
  const ahead = d => d !== null && d > to && d <= nextTo;
  const out = { from, to };

  const tasks = safeList(col, 'tasks');
  if (tasks) {
    const done = tasks.filter(t => t.done && inRange(dayOf(t.doneAt))).sort(byDay('doneAt'));
    const open = tasks.filter(t => !t.done);
    out.tasks = {
      done: done.length,
      doneTitles: done.slice(0, LIST).map(t => title(t.title)),
      open: open.length,
      overdue: open.filter(t => t.due && t.due < today).length,
      next: open.filter(t => ahead(t.due)).sort(byDay('due')).slice(0, LIST).map(t => ({ title: title(t.title), due: t.due })),
    };
  }

  const deadlines = safeList(col, 'deadlines');
  if (deadlines) {
    const active = deadlines.filter(d => d.state === 'aktivni');
    out.deadlines = {
      done: deadlines.filter(d => d.state === 'hotovo' && inRange(dayOf(d.doneAt))).length,
      overdue: active.filter(d => d.date < today).length,
      // zdravotní termín jen neutrálním textem: přehled je v části ops
      next: active.filter(d => ahead(d.date)).sort(byDay('date')).slice(0, LIST).map(d => ({ title: title(safeTitle(d)), date: d.date, kind: d.kind })),
    };
  }

  const bills = safeList(col, 'bills');
  if (bills) {
    // i účet splatný dnes: „po splatnosti“ začíná až zítra, jinak by nebyl v žádném čísle
    const soonOrToday = d => ahead(d) || (d !== null && d >= today && d <= to);
    const due = bills.filter(b => b.state === 'kuhrade' && soonOrToday(dayOf(b.due)));
    const sums = new Map();
    for (const b of due) if (num(b.amount) !== null && /^[A-Z]{3}$/.test(b.currency ?? '')) sums.set(b.currency, [...(sums.get(b.currency) ?? []), b.amount]);
    out.bills = {
      paid: bills.filter(b => b.state === 'zaplaceno' && inRange(dayOf(b.paidAt))).length,
      due: due.length,
      overdue: bills.filter(b => b.state === 'kuhrade' && dayOf(b.due) !== null && dayOf(b.due) < today).length,
      sums: [...sums].map(([currency, list]) => ({ currency, amount: sumMoney(list) })),
    };
  }

  const mails = safeList(col, 'mails');
  const waiting = mailTodoCount(api, now);
  if (mails && waiting !== null) {
    out.mail = { received: mails.filter(m => m.dir === 'in' && !m.bulk && inRange(dayOf(m.at))).length, waiting };
  }

  const next = eventCount(api, addDays(to, 1), addDays(nextTo, 1));
  if (next !== null) out.calendar = { next };

  const daily = safeList(col, 'daily');
  if (daily) {
    const days = daily.map(d => ({ day: dayOf(d.day ?? d.id), sleep: num(d.sleepMin), steps: num(d.steps) })).filter(d => d.day);
    const period = days.filter(d => inRange(d.day));
    const baseFrom = addDays(from, -BASELINE_DAYS);
    const base = days.filter(d => d.day >= baseFrom && d.day < from);
    const pick = (list, k) => list.map(d => d[k]).filter(v => v !== null);
    const metric = k => {
      const p = pick(period, k), b = pick(base, k);
      return { value: p.length >= MIN_PERIOD_DAYS ? Math.round(mean(p)) : null, base: b.length >= MIN_BASE_DAYS ? Math.round(median(b)) : null, days: p.length };
    };
    out.body = { sleepMin: metric('sleep'), steps: metric('steps') };
  }
  return out;
}

/**
 * Ranní počty: jen čísla, žádné názvy. Schůzky a e-maily počítají Kalendář a Pošta (kalendar.count, posta.todoCount): schůzky ze zapnutých kalendářů, které dnes
 * ještě probíhají (i vícedenní), e-maily podle „K vyřízení“ v Poště, termíny do týdne zvlášť od prošlých. Termín splatnosti
 * účtu, který se počítá mezi účty k úhradě, se mezi termíny nepočítá.
 */
export function morningCounts(col, today, now = dayStart(today), api = {}) {
  const c = {};
  const tasks = safeList(col, 'tasks', t => !t.done && t.due && t.due <= today);
  if (tasks) { c.tasks = tasks.length; c.overdue = tasks.filter(t => t.due < today).length; }
  const week = addDays(today, 7), soon = addDays(today, 3);
  const deadlines = safeList(col, 'deadlines', d => d.state === 'aktivni' && d.date <= week && !(d.sourceKey?.startsWith('ucet:') && d.date <= soon));
  if (deadlines) { c.deadlines = deadlines.filter(d => d.date >= today).length; c.deadlinesOverdue = deadlines.filter(d => d.date < today).length; }
  const events = eventCount(api, today, addDays(today, 1), { notBefore: now });
  if (events !== null) c.events = events;
  const mails = mailTodoCount(api, now);
  if (mails !== null) c.mails = mails;
  const bills = safeList(col, 'bills', b => b.state === 'kuhrade' && dayOf(b.due) !== null && dayOf(b.due) <= soon);
  if (bills) c.bills = bills.length;
  return c;
}

/** Procento se znaménkem a desetinnou čárkou: +0,8 %, −1,2 %. */
export function pctText(p) {
  const v = Math.round(Math.abs(p) * 10) / 10;
  return `${p > 0 && v ? '+' : p < 0 && v ? '−' : ''}${v.toFixed(1).replace('.', ',')} %`;
}

/** Text ranního upozornění: jen počty a procento, bez jmen, částek a obsahu. */
export function briefText(c, portfolio) {
  const parts = [];
  if (c.tasks) parts.push(`${plural(c.tasks, 'úkol', 'úkoly', 'úkolů')}${c.overdue ? ` (${c.overdue} po termínu)` : ''}`);
  if (c.events) parts.push(plural(c.events, 'schůzka', 'schůzky', 'schůzek'));
  if (c.deadlines) parts.push(`${plural(c.deadlines, 'termín', 'termíny', 'termínů')} do týdne${c.deadlinesOverdue ? ` (${c.deadlinesOverdue} po termínu)` : ''}`);
  else if (c.deadlinesOverdue) parts.push(`${plural(c.deadlinesOverdue, 'termín', 'termíny', 'termínů')} po termínu`);
  if (c.bills) parts.push(`${plural(c.bills, 'účet', 'účty', 'účtů')} k úhradě`);
  if (c.mails) parts.push(`${plural(c.mails, 'e-mail', 'e-maily', 'e-mailů')} k vyřízení`);
  const day = parts.length ? `Dnes: ${parts.join(', ')}.` : 'Dnes na vás nic nečeká.';
  const pf = portfolio?.status === 'ok' && portfolio.dayPct !== null ? ` Portfolio ${pctText(portfolio.dayPct)}.` : '';
  return `${day}${pf}`;
}

/** Text týdenního nebo měsíčního upozornění: jen počty. */
export function reportText(type, r) {
  const parts = [];
  if (r.tasks) parts.push(`splněno ${plural(r.tasks.done, 'úkol', 'úkoly', 'úkolů')}`);
  const next = (r.tasks?.next.length ?? 0) + (r.deadlines?.next.length ?? 0);
  if (r.tasks || r.deadlines) parts.push(`${next} ${type === 'tyden' ? 'na příští týden' : 'na další týden'}`);
  const head = type === 'tyden' ? 'Týdenní přehled je připravený' : 'Měsíční přehled je připravený';
  return parts.length ? `${head}: ${parts.join(', ')}.` : `${head}.`;
}

/**
 * Soukromá část přehledu (výdaje z výpisů), jen k zobrazení: nikdy se neukládá. Počítá se stejně jako měsíc v modulu
 * Výdaje: den podle `monthBy` (provedeno/zaúčtováno), vyřazené pohyby a pohyby bez částky v Kč se nepočítají, součty
 * podle typu kategorie – příjmy, výdaje (vratka kategorii snižuje), převody a spoření/investice stranou.
 * null = modul výdajů tu není; {locked:true} = soukromá část je zavřená.
 */
export function livePrivate(col, { from, to }, { monthBy = 'provedeno' } = {}) {
  const c = col('txns');
  if (!c) return { expenses: null };
  const dayOfTxn = t => dayOf(monthBy === 'zauctovano' ? t.booked : t.date ?? t.booked);
  let list;
  try { list = c.list(t => { if (t.excluded) return false; const d = dayOfTxn(t); return d !== null && d >= from && d <= to; }); } catch (e) {
    if (e instanceof LockedError) return { expenses: null, locked: true };
    throw e;
  }
  if (!list.length) return { expenses: { currency: 'CZK', income: null, spent: null, balance: null, savings: null, count: 0, skipped: 0, categories: [] } };
  const byCat = new Map();
  let skipped = 0;
  for (const t of list) {
    const v = num(t.czk);
    if (v === null) { skipped++; continue; } // cizí měna zatím bez kurzu
    byCat.set(t.category ?? null, (byCat.get(t.category ?? null) ?? 0) + Math.round(v * 100));
  }
  let income = 0, spent = 0, savings = 0;
  const cats = [];
  for (const [cat, cents] of byCat) {
    const type = categoryType(cat);
    if (type === 'prijem') income += cents;
    else if (type === 'vydaj') {
      spent -= cents;
      if (cents < 0) cats.push({ name: CATEGORIES.get(cat)?.name ?? title(cat, 60) ?? 'Nezařazeno', amount: -cents / 100 });
    } else if (cat === 'investice') savings -= cents;
  }
  const categories = cats.sort((a, b) => b.amount - a.amount).slice(0, 8);
  return {
    expenses: { currency: 'CZK', income: income / 100, spent: spent / 100, balance: round2((income - spent) / 100), savings: savings / 100, count: list.length, skipped, categories },
  };
}
