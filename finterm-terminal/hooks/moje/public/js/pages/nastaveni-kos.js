// Nastavení → Koš: smazané záznamy ze stránek, které vlastní koš nemají (úkoly, termíny, poznámky, účty, události, cesty,
// zdraví, měření, dotazy), s obnovením a trvalým smazáním. Dokumenty, Datová schránka a Majetek mají koš u sebe, sem vedou jen odkazy.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, list, row, button, notice, empty, ask, toast } from '../core/ui.js';
import { href, moduleState, refresh, routeExists } from '../core/router.js';
import { refreshBadges } from '../core/shell.js';
import { registerSettings } from './nastaveni.js';

const short = t => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > 120 ? `${s.slice(0, 119)}…` : s; };
const MEASURES = { vaha: 'Váha', tlak: 'Krevní tlak', cukr: 'Glukóza', teplota: 'Teplota' };
const measure = m => (m.kind === 'tlak' ? `${fmt.num(m.value)}/${fmt.num(m.value2)}` : fmt.num(m.value));

// modul na serveru, cesta kolekce (GET ?smazane=1, POST /:id/obnovit, DELETE /:id/natrvalo), název skupiny a popis záznamu
const SOURCES = [
  { module: 'ukoly', path: '/tasks', label: 'Úkoly', icon: 'ukoly', title: r => r.title, sub: r => (r.due ? `termín ${fmt.date(r.due)}` : null) },
  { module: 'ukoly', path: '/terminy', label: 'Termíny', icon: 'clock', title: r => r.title, sub: r => fmt.date(r.date) },
  { module: 'poznamky', path: '/poznamky', label: 'Poznámky', icon: 'note', title: r => short(r.text || r.transcript) || 'Hlasová poznámka', sub: r => `z ${fmt.date(r.createdAt)}` },
  { module: 'ucty', path: '/ucty', label: 'Účty k úhradě', icon: 'receipt', title: r => r.vendor, sub: r => [r.amount === null ? null : fmt.money(r.amount, r.currency), r.due ? `splatnost ${fmt.date(r.due)}` : null].filter(Boolean).join(' · ') },
  // jen události místních kalendářů; ty z Googlu a iCal se mažou a vracejí u zdroje
  { module: 'kalendar', path: '/kalendar/udalosti', label: 'Kalendář', icon: 'kalendar', title: r => r.title || 'Událost bez názvu', sub: r => [`${fmt.date(r.day)}${r.time ? ` ${r.time.replace(/^0(\d)/, '$1')}` : ''}`, r.endDay > r.day ? `do ${fmt.date(r.endDay)}` : null, r.calendar].filter(Boolean).join(' · ') },
  { module: 'cesty', path: '/cesty', label: 'Cesty', icon: 'cesty', title: r => r.title, sub: r => (r.from ? fmt.date(r.from) : null) },
  { module: 'cesty', path: '/cesty-polozky', label: 'Položky cest', icon: 'cesty', title: r => r.title, sub: r => (r.start?.local ? fmt.date(r.start.local.slice(0, 10)) : null) },
  { module: 'zdravi', path: '/zdravi/udalosti', label: 'Zdraví: události', icon: 'doctor', title: r => r.title, sub: r => fmt.date(r.date) },
  { module: 'zdravi', path: '/zdravi/leky', label: 'Zdraví: léky', icon: 'pill', title: r => r.name, sub: r => r.dose ?? null },
  { module: 'zdravi', path: '/zdravi/lekarnicka', label: 'Zdraví: lékárnička', icon: 'pill', title: r => r.name, sub: r => (r.expires ? `expirace ${fmt.date(r.expires)}` : null) },
  { module: 'zdravi', path: '/zdravi/nalezy', label: 'Zdraví: výsledky', icon: 'lab', title: r => r.name, sub: r => [fmt.date(r.date), typeof r.value === 'number' ? `${fmt.num(r.value)}${r.unit ? ` ${r.unit}` : ''}` : r.valueText].filter(Boolean).join(' · ') },
  { module: 'zdravi', path: '/zdravi/ockovani', label: 'Zdraví: očkování', icon: 'shield', title: r => r.disease, sub: r => [r.product, fmt.date(r.date)].filter(Boolean).join(' · ') },
  { module: 'zdravi', path: '/zdravi/denik', label: 'Zdraví: deník', icon: 'heart', title: r => `Zápis z ${fmt.date(r.date)}`, sub: r => short(r.note) || null },
  { module: 'zdravi', path: '/zdravi/k-lekari', label: 'Zdraví: k lékaři', icon: 'doctor', title: r => short(r.reason), sub: r => [r.doctor, r.date ? fmt.date(r.date) : null].filter(Boolean).join(' · ') },
  { module: 'zarizeni', path: '/zarizeni/mereni', label: 'Ruční měření', icon: 'pulse', title: r => `${MEASURES[r.kind] ?? 'Měření'} ${measure(r)}`, sub: r => fmt.dateTime(r.at) },
  { module: 'zeptat', path: '/zeptat', label: 'Dotazy', icon: 'zeptat', title: r => short(r.q), sub: r => fmt.date(r.at) },
];

function binCard(src, items) {
  const end = r => h('div.row',
    button('Obnovit', { size: 'sm', onclick: async () => { await api.post(`${src.path}/${encodeURIComponent(r.id)}/obnovit`); toast('Záznam je zpátky.', 'good'); refreshBadges(); refresh(); } }),
    button('Smazat natrvalo', { size: 'sm', kind: 'danger', onclick: async () => {
      if (!(await ask('Smazat záznam natrvalo?', 'Záznam zmizí a nepůjde obnovit.', { ok: 'Smazat natrvalo', danger: true }))) return;
      await api.del(`${src.path}/${encodeURIComponent(r.id)}/natrvalo`);
      toast('Záznam je smazaný natrvalo.', 'info');
      refresh();
    } }));
  // dotazy vrací server ve zkráceném tvaru bez času smazání
  return card(src.label, { icon: src.icon, meta: plural(items.length, 'záznam', 'záznamy', 'záznamů') },
    list(items, r => h('div.bin-row', row({ title: src.title(r), sub: [src.sub(r), r.deletedAt ? `smazáno ${fmt.date(r.deletedAt)}` : null].filter(Boolean).join(' · '), icon: src.icon, end: end(r) })), { label: `Smazané: ${src.label}` }));
}

async function render(root, { signal }) {
  const sources = SOURCES.filter(s => moduleState(s.module) === 'ok');
  // jedna nedostupná část nesmí schovat zbytek koše
  const got = await Promise.all(sources.map(async s => {
    try { const r = await api.get(s.path, { signal, query: { smazane: 1 } }); return { s, items: Array.isArray(r) ? r : r.items }; } catch (e) { if (isQuiet(e)) throw e; return { s, items: null }; }
  }));
  if (signal.aborted) return;
  const failed = got.filter(x => !x.items).map(x => x.s.label), full = got.filter(x => x.items?.length);
  const own = [['dokumenty', () => href('dokumenty', 'vse', { kos: 1 }), 'Dokumenty'], ['datovka', () => href('datovka', 'kos'), 'Datová schránka'], ['majetek', () => href('majetek', 'kos'), 'Majetek']]
    .filter(([id]) => routeExists(id) && moduleState(id) === 'ok');
  mount(root,
    notice('Smazané záznamy tu zůstávají 30 dní, pak se smažou natrvalo. Smazání natrvalo hned chce potvrzení heslem.', { icon: 'trash' }),
    failed.length ? notice(`Koš se nepodařilo načíst: ${failed.join(', ')}.`, { tone: 'warn', action: button('Zkusit znovu', { size: 'sm', onclick: () => refresh() }) }) : null,
    full.length ? full.map(x => binCard(x.s, x.items)) : failed.length ? null : card(null, {}, empty('Koš je prázdný', 'Smazané úkoly, termíny, poznámky, účty, události kalendáře, cesty, zdravotní záznamy, měření a dotazy se objeví tady.')),
    own.length ? card('Vlastní koš mají', { icon: 'info' },
      h('div.row', own.map(([, link, label]) => button(label, { size: 'sm', href: link() })))) : null);
}

registerSettings({ id: 'kos', label: 'Koš', icon: 'trash', description: 'Obnovení smazaných záznamů, 30 dní zpět', render });
