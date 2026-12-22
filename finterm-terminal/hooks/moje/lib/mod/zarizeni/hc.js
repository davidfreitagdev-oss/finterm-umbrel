// Příjem dávek z aplikace HC Webhook (Health Connect v telefonu) a denní souhrn z uložených položek.
// Pravidla: přes zdroje se nic nesčítá, rostoucí denní součet se nahrazuje,
// noční hodnoty patří dni probuzení, den má 23 až 25 hodin. Čisté funkce bez vstupu a výstupu.
import { TZ, addDays, dayStart, localDay, zonedToUtc } from '../../util.js';

const MIN = 60_000;
const SLOT = 300_000;
const BUCKETS = new Set([1, 5, 15].map((m) => m * MIN));
const ISO = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/;
const MAX_STAGES = 1000;

/** Čas z telefonu: ISO 8601 vždy s posunem; čas bez posunu by se tiše vzal v zóně serveru, proto chyba. */
export function parseTime(s) {
  const m = typeof s === 'string' && s.length <= 40 && ISO.exec(s);
  if (!m) throw new Error('čas');
  const base = m[1].length === 16 ? `${m[1]}:00` : m[1];
  const ms = Date.parse(`${base}.${`${m[2] || ''}000`.slice(0, 3)}${m[3]}`);
  if (!Number.isFinite(ms) || ms < 946_684_800_000 || ms > 4_102_444_800_000) throw new Error('čas mimo rozsah');
  return ms;
}

/** Okamžik místního času dne (hodina) ve správné zóně, i ve dnech se změnou času. */
export function localMs(day, hour = 0, tz = TZ) {
  if (!hour) return dayStart(day, tz);
  const [y, m, d] = day.split('-').map(Number);
  return zonedToUtc({ y, m, d, h: hour }, tz);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pct = (v) => (v > 0 && v <= 1 ? v * 100 : v);
const POINT = {
  heart_rate: ['bpm', 25, 250], heart_rate_variability: ['rmssd_millis', 1, 500], oxygen_saturation: ['percentage', 50, 100, pct],
  respiratory_rate: ['rate', 3, 80], skin_temperature: ['delta_celsius', -15, 15], resting_heart_rate: ['bpm', 25, 200],
  weight: ['kilograms', 1, 500], body_fat: ['percentage', 1, 80, pct], body_temperature: ['celsius', 25, 45],
};
const TOTAL = { steps: ['count', 200_000], distance: ['meters', 1_000_000], active_calories: ['calories', 30_000], total_calories: ['calories', 30_000] };
const OTHER = ['sleep', 'exercise', 'blood_pressure'];
const STAGE = { 0: 'unknown', 1: 'awake', 2: 'asleep', 3: 'awake', 4: 'light', 5: 'deep', 6: 'rem', 7: 'awake' };
export const KNOWN_TYPES = [...Object.keys(TOTAL), ...Object.keys(POINT), ...OTHER];

const short = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const sourceOf = (it) => {
  const m = it?.metadata;
  return m?.data_origin ? { app: short(String(m.data_origin), 100), dev: short(m.device?.model, 100) } : { app: null, dev: null };
};

/**
 * Jedna dávka → operace {op:'put', key, rec} | {op:'del', type, id}. Vadná položka se přeskočí a započítá do `bad`,
 * neznámý typ do `unknown`; celá dávka se kvůli jedné položce nikdy neodmítá (telefon by ji posílal pořád dokola).
 * `test:true` (tlačítko Test Webhook) nese smyšlená data a neukládá se.
 */
export function normalize(payload, { tz = TZ } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('kořen');
  if (payload.test === true) return { test: true, seq: 0, ops: [], bad: 0, unknown: [], counts: {} };
  const seq = parseTime(payload.timestamp);
  const utc = payload.timezone === 'UTC';
  const ops = [];
  const unknown = [];
  const counts = {};
  let bad = 0;
  const base = (it) => {
    const id = short(typeof it.metadata?.id === 'string' ? it.metadata.id : null, 120);
    return { ...sourceOf(it), id, mod: it.metadata?.last_modified_time ? parseTime(it.metadata.last_modified_time) : seq, seq };
  };
  const put = (type, key, rec) => { ops.push({ op: 'put', key, rec }); counts[type] = (counts[type] ?? 0) + 1; };
  for (const [type, items] of Object.entries(payload)) {
    if (!Array.isArray(items) || type === 'deleted') continue;
    if (!(type in POINT) && !(type in TOTAL) && !OTHER.includes(type)) { if (unknown.length < 50) unknown.push(String(type).slice(0, 40)); continue; }
    for (const it of items) {
      try {
        if (!it || typeof it !== 'object') throw new Error('položka');
        if (type in TOTAL) {
          const [field, max] = TOTAL[type];
          const v = num(it[field]); const s = parseTime(it.start_time); const e = parseTime(it.end_time);
          if (v === null || v < 0 || v > max || e <= s) throw new Error('hodnota');
          if (it.metadata) {
            const b = base(it);
            put(type, `${type}|r|${b.id || `${s}|${e}|${b.app}`}`, { k: 'raw', t: type, s, e, v, ...b });
          } else if (BUCKETS.has(e - s) && s % (e - s) === 0) {
            put(type, `${type}|b|${s}`, { k: 'bucket', t: type, s, e, v, seq });
          } else {
            const day = utc ? localDay(s, tz) : it.start_time.slice(0, 10);
            put(type, `${type}|d|${day}`, { k: 'total', t: type, day, s, e, v, seq });
          }
        } else if (type in POINT) {
          const [field, lo, hi, conv] = POINT[type];
          const skin = type === 'skin_temperature';
          const agg = skin ? 'avg_delta_celsius' in it : 'avg' in it;
          const s = parseTime(it.time);
          const c = conv || ((x) => x);
          const get = (f) => { const x = num(it[f]); return x === null ? null : c(x); };
          const v = get(agg ? (skin ? 'avg_delta_celsius' : 'avg') : field);
          if (v === null || v < lo || v > hi) throw new Error('hodnota');
          const b = base(it);
          if (agg) put(type, `${type}|b|${s}`, { k: 'pt', t: type, s, v, min: get(skin ? 'min_delta_celsius' : 'min') ?? v, max: get(skin ? 'max_delta_celsius' : 'max') ?? v, agg: true, ...b, id: null });
          // jeden záznam tepu nese mnoho vzorků, proto je čas součástí klíče
          else put(type, `${type}|r|${b.id || b.app}|${s}`, { k: 'pt', t: type, s, v, min: v, max: v, ...b });
        } else if (type === 'blood_pressure') {
          const s = parseTime(it.time); const sys = num(it.systolic); const dia = num(it.diastolic);
          if (!(sys >= 40 && sys <= 300 && dia >= 20 && dia <= 200)) throw new Error('hodnota');
          const b = base(it);
          put(type, `${type}|r|${b.id || `${b.app}|${s}`}`, { k: 'bp', t: type, s, sys, dia, ...b });
        } else if (type === 'sleep') {
          const e = parseTime(it.session_end_time); const dur = num(it.duration_seconds);
          if (!(dur > 0 && dur <= 86_400)) throw new Error('délka');
          const stages = (Array.isArray(it.stages) ? it.stages : []).slice(0, MAX_STAGES)
            .map((x) => [parseTime(x.start_time), parseTime(x.end_time), STAGE[x.stage] || 'unknown'])
            .filter((x) => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
          const b = base(it); const s = e - dur * 1000;
          put(type, `sleep|r|${b.id || `${b.app}|${s}`}`, { k: 'sleep', t: type, s, e, stages, ...b });
        } else if (type === 'exercise') {
          const s = parseTime(it.start_time); const e = parseTime(it.end_time);
          if (e <= s || e - s > 86_400_000) throw new Error('délka');
          const b = base(it);
          put(type, `exercise|r|${b.id || `${b.app}|${s}`}`, {
            k: 'ex', t: type, s, e, code: String(it.type ?? '').slice(0, 20), title: short(it.title, 200),
            distance_m: num(it.distance_meters), steps: num(it.steps), hr_avg: num(it.avg_heart_rate_bpm), hr_max: num(it.max_heart_rate_bpm), ...b,
          });
        }
      } catch { bad++; }
    }
  }
  for (const d of Array.isArray(payload.deleted) ? payload.deleted.slice(0, 25_000) : []) {
    if (d && typeof d.id === 'string' && typeof d.type === 'string' && d.id.length <= 120) ops.push({ op: 'del', type: d.type.slice(0, 40), id: d.id });
  }
  return { test: false, seq, ops, bad, unknown, counts };
}

/** Den, pod kterým se položka ukládá (spánek pod dnem probuzení). */
export function homeDay(r, tz = TZ) {
  if (r.k === 'total') return r.day;
  if (r.k === 'sleep') return localDay(r.e, tz);
  return localDay(r.s, tz);
}

/** Dny, jejichž souhrn položka mění; večerní vzorek patří i k noci, která končí zítra. */
export function daysOf(r, tz = TZ) {
  if (r.k === 'total') return [r.day];
  if (r.k === 'raw' || r.k === 'bucket') {
    const out = [];
    for (let d = localDay(r.s, tz), last = localDay(r.e - 1, tz); d <= last && out.length < 3; d = addDays(d, 1)) out.push(d);
    return out;
  }
  if (r.k === 'sleep') return [localDay(r.e, tz)];
  const d = localDay(r.s, tz);
  return r.k === 'pt' ? [d, addDays(d, 1)] : [d];
}

// je součet `a` lepší než `b`? Dřívější začátek, pak pozdější konec, při shodě novější dávka.
const wider = (a, b) => (Math.abs(a.s - b.s) > 1000 ? a.s < b.s : a.e !== b.e ? a.e > b.e : a.seq >= b.seq);
const wins = (a, b) => (a.k === 'total' ? wider(a, b) : a.k === 'raw' || a.k === 'sleep' || a.k === 'ex' || a.k === 'bp' || (a.k === 'pt' && !a.agg) ? a.mod >= b.mod : a.seq >= b.seq);

/**
 * Promítne operace do položek po dnech. `dayItems(day)` vrací měnitelný objekt klíč → položka (založí prázdný),
 * `allDays()` seznam uložených dnů (jen pro mazání podle id). Vrací {dirty: dny k přepočtu, touched: změněné dny úložiště}.
 */
export function apply(norm, { dayItems, allDays, tz = TZ }) {
  const dirty = new Set();
  const touched = new Set();
  const mark = (r) => { for (const d of daysOf(r, tz)) dirty.add(d); };
  const dels = [];
  for (const o of norm.ops) {
    if (o.op === 'del') { dels.push(o); continue; }
    const home = homeDay(o.rec, tz);
    // téže položce se mohl posunout čas přes půlnoc: hledá se i v sousedních dnech
    let where = null;
    for (const d of [home, addDays(home, -1), addDays(home, 1)]) {
      const items = dayItems(d, false);
      if (items && Object.hasOwn(items, o.key)) { where = d; break; }
    }
    const old = where ? dayItems(where, false)[o.key] : null;
    if (old && !wins(o.rec, old)) continue;
    if (old) { mark(old); delete dayItems(where, false)[o.key]; touched.add(where); }
    dayItems(home, true)[o.key] = o.rec;
    touched.add(home);
    mark(o.rec);
  }
  if (dels.length) {
    const wanted = new Set(dels.map((o) => `${o.type}\n${o.id}`));
    for (const d of allDays()) {
      const items = dayItems(d, false);
      if (!items) continue;
      for (const [k, r] of Object.entries(items)) {
        if (r.id && wanted.has(`${r.t}\n${r.id}`)) { mark(r); delete items[k]; touched.add(d); }
      }
    }
  }
  return { dirty, touched };
}

// ───────────── denní souhrn ─────────────

const r1 = (x, n = 1) => (x === null || x === undefined ? null : Math.round(x * 10 ** n) / 10 ** n);
const mean = (a) => (a.length ? a.reduce((p, c) => p + c, 0) / a.length : null);
const median = (a) => {
  if (!a.length) return null;
  const b = [...a].sort((x, y) => x - y); const m = b.length >> 1;
  return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
};
const group = (a, f) => { const m = new Map(); for (const x of a) { const k = f(x); if (m.has(k)) m.get(k).push(x); else m.set(k, [x]); } return m; };

/** Jeden zdroj z několika: první podle priority uživatele, jinak nejvyšší skóre, při shodě podle abecedy. Nikdy se nesčítá. */
export function pick(groups, prio, score) {
  for (const p of prio) if (groups.has(p)) return p;
  return [...groups.keys()].sort((a, b) => score(groups.get(b)) - score(groups.get(a)) || String(a).localeCompare(String(b)))[0];
}
const prioOf = (prio, r) => { const i = prio.indexOf(r.app); return i < 0 ? 99 : i; };

/**
 * Souhrn dne z položek dne a obou sousedních dnů (`all`). `totals` = denní součty uložené pod tímto dnem.
 * Výsledek odpovídá testovacím vektorům z podkladu (kap. 4.8).
 */
export function summarize(all, day, { tz = TZ, prio = [], now = Date.now() } = {}) {
  const A = localMs(day, 0, tz); const B = localMs(addDays(day, 1), 0, tz);
  const out = { day, partial: now < B };
  for (const t of Object.keys(TOTAL)) {
    const name = { steps: 'steps', distance: 'distance_m', active_calories: 'active_kcal', total_calories: 'total_kcal' }[t];
    const cand = [];
    const tot = all.find((r) => r.k === 'total' && r.t === t && r.day === day);
    if (tot) cand.push({ v: tot.v, app: null, method: 'phone_total', from: tot.s, to: tot.e });
    // interval přes půlnoc se dělí poměrem času
    const share = (r) => (r.v * Math.max(0, Math.min(r.e, B) - Math.max(r.s, A))) / (r.e - r.s);
    const bk = all.filter((r) => r.k === 'bucket' && r.t === t && r.e > A && r.s < B);
    if (bk.length) cand.push({ v: bk.reduce((p, r) => p + share(r), 0), app: null, method: 'buckets', from: Math.max(A, Math.min(...bk.map((r) => r.s))), to: Math.min(B, Math.max(...bk.map((r) => r.e))) });
    const raw = group(all.filter((r) => r.k === 'raw' && r.t === t && r.e > A && r.s < B), (r) => r.app);
    if (raw.size) {
      const val = (rs) => {
        const big = rs.filter((r) => r.e - r.s >= 0.8 * (B - A)).sort((a, b) => b.mod - a.mod)[0];
        return big ? { v: share(big), rs: [big] } : { v: rs.reduce((p, r) => p + share(r), 0), rs };
      };
      const app = pick(raw, prio, (rs) => val(rs).v); const x = val(raw.get(app));
      cand.push({ v: x.v, app, method: 'raw_one_source', from: Math.max(A, Math.min(...x.rs.map((r) => r.s))), to: Math.min(B, Math.max(...x.rs.map((r) => r.e))), estimate: x.rs.some((r) => r.e > now) || undefined });
    }
    if (cand.length) {
      const c = cand[0];
      out[name] = { value: Math.round(c.v), method: c.method, app: c.app, full: c.from <= A + 1000 && c.to >= B - 1000 && !c.estimate, ...(c.estimate ? { estimate: true } : {}) };
    }
  }
  // spánek: den probuzení; jeden zdroj; hlavní = nejdelší, ostatní nepřekryté = zdřímnutí
  const asleepOf = (r) => {
    if (!r.stages.length) return (r.e - r.s) / MIN;
    const x = r.stages.filter((q) => ['light', 'deep', 'rem', 'asleep'].includes(q[2]));
    return x.length ? x.reduce((p, q) => p + (q[1] - q[0]) / MIN, 0) : null;
  };
  const sl = group(all.filter((r) => r.k === 'sleep' && localDay(r.e, tz) === day), (r) => r.app);
  let main = null;
  if (sl.size) {
    const app = pick(sl, prio, (rs) => (rs.some((r) => r.stages.length) ? 1e6 : 0) + Math.max(...rs.map((r) => asleepOf(r) ?? 0)));
    const kept = [];
    for (const r of [...sl.get(app)].sort((a, b) => (b.e - b.s) - (a.e - a.s) || b.mod - a.mod)) if (!kept.some((k) => Math.min(k.e, r.e) > Math.max(k.s, r.s))) kept.push(r);
    main = kept[0];
    const st = main.stages.length > 0;
    const sum = (n) => r1(main.stages.filter((q) => q[2] === n).reduce((p, q) => p + (q[1] - q[0]) / MIN, 0), 1);
    out.sleep = {
      app, id: main.id, start: main.s, end: main.e, in_bed_min: r1((main.e - main.s) / MIN), asleep_min: r1(asleepOf(main)), stages: st,
      ...(st ? { awake_min: sum('awake'), light_min: sum('light'), deep_min: sum('deep'), rem_min: sum('rem') } : {}),
      naps_min: r1(kept.slice(1).reduce((p, r) => p + (asleepOf(r) ?? 0), 0)), stageList: main.stages,
    };
  }
  const pts = (t) => all.filter((r) => r.k === 'pt' && r.t === t);
  const inDay = (r) => r.s >= A && r.s < B;
  const one = (rs) => {
    const g = group(rs, (r) => (r.agg ? null : r.app));
    return g.size ? g.get(pick(g, prio, (x) => new Set(x.map((r) => Math.floor(r.s / SLOT))).size)) : [];
  };
  // tep: průměr pětiminutových průměrů, aby husté vzorky z cvičení nepřevážily
  const hr = one(pts('heart_rate').filter(inDay));
  if (hr.length) {
    out.hr = {
      avg: r1(mean([...group(hr, (r) => Math.floor(r.s / SLOT)).values()].map((x) => mean(x.map((r) => r.v))))),
      min: Math.min(...hr.map((r) => r.min)), max: Math.max(...hr.map((r) => r.max)), slots: new Set(hr.map((r) => Math.floor(r.s / SLOT))).size, points: hr,
    };
  }
  const last = (t) => {
    const g = group(pts(t).filter(inDay), (r) => r.app);
    if (!g.size) return null;
    return [...g.get(pick(g, prio, (x) => Math.max(...x.map((r) => r.s))))].sort((a, b) => a.s - b.s || a.mod - b.mod).at(-1);
  };
  for (const [t, name, n] of [['resting_heart_rate', 'resting_hr', 0], ['weight', 'weight_kg', 1], ['body_fat', 'body_fat_pct', 1], ['body_temperature', 'body_temp_c', 1]]) {
    const r = last(t);
    if (r) out[name] = { value: r1(r.v, n), time: r.s, app: r.app };
  }
  for (const [t, name, f, n] of [['heart_rate_variability', 'hrv_rmssd_ms', median, 1], ['oxygen_saturation', 'spo2_pct', mean, 1], ['respiratory_rate', 'resp_rate', mean, 1], ['skin_temperature', 'skin_temp_delta_c', mean, 2]]) {
    const p = pts(t);
    let m = 'sleep';
    let x = main ? p.filter((r) => r.s >= main.s && r.s <= main.e) : [];
    if (!x.length) { m = 'night'; const N = localMs(day, 6, tz); x = p.filter((r) => r.s >= A && r.s < N); }
    // ne vzorky z noci, která patří jinému dni
    if (!x.length) { m = 'day'; x = p.filter((r) => inDay(r) && !all.some((z) => z.k === 'sleep' && r.s >= z.s && r.s <= z.e && localDay(z.e, tz) !== day)); }
    x = one(x);
    if (x.length) out[name] = { value: r1(f(x.map((r) => r.v)), n), min: r1(Math.min(...x.map((r) => r.min)), n), max: r1(Math.max(...x.map((r) => r.max)), n), n: x.length, window: m };
  }
  const bp = all.filter((r) => r.k === 'bp' && inDay(r)).sort((a, b) => a.s - b.s);
  if (bp.length) out.bp = { sys: Math.round(mean(bp.map((r) => r.sys))), dia: Math.round(mean(bp.map((r) => r.dia))), n: bp.length, list: bp.map((r) => [r.s, r.sys, r.dia]) };
  const ex = all.filter((r) => r.k === 'ex' && inDay(r)).sort((a, b) => prioOf(prio, a) - prioOf(prio, b) || (b.e - b.s) - (a.e - a.s));
  const uniq = [];
  for (const r of ex) if (!uniq.some((u) => Math.abs(u.s - r.s) <= 3 * MIN && Math.min(u.e, r.e) - Math.max(u.s, r.s) >= 0.5 * Math.min(u.e - u.s, r.e - r.s))) uniq.push(r);
  if (uniq.length) out.exercise = uniq.sort((a, b) => a.s - b.s).map((r) => ({ id: r.id, start: r.s, end: r.e, min: r1((r.e - r.s) / MIN), code: r.code, title: r.title, distance_m: r.distance_m, steps: r.steps, hr_avg: r.hr_avg, hr_max: r.hr_max, app: r.app }));
  return out;
}

const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const rnd = (v) => (v === null || v === undefined ? null : Math.round(v));

/** Souhrn dne → vrstva „telefon“ denního záznamu (stejná pole jako ostatní zdroje). */
export function toLayer(out) {
  const s = out.sleep;
  return {
    steps: out.steps?.value ?? null, stepsFull: out.steps ? out.steps.full : null,
    distanceM: rnd(out.distance_m?.value), activeKcal: rnd(out.active_kcal?.value),
    kcal: rnd(out.total_kcal?.value), kcalEstimate: out.total_kcal ? out.total_kcal.estimate === true : null,
    hrAvg: out.hr?.avg ?? null, hrMin: out.hr?.min ?? null, hrMax: out.hr?.max ?? null,
    rhr: out.resting_hr?.value ?? null, hrv: out.hrv_rmssd_ms?.value ?? null,
    spo2Avg: out.spo2_pct?.value ?? null, spo2Min: out.spo2_pct?.min ?? null,
    resp: out.resp_rate?.value ?? null, skinTempDelta: out.skin_temp_delta_c?.value ?? null,
    weight: out.weight_kg?.value ?? null, bodyFat: out.body_fat_pct?.value ?? null, bodyTemp: out.body_temp_c?.value ?? null,
    bpSys: out.bp?.sys ?? null, bpDia: out.bp?.dia ?? null,
    sleepMin: s?.asleep_min ?? null, inBedMin: s?.in_bed_min ?? null, sleepStart: iso(s?.start), sleepEnd: iso(s?.end),
    deepMin: s?.deep_min ?? null, remMin: s?.rem_min ?? null, lightMin: s?.light_min ?? null, awakeMin: s?.awake_min ?? null,
  };
}
