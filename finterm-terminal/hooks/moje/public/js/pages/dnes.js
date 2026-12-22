// Dnes: co hoří, co je dnes a co brzy. Položky dodávají moduly na serveru (ctx.today), stránka je jen třídí a ukazuje.
import { h, mount } from '../core/dom.js';
import { fmt, dayKey, plural } from '../core/fmt.js';
import { icon } from '../core/icons.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, notice, empty, toast, ask, sr, errorText } from '../core/ui.js';
import { registerPage, quickActions, go, getPage, routeExists, parse, pageAvailable, moduleState } from '../core/router.js';
import { workerStatus, onWorker, aiState, refreshBadges } from '../core/shell.js';
import { keyPending, KEY_PENDING_TEXT } from '../core/lock.js';

const PER_SOURCE = 3;
const REFRESH_MS = 5 * 60_000;
const GROUPS = [
  { urgency: 3, title: 'Vyžaduje pozornost', tone: 'bad' },
  { urgency: 2, title: 'Dnes', tone: 'warn' },
  { urgency: 1, title: 'Brzy', tone: 'info' },
  { urgency: 0, title: 'Pro přehled', tone: 'neutral' },
];
// druh položky → ikona a název zdroje pro souhrn „a další 3“
const KINDS = {
  schuzka: ['kalendar', 'Kalendář'], udalost: ['kalendar', 'Kalendář'], termin: ['clock', 'Termíny'], ukol: ['ukoly', 'Úkoly'], posta: ['posta', 'Pošta'], mail: ['posta', 'Pošta'],
  ucet: ['receipt', 'Účty'], platba: ['receipt', 'Účty'], lek: ['pill', 'Léky'], zdravi: ['zdravi', 'Zdraví'], zarizeni: ['pulse', 'Zařízení'], navrh: ['cpu', 'Návrhy k potvrzení'],
  dokument: ['dokumenty', 'Dokumenty'], cesta: ['cesty', 'Cesty'], majetek: ['majetek', 'Majetek'], varovani: ['alert', 'Upozornění'], pripojeni: ['link', 'Připojení'], datovka: ['dokumenty', 'Datová schránka'],
  prehled: ['prehledy', 'Přehledy'], domacnost: ['domacnost', 'Domácnost'],
};
const kindOf = k => KINDS[k] ?? ['dnes', 'Ostatní'];

export function greeting(now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('cs-CZ', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Prague' }).format(now));
  return hour >= 4 && hour < 9 ? 'Dobré ráno' : hour < 12 && hour >= 9 ? 'Dobrý den' : hour >= 12 && hour < 18 ? 'Dobré odpoledne' : 'Dobrý večer';
}

/** Kdy: čas u dnešních schůzek, jinak relativní den. */
function when(it) {
  if (it.at) return dayKey(it.at) === dayKey() ? fmt.time(it.at) : `${fmt.rel(it.at)}, ${fmt.time(it.at)}`;
  if (it.date) return fmt.rel(it.date);
  return null;
}

async function runAction(it, a, reload, li) {
  if (a.confirm && !(await ask(a.label, a.confirm, { ok: a.label }))) return;
  if (a.href) { go(a.href); return; }
  const method = (a.method ?? 'POST').toUpperCase();
  const fn = { POST: api.post, PUT: api.put, PATCH: api.patch, DELETE: api.del }[method];
  if (!fn || typeof a.path !== 'string') throw new Error('dnes: akce bez cesty');
  await (method === 'DELETE' ? fn(a.path) : fn(a.path, a.body ?? {}));
  toast(a.done ?? 'Hotovo.', 'good');
  // po překreslení dostane fokus položka, která byla za touto (nebo před ní), jinak nadpis skupiny
  const near = [li?.nextElementSibling, li?.previousElementSibling].map(x => x?.dataset.id).filter(Boolean);
  reload({ focus: { ids: near, group: li?.closest('.dn-group')?.dataset.urgency } });
  refreshBadges();
}

/** První prvek položky, který jde zaměřit (odkaz, nebo samotný řádek). */
function focusItem(li) {
  const target = li.querySelector('a.dn-a, .dn-act button') ?? li.querySelector('.dn-a');
  if (!target.matches('a,button')) target.tabIndex = -1;
  target.focus();
}

function itemEl(it, reload) {
  const [ic, source] = kindOf(it.kind);
  const time = when(it);
  // čtečka přečte celý viditelný obsah (název, podrobnost, čas) a k tomu zdroj
  const main = [h('span.dn-i', icon(ic)), h('span.dn-m', h('span.dn-t', it.title), it.sub ? h('span.dn-s', it.sub) : null), time ? h('span.dn-w', time) : null, sr(` (${source})`)];
  const link = it.link && getPage(it.link.replace(/^#\//, '').split(/[/?]/)[0]) ? it.link : null;
  const body = link ? h('a.dn-a', { href: link }, main) : h('div.dn-a', main);
  const li = h('li', { class: ['dn-item', `u-${it.urgency}`], dataset: { id: it.id } }, body);
  if (it.action?.label) li.append(h('div.dn-act', button(it.action.label, { size: 'sm', icon: it.action.icon, onclick: () => runAction(it, it.action, reload, li) })));
  return li;
}

/** Nejvýš 3 položky z jednoho zdroje, zbytek souhrnně s možností rozbalit. */
function groupList(items, reload) {
  const bySource = new Map();
  for (const it of items) { const k = kindOf(it.kind)[1]; bySource.set(k, (bySource.get(k) ?? 0) + 1); }
  const seen = new Map(), shown = [], hidden = new Map();
  for (const it of items) {
    const k = kindOf(it.kind)[1], n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    if (n <= PER_SOURCE || bySource.get(k) === PER_SOURCE + 1) shown.push(it); else hidden.set(k, [...(hidden.get(k) ?? []), it]);
  }
  const ul = h('ul.dn-list', shown.map(it => itemEl(it, reload)));
  for (const [k, rest] of hidden) {
    const label = `${k}: ${rest.length >= 5 ? 'dalších' : 'další'} ${plural(rest.length, 'položka', 'položky', 'položek')}`;
    const li = h('li.dn-more', button(label, { kind: 'link', icon: 'down', onclick: () => {
      const els = rest.map(it => itemEl(it, reload));
      li.replaceWith(...els);
      focusItem(els[0]);
    } }));
    ul.append(li);
  }
  return ul;
}

function aiCard(signal) {
  const box = h('div.ai-card');
  const draw = w => {
    const s = aiState(w);
    const settings = routeExists('nastaveni', 'ai');
    mount(box, h('p.ai-line', h('span', { class: ['dot', `tone-${s.tone}`], 'aria-hidden': 'true' }), h('strong', s.text)), h('p.muted', s.detail),
      settings ? h('a.more-link', { href: '#/nastaveni/ai' }, w?.paired ? 'Podrobnosti' : 'Jak AI počítač připojit', icon('right')) : null);
  };
  draw(workerStatus());
  // odběr končí s odchodem ze stránky i se zamčením, jinak by držel odpojený přehled v paměti
  const off = onWorker(draw);
  signal.addEventListener('abort', off, { once: true });
  return card('AI počítač', { icon: 'cpu', headingLevel: 2 }, box);
}

/** Rychlá akce jen tehdy, když její cíl funguje: modul zadaný u akce musí být zavedený a stránka z odkazu také. */
const quickReady = q => (q.module === undefined || moduleState(q.module) === 'ok') && (!q.href || pageAvailable(parse(q.href).id));

function quickCard() {
  const list = quickActions().filter(quickReady);
  if (!list.length) return null;
  return card('Rychle zapsat', { icon: 'plus' }, h('div.quick', list.map(q => (q.href
    ? button(q.label, { icon: q.icon, href: q.href })
    : button(q.label, { icon: q.icon, onclick: () => q.run() })))));
}

/** Prázdné Dnes: rovnou odkazy tam, kde se pošta, kalendář a úkoly zakládají; bez těchto částí jen Nastavení. */
function firstSteps() {
  const steps = [
    routeExists('nastaveni', 'posta') ? ['Připojit poštu', '#/nastaveni/posta', 'posta'] : null,
    routeExists('nastaveni', 'kalendare') ? ['Připojit kalendář', '#/nastaveni/kalendare', 'kalendar'] : null,
    pageAvailable('ukoly') ? ['Zapsat první úkol', '#/ukoly', 'ukoly'] : null,
  ].filter(Boolean);
  if (!steps.length) return getPage('nastaveni') ? { label: 'Otevřít nastavení', href: '#/nastaveni', icon: 'nastaveni' } : null;
  return h('div.row', steps.map(([label, link, ic], i) => button(label, { href: link, icon: ic, kind: i ? 'plain' : 'primary' })));
}

registerPage({
  id: 'dnes', label: 'Dnes', icon: 'dnes', group: 'prehled', comp: 'ops', module: null,
  async render(root, { signal, header }) {
    const now = new Date();
    header.title(greeting(now));
    header.sub(fmt.day(now).replace(/^./, c => c.toUpperCase()));
    document.title = 'Dnes – Moje';
    const listBox = h('div.dn-main');
    async function load({ bg = false, focus = null } = {}) {
      try {
        const d = await api.get('/dnes', { signal, background: bg });
        if (signal.aborted) return;
        drawList(d);
        if (focus) restoreFocus(focus);
      } catch (e) {
        if (isQuiet(e) || signal.aborted) return;
        if (!bg) mount(listBox, notice(errorText(e), { tone: 'bad', action: button('Zkusit znovu', { size: 'sm', onclick: () => load() }) }));
      }
    }
    function restoreFocus({ ids, group }) {
      const items = [...listBox.querySelectorAll('.dn-item')];
      const li = ids.map(id => items.find(x => x.dataset.id === id)).find(Boolean);
      if (li) { focusItem(li); return; }
      const heading = listBox.querySelector(`.dn-group[data-urgency="${Number(group)}"] .dn-gt`) ?? listBox.querySelector('.dn-gt, .empty-t');
      if (!heading) return;
      heading.tabIndex = -1;
      heading.focus();
    }
    function drawList(d) {
      const items = (d.items ?? []).filter(it => it && typeof it.title === 'string');
      const parts = [];
      if (d.failed) parts.push(notice(`${plural(d.failed, 'zdroj se nepodařilo', 'zdroje se nepodařilo', 'zdrojů se nepodařilo')} načíst, přehled proto nemusí být úplný.`, { tone: 'warn' }));
      if (d.locked) parts.push(notice('Část údajů je zamčená a v přehledu chybí.', { tone: 'info', icon: 'lock' }));
      if (!items.length) {
        parts.push(card(null, {}, empty('Dnes na vás nic nečeká',
          'Sem se sbírají schůzky, termíny, úkoly, pošta k vyřízení, účty k úhradě a léky, které docházejí. Jakmile připojíte poštu, kalendář nebo zapíšete první úkol, uvidíte je tady.',
          firstSteps())));
      } else {
        for (const g of GROUPS) {
          const list = items.filter(it => it.urgency === g.urgency);
          if (!list.length) continue;
          parts.push(h('section', { class: ['dn-group', `tone-${g.tone}`], 'aria-labelledby': `dn-g${g.urgency}`, dataset: { urgency: g.urgency } },
            h('h2.dn-gt', { id: `dn-g${g.urgency}` }, g.title, h('span.dn-gn', String(list.length))),
            groupList(list, o => load(o))));
        }
      }
      mount(listBox, parts);
    }
    mount(root,
      keyPending() ? h('div.key-pending', notice(KEY_PENDING_TEXT, { tone: 'warn', action: button('Otevřít zabezpečení', { size: 'sm', href: '#/nastaveni/zabezpeceni' }) })) : null,
      h('div.dn-grid', listBox, h('aside.dn-side', { 'aria-label': 'Doplňky' }, quickCard(), aiCard(signal))));
    mount(listBox, h('div.loading', { role: 'status' }, h('span.spin', { 'aria-hidden': 'true' }), 'Načítám přehled…'));
    await load();
    // odchod nebo zamčení během načítání: žádný časovač, který by běžel napořád
    if (signal.aborted) return;
    const timer = setInterval(() => load({ bg: true }), REFRESH_MS);
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  },
});

