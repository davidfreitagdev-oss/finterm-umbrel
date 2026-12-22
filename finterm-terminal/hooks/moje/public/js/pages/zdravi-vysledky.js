// Zdraví → Výsledky: laboratorní hodnoty podle vyšetření, graf jen ze stejné (převedené) jednotky a meze ze zprávy.
// Orientační meze z přibalených dat se ukazují jen s označením; nic se nehodnotí.
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, button, notice, empty, table, form, modal, lineChart, spark, badge } from '../core/ui.js';
import { refresh, href } from '../core/router.js';
import { TEXT, labValue, limitsText, labBadges, footer, trash, disclaimer } from './zdravi-spolecne.js';

let analytes = null;
async function loadAnalytes(signal) {
  analytes ??= (await api.get('/zdravi/analyty', { signal })).items;
  return analytes;
}

// Pole hodnoty se nesmí jmenovat „value“: form() z jádra zapisuje do formuláře metodu value() a pojmenovaný prvek
// <input name="value"> by zápis zablokoval (TypeError), formulář by se vůbec neotevřel.
function labForm(rec, list, { name } = {}) {
  let m;
  // Mez ve formuláři je text; když ho uživatel nezmění, odejdou původní čísla (jinak by se mez přepočítala z textu).
  const refShown = rec ? limitsText(rec) : null;
  const options = [...list].sort((a, b) => a.name.localeCompare(b.name, 'cs')).map(a => ({ value: a.code, label: `${a.name} (${a.unit})` }));
  const known = rec ? list.find(a => a.code === rec.code) : list.find(a => a.name === name);
  const f = form([
    { name: 'date', label: 'Datum odběru', type: 'date', required: true },
    { name: 'analyte', label: 'Vyšetření', type: 'select', options, placeholder: 'jiné – napíšu název' },
    { name: 'name', label: 'Název vyšetření', maxLength: 200, when: v => !v.analyte, required: true },
    { name: 'hodnota', label: 'Hodnota', maxLength: 200, required: true, inputmode: 'decimal', help: 'Číslo opište, jak je na zprávě (6,1). Jde i „<0,5“ nebo „neg.“.' },
    { name: 'unit', label: 'Jednotka', maxLength: 40, placeholder: known?.unit ?? 'např. mmol/l' },
    { name: 'refText', label: 'Referenční meze ze zprávy', maxLength: 120, placeholder: 'např. 3,9–5,6', help: 'Opište mez vytištěnou u výsledku. Když chybí, nechte prázdné.' },
    { name: 'flag', label: 'Příznak ze zprávy', maxLength: 20, placeholder: 'např. H, L, *' },
    { name: 'lab', label: 'Laboratoř', maxLength: 200 },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 1000, full: true },
  ], {
    date: dayKey(), ...(rec ?? {}), analyte: known?.code ?? '', name: rec && !known ? rec.name : null,
    hodnota: rec ? (rec.value !== null && rec.value !== undefined ? String(rec.value).replace('.', ',') : rec.valueText) : null,
    refText: refShown,
  }, {
    layout: 'grid', submit: rec ? 'Uložit' : 'Přidat výsledek', cancel: 'Zrušit', onCancel: () => m.close(),
    onChange: (v, el) => {
      const a = list.find(x => x.code === v.analyte);
      const u = el.querySelector('[name=unit]');
      if (u) u.placeholder = a ? `${a.unit}${a.units.length > 1 ? ` (nebo ${a.units.slice(1, 4).join(', ')})` : ''}` : 'např. mmol/l';
    },
    onSubmit: async v => {
      const a = list.find(x => x.code === v.analyte);
      const raw = String(v.hodnota ?? '').trim();
      const keepLimits = !!rec && (v.refText ?? null) === (refShown ?? null);
      const body = {
        date: v.date, name: a ? a.name : v.name, unit: v.unit ?? a?.unit ?? null, value: null, valueText: raw,
        lo: keepLimits ? rec.lo ?? null : null, hi: keepLimits ? rec.hi ?? null : null, refText: keepLimits ? rec.refText ?? null : v.refText, flag: v.flag, lab: v.lab, note: v.note,
      };
      if (rec) await api.put(`/zdravi/nalezy/${rec.id}`, { ...body, rev: rec.rev }); else await api.post('/zdravi/nalezy', body);
      m.close(true);
    },
  });
  m = modal(rec ? 'Upravit výsledek' : 'Nový výsledek', f, {
    size: 'wide',
    actions: rec ? [button('Smazat', { kind: 'danger', icon: 'trash', onclick: async () => { if (await trash(`/zdravi/nalezy/${rec.id}`, 'výsledek')) m.close(true); } })] : null,
  });
  m.closed.then(r => { if (r) refresh(); });
}

async function renderDetail(root, { signal, header, key }) {
  const [d, list] = await Promise.all([api.get(`/zdravi/vysledky/${encodeURIComponent(key)}`, { signal }), loadAnalytes(signal)]);
  if (signal.aborted) return;
  header.title(d.name);
  header.sub(d.analyte?.panel ? `${d.analyte.panel} · ${plural(d.rows.length, 'výsledek', 'výsledky', 'výsledků')}` : plural(d.rows.length, 'výsledek', 'výsledky', 'výsledků'));
  header.actions(button('Všechny výsledky', { icon: 'left', href: href('zdravi', 'vysledky') }), button('Přidat hodnotu', { kind: 'primary', icon: 'plus', onclick: () => labForm(null, list, { name: d.name }) }));
  const digits = d.analyte?.decimals ?? undefined;
  const c = d.chart;
  const ref = c.ref ? { lo: c.ref.lo ?? undefined, hi: c.ref.hi ?? undefined, loLabel: c.ref.kind === 'orientacni' ? 'orientační dolní mez' : 'dolní mez ze zprávy', hiLabel: c.ref.kind === 'orientacni' ? 'orientační horní mez' : 'horní mez ze zprávy' } : undefined;
  mount(root,
    card('Vývoj', { icon: 'lab', meta: c.unit ? `v jednotce ${c.unit}` : null },
      c.points.length >= 2
        ? lineChart({ series: [{ name: d.name, points: c.points }], ref, unit: c.unit ?? '', label: `${d.name} v čase`, height: 240, format: v => fmt.num(v, digits) })
        : h('p.muted', c.points.length ? 'Graf se ukáže od dvou hodnot.' : 'Hodnoty nejsou číselné, graf nejde nakreslit.'),
      c.converted ? h('p.help', `Starší hodnoty v jiných jednotkách jsou pro graf převedené na ${c.unit}. V tabulce je vždy i původní zápis.`) : null,
      c.excluded ? h('p.help', `Do grafu nejde ${plural(c.excluded, 'hodnota', 'hodnoty', 'hodnot')} v jednotce, kterou neumím převést.`) : null,
      c.ref?.kind === 'zprava' ? h('p.help', `Pásmo = meze ze zprávy z ${fmt.date(c.ref.date)}. ${TEXT.limits}`) : null,
      c.ref?.kind === 'orientacni' ? notice(`${TEXT.orient} Pásmo v grafu je orientační.`, { tone: 'info' }) : null,
      !c.ref ? h('p.help', 'Na zprávách mez není uvedená, proto v grafu chybí.') : null,
      disclaimer()),
    card('Všechny hodnoty', { icon: 'clock', flush: true },
      table([
        { key: 'date', label: 'Datum', primary: true, render: r => fmt.date(r.date) },
        { key: 'value', label: 'Hodnota', render: r => labValue(r), value: r => r.value },
        { key: 'converted', label: 'Převedeno', render: r => (r.converted ? `${fmt.num(r.converted.value, digits)} ${r.converted.unit}` : null), sort: false, hideOnCard: !d.rows.some(r => r.converted) },
        { key: 'ref', label: 'Meze ze zprávy', render: r => limitsText(r), sort: false },
        { key: 'state', label: 'Stav', render: r => h('span', labBadges(r), r.implausible ? badge('zkontrolujte čárku', 'info') : null), sort: false },
        { key: 'lab', label: 'Laboratoř', hideOnCard: true },
      ], d.rows, { sort: false, onRow: r => labForm(r, list), caption: `Hodnoty ${d.name}` })),
    d.loincNotice ? h('p.help', d.loincNotice) : null,
    footer());
}

export async function renderVysledky(root, ctx) {
  const { signal, params, header } = ctx;
  if (params.id) return renderDetail(root, { signal, header, key: params.id });
  const [d, list] = await Promise.all([api.get('/zdravi/vysledky', { signal }), loadAnalytes(signal)]);
  if (signal.aborted) return;
  header.actions(button('Přidat výsledek', { kind: 'primary', icon: 'plus', onclick: () => labForm(null, list) }));
  const out = d.items.filter(i => i.last.out === true);
  mount(root,
    out.length ? notice(`Podle mezí ze zprávy je mimo mez poslední hodnota: ${out.map(i => i.name).join(', ')}.`, { tone: 'info', title: 'Mimo mez:' }) : null,
    card('Vyšetření', { icon: 'lab', meta: d.items.length ? plural(d.items.length, 'vyšetření', 'vyšetření', 'vyšetření') : null },
      table([
        { key: 'name', label: 'Vyšetření', primary: true },
        { key: 'value', label: 'Poslední hodnota', render: i => labValue(i.last), value: i => i.last.value },
        { key: 'date', label: 'Datum', render: i => fmt.date(i.last.date), value: i => i.last.date },
        { key: 'ref', label: 'Meze ze zprávy', render: i => limitsText(i.last), sort: false },
        { key: 'state', label: 'Stav', render: i => h('span', labBadges(i.last)), value: i => (i.last.out ? 1 : 0) },
        { key: 'trend', label: 'Vývoj', render: i => (i.spark.length >= 2 ? spark(i.spark, { label: `${i.name}: ${plural(i.spark.length, 'hodnota', 'hodnoty', 'hodnot')}` }) : `${plural(i.count, 'hodnota', 'hodnoty', 'hodnot')}`), sort: false, hideOnCard: true },
      ], d.items, {
        sort: { key: 'date', dir: 'desc' }, href: i => href('zdravi', 'vysledky', i.key), caption: 'Laboratorní výsledky', limit: 50,
        empty: empty('Zatím žádné výsledky', 'Přidejte výsledek ručně, nebo nahrajte zprávu z laboratoře do Dokumentů: s připojeným AI počítačem se hodnoty přečtou samy a vy je jen potvrdíte.', { label: 'Přidat výsledek', icon: 'plus', onclick: () => labForm(null, list) }),
      }),
      disclaimer(), h('p.help', TEXT.limits)),
    footer());
  if (params.query.get('novy')) labForm(null, list);
}

