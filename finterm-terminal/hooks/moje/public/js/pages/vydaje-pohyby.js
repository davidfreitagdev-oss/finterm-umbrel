// Výdaje → Pohyby: filtr podle měsíce, účtu, kategorie a stavu, hledání, detail pohybu se změnou kategorie
// („použít na všechny platby obchodníka“) a návrhy převodů mezi vlastními účty.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, table, button, notice, empty, kv, form, toast, chips, searchField, list, row, errorText } from '../core/ui.js';
import { href, go, refresh } from '../core/router.js';
import { categories, catOptions, money, txnAmount, txnBadges, txnTitle } from './vydaje-spolecne.js';
import { noData } from './vydaje-mesic.js';

const STATES = [{ id: '', label: 'Vše' }, { id: 'nezarazene', label: 'Nezařazené' }, { id: 'ai', label: 'Návrh AI' }, { id: 'overit', label: 'K ověření' }, { id: 'bez-kurzu', label: 'Bez kurzu' }, { id: 'prevody', label: 'Převody?' }];

export async function renderPohyby(root, { params, signal, header }) {
  if (params.id) { await detail(root, params.id, { signal, header, query: params.query }); return; }
  const stav = await api.get('/vydaje/stav', { signal });
  if (!stav.txns) { mount(root, noData(stav)); return; }
  const q = params.query, filters = { m: q.get('m') ?? '', ucet: q.get('ucet') ?? '', kategorie: q.get('kategorie') ?? '', stav: q.get('stav') ?? '' };
  const [cats, accounts, months] = await Promise.all([categories(signal), api.get('/vydaje/ucty-vlastni', { signal }), api.get('/vydaje/mesic', { signal }).then(x => x.months)]);
  const data = await api.get('/vydaje/pohyby', { signal, query: filters });
  if (signal.aborted) return;
  const set = patch => go(href('vydaje', 'pohyby', { ...filters, ...patch }), { replace: true });
  const select = (label, key, options) => h('label.field-lr', h('span.sr', label), h('select.in', { 'aria-label': label, onchange: e => set({ [key]: e.target.value }) },
    options.map(o => h('option', { value: o.value, selected: o.value === filters[key] }, o.label))));
  const toolbar = h('div.toolbar',
    select('Měsíc', 'm', [{ value: '', label: 'Všechny měsíce' }, ...[...months].reverse().map(m => ({ value: m, label: fmt.month(m) }))]),
    accounts.length > 1 ? select('Účet', 'ucet', [{ value: '', label: 'Všechny účty' }, ...accounts.map(a => ({ value: a.id, label: a.name }))]) : null,
    select('Kategorie', 'kategorie', [{ value: '', label: 'Všechny kategorie' }, ...catOptions(cats)]));
  const stateChips = chips(STATES.map(s => ({ id: s.id || 'vse', label: s.label })), [filters.stav || 'vse'], ids => set({ stav: ids[0] === 'vse' ? '' : ids[0] ?? '' }), { multiple: false, label: 'Stav pohybu' });

  if (filters.stav === 'prevody') {
    mount(root, toolbar, stateChips, pairsCard(data.pairs ?? []));
    return;
  }
  const cols = [
    { key: 'title', label: 'Obchodník nebo protistrana', primary: true, value: t => txnTitle(t), render: t => txnTitle(t) },
    { key: 'date', label: 'Datum', render: t => fmt.date(t.date) },
    { key: 'category', label: 'Kategorie', value: t => t.categoryName, render: t => txnBadges(t, cats) },
    accounts.length > 1 ? { key: 'accountName', label: 'Účet', hideOnCard: true } : null,
    { key: 'amount', label: 'Částka', num: true, value: t => t.czk ?? t.amount, render: t => txnAmount(t) },
  ].filter(Boolean);
  const emptyText = filters.stav === 'nezarazene' ? 'Všechny platby mají kategorii.' : 'Pro tento výběr tu nejsou žádné pohyby.';
  const tbl = table(cols, data.items, { href: t => href('vydaje', 'pohyby', t.id, filters), sort: { key: 'date', dir: 'desc' }, limit: 100, empty: emptyText, caption: 'Pohyby' });
  const search = searchField({
    placeholder: 'Hledat v názvu, zprávě nebo VS', label: 'Hledat v pohybech',
    onInput: text => { const s = text.trim().toLowerCase(); tbl.update(s ? data.items.filter(t => [t.merchant, t.counterName, t.message, t.note, t.vs].some(v => String(v ?? '').toLowerCase().includes(s))) : data.items); },
  });
  const sum = data.items.filter(t => !t.excluded && t.czk !== null).reduce((a, t) => a + Math.round(t.czk * 100), 0) / 100;
  mount(root, toolbar, stateChips,
    card(null, { flush: true, meta: `${plural(data.total, 'pohyb', 'pohyby', 'pohybů')}, součet ${money(sum)}`, actions: [search] }, tbl),
    data.total > data.items.length ? notice(`Zobrazeno ${data.items.length} z ${data.total} pohybů. Zužte výběr měsícem nebo účtem.`, { tone: 'info' }) : null);
}

function pairsCard(pairs) {
  return card('Převody mezi vlastními účty?', { icon: 'refresh', meta: 'dvě platby se stejnou částkou na různých účtech do 3 dnů' },
    pairs.length ? list(pairs, p => row({
      title: `${txnTitle(p.out)} → ${p.in.accountName ?? 'jiný účet'}`, sub: `${fmt.date(p.out.date)} z účtu ${p.out.accountName ?? '?'}, ${fmt.date(p.in.date)} na účet ${p.in.accountName ?? '?'}`, meta: money(Math.abs(p.out.amount), p.out.currency),
      end: h('span.row',
        button('Je to převod', { size: 'sm', kind: 'primary', onclick: async () => { await api.post('/vydaje/prevody', { out: p.out.id, in: p.in.id, accept: true }); toast('Uloženo jako převod. Příště se pozná sám.', 'good'); refresh(); } }),
        button('Není', { size: 'sm', onclick: async () => { await api.post('/vydaje/prevody', { out: p.out.id, in: p.in.id, accept: false }); refresh(); } })),
    })) : empty('Žádné návrhy', 'Když se peníze přesunou mezi vašimi účty (např. dobití Revolutu kartou), návrh se objeví tady. Potvrzený převod se nepočítá do výdajů ani příjmů.'));
}

async function detail(root, id, { signal, header, query }) {
  const [t, cats] = await Promise.all([api.get(`/vydaje/pohyby/${encodeURIComponent(id)}`, { signal }), categories(signal)]);
  if (signal.aborted) return;
  header.title(txnTitle(t));
  header.sub(fmt.date(t.date));
  const back = button('Zpět na pohyby', { icon: 'left', href: href('vydaje', 'pohyby', [...query].length ? Object.fromEntries(query) : { m: t.date.slice(0, 7) }) });
  const name = t.merchant || t.counterName;
  const f = form([
    { name: 'category', label: 'Kategorie', type: 'select', options: catOptions(cats), required: true },
    name || t.counterAccount ? { name: 'applyToSimilar', label: `Použít pro všechny platby: ${name ?? t.counterAccount}`, type: 'check', help: t.similar ? `Změní i ${plural(t.similar, 'další platbu', 'další platby', 'dalších plateb')} a zapamatuje se jako pravidlo (kromě ručně zařazených).` : 'Zapamatuje se jako pravidlo pro příští výpisy.' } : null,
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 1000, full: true },
    { name: 'excluded', label: 'Nezapočítávat do přehledu', type: 'check', help: 'Například platba, kterou vám někdo vrátí celou.' },
  ].filter(Boolean), { category: t.category, note: t.note, excluded: !!t.excluded, applyToSimilar: false }, {
    submit: 'Uložit', onSubmit: async v => {
      const body = { rev: t.rev, note: v.note, excluded: v.excluded };
      if (v.category !== t.category || v.applyToSimilar) Object.assign(body, { category: v.category, applyToSimilar: !!v.applyToSimilar });
      const r = await api.post(`/vydaje/pohyby/${encodeURIComponent(t.id)}`, body);
      f.markSaved();
      toast(r.applied ? `Uloženo, změněno i ${plural(r.applied, 'další platba', 'další platby', 'dalších plateb')}.` : 'Uloženo.', 'good');
      refresh();
    },
  });
  const confirmAi = t.by === 'ai' || t.unsure ? button('Kategorie je správně', { size: 'sm', onclick: async () => {
    try { await api.post(`/vydaje/pohyby/${encodeURIComponent(t.id)}`, { rev: t.rev, category: t.category }); toast('Kategorie potvrzená.', 'good'); refresh(); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
  } }) : null;
  const rate = t.currency !== 'CZK' ? (t.czk === null ? 'čeká na kurz ČNB' : `${money(t.czk)} (${t.rateSource === 'cnb' ? `kurz ČNB ${fmt.num(t.rate, 3)} ze dne ${fmt.date(t.rateDate)}` : 'kurz z výpisu'})`) : null;
  mount(root,
    h('div.toolbar', back),
    h('div.grid.g2',
      card('Pohyb', { icon: 'vydaje', meta: txnBadges(t, cats) },
        kv([
          ['Částka', txnAmount(t)], ['V Kč', rate], ['Původní částka', t.origAmount === null ? null : money(t.origAmount, t.origCurrency)],
          ['Den platby', fmt.date(t.date)], ['Zaúčtováno', fmt.date(t.booked)], ['Účet', t.accountName],
          ['Obchodník', t.merchant], ['Město', t.city], ['Protistrana', t.counterName], ['Protiúčet', t.counterAccount],
          ['VS', t.vs], ['KS', t.ks], ['SS', t.ss], ['Zpráva', t.message], ['Typ u banky', t.type],
        ].filter(([, v]) => v !== null && v !== undefined)),
        t.possibleDup ? notice('Tento pohyb vypadá jako pohyb z jiného výpisu téhož účtu. Pokud jde o stejnou platbu, zaškrtněte „Nezapočítávat do přehledu“.', { tone: 'warn' }) : null,
        t.bill ? notice(h('span', 'Zaplacený účet: ', h('a', { href: href('vydaje', 'ucty', t.bill.id) }, t.bill.vendor)), { tone: 'good' }) : null),
      card('Zařazení', { icon: 'tag', actions: [confirmAi].filter(Boolean) }, t.by === 'ai' ? notice('Kategorii navrhl AI počítač jen podle názvu obchodníka. Potvrďte ji, nebo vyberte jinou.', { tone: 'ai' }) : null, f)));
}
