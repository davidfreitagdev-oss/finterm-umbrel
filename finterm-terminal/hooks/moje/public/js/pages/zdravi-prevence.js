// Zdraví → Prevence: plán prohlídek a screeningů podle věku a pohlaví (vyhláška a věstník MZd) a očkování.
// „Nevím“ se nepovažuje za problém, jen se nabídne doplnění. Termíny jdou do hlídače s neutrálním textem.
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, button, notice, empty, list, row, table, form, modal, extLink } from '../core/ui.js';
import { refresh } from '../core/router.js';
import { TEXT, statusBadge, footer, trash } from './zdravi-spolecne.js';
import { editProfile } from './zdravi.js';

const SOURCE_TEXT = { rucne: 'zapsáno ručně', pojistovna: 'z přehledu pojišťovny', vysledky: 'z výsledků' };

function ageText(i) {
  if (i.ages) return `ve věku ${i.ages.join(', ')} let`;
  if (i.ageFrom !== null && i.ageTo !== null) return `${i.ageFrom}–${i.ageTo} let`;
  if (i.ageFrom !== null) return `od ${i.ageFrom} let`;
  if (i.ageTo !== null) return `do ${i.ageTo} let`;
  return null;
}

function subText(i) {
  const parts = [];
  if (i.lastDone) parts.push(`naposledy ${fmt.date(i.lastDone)}${i.lastSource ? ` (${SOURCE_TEXT[i.lastSource] ?? ''})` : ''}`);
  else if (i.never) parts.push('zatím nikdy');
  if (i.dueFrom && i.status !== 'netyka') parts.push(`${i.status === 'pozdeji' ? 'nárok od' : 'další od'} ${fmt.date(i.dueFrom)}`);
  if (i.eligibleTo && i.status !== 'pozdeji') parts.push(`nárok do ${fmt.date(i.eligibleTo)}`);
  if (i.reason) parts.push(i.reason);
  return parts.join(' · ') || null;
}

/** Zdroj („V70 § 2; VEST14 bod 3.1“) s odkazy na předpisy z přibalených dat. */
function sourceLinks(text, sources) {
  if (!text) return null;
  const out = [];
  for (const [key, val] of Object.entries(sources ?? {})) {
    if (!new RegExp(`(^|[^A-Z0-9-])${key.replace(/[-]/g, '\\-')}(?![A-Z0-9-])`).test(text)) continue;
    const url = String(val).split(' ')[0];
    const label = /\((.+)\)\s*$/.exec(String(val))?.[1] ?? key;
    out.push(h('li', /^https:\/\//.test(url) ? extLink(`${key}: ${label}`, url) : `${key}: ${val}`));
  }
  return h('div.col', h('p.help', `Zdroj: ${text}`), out.length ? h('ul.plain', out) : null);
}

function preventionForm(i, sources) {
  let m;
  const psa = i.code === 'PROSTATA';
  const f = form([
    { type: 'info', text: [i.condition ? `Podmínka: ${i.condition}.` : null, ageText(i) ? `Věk: ${ageText(i)}.` : null, i.intervalMonths ? `Interval: ${plural(i.intervalMonths, 'měsíc', 'měsíce', 'měsíců')}.` : null].filter(Boolean).join(' ') || 'Bez zvláštní podmínky.' },
    { name: 'lastDone', label: 'Naposledy provedeno', type: 'date', max: dayKey(), help: 'Stačí přibližné datum. Z importu péče od pojišťovny se doplní samo.' },
    { name: 'never', label: 'Ještě nikdy', type: 'check' },
    i.auto ? null : { name: 'confirmed', label: 'Týká se mě (podmínku splňuji)', type: 'check', help: 'Tento program aplikace sama nezapne; termín se počítá až po vašem potvrzení.' },
    psa ? { name: 'result', label: 'Výsledek PSA', type: 'number', unit: 'µg/l', min: 0, help: 'Podle výsledku se určí interval (pod 1,0 = 4 roky, 1,0–2,99 = 2 roky, od 3,0 rozhoduje urolog).' } : null,
    { name: 'nextDate', label: 'Další termín určil lékař', type: 'date', help: 'Má přednost před výpočtem.' },
    { name: 'disabled', label: 'Netýká se mě', type: 'check', help: 'Např. po operaci nebo když vás sleduje specialista. Položka přestane připomínat.' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 1000 },
  ].filter(Boolean), { lastDone: i.lastSource === 'rucne' ? i.lastDone : null, never: i.never, confirmed: i.confirmedBy === 'uzivatel', result: i.result, nextDate: i.nextDate, disabled: i.disabled, note: i.note }, {
    submit: 'Uložit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const body = { lastDone: v.lastDone, never: !!v.never && !v.lastDone, nextDate: v.nextDate, disabled: !!v.disabled, note: v.note };
      if (!i.auto) body.confirmed = !!v.confirmed;
      if (psa) body.result = v.result;
      await api.put(`/zdravi/prevence/${i.code}`, body);
      m.close(true);
    },
    extra: h('div.col', i.pendingChange ? notice(i.pendingChange, { tone: 'info', title: 'Plánovaná změna:' }) : null, i.validFromVerified ? null : h('p.help', 'Začátek platnosti tohoto pravidla není ověřený z primárního zdroje.'), sourceLinks(i.source, sources)),
  });
  m = modal(i.name, f);
  m.closed.then(r => { if (r) refresh(); });
}

const DOSES = [{ value: 'z1', label: '1. dávka základního očkování' }, { value: 'z2', label: '2. dávka' }, { value: 'z3', label: '3. dávka' }, { value: 'p', label: 'Přeočkování' }, { value: '', label: 'Nevím' }];

function vaccineForm(rec, plan) {
  let m;
  const diseases = [...new Set(plan.map(v => v.name))];
  const products = disease => plan.find(v => v.name === disease)?.products ?? [];
  const f = form([
    { name: 'date', label: 'Datum', type: 'date', required: true, max: dayKey() },
    { name: 'disease', label: 'Proti čemu', type: 'select', options: [...diseases, 'Jiné'], required: true },
    { name: 'diseaseOther', label: 'Nemoc', maxLength: 120, when: v => v.disease === 'Jiné', required: true },
    { name: 'product', label: 'Název vakcíny', required: true, maxLength: 120, help: 'Je důležitý: například Encepur a FSME-IMMUN mají jiný interval přeočkování.' },
    { name: 'dose', label: 'Dávka', type: 'select', options: DOSES },
    { name: 'batch', label: 'Šarže', maxLength: 60 },
    { name: 'place', label: 'Kde', maxLength: 200 },
    { name: 'by', label: 'Kdo očkoval', maxLength: 200 },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 1000, full: true },
  ], rec ? { ...rec, disease: diseases.includes(rec.disease) ? rec.disease : 'Jiné', diseaseOther: diseases.includes(rec.disease) ? null : rec.disease, dose: rec.booster ? 'p' : rec.doseNo ? `z${rec.doseNo}` : '' } : { date: dayKey() }, {
    layout: 'grid', submit: rec ? 'Uložit' : 'Zapsat očkování', cancel: 'Zrušit', onCancel: () => m.close(),
    onChange: (v, el) => {
      const p = el.querySelector('[name=product]');
      if (p) p.placeholder = products(v.disease).slice(0, 3).join(', ') || 'název z očkovacího průkazu';
    },
    onSubmit: async v => {
      const body = {
        date: v.date, disease: v.disease === 'Jiné' ? v.diseaseOther : v.disease, product: v.product,
        doseNo: /^z\d$/.test(v.dose ?? '') ? Number(v.dose.slice(1)) : null, booster: v.dose === 'p', batch: v.batch, place: v.place, by: v.by, note: v.note,
      };
      if (rec) await api.put(`/zdravi/ockovani/${rec.id}`, { ...body, rev: rec.rev }); else await api.post('/zdravi/ockovani', body);
      m.close(true);
    },
  });
  m = modal(rec ? 'Upravit očkování' : 'Zapsat očkování', f, {
    size: 'wide',
    actions: rec ? [button('Smazat', { kind: 'danger', icon: 'trash', onclick: async () => { if (await trash(`/zdravi/ockovani/${rec.id}`, 'očkování')) m.close(true); } })] : null,
  });
  m.closed.then(r => { if (r) refresh(); });
}

/** Přehled dalších doporučených očkování; rozbaluje se tlačítkem (dotykový cíl jádra). */
function moreVaccines(info, paid) {
  const box = h('div', { hidden: true, id: 'zdravi-dalsi-ockovani' }, list(info, v => row({ title: v.name, sub: [v.products.slice(0, 3).join(', '), paid(v), v.contribution ? `příspěvek: ${v.contribution}` : null, v.note].filter(Boolean).join(' · ') })));
  const b = button(`Další doporučená očkování (${info.length})`, { size: 'sm', icon: 'down', onclick: () => { box.hidden = !box.hidden; b.setAttribute('aria-expanded', String(!box.hidden)); } });
  b.setAttribute('aria-expanded', 'false');
  b.setAttribute('aria-controls', box.id);
  return h('div.col', h('div.row', b), box);
}

/** Vyšetření, která jsou součástí prohlídky: tři jménem, zbytek počtem. */
function partsText(list) {
  if (!list.length) return null;
  const names = list.map(x => x.name.replace(/\s*\(.*\)$/, ''));
  return `součástí: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` a ${plural(names.length - 3, 'další', 'další', 'dalších')}` : ''}`;
}

const GROUPS = [
  { id: 'now', title: 'K vyřízení', statuses: ['po-terminu', 'blizi-se'], icon: 'clock' },
  { id: 'fill', title: 'Doplňte údaje', statuses: ['nevim', 'potvrdit'], icon: 'edit', help: 'Stačí doplnit, kdy jste byli naposledy, a termín se spočítá.' },
  { id: 'ok', title: 'V termínu', statuses: ['v-terminu'], icon: 'check' },
  { id: 'later', title: 'Později', statuses: ['pozdeji'], icon: 'clock' },
  { id: 'off', title: 'Netýká se', statuses: ['netyka'], icon: 'x' },
];

export async function renderPrevence(root, { signal, params, header }) {
  const [d, doses, p] = await Promise.all([api.get('/zdravi/prevence', { signal }), api.get('/zdravi/ockovani', { signal }), api.get('/zdravi/profil', { signal })]);
  if (signal.aborted) return;
  header.actions(button('Zapsat očkování', { icon: 'syringe', onclick: () => vaccineForm(null, d.vaccines) }));
  const top = d.items.filter(i => !i.mergeWith);
  const parts = d.items.filter(i => i.mergeWith);
  const itemRow = i => row({
    title: i.name, sub: [subText(i), partsText(parts.filter(x => x.mergeWith === i.code))].filter(Boolean).join(' · '),
    meta: statusBadge(i.status), onclick: () => preventionForm(i, d.sources),
  });
  const groups = GROUPS.map(g => ({ ...g, items: top.filter(i => g.statuses.includes(i.status)) })).filter(g => g.items.length);
  const vacc = d.vaccines.filter(v => v.status !== 'info');
  const info = d.vaccines.filter(v => v.status === 'info');
  const paid = v => ({ law: 'hrazeno ze zákona', partial: `hrazeno jen někomu${v.paidCondition ? ` (${v.paidCondition})` : ''}`, no: 'nehrazeno', uncertain: 'úhrada nejistá' }[v.paid] ?? null);
  const vaccCard = card('Očkování', { icon: 'syringe', id: 'ockovani', actions: [button('Zapsat očkování', { kind: 'primary', icon: 'plus', onclick: () => vaccineForm(null, d.vaccines) })] },
    vacc.length ? list(vacc, v => row({ title: v.name, sub: [v.lastDone ? `naposledy ${fmt.date(v.lastDone)}${v.lastProduct ? ` (${v.lastProduct})` : ''}` : null, v.dueFrom ? `další od ${fmt.date(v.dueFrom)}` : null, v.reason].filter(Boolean).join(' · '), meta: statusBadge(v.status), icon: 'syringe' })) : null,
    doses.length ? h('div.col', h('h3', 'Zapsané dávky'), table([
      { key: 'date', label: 'Datum', primary: true, render: r => fmt.date(r.date), value: r => r.date },
      { key: 'disease', label: 'Proti čemu' },
      { key: 'product', label: 'Vakcína' },
      { key: 'dose', label: 'Dávka', render: r => (r.booster ? 'přeočkování' : r.doseNo ? `${r.doseNo}. dávka` : null), sort: false },
      { key: 'batch', label: 'Šarže', hideOnCard: true },
    ], doses, { sort: { key: 'date', dir: 'desc' }, onRow: r => vaccineForm(r, d.vaccines), caption: 'Zapsané dávky očkování' }))
      : empty('Zatím žádné očkování', 'Opište očkování z očkovacího průkazu nebo z EZKarty. Podle data a vakcíny se spočítá přeočkování.', { label: 'Zapsat očkování', icon: 'plus', onclick: () => vaccineForm(null, d.vaccines) }),
    info.length ? moreVaccines(info, paid) : null,
    h('p.help', TEXT.vaccines));

  mount(root,
    d.needsProfile ? notice('Plán se počítá z data narození a pohlaví. Doplňte je v profilu.', { tone: 'warn', action: button('Doplnit profil', { size: 'sm', onclick: () => editProfile(p) }) }) : null,
    d.stale ? notice(`Pravidla jsou platná k ${fmt.date(d.rulesVersion)} a mohou být zastaralá. Ověřte termíny u lékaře.`, { tone: 'warn' }) : null,
    groups.length ? groups.map(g => card(g.title, { icon: g.icon, meta: plural(g.items.length, 'položka', 'položky', 'položek') }, g.help ? h('p.help', g.help) : null, list(g.items, itemRow)))
      : card('Prevence', { icon: 'shield' }, empty('Plán zatím není', 'Doplňte v profilu datum narození a pohlaví.', { label: 'Doplnit profil', onclick: () => editProfile(p) })),
    vaccCard,
    h('p.help', `${TEXT.prevention} Pravidla platná k ${fmt.date(d.rulesVersion)}. Klikněte na položku a zapište, kdy jste byli naposledy.`),
    h('p.help', 'Položka „Doplňte údaje“ není chyba: aplikace jen neví, kdy jste byli naposledy.'),
    footer());
  if (params.id === 'ockovani') vaccCard.scrollIntoView?.({ block: 'start' });
  else if (params.id && top.find(i => i.code === params.id)) preventionForm(top.find(i => i.code === params.id), d.sources);
}

