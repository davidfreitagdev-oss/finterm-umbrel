// Přehledy: ranní souhrn (jako upozornění v telefonu), týdenní a měsíční přehled s historií.
// Výdaje ze soukromé části server dopočítává až při otevření, v uloženém přehledu nejsou.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, list, row, badge, empty, notice, stat, statRow, deferred, barChart, toast } from '../core/ui.js';
import { registerPage, href, routeExists } from '../core/router.js';

const ON_DAY = ['', 'v pondělí', 'v úterý', 've středu', 've čtvrtek', 'v pátek', 'v sobotu', 'v neděli'];
const KIND_LABEL = { doklad: 'Doklad', smlouva: 'Smlouva', pojisteni: 'Pojištění', auto: 'Auto', zdravi: 'Zdraví', zaruka: 'Záruka', platba: 'Platba', datovka: 'Datová schránka', jine: 'Termín' };
const FINTERM_ERRORS = {
  KEY: 'FinTerm dotaz odmítl. Restartujte FinTerm v Umbrelu.',
  NETWORK: 'FinTerm neodpovídá. Běží v Umbrelu?',
  TIMEOUT: 'FinTerm neodpověděl včas.',
  HTTP: 'FinTerm vrátil chybu.',
  FORMAT: 'FinTerm odpověděl v neznámém tvaru. Restartujte ho v Umbrelu.',
};
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
const pct = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmt.num(Math.abs(v), 1)} %`;

function portfolioStat(p) {
  if (!p || p.status === 'off') return stat('Portfolio', null, 'vypnuté v nastavení upozornění');
  if (p.status === 'error') return stat('Portfolio', null, FINTERM_ERRORS[p.error] ?? 'FinTerm nejde načíst', { tone: 'warn' });
  return stat('Portfolio dnes', p.dayPct === null ? null : pct(p.dayPct), p.asOf ? `podle FinTermu, ${fmt.rel(p.asOf)}` : 'podle FinTermu');
}

function morningCard(signal, info, first) {
  return card('Ráno', { icon: 'bell', meta: info.brief.enabled ? `upozornění v ${info.brief.time}` : 'upozornění vypnuté' }, deferred(async s => {
    // napoprvé dotaz, který už běží; „Zkusit znovu“ se ptá znovu
    const started = first;
    first = null;
    const r = await (started ?? api.get('/prehledy/rano', { signal: s }));
    const c = r.counts;
    const stats = [
      'tasks' in c ? stat('Úkoly na dnes', c.tasks, c.overdue ? `${c.overdue} po termínu` : 'včetně starších', { tone: c.overdue ? 'warn' : null }) : null,
      'deadlines' in c ? stat('Termíny do týdne', c.deadlines, c.deadlinesOverdue ? `a ${c.deadlinesOverdue} po termínu` : null, { tone: c.deadlinesOverdue ? 'warn' : null }) : null,
      'events' in c ? stat('Schůzky dnes', c.events) : null,
      'mails' in c ? stat('E-maily k vyřízení', c.mails) : null,
      'bills' in c ? stat('Účty k úhradě', c.bills, 'do 3 dnů') : null,
      portfolioStat(r.portfolio),
    ].filter(Boolean);
    const send = info.channel !== 'none' ? button('Poslat teď do telefonu', {
      icon: 'bell', onclick: async () => {
        const res = await api.post('/prehledy/rano/poslat');
        toast(res.status === 'sent' ? 'Ranní přehled je odeslaný.' : res.status === 'quiet' ? 'Teď je tichá doba, nic se neodeslalo.' : res.status === 'duplicate' ? 'Před chvílí už odešel.' : 'Odeslat se nepodařilo. Zkontrolujte nastavení upozornění.', res.status === 'sent' ? 'good' : 'warn');
      },
    }) : null;
    return h('div.col',
      statRow(...stats),
      h('p', h('span.muted', 'Text upozornění: '), r.text),
      h('p.help', 'Do telefonu odcházejí jen počty a procento portfolia, nikdy názvy, jména ani částky.'),
      info.brief.enabled ? null : notice('Ranní upozornění je vypnuté. Zapnout ho můžete v nastavení upozornění.', { tone: 'info', action: button('Nastavit', { size: 'sm', href: '#/nastaveni/upozorneni' }) }),
      send ? h('div.row', send) : null);
  }, { signal }));
}

function historyCard(info) {
  const items = info.items;
  const schedule = `Týdenní přehled vzniká ${ON_DAY[info.weekly.day]} v ${info.weekly.time}, měsíční 1. den dalšího měsíce (výdaje se v něm dopočítají z importovaných výpisů).`;
  if (!items.length) {
    return card('Historie', { icon: 'prehledy' }, empty('Zatím žádný přehled', `${schedule} Mezitím se můžete podívat na posledních 7 dní.`, { label: 'Přehled za posledních 7 dní', href: href('prehledy', 'nahled', { typ: 'tyden' }) }));
  }
  return card('Historie', { icon: 'prehledy', meta: plural(items.length, 'přehled', 'přehledy', 'přehledů') },
    list(items, r => row({
      title: cap(r.label), icon: r.type === 'tyden' ? 'kalendar' : 'prehledy', href: href('prehledy', r.id),
      sub: [r.tasksDone === null ? null : `splněno ${plural(r.tasksDone, 'úkol', 'úkoly', 'úkolů')}`, r.next ? `${r.next} na další týden` : null].filter(Boolean).join(' · ') || null,
      meta: r.seenAt ? fmt.dayShort(r.to) : badge('nový', 'info'),
    }), { label: 'Uložené přehledy' }),
    h('p.help', schedule));
}

async function renderIndex(root, { signal, header }) {
  // obojí naráz; chybu rána ukáže až jeho karta
  const morning = api.get('/prehledy/rano', { signal });
  morning.catch(() => {});
  const info = await api.get('/prehledy', { signal });
  if (signal.aborted) return;
  header.actions(button('Posledních 7 dní', { icon: 'prehledy', href: href('prehledy', 'nahled', { typ: 'tyden' }) }), button('Tento měsíc', { kind: 'ghost', href: href('prehledy', 'nahled', { typ: 'mesic' }) }));
  mount(root, h('div.grid.g2', morningCard(signal, info, morning), historyCard(info)));
}

function metric(label, m, format) {
  if (!m || m.value === null) return stat(label, null, m?.days ? `jen ${plural(m.days, 'den', 'dny', 'dní')} s daty` : 'bez dat');
  if (m.base === null) return stat(label, format(m.value), 'průměr za období; normál zatím nejde spočítat');
  const diff = m.value - m.base;
  return stat(label, format(m.value), diff === 0 ? 'stejně jako obvykle' : `obvykle ${format(m.base)} (${diff > 0 ? 'víc' : 'méně'} o ${format(Math.abs(diff))})`);
}

function upcoming(r) {
  const rows = [
    ...(r.tasks?.next ?? []).map(t => ({ day: t.due, title: t.title ?? 'Úkol', what: 'úkol', icon: 'ukoly' })),
    ...(r.deadlines?.next ?? []).map(d => ({ day: d.date, title: d.title ?? 'Termín', what: KIND_LABEL[d.kind] ?? 'termín', icon: 'clock' })),
  ].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const overdue = (r.tasks?.overdue ?? 0) + (r.deadlines?.overdue ?? 0);
  return card('Co čeká další týden', { icon: 'clock', meta: overdue ? `${overdue} po termínu` : null },
    overdue ? notice(`${plural(overdue, 'úkol nebo termín je', 'úkoly nebo termíny jsou', 'úkolů nebo termínů je')} po termínu.`, { tone: 'warn', action: button('Otevřít úkoly', { size: 'sm', href: '#/ukoly' }) }) : null,
    list(rows, x => row({ title: x.title, sub: x.what, meta: fmt.day(x.day), icon: x.icon }), { empty: 'Na další týden nic naplánovaného.' }),
    r.calendar?.next ? h('p.help', `V kalendáři ${plural(r.calendar.next, 'událost', 'události', 'událostí')}.`) : null);
}

function done(r) {
  const t = r.tasks;
  if (!t) return null;
  const more = t.done - t.doneTitles.length;
  return card('Co se splnilo', { icon: 'check', meta: plural(t.done, 'úkol', 'úkoly', 'úkolů') },
    list(t.doneTitles.filter(Boolean), x => row({ title: x, icon: 'check' }), { empty: 'V tomto období se žádný úkol neodškrtl.' }),
    more > 0 ? h('p.help', `a ${plural(more, 'další', 'další', 'dalších')}`) : null,
    r.deadlines?.done ? h('p.help', `Vyřízené termíny: ${r.deadlines.done}.`) : null);
}

function body(r) {
  if (!r.body) {
    return card('Spánek a pohyb', { icon: 'pulse' }, h('p.muted', 'Až budou v aplikaci data z hodinek nebo telefonu, uvidíte tu spánek a kroky proti svému obvyklému stavu.'),
      routeExists('zarizeni') ? button('Otevřít Zařízení', { size: 'sm', href: '#/zarizeni' }) : null);
  }
  return card('Spánek a pohyb', { icon: 'pulse', meta: 'proti posledním 60 dnům' },
    statRow(metric('Spánek', r.body.sleepMin, v => fmt.dur(v)), metric('Kroky za den', r.body.steps, v => fmt.num(v, 0))),
    h('p.help', 'Přehled vašich záznamů, ne lékařské hodnocení.'));
}

function money(r, live) {
  const parts = [];
  if (r.bills) {
    const sums = r.bills.sums.map(s => fmt.money(s.amount, s.currency)).join(' + ');
    parts.push(statRow(
      stat('Účty k úhradě další týden', r.bills.due, sums || null),
      stat('Po splatnosti', r.bills.overdue, null, { tone: r.bills.overdue ? 'warn' : null }),
      stat('Zaplaceno v období', r.bills.paid)));
  }
  const e = live?.expenses;
  if (live?.locked) parts.push(notice('Výdaje jsou v soukromé části, která je teď zamčená.', { icon: 'lock' }));
  else if (e && e.count) {
    if (live.complete === false) parts.push(notice('Výpisy nepokrývají celý měsíc, čísla proto nejsou úplná.', { tone: 'warn' }));
    parts.push(statRow(stat('Příjmy', fmt.money(e.income, e.currency)), stat('Výdaje', fmt.money(e.spent, e.currency)), stat('Zbylo', fmt.money(e.balance, e.currency)),
      e.savings ? stat('Spoření a investice', fmt.money(e.savings, e.currency), 'nepočítá se do výdajů') : null));
    if (e.categories.length) parts.push(barChart({ items: e.categories.map(c => ({ label: c.name, value: c.amount })), unit: 'Kč', format: v => fmt.num(v, 0), label: 'Výdaje podle kategorií', horizontal: true }));
    parts.push(h('p.help', `Spočítáno teď z ${plural(e.count, 'pohybu', 'pohybů', 'pohybů')} na výpisech${e.skipped ? ` (${e.skipped} v cizí měně bez kurzu vynecháno)` : ''} stejně jako v části Výdaje; v uloženém přehledu se výdaje neukládají. Převody mezi vlastními účty a spoření se do výdajů nepočítají, vrácené platby výdaje v kategorii snižují.`));
  } else if (e) parts.push(h('p.muted', 'Za toto období nejsou importované žádné pohyby z výpisů.'));
  else parts.push(h('p.muted', 'Po importu výpisu z banky tu uvidíte příjmy a výdaje za období.'), routeExists('vydaje') ? button('Otevřít Výdaje', { size: 'sm', href: '#/vydaje' }) : null);
  if (r.mail) parts.push(h('p.help', `Pošta: přišlo ${plural(r.mail.received, 'e-mail', 'e-maily', 'e-mailů')}, k vyřízení ${r.mail.waiting}.`));
  return card('Peníze a pošta', { icon: 'vydaje' }, parts);
}

async function renderReport(root, { sub, params, signal, header }) {
  const preview = sub === 'nahled';
  let data;
  try {
    data = preview ? await api.get('/prehledy/nahled', { signal, query: { typ: params.query.get('typ') === 'mesic' ? 'mesic' : 'tyden' } }) : await api.get(`/prehledy/${encodeURIComponent(sub)}`, { signal });
  } catch (e) {
    if (isQuiet(e)) throw e;
    if (e?.status === 404) {
      mount(root, card(null, {}, empty('Přehled tu není', 'Odkaz je možná starý.', { label: 'Všechny přehledy', href: '#/prehledy' })));
      return;
    }
    throw e;
  }
  if (signal.aborted) return;
  const { report: r, live } = data;
  header.title(r.type === 'tyden' ? (preview ? 'Posledních 7 dní' : 'Týdenní přehled') : (preview ? 'Tento měsíc' : 'Měsíční přehled'));
  header.sub(`${cap(r.label)}${preview ? ' · průběžně, neukládá se' : ''}`);
  header.actions(button('Všechny přehledy', { icon: 'left', kind: 'ghost', href: '#/prehledy' }));
  const t = r.tasks;
  mount(root,
    statRow(
      stat('Splněné úkoly', t ? t.done : null),
      stat('Otevřené úkoly', t ? t.open : null, t?.overdue ? `${t.overdue} po termínu` : null, { tone: t?.overdue ? 'warn' : null }),
      stat('Na další týden', t || r.deadlines ? (t?.next.length ?? 0) + (r.deadlines?.next.length ?? 0) : null, 'úkoly a termíny')),
    h('div.grid.g2', done(r), upcoming(r)),
    h('div.grid.g2', body(r), money(r, live)));
}

registerPage({
  id: 'prehledy', label: 'Přehledy', icon: 'prehledy', group: 'prehled', comp: 'ops',
  render: (root, ctx) => (ctx.sub ? renderReport(root, ctx) : renderIndex(root, ctx)),
});
