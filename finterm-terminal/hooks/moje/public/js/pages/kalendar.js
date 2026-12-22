// Kalendář: měsíc, týden a seznam. Vrstvy: události (připojené a místní kalendáře), termíny, úkoly, platby, cesty
// a zdravotní návštěvy (jen při odemčení). Vše dává GET /api/kalendar; cizí text se vkládá jen jako text přes h().
// Mřížka měsíce, týden a barvy jsou třídy cal-* z app.css (ROZHRANI kap. 6); barva vrstvy nebo kalendáře přes calClass().
import { h, mount, uid } from '../core/dom.js';
import { fmt, dayKey, addDays, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, iconButton, notice, empty, list, row, kv, modal, form, toast, chips, loading, errorBox, reader, sr, badge, calClass } from '../core/ui.js';
import { registerPage, registerQuick, getPage, routeExists } from '../core/router.js';

const LAYERS = {
  udalosti: { label: 'Události', icon: 'kalendar', tone: null },
  terminy: { label: 'Termíny', icon: 'clock', tone: 'amber' },
  ukoly: { label: 'Úkoly', icon: 'ukoly', tone: 'accent' },
  platby: { label: 'Platby', icon: 'receipt', tone: 'c4' },
  cesty: { label: 'Cesty', icon: 'cesty', tone: 'c3' },
  zdravi: { label: 'Zdravotní návštěvy', icon: 'doctor', tone: 'c5' },
};
const WEEKDAYS = ['Po', 'Út', 'St', 'Čt', 'Pá', 'So', 'Ne'];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const LIST_DAYS = 28;

// Stav v paměti karty (nic se neukládá do prohlížeče): zobrazený den a skryté vrstvy.
const state = { day: null, selected: null, hidden: new Set() };

const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const short = t => (t ? t.replace(/^0(\d)/, '$1') : t);
const dow = d => (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7;
const monthStart = d => `${d.slice(0, 8)}01`;
const daysIn = d => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).getUTCDate();
const dm = d => `${Number(d.slice(8))}. ${Number(d.slice(5, 7))}.`;
const narrow = () => matchMedia('(max-width: 760px)').matches;
// barva vrstvy, u událostí barva kalendáře (c1…c6 ze serveru; neznámá hodnota dá c1)
const toneClass = it => calClass(LAYERS[it.layer]?.tone ?? it.color);

const dot = it => h('span.cal-dot', { class: toneClass(it), 'aria-hidden': 'true' });

// ───────────── položky ─────────────

/** Čas položky v daném dni: začátek, konec, nebo pokračování vícedenní. */
function timeLabel(it, day) {
  if (!it.time) return it.layer === 'udalosti' ? (it.endDay > it.day ? `celý den, ${dm(it.day)}–${dm(it.endDay)}` : 'celý den') : null;
  if (day === it.day) return it.endTime && it.endDay === it.day ? `${short(it.time)}–${short(it.endTime)}` : it.endTime ? `${short(it.time)} – ${dm(it.endDay)} ${short(it.endTime)}` : short(it.time);
  if (day === it.endDay && it.endTime) return `do ${short(it.endTime)}`;
  return 'pokračuje';
}

function subText(it, day) {
  return [
    timeLabel(it, day),
    it.sub,
    it.amount !== null && it.amount !== undefined ? fmt.money(it.amount, it.currency ?? 'CZK') : null,
    it.tzNote,
    it.layer === 'udalosti' ? it.calendar : LAYERS[it.layer]?.label,
    it.tentative ? 'nepotvrzená' : null,
    it.declined ? 'odmítnutá' : null,
    it.done ? 'hotovo' : null,
  ].filter(Boolean).join(' · ');
}

const titleOf = it => it.title ?? (it.layer === 'udalosti' ? 'Událost bez názvu' : LAYERS[it.layer]?.label ?? 'Položka');
/** Hotové a odmítnuté přeškrtnuté; význam nese i text („hotovo“, „odmítnutá“). */
const titleEl = it => (it.done || it.declined ? h('s', titleOf(it)) : titleOf(it));
/** Odkaz do stránky jiného modulu, jen když stránka existuje. */
const linkOf = it => (it.layer !== 'udalosti' && it.link && getPage(it.link.replace(/^#\//, '').split(/[/?]/)[0]) ? it.link : null);

/** Řazení v jednom dni: celodenní napřed, pak podle času a názvu. */
function sortDay(a, b) {
  const ta = a.time ?? '', tb = b.time ?? '';
  return (ta ? 1 : 0) - (tb ? 1 : 0) || ta.localeCompare(tb) || titleOf(a).localeCompare(titleOf(b), 'cs');
}

/** Položky po dnech v rozsahu [from, to] (vícedenní ve všech svých dnech). */
function byDays(items, from, to) {
  const out = new Map();
  for (const it of items) {
    let d = it.day < from ? from : it.day;
    const last = (it.endDay ?? it.day) > to ? to : it.endDay ?? it.day;
    for (let n = 0; d <= last && n < 100; n++, d = addDays(d, 1)) {
      if (!out.has(d)) out.set(d, []);
      out.get(d).push(it);
    }
  }
  for (const l of out.values()) l.sort(sortDay);
  return out;
}

function rangeOf(sub, day) {
  if (sub === 'tyden') { const s = addDays(day, -dow(day)); return [s, addDays(s, 6)]; }
  if (sub === 'seznam') return [day, addDays(day, LIST_DAYS - 1)];
  const first = monthStart(day), start = addDays(first, -dow(first));
  const weeks = Math.ceil((dow(first) + daysIn(first)) / 7);
  return [start, addDays(start, weeks * 7 - 1)];
}

// ───────────── události: detail, zápis, smazání ─────────────

function whenText(e) {
  if (!e.time) return e.endDay > e.day ? `${cap(fmt.day(e.day))} – ${fmt.day(e.endDay)}, celý den` : `${cap(fmt.day(e.day))}, celý den`;
  if (e.endDay !== e.day) return `${cap(fmt.day(e.day))} ${short(e.time)} – ${fmt.day(e.endDay)} ${short(e.endTime)}`;
  return `${cap(fmt.day(e.day))}, ${short(e.time)}${e.endTime ? `–${short(e.endTime)}` : ''}`;
}

async function openEvent(id, reload) {
  let e;
  try { e = await api.get(`/kalendar/udalosti/${encodeURIComponent(id)}`); } catch (err) {
    if (isQuiet(err)) return;
    toast(err?.status === 404 ? 'Událost už neexistuje.' : err.message, 'bad');
    return;
  }
  const status = [e.tentative ? 'nepotvrzená' : null, e.declined ? 'pozvánku jste odmítli' : null, e.busy ? null : 'volno (neblokuje čas)'].filter(Boolean).join(', ');
  const body = [
    kv([['Kdy', whenText(e)], ['Místo', e.location], ['Kalendář', e.calendar], status ? ['Stav', status] : null]),
    e.note ? reader(e.note, { label: 'Popis události' }) : null,
    e.editable ? null : notice(`Událost je z kalendáře „${e.calendar}“. Změnit ji můžete jen tam; sem se změna dostane při dalším načtení.`, { tone: 'info' }),
  ];
  let m;
  const actions = e.editable
    ? [button('Smazat', { icon: 'trash', onclick: async () => { await removeEvent(e, reload); m.close(); } }), button('Upravit', { kind: 'primary', icon: 'edit', onclick: () => { m.close(); editEvent(e, reload); } })]
    : [button('Zavřít', { onclick: () => m.close() })];
  m = modal(titleOf(e), body, { actions });
}

async function removeEvent(e, reload) {
  await api.del(`/kalendar/udalosti/${encodeURIComponent(e.id)}`);
  toast('Událost je v koši. 30 dní ji najdete v Nastavení → Koš.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/kalendar/udalosti/${encodeURIComponent(e.id)}/obnovit`); reload(); } } });
  reload();
}

/** Nová (e = null, defaults = {date}) nebo úprava místní události. */
async function editEvent(e, reload, defaults = {}) {
  let cals = [];
  try { cals = (await api.get('/kalendar/kalendare')).items.filter(c => c.kind === 'mistni'); } catch (err) { if (isQuiet(err)) return; }
  const fields = [
    { name: 'title', label: 'Název', required: true, maxLength: 200, full: true, placeholder: 'např. Oběd s Janem' },
    { name: 'date', label: 'Datum', type: 'date', required: true },
    { name: 'allDay', label: 'Celý den', type: 'check' },
    { name: 'time', label: 'Začátek', type: 'time', when: v => !v.allDay },
    { name: 'endTime', label: 'Konec', type: 'time', when: v => !v.allDay, help: 'Bez konce trvá událost hodinu; dřívější čas znamená přes půlnoc.' },
    { name: 'endDate', label: 'Poslední den', type: 'date', help: 'Jen u vícedenní události.' },
    { name: 'location', label: 'Místo', maxLength: 300, full: true },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 4000, full: true },
    cals.length > 1 ? { name: 'calendarId', label: 'Kalendář', type: 'select', required: true, options: cals.map(c => ({ value: c.id, label: c.name })) } : null,
  ].filter(Boolean);
  const value = e ? { title: e.title, location: e.location, note: e.note, calendarId: e.calendarId, ...e.form } : { allDay: false, date: defaults.date ?? dayKey(), time: '09:00', calendarId: cals[0]?.id ?? null };
  let m;
  const f = form(fields, value, {
    layout: 'grid', submit: e ? 'Uložit změny' : 'Zapsat událost', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const body = { ...v, allDay: !!v.allDay, time: v.allDay ? null : v.time, endTime: v.allDay ? null : v.endTime, calendarId: v.calendarId ?? value.calendarId ?? null };
      const saved = e ? await api.put(`/kalendar/udalosti/${encodeURIComponent(e.id)}`, { ...body, rev: e.rev }) : await api.post('/kalendar/udalosti', body);
      m.close(true);
      toast(e ? 'Událost je uložená.' : 'Událost je zapsaná.', 'good');
      state.day = saved.day;
      state.selected = saved.day;
      reload();
    },
  });
  m = modal(e ? 'Upravit událost' : 'Nová událost', [f, cals.length ? null : h('p.help', 'Uloží se do místního kalendáře „Moje události“, který vznikne sám.')]);
}

/** Položka jiné vrstvy bez stránky modulu: jen přehled. */
function openOther(it) {
  let m;
  m = modal(titleOf(it), kv([['Kdy', it.time ? `${cap(fmt.day(it.day))}, ${short(it.time)}` : cap(fmt.day(it.day))], ['Druh', LAYERS[it.layer]?.label], ['Podrobnosti', it.sub], it.amount !== null && it.amount !== undefined ? ['Částka', fmt.money(it.amount, it.currency ?? 'CZK')] : null]), { actions: [button('Zavřít', { onclick: () => m.close() })], size: 'narrow' });
}

// ───────────── stránka ─────────────

async function render(root, { sub, params, signal, header }) {
  const query = params.query;
  if (DAY_RE.test(query.get('den') ?? '')) state.day = state.selected = query.get('den');
  state.day ??= dayKey();
  if (!state.selected || state.selected.slice(0, 7) !== state.day.slice(0, 7)) state.selected = state.day;

  const toolbar = h('div.toolbar');
  const top = h('div');
  const body = h('div');
  mount(root, toolbar, top, body);
  let data = null, ctrl = null;

  const reload = () => load();
  header.actions(button('Nová událost', { kind: 'primary', icon: 'plus', onclick: () => editEvent(null, reload, { date: state.selected ?? state.day }) }));

  const step = dir => {
    if (sub === 'tyden') state.day = addDays(state.day, 7 * dir);
    else if (sub === 'seznam') state.day = addDays(state.day, LIST_DAYS * dir);
    else { const first = monthStart(state.day); state.day = monthStart(addDays(dir > 0 ? addDays(first, daysIn(first)) : first, dir > 0 ? 0 : -1)); }
    state.selected = sub === 'mesic' ? (dayKey().slice(0, 7) === state.day.slice(0, 7) ? dayKey() : state.day) : state.day;
    load();
  };
  const prevLabel = sub === 'tyden' ? 'Předchozí týden' : sub === 'seznam' ? 'Předchozí 4 týdny' : 'Předchozí měsíc';
  const nextLabel = sub === 'tyden' ? 'Další týden' : sub === 'seznam' ? 'Další 4 týdny' : 'Další měsíc';
  const heading = h('h2.cal-title', { 'aria-live': 'polite' });
  mount(toolbar,
    iconButton('left', prevLabel, { onclick: () => step(-1) }),
    button('Dnes', { onclick: () => { state.day = state.selected = dayKey(); load(); }, title: 'Přejít na dnešek' }),
    iconButton('right', nextLabel, { onclick: () => step(1) }),
    heading);

  async function load() {
    ctrl?.abort();
    const ac = ctrl = new AbortController();
    const [from, to] = rangeOf(sub, state.day);
    heading.textContent = sub === 'mesic' ? cap(fmt.month(state.day.slice(0, 7))) : `${dm(from)} – ${fmt.date(to)}`;
    if (!data) mount(body, loading());
    try {
      data = await api.get('/kalendar', { signal: ac.signal, query: { od: from, do: to } });
    } catch (e) {
      if (isQuiet(e) || ac.signal.aborted || signal.aborted) return;
      mount(body, errorBox(e, { retry: load }));
      return;
    }
    if (ac.signal.aborted || signal.aborted) return;
    data.range = [from, to];
    draw();
  }
  signal.addEventListener('abort', () => ctrl?.abort(), { once: true });

  // na užším okně jiné rozvržení buněk; přepočítat při přechodu přes hranici telefonu
  const mq = matchMedia('(max-width: 760px)');
  const onMq = () => { if (data) draw(); };
  mq.addEventListener('change', onMq);
  signal.addEventListener('abort', () => mq.removeEventListener('change', onMq), { once: true });

  function draw() {
    const layers = data.layers.filter(l => l.available && !l.locked);
    const external = data.calendars.filter(c => c.kind !== 'mistni');
    const notes = [];
    if (!external.length) {
      notes.push(notice('Připojte Google Kalendář nebo odkaz iCal (třeba ze Seznamu či Outlooku). Pak tu uvidíte své schůzky a ty dnešní a zítřejší i v přehledu Dnes. Vlastní události můžete zapisovat hned.', {
        title: 'Zatím bez připojeného kalendáře.', action: routeExists('nastaveni', 'kalendare') ? button('Připojit kalendář', { href: '#/nastaveni/kalendare', icon: 'link' }) : null,
      }));
    }
    for (const c of data.calendars.filter(x => x.state === 'chyba' && x.enabled)) {
      notes.push(notice(`Kalendář „${c.name}“ se nepodařilo načíst: ${c.error ?? 'neznámá chyba'}`, { tone: 'warn', action: routeExists('nastaveni', 'kalendare') ? button('Nastavení', { href: '#/nastaveni/kalendare', size: 'sm' }) : null }));
    }
    if (data.layers.some(l => l.id === 'zdravi' && l.available && l.locked)) notes.push(notice('Zdravotní návštěvy se ukážou po odemčení citlivé části.', { tone: 'info' }));
    const countOf = id => data.items.filter(it => it.layer === id).length || undefined;
    const picker = layers.length > 1 ? chips(layers.map(l => ({ id: l.id, label: LAYERS[l.id]?.label ?? l.label, count: countOf(l.id) })), layers.map(l => l.id).filter(id => !state.hidden.has(id)), ids => {
      state.hidden = new Set(layers.map(l => l.id).filter(id => !ids.includes(id)));
      drawView(); // přepínač zůstane na místě i s fokusem
    }, { label: 'Zobrazené vrstvy' }) : null;
    mount(top, picker && notes.length ? h('div.col', picker, h('div', notes)) : picker, picker ? null : notes);
    drawView();
  }

  function drawView() {
    const visible = data.items.filter(it => !state.hidden.has(it.layer));
    if (sub === 'tyden') drawWeek(visible);
    else if (sub === 'seznam') drawList(visible);
    else drawMonth(visible);
  }

  function itemRow(it, day) {
    const href = linkOf(it);
    return row({
      title: titleEl(it), sub: subText(it, day), icon: LAYERS[it.layer]?.icon ?? 'kalendar', href,
      onclick: href ? null : () => (it.layer === 'udalosti' ? openEvent(it.id, reload) : openOther(it)),
    });
  }

  /** Kompaktní položka pro sloupce týdne. Dotykový cíl drží --hit z app.css. */
  function itemChip(it, day) {
    const href = linkOf(it);
    const when = it.time ? timeLabel(it, day) : it.layer === 'udalosti' ? 'celý den' : LAYERS[it.layer]?.label;
    const inner = [h('span.cal-item-w', dot(it), when), h('span.cal-item-t', titleEl(it)), sr(`, ${subText(it, day)}`)];
    const tone = toneClass(it);
    return href ? h('a.cal-item', { href, class: tone }, inner) : h('button.cal-item', { type: 'button', class: tone, onclick: () => (it.layer === 'udalosti' ? openEvent(it.id, reload) : openOther(it)) }, inner);
  }

  function agenda(day, items) {
    const id = uid('agenda');
    return card(cap(fmt.day(day)), { id, meta: items.length ? plural(items.length, 'položka', 'položky', 'položek') : null, actions: [button('Přidat', { icon: 'plus', size: 'sm', onclick: () => editEvent(null, reload, { date: day }) })] },
      list(items, it => itemRow(it, day), { empty: day === dayKey() ? 'Dnes nic není.' : 'Tento den nic není.', label: `Položky dne ${fmt.date(day)}` }));
  }

  function drawMonth(items) {
    const [from, to] = data.range;
    const map = byDays(items, from, to);
    const month = state.day.slice(0, 7), today = dayKey(), small = narrow();
    const cells = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const dayItems = map.get(d) ?? [];
      const out = d.slice(0, 7) !== month, selected = d === state.selected;
      const count = dayItems.length ? plural(dayItems.length, 'položka', 'položky', 'položek') : 'nic';
      const num = h('span.cal-num', { class: [d === today && 'is-today'] }, String(Number(d.slice(8))));
      const content = small
        ? (dayItems.length ? h('span.cal-dots', { 'aria-hidden': 'true' }, dayItems.slice(0, 4).map(dot)) : null)
        : [...dayItems.slice(0, 3).map(it => h('span.cal-label', { class: [(it.done || it.declined) && 'is-done'], 'aria-hidden': 'true' }, dot(it), ' ', it.time && d === it.day ? `${short(it.time)} ` : '', titleOf(it))),
          dayItems.length > 3 ? h('span.cal-label.is-more', { 'aria-hidden': 'true' }, `+ ${dayItems.length - 3} další`) : null];
      cells.push(h('button.cal-cell', {
        type: 'button', class: [out && 'is-out'], dataset: { day: d }, tabIndex: selected ? 0 : -1, 'aria-pressed': String(selected),
        'aria-label': `${cap(fmt.day(d))}${d === today ? ', dnes' : ''}, ${count}`,
        onclick: () => select(d),
      }, num, content));
    }
    const grid = h('div.cal-grid', { role: 'group', 'aria-label': `${cap(fmt.month(month))}. Šipkami se pohybujete po dnech.`, onkeydown: e => {
      const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      if (move === undefined || !e.target.dataset?.day) return;
      e.preventDefault();
      const target = addDays(e.target.dataset.day, move);
      if (target < from || target > to || target.slice(0, 7) !== month) { state.day = state.selected = target; load().then(() => body.querySelector(`[data-day="${target}"]`)?.focus()); return; }
      select(target, true);
    } }, WEEKDAYS.map(w => h('div.cal-wd', { 'aria-hidden': 'true' }, w)), cells);
    const agendaBox = h('div', agenda(state.selected, map.get(state.selected) ?? []));
    function select(d, focus = false) {
      state.selected = d;
      for (const b of grid.querySelectorAll('button[data-day]')) {
        const on = b.dataset.day === d;
        b.tabIndex = on ? 0 : -1;
        b.setAttribute('aria-pressed', String(on)); // vybraný den zvýrazní app.css (.cal-cell[aria-pressed="true"])
        if (on && focus) b.focus();
      }
      mount(agendaBox, agenda(d, map.get(d) ?? []));
    }
    mount(body, h('div.col', grid, agendaBox));
  }

  function drawWeek(items) {
    const [from, to] = data.range;
    const map = byDays(items, from, to), today = dayKey();
    const days = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const dayItems = map.get(d) ?? [];
      const id = uid('den');
      days.push(h('section.cal-day', { 'aria-labelledby': id },
        h('h3.cal-day-h', { id }, cap(fmt.day(d)), d === today ? badge('dnes', 'info') : null),
        dayItems.length ? h('div.cal-stack', dayItems.map(it => itemChip(it, d))) : h('p.cal-none', 'Nic')));
    }
    // na počítači sedm sloupců vedle sebe, na telefonu dny pod sebou (app.css .cal-week)
    mount(body, h('div.cal-week', days));
  }

  function drawList(items) {
    const [from, to] = data.range;
    const map = byDays(items, from, to);
    const cards = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const dayItems = map.get(d);
      if (dayItems?.length) cards.push(agenda(d, dayItems));
    }
    mount(body, cards.length ? h('div.col', cards)
      : empty('V těchto 4 týdnech nic není', 'Zapište událost, nebo v Nastavení připojte svůj kalendář. Šipkami nahoře se posunete na další týdny.', { label: 'Nová událost', icon: 'plus', onclick: () => editEvent(null, reload, { date: state.day }) }));
  }

  await load();
  if (signal.aborted) return;
  // odkaz z Dnes nebo hledání: #/kalendar/<pohled>/<id události>
  if (params.id) openEvent(params.id, reload);
  else if (query.get('nova') === '1') editEvent(null, reload, { date: state.day });
}

registerPage({
  id: 'kalendar', label: 'Kalendář', icon: 'kalendar', group: 'den', comp: 'ops',
  subs: [{ id: 'mesic', label: 'Měsíc' }, { id: 'tyden', label: 'Týden' }, { id: 'seznam', label: 'Seznam' }],
  render,
});

registerQuick({ id: 'udalost', label: 'Zapsat událost', icon: 'kalendar', href: '#/kalendar/mesic?nova=1', order: 12 });
