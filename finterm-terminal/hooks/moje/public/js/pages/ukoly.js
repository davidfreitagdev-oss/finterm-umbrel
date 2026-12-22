// Úkoly: seznam podle termínu, rychlé přidání, opakování. Podstránky Termíny a Poznámky jsou ve vlastních souborech.
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey, addDays } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, button, iconButton, menu, list, row, empty, notice, modal, form, ask, toast, searchField } from '../core/ui.js';
import { registerPage, registerQuick, refresh } from '../core/router.js';
import { refreshBadges } from '../core/shell.js';
import { REPEAT_OPTIONS, repeatKey, repeatLabel, parseRepeat, when, dueBadge, sourceLink } from './ukoly-spolecne.js';
import { renderDeadlines } from './ukoly-terminy.js';
import { renderNotes } from './ukoly-poznamky.js';

const PRIORITY = [{ value: '1', label: 'Důležité' }, { value: '2', label: 'Běžné' }, { value: '3', label: 'Až bude čas' }];

/** Okno s úkolem; po uložení zavolá `done(záznam)`. */
export function editTask(t, done = () => refresh()) {
  const repeatOptions = t?.repeat && !REPEAT_OPTIONS.some(o => o.value === repeatKey(t.repeat)) ? [...REPEAT_OPTIONS, { value: repeatKey(t.repeat), label: repeatLabel(t.repeat) }] : REPEAT_OPTIONS;
  let m;
  const f = form([
    { name: 'title', label: 'Co je potřeba udělat', required: true, maxLength: 200, full: true },
    { name: 'due', label: 'Termín', type: 'date' },
    { name: 'dueTime', label: 'Čas', type: 'time', when: v => !!v.due },
    { name: 'priority', label: 'Důležitost', type: 'select', options: PRIORITY, required: true },
    { name: 'repeat', label: 'Opakovat', type: 'select', options: repeatOptions, placeholder: 'Neopakovat', help: 'Po splnění vznikne další úkol s dalším termínem.' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 4000, full: true },
  ], t ? { ...t, priority: String(t.priority ?? 2), repeat: repeatKey(t.repeat) } : { priority: '2' }, {
    layout: 'grid', submit: t ? 'Uložit' : 'Přidat úkol', submitIcon: t ? 'check' : 'plus', cancel: 'Zrušit', onCancel: () => m.close(),
    extra: t?.source ? h('p.help', sourceLink(t.source.link, t.source.type)) : null,
    onSubmit: async v => {
      const body = { title: v.title, note: v.note, due: v.due, dueTime: v.due ? v.dueTime : null, priority: Number(v.priority), repeat: parseRepeat(v.repeat), done: t?.done ?? false };
      const saved = t ? await api.put(`/tasks/${t.id}`, { ...body, rev: t.rev }) : await api.post('/tasks', body);
      m.close(saved);
    },
  });
  m = modal(t ? 'Upravit úkol' : 'Nový úkol', f, { size: 'narrow' });
  m.closed.then(saved => {
    if (!saved) return;
    toast(t ? 'Úkol je uložený.' : 'Úkol je přidaný.', 'good');
    refreshBadges();
    done(saved);
  });
  return m;
}

async function toggle(t) {
  const r = await api.post(`/tasks/${t.id}/${t.done ? 'znovu' : 'hotovo'}`);
  toast(t.done ? 'Úkol je zase otevřený.' : t.repeat ? 'Hotovo. Další opakování je v seznamu.' : 'Úkol je hotový.', 'good');
  refreshBadges();
  return r;
}

async function remove(t, reload) {
  if (!(await ask('Přesunout úkol do koše?', 'Půjde 30 dní obnovit v Nastavení → Koš.', { ok: 'Přesunout do koše' }))) return;
  await api.del(`/tasks/${t.id}`);
  reload();
  refreshBadges();
  toast('Úkol je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/tasks/${t.id}/obnovit`); reload(); refreshBadges(); } } });
}

function taskRow(t, reload) {
  const sub = [
    t.done ? `hotovo ${fmt.rel(t.doneAt)}` : null,
    t.repeat ? repeatLabel(t.repeat) : null,
    t.priority === 1 && !t.done ? 'důležité' : null,
    t.note ? t.note.split('\n')[0].slice(0, 80) : null,
  ].filter(Boolean).join(' · ');
  const meta = t.due && !t.done ? h('span', dueBadge(t.due) ?? when(t.due, t.dueTime)) : t.due ? fmt.dayShort(t.due) : null;
  return h('div', { id: `ukol-${t.id}`, class: t.done ? 'muted' : null },
    row({
      title: t.title, sub: sub || null, meta, onclick: () => editTask(t, reload),
      end: h('div.row',
        iconButton(t.done ? 'refresh' : 'check', t.done ? `Vrátit mezi otevřené: ${t.title}` : `Hotovo: ${t.title}`, { onclick: async () => { await toggle(t); reload(); } }),
        menu([
          { label: 'Upravit', icon: 'edit', onclick: () => editTask(t, reload) },
          null,
          { label: 'Přesunout do koše', icon: 'trash', danger: true, onclick: () => remove(t, reload) },
        ], { label: `Další akce: ${t.title}` })),
    }));
}

function groups(tasks) {
  const today = dayKey();
  const week = addDays(today, 7);
  const open = tasks.filter(t => !t.done);
  const byDue = (a, b) => (a.due ?? '9999') < (b.due ?? '9999') ? -1 : (a.due ?? '9999') > (b.due ?? '9999') ? 1 : (a.priority ?? 2) - (b.priority ?? 2) || (a.dueTime ?? '').localeCompare(b.dueTime ?? '');
  return [
    { id: 'po', title: 'Po termínu', items: open.filter(t => t.due && t.due < today).sort(byDue) },
    { id: 'dnes', title: 'Dnes', items: open.filter(t => t.due === today).sort(byDue) },
    { id: 'tyden', title: 'Tento týden', items: open.filter(t => t.due > today && t.due <= week).sort(byDue) },
    { id: 'pozdeji', title: 'Později', items: open.filter(t => t.due > week).sort(byDue) },
    { id: 'bez', title: 'Bez termínu', items: open.filter(t => !t.due).sort((a, b) => (a.priority ?? 2) - (b.priority ?? 2) || (a.createdAt < b.createdAt ? -1 : 1)) },
  ];
}

async function renderTasks(root, { params, signal, header }) {
  header.actions(button('Nový úkol', { kind: 'primary', icon: 'plus', onclick: () => editTask(null, () => load()) }));
  let tasks = [];
  let filter = '';
  let showDone = false;
  const box = h('div.col');

  const quick = form([
    { name: 'title', label: 'Rychle přidat úkol', placeholder: 'např. Vyměnit filtr v digestoři', required: true, maxLength: 200 },
    { name: 'due', label: 'Termín', type: 'date' },
  ], {}, {
    layout: 'grid', submit: 'Přidat', submitIcon: 'plus',
    onSubmit: async (v, f) => {
      await api.post('/tasks', { title: v.title, due: v.due, done: false, priority: 2 });
      f.set({});
      toast('Úkol je přidaný.', 'good');
      refreshBadges();
      await load();
      f.querySelector('input')?.focus();
    },
  });

  async function load() {
    tasks = await api.get('/tasks', { signal });
    if (signal.aborted) return;
    draw();
  }

  function draw() {
    const q = filter.trim().toLowerCase();
    const shown = q ? tasks.filter(t => `${t.title} ${t.note ?? ''}`.toLowerCase().includes(q)) : tasks;
    const parts = [];
    const open = shown.filter(t => !t.done);
    const done = shown.filter(t => t.done).sort((a, b) => (a.doneAt < b.doneAt ? 1 : -1));
    if (!tasks.length) {
      parts.push(card(null, {}, empty('Zatím žádné úkoly', 'Zapište první úkol nahoře, nebo ho nadiktujte jako hlasovou poznámku. Úkoly s termínem se objeví i v přehledu Dnes a v ranním upozornění.', { label: 'Nový úkol', icon: 'plus', onclick: () => editTask(null, () => load()) })));
    } else {
      for (const g of groups(shown)) {
        if (!g.items.length) continue;
        parts.push(card(g.title, { meta: plural(g.items.length, 'úkol', 'úkoly', 'úkolů'), tone: g.id === 'po' ? 'bad' : null }, list(g.items, t => taskRow(t, load), { label: g.title })));
      }
      if (!open.length) parts.push(notice(q ? 'Hledanému textu neodpovídá žádný otevřený úkol.' : 'Všechno je hotové.', { tone: q ? 'info' : 'good' }));
      if (done.length) {
        parts.push(card('Hotové za posledních 30 dní', { meta: plural(done.length, 'úkol', 'úkoly', 'úkolů') },
          showDone ? list(done, t => taskRow(t, load), { label: 'Hotové úkoly' })
            : button(`Zobrazit hotové (${done.length})`, { kind: 'link', icon: 'down', onclick: () => { showDone = true; draw(); } })));
      }
    }
    mount(box, parts);
  }

  mount(root,
    card(null, {}, quick),
    h('div.toolbar', searchField({ placeholder: 'Hledat v úkolech', label: 'Hledat v úkolech', onInput: text => { filter = text; draw(); } })),
    box);
  await load();
  if (signal.aborted) return;
  // odkaz na konkrétní úkol (z Dnes, hledání nebo kalendáře) ho rovnou otevře
  const target = params.id && tasks.find(t => t.id === params.id);
  if (target) {
    document.getElementById(`ukol-${target.id}`)?.scrollIntoView({ block: 'center' });
    editTask(target, () => load());
  } else if (params.id) {
    toast('Úkol už neexistuje, nebo je v koši.', 'info');
  }
}

registerPage({
  id: 'ukoly', label: 'Úkoly', icon: 'ukoly', group: 'den', comp: 'ops',
  subs: [
    { id: 'ukoly', label: 'Úkoly', render: renderTasks },
    { id: 'terminy', label: 'Termíny', render: renderDeadlines },
    { id: 'poznamky', label: 'Poznámky', render: renderNotes },
  ],
  badge: async () => {
    const c = await api.get('/ukoly/pocet', { background: true });
    return c.overdue + c.today || null;
  },
});

// u každé akce serverový modul, který ji obslouží: bez něj by uložení skončilo chybou 404
registerQuick({ id: 'ukol', label: 'Nový úkol', icon: 'ukoly', module: 'ukoly', run: () => editTask(null), order: 10 });
registerQuick({ id: 'poznamka', label: 'Poznámka nebo hlas', icon: 'mic', module: 'poznamky', href: '#/ukoly/poznamky', order: 11 });

