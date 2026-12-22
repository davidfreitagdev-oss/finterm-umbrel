// Zdraví → Léky: užívané léky se zásobou spočtenou z dávkování, historie dávek a domácí lékárnička s datem použitelnosti.
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey, addDays } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, kv, badge, button, notice, empty, list, row, table, form, modal, toast } from '../core/ui.js';
import { refresh } from '../core/router.js';
import { footer, trash } from './zdravi-spolecne.js';

const FORMS = ['tableta', 'tobolka', 'kapky', 'sirup', 'prášek', 'mast nebo krém', 'injekce', 'inhalace', 'náplast', 'jiné'];
const SOON = 7;

function stockText(m) {
  const s = m.stockState;
  if (!s) return m.stock?.count !== null && m.stock?.count !== undefined ? `${fmt.num(m.stock.count)} ks (dávkování nejde spočítat)` : null;
  if (s.daysLeft === 0) return 'spotřebováno';
  return `${fmt.num(Math.floor(s.left))} ks, na ${plural(s.daysLeft, 'den', 'dny', 'dní')} (do ${fmt.date(s.runOut)})`;
}

function stockBadge(m) {
  const s = m.stockState;
  if (!s) return null;
  if (s.daysLeft <= 2) return badge('objednat hned', 'bad');
  if (s.daysLeft <= SOON) return badge('dochází', 'warn');
  return null;
}

function medForm(med) {
  let m;
  const sch = med?.schedule ?? {};
  const f = form([
    { type: 'section', label: 'Lék', help: 'Opište z krabičky nebo receptu.' },
    { name: 'name', label: 'Název', required: true, maxLength: 200, placeholder: 'např. Lék Ukázka 5 mg' },
    { name: 'substance', label: 'Účinná látka', maxLength: 200 },
    { name: 'dose', label: 'Síla', maxLength: 120, placeholder: 'např. 500 mg' },
    { name: 'form', label: 'Forma', type: 'select', options: FORMS },
    { type: 'section', label: 'Dávkování', help: 'Kolik kusů najednou. Podle toho se počítá, kdy zásoba dojde.' },
    { name: 'rano', label: 'Ráno', type: 'number', min: 0, max: 100, unit: 'ks' },
    { name: 'poledne', label: 'V poledne', type: 'number', min: 0, max: 100, unit: 'ks' },
    { name: 'vecer', label: 'Večer', type: 'number', min: 0, max: 100, unit: 'ks' },
    { name: 'noc', label: 'Na noc', type: 'number', min: 0, max: 100, unit: 'ks' },
    { name: 'everyDays', label: 'Jen každý N-tý den', type: 'number', min: 1, max: 365, help: 'Např. 7 = jednou týdně. Prázdné = každý den.' },
    { name: 'schedText', label: 'Jinak (text)', maxLength: 300, placeholder: 'např. podle potřeby, nejvýš 3× denně' },
    { type: 'section', label: 'Užívání a zásoba' },
    { name: 'since', label: 'Užívám od', type: 'date' },
    { name: 'until', label: 'Užívám do', type: 'date', help: 'Prázdné = užívám dál.' },
    { name: 'count', label: 'Kusů doma teď', type: 'number', min: 0, max: 100000, unit: 'ks', when: () => !med, help: '7 dní předtím, než dojdou, se objeví v Dnes.' },
    { name: 'reason', label: 'Proč', maxLength: 300 },
    { name: 'prescribedBy', label: 'Předepsal', maxLength: 200 },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 2000, full: true },
  ], { ...(med ?? {}), rano: sch.rano, poledne: sch.poledne, vecer: sch.vecer, noc: sch.noc, everyDays: sch.everyDays, schedText: sch.text }, {
    layout: 'grid', submit: med ? 'Uložit' : 'Přidat lék', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const schedule = { rano: v.rano, poledne: v.poledne, vecer: v.vecer, noc: v.noc, everyDays: Number.isInteger(v.everyDays) ? v.everyDays : null, text: v.schedText };
      const body = { name: v.name, substance: v.substance, dose: v.dose, form: v.form || null, schedule, since: v.since, until: v.until, reason: v.reason, prescribedBy: v.prescribedBy, note: v.note };
      if (med) await api.put(`/zdravi/leky/${med.id}`, { ...body, rev: med.rev });
      else await api.post('/zdravi/leky', { ...body, stock: v.count === null ? null : { count: v.count, at: null } });
      m.close(true);
    },
  });
  m = modal(med ? 'Upravit lék' : 'Nový lék', f, { size: 'wide' });
  m.closed.then(r => { if (r) refresh(); });
}

function stockForm(med) {
  let m;
  const f = form([
    { name: 'add', label: 'Přidat kusů', type: 'number', min: 0, max: 100000, unit: 'ks', help: 'Kolik kusů jste právě vyzvedli. Pokud chcete zásobu přepsat, vyplňte pole níže.' },
    { name: 'count', label: 'Nebo: kusů doma celkem', type: 'number', min: 0, max: 100000, unit: 'ks' },
  ], {}, {
    submit: 'Uložit zásobu', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      if (v.add === null && v.count === null) { f.setErrors({ add: 'Zadejte počet kusů.' }); return; }
      await api.post(`/zdravi/leky/${med.id}/zasoba`, v.count !== null ? { count: v.count } : { add: v.add });
      m.close(true);
    },
  });
  m = modal(`Zásoba: ${med.name}`, f, { size: 'narrow' });
  m.closed.then(r => { if (r) { toast('Zásoba je uložená.', 'good'); refresh(); } });
}

function medDetail(med) {
  let m;
  const ended = !med.active;
  const content = [
    kv([
      ['Síla', med.dose ?? null], ['Forma', med.form ?? null], ['Účinná látka', med.substance ?? null], ['Dávkování', med.scheduleText ?? null],
      ['Užívám', med.since || med.until ? [med.since && `od ${fmt.date(med.since)}`, med.until && `do ${fmt.date(med.until)}`].filter(Boolean).join(' ') : null],
      ['Zásoba', stockText(med)], ['Proč', med.reason ?? null], ['Předepsal', med.prescribedBy ?? null], ['Poznámka', med.note ?? null],
      ['Původ', med.source?.type === 'dokument' ? 'ze zprávy v Dokumentech' : null],
    ]),
    med.history?.length ? h('div.col', h('h3', 'Dřívější dávkování'), list([...med.history].reverse(), x => row({ title: [x.dose, x.schedule ? [x.schedule.rano, x.schedule.poledne, x.schedule.vecer, x.schedule.noc].map(n => (n ? String(n).replace('.', ',') : '0')).join('-') : null, x.schedule?.text].filter(Boolean).join(', ') || 'bez údaje', sub: `do ${fmt.date(x.date)}`, icon: 'clock' }))) : null,
  ];
  m = modal(med.name, content, {
    size: 'wide',
    actions: [
      button('Smazat', { kind: 'danger', icon: 'trash', onclick: async () => { if (await trash(`/zdravi/leky/${med.id}`, 'lék')) { m.close(); refresh(); } } }),
      ended ? null : button('Ukončit užívání', { icon: 'x', onclick: async () => { await api.put(`/zdravi/leky/${med.id}`, { rev: med.rev, until: dayKey() }); m.close(); toast('Užívání je ukončené.', 'good'); refresh(); } }),
      button('Upravit', { icon: 'edit', onclick: () => { m.close(); medForm(med); } }),
      ended ? null : button('Doplnit zásobu', { kind: 'primary', icon: 'plus', onclick: () => { m.close(); stockForm(med); } }),
    ].filter(Boolean),
  });
}

function cabinetForm(item) {
  let m;
  const f = form([
    { name: 'name', label: 'Název', required: true, maxLength: 200 },
    { name: 'count', label: 'Množství', type: 'number', min: 0, max: 100000 },
    { name: 'unit', label: 'Jednotka', maxLength: 30, placeholder: 'tbl, ml, balení' },
    { name: 'expires', label: 'Použitelné do', type: 'date', help: 'Ve stejný měsíc se objeví v Termínech („Zkontrolovat domácí lékárničku“).' },
    { name: 'place', label: 'Kde je uložený', maxLength: 120 },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 1000, full: true },
  ], item ?? {}, {
    layout: 'grid', submit: item ? 'Uložit' : 'Přidat do lékárničky', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      if (item) await api.put(`/zdravi/lekarnicka/${item.id}`, { ...v, rev: item.rev }); else await api.post('/zdravi/lekarnicka', v);
      m.close(true);
    },
  });
  m = modal(item ? 'Upravit položku lékárničky' : 'Do lékárničky', f, {
    actions: item ? [button('Smazat', { kind: 'danger', icon: 'trash', onclick: async () => { if (await trash(`/zdravi/lekarnicka/${item.id}`, 'položku')) m.close(true); } })] : null,
  });
  m.closed.then(r => { if (r) refresh(); });
}

export async function renderLeky(root, { signal, params, header }) {
  const [meds, cabinet] = await Promise.all([api.get('/zdravi/leky', { signal }), api.get('/zdravi/lekarnicka', { signal })]);
  if (signal.aborted) return;
  const today = dayKey();
  header.actions(button('Přidat lék', { kind: 'primary', icon: 'plus', onclick: () => medForm(null) }));
  const active = meds.filter(m => m.active), other = meds.filter(m => !m.active);
  const low = active.filter(m => m.stockState && m.stockState.daysLeft <= SOON);
  const cols = [
    { key: 'name', label: 'Lék', primary: true },
    { key: 'dose', label: 'Síla' },
    { key: 'scheduleText', label: 'Dávkování' },
    { key: 'stock', label: 'Zásoba', render: m => h('span', stockText(m) ?? '–', ' ', stockBadge(m)), value: m => m.stockState?.daysLeft ?? null },
  ];
  const expired = cabinet.filter(c => c.expires && c.expires < today);
  const cab = card('Domácí lékárnička', { icon: 'box', id: 'lekarnicka', meta: cabinet.length ? plural(cabinet.length, 'položka', 'položky', 'položek') : null, actions: [button('Přidat do lékárničky', { icon: 'plus', onclick: () => cabinetForm(null) })] },
    expired.length ? notice(`Po datu použitelnosti: ${expired.map(c => c.name).join(', ')}. Prošlé léky patří zpět do lékárny.`, { tone: 'warn' }) : null,
    table([
      { key: 'name', label: 'Název', primary: true },
      { key: 'count', label: 'Množství', render: c => (c.count === null || c.count === undefined ? null : `${fmt.num(c.count)}${c.unit ? ` ${c.unit}` : ''}`), value: c => c.count },
      { key: 'expires', label: 'Použitelné do', render: c => (c.expires ? h('span', fmt.date(c.expires), ' ', c.expires < today ? badge('prošlé', 'bad') : c.expires <= addDays(today, 30) ? badge('brzy projde', 'warn') : null) : null), value: c => c.expires },
      { key: 'place', label: 'Kde' },
    ], cabinet, { sort: { key: 'expires', dir: 'asc' }, onRow: c => cabinetForm(c), caption: 'Domácí lékárnička', empty: empty('Lékárnička je prázdná', 'Zapište léky a obvazy, které máte doma, s datem použitelnosti. Aplikace pohlídá, kdy projdou.', { label: 'Přidat do lékárničky', onclick: () => cabinetForm(null) }) }));

  mount(root,
    low.length ? notice(`Dochází: ${low.map(m => `${m.name} (${m.stockState.daysLeft ? `na ${plural(m.stockState.daysLeft, 'den', 'dny', 'dní')}` : 'spotřebováno'})`).join(', ')}. Objednejte recept.`, { tone: 'warn', title: 'Zásoba' }) : null,
    card('Užívané léky', { icon: 'pill', meta: active.length ? plural(active.length, 'lék', 'léky', 'léků') : null },
      table(cols, active, {
        onRow: m => medDetail(m), caption: 'Užívané léky', rowClass: m => (m.stockState && m.stockState.daysLeft <= SOON ? 'is-warn' : null),
        empty: empty('Zatím žádné léky', 'Přidejte lék s dávkováním a počtem kusů doma. Aplikace spočítá, kdy dojde, a týden předem připomene recept.', { label: 'Přidat lék', icon: 'plus', onclick: () => medForm(null) }),
      }),
      h('p.help', 'Zásoba se odečítá podle dávkování. Aplikace nehlídá interakce ani dávky; slouží k přehledu.')),
    other.length ? card('Dříve užívané a plánované', { icon: 'clock' }, list(other, m => row({ title: m.name, sub: [m.dose, m.since && `od ${fmt.date(m.since)}`, m.until && `do ${fmt.date(m.until)}`].filter(Boolean).join(' · '), onclick: () => medDetail(m), icon: 'pill' }))) : null,
    cab,
    footer());

  if (params.id === 'lekarnicka') cab.scrollIntoView?.({ block: 'start' });
  else if (params.id === 'novy') medForm(null);
  else if (params.id) {
    const med = meds.find(m => m.id === params.id);
    if (med) medDetail(med); else toast('Lék jsem nenašel, možná je v koši.', 'warn');
  }
}

