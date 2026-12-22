// QR kód proti známým vektorům z ISO/IEC 18004 a proti nezávislému čtení mřížky.
import test from 'node:test';
import assert from 'node:assert/strict';

const { MASKS, capacity, dataPath, dataWords, eccWords, formatBits, layout, qrMatrix, skeleton, versionBits } = await import('../../../finterm-terminal/hooks/moje/public/js/core/qr.js');

const bin = (n, len) => n.toString(2).padStart(len, '0');

test('Reed–Solomon: vektory z normy a z veřejných příkladů', () => {
  // ISO/IEC 18004, příloha I: „01234567“, verze 1-M
  assert.deepEqual([...eccWords([0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11], 10)], [0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]);
  // „HELLO WORLD“ 1-M a 1-Q
  assert.deepEqual([...eccWords([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10)], [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  assert.deepEqual([...eccWords([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236], 13)], [168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]);
});

test('údaje o formátu a verzi', () => {
  assert.equal(bin(formatBits('M', 5), 15), '100000011001110');
  assert.equal(bin(formatBits('M', 0), 15), '101010000010010');
  assert.equal(bin(formatBits('Q', 0), 15), '011010101011111');
  assert.equal(bin(formatBits('Q', 7), 15), '010101111101101');
  assert.equal(bin(versionBits(7), 18), '000111110010010100');
  assert.equal(bin(versionBits(20), 18), '010100100110100110');
});

test('kapacity verzí 1–20 v bajtovém režimu', () => {
  const M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666];
  const Q = [11, 20, 32, 46, 60, 74, 86, 108, 130, 151, 177, 203, 241, 258, 292, 322, 364, 394, 442, 482];
  M.forEach((n, i) => assert.equal(capacity(i + 1, 'M'), n, `M${i + 1}`));
  Q.forEach((n, i) => assert.equal(capacity(i + 1, 'Q'), n, `Q${i + 1}`));
});

test('mřížka pojme přesně tolik slov, kolik verze má', () => {
  const rest = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3, 3];
  for (let v = 1; v <= 20; v++) {
    const { size, used } = skeleton(v), l = layout(v, 'M');
    assert.equal([...dataPath(size, used)].length, (l.data + l.ecc * l.blocks.length) * 8 + rest[v - 1], `verze ${v}`);
  }
});

/** Čtení mřížky bez použití funkcí kodéru pro slova: maska z formátu, rozplétání, kontrola syndromů, text. */
function decode({ size, modules, version }) {
  let fmt = 0;
  for (const [i, [r, c]] of [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]].entries()) fmt |= modules[r][c] << (14 - i);
  let second = 0;
  for (let i = 0; i < 7; i++) second |= modules[size - 1 - i][8] << (14 - i);
  for (let i = 0; i < 8; i++) second |= modules[8][size - 8 + i] << (7 - i);
  assert.equal(fmt, second, 'obě kopie formátu');
  const raw = (fmt ^ 0b101010000010010) >> 10, level = raw >> 3 === 0 ? 'M' : 'Q', mask = raw & 7;
  assert.equal(formatBits(level, mask), fmt);
  assert.equal(modules[size - 8][8], 1, 'tmavý modul');
  const { used } = skeleton(version), l = layout(version, level), bits = [];
  for (const [r, c] of dataPath(size, used)) bits.push(modules[r][c] ^ (MASKS[mask](r, c) ? 1 : 0));
  const total = l.data + l.ecc * l.blocks.length;
  const words = Array.from({ length: total }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2));
  const blocks = l.blocks.map(() => []);
  let at = 0;
  for (let i = 0; i < Math.max(...l.blocks); i++) for (let b = 0; b < blocks.length; b++) if (i < l.blocks[b]) blocks[b].push(words[at++]);
  const eccs = blocks.map(() => []);
  for (let i = 0; i < l.ecc; i++) for (const e of eccs) e.push(words[at++]);
  blocks.forEach((d, i) => assert.deepEqual([...eccWords(d, l.ecc)], eccs[i], `blok ${i}`));
  const stream = blocks.flat().map(w => bin(w, 8)).join('');
  assert.equal(stream.slice(0, 4), '0100');
  const lenBits = version < 10 ? 8 : 16, len = parseInt(stream.slice(4, 4 + lenBits), 2);
  const bytes = Uint8Array.from({ length: len }, (_, i) => parseInt(stream.slice(4 + lenBits + i * 8, 12 + lenBits + i * 8), 2));
  return { text: new TextDecoder().decode(bytes), level, mask };
}

test('zakódovaný text jde přečíst zpět ve všech verzích a úrovních', () => {
  for (const level of ['M', 'Q']) {
    for (let v = 1; v <= 20; v++) {
      const text = 'Žluťoučký kůň 0123456789 '.repeat(40).slice(0, Math.floor(capacity(v, level) * 0.7));
      const qr = qrMatrix(text, { level, minVersion: v });
      assert.equal(qr.size, qr.version * 4 + 17);
      const out = decode(qr);
      assert.equal(out.text, text, `${v}-${level}`);
      assert.equal(out.level, level);
      assert.equal(out.mask, qr.mask);
    }
  }
});

test('hranice délky, prázdný text a zarovnání dat', () => {
  assert.equal(qrMatrix('a'.repeat(14)).version, 1);
  assert.equal(qrMatrix('a'.repeat(15)).version, 2);
  assert.equal(qrMatrix('a'.repeat(666)).version, 20);
  assert.throws(() => qrMatrix('a'.repeat(667)), RangeError);
  assert.throws(() => qrMatrix('a', { level: 'H' }), TypeError);
  assert.equal(decode(qrMatrix('')).text, '');
  assert.deepEqual([...dataWords(new TextEncoder().encode('a'), 1, 'Q')], [0x40, 0x16, 0x10, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11]);
});
