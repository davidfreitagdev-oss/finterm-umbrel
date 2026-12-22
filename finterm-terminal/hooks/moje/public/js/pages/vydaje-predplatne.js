// Výdaje → Předplatná a zálohy (hlídač zdražení): opakované platby, zdražení, nové a skončené platby, souhrn měsíčně.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, table, button, notice, empty, stat, statRow, badge, toast, errorText } from '../core/ui.js';
import { href, refresh } from '../core/router.js';
import { money, periodText, whole } from './vydaje-spolecne.js';
import { noData } from './vydaje-mesic.js';

const pct = v => `${v > 0 ? '+' : '−'}${Math.abs(Math.round(v * 100))} %`;

function change(r) {
  if (r.rise) return badge(`zdražení ${pct(r.changePct)}`, 'warn');
  if (r.drop) return badge(`zlevnění ${pct(r.changePct)}`, 'good');
  if (r.isNew) return badge('nová', 'info');
  return null;
}

async function post(id, body, done) {
  try { await api.post(`/vydaje/predplatne/${encodeURIComponent(id)}`, body); if (done) toast(done, 'good'); refresh(); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
}

export async function renderPredplatne(root, { signal }) {
  const stav = await api.get('/vydaje/stav', { signal });
  if (!stav.txns) { mount(root, noData(stav)); return; }
  const { items, monthly } = await api.get('/vydaje/predplatne', { signal });
  if (signal.aborted) return;
  if (!items.length) {
    mount(root, card(null, {}, empty('Zatím žádné opakované platby', 'Hlídač pozná platbu, která přišla aspoň třikrát v pravidelném rozestupu (týden, 14 dní, měsíc, čtvrtletí, rok). Nahrajte výpisy aspoň za tři měsíce; pak tu uvidíte předplatná a zálohy, jejich zdražení i to, co skončilo.', { label: 'Nahrát výpis', href: '#/vydaje/import', icon: 'upload' })));
    return;
  }
  const active = items.filter(r => r.state === 'aktivni' && !r.ignored), ended = items.filter(r => r.state === 'skoncilo' && !r.ignored), hidden = items.filter(r => r.ignored);
  const rises = active.filter(r => r.rise && r.needsAck);
  const cols = [
    { key: 'name', label: 'Platba', primary: true, render: r => h('span.row', r.name ?? 'Bez názvu', change(r)), value: r => r.name },
    { key: 'period', label: 'Jak často', render: r => periodText(r.period) },
    { key: 'lastAmount', label: 'Poslední platba', num: true, render: r => h('span', money(r.lastAmount), r.compare ? h('span.muted', ` (${money(r.compare.last, r.compare.currency)})`) : null) },
    { key: 'prev', label: 'Předtím', num: true, hideOnCard: true, value: r => r.prevAmount, render: r => money(r.prevAmount) },
    { key: 'nextDate', label: 'Další', render: r => (r.state === 'aktivni' ? fmt.date(r.nextDate) : `naposledy ${fmt.date(r.lastDate)}`), value: r => r.nextDate },
    { key: 'monthly', label: 'Měsíčně', num: true, render: r => money(r.monthly) },
    { key: 'act', label: 'Akce', sort: false, render: r => h('span.row',
      // server ví, co ještě čeká na potvrzení (u skončené platby si pamatuje „konec:…“)
      r.needsAck ? button('Beru na vědomí', { size: 'sm', onclick: () => post(r.id, { seen: true }) }) : null,
      button(r.ignored ? 'Znovu hlídat' : 'Nehlídat', { size: 'sm', kind: 'ghost', onclick: () => post(r.id, { ignored: !r.ignored }, r.ignored ? 'Platba se znovu hlídá.' : 'Platba se už nehlídá.') })) },
  ];
  mount(root,
    statRow(
      stat('Předplatná a zálohy', whole(monthly), 'měsíčně (týdenní, čtvrtletní a roční platby přepočtené na měsíc)'),
      stat('Hlídaných plateb', active.length, ended.length ? `${plural(ended.length, 'skončila', 'skončily', 'skončilo')}` : null),
      stat('Zdražení', rises.length, rises.length ? 'ke kontrole' : 'nic nového', { tone: rises.length ? 'warn' : null })),
    rises.length ? notice(`${plural(rises.length, 'pravidelná platba zdražila', 'pravidelné platby zdražily', 'pravidelných plateb zdražilo')} aspoň o 3 % a 20 Kč proti minulé platbě. Pokud o tom nevíte, zkontrolujte smlouvu nebo vyúčtování.`, { tone: 'warn' }) : null,
    card('Aktivní', { icon: 'clock', flush: true }, table(cols, active, { sort: { key: 'monthly', dir: 'desc' }, empty: 'Žádné aktivní opakované platby.', href: r => (r.lastTxnId ? href('vydaje', 'pohyby', r.lastTxnId) : null), caption: 'Aktivní opakované platby' })),
    ended.length ? card('Skončené', { icon: 'x', meta: 'další platba už nepřišla, i když výpisy to období pokrývají', flush: true }, table(cols, ended, { sort: false, caption: 'Skončené opakované platby' })) : null,
    hidden.length ? card('Nehlídané', { icon: 'eye-off', flush: true }, table(cols, hidden, { sort: false, caption: 'Nehlídané platby' })) : null,
    h('p.help', 'Vyúčtování (doplatek, přeplatek) se k záloze přiřadí, ale do porovnání ceny nevstupuje. U plateb v cizí měně se porovnává částka v té měně, ne kolísání kurzu.'));
}
