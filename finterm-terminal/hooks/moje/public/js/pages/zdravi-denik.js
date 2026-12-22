// Zdraví → Deník: zápis do deseti sekund z mobilu (nálada, energie, bolest, příznaky se silou, štítky, poznámka) a přehled zápisů.
import { h, mount, uid } from '../core/dom.js';
import { fmt, plural, dayKey, addDays } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, button, empty, list, row, modal, toast, chips, seg, heatStrip } from '../core/ui.js';
import { registerQuick, refresh } from '../core/router.js';
import { MOODS, ENERGY, SEVERITY, moodLabel, energyLabel, footer, trash } from './zdravi-spolecne.js';

const COMMON = ['Bolest hlavy', 'Únava', 'Rýma', 'Kašel', 'Bolest v krku', 'Horečka', 'Nevolnost', 'Průjem', 'Závrať', 'Bolest zad', 'Bolest kloubů', 'Nespavost', 'Úzkost', 'Dušnost', 'Vyrážka'];
const PAIN = [{ value: '', label: 'nezapisuji' }, ...Array.from({ length: 11 }, (_, i) => ({ value: String(i), label: i === 0 ? '0 – žádná' : i === 5 ? '5 – střední' : i === 10 ? '10 – nejhorší' : String(i) }))];

registerQuick({ id: 'zdravi-denik', label: 'Zapsat do deníku', icon: 'note', href: '#/zdravi/denik/novy' });

const sevLabel = n => SEVERITY.find(s => s.id === String(n))?.label ?? null;
const MAX_TAGS = 20;
const TAG_LEN = 40;

/** Editor zápisu: stejný pro rychlý zápis na stránce i pro úpravu v okně. */
function entryEditor(entry, { extra = [], tags = [], onSaved, submit = 'Uložit zápis' } = {}) {
  const state = {
    mood: entry?.mood ?? null, energy: entry?.energy ?? null,
    symptoms: new Map((entry?.symptoms ?? []).map(s => [s.name, s.severity])),
    tags: [...(entry?.tags ?? [])].slice(0, MAX_TAGS),
  };
  const el = h('form', { class: ['form', 'form-stack'], noValidate: true, autocomplete: 'off' });
  const mark = () => { el.dirty = true; };
  const id = uid('denik');

  const mood = chips(MOODS, state.mood ? [String(state.mood)] : [], v => { state.mood = v[0] ? Number(v[0]) : null; mark(); }, { multiple: false, label: 'Nálada' });
  const energy = chips(ENERGY, state.energy ? [String(state.energy)] : [], v => { state.energy = v[0] ? Number(v[0]) : null; mark(); }, { multiple: false, label: 'Energie' });
  const pain = h('select.in', { id: `${id}-pain`, onchange: mark }, PAIN.map(o => h('option', { value: o.value }, o.label)));
  pain.value = entry?.pain === null || entry?.pain === undefined ? '' : String(entry.pain);

  const names = [...new Set([...COMMON, ...extra, ...state.symptoms.keys()])];
  const sevBox = h('div.col');
  const drawSev = () => mount(sevBox, [...state.symptoms].map(([name, sev]) => h('div.row', h('span', name), seg(SEVERITY, String(sev), v => { state.symptoms.set(name, Number(v)); mark(); }, { label: `Síla: ${name}`, size: 'sm' }))));
  let symChips;
  const setSymptoms = ids => {
    for (const n of [...state.symptoms.keys()]) if (!ids.includes(n)) state.symptoms.delete(n);
    for (const n of ids) if (!state.symptoms.has(n)) state.symptoms.set(n, 2);
    drawSev();
    mark();
  };
  const drawChips = () => {
    const fresh = chips(names.map(n => ({ id: n, label: n })), [...state.symptoms.keys()], setSymptoms, { label: 'Příznaky' });
    if (symChips) symChips.replaceWith(fresh);
    symChips = fresh;
    return fresh;
  };
  const custom = h('input.in', { id: `${id}-own`, type: 'text', maxLength: 80, placeholder: 'jiný příznak', enterkeyhint: 'done' });
  const addCustom = () => {
    const n = custom.value.trim().replace(/^./, c => c.toUpperCase());
    if (!n) return;
    if (!names.includes(n)) names.push(n);
    state.symptoms.set(n, state.symptoms.get(n) ?? 2);
    custom.value = '';
    drawChips();
    drawSev();
    mark();
  };
  custom.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } });

  // štítky: nedávno použité k výběru a vlastní (nejvýš 20 po 40 znacích); podle nich jde zápisy najít
  const tagNames = [...new Set([...tags, ...state.tags])];
  let tagChips;
  const tagHelp = h('p.help', 'Např. „nachlazení“ nebo „po sportu“. Podle štítků zápisy najdete v hledání.');
  const drawTags = () => {
    const fresh = chips(tagNames.map(n => ({ id: n, label: n })), state.tags, v => { state.tags = v.slice(0, MAX_TAGS); mark(); }, { label: 'Štítky' });
    if (tagChips) tagChips.replaceWith(fresh);
    tagChips = fresh;
    tagHelp.hidden = tagNames.length > 0;
    return fresh;
  };
  const ownTag = h('input.in', { id: `${id}-tag`, type: 'text', maxLength: TAG_LEN, placeholder: 'nový štítek', enterkeyhint: 'done' });
  const addTag = () => {
    const n = ownTag.value.trim().slice(0, TAG_LEN);
    if (!n) return;
    if (!tagNames.includes(n)) tagNames.push(n);
    if (!state.tags.includes(n) && state.tags.length < MAX_TAGS) state.tags.push(n);
    ownTag.value = '';
    drawTags();
    mark();
  };
  ownTag.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } });

  const note = h('textarea.in', { id: `${id}-note`, rows: 2, maxLength: 4000, placeholder: 'Co se stalo, co pomohlo (nepovinné)', oninput: mark });
  note.value = entry?.note ?? '';
  const date = h('input.in', { id: `${id}-date`, type: 'date', max: dayKey(), onchange: mark });
  date.value = entry?.date ?? dayKey();
  const err = h('div.form-err', { hidden: true, role: 'alert', tabIndex: -1 });
  const save = button(submit, { kind: 'primary', type: 'submit', icon: 'check' });

  const label = (text, forId) => h('label.field-l', forId ? { for: forId } : {}, text);
  el.append(
    err,
    h('div.field', h('p.field-l', 'Jak se cítíte'), mood),
    h('div.field', h('p.field-l', 'Energie'), energy),
    h('div.field', label('Bolest (0–10)', pain.id), pain),
    h('div.field', h('p.field-l', 'Příznaky'), drawChips(), sevBox, h('div.row', label('Jiný příznak', custom.id), custom, button('Přidat', { size: 'sm', icon: 'plus', onclick: addCustom }))),
    h('div.field', h('p.field-l', 'Štítky'), drawTags(), tagHelp, h('div.row', label('Nový štítek', ownTag.id), ownTag, button('Přidat štítek', { size: 'sm', icon: 'plus', onclick: addTag }))),
    h('div.field', label('Poznámka', note.id), note),
    h('div.field', label('Den', date.id), date),
    h('div.form-actions', save));
  drawSev();

  el.addEventListener('submit', async e => {
    e.preventDefault();
    if (save.classList.contains('is-busy')) return;
    if (custom.value.trim()) addCustom();
    if (ownTag.value.trim()) addTag();
    const body = {
      date: date.value || dayKey(), mood: state.mood, energy: state.energy, pain: pain.value === '' ? null : Number(pain.value),
      symptoms: [...state.symptoms].map(([name, severity]) => ({ name, severity })), tags: state.tags.slice(0, MAX_TAGS), note: note.value.trim() || null,
    };
    if (body.mood === null && body.energy === null && body.pain === null && !body.symptoms.length && !body.note) {
      err.hidden = false;
      mount(err, 'Vyberte aspoň náladu, příznak, bolest, nebo napište poznámku.');
      err.focus();
      return;
    }
    err.hidden = true;
    save.setBusy(true);
    try {
      if (entry?.id) await api.put(`/zdravi/denik/${entry.id}`, { ...body, rev: entry.rev }); else await api.post('/zdravi/denik', body);
      el.dirty = false;
      await onSaved?.();
    } catch (x) {
      err.hidden = false;
      mount(err, x?.message ?? 'Zápis se nepodařilo uložit.');
      err.focus();
    } finally { if (save.isConnected) save.setBusy(false); }
  });
  el.focusFirst = () => el.querySelector('.chip')?.focus();
  return el;
}

function editEntry(entry, extra, tags) {
  let m;
  const editor = entryEditor(entry, { extra, tags, submit: 'Uložit změny', onSaved: () => { m.close(true); toast('Zápis je uložený.', 'good'); } });
  m = modal(`Zápis ${fmt.date(entry.date)}`, editor, {
    actions: [button('Smazat', { kind: 'danger', icon: 'trash', onclick: async () => { if (await trash(`/zdravi/denik/${entry.id}`, 'zápis')) m.close(true); } })],
  });
  m.closed.then(r => { if (r) refresh(); });
}

export async function renderDenik(root, { signal, params }) {
  const all = await api.get('/zdravi/denik', { signal });
  if (signal.aborted) return;
  const entries = all.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (a.at ?? '') < (b.at ?? '') ? 1 : -1));
  const counts = new Map();
  for (const e of entries) for (const s of e.symptoms ?? []) if (!COMMON.includes(s.name)) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
  const extra = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n]) => n);
  const tagCounts = new Map();
  for (const e of entries) for (const t of e.tags ?? []) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
  const tags = [...tagCounts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n]) => n);
  const editor = entryEditor(null, { extra, tags, onSaved: () => { toast('Zapsáno do deníku.', 'good'); refresh(); } });

  const from = addDays(dayKey(), -119);
  const avg = key => {
    const by = {};
    for (const e of entries) if (e.date >= from && Number.isInteger(e[key])) (by[e.date] ??= []).push(e[key]);
    return Object.fromEntries(Object.entries(by).map(([d, v]) => [d, v.reduce((a, b) => a + b, 0) / v.length]));
  };
  const moods = avg('mood'), pains = avg('pain');
  const sub = e => [
    (e.symptoms ?? []).map(s => `${s.name} (${sevLabel(s.severity)})`).join(', ') || null,
    Number.isInteger(e.pain) ? `bolest ${e.pain}/10` : null,
    energyLabel(e.energy) ? `energie: ${energyLabel(e.energy).toLowerCase()}` : null,
    e.tags?.length ? `štítky: ${e.tags.join(', ')}` : null,
    e.note ? (e.note.length > 80 ? `${e.note.slice(0, 80)}…` : e.note) : null,
  ].filter(Boolean).join(' · ') || null;

  mount(root,
    card('Jak se dnes máte?', { icon: 'note' }, editor, h('p.help', 'Stačí jedno klepnutí a Uložit. Zápisy se hodí na přípravu k lékaři.')),
    Object.keys(moods).length >= 3 ? card('Nálada', { icon: 'heart', meta: 'posledních 120 dní' }, heatStrip({ days: moods, from, to: dayKey(), min: 1, max: 5, label: 'Nálada po dnech (1 špatně – 5 výborně)', format: v => moodLabel(Math.round(v)) ?? fmt.num(v, 1) })) : null,
    Object.keys(pains).length >= 3 ? card('Bolest', { icon: 'pulse', meta: 'posledních 120 dní, 0–10' }, heatStrip({ days: pains, from, to: dayKey(), min: 0, max: 10, label: 'Bolest po dnech (0–10)', format: v => fmt.num(v, 1) })) : null,
    card('Zápisy', { icon: 'clock', meta: entries.length ? plural(entries.length, 'zápis', 'zápisy', 'zápisů') : null },
      list(entries.slice(0, 60), e => row({ title: [fmt.date(e.date), moodLabel(e.mood)].filter(Boolean).join(' · '), sub: sub(e), onclick: () => editEntry(e, extra, tags), icon: 'note' }), {
        empty: empty('Deník je prázdný', 'Zapište, jak se cítíte. Z deníku se pak sestaví příznaky od minulé návštěvy pro lékaře.'),
        label: 'Zápisy v deníku',
      }),
      entries.length > 60 ? h('p.help', `Zobrazeno posledních 60 z ${entries.length} zápisů. Starší najdete hledáním.`) : null),
    footer());
  if (params.id === 'novy') requestAnimationFrame(() => editor.focusFirst());
  else if (params.id) {
    const e = entries.find(x => x.id === params.id);
    if (e) editEntry(e, extra, tags);
  }
}
