// Kontrola návrhu AI vedle originálu: každé pole jde přijmout, upravit nebo vynechat; nejistá pole je nutné rozhodnout.
import { h, mount, uid } from './dom.js';
import { fmt, NONE } from './fmt.js';
import { icon } from './icons.js';
import { button, badge, form, reader, seg, ask, toast, errorText, aiBadge } from './ui.js';
import { isQuiet } from './api.js';

function shown(f, v, all) {
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return null;
  switch (f.type) {
    case 'date': return fmt.date(v);
    case 'money': return fmt.money(v, all?.[f.currency ?? 'currency'] ?? 'CZK');
    case 'number': return `${fmt.num(v)}${f.unit ? ` ${f.unit}` : ''}`;
    case 'check': return v ? 'ano' : 'ne';
    case 'tags': return v.join(', ');
    case 'select': return (f.options ?? []).map(o => (typeof o === 'object' ? o : { value: o, label: o })).find(o => o.value === v)?.label ?? String(v);
    default: return String(v);
  }
}

const STATE_TEXT = { ok: 'přijato', edit: 'upraveno', skip: 'vynecháno', open: 'k rozhodnutí' };
const PROPOSAL_INTRO = {
  ai: 'Údaje přečetla AI. Zkontrolujte je proti originálu; nic se nezapíše, dokud nepotvrdíte.',
  other: 'Údaje se načetly automaticky. Zkontrolujte je proti originálu; nic se nezapíše, dokud nepotvrdíte.',
};

/**
 * review({fields, groups, source, sourceLabel, title, submit, onSubmit, onReject, rejectLabel})
 *  fields: [{name, label, type (jako ve form), value, unsure:true, evidence:'text k vyhledání v originálu', options, unit, currency}]
 *  groups: [{title, name?, fields:[…], optional:true, include:true}] – skupina s `name` se vrací jako položka pole value[name] (např. jednotlivé výsledky)
 *  source: text originálu, {text|pages, title, meta}, nebo hotový prvek (náhled obrázku/PDF)
 *  onSubmit(value, {states}) – value obsahuje přijaté a upravené hodnoty, vynechané jsou null, nezahrnuté skupiny chybí
 *  proposal: {source:'ai'|'parser'|…, label, intro} – kdo návrh připravil; výchozí AI (štítek „návrh AI“). Jiný zdroj (např. rozpoznání
 *            potvrzení rezervace) dostane neutrální štítek `label` a úvodní větu `intro` bez zmínky o AI.
 *            source:'rucne' = ruční kontrola bez návrhu (pole začínají prázdná a vyplní se přes Upravit).
 *  notices: [prvek] – upozornění nad kontrolou (např. notice() s varováním serveru), pod úvodní větou
 * Uložit jde, až jsou rozhodnutá všechna nejistá pole.
 */
export function review(o) {
  const { fields = [], groups = [], source, sourceLabel = 'Originál', title = 'Návrh ke kontrole', submit = 'Potvrdit a uložit', onSubmit, onReject, rejectLabel = 'Zahodit návrh', proposal = {}, notices = [] } = o;
  const by = proposal ?? {};
  const byAi = (by.source ?? 'ai') === 'ai';
  const tag = byAi ? aiBadge(by.label ?? undefined) : badge(by.label ?? 'návrh', 'neutral');
  const intro = by.intro ?? (byAi ? PROPOSAL_INTRO.ai : PROPOSAL_INTRO.other);
  const allGroups = [...(fields.length ? [{ fields, top: true }] : []), ...groups];
  const items = [];
  const el = h('div.review', { dataset: { proposal: byAi ? 'ai' : String(by.source) } });
  const src = source instanceof Node ? source : reader(typeof source === 'string' ? source : source?.text ?? '', { title: source?.title, meta: source?.meta, pages: source?.pages, find: true, label: sourceLabel, headingLevel: 4 });
  const status = h('p.review-sum', { 'aria-live': 'polite' });
  const save = button(submit, { kind: 'primary', icon: 'check' });
  const why = h('p.help', { id: uid('why') });
  save.setAttribute('aria-describedby', why.id);

  function touch() { el.dataset.unsaved = '1'; update(); }

  function update() {
    const live = items.filter(it => it.group.include !== false);
    const open = live.filter(it => it.state === 'open').length;
    const done = live.filter(it => it.state !== 'open').length;
    status.textContent = `Zkontrolováno ${done} z ${live.length} ${live.length === 1 ? 'pole' : 'polí'}.${open ? ` Zbývá rozhodnout ${open} ${open === 1 ? 'nejisté pole' : open < 5 ? 'nejistá pole' : 'nejistých polí'}.` : ''}`;
    save.disabled = open > 0;
    why.textContent = open ? 'Nejistá pole označená žlutě je potřeba přijmout, opravit nebo vynechat.' : '';
  }

  function itemRow(f, group) {
    const it = { f, group, value: f.value ?? null, state: f.unsure ? 'open' : 'ok' };
    const val = h('div.rv-val');
    const stateEl = h('span.rv-state');
    const actions = h('div.rv-act', { role: 'group', 'aria-label': `Pole ${f.label}` });
    const rowEl = h('div', { class: ['rv-row', f.unsure && 'is-unsure'], dataset: { name: f.name } });
    const btn = (st, ic, label) => h('button', { class: ['rv-b', `rv-${st}`], 'aria-pressed': 'false', title: label, 'aria-label': `${label}: ${f.label}`, onclick: () => act(st) }, icon(ic), h('span', label));
    const bOk = btn('ok', 'check', 'Přijmout'), bEdit = btn('edit', 'edit', 'Upravit'), bSkip = btn('skip', 'x', 'Vynechat');
    mount(actions, bOk, bEdit, bSkip);

    function draw() {
      const text = shown(f, it.value, collectTop());
      mount(val, text === null ? h('span.is-none', NONE) : h('span', { class: it.state === 'skip' ? 'is-skip' : null }, text));
      stateEl.textContent = STATE_TEXT[it.state];
      stateEl.className = `rv-state st-${it.state}`;
      rowEl.dataset.state = it.state;
      for (const [b, st] of [[bOk, 'ok'], [bEdit, 'edit'], [bSkip, 'skip']]) b.setAttribute('aria-pressed', String(it.state === st));
    }

    function act(st) {
      if (st === 'edit') { edit(); return; }
      it.state = st;
      draw();
      touch();
    }

    function edit() {
      const fm = form([{ ...f, label: f.label }], { [f.name]: it.value, ...(f.type === 'money' ? { [f.currency ?? 'currency']: collectTop()[f.currency ?? 'currency'] } : {}) }, {
        submit: 'Použít', cancel: 'Zrušit', layout: 'stack',
        onSubmit: async v => { it.value = v[f.name]; it.state = 'edit'; editBox.replaceWith(val); draw(); touch(); bEdit.focus(); },
        onCancel: () => { editBox.replaceWith(val); bEdit.focus(); },
      });
      const editBox = h('div.rv-edit', fm);
      val.replaceWith(editBox);
      editBox.querySelector('input,textarea,select')?.focus();
    }

    const find = f.evidence ?? (typeof it.value === 'string' || typeof it.value === 'number' ? String(it.value) : null);
    const label = h('div.rv-l', h('span.rv-name', f.label), f.unsure ? badge('nejisté', 'warn') : null, stateEl);
    const show = find && typeof src.highlight === 'function' ? h('button.rv-src', { 'aria-label': `Najít v originálu: ${f.label}`, onclick: () => { if (!src.highlight(find)) toast('V originálu se tento údaj nepodařilo najít.', 'warn'); if (narrow()) { view.set('src'); setView('src'); } } }, icon('search'), 'Najít v originálu') : null;
    mount(rowEl, label, val, actions, show);
    it.draw = draw;
    items.push(it);
    draw();
    return rowEl;
  }

  function collectTop() {
    const out = {};
    for (const it of items) if (it.group.top || !it.group.name) out[it.f.name] = it.value;
    return out;
  }

  function value() {
    const out = {};
    for (const g of allGroups) {
      if (g.include === false) continue;
      const vals = {};
      for (const it of items.filter(x => x.group === g)) vals[it.f.name] = it.state === 'skip' ? null : it.value;
      if (g.name) (out[g.name] ??= []).push(vals); else Object.assign(out, vals);
    }
    return out;
  }

  const panes = allGroups.map(g => {
    const rows = g.fields.map(f => itemRow(f, g));
    if (g.top) return h('div.rv-group', rows);
    const inc = g.optional ? h('label.chk.rv-inc', h('input', { type: 'checkbox', checked: g.include !== false, onchange: e => { g.include = e.target.checked; box.classList.toggle('is-off', !g.include); touch(); } }), h('span', 'Zapsat')) : null;
    const box = h('fieldset', { class: ['rv-group', g.include === false && 'is-off'] }, h('legend', g.title), inc, rows);
    return box;
  });

  const narrow = () => !el.isConnected || el.getBoundingClientRect().width < 900;
  const view = seg([{ id: 'navrh', label: 'Návrh' }, { id: 'src', label: sourceLabel }], 'navrh', id => setView(id), { label: 'Zobrazit' });
  const left = h('section.rv-left', { 'aria-label': 'Navržené údaje' }, panes);
  const right = h('section.rv-right', { 'aria-label': sourceLabel }, h('h3.rv-h', sourceLabel), src);
  function setView(id) { el.dataset.view = id; }

  save.addEventListener('click', async () => {
    if (save.disabled || save.classList.contains('is-busy')) return;
    save.setBusy(true);
    try {
      await onSubmit?.(value(), { states: Object.fromEntries(items.map(it => [it.f.name, it.state])) });
      delete el.dataset.unsaved;
    } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); } finally { if (save.isConnected) save.setBusy(false); }
  });
  const reject = onReject ? button(rejectLabel, { kind: 'ghost', icon: 'trash', onclick: async () => {
    if (!(await ask(`${rejectLabel}?`, 'Navržené údaje se nikam nezapíšou. Originál zůstane uložený.', { ok: rejectLabel, danger: true }))) return;
    await onReject();
    delete el.dataset.unsaved;
  } }) : null;

  mount(el,
    h('header.rv-top', h('h2.rv-title', title), tag, h('div.rv-view', view)),
    h('p.help.rv-intro', intro),
    notices.length ? h('div.rv-notices', notices) : null,
    h('div.rv-cols', left, right),
    h('footer.rv-foot', status, why, h('div.rv-btns', reject, save)));
  setView('navrh');
  update();
  el.value = value;
  return el;
}
