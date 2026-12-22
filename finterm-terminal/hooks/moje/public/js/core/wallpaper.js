// Obrázek na zamykací obrazovku telefonu (např. nouzová karta): nadpis, řádky textu a QR kód vykreslené do <canvas> a uložené jako PNG.
// Funguje i na http:// bez zabezpečeného kontextu; nic neodchází ze stránky, soubor se jen nabídne k uložení.
import { qrMatrix } from './qr.js';
import { api } from './api.js';

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", Arial, sans-serif';
const QUIET = 4;

/** Rozdělí text do řádků, které se vejdou do šířky; příliš dlouhé slovo se zalomí kdekoli. */
function wrap(g, text, width) {
  const out = [];
  for (const para of String(text ?? '').split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (g.measureText(next).width <= width) { line = next; continue; }
      if (line) out.push(line);
      line = '';
      let rest = word;
      while (g.measureText(rest).width > width && rest.length > 1) {
        let n = rest.length - 1;
        while (n > 1 && g.measureText(rest.slice(0, n)).width > width) n--;
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

/**
 * Vykreslí obrázek do daného <canvas> (velikost určuje canvas). Horní část nechá volnou pro hodiny telefonu.
 * opts: {title, lines:[text], qr: text│null, level:'Q'│'M', top: 0.3 (podíl výšky), theme:'dark'│'light'}
 * → {qr: {x, y, cell, size}│null} – poloha QR kódu v pixelech (pro testy a vlastní náhledy).
 * Text, který se nevejde, vyhodí RangeError s českou hláškou.
 */
export function drawLockScreen(canvas, { title, lines = [], qr = null, level = 'Q', top = 0.3, theme = 'dark' } = {}) {
  const { width, height } = canvas;
  const g = canvas.getContext('2d');
  const dark = theme !== 'light';
  g.fillStyle = dark ? '#0c1016' : '#ffffff';
  g.fillRect(0, 0, width, height);
  const pad = Math.round(width * 0.08);
  const inner = width - 2 * pad;
  let y = Math.round(height * top);
  g.textBaseline = 'top';
  if (title) {
    const px = Math.round(width * 0.058);
    g.font = `800 ${px}px ${FONT}`;
    g.fillStyle = dark ? '#ff8a91' : '#b92b36';
    for (const l of wrap(g, title, inner)) { g.fillText(l, pad, y); y += Math.round(px * 1.25); }
    y += Math.round(px * 0.4);
  }
  const px = Math.round(width * 0.042);
  g.font = `600 ${px}px ${FONT}`;
  g.fillStyle = dark ? '#e6edf3' : '#111111';
  for (const l of lines.flatMap(t => wrap(g, t, inner))) { g.fillText(l, pad, y); y += Math.round(px * 1.35); }
  if (!qr) {
    if (y > height - pad) throw new RangeError('Text se na obrázek nevejde. Zkraťte ho.');
    return { qr: null };
  }
  const m = qrMatrix(qr, { level });
  const full = m.size + 2 * QUIET;
  const room = Math.min(inner, height - pad - (y + Math.round(px * 0.8)));
  const cell = Math.floor(room / full);
  // pod 3 px na modul už ho telefon z obrazovky spolehlivě nepřečte
  if (cell < 3) throw new RangeError('Text a QR kód se na obrázek nevejdou. Zkraťte text.');
  const side = cell * full;
  const x0 = Math.round((width - side) / 2), y0 = y + Math.round(px * 0.8);
  g.fillStyle = '#ffffff';
  g.fillRect(x0, y0, side, side);
  g.fillStyle = '#000000';
  m.modules.forEach((row, r) => row.forEach((v, c) => { if (v) g.fillRect(x0 + (c + QUIET) * cell, y0 + (r + QUIET) * cell, cell, cell); }));
  return { qr: { x: x0 + QUIET * cell, y: y0 + QUIET * cell, cell, size: m.size } };
}

/**
 * Obrázek na zamykací obrazovku jako PNG. opts jako drawLockScreen a navíc {width:1170, height:2532} (rozlišení telefonu).
 * → Promise<Blob>
 */
export function lockScreenImage({ width = 1170, height = 2532, ...opts } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  drawLockScreen(canvas, opts);
  return new Promise((ok, bad) => canvas.toBlob(b => (b ? ok(b) : bad(new Error('Obrázek se nepodařilo vytvořit.'))), 'image/png'));
}

/** Vytvoří obrázek a nabídne ho k uložení (na telefonu se otevře, odkud ho jde uložit do fotek). */
export async function saveLockScreenImage(opts, name = 'nouzova-karta.png') {
  const blob = await lockScreenImage(opts);
  api.save(blob, name);
  return blob;
}
