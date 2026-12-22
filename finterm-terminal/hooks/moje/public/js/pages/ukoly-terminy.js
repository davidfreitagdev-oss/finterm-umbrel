// Úkoly → Termíny: hlídač termínů ze všech částí aplikace i vlastních (STK, pojistka, výpověď). Upozornění podle předstihu.
import { h, mount } from '../core/dom.js';
import { plural, dayKey, addDays } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, button, menu, list, row, empty, notice, modal, form, ask, toast, deferred } from '../core/ui.js';
import { refresh, routeExists } from '../core/router.js';
import { refreshBadges } from '../core/shell.js';
import { KIND_LABEL, KIND_OPTIONS, when, dueBadge, sourceLink } from './ukoly-spolecne.js';

const LEAD_HELP = 'Kolik dní předem poslat upozornění, oddělte čárkou. Například 30, 7, 1.';

function parseLead(text) {
  const parts = String(text ?? '').split(/[,;\s]+/).filter(Boolean);
  if (!parts.length) return [];
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 365)) return null;
  return [...new Set(nums)].sort((a, b) => b - a).slice(0, 6);
}
/** „upozornění 30, 7 a 1 den předem a v den termínu“ */
function leadText(lead) {
  if (!lead?.length) return 'bez upozornění';
  const days = lead.filter(n => n > 0);
  const last = days.at(-1);
  const unit = last === 1 ? 'den' : last >= 2 && last <= 4 ? 'dny' : 'dní';
  const list = days.length > 1 ? `${days.slice(0, -1).join(', ')} a ${last}` : `${last}`;
  const before = days.length ? `${list} ${unit} předem` : '';
  return `upozornění ${[before, lead.includes(0) ? 'v den termínu' : ''].filter(Boolean).join(' a ')}`;
}

/** Okno s termínem. Termín z jiné části aplikace má název a datum u zdroje, tady jde změnit jen předstih a poznámku. */
export function editDeadline(d, done = () => refresh()) {
  const managed = d && !d.manual;
  let m;
  const fields = managed
    ? [
      { type: 'info', text: h('p', 'Termín vznikl jinde v aplikaci. Název a datum se mění u zdroje, tady jen upozornění a poznámka.') },
      { name: 'lead', label: 'Upozornit dní předem', placeholder: '30, 7, 1', help: LEAD_HELP },
      { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 2000, full: true },
    ]
    : [
      { name: 'title', label: 'Název', required: true, maxLength: 200, full: true, placeholder: 'např. STK auta' },
      { name: 'date', label: 'Datum', type: 'date', required: true },
      { name: 'kind', label: 'Druh', type: 'select', options: KIND_OPTIONS, required: true },
      { name: 'lead', label: 'Upozornit dní předem', placeholder: '30, 7, 1', help: LEAD_HELP },
      { name: 'neutral', label: 'Text do upozornění', maxLength: 120, placeholder: 'např. Termín k autu', help: 'Co uvidíte v upozornění na telefonu. Bez jmen, částek a zdravotních údajů; prázdné = obecný text podle druhu.' },
      { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 2000, full: true },
    ];
  const f = form(fields, d ? { ...d, lead: (d.leadDays ?? []).join(', ') } : { kind: 'jine', lead: '30, 7, 1' }, {
    layout: 'grid', submit: d ? 'Uložit' : 'Přidat termín', submitIcon: d ? 'check' : 'plus', cancel: 'Zrušit', onCancel: () => m.close(),
    extra: d?.link ? h('p.help', sourceLink(d.link, d.sourceKey.split(':')[0])) : null,
    onSubmit: async (v, fm) => {
      const leadDays = parseLead(v.lead);
      if (leadDays === null) { fm.setErrors({ lead: 'Zadejte celá čísla od 0 do 365 oddělená čárkou.' }); return; }
      const body = managed ? { leadDays, note: v.note } : { title: v.title, date: v.date, kind: v.kind, leadDays, neutral: v.neutral, note: v.note };
      const saved = d ? await api.put(`/terminy/${d.id}`, { ...body, rev: d.rev }) : await api.post('/terminy', body);
      m.close(saved);
    },
  });
  m = modal(d ? 'Upravit termín' : 'Nový termín', f, { size: 'narrow' });
  m.closed.then(saved => {
    if (!saved) return;
    toast(d ? 'Termín je uložený.' : 'Termín je přidaný.', 'good');
    refreshBadges();
    done(saved);
  });
  return m;
}

async function setState(d, state, reload) {
  await api.post(`/terminy/${d.id}/stav`, { state });
  toast(state === 'hotovo' ? 'Termín je vyřízený.' : state === 'skryto' ? 'Termín je skrytý, upozornění nepřijdou.' : 'Termín je zase aktivní.', 'good');
  refreshBadges();
  reload();
}

async function remove(d, reload) {
  const text = d.manual ? 'Půjde 30 dní obnovit v Nastavení → Koš.' : 'Termín vznikl jinde v aplikaci; po smazání se znovu neobjeví, ani když se zdroj změní. Pokud jen nechcete upozornění, použijte Skrýt.';
  if (!(await ask('Přesunout termín do koše?', text, { ok: 'Přesunout do koše' }))) return;
  await api.del(`/terminy/${d.id}`);
  reload();
  refreshBadges();
  toast('Termín je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/terminy/${d.id}/obnovit`); reload(); } } });
}

function deadlineRow(d, reload) {
  const active = d.state === 'aktivni';
  const sub = [KIND_LABEL[d.kind], active ? leadText(d.leadDays) : d.state === 'hotovo' ? 'vyřízeno' : 'skryto', d.manual ? null : 'automaticky'].filter(Boolean).join(' · ');
  const items = [
    active ? { label: 'Vyřízeno', icon: 'check', onclick: () => setState(d, 'hotovo', reload) } : { label: 'Znovu aktivní', icon: 'refresh', onclick: () => setState(d, 'aktivni', reload) },
    active ? { label: 'Skrýt (bez upozornění)', icon: 'eye-off', onclick: () => setState(d, 'skryto', reload) } : null,
    { label: 'Upravit', icon: 'edit', onclick: () => editDeadline(d, reload) },
    d.link && routeExists(d.link.replace(/^#\//, '').split(/[/?]/)[0]) ? { label: 'Otevřít zdroj', icon: 'link', href: d.link } : null,
  ].filter(Boolean);
  items.push(null, { label: 'Přesunout do koše', icon: 'trash', danger: true, onclick: () => remove(d, reload) });
  return h('div', { id: `termin-${d.id}` }, row({
    title: d.title, sub, icon: 'clock', onclick: () => editDeadline(d, reload),
    meta: h('span', active ? dueBadge(d.date) : null, ' ', when(d.date)),
    end: menu(items, { label: `Akce: ${d.title}` }),
  }));
}

function channelNotice(signal) {
  return deferred(async s => {
    const cfg = await api.get('/nastaveni', { signal: s });
    if (cfg?.notify?.channel && cfg.notify.channel !== 'none') return h('span');
    return notice('Upozornění na termíny zatím nikam neodcházejí. Nastavte ntfy, Telegram nebo webhook a termíny vám přijdou do telefonu.', {
      tone: 'info', icon: 'bell', action: routeExists('nastaveni', 'upozorneni') ? button('Nastavit upozornění', { size: 'sm', href: '#/nastaveni/upozorneni' }) : null,
    });
  }, { signal });
}

export async function renderDeadlines(root, { params, signal, header }) {
  header.actions(button('Nový termín', { kind: 'primary', icon: 'plus', onclick: () => editDeadline(null, () => load()) }));
  const box = h('div.col');
  let all = [];
  let showRest = false;

  async function load() {
    all = await api.get('/terminy', { signal });
    if (signal.aborted) return;
    draw();
  }

  function draw() {
    const today = dayKey();
    const soon = addDays(today, 14);
    const active = all.filter(d => d.state === 'aktivni').sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const rest = all.filter(d => d.state !== 'aktivni').sort((a, b) => (a.date < b.date ? 1 : -1));
    const groupsList = [
      { title: 'Po termínu', items: active.filter(d => d.date < today), tone: 'bad' },
      { title: 'Do 14 dnů', items: active.filter(d => d.date >= today && d.date <= soon) },
      { title: 'Později', items: active.filter(d => d.date > soon) },
    ];
    const parts = [];
    if (!all.length) {
      parts.push(card(null, {}, empty('Žádné termíny',
        'Sem se samy sbírají termíny z dokladů, smluv, prevence, cest a dalších částí aplikace. Přidat můžete i vlastní: STK, výročí pojistky, výpovědní lhůtu. Upozornění přijde 30, 7 a 1 den předem.',
        { label: 'Nový termín', icon: 'plus', onclick: () => editDeadline(null, () => load()) })));
    }
    for (const g of groupsList) {
      if (g.items.length) parts.push(card(g.title, { meta: plural(g.items.length, 'termín', 'termíny', 'termínů'), tone: g.tone }, list(g.items, d => deadlineRow(d, load), { label: g.title })));
    }
    if (all.length && !active.length) parts.push(notice('Žádný aktivní termín.', { tone: 'good' }));
    if (rest.length) {
      parts.push(card('Vyřízené a skryté', { meta: plural(rest.length, 'termín', 'termíny', 'termínů') },
        showRest ? list(rest, d => deadlineRow(d, load), { label: 'Vyřízené a skryté termíny' })
          : button(`Zobrazit (${rest.length})`, { kind: 'link', icon: 'down', onclick: () => { showRest = true; draw(); } })));
    }
    mount(box, parts);
  }

  mount(root, channelNotice(signal), box);
  await load();
  if (signal.aborted) return;
  const target = params.id && all.find(d => d.id === params.id);
  if (target) {
    if (target.state !== 'aktivni') { showRest = true; draw(); }
    const el = document.getElementById(`termin-${target.id}`);
    el?.scrollIntoView({ block: 'center' });
    el?.querySelector('.line')?.focus();
  }
}

