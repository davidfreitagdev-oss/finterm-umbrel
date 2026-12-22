import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanText } from '../../finterm-terminal/hooks/moje/lib/util.js';

test('cleanText odstraní řídicí znaky směru a C0/C1, zachová řádky a tabulátor', () => {
  assert.equal(cleanText('faktura\u202Egnp.exe'), 'fakturagnp.exe');
  assert.equal(cleanText('\u2066a\u2069b\u202Ac'), 'abc');
  assert.equal(cleanText('a\u0000b\u0007c\u009fd'), 'abcd');
  assert.equal(cleanText('řádek 1\nřádek 2\tx'), 'řádek 1\nřádek 2\tx');
  assert.equal(cleanText('\uD800x'), '\uFFFDx');
  assert.equal(cleanText(null), null);
  assert.equal(cleanText(undefined), undefined);
  assert.equal(cleanText(42), '42');
});
