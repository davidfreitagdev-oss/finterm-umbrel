// Společné pro stránku Úkoly (podstránky Úkoly, Termíny, Poznámky): texty, druhy termínů a zobrazení data.
import { h } from '../core/dom.js';
import { fmt, plural, dayKey, diffDays } from '../core/fmt.js';
import { badge } from '../core/ui.js';
import { getPage } from '../core/router.js';

export const KIND_LABEL = { doklad: 'Doklad', smlouva: 'Smlouva', pojisteni: 'Pojištění', auto: 'Auto', zdravi: 'Zdraví', zaruka: 'Záruka', platba: 'Platba', datovka: 'Datová schránka', jine: 'Ostatní' };
export const KIND_NEUTRAL = { doklad: 'Platnost dokladu', smlouva: 'Termín smlouvy', pojisteni: 'Termín pojištění', auto: 'Termín k autu', zdravi: 'Osobní termín', zaruka: 'Konec záruky', platba: 'Termín platby', datovka: 'Lhůta v datové schránce', jine: 'Termín' };
export const KIND_OPTIONS = Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }));

export const REPEAT_OPTIONS = [
  { value: 'den:1', label: 'Každý den' },
  { value: 'tyden:1', label: 'Každý týden' },
  { value: 'tyden:2', label: 'Každé 2 týdny' },
  { value: 'mesic:1', label: 'Každý měsíc' },
  { value: 'mesic:3', label: 'Každé 3 měsíce' },
  { value: 'mesic:6', label: 'Každého půl roku' },
  { value: 'rok:1', label: 'Každý rok' },
];
const UNIT = { den: ['den', 'dny', 'dní'], tyden: ['týden', 'týdny', 'týdnů'], mesic: ['měsíc', 'měsíce', 'měsíců'], rok: ['rok', 'roky', 'let'] };

export const repeatKey = r => (r ? `${r.unit}:${r.every}` : '');
export function repeatLabel(r) {
  if (!r) return null;
  return REPEAT_OPTIONS.find(o => o.value === repeatKey(r))?.label ?? `Každých ${plural(r.every, ...UNIT[r.unit])}`;
}
export const parseRepeat = v => {
  const m = /^(den|tyden|mesic|rok):(\d{1,3})$/.exec(v ?? '');
  return m ? { unit: m[1], every: Number(m[2]) } : null;
};

/** Kolik dní do data; záporné = po termínu. */
export const left = day => diffDays(dayKey(), day);

/** „dnes“, „zítra“, „za 3 dny“, „před 2 dny“ a datum. */
export function when(day, time) {
  const rel = fmt.rel(day);
  const t = time ? ` v ${time}` : '';
  return Math.abs(left(day)) > 6 ? `${fmt.date(day)}${t}` : `${rel}${t}`;
}

/** Štítek stavu podle zbývajících dní. */
export function dueBadge(day) {
  const n = left(day);
  if (n < 0) return badge('po termínu', 'bad');
  if (n === 0) return badge('dnes', 'warn');
  if (n <= 7) return badge(`za ${plural(n, 'den', 'dny', 'dní')}`, 'info');
  return null;
}

export const SOURCE_LABEL = {
  poznamka: 'poznámky', opakovani: 'opakovaného úkolu', posta: 'e-mailu', mail: 'e-mailu', dokument: 'dokumentu', doklad: 'dokladu', lek: 'léku', prevence: 'prevence',
  ockovani: 'očkování', kontrola: 'zdravotní karty', lekarnicka: 'domácí lékárničky', cesta: 'cesty', 'cesta-polozka': 'cesty', majetek: 'majetku', smlouva: 'smlouvy',
  datovka: 'datové schránky', 'datovka-mail': 'e-mailu z datové schránky', ucet: 'účtu k úhradě', obalka: 'obálky pro blízké', rucne: null,
};

/** Odkaz na zdroj záznamu, jen když cílová stránka v aplikaci je. */
export function sourceLink(link, type) {
  const label = SOURCE_LABEL[type] ?? 'jiné části aplikace';
  if (!link || !getPage(link.replace(/^#\//, '').split(/[/?]/)[0])) return label ? h('span.muted', `Vzniklo z ${label}`) : null;
  return h('a', { href: link }, `Vzniklo z ${label}`);
}

/** Text s řádky jako odstavce (cizí text jen jako text). */
export function textBlock(text) {
  const paras = String(text ?? '').split(/\n{2,}/).filter(p => p.trim());
  return paras.map(p => h('p', p.split('\n').flatMap((line, i) => (i ? [h('br'), line] : [line]))));
}
