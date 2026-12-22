// Schémata výstupů AI. Totéž schéma dostane worker (gramatika modelu) i validátor serveru; délky a počty hlídá vždy server.
import { DOC_KINDS, MAIL_CATEGORIES } from './prompts.js';

const str = (max, nullable = true) => ({ type: nullable ? ['string', 'null'] : 'string', maxLength: max });
const date = { type: ['string', 'null'], format: 'date' };
const num = { type: ['number', 'null'], minimum: -1e12, maximum: 1e12 };
const obj = (properties, nullable = false) => ({ type: nullable ? ['object', 'null'] : 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items, maxItems) => ({ type: 'array', maxItems, items });

const INVOICE = obj({
  vendor: str(200), ico: str(30), amount: num, currency: str(10), issued: date, due: date, vs: str(30), account: str(64),
}, true);

const LOCAL_TIME = { type: ['string', 'null'], pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2})?$' };
export const TRIP_KINDS = ['let', 'vlak', 'autobus', 'ubytovani', 'auto', 'akce', 'jine'];
const TRIP = obj({ kind: { type: 'string', enum: TRIP_KINDS }, title: str(120, false), provider: str(120), code: str(40), start: LOCAL_TIME, end: LOCAL_TIME, from: str(120), to: str(120) });

export const TRIAGE = obj({
  category: { type: 'string', enum: MAIL_CATEGORIES },
  priority: { type: 'integer', minimum: 1, maximum: 3 },
  summary: str(300, false),
  action: str(160),
  deadline: date,
  needsReply: { type: 'boolean' },
  invoice: INVOICE,
  trip: list(TRIP, 5),
  aiInstruction: { type: 'boolean' },
});

export const REPLIES = obj({
  items: list(obj({ title: str(60, false), text: str(4000, false) }), 3),
});

export const HEALTH = obj({
  visitDate: date,
  doctor: str(200),
  facility: str(200),
  specialty: str(120),
  diagnoses: list(obj({ code: str(20), name: str(300) }), 40),
  meds: list(obj({ name: str(200), dose: str(120), schedule: str(200) }), 60),
  labs: list(obj({ name: str(200), value: num, valueText: str(120), unit: str(40), lo: num, hi: num, refText: str(120), flag: { type: ['string', 'null'], enum: ['H', 'L', null] } }), 200),
  recommendations: list({ type: 'string', maxLength: 500 }, 30),
  followUp: obj({ date, text: str(500) }, true),
}, true);

export const DOC_READ = obj({
  kind: { type: 'string', enum: DOC_KINDS },
  title: str(120, false),
  date,
  issuer: str(200),
  summary: str(600, false),
  health: HEALTH,
  invoice: INVOICE,
  validTo: date,
  deadlines: list(obj({ date, text: str(300) }), 10),
});

// Bankovní výpis (dokument druhu „vypis“): navíc pohyby pro modul Výdaje, který je ukáže jako návrh s kontrolou součtu.
const STATEMENT = obj({
  account: str(64), currency: str(10), opening: num, closing: num, from: date, to: date,
  txns: list(obj({ date, amount: num, counterName: str(200), counterAccount: str(64), vs: str(20), ks: str(20), ss: str(20), message: str(300) }), 300),
}, true);
export const DOC_STATEMENT = obj({ ...DOC_READ.properties, statement: STATEMENT });

export function categorize(keys, categories) {
  return obj({ items: list(obj({ key: { type: 'string', enum: keys }, category: { type: 'string', enum: categories } }), keys.length) });
}

export const NOTE_SORT = obj({
  kind: { type: 'string', enum: ['ukol', 'denik', 'poznamka', 'termin'] },
  title: str(120, false),
  due: date,
  symptoms: list(obj({ name: str(60, false), severity: { type: ['integer', 'null'], minimum: 1, maximum: 10 } }), 10),
});

export const VISIT_PREP = obj({
  questions: list({ type: 'string', maxLength: 200 }, 8),
  timeline: list(obj({ date, text: str(200, false) }), 10),
});

// Citace mimo dodané úryvky server vyřadí sám (a označí jako nejisté); odpověď kvůli nim neopakuje.
export const ASK = obj({
  answer: str(1500, false),
  cites: list({ type: 'integer', minimum: 1, maximum: 12 }, 12),
  notFound: { type: 'boolean' },
});
