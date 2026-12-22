import { ID_RE, isDay } from './util.js';

const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const FORMATS = new Set(['date', 'datetime', 'id']);
const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'minLength', 'maxLength', 'pattern', 'patternMessage',
  'minimum', 'maximum', 'items', 'maxItems', 'format', 'title', 'description', 'default', 'examples']);
const MAX_ERRORS = 50;

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (n, one, few, many) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
const chars = n => count(n, 'znak', 'znaky', 'znaků');
const number = n => String(n).replace('.', ',');

const TYPE_NAMES = {
  string: 'text', number: 'číslo', integer: 'celé číslo', boolean: 'ano/ne', object: 'objekt', array: 'seznam', null: 'prázdná hodnota',
};

/**
 * Co má člověk opravit u vzorů, které se v polích formulářů opakují. Vlastní text pole má přednost: `patternMessage` vedle
 * `pattern`. Bez tečky na konci, tu doplňuje volající. Vzory vnitřních údajů (otisky, ID souborů) zůstávají u obecné hlášky.
 */
const TIME = '([01]\\d|2[0-3]):[0-5]\\d$';
const TIME_TEXT = 'Zadejte čas ve tvaru HH:MM, například 07:30';
const PATTERN_TEXTS = new Map([
  [`^${TIME}`, TIME_TEXT],
  [`^$|^${TIME}`, TIME_TEXT],
  // téma ntfy
  ['^[A-Za-z0-9_-]*$', 'Použijte jen písmena bez háčků a čárek, číslice, pomlčku a podtržítko, bez mezer'],
  // přístupový token služby
  ['^[\\x21-\\x7e]*$', 'Hodnota nesmí obsahovat mezery ani písmena s háčky a čárkami. Zkopírujte ji znovu celou a bez okolního textu'],
  // Telegram: token bota a chat
  ['^(\\d+:[\\w-]+)?$', 'Token bota má tvar 123456789:ABC-def (číslo, dvojtečka a řada znaků bez mezer). Pošle vám ho @BotFather'],
  ['^(-?\\d+|@\\w+)?$', 'Zadejte číslo chatu (u skupin začíná minusem), nebo název kanálu se zavináčem na začátku'],
  ['^[A-Z]{3}$', 'Zadejte měnu třemi velkými písmeny, například CZK'],
  ['^[0-9]{6,8}$', 'Zadejte 6 až 8 číslic bez mezer'],
  ['^https://[^\\s<>"\']+$', 'Adresa musí začínat https:// a nesmí obsahovat mezery'],
  ['^[a-z0-9.-]{3,100}$', 'Zadejte doménu malými písmeny, například example.com'],
]);

/* ---------- kontrola samotného schématu ---------- */

const checked = new WeakSet();
const patterns = new Map();

function patternOf(source) {
  let re = patterns.get(source);
  if (!re) { re = new RegExp(source, 'u'); patterns.set(source, re); }
  return re;
}

/** Vyhodí chybu, když schéma používá něco, co validátor neumí. Překlep by jinak kontrolu tiše vypnul. */
export function assertSchema(schema, at = 'schéma') {
  const fail = why => { throw new TypeError(`${at}: ${why}`); };
  if (!isObject(schema)) fail('není objekt');
  if (checked.has(schema)) return schema;
  for (const k of Object.keys(schema)) if (!KEYWORDS.has(k)) fail(`neznámé klíčové slovo „${k}“`);
  if (schema.type === undefined && schema.enum === undefined) fail('chybí type nebo enum');
  if (schema.type !== undefined) {
    const types = [schema.type].flat();
    if (!types.length || types.some(t => !TYPES.has(t))) fail('neznámý typ');
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length || schema.enum.some(v => v !== null && typeof v === 'object'))) fail('enum musí být neprázdný seznam jednoduchých hodnot');
  if (schema.format !== undefined && !FORMATS.has(schema.format)) fail(`neznámý formát „${schema.format}“`);
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') fail('pattern musí být text');
    try { patternOf(schema.pattern); } catch { fail('neplatný pattern'); }
  }
  if (schema.patternMessage !== undefined) {
    if (schema.pattern === undefined) fail('patternMessage bez pattern');
    if (typeof schema.patternMessage !== 'string' || !schema.patternMessage.trim() || schema.patternMessage.endsWith('.')) fail('patternMessage musí být text bez tečky na konci');
  }
  for (const k of ['minLength', 'maxLength', 'maxItems']) if (schema[k] !== undefined && !(Number.isInteger(schema[k]) && schema[k] >= 0)) fail(`${k} musí být nezáporné celé číslo`);
  for (const k of ['minimum', 'maximum']) if (schema[k] !== undefined && !Number.isFinite(schema[k])) fail(`${k} musí být číslo`);
  if (schema.properties !== undefined) {
    if (!isObject(schema.properties)) fail('properties musí být objekt');
    for (const [k, s] of Object.entries(schema.properties)) assertSchema(s, `${at}.${k}`);
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some(k => typeof k !== 'string')) fail('required musí být seznam názvů');
    const open = schema.additionalProperties !== undefined && schema.additionalProperties !== false;
    for (const k of schema.required) if (!open && !Object.hasOwn(schema.properties ?? {}, k)) fail(`povinné pole „${k}“ není v properties`);
  }
  if (schema.items !== undefined) assertSchema(schema.items, `${at}[]`);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') assertSchema(schema.additionalProperties, `${at}.*`);
  checked.add(schema);
  return schema;
}

/* ---------- kontrola hodnoty ---------- */

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null ? 'object' : 'jiné';
  }
  if (typeof v === 'number') return Number.isFinite(v) ? 'number' : 'jiné';
  return typeof v;
}

const matches = (type, actual, v) => type === actual || (type === 'integer' && actual === 'number' && Number.isSafeInteger(v));

const DATETIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
const FORMAT_CHECKS = {
  date: [isDay, 'Zadejte platné datum (RRRR-MM-DD)'],
  datetime: [s => isDay(DATETIME.exec(s)?.[1]), 'Zadejte platný čas v UTC (RRRR-MM-DDThh:mm:ss.sssZ)'],
  id: [s => ID_RE.test(s), 'Neplatný identifikátor'],
};

// Znaky mimo základní rovinu (emoji) mají v JS délku 2; JSON Schema počítá celé znaky.
const lengthOf = s => { let n = 0; for (const _ of s) n++; return n; };

function checkString(schema, v, add) {
  const { minLength, maxLength } = schema;
  if (maxLength !== undefined && v.length > maxLength && (v.length > maxLength * 2 || lengthOf(v) > maxLength)) {
    add(`Zadejte nejvýše ${chars(maxLength)}`);
    return; // příliš dlouhý text nemá smysl zkoušet výrazem
  }
  if (minLength !== undefined && lengthOf(v) < minLength) add(minLength === 1 ? 'Pole nesmí být prázdné' : `Zadejte nejméně ${chars(minLength)}`);
  else if (schema.format !== undefined && !FORMAT_CHECKS[schema.format][0](v)) add(FORMAT_CHECKS[schema.format][1]);
  else if (schema.pattern !== undefined && !patternOf(schema.pattern).test(v)) add(schema.patternMessage ?? PATTERN_TEXTS.get(schema.pattern) ?? 'Hodnota nemá správný tvar');
}

function walk(schema, v, path, errors) {
  if (errors.length >= MAX_ERRORS) return;
  const add = (message, where = path) => { if (errors.length < MAX_ERRORS) errors.push({ path: where, message }); };
  const actual = typeOf(v);
  if (schema.type !== undefined) {
    const types = [schema.type].flat();
    if (!types.some(t => matches(t, actual, v))) {
      const wanted = types.filter(t => t !== 'null').map(t => TYPE_NAMES[t]);
      add(actual === 'null' ? 'Pole je povinné' : `Očekává se ${wanted.join(' nebo ') || TYPE_NAMES.null}`);
      return;
    }
    // Výslovně povolená prázdná hodnota platí i vedle enum, ve kterém null není vypsaný.
    if (actual === 'null') return;
  }
  if (schema.enum !== undefined && !schema.enum.includes(v)) {
    add(`Vyberte jednu z hodnot: ${schema.enum.filter(x => x !== null).join(', ')}`);
    return;
  }
  if (actual === 'string') checkString(schema, v, add);
  else if (actual === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) add(`Hodnota musí být nejméně ${number(schema.minimum)}`);
    if (schema.maximum !== undefined && v > schema.maximum) add(`Hodnota musí být nejvýše ${number(schema.maximum)}`);
  } else if (actual === 'array') {
    if (schema.maxItems !== undefined && v.length > schema.maxItems) { add(`Seznam může mít nejvýše ${count(schema.maxItems, 'položku', 'položky', 'položek')}`); return; }
    if (schema.items) for (let i = 0; i < v.length && errors.length < MAX_ERRORS; i++) walk(schema.items, v[i], `${path}[${i}]`, errors);
  } else if (actual === 'object') {
    const props = schema.properties ?? {}, extra = schema.additionalProperties ?? false;
    const sub = k => (path ? `${path}.${k}` : k);
    for (const k of schema.required ?? []) if (!Object.hasOwn(v, k) || v[k] === undefined) add('Pole je povinné', sub(k));
    for (const k of Object.keys(v)) {
      if (errors.length >= MAX_ERRORS) return;
      if (v[k] === undefined) continue; // JSON takové pole vynechá
      if (Object.hasOwn(props, k)) walk(props[k], v[k], sub(k), errors);
      else if (extra === false || k === '__proto__') add('Neznámé pole', sub(k.length > 40 ? `${k.slice(0, 40)}…` : k));
      else if (extra !== true) walk(extra, v[k], sub(k), errors);
    }
  }
}

/** Hlášky neobsahují zadanou hodnotu, jen pole a důvod. */
export function validate(schema, value) {
  assertSchema(schema);
  const errors = [];
  walk(schema, value, '', errors);
  return { ok: errors.length === 0, errors };
}
