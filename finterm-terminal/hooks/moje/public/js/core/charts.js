// Grafy v SVG. Každý má popisek pro čtečky, bublinu na myš, dotyk i šipky a tabulku jako textovou náhradu.
// Barvy: kategorie v pevném pořadí c1–c6 (ověřené pro barvoslepost na tmavém podkladu), stavy good/warn/bad jen s popiskem.
import { h, svg, mount } from './dom.js';
import { fmt, dayKey, plural } from './fmt.js';
import { icon } from './icons.js';

const DAY = 86_400_000;
const CATEGORICAL = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
const tone = (t, i) => (t && /^(c[1-6]|good|warn|bad|muted)$/.test(t) ? t : CATEGORICAL[i % CATEGORICAL.length]);
const isNum = v => typeof v === 'number' && Number.isFinite(v);

function toTime(x) {
  if (isNum(x)) return x;
  if (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x)) return Date.parse(`${x}T12:00:00Z`);
  const t = Date.parse(x);
  return Number.isFinite(t) ? t : null;
}

export function niceTicks(min, max, n = 5) {
  const span = max - min;
  if (!(span > 0)) return [min];
  const raw = span / Math.max(1, n), mag = 10 ** Math.floor(Math.log10(raw)), r = raw / mag;
  const step = (r < 1.5 ? 1 : r < 3 ? 2 : r < 7 ? 5 : 10) * mag;
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** Značky na časové ose: dny, týdny, nebo začátky měsíců/let. */
function timeTicks(a, b, n) {
  const span = b - a;
  const dayStep = [1, 2, 7, 14].find(s => span / (s * DAY) <= n);
  const out = [];
  if (dayStep) {
    for (let t = Date.parse(`${dayKey(a)}T12:00:00Z`); t <= b; t += dayStep * DAY) if (t >= a) out.push({ t, label: fmt.dayShort(t) });
    return out;
  }
  const months = [1, 2, 3, 6, 12, 24, 60].find(m => span / (m * 30.4 * DAY) <= n) ?? 120;
  const d = new Date(a);
  let y = d.getUTCFullYear(), m = d.getUTCMonth();
  while (Date.UTC(y, m, 1) <= b) {
    const t = Date.UTC(y, m, 1, 12);
    const ok = months >= 12 ? m === 0 && y % (months / 12) === 0 : m % months === 0;
    if (ok && t >= a) out.push({ t, label: months >= 12 || m === 0 ? String(y) : new Intl.DateTimeFormat('cs-CZ', { month: 'short', timeZone: 'Europe/Prague' }).format(t) });
    m++;
    if (m > 11) { m = 0; y++; }
  }
  return out;
}

const CHAR = 0.56;
const textWidth = (s, px = 12) => String(s).length * px * CHAR;

/**
 * Společná kostra: figure s nadpisem, plochou, bublinou, živým oznámením a tabulkou dat.
 * draw(width) vrací {svg, count, at(i) → {x, html:[řádky], focus:[x,y]?}, index(x px) → i}.
 */
function frame({ title, label, height, table, legend, draw }) {
  const tip = h('div.chart-tip', { hidden: true, 'aria-hidden': 'true' });
  const live = h('div.sr', { 'aria-live': 'polite' });
  const plot = h('div.chart-plot', { tabIndex: 0, role: 'group', 'aria-roledescription': 'graf', 'aria-label': `${label.replace(/\.$/, '')}. Šipkami vlevo a vpravo projdete hodnoty.` });
  plot.style.setProperty('--h', `${height}px`);
  // bublina leží mimo plochu grafu: na úzké ploše je to řádek pod grafem, aby nikdy nezakryla data
  const fig = h('figure.chart', title ? h('figcaption.chart-t', title) : null, legend ?? null, plot, tip, live,
    table ? h('details.chart-data.collapse', h('summary', icon('down'), h('span', 'Zobrazit data jako tabulku')), table) : null);
  let state = null, active = -1, width = 0;

  function render() {
    const w = Math.round(plot.clientWidth);
    if (!w || w === width) return;
    width = w;
    state = draw(w);
    fig.classList.toggle('is-readout', w < 480);
    mount(plot, state.svg);
    if (active >= 0) show(active, false);
  }

  function show(i, speak) {
    if (!state || !state.count) return;
    active = Math.max(0, Math.min(state.count - 1, i));
    const p = state.at(active);
    if (!p) return;
    mount(tip, p.lines.map((l, k) => h(k ? 'span' : 'span.tip-h', l)));
    tip.hidden = false;
    if (!fig.classList.contains('is-readout')) {
      // nad bodem, nebo pod ním, když je bod v horní polovině; vodorovně od bodu pryč
      const anchor = p.y ?? height / 2;
      const th = tip.offsetHeight || 40;
      const y = anchor < height / 2 ? Math.min(height - th, anchor + 16) : Math.max(0, anchor - th - 16);
      tip.style.setProperty('--x', `${Math.round(plot.offsetLeft + p.x)}px`);
      tip.style.setProperty('--y', `${Math.round(plot.offsetTop + y)}px`);
      tip.classList.toggle('to-left', p.x > width * 0.6);
    }
    state.mark?.(active);
    if (speak) live.textContent = p.lines.join(', ');
  }
  function hide() {
    tip.hidden = true;
    active = -1;
    state?.mark?.(-1);
  }

  // Graf se kreslí z ResizeObserveru, tedy až v příštím snímku. Pod zátěží (nebo hned po vložení) přijde fokus, klávesa či
  // ukazatel dřív: graf se pak nakreslí hned, jinak by fokus nic neřekl čtečce a šipky by nefungovaly.
  const ready = () => { if (!state) render(); return !!state; };
  const point = e => {
    if (!ready()) return;
    const r = plot.getBoundingClientRect();
    show(state.index(e.clientX - r.left, e.clientY - r.top), false);
  };
  plot.addEventListener('pointermove', point);
  plot.addEventListener('pointerdown', point);
  plot.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse' && document.activeElement !== plot) hide(); });
  plot.addEventListener('blur', hide);
  plot.addEventListener('keydown', e => {
    if (!ready() || !state.count) return;
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: 1, ArrowDown: -1 }[e.key];
    if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); show(e.key === 'Home' ? 0 : state.count - 1, true); return; }
    if (e.key === 'Escape') { hide(); return; }
    if (step === undefined) return;
    e.preventDefault();
    show(active < 0 ? (step > 0 ? 0 : state.count - 1) : active + step, true);
  });
  plot.addEventListener('focus', () => { if (ready() && active < 0 && state.count) show(state.count - 1, true); });

  const ro = new ResizeObserver(() => render());
  ro.observe(plot);
  return fig;
}

function legendOf(series) {
  if (series.length < 2) return null;
  return h('ul.chart-legend', series.map((s, i) => h('li', h('span', { class: ['key', `tone-${tone(s.tone, i)}`, s.dash && 'is-dash'], 'aria-hidden': 'true' }), s.name)));
}

function dataTable(head, rows) {
  return h('div.tbl-scroll', h('table.t.compact', h('thead', h('tr', head.map((x, i) => h('th', { scope: 'col', class: i ? 'num' : null }, x)))),
    h('tbody', rows.map(r => h('tr', r.map((x, i) => h(i ? 'td' : 'th', { scope: i ? null : 'row', class: i ? 'num' : null }, x)))))));
}

// ───────────── čárový graf ─────────────

/**
 * lineChart({series:[{name, points:[[datum|ts, hodnota|null]], tone, dash}], ref:{lo, hi, loLabel, hiLabel, label, outLabel}, unit, height, title, label, format, zero, yMin, yMax})
 * null v hodnotách = mezera v čáře (žádná nula). ref = referenční pásmo (např. meze z laboratorní zprávy); body mimo něj mají prázdný kroužek.
 * ref.label = název pásma v popisu pro čtečky (výchozí „referenční meze“), ref.outLabel = text u bodu mimo pásmo (výchozí „mimo referenční mez“),
 * např. pro osobní normál {label:'obvyklé rozpětí', outLabel:'mimo obvyklé rozpětí'}.
 */
export function lineChart(o) {
  const { series = [], ref, unit = '', height = 220, title, zero = false } = o;
  const format = o.format ?? (v => fmt.num(v));
  const withUnit = v => (isNum(v) ? `${format(v)}${unit ? ` ${unit}` : ''}` : 'bez dat');
  const S = series.map((s, i) => ({ ...s, tone: tone(s.tone, i), pts: (s.points ?? []).map(([x, y]) => [toTime(x), isNum(y) ? y : null]).filter(p => p[0] !== null).sort((a, b) => a[0] - b[0]) }));
  const xs = [...new Set(S.flatMap(s => s.pts.map(p => p[0])))].sort((a, b) => a - b);
  const ys = S.flatMap(s => s.pts.map(p => p[1]).filter(isNum));
  const days = xs.every(t => new Date(t).getUTCHours() === 12 && new Date(t).getUTCMinutes() === 0);
  const xLabel = t => (days ? fmt.date(t) : fmt.dateTime(t));
  const last = S[0]?.pts.filter(p => p[1] !== null).at(-1);
  const summary = ys.length
    ? `${o.label ?? title ?? 'Čárový graf'}: ${S.map(s => s.name).filter(Boolean).join(', ')}${S.length ? ', ' : ''}${xs.length} měření od ${xLabel(xs[0])} do ${xLabel(xs.at(-1))}, nejnižší ${withUnit(Math.min(...ys))}, nejvyšší ${withUnit(Math.max(...ys))}${last ? `, poslední ${withUnit(last[1])}` : ''}${ref ? `, ${ref.label ?? 'referenční meze'} ${isNum(ref.lo) ? format(ref.lo) : '–'} až ${isNum(ref.hi) ? format(ref.hi) : '–'}` : ''}.`
    : `${o.label ?? title ?? 'Graf'}: bez dat.`;
  const table = dataTable([days ? 'Den' : 'Čas', ...S.map(s => s.name || 'Hodnota')], xs.map(t => [xLabel(t), ...S.map(s => withUnit(s.pts.find(p => p[0] === t)?.[1] ?? null))]));

  if (!ys.length) return h('figure.chart.is-empty', title ? h('figcaption.chart-t', title) : null, h('p.chart-none', 'Zatím bez dat.'));

  return frame({
    title, height, label: summary, table, legend: legendOf(S),
    draw(width) {
      let lo = o.yMin ?? Math.min(...ys, ...(ref ? [ref.lo, ref.hi].filter(isNum) : [])), hi = o.yMax ?? Math.max(...ys, ...(ref ? [ref.lo, ref.hi].filter(isNum) : []));
      if (zero) lo = Math.min(0, lo);
      if (lo === hi) { lo -= Math.abs(lo) * 0.1 || 1; hi += Math.abs(hi) * 0.1 || 1; }
      const pad = (hi - lo) * 0.08;
      const ticks = niceTicks(lo - (zero && lo === 0 ? 0 : pad), hi + pad, height < 160 ? 3 : 4);
      const y0 = Math.min(ticks[0], zero && lo === 0 ? 0 : lo - pad), y1 = Math.max(ticks.at(-1), hi + pad);
      const left = Math.ceil(Math.max(...ticks.map(t => textWidth(format(t))))) + 14, right = 14 + (S.length === 1 && last ? textWidth(format(last[1])) + 8 : 0), top = 12, bottom = 26;
      const x0 = xs[0], x1 = xs.at(-1) === x0 ? x0 + DAY : xs.at(-1);
      const X = t => left + ((t - x0) / (x1 - x0)) * (width - left - right) || left;
      const Y = v => top + (1 - (v - y0) / (y1 - y0)) * (height - top - bottom);
      const g = [];
      // referenční pásmo pod daty
      if (ref && (isNum(ref.lo) || isNum(ref.hi))) {
        const a = Y(isNum(ref.hi) ? ref.hi : y1), b = Y(isNum(ref.lo) ? ref.lo : y0);
        g.push(svg('rect', { class: 'ref-band', x: left, y: a, width: width - left - right, height: Math.max(0, b - a) }));
        // meze nesou svůj název a hodnotu; vlevo, protože vpravo bývají nejnovější data
        [[ref.lo, ref.loLabel ?? 'dolní mez', 14], [ref.hi, ref.hiLabel ?? 'horní mez', -6]].forEach(([v, name, dy]) => {
          if (!isNum(v)) return;
          g.push(svg('line', { class: 'ref-line', x1: left, x2: width - right, y1: Y(v), y2: Y(v) }), svg('text', { class: 'ref-t', x: left + 6, y: Y(v) + dy }, `${name} ${format(v)}`));
        });
      }
      for (const t of ticks) g.push(svg('line', { class: 'grid', x1: left, x2: width - right, y1: Y(t), y2: Y(t) }), svg('text', { class: 'axis', x: left - 8, y: Y(t) + 4, 'text-anchor': 'end' }, format(t)));
      const tt = timeTicks(x0, x1, Math.max(2, Math.floor((width - left - right) / 80)));
      for (const t of tt) g.push(svg('text', { class: 'axis', x: X(t.t), y: height - 6, 'text-anchor': 'middle' }, t.label));
      S.forEach(s => {
        let d = '', pen = false;
        for (const [t, v] of s.pts) {
          if (v === null) { pen = false; continue; }
          d += `${pen ? 'L' : 'M'}${X(t).toFixed(1)} ${Y(v).toFixed(1)}`;
          pen = true;
        }
        g.push(svg('path', { class: ['line', `tone-${s.tone}`, s.dash && 'is-dash'].filter(Boolean).join(' '), d }));
        // osamocený bod (bez sousedů) by čára neukázala
        s.pts.forEach(([t, v], i) => {
          if (v === null) return;
          const lonely = (s.pts[i - 1]?.[1] ?? null) === null && (s.pts[i + 1]?.[1] ?? null) === null;
          const out = ref && ((isNum(ref.lo) && v < ref.lo) || (isNum(ref.hi) && v > ref.hi));
          if (lonely || out || s.pts.length <= 12) g.push(svg('circle', { class: ['dot', `tone-${s.tone}`, out && 'is-out'].filter(Boolean).join(' '), cx: X(t), cy: Y(v), r: out ? 4.5 : 3.5 }));
        });
      });
      if (S.length === 1 && last) g.push(svg('text', { class: 'end-label', x: X(last[0]) + 8, y: Y(last[1]) + 4 }, format(last[1])));
      const cross = svg('line', { class: 'cross', y1: top, y2: height - bottom, visibility: 'hidden' });
      const marks = S.map(s => svg('circle', { class: `hover-dot tone-${s.tone}`, r: 5, visibility: 'hidden' }));
      g.push(cross, ...marks);
      const root = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' }, g);
      return {
        svg: root, count: xs.length,
        index: px => { let best = 0; xs.forEach((t, i) => { if (Math.abs(X(t) - px) < Math.abs(X(xs[best]) - px)) best = i; }); return best; },
        at: i => {
          const t = xs[i];
          const lines = [xLabel(t), ...S.map(s => { const v = s.pts.find(p => p[0] === t)?.[1] ?? null; const out = ref && isNum(v) && ((isNum(ref.lo) && v < ref.lo) || (isNum(ref.hi) && v > ref.hi)); return `${s.name ? `${s.name}: ` : ''}${withUnit(v)}${out ? ` (${ref.outLabel ?? 'mimo referenční mez'})` : ''}`; })];
          const first = S.map(s => s.pts.find(p => p[0] === t)?.[1] ?? null).find(isNum);
          return { x: X(t), y: isNum(first) ? Y(first) : undefined, lines };
        },
        mark: i => {
          cross.setAttribute('visibility', i < 0 ? 'hidden' : 'visible');
          if (i < 0) { marks.forEach(m => m.setAttribute('visibility', 'hidden')); return; }
          const t = xs[i];
          cross.setAttribute('x1', X(t));
          cross.setAttribute('x2', X(t));
          S.forEach((s, k) => {
            const v = s.pts.find(p => p[0] === t)?.[1] ?? null;
            marks[k].setAttribute('visibility', v === null ? 'hidden' : 'visible');
            if (v !== null) { marks[k].setAttribute('cx', X(t)); marks[k].setAttribute('cy', Y(v)); }
          });
        },
      };
    },
  });
}

// ───────────── sloupce ─────────────

/** Obdélník se zaoblením 4 px jen na datovém konci; u základny rovný. */
function barPath(x, y, w, hgt, horizontal, negative) {
  const r = Math.min(4, w / 2, Math.abs(hgt) / 2);
  if (Math.abs(hgt) < 0.5) return '';
  if (!horizontal) {
    if (!negative) return `M${x} ${y + hgt}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + hgt}Z`;
    return `M${x} ${y}V${y + hgt - r}Q${x} ${y + hgt} ${x + r} ${y + hgt}H${x + w - r}Q${x + w} ${y + hgt} ${x + w} ${y + hgt - r}V${y}Z`;
  }
  if (!negative) return `M${x} ${y}H${x + hgt - r}Q${x + hgt} ${y} ${x + hgt} ${y + r}V${y + w - r}Q${x + hgt} ${y + w} ${x + hgt - r} ${y + w}H${x}Z`;
  return `M${x} ${y}H${x - hgt + r}Q${x - hgt} ${y} ${x - hgt} ${y + r}V${y + w - r}Q${x - hgt} ${y + w} ${x - hgt + r} ${y + w}H${x}Z`;
}

/**
 * barChart({items:[{label, value|null, tone, note}], unit, format, height, title, label, horizontal, ref:{value, label}})
 * Kategorie (výdaje podle kategorií, kroky po dnech). horizontal: true/false; bez zadání vodorovně, když jsou popisky dlouhé.
 */
export function barChart(o) {
  const { items = [], unit = '', title, ref } = o;
  const format = o.format ?? (v => fmt.num(v));
  const withUnit = v => (isNum(v) ? `${format(v)}${unit ? ` ${unit}` : ''}` : 'bez dat');
  const vals = items.map(i => i.value).filter(isNum);
  const horizontal = o.horizontal ?? (items.some(i => String(i.label).length > 9) || items.length > 16);
  const height = o.height ?? (horizontal ? Math.max(80, items.length * 30 + 24) : 220);
  const summary = vals.length ? `${o.label ?? title ?? 'Sloupcový graf'}: ${plural(items.length, 'položka', 'položky', 'položek')}, ${items.map(i => `${i.label} ${withUnit(i.value)}`).slice(0, 12).join('; ')}${items.length > 12 ? ' a další' : ''}.` : `${o.label ?? title ?? 'Graf'}: bez dat.`;
  const table = dataTable(['Položka', 'Hodnota'], items.map(i => [i.label, withUnit(i.value)]));
  if (!vals.length) return h('figure.chart.is-empty', title ? h('figcaption.chart-t', title) : null, h('p.chart-none', 'Zatím bez dat.'));

  return frame({
    title, height, label: summary, table,
    draw(width) {
      const lo = Math.min(0, ...vals, ...(isNum(ref?.value) ? [ref.value] : [])), hi = Math.max(0, ...vals, ...(isNum(ref?.value) ? [ref.value] : []));
      const ticks = niceTicks(lo, hi, horizontal ? Math.max(2, Math.floor(width / 120)) : 4);
      const v0 = Math.min(lo, ticks[0]), v1 = Math.max(hi, ticks.at(-1));
      const g = [];
      const valueLabels = items.length <= 14;
      if (!horizontal) {
        const left = Math.ceil(Math.max(...ticks.map(t => textWidth(format(t))))) + 14, right = 10, top = valueLabels ? 22 : 12, bottom = 26;
        const band = (width - left - right) / items.length, bw = Math.min(24, band * 0.7);
        const Y = v => top + (1 - (v - v0) / (v1 - v0)) * (height - top - bottom);
        for (const t of ticks) g.push(svg('line', { class: t === 0 ? 'axis-line' : 'grid', x1: left, x2: width - right, y1: Y(t), y2: Y(t) }), svg('text', { class: 'axis', x: left - 8, y: Y(t) + 4, 'text-anchor': 'end' }, format(t)));
        const every = Math.ceil(items.length / Math.max(1, Math.floor((width - left) / 46)));
        const bars = items.map((it, i) => {
          const cx = left + band * (i + 0.5);
          if (i % every === 0) g.push(svg('text', { class: 'axis', x: cx, y: height - 8, 'text-anchor': 'middle' }, String(it.label).slice(0, 10)));
          if (!isNum(it.value)) { g.push(svg('text', { class: 'axis none', x: cx, y: Y(0) - 6, 'text-anchor': 'middle' }, '–')); return null; }
          const neg = it.value < 0, y = neg ? Y(0) : Y(it.value), hh = Math.abs(Y(it.value) - Y(0));
          const p = svg('path', { class: `bar tone-${tone(it.tone, 0)}`, d: barPath(cx - bw / 2, y, bw, hh, false, neg) });
          g.push(p);
          if (valueLabels && band > textWidth(format(it.value), 11)) g.push(svg('text', { class: 'val', x: cx, y: neg ? y + hh + 14 : y - 6, 'text-anchor': 'middle' }, format(it.value)));
          return p;
        });
        if (isNum(ref?.value)) g.push(svg('line', { class: 'ref-line', x1: left, x2: width - right, y1: Y(ref.value), y2: Y(ref.value) }), svg('text', { class: 'ref-t', x: width - right, y: Y(ref.value) - 5, 'text-anchor': 'end' }, `${ref.label ?? ''} ${format(ref.value)}`.trim()));
        return {
          svg: svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' }, g), count: items.length,
          index: px => Math.max(0, Math.min(items.length - 1, Math.floor((px - left) / band))),
          at: i => ({ x: left + band * (i + 0.5), y: Y(isNum(items[i].value) ? Math.max(0, items[i].value) : 0), lines: [items[i].label, withUnit(items[i].value), items[i].note].filter(Boolean) }),
          mark: i => bars.forEach((b, k) => b?.classList.toggle('is-dim', i >= 0 && k !== i)),
        };
      }
      const labelW = Math.min(width * 0.38, Math.max(...items.map(i => textWidth(i.label))) + 12);
      const left = labelW, right = 12 + (valueLabels ? Math.max(...vals.map(v => textWidth(format(v)))) + 8 : 0), top = 4, bottom = 22;
      const band = (height - top - bottom) / items.length, bw = Math.min(20, band * 0.66);
      const X = v => left + ((v - v0) / (v1 - v0)) * (width - left - right);
      for (const t of ticks) g.push(svg('line', { class: t === 0 ? 'axis-line' : 'grid', x1: X(t), x2: X(t), y1: top, y2: height - bottom }), svg('text', { class: 'axis', x: X(t), y: height - 6, 'text-anchor': 'middle' }, format(t)));
      const bars = items.map((it, i) => {
        const cy = top + band * (i + 0.5);
        const name = String(it.label);
        const maxChars = Math.floor((labelW - 12) / (12 * CHAR));
        g.push(svg('text', { class: 'axis cat', x: left - 10, y: cy + 4, 'text-anchor': 'end' }, name.length > maxChars ? `${name.slice(0, maxChars - 1)}…` : name));
        if (!isNum(it.value)) { g.push(svg('text', { class: 'axis none', x: X(0) + 6, y: cy + 4 }, 'bez dat')); return null; }
        const neg = it.value < 0, hh = Math.abs(X(it.value) - X(0));
        const p = svg('path', { class: `bar tone-${tone(it.tone, 0)}`, d: barPath(X(0), cy - bw / 2, bw, hh, true, neg) });
        g.push(p);
        if (valueLabels) g.push(svg('text', { class: 'val', x: neg ? X(it.value) - 6 : X(it.value) + 6, y: cy + 4, 'text-anchor': neg ? 'end' : 'start' }, format(it.value)));
        return p;
      });
      if (isNum(ref?.value)) g.push(svg('line', { class: 'ref-line', x1: X(ref.value), x2: X(ref.value), y1: top, y2: height - bottom }));
      return {
        svg: svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' }, g), count: items.length,
        index: (_px, py) => Math.max(0, Math.min(items.length - 1, Math.floor((py - top) / band))),
        at: i => ({ x: Math.min(width * 0.55, X(Math.max(0, items[i].value ?? 0))), y: top + band * (i + 0.5), lines: [items[i].label, withUnit(items[i].value), items[i].note].filter(Boolean) }),
        mark: i => bars.forEach((b, k) => b?.classList.toggle('is-dim', i >= 0 && k !== i)),
      };
    },
  });
}

// ───────────── skládané sloupce ─────────────

/**
 * stackedBars({labels:['led', 'úno', …], series:[{name, values:[číslo|null], tone}], unit, format, height, title, label})
 * Např. výdaje po měsících podle kategorií. Legenda je vždy; součet v bublině i tabulce.
 */
export function stackedBars(o) {
  const { labels = [], series = [], unit = '', height = 240, title } = o;
  const format = o.format ?? (v => fmt.num(v));
  const withUnit = v => (isNum(v) ? `${format(v)}${unit ? ` ${unit}` : ''}` : 'bez dat');
  const S = series.map((s, i) => ({ ...s, tone: tone(s.tone, i) }));
  const totals = labels.map((_, i) => { const v = S.map(s => s.values?.[i]).filter(isNum); return v.length ? v.reduce((a, b) => a + Math.max(0, b), 0) : null; });
  const summary = totals.some(isNum) ? `${o.label ?? title ?? 'Skládaný graf'}: ${labels.length} období, ${plural(S.length, 'část', 'části', 'částí')} (${S.map(s => s.name).join(', ')}), nejvyšší součet ${withUnit(Math.max(...totals.filter(isNum)))}.` : `${o.label ?? title ?? 'Graf'}: bez dat.`;
  const table = dataTable(['Období', ...S.map(s => s.name), 'Celkem'], labels.map((l, i) => [l, ...S.map(s => withUnit(s.values?.[i] ?? null)), withUnit(totals[i])]));
  if (!totals.some(isNum)) return h('figure.chart.is-empty', title ? h('figcaption.chart-t', title) : null, h('p.chart-none', 'Zatím bez dat.'));
  return frame({
    title, height, label: summary, table, legend: legendOf(S),
    draw(width) {
      const ticks = niceTicks(0, Math.max(...totals.filter(isNum)), 4);
      const top = 12, bottom = 26, left = Math.ceil(Math.max(...ticks.map(t => textWidth(format(t))))) + 14, right = 10;
      const band = (width - left - right) / labels.length, bw = Math.min(28, band * 0.7);
      const Y = v => top + (1 - v / ticks.at(-1)) * (height - top - bottom);
      const g = [];
      for (const t of ticks) g.push(svg('line', { class: t === 0 ? 'axis-line' : 'grid', x1: left, x2: width - right, y1: Y(t), y2: Y(t) }), svg('text', { class: 'axis', x: left - 8, y: Y(t) + 4, 'text-anchor': 'end' }, format(t)));
      const every = Math.ceil(labels.length / Math.max(1, Math.floor((width - left) / 46)));
      const cols = labels.map((l, i) => {
        const cx = left + band * (i + 0.5);
        if (i % every === 0) g.push(svg('text', { class: 'axis', x: cx, y: height - 8, 'text-anchor': 'middle' }, String(l).slice(0, 8)));
        let acc = 0;
        const parts = [];
        const vis = S.map((s, k) => [k, s.values?.[i]]).filter(([, v]) => isNum(v) && v > 0);
        vis.forEach(([k, v], j) => {
          const y = Y(acc + v), hh = Y(acc) - Y(acc + v);
          const lastOne = j === vis.length - 1;
          // mezera 2 px v barvě podkladu mezi díly; zaoblený je jen horní konec sloupce
          const d = lastOne ? barPath(cx - bw / 2, y, bw, Math.max(0, hh - (j ? 2 : 0)), false, false) : `M${cx - bw / 2} ${y + 2}H${cx + bw / 2}V${y + hh - (j ? 2 : 0)}H${cx - bw / 2}Z`;
          if (hh > 2.5) parts.push(svg('path', { class: `bar tone-${S[k].tone}`, d }));
          acc += v;
        });
        const col = svg('g', {}, parts);
        g.push(col);
        return col;
      });
      return {
        svg: svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' }, g), count: labels.length,
        index: px => Math.max(0, Math.min(labels.length - 1, Math.floor((px - left) / band))),
        at: i => ({ x: left + band * (i + 0.5), y: Y(totals[i] ?? 0), lines: [String(labels[i]), ...S.map(s => `${s.name}: ${withUnit(s.values?.[i] ?? null)}`), `Celkem: ${withUnit(totals[i])}`] }),
        mark: i => cols.forEach((c, k) => c.classList.toggle('is-dim', i >= 0 && k !== i)),
      };
    },
  });
}

// ───────────── drobný trend ─────────────

/** spark([čísla|null] nebo [[datum, hodnota]], {tone, label, width, height}) → malý obrázek trendu s popisem pro čtečky. */
export function spark(points, { tone: t = 'muted', label = 'Trend', width = 96, height = 28 } = {}) {
  const vals = (points ?? []).map(p => (Array.isArray(p) ? p[1] : p));
  const nums = vals.filter(isNum);
  if (nums.length < 2) return h('span.spark.is-empty', { role: 'img', 'aria-label': `${label}: málo dat` }, '–');
  const lo = Math.min(...nums), hi = Math.max(...nums), span = hi - lo || 1;
  let d = '', pen = false;
  vals.forEach((v, i) => {
    if (!isNum(v)) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${((i / (vals.length - 1)) * (width - 4) + 2).toFixed(1)} ${(height - 3 - ((v - lo) / span) * (height - 6)).toFixed(1)}`;
    pen = true;
  });
  const lastI = vals.findLastIndex(isNum);
  return svg('svg', { class: 'spark', width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `${label}: od ${fmt.num(nums[0])} do ${fmt.num(nums.at(-1))}, rozpětí ${fmt.num(lo)}–${fmt.num(hi)}` },
    svg('path', { class: `line tone-${t}`, d }),
    svg('circle', { class: 'dot tone-accent', cx: (lastI / (vals.length - 1)) * (width - 4) + 2, cy: height - 3 - ((vals[lastI] - lo) / span) * (height - 6), r: 2.5 }));
}

// ───────────── kalendářní pás ─────────────

const SEQ = 5;
/**
 * heatStrip({days:{'2026-12-01': 8432, …} nebo [{date, value}], from, to, unit, format, title, label, min, max})
 * Kalendář po týdnech (sloupce) a dnech (řádky po–ne), jedna barva od tmavé po světlou; den bez dat má jen obrys.
 * Odstíny pokrývají rozsah dat (min…max, jinak nejmenší a největší hodnota), aby i úzké pásmo (spánek 6–8 h) mělo všech 5 odstínů.
 */
export function heatStrip(o) {
  const { unit = '', title } = o;
  const format = o.format ?? (v => fmt.num(v));
  const withUnit = v => (isNum(v) ? `${format(v)}${unit ? ` ${unit}` : ''}` : 'bez dat');
  const map = new Map(Array.isArray(o.days) ? o.days.map(d => [d.date, d.value]) : Object.entries(o.days ?? {}));
  const keys = [...map.keys()].sort();
  const to = o.to ?? keys.at(-1) ?? dayKey();
  const from = o.from ?? keys[0] ?? to;
  const all = [];
  for (let t = Date.parse(`${from}T12:00:00Z`); t <= Date.parse(`${to}T12:00:00Z`); t += DAY) all.push(new Date(t).toISOString().slice(0, 10));
  const nums = all.map(d => map.get(d)).filter(isNum);
  const lo = isNum(o.min) ? o.min : nums.length ? Math.min(...nums) : 0;
  const hi = isNum(o.max) ? o.max : nums.length ? Math.max(...nums) : 0;
  const level = v => (!isNum(v) ? -1 : hi <= lo ? Math.floor(SEQ / 2) : Math.max(0, Math.min(SEQ - 1, Math.floor(((v - lo) / (hi - lo)) * SEQ - 1e-9))));
  const weekday = d => (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7;
  const summary = `${o.label ?? title ?? 'Kalendář'}: ${plural(all.length, 'den', 'dny', 'dní')} od ${fmt.date(from)} do ${fmt.date(to)}, ${nums.length} s daty${nums.length ? `, nejméně ${withUnit(Math.min(...nums))}, nejvíce ${withUnit(Math.max(...nums))}, průměr ${withUnit(nums.reduce((a, b) => a + b, 0) / nums.length)}` : ''}.`;
  const table = dataTable(['Den', 'Hodnota'], all.map(d => [fmt.day(d), withUnit(map.get(d) ?? null)]));
  // legenda nese skutečné hodnoty krajních odstínů
  const legend = h('div.heat-legend', { 'aria-hidden': 'true' }, h('span', nums.length ? withUnit(lo) : 'méně'), Array.from({ length: SEQ }, (_, i) => h('i', { class: `heat-${i}` })), h('span', nums.length ? withUnit(hi) : 'více'), h('i.heat-none'), h('span', 'bez dat'));
  const monthName = d => new Intl.DateTimeFormat('cs-CZ', { month: 'short', timeZone: 'Europe/Prague' }).format(Date.parse(`${d}T12:00:00Z`));
  const fig = frame({
    title, height: 7 * 15 + 22, label: summary, table, legend,
    draw(width) {
      const first = weekday(all[0]);
      const weeks = Math.ceil((first + all.length) / 7);
      const left = 24, top = 18;
      const cell = Math.max(8, Math.min(15, Math.floor((width - left) / weeks) - 2)), gap = 2, step = cell + gap;
      const g = [];
      ['po', '', 'st', '', 'pá', '', 'ne'].forEach((n, i) => { if (n) g.push(svg('text', { class: 'axis', x: 0, y: top + i * step + cell - 2 }, n)); });
      // popisek měsíce u sloupce s jeho 1. dnem; první sloupec jen tehdy, když další popisek není blíž než 3 sloupce
      const labels = [];
      all.forEach((d, i) => { if (d.endsWith('-01')) labels.push({ col: Math.floor((first + i) / 7), d }); });
      if (!labels.length || labels[0].col >= 3) labels.unshift({ col: 0, d: all[0] });
      let lastCol = -Infinity;
      for (const l of labels) {
        if (l.col - lastCol < 3) continue;
        g.push(svg('text', { class: 'axis', x: left + l.col * step, y: 11 }, monthName(l.d)));
        lastCol = l.col;
      }
      const rects = all.map((d, i) => {
        const k = first + i, x = left + Math.floor(k / 7) * step, y = top + (k % 7) * step;
        const lv = level(map.get(d));
        const r = svg('rect', { class: lv < 0 ? 'heat-none' : `heat-${lv}`, x, y, width: cell, height: cell, rx: 2 });
        g.push(r);
        return { r, x, y };
      });
      const hl = svg('rect', { class: 'heat-cur', width: cell + 2, height: cell + 2, rx: 3, visibility: 'hidden' });
      g.push(hl);
      return {
        svg: svg('svg', { width: Math.min(width, left + weeks * step), height: top + 7 * step, viewBox: `0 0 ${Math.min(width, left + weeks * step)} ${top + 7 * step}`, 'aria-hidden': 'true' }, g),
        count: all.length,
        index: px => { const wk = Math.floor((px - left) / step); let best = 0; rects.forEach((c, i) => { if (Math.floor((c.x - left) / step) === wk) best = i; }); return Math.max(0, Math.min(all.length - 1, best)); },
        at: i => ({ x: rects[i].x + cell / 2, y: rects[i].y + cell / 2, lines: [fmt.day(all[i]), withUnit(map.get(all[i]) ?? null)] }),
        mark: i => {
          hl.setAttribute('visibility', i < 0 ? 'hidden' : 'visible');
          if (i >= 0) { hl.setAttribute('x', rects[i].x - 1); hl.setAttribute('y', rects[i].y - 1); }
        },
      };
    },
  });
  fig.classList.add('heat');
  return fig;
}
