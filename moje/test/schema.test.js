import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSchema, validate } from '../../finterm-terminal/hooks/moje/lib/schema.js';

const person = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 5 },
    age: { type: ['integer', 'null'], minimum: 0, maximum: 150 },
    tone: { type: 'string', enum: ['a', 'b'] },
    day: { type: 'string', format: 'date' },
    at: { type: 'string', format: 'datetime' },
    ref: { type: 'string', format: 'id' },
    code: { type: 'string', pattern: '^[A-Z]{2}$' },
    tags: { type: 'array', items: { type: 'string', maxLength: 3 }, maxItems: 2 },
    address: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
  required: ['name'],
};
const errorsOf = (v, s = person) => validate(s, v).errors.map(e => `${e.path}: ${e.message}`);

test('platná hodnota', () => {
  assert.deepEqual(validate(person, {
    name: 'Jan', age: null, tone: 'a', day: '2026-12-21', at: '2026-12-21T19:00:00.000Z', ref: 'a-b_1', code: 'CZ', tags: ['x'], address: { city: 'Město' },
  }), { ok: true, errors: [] });
});

test('hlášky česky, s cestou a bez zadané hodnoty', () => {
  assert.deepEqual(errorsOf({}), ['name: Pole je povinné']);
  assert.deepEqual(errorsOf({ name: undefined }), ['name: Pole je povinné']);
  assert.deepEqual(errorsOf({ name: null }), ['name: Pole je povinné']);
  assert.deepEqual(errorsOf({ name: '' }), ['name: Pole nesmí být prázdné']);
  assert.deepEqual(errorsOf({ name: 'tajemství' }), ['name: Zadejte nejvýše 5 znaků']);
  assert.deepEqual(errorsOf({ name: 'J', age: 1.5 }), ['age: Očekává se celé číslo']);
  assert.deepEqual(errorsOf({ name: 'J', age: -1 }), ['age: Hodnota musí být nejméně 0']);
  assert.deepEqual(errorsOf({ name: 'J', age: 151 }), ['age: Hodnota musí být nejvýše 150']);
  assert.deepEqual(errorsOf({ name: 'J', tone: 'tajemství' }), ['tone: Vyberte jednu z hodnot: a, b']);
  assert.deepEqual(errorsOf({ name: 'J', tags: ['x', 'dlouhé'] }), ['tags[1]: Zadejte nejvýše 3 znaky']);
  assert.deepEqual(errorsOf({ name: 'J', tags: ['x', 'y', 'z'] }), ['tags: Seznam může mít nejvýše 2 položky']);
  assert.deepEqual(errorsOf({ name: 'J', address: {} }), ['address.city: Pole je povinné']);
  assert.deepEqual(errorsOf({ name: 'J', address: { city: 'M', zip: '1' } }), ['address.zip: Neznámé pole']);
  assert.deepEqual(errorsOf([]), [': Očekává se objekt']);
  assert.deepEqual(errorsOf(null), [': Pole je povinné']);
});

test('objekt ve výchozím stavu nepustí neznámé pole ani __proto__', () => {
  assert.deepEqual(errorsOf({ name: 'J', extra: 1 }), ['extra: Neznámé pole']);
  assert.deepEqual(errorsOf(JSON.parse('{"name":"J","__proto__":{"x":1}}')), ['__proto__: Neznámé pole']);
  assert.deepEqual(errorsOf({ name: 'J', toString: 'x' }), ['toString: Neznámé pole']);
  assert.equal(validate({ type: 'object', additionalProperties: true }, JSON.parse('{"__proto__":1}')).ok, false);
  assert.equal(validate({ type: 'object', additionalProperties: true }, { cokoli: [1] }).ok, true);
  assert.deepEqual(errorsOf({ a: 1, b: 'x' }, { type: 'object', additionalProperties: { type: 'number' } }), ['b: Očekává se číslo']);
  assert.deepEqual(errorsOf({}, { type: 'object', properties: { toString: { type: 'string' } }, required: ['toString'] }), ['toString: Pole je povinné']);
});

test('formáty', () => {
  const f = format => v => validate({ type: 'string', format }, v).ok;
  const date = f('date'), datetime = f('datetime'), id = f('id');
  assert.deepEqual(['2026-02-28', '2026-02-29', '21.12.2026'].map(date), [true, false, false]);
  assert.deepEqual([
    '2026-12-21T19:00:00.000Z', '2026-12-21T19:00:00Z', '2026-12-21T19:00:00.000+01:00', '2026-02-30T00:00:00.000Z', '2026-12-21T24:00:00.000Z', '2026-12-21',
  ].map(datetime), [true, false, false, false, false, false]);
  assert.deepEqual(['a_B-9', '', '../x', 'a|b', 'a\n', 'x'.repeat(121)].map(id), [true, false, false, false, false, false]);
});

test('čísla, typy a prázdné hodnoty', () => {
  const num = v => validate({ type: 'number' }, v).ok;
  assert.deepEqual([1, 1.5, NaN, Infinity, '1', null].map(num), [true, true, false, false, false, false]);
  assert.equal(validate({ type: 'integer' }, 2 ** 53).ok, false);
  assert.equal(validate({ type: ['string', 'null'], enum: ['a'] }, null).ok, true);
  assert.equal(validate({ type: 'string', enum: ['a'] }, null).ok, false);
  assert.equal(validate({ enum: [1, 'x', null] }, null).ok, true);
  assert.equal(validate({ type: 'object', additionalProperties: true }, new Date()).ok, false);
  assert.deepEqual(errorsOf(1, { type: ['string', 'boolean', 'null'] }), [': Očekává se text nebo ano/ne']);
});

test('délka se počítá v celých znacích', () => {
  assert.equal(validate({ type: 'string', maxLength: 2 }, '\u{1F600}\u{1F600}').ok, true);
  assert.equal(validate({ type: 'string', maxLength: 2 }, '\u{1F600}'.repeat(3)).ok, false);
  assert.equal(validate({ type: 'string', minLength: 2 }, '\u{1F600}').ok, false);
});

test('počet chyb je omezený a hodnota se nemění', () => {
  const list = Object.freeze(Array(1000).fill(1));
  assert.equal(validate({ type: 'array', items: { type: 'string' } }, list).errors.length, 50);
});

test('schéma s neznámým slovem nebo překlepem se odmítne, místo aby tiše nic nekontrolovalo', () => {
  for (const s of [
    { type: 'string', maxLenght: 5 }, { type: 'text' }, {}, null, { type: 'string', format: 'email' }, { type: 'string', pattern: '(' },
    { type: 'object', properties: { a: { typ: 'string' } } }, { type: 'object', properties: {}, required: ['a'] }, { type: 'array', items: { type: 'x' } },
    { type: 'string', enum: [] }, { type: 'string', maxLength: '5' }, { type: 'number', minimum: null },
  ]) assert.throws(() => assertSchema(s), TypeError, JSON.stringify(s));
  assert.throws(() => validate({ type: 'string', minlength: 1 }, 'a'), TypeError);
  assertSchema(person);
});

test('vzor: vlastní český text pole, text obvyklého vzoru, jinak obecná hláška; nikdy zadaná hodnota', () => {
  const text = (schema, v) => validate({ type: 'string', ...schema }, v).errors.map(e => e.message);
  assert.deepEqual(text({ pattern: '^[0-9]{4}$', patternMessage: 'PIN má 4 číslice' }, 'tajné'), ['PIN má 4 číslice']);
  assert.deepEqual(text({ pattern: '^[0-9]{4}$', patternMessage: 'PIN má 4 číslice' }, '1234'), []);
  assert.deepEqual(text({ pattern: '^[A-Za-z0-9_-]*$' }, 'moje téma'), ['Použijte jen písmena bez háčků a čárek, číslice, pomlčku a podtržítko, bez mezer']);
  assert.deepEqual(text({ pattern: '^[A-Za-z0-9_-]*$', patternMessage: 'Vlastní text' }, 'moje téma'), ['Vlastní text'], 'text pole má přednost');
  assert.deepEqual(text({ pattern: '^[0-9a-f]{64}$' }, 'x'), ['Hodnota nemá správný tvar']);
});

test('vzor: chybný popis zastaví už kontrola schématu', () => {
  assert.throws(() => assertSchema({ type: 'string', patternMessage: 'Bez vzoru' }), /patternMessage bez pattern/);
  for (const patternMessage of ['', ' ', 5, 'S tečkou.']) assert.throws(() => assertSchema({ type: 'string', pattern: '^a$', patternMessage }), /patternMessage musí být text/);
});
