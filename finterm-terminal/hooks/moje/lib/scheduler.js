// Opakované a denní úlohy. Neběží, dokud je jejich část trezoru zavřená, a nikdy neběží dvakrát současně.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LockedError, addDays, isDay, localDay, writeFileAtomic, zonedToUtc } from './util.js';

const TICK_MS = 15_000;
const JITTER = 0.1;
const COMPS = ['ops', 'private'];

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_CATCH_UP_HOURS = 23;

const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const localTime = (ts) => timeFormat.format(ts);
/** Okamžik místního času `time` ve dni `day` (při přeskočené hodině první platný okamžik po ní). */
const slotAt = (day, time) => {
  const [y, m, d] = day.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  return zonedToUtc({ y, m, d, h, min, s: 0 }, 'Europe/Prague');
};
const isLocked = (err) => err instanceof LockedError || err?.code === 'LOCKED';
const iso = (ts) => (ts === null ? null : new Date(ts).toISOString());

export function createScheduler(ctx, { tickMs = TICK_MS, random = Math.random } = {}) {
  const { clock, vault } = ctx;
  const file = join(ctx.dataDir, 'scheduler.json');
  const tasks = new Map();
  const days = loadDays();
  // Okno dohnání je aspoň dva tiky (nejméně minuta): tik skoro nikdy nepadne přesně na plánovaný okamžik.
  const catchUpFloor = Math.max(2 * tickMs, 60_000);
  // Klíč je v paměti dřív než načtené záznamy, proto rozhoduje až událost otevření, ne samotný stav trezoru.
  const ready = Object.fromEntries(COMPS.map((c) => [c, vault.info()[c] === 'open']));
  const closings = Object.fromEntries(COMPS.map((c) => [c, 0]));
  let saving = Promise.resolve();
  let timer = null;
  let stopped = false;

  // Soubor obsahuje jen názvy úloh a den posledního spuštění.
  function loadDays() {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      return new Map(Object.entries(raw?.daily ?? {}).filter(([, day]) => isDay(day)));
    } catch (err) {
      if (err.code !== 'ENOENT') ctx.log(`scheduler: scheduler.json ${err.code ?? 'je poškozený'}`);
      return new Map();
    }
  }

  function saveDays() {
    const write = () => writeFileAtomic(file, `${JSON.stringify({ v: 1, daily: Object.fromEntries(days) }, null, 1)}\n`, { mode: 0o600 });
    saving = saving.then(write, write);
    return saving;
  }

  function add(name, fn, comp, rest) {
    if (typeof name !== 'string' || !name || typeof fn !== 'function') throw new TypeError('scheduler: chybí název nebo funkce');
    if (comp !== null && !COMPS.includes(comp)) throw new TypeError(`scheduler: ${name}: neznámá část`);
    if (tasks.has(name)) throw new TypeError(`scheduler: úloha ${name} už existuje`);
    tasks.set(name, { name, fn, comp, running: null, runs: 0, lastRun: null, lastOk: null, lastError: null, ...rest });
    if (!timer && !stopped) {
      timer = setInterval(tick, tickMs);
      timer.unref?.();
    }
  }

  function every(name, minutes, fn, { comp = null } = {}) {
    if (!(minutes > 0)) throw new TypeError(`scheduler: ${name}: neplatný interval`);
    add(name, fn, comp, { type: 'every', interval: minutes * 60_000, nextAt: 0 });
  }

  /**
   * Jednou za místní den v čase `time`: 'HH:MM', nebo funkce, která ho vrátí (čas z nastavení; null = dnes neběžet).
   * Zmeškaný běh (server stál, část byla zavřená) se dožene nejvýš `catchUpHours` po plánovaném čase, i přes půlnoc;
   * bez té volby jen do konce téhož místního dne. Okno je vždy aspoň dva tiky (nejméně minuta), i s catchUpHours: 0.
   */
  function daily(name, time, fn, { comp = null, catchUpHours = null } = {}) {
    if (typeof time !== 'function' && !TIME.test(time)) throw new TypeError(`scheduler: ${name}: neplatný čas`);
    if (catchUpHours !== null && !(Number.isFinite(catchUpHours) && catchUpHours >= 0 && catchUpHours <= MAX_CATCH_UP_HOURS)) throw new TypeError(`scheduler: ${name}: neplatné catchUpHours`);
    add(name, fn, comp, { type: 'daily', time, catchUp: catchUpHours === null ? null : Math.max(catchUpHours * 3_600_000, catchUpFloor), warned: false });
  }

  /** Čas denní úlohy; chyba nebo neplatná hodnota z funkce = dnes neběžet. */
  function timeOf(task) {
    if (typeof task.time !== 'function') return task.time;
    let value;
    try { value = task.time(); } catch (err) {
      if (!isLocked(err) && !task.warned) { task.warned = true; ctx.log(`scheduler: ${task.name} čas ${err?.code ?? err?.name ?? 'ERR'}`); }
      return null;
    }
    if (value === null || value === undefined || value === '') return null;
    if (!TIME.test(value)) {
      if (!task.warned) { task.warned = true; ctx.log(`scheduler: ${task.name} neplatný čas`); }
      return null;
    }
    task.warned = false;
    return value;
  }

  /** Den plánovaného běhu, který je teď na řadě, nebo null. */
  function dueDay(task, now) {
    const time = timeOf(task);
    if (!time) return null;
    const today = localDay(now);
    const yesterday = addDays(today, -1);
    const last = days.get(task.name);
    // Den z daleké budoucnosti pochází ze špatně nastavených hodin a nesmí úlohu zablokovat.
    const done = (day) => last !== undefined && last >= day && last <= addDays(today, 1);
    if (localTime(now) >= time) {
      if (done(today)) return null;
      return task.catchUp === null || now - slotAt(today, time) <= task.catchUp ? today : null;
    }
    // Před dnešním časem jen dohnání včerejška, a to jen s výslovným oknem.
    if (task.catchUp === null || done(yesterday)) return null;
    return now - slotAt(yesterday, time) <= task.catchUp ? yesterday : null;
  }

  function isDue(task, now) {
    if (task.type === 'every') {
      // Hodiny se mohly vrátit (Raspberry Pi bez baterie), jinak by úloha čekala o ten posun déle.
      if (task.nextAt - now > task.interval * (1 + JITTER)) task.nextAt = now + task.interval;
      return now >= task.nextAt;
    }
    return dueDay(task, now) !== null;
  }

  async function run(task) {
    const started = clock();
    const today = task.type === 'daily' ? (dueDay(task, started) ?? localDay(started)) : localDay(started);
    const before = days.get(task.name);
    const closed = closings[task.comp];
    let interrupted = false;
    task.lastRun = started;
    task.runs += 1;
    if (task.type === 'daily') {
      // Zapsat předem: pád uprostřed běhu nesmí po restartu úlohu zopakovat.
      days.set(task.name, today);
      await saveDays().catch((err) => ctx.log(`scheduler: scheduler.json ${err?.code ?? 'ERR'}`));
    }
    try {
      await task.fn();
      task.lastOk = clock();
      task.lastError = null;
    } catch (err) {
      // Jen když se během běhu zavřela vlastní část úlohy. Zavřená cizí část je chyba, jinak by se úloha točila dokola.
      interrupted = isLocked(err) && closings[task.comp] !== closed;
      if (interrupted) {
        if (task.type === 'daily') {
          if (before === undefined) days.delete(task.name);
          else days.set(task.name, before);
          await saveDays().catch((e) => ctx.log(`scheduler: scheduler.json ${e?.code ?? 'ERR'}`));
        }
      } else {
        const code = String(err?.code ?? err?.name ?? 'ERR').replace(/[^\w-]/g, '').slice(0, 40);
        task.lastError = { at: clock(), code, message: String(err?.message ?? '').slice(0, 300) };
        ctx.log(`scheduler: ${task.name} skončila chybou ${code}`);
      }
    }
    if (task.type === 'every') {
      const spread = 1 - JITTER + 2 * JITTER * random();
      task.nextAt = clock() + (interrupted ? 0 : Math.round(task.interval * spread));
    }
  }

  function tick() {
    if (stopped) return;
    const now = clock();
    const open = vault.info();
    for (const task of tasks.values()) {
      if (task.running || (task.comp && !(ready[task.comp] && open[task.comp] === 'open')) || !isDue(task, now)) continue;
      task.running = run(task).finally(() => { task.running = null; });
    }
  }

  function status() {
    return [...tasks.values()].map((t) => ({
      name: t.name,
      type: t.type,
      comp: t.comp,
      running: Boolean(t.running),
      runs: t.runs,
      lastRun: iso(t.lastRun),
      lastOk: iso(t.lastOk),
      lastError: t.lastError && { ...t.lastError, at: iso(t.lastError.at) },
      nextAt: t.type === 'every' && t.nextAt ? iso(t.nextAt) : null,
      time: t.type === 'daily' ? (typeof t.time === 'function' ? timeOf(t) : t.time) : null,
    }));
  }

  const idle = () => Promise.all([...tasks.values()].map((t) => t.running));

  async function stop() {
    stopped = true;
    clearInterval(timer);
    timer = null;
    await idle();
    await saving.catch(() => {});
  }

  for (const comp of COMPS) {
    ctx.on(`open:${comp}`, () => {
      ready[comp] = true;
      // Až po ostatních posluchačích otevření, aby moduly měly připravená data.
      setImmediate(tick);
    });
    ctx.on(`close:${comp}`, () => {
      ready[comp] = false;
      closings[comp] += 1;
    });
  }

  return { every, daily, status, tick, idle, stop };
}
