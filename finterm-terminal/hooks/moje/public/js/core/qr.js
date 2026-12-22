// QR kód podle ISO/IEC 18004: bajtový režim (UTF-8), verze 1–20, úrovně opravy M a Q. Vlastní implementace, nic neposílá ven.
import { svg } from './dom.js';

const MAX_VERSION = 20;
// celkem kódových slov ve verzi 1–20
const TOTAL = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991, 1085];
const LEVELS = {
  M: { bits: 0b00, ecc: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26], blocks: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16] },
  Q: { bits: 0b11, ecc: [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30], blocks: [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20] },
};
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
  [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90]];

export const MASKS = [
  (r, c) => (r + c) % 2 === 0, r => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** Rozdělení slov: {data, ecc, blocks:[délky datových bloků]}. */
export function layout(version, level) {
  const { ecc, blocks } = LEVELS[level];
  const e = ecc[version - 1], n = blocks[version - 1], data = TOTAL[version - 1] - e * n, short = Math.floor(data / n), long = data % n;
  return { data, ecc: e, blocks: Array.from({ length: n }, (_, i) => short + (i >= n - long ? 1 : 0)) };
}

/** Nejvíc bajtů, které se vejdou do verze a úrovně. */
export const capacity = (version, level) => Math.floor((layout(version, level).data * 8 - 4 - (version < 10 ? 8 : 16)) / 8);

// ───────────── Reed–Solomon nad GF(256), 0x11d ─────────────

const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

const generators = new Map();
function generator(degree) {
  if (generators.has(degree)) return generators.get(degree);
  let g = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(g.length + 1).fill(0);
    g.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= mul(c, EXP[i]); });
    g = next;
  }
  generators.set(degree, g);
  return g;
}

export function eccWords(data, degree) {
  const g = generator(degree), rest = new Uint8Array(data.length + degree);
  rest.set(data);
  for (let i = 0; i < data.length; i++) {
    const f = rest[i];
    if (f) for (let j = 1; j <= degree; j++) rest[i + j] ^= mul(g[j], f);
  }
  return rest.slice(data.length);
}

// ───────────── slova ─────────────

export function dataWords(bytes, version, level) {
  const { data } = layout(version, level);
  const bits = [];
  const push = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, data * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = new Uint8Array(data);
  let n = bits.length / 8;
  for (let i = 0; i < n; i++) for (let j = 0; j < 8; j++) out[i] = (out[i] << 1) | bits[i * 8 + j];
  for (let pad = 0xec; n < data; n++, pad ^= 0xec ^ 0x11) out[n] = pad;
  return out;
}

export function interleave(words, version, level) {
  const { ecc, blocks } = layout(version, level);
  let at = 0;
  const parts = blocks.map(len => { const d = words.slice(at, at + len); at += len; return { d, e: eccWords(d, ecc) }; });
  const out = [];
  for (let i = 0; i < Math.max(...blocks); i++) for (const p of parts) if (i < p.d.length) out.push(p.d[i]);
  for (let i = 0; i < ecc; i++) for (const p of parts) out.push(p.e[i]);
  return Uint8Array.from(out);
}

// ───────────── mřížka ─────────────

function bch(value, generatorBits, degree) {
  let v = value << degree;
  const top = 32 - Math.clz32(generatorBits);
  for (let n = 32 - Math.clz32(v); n >= top; n = 32 - Math.clz32(v)) v ^= generatorBits << (n - top);
  return (value << degree) | v;
}
export const formatBits = (level, mask) => bch((LEVELS[level].bits << 3) | mask, 0b10100110111, 10) ^ 0b101010000010010;
export const versionBits = version => bch(version, 0b1111100100101, 12);

/** Pevné prvky; `used` označuje moduly, do kterých se nepíšou data. */
export function skeleton(version) {
  const size = version * 4 + 17;
  const m = Array.from({ length: size }, () => new Uint8Array(size));
  const used = Array.from({ length: size }, () => new Uint8Array(size));
  const set = (r, c, v) => { if (r >= 0 && c >= 0 && r < size && c < size) { m[r][c] = v ? 1 : 0; used[r][c] = 1; } };
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const d = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      set(r0 + r, c0 + c, d <= 3 && d !== 2);
    }
  }
  const centers = ALIGN[version - 1], last = centers.length - 1;
  centers.forEach((r, i) => centers.forEach((c, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(r + y, c + x, Math.max(Math.abs(y), Math.abs(x)) !== 1);
  }));
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (let i = 0; i < 9; i++) { if (!used[8][i]) set(8, i, 0); if (!used[i][8]) set(i, 8, 0); }
  for (let i = 0; i < 8; i++) { set(8, size - 1 - i, 0); set(size - 1 - i, 8, 0); }
  set(size - 8, 8, 1);
  if (version >= 7) {
    const v = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3), b = size - 11 + (i % 3);
      set(a, b, (v >> i) & 1);
      set(b, a, (v >> i) & 1);
    }
  }
  return { size, m, used };
}

/** Pořadí datových modulů: dvojice sloupců zprava, střídavě nahoru a dolů, sloupec 6 se přeskočí. */
export function* dataPath(size, used) {
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const c of [right, right - 1]) if (!used[r][c]) yield [r, c];
    }
    up = !up;
  }
}

function putFormat(m, size, bits) {
  const b = i => (bits >> i) & 1;
  for (let i = 0; i < 15; i++) {
    // svisle u levého horního rohu a dole, vodorovně nahoře vpravo a vlevo
    if (i < 6) m[i][8] = b(i); else if (i < 8) m[i + 1][8] = b(i); else m[size - 15 + i][8] = b(i);
    if (i < 8) m[8][size - 1 - i] = b(i); else if (i === 8) m[8][7] = b(i); else m[8][14 - i] = b(i);
  }
}

function penalty(m, size) {
  let score = 0, dark = 0;
  const line = get => {
    let sum = 0, run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && get(i) === get(i - 1)) run++;
      else { if (run >= 5) sum += run - 2; run = 1; }
    }
    // vzor 1:1:3:1:1 se světlým okolím vypadá jako rohový čtverec
    for (let i = 0; i + 7 <= size; i++) {
      if (!(get(i) && !get(i + 1) && get(i + 2) && get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6))) continue;
      const light = (from, to) => { for (let k = from; k < to; k++) if (k >= 0 && k < size && get(k)) return false; return true; };
      if (light(i - 4, i) || light(i + 7, i + 11)) sum += 40;
    }
    return sum;
  };
  for (let r = 0; r < size; r++) {
    score += line(i => m[r][i]) + line(i => m[i][r]);
    for (let c = 0; c < size; c++) {
      dark += m[r][c];
      if (r + 1 < size && c + 1 < size && m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}

/**
 * qrMatrix(text, {level:'M'|'Q', minVersion, mask}) → {version, level, mask, size, modules: Uint8Array[]} (1 = tmavý modul).
 * Text delší, než se vejde do verze 20 (666 bajtů při M, 482 při Q), vyhodí RangeError.
 */
export function qrMatrix(text, { level = 'M', minVersion = 1, mask } = {}) {
  if (!LEVELS[level]) throw new TypeError('QR: úroveň musí být M nebo Q');
  const bytes = text instanceof Uint8Array ? text : new TextEncoder().encode(String(text));
  let version = Math.max(1, minVersion);
  while (version <= MAX_VERSION && capacity(version, level) < bytes.length) version++;
  if (version > MAX_VERSION) throw new RangeError(`Text je na QR kód příliš dlouhý (${bytes.length} bajtů, vejde se ${capacity(MAX_VERSION, level)}).`);
  const { size, m, used } = skeleton(version);
  const words = interleave(dataWords(bytes, version, level), version, level);
  let i = 0;
  for (const [r, c] of dataPath(size, used)) { m[r][c] = i < words.length * 8 ? (words[i >> 3] >> (7 - (i & 7))) & 1 : 0; i++; }
  let best = null;
  for (const n of mask === undefined ? MASKS.keys() : [mask]) {
    const t = m.map(row => row.slice());
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!used[r][c] && MASKS[n](r, c)) t[r][c] ^= 1;
    putFormat(t, size, formatBits(level, n));
    const score = penalty(t, size);
    if (!best || score < best.score) best = { score, mask: n, modules: t };
  }
  return { version, level, mask: best.mask, size, modules: best.modules };
}

/** QR kód jako SVG: vždy tmavé moduly na bílém podkladu se světlým okrajem 4 modulů, i v tmavém rozhraní. {label} = popis pro čtečky. */
export function qrSvg(text, { level = 'M', label = 'QR kód', minVersion } = {}) {
  const { size, modules } = qrMatrix(text, { level, minVersion });
  let d = '';
  modules.forEach((row, r) => {
    for (let c = 0; c < size; c++) {
      if (!row[c]) continue;
      let n = 1;
      while (c + n < size && row[c + n]) n++;
      d += `M${c + 4} ${r + 4}h${n}v1h-${n}z`;
      c += n;
    }
  });
  const full = size + 8;
  return svg('svg', { class: 'qr', viewBox: `0 0 ${full} ${full}`, role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges' },
    svg('rect', { width: full, height: full, fill: '#fff' }), svg('path', { d, fill: '#000' }));
}
