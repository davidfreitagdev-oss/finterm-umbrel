// Společné kousky stránek Zdraví: stavy, texty upozornění, formátování dávek a mazání s možností vrátit.
import { h } from '../core/dom.js';
import { fmt } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { badge, notice, toast, ask, errorText } from '../core/ui.js';
import { refresh } from '../core/router.js';

export const TEXT = {
  footer: 'Osobní archiv. Údaje slouží k přehledu, nenahrazují lékaře.',
  results: 'Přehled vašich záznamů, ne lékařské hodnocení.',
  limits: 'Meze jsou převzaté ze zprávy laboratoře. Výsledek vždy posuzuje lékař.',
  orient: 'Na zprávě mez chybí. Tato je jen orientační, laboratoře se liší.',
  prevention: 'Termín je spočtený z vyhlášky a vašich záznamů. Nárok ověřte u lékaře nebo pojišťovny.',
  vaccines: 'Interval podle údajů výrobce nebo vyhlášky. O očkování rozhoduje lékař.',
  ai: 'Souhrn vytvořil počítač, může obsahovat chyby. Platí původní zpráva.',
  emergency: 'Při ohrožení života volejte 155 nebo 112. Tato stránka pomoc nepřivolá.',
  noBirthNumber: 'Rodné číslo ani číslo pojištěnce se do aplikace neukládá.',
};

export const STATUS = {
  'po-terminu': ['po termínu', 'bad'],
  'blizi-se': ['blíží se', 'warn'],
  'v-terminu': ['v termínu', 'good'],
  nevim: ['nevím', 'neutral'],
  potvrdit: ['týká se vás?', 'info'],
  pozdeji: ['později', 'neutral'],
  netyka: ['netýká se', 'neutral'],
  info: ['přehled', 'neutral'],
};
export const statusBadge = s => badge(...(STATUS[s] ?? [s, 'neutral']));

export const EVENT_TYPES = [
  { value: 'navsteva', label: 'Návštěva lékaře' },
  { value: 'vysetreni', label: 'Vyšetření' },
  { value: 'hospitalizace', label: 'Hospitalizace' },
  { value: 'operace', label: 'Operace' },
  { value: 'nemoc', label: 'Nemoc' },
  { value: 'uraz', label: 'Úraz' },
  { value: 'jine', label: 'Jiné' },
];
export const eventTypeLabel = v => EVENT_TYPES.find(t => t.value === v)?.label ?? 'Událost';

export const INSURERS = ['VZP (111)', 'VoZP (201)', 'ČPZP (205)', 'OZP (207)', 'ZPŠ (209)', 'ZP MV ČR (211)', 'RBP (213)'];

/** Datum bez nedělitelných mezer (pro QR kód a obrázek). */
export const plainDate = d => { if (!d) return ''; const [y, m, dd] = String(d).slice(0, 10).split('-'); return `${Number(dd)}. ${Number(m)}. ${y}`; };

export const num = v => (v === null || v === undefined ? null : fmt.num(v));

/** Číslo ze zprávy se všemi zapsanými desetinnými místy (0,005 nesmí vypadat jako 0,01). */
export function exactNum(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fmt.num(v);
  const s = String(v);
  const digits = /e/i.test(s) ? 6 : Math.min((s.split('.')[1] ?? '').length, 6);
  return fmt.num(v, digits);
}

/** Hodnota výsledku i s jednotkou: „6,1 mmol/l“, „<0,5“. Bez určení míst tak přesně, jak je zapsaná. */
export function labValue(r, digits) {
  if (r.value !== null && r.value !== undefined) return `${digits === undefined ? exactNum(r.value) : fmt.num(r.value, digits)}${r.unit ? ` ${r.unit}` : ''}`;
  if (r.valueText) return `${r.valueText}${r.unit ? ` ${r.unit}` : ''}`;
  return null;
}

/** Meze ze zprávy jako text: refText, jinak „3,9–5,6“ se všemi zapsanými desetinnými místy. */
export function limitsText(r) {
  if (r.refText) return r.refText;
  if (r.lo !== null && r.lo !== undefined && r.hi !== null && r.hi !== undefined) return `${exactNum(r.lo)}–${exactNum(r.hi)}`;
  if (r.hi !== null && r.hi !== undefined) return `do ${exactNum(r.hi)}`;
  if (r.lo !== null && r.lo !== undefined) return `od ${exactNum(r.lo)}`;
  return null;
}

/** Štítky k výsledku: „mimo mez“ jen podle meze ze zprávy, příznak opsaný ze zprávy. Žádné hodnocení. */
export function labBadges(r) {
  return [r.out === true ? badge('mimo mez', 'warn') : null, r.flag ? badge(`příznak ${r.flag}`, 'neutral') : null].filter(Boolean);
}

export const disclaimer = (text = TEXT.results) => h('p.help', text);
export const footer = () => notice(TEXT.footer, { icon: 'heart' });

/** Přesun do koše s nabídkou „Vrátit“. */
export async function trash(path, what, { confirm = true } = {}) {
  if (confirm && !(await ask(`Přesunout ${what} do koše?`, 'Půjde 30 dní obnovit v Nastavení → Koš.', { ok: 'Přesunout do koše' }))) return false;
  try {
    await api.del(path);
    toast(`${what.replace(/^./, c => c.toUpperCase())} je v koši.`, 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`${path}/obnovit`); refresh(); } } });
    return true;
  } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); return false; }
}

/** Otázky a body časové osy, které navrhla AI; modul ai si tvar určuje sám, proto se čte opatrně. */
export function aiSuggestions(prep) {
  const ai = prep?.ai;
  if (!ai || typeof ai !== 'object') return { status: null, questions: [], timeline: [] };
  const src = ai.questions ?? ai.data?.questions ?? ai.result?.questions ?? [];
  const tl = ai.timeline ?? ai.data?.timeline ?? ai.result?.timeline ?? [];
  const text = x => (typeof x === 'string' ? x : x?.text ?? x?.question ?? x?.q ?? null);
  return {
    status: typeof ai.status === 'string' ? ai.status : null,
    error: typeof ai.error === 'string' ? ai.error : null,
    model: typeof ai.model === 'string' ? ai.model : null,
    questions: (Array.isArray(src) ? src : []).map(text).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 500)).slice(0, 8),
    timeline: (Array.isArray(tl) ? tl : []).map(x => (typeof x === 'string' ? { date: null, text: x } : { date: typeof x?.date === 'string' ? x.date.slice(0, 20) : null, text: text(x) })).filter(x => typeof x.text === 'string' && x.text.trim()).map(x => ({ date: x.date, text: x.text.trim().slice(0, 500) })).slice(0, 10),
  };
}

export const MOODS = [{ id: '1', label: 'Špatně' }, { id: '2', label: 'Spíš špatně' }, { id: '3', label: 'Průměrně' }, { id: '4', label: 'Dobře' }, { id: '5', label: 'Výborně' }];
export const ENERGY = [{ id: '1', label: 'Žádná' }, { id: '2', label: 'Málo' }, { id: '3', label: 'Středně' }, { id: '4', label: 'Dost' }, { id: '5', label: 'Plno' }];
export const SEVERITY = [{ id: '1', label: 'mírné' }, { id: '2', label: 'střední' }, { id: '3', label: 'silné' }];
export const moodLabel = v => MOODS.find(m => m.id === String(v))?.label ?? null;
export const energyLabel = v => ENERGY.find(m => m.id === String(v))?.label ?? null;
