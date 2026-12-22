// Pravidla rozhraní, která jdou ověřit bez prohlížeče (SPEC kap. 0, 6 a 11): žádné HTML z řetězců, žádné vložené skripty a styly,
// žádné cizí adresy, jen relativní importy existujících souborů, čisté UTF-8 s LF a kontrast barev podle WCAG AA.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_DIR, listFiles } from '../tools/files-json.mjs';

const files = fs.existsSync(path.join(PUBLIC_DIR, 'index.html')) ? listFiles() : [];
const skip = files.length ? false : 'rozhraní zatím ve složce není';
const read = rel => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');
const js = files.filter(f => f.endsWith('.js'));
const text = files.filter(f => /\.(js|css|html|json|webmanifest|svg)$/.test(f));

/** Zdroják bez komentářů a obsahu řetězců, aby pravidla nehlásila text v nápovědě. */
function code(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, "''");
}

function hits(re, list = js, prep = code) {
  const out = [];
  for (const f of list) {
    const src = prep(read(f));
    for (const m of src.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))) out.push(`${f}: ${m[0]}`);
  }
  return out;
}

test('žádné vkládání HTML, document.write, eval ani new Function', { skip }, () => {
  assert.deepEqual(hits(/\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write(?:ln)?\b|\beval\s*\(|new\s+Function\s*\(|\bsrcdoc\b|createContextualFragment|DOMParser/), []);
});

test('styly jen přes třídy a style.setProperty, žádný atribut style', { skip }, () => {
  assert.deepEqual(hits(/\.style\.cssText|\.cssText\s*=|\.style\s*=\s*[^=]|\.style\.[a-zA-Z]+\s*=[^=]/), []);
  // h() s atributem style jako text by CSP stejně zahodila; h() smí dostat jen objekt
  assert.deepEqual(hits(/setAttribute\(\s*['"]style['"]/, js, s => s), []);
});

/** Rozdělí tělo objektu na položky podle čárek mimo závorky a řetězce. */
function topLevelParts(body) {
  const parts = [];
  let depth = 0, quote = null, cur = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) { cur += c; if (c === '\\') cur += body[++i] ?? ''; else if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.map(p => p.trim()).filter(Boolean);
}

/**
 * Porušení pravidla „objekt style jen pro proměnné CSS“ ve zdrojáku. Hodnota `style:` musí být přímo literál objektu,
 * jehož klíče jsou řetězce '--…'. Proměnná, volání, rozbalení (...), vypočtený klíč i zkrácený zápis { style } se bez běhu
 * ověřit nedají, proto neprojdou. Řetězec (např. Intl {style:'currency'}) styl prvku není.
 */
function styleViolations(src) {
  const s = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
  const out = [];
  for (const m of s.matchAll(/[{,]\s*style\s*(?=[,}])/g)) out.push(`zkrácený zápis: ${m[0].trim()}`);
  for (const m of s.matchAll(/(?<![\w$.])(?:style|'style'|"style")\s*:\s*/g)) {
    const i = m.index + m[0].length;
    if (/['"`]/.test(s[i])) continue;
    if (s[i] !== '{') { out.push(`style: ${s.slice(i, i + 40).split('\n')[0]}`); continue; }
    let depth = 0, j = i;
    for (; j < s.length; j++) { if (s[j] === '{') depth++; else if (s[j] === '}' && --depth === 0) break; }
    for (const part of topLevelParts(s.slice(i + 1, j))) {
      const k = /^(?:'([^']*)'|"([^"]*)")\s*:/.exec(part);
      if (!k || !(k[1] ?? k[2]).startsWith('--')) out.push(`style: { ${part.slice(0, 40)} }`);
    }
  }
  return out;
}

test('stránky a jádro: objekt style jen pro proměnné CSS (ROZHRANI kap. 1.1), běžné vlastnosti patří do tříd v app.css', { skip }, () => {
  const bad = [];
  for (const f of js.filter(x => x.startsWith('js/pages/') || x.startsWith('js/core/'))) for (const v of styleViolations(read(f))) bad.push(`${f}: ${v}`);
  assert.deepEqual(bad, []);
});

test('pravidlo style nejde obejít proměnnou, voláním, rozbalením ani zkráceným zápisem', () => {
  // vzory ze staré verze kalendáře a obchvaty, které dřívější regulární výraz (jen literál bez vnořených závorek) pustil
  const sneaky = {
    'proměnná': "h('div', { style: S.grid })",
    'volání': "h('td', { style: cellStyle(day) })",
    'rozbalení': "h('td', { style: { ...S.cell, ...(today ? { color: 'red' } : {}) } })",
    'zkrácený zápis': "const style = { display: 'grid' }; h('div', { style })",
    'zkrácený zápis uprostřed': "h('div', { class: 'x', style, title: 't' })",
    'běžná vlastnost': "h('div', { style: { display: 'grid', '--w': '40%' } })",
    'vypočtený klíč': "h('div', { style: { [prop]: '1px' } })",
    'klíč v uvozovkách': "h('div', { 'style': { color: 'red' } })",
  };
  for (const [name, src] of Object.entries(sneaky)) assert.notDeepEqual(styleViolations(src), [], name);
  // povolené: proměnné CSS, i s voláním v hodnotě; Intl options se style jako řetězcem
  assert.deepEqual(styleViolations("h('span.bar', { style: { '--w': `${pct}%`, '--c': fmt(a, b) } }); svg('svg', { ...(size ? { style: { '--icon': size } } : {}) }); new Intl.NumberFormat('cs', { style: 'currency', currency: 'CZK' });"), []);
});

test('index.html: žádný vložený skript, styl ani obsluha událostí', { skip }, () => {
  const html = read('index.html');
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(m[1], /\bsrc="[^"]+"/, 'skript musí mít src');
    assert.match(m[1], /type="module"/, 'skript musí být modul');
    assert.equal(m[2].trim(), '', 'skript nesmí mít obsah');
  }
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.match(html, /<html lang="cs">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /width=device-width, initial-scale=1, viewport-fit=cover/);
  for (const id of ['app', 'modal-root', 'toasts', 'live', 'print-root']) assert.match(html, new RegExp(`id="${id}"`), `chybí #${id}`);
});

test('žádné cizí adresy ani načítání odjinud', { skip }, () => {
  const external = /\b(?:https?:)?\/\/(?!www\.w3\.org\/2000\/svg\b)[a-z0-9.-]+\.[a-z]{2,}/gi;
  const found = [];
  for (const f of text) {
    for (const m of read(f).matchAll(external)) found.push(`${f}: ${m[0]}`);
  }
  assert.deepEqual(found, []);
  assert.deepEqual(hits(/@import|url\(\s*['"]?(?:https?:)?\/\//, files.filter(f => f.endsWith('.css')), s => s), []);
});

test('síť, úložiště a adresy blob: jen přes jádro', { skip }, () => {
  const net = hits(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/).filter(h => !/^js\/core\/(api|lock)\.js:/.test(h));
  assert.deepEqual(net, [], 'stránky používají api.js');
  assert.deepEqual(hits(/URL\.createObjectURL/).filter(h => !h.startsWith('js/core/api.js:')), [], 'adresy blob: jen přes api.objectUrl, aby je zamčení uvolnilo');
  assert.deepEqual(hits(/\blocalStorage\b|\bindexedDB\b|document\.cookie|caches\.|serviceWorker/).filter(h => h !== 'js/core/vstup.js: localStorage'), [], 'trvale v prohlížeči zůstává jen propustka');
  assert.deepEqual(hits(/sessionStorage/).filter(h => !/^js\/core\/(api|lock|vstup)\.js:/.test(h)), [], 'token drží jen jádro');
});

test('propustka: nese ji každé volání serveru a lístek zmizí z adresy jako první věc', { skip }, () => {
  // na každé volání fetch a každý XMLHttpRequest připadá jedno sestavení hlavičky z propustky
  for (const [file, calls] of [['js/core/api.js', 4], ['js/core/lock.js', 2]]) {
    const src = code(read(file));
    assert.equal((src.match(/\bfetch\s*\(|new XMLHttpRequest/g) ?? []).length, calls, `${file}: nové volání serveru doplňte i s propustkou`);
    assert.equal((src.match(/\bpassHeaders\(\)/g) ?? []).length, calls, `${file}: volání bez propustky`);
  }
  const scripts = [...read('index.html').matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(scripts, ['js/core/vstup.js', 'js/app.js']);
});

test('importy: jen relativní cesty na soubory ze seznamu files.json', { skip }, () => {
  const listed = new Set(JSON.parse(read('files.json')));
  const bad = [];
  for (const f of js) {
    const src = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1] ?? m[2];
      if (!/^\.\.?\//.test(spec)) { bad.push(`${f}: ${spec} není relativní`); continue; }
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
      if (!listed.has(target)) bad.push(`${f}: ${spec} → ${target} chybí v files.json`);
    }
  }
  assert.deepEqual(bad, []);
  assert.match(read('index.html'), /src="js\/app\.js"/);
});

test('soubory: UTF-8 bez BOM, konce řádků LF, nové řádky na konci, bez neviditelných znaků', { skip }, () => {
  const bad = [];
  const invisible = c => (c < 32 && c !== 10 && c !== 9) || (c >= 0x7f && c <= 0x9f) || c === 0xa0 || c === 0xad || (c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202f) || (c >= 0x2060 && c <= 0x2069) || c === 0xfeff;
  for (const f of text) {
    const buf = fs.readFileSync(path.join(PUBLIC_DIR, f));
    try { new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { bad.push(`${f}: neplatné UTF-8`); continue; }
    const s = buf.toString('utf8');
    if (s.charCodeAt(0) === 0xfeff) bad.push(`${f}: BOM`);
    if (s.includes('\r')) bad.push(`${f}: CR`);
    if (!s.endsWith('\n')) bad.push(`${f}: chybí nový řádek na konci`);
    for (let i = 0; i < s.length; i++) if (invisible(s.charCodeAt(i))) { bad.push(`${f}: znak U+${s.charCodeAt(i).toString(16)} na pozici ${i}`); break; }
  }
  assert.deepEqual(bad, []);
});

test('žádné nedodělky a ladicí výpisy', { skip }, () => {
  assert.deepEqual(hits(/\b(?:TODO|FIXME|XXX|HACK)\b/, text, s => s), []);
  assert.deepEqual(hits(/\bconsole\.(?:log|debug|info)\s*\(|\bdebugger\b/), []);
});

test('stránky: jedinečná id a každá stránka v seznamu js/pages/index.js', { skip }, () => {
  const ids = hits(/registerPage\(\{\s*id:\s*'([a-z0-9-]+)'/, js, s => s).map(h => h.split("id: '")[1].replace("'", ''));
  assert.equal(new Set(ids).size, ids.length, `dvakrát: ${ids}`);
  const index = read('js/pages/index.js');
  for (const f of js.filter(x => x.startsWith('js/pages/') && x !== 'js/pages/index.js')) assert.ok(index.includes(`'./${path.posix.basename(f)}'`), `${f} chybí v js/pages/index.js`);
});

// ───────────── kontrast ─────────────

function tokens(css) {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css)[1];
  return Object.fromEntries([...root.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})\b/gi)].map(m => [m[1], m[2].toLowerCase()]));
}
const lum = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('kontrast: text aspoň 4,5 : 1 na všech plochách, hranice ovládacích prvků aspoň 3 : 1', { skip }, () => {
  const css = read('app.css');
  const t = tokens(css);
  const surfaces = ['bg', 'bg2', 'card', 'card2', 'hover'];
  const bad = [];
  for (const fg of ['text', 'text2', 'muted', 'dim', 'accent2', 'down-t', 'amber', 'up', 'purple']) for (const bg of surfaces) {
    const r = ratio(t[fg], t[bg]);
    if (r < 4.5) bad.push(`--${fg} na --${bg}: ${r.toFixed(2)}`);
  }
  for (const bg of ['bg', 'card', 'card2']) if (ratio(t.ctl, t[bg]) < 3) bad.push(`--ctl na --${bg}: ${ratio(t.ctl, t[bg]).toFixed(2)}`);
  if (ratio('#ffffff', t.accent) < 4.5) bad.push('bílá na --accent');
  const danger = /\.btn-danger \{ background: (#[0-9a-f]{6})/.exec(css)[1];
  if (ratio('#ffffff', danger) < 4.5) bad.push('bílá na .btn-danger');
  // i stav při najetí myší nese bílý text
  for (const [sel, hex] of [...css.matchAll(/\.(btn-primary|btn-danger):hover \{ background: (#[0-9a-f]{6})/g)].map(m => [m[1], m[2]])) if (ratio('#ffffff', hex) < 4.5) bad.push(`bílá na .${sel}:hover: ${ratio('#ffffff', hex).toFixed(2)}`);
  // vybraná volba přepínače se od ostatních liší aspoň 3 : 1 (WCAG 1.4.11): rámeček v barvě --accent2
  const active = /\.seg button\.active \{([^}]*)\}/.exec(css)?.[1] ?? '';
  if (!/(?:box-shadow|outline|border)[^;]*var\(--accent2\)/.test(active)) bad.push('.seg button.active bez výrazného ukazatele výběru');
  else if (ratio(t.accent2, t.bg) < 3) bad.push(`--accent2 na --bg: ${ratio(t.accent2, t.bg).toFixed(2)}`);
  for (const c of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) if (ratio(t[c], t.card) < 3) bad.push(`graf --${c} na kartě: ${ratio(t[c], t.card).toFixed(2)}`);
  assert.deepEqual(bad, []);
});

test('CSS: telefon od 16 px v polích, viditelný fokus, omezený pohyb, bezpečné okraje, tisk', { skip }, () => {
  const css = read('app.css');
  const phone = /@media \(max-width: 760px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
  assert.match(phone, /\.in \{ font-size: 16px/);
  assert.match(phone, /#tabbar \{ display: block/);
  assert.match(css, /:focus-visible \{ outline: 2px solid/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /env\(safe-area-inset-bottom/);
  assert.match(css, /@media print \{[\s\S]*#print-root \{ display: block/);
  assert.match(css, /#print-root:empty::after \{ content: "/, 'Ctrl+P na obyčejné stránce nevytiskne prázdný list');
  // dotykové cíle: stejné zvětšení na telefonu i na dotykovém tabletu, nikdy pod 40 px
  const touch = /@media \(max-width: 760px\), \(pointer: coarse\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
  assert.match(touch, /--hit: max\(2\.5rem, 40px\)/);
  for (const sel of ['.btn-link', '.chk', '.tag-x', '.pw-eye', '.rv-src', '.appsw a', '.chart-data summary']) assert.ok(touch.includes(sel), `dotykový cíl ${sel}`);
  assert.doesNotMatch(css, /:focus-visible\s*\{\s*outline:\s*(?:0|none)/);
});
