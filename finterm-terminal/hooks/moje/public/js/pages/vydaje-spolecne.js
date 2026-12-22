// Společné pomůcky stránek Výdaje: částky, kategorie, štítky stavu a přepínání měsíců.
import { h } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api } from '../core/api.js';
import { badge, aiBadge, button } from '../core/ui.js';
import { href, go } from '../core/router.js';

export const money = (v, cur = 'CZK') => fmt.money(v, cur);
/** Celé koruny pro velká čísla v přehledu (na telefonu se vejdou). */
export const whole = v => fmt.money(v, 'CZK', { digits: 0 });

let catCache = null;
/** Kategorie z kategorie.json (id, name, type), načtené jednou za relaci stránky. */
export async function categories(signal) {
  if (!catCache) catCache = api.get('/vydaje/kategorie', { signal }).catch(e => { catCache = null; throw e; });
  return catCache;
}
export const catName = (cats, id) => cats.find(c => c.id === id)?.name ?? id;
export const catOptions = (cats, { types = ['vydaj', 'prijem', 'neutralni'] } = {}) => cats.filter(c => types.includes(c.type)).map(c => ({ value: c.id, label: c.name }));

/** Štítek kategorie pohybu včetně původu (návrh AI, k ověření, možná duplicita). */
export function txnBadges(t, cats) {
  const tone = t.category === 'ostatni' ? 'warn' : cats.find(c => c.id === t.category)?.type === 'neutralni' ? 'info' : 'neutral';
  return h('span.row', badge(t.categoryName ?? catName(cats, t.category), tone), t.by === 'ai' ? aiBadge() : null, t.unsure && t.by !== 'ai' ? badge('ověřit', 'warn') : null,
    t.possibleDup ? badge('možná duplicita', 'warn') : null, t.excluded ? badge('nezapočítáno') : null);
}

/** Částka pohybu; u cizí měny i přepočet na Kč (nebo „čeká na kurz“). */
export function txnAmount(t) {
  if (t.currency === 'CZK') return money(t.amount);
  return h('span', money(t.amount, t.currency), h('span.muted', ' · ', t.czk === null ? 'čeká na kurz ČNB' : money(t.czk)));
}

export const txnTitle = t => t.merchant || t.counterName || t.message || t.type || 'Platba bez popisu';

export const PERIODS = { 7: 'každý týden', 14: 'každých 14 dní', 30: 'každý měsíc', 91: 'každé čtvrtletí', 365: 'každý rok' };
export const periodText = days => PERIODS[days] ?? `každých ${plural(days, 'den', 'dny', 'dní')}`;

const shiftMonth = (m, n) => {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

/** Přepínač měsíce: předchozí, výběr z měsíců s daty, další. */
export function monthPicker(current, months, sub = 'mesic') {
  const list = [...new Set([...months, current])].sort().reverse();
  const select = h('select.in', { 'aria-label': 'Měsíc', onchange: e => go(href('vydaje', sub, { m: e.target.value })) },
    list.map(m => h('option', { value: m, selected: m === current }, fmt.month(m))));
  return h('div.toolbar',
    button('Předchozí', { icon: 'left', size: 'sm', onclick: () => go(href('vydaje', sub, { m: shiftMonth(current, -1) })) }),
    h('label.field-lr', h('span.sr', 'Vybrat měsíc'), select),
    button('Další', { iconRight: 'right', size: 'sm', onclick: () => go(href('vydaje', sub, { m: shiftMonth(current, 1) })) }));
}

/** Text pokrytí výpisem pro upozornění na neúplný měsíc. */
export function coverageText(x) {
  if (!x.from) return `${x.name}: za tento měsíc není nahraný žádný výpis`;
  return `${x.name}: výpisy pokrývají jen ${fmt.dayShort(x.from)}–${fmt.dayShort(x.to)}`;
}
