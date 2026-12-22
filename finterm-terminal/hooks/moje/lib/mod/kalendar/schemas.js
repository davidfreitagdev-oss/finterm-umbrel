// Schémata kolekcí a vstupů modulu kalendář. Všechny objekty mají additionalProperties:false (výchozí ve validátoru).

export const COLORS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
export const KINDS = ['google', 'ical', 'mistni'];
const DAY_OR_INSTANT = '^\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)?$';
const HHMM = '^([01]\\d|2[0-3]):[0-5]\\d$';

const str = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const opt = (maxLength, extra = {}) => ({ type: ['string', 'null'], maxLength, ...extra });
const when = { type: ['string', 'null'], format: 'datetime' };

/** Připojený kalendář (část ops). `url` a `syncToken` API nikdy nevrací. */
export const CALENDAR = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: KINDS },
    name: str(80, { minLength: 1 }),
    color: { type: 'string', enum: COLORS },
    enabled: { type: 'boolean' },
    url: opt(2000),
    googleId: opt(300),
    syncToken: opt(4000),
    state: { type: 'string', enum: ['ok', 'chyba', 'ceka'] },
    error: {
      type: ['object', 'null'],
      properties: { code: str(40), message: str(300), at: { type: 'string', format: 'datetime' } },
      required: ['code', 'message'],
    },
    failures: { type: 'integer', minimum: 0, maximum: 1_000_000 },
    lastOk: when,
    lastSync: when,
    count: { type: 'integer', minimum: 0, maximum: 1_000_000 },
    warnings: { type: 'array', maxItems: 20, items: str(200) },
    feedName: opt(200),
    hash: opt(64),
    hashDay: { type: ['string', 'null'], format: 'date' },
    hashMe: opt(64),
    fullDay: { type: ['string', 'null'], format: 'date' },
  },
  required: ['kind', 'name', 'color', 'enabled', 'state'],
};

/** Jeden výskyt události (část ops). Celodenní: start/end jako RRRR-MM-DD, end vylučující; jinak okamžiky v UTC. */
export const EVENT = {
  type: 'object',
  properties: {
    calendarId: { type: 'string', format: 'id' },
    uid: opt(1000),
    recurrenceId: opt(40),
    title: str(500),
    location: opt(1000),
    note: opt(4000),
    allDay: { type: 'boolean' },
    start: str(30, { pattern: DAY_OR_INSTANT }),
    end: str(30, { pattern: DAY_OR_INSTANT }),
    tz: opt(64),
    busy: { type: 'boolean' },
    tentative: { type: 'boolean' },
    declined: { type: 'boolean' },
    rep: { type: 'boolean' },
    source: {
      type: 'object',
      properties: { type: { type: 'string', enum: KINDS }, ref: str(120) },
      required: ['type', 'ref'],
    },
  },
  required: ['calendarId', 'title', 'allDay', 'start', 'end', 'source'],
};

export const EVENT_FIELDS = Object.keys(EVENT.properties);

// ───────────── vstupy tras ─────────────

export const ADD_CALENDAR = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: KINDS },
    name: str(80, { minLength: 1 }),
    color: { type: 'string', enum: COLORS },
    url: str(2000),
    googleId: str(300, { minLength: 1 }),
  },
  required: ['kind', 'name'],
};

export const EDIT_CALENDAR = {
  type: 'object',
  properties: {
    rev: { type: 'integer', minimum: 1 },
    name: str(80, { minLength: 1 }),
    color: { type: 'string', enum: COLORS },
    enabled: { type: 'boolean' },
    // nová adresa, nebo {set:true} = ponechat uloženou
    url: { type: ['string', 'object', 'null'], maxLength: 2000, properties: { set: { type: 'boolean' } } },
  },
  required: ['rev'],
};

const LOCAL_PROPS = {
  calendarId: { type: ['string', 'null'], format: 'id' },
  title: str(200, { minLength: 1 }),
  allDay: { type: ['boolean', 'null'] },
  date: { type: 'string', format: 'date' },
  endDate: { type: ['string', 'null'], format: 'date' },
  time: opt(5, { pattern: HHMM }),
  endTime: opt(5, { pattern: HHMM }),
  location: opt(300),
  note: opt(4000),
};

export const LOCAL_EVENT = { type: 'object', properties: LOCAL_PROPS, required: ['title', 'date'] };
export const LOCAL_EVENT_EDIT = { type: 'object', properties: { ...LOCAL_PROPS, rev: { type: 'integer', minimum: 1 } }, required: ['title', 'date', 'rev'] };

/** Oddíl nastavení: moje adresy pro poznání odmítnutých pozvánek v kalendářích iCal. */
export const SETTINGS = {
  type: 'object',
  properties: {
    emails: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 200, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$', patternMessage: 'Zadejte celou e-mailovou adresu, například jmeno@example.com' } },
  },
};
