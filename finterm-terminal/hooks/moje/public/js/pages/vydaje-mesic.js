// Výdaje → Měsíc: příjmy, výdaje, zbylo, míra úspor, kategorie proti mediánu 6 měsíců, největší obchodníci,
// mimořádné výdaje, odhad konce měsíce, limity a rok po měsících. Neúplný měsíc se výslovně označí.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, stat, statRow, notice, empty, list, row, table, button, modal, form, toast, progress, barChart, stackedBars, deferred, badge } from '../core/ui.js';
import { href, refresh, routeExists } from '../core/router.js';
import { categories, catName, coverageText, money, monthPicker, whole } from './vydaje-spolecne.js';

/** Prázdný stav celé stránky: co tu bude a jak začít. */
export function noData(stav) {
  return card(null, {},
    empty('Zatím žádné pohyby', 'Nahrajte výpis z bankovnictví: CSV, GPC (ABO), XML nebo XLSX. Aplikace pozná 13 českých bank sama; u jiného CSV jednou přiřadíte sloupce a příště už se na nic neptá. Výpis zůstane jen ve vašem šifrovaném trezoru.',
      { label: 'Nahrát výpis', href: '#/vydaje/import', icon: 'upload' }),
    stav && !stav.ai ? notice('Bez AI počítače funguje všechno kromě čtení výpisů v PDF a návrhů kategorií pro neznámé obchodníky. Po připojení AI počítače přibudou.', { tone: 'info', action: routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { href: '#/nastaveni/ai', size: 'sm' }) : null }) : null);
}

export async function renderMesic(root, { params, signal, header }) {
  const stav = await api.get('/vydaje/stav', { signal });
  if (!stav.txns) { mount(root, noData(stav)); return; }
  const cats = await categories(signal);
  let m = params.query.get('m');
  if (!m) {
    const probe = await api.get('/vydaje/mesic', { signal });
    m = probe.count || !probe.months.length ? probe.month : probe.months.at(-1);
  }
  const s = await api.get('/vydaje/mesic', { signal, query: { m } });
  if (signal.aborted) return;
  header.sub(fmt.month(m));

  const warnings = [];
  if (!s.count) warnings.push(notice('V tomto měsíci nejsou žádné pohyby.', { tone: 'info' }));
  else if (!s.complete && s.incomplete.length) {
    warnings.push(notice(h('span', 'Součty nejsou úplné. ', s.incomplete.map(coverageText).join('; ')), { tone: 'warn', title: 'Neúplný měsíc:', action: button('Nahrát výpis', { href: '#/vydaje/import', size: 'sm' }) }));
  }
  if (s.pendingFx) warnings.push(notice(`${plural(s.pendingFx, 'pohyb v cizí měně čeká', 'pohyby v cizí měně čekají', 'pohybů v cizí měně čeká')} na kurz ČNB, do součtů zatím nejsou započítané.`, { tone: 'info' }));
  if (s.uncategorized) warnings.push(notice(`${plural(s.uncategorized, 'platba je', 'platby jsou', 'plateb je')} bez kategorie (Nezařazené).`, { tone: 'info', action: button('Zařadit', { href: href('vydaje', 'pohyby', { m, stav: 'nezarazene' }), size: 'sm' }) }));
  if (s.largeTransfers.length) {
    warnings.push(notice(h('span', 'Velké převody na účty, které nejsou mezi vašimi: ', s.largeTransfers.map(x => `${x.counterAccount} (${money(x.amount)})`).join(', '), '. Pokud je to váš účet, přidejte ho mezi vlastní účty, převod se pak nebude počítat jako výdaj.'),
      { tone: 'warn', action: button('Vlastní účty', { href: '#/vydaje/import', size: 'sm' }) }));
  }

  const left = s.left;
  const stats = statRow(
    stat('Příjmy', whole(s.income), s.complete ? null : 'neúplné'),
    stat('Výdaje', whole(s.expenses), s.savings ? `navíc spoření a investice ${money(s.savings)}` : null),
    stat('Zbylo', whole(left), null, { tone: left < 0 ? 'bad' : 'good' }),
    stat('Míra úspor', s.savingsRate === null ? null : fmt.pct(s.savingsRate), s.savingsRate === null ? 'bez příjmů v měsíci' : 'zbylo z příjmů'),
    s.forecast ? stat('Odhad výdajů za měsíc', whole(s.forecast.total), s.forecast.basis ? `pevné platby ${money(s.forecast.recurring)} + obvyklý zbytek ${money(s.forecast.variable ?? 0)}` : 'zatím bez historie, jen pevné platby') : null);

  const catTable = table([
    { key: 'name', label: 'Kategorie', primary: true },
    { key: 'spent', label: 'Utraceno', num: true, render: r => money(r.spent) },
    { key: 'median', label: s.historyMonths ? `Medián ${plural(s.historyMonths, 'měsíce', 'měsíců', 'měsíců')}` : 'Medián', num: true, render: r => (r.median === null ? null : money(r.median)) },
    { key: 'diff', label: 'Rozdíl', num: true, render: r => (r.diff === null ? null : fmt.money(r.diff, 'CZK', { sign: true })) },
  ], s.categories, { href: r => href('vydaje', 'pohyby', { m, kategorie: r.id }), sort: { key: 'spent', dir: 'desc' }, empty: 'Žádné výdaje v tomto měsíci.', caption: 'Výdaje podle kategorií' });
  const chart = s.categories.filter(c => c.spent > 0).length ? barChart({ items: s.categories.filter(c => c.spent > 0).slice(0, 12).map(c => ({ label: c.name, value: c.spent })), unit: 'Kč', format: v => fmt.num(v, 0), horizontal: true, label: 'Výdaje podle kategorií' }) : null;

  const limits = card('Limity', { icon: 'alert', actions: [button('Nastavit limity', { size: 'sm', onclick: () => editLimits(cats, signal) })] },
    s.limits.length ? list(s.limits, l => row({
      title: l.name, sub: `${money(l.spent)} z ${money(l.limit)}`, meta: l.over ? badge('překročeno', 'bad') : l.pct >= 0.9 ? badge('blíží se', 'warn') : fmt.pct(l.pct),
      end: progress(Math.min(1, Math.max(0, l.pct ?? 0)), { label: `Limit ${l.name}` }),
    })) : h('p.help', 'Měsíční limit pro kategorii (např. restaurace 3 000 Kč) se ukáže tady; při 90 % a po překročení dá vědět v Dnes.'));

  mount(root,
    monthPicker(m, s.months),
    ...warnings,
    stats,
    h('div.grid.g2',
      card('Kategorie', { icon: 'filter', meta: s.historyMonths ? `porovnání s mediánem ${plural(s.historyMonths, 'měsíce', 'měsíců', 'měsíců')}` : 'porovnání přibude s dalšími měsíci', flush: true }, catTable),
      card('Výdaje podle kategorií', { icon: 'vydaje' }, chart ?? h('p.help', 'Graf se ukáže, až budou v měsíci výdaje.'))),
    h('div.grid.g2',
      card('Největší obchodníci', { icon: 'receipt' }, list(s.topMerchants, x => row({ title: x.name, sub: plural(x.count, 'platba', 'platby', 'plateb'), meta: money(x.amount) }), { empty: 'Žádné výdaje.' })),
      card('Mimořádné výdaje', { icon: 'alert', meta: 'výrazně nad obvyklou platbou v kategorii' },
        list(s.extraordinary, x => row({ title: x.name ?? 'Platba', sub: `${fmt.date(x.date)} · ${catName(cats, x.category)}`, meta: money(x.amount), href: href('vydaje', 'pohyby', x.id) }), { empty: 'Nic neobvyklého.' }))),
    h('div.grid.g2', limits,
      card('Předplatná a zálohy', { icon: 'clock' }, h('p', s.recurringMonthly ? h('span', 'Pravidelné platby: ', h('b', money(s.recurringMonthly)), ' měsíčně.') : 'Pravidelné platby se ukážou, až budou nahrané výpisy aspoň za 3 měsíce.'),
        button('Předplatná a zálohy', { href: '#/vydaje/predplatne', size: 'sm' }))),
    card(`Rok ${m.slice(0, 4)}`, { icon: 'kalendar' }, deferred(async sig => year(m.slice(0, 4), sig), { signal, label: 'Načítám rok…' })));
}

async function year(y, signal) {
  const r = await api.get('/vydaje/rok', { signal, query: { r: y } });
  const months = r.months.filter(x => x.income || x.expenses);
  if (!months.length) return h('p.help', 'V tomto roce zatím nejsou žádné pohyby.');
  const labels = r.months.map(x => fmt.month(x.month).split(' ')[0].slice(0, 3));
  return h('div.col',
    r.series.length ? stackedBars({ labels, series: r.series.map(x => ({ name: x.name, values: x.values.map(v => (v > 0 ? v : 0)) })), unit: 'Kč', format: v => fmt.num(v, 0), label: `Výdaje po měsících roku ${y}` }) : null,
    table([
      { key: 'month', label: 'Měsíc', primary: true, render: x => fmt.month(x.month), value: x => x.month },
      { key: 'income', label: 'Příjmy', num: true, render: x => money(x.income) },
      { key: 'expenses', label: 'Výdaje', num: true, render: x => money(x.expenses) },
      { key: 'left', label: 'Zbylo', num: true, render: x => money(x.left) },
    ], months, { href: x => href('vydaje', 'mesic', { m: x.month }), sort: false, caption: `Rok ${y} po měsících` }));
}

async function editLimits(cats, signal) {
  const current = await api.get('/vydaje/limity', { signal });
  const spend = cats.filter(c => c.type === 'vydaj');
  const value = Object.fromEntries(spend.map(c => [c.id, current.find(b => b.category === c.id)?.amount ?? null]));
  let m;
  const f = form([
    { type: 'info', text: 'Prázdné pole = bez limitu. Limit platí pro každý měsíc.' },
    ...spend.map(c => ({ name: c.id, label: c.name, type: 'number', min: 1, unit: 'Kč' })),
  ], value, {
    layout: 'grid', submit: 'Uložit limity', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      for (const c of spend) if ((v[c.id] ?? null) !== (value[c.id] ?? null)) await api.put('/vydaje/limity', { category: c.id, amount: v[c.id] ?? null });
      m.close(true);
      toast('Limity jsou uložené.', 'good');
      refresh();
    },
  });
  m = modal('Měsíční limity', f, { size: 'wide' });
}
