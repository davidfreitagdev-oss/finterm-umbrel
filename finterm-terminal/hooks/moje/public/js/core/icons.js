// Ikony 24×24, tah v barvě textu. Jen tvary, žádné cizí sady.
import { svg } from './dom.js';

const PATHS = {
  // stránky
  dnes: ['M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4', 'M12 8a4 4 0 100 8 4 4 0 000-8z'],
  zeptat: ['M4 5h16v11H9l-5 4z', 'M8.5 9h7M8.5 12h4'],
  posta: ['M3 6h18v13H3z', 'M3 7l9 7 9-7'],
  kalendar: ['M4 5h16v15H4z', 'M4 10h16M8 3v4M16 3v4'],
  ukoly: ['M4 4h16v16H4z', 'M8 12l3 3 5-6'],
  zdravi: ['M12 20s-8-4.6-8-10.4A4.4 4.4 0 0112 7a4.4 4.4 0 018 2.6C20 15.4 12 20 12 20z'],
  zarizeni: ['M7 7h10v10H7z', 'M9 7V3h6v4M9 17v4h6v-4M12 10v2.5l1.5 1'],
  vydaje: ['M3 7h15a3 3 0 013 3v7a3 3 0 01-3 3H3z', 'M3 7V5a1 1 0 011-1h12M16.5 13.5h.01'],
  dokumenty: ['M6 3h8l4 4v14H6z', 'M14 3v4h4M9 12h6M9 16h6'],
  majetek: ['M4 8l8-4 8 4v8l-8 4-8-4z', 'M4 8l8 4 8-4M12 12v8'],
  cesty: ['M5 8h14v12H5z', 'M9 8V5h6v3M9 12v4M15 12v4'],
  domacnost: ['M4 11l8-7 8 7', 'M6 10v10h12V10M10 20v-6h4v6'],
  prehledy: ['M4 20h16', 'M7 20v-7M12 20V5M17 20v-11'],
  nastaveni: ['M4 7h9M17 7h3M4 17h3M11 17h9', 'M15 5a2 2 0 100 4 2 2 0 000-4zM9 15a2 2 0 100 4 2 2 0 000-4z'],
  // činnosti
  plus: ['M12 5v14M5 12h14'],
  edit: ['M5 19l1-4L16 5l3 3L9 18z', 'M14 7l3 3'],
  trash: ['M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13', 'M10 11v5M14 11v5'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  x: ['M6 6l12 12M18 6L6 18'],
  search: ['M11 5a6 6 0 100 12 6 6 0 000-12z', 'M15.5 15.5L20 20'],
  lock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 017 0v3'],
  unlock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 016.8-1.2'],
  key: ['M8 12a3.5 3.5 0 100 7 3.5 3.5 0 000-7z', 'M10.5 13L19 4.5M15.5 8l2.5 2.5M13 10.5l1.5 1.5'],
  shield: ['M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z'],
  print: ['M7 9V4h10v5M7 17H4V9h16v8h-3', 'M7 14h10v6H7z'],
  copy: ['M8 8h11v12H8z', 'M5 16V4h11'],
  download: ['M12 4v11M7.5 11l4.5 4.5L16.5 11M5 20h14'],
  upload: ['M12 16V5M7.5 9L12 4.5 16.5 9M5 20h14'],
  camera: ['M4 8h4l1.5-3h5L16 8h4v11H4z', 'M12 10.5a3 3 0 100 6 3 3 0 000-6z'],
  external: ['M14 5h5v5M19 5l-8 8M17 14v5H5V7h5'],
  refresh: ['M19 12a7 7 0 11-2.1-5M19 4v4h-4'],
  filter: ['M4 6h16l-6 7v6l-4-2v-4z'],
  sort: ['M8 5v14M5 16l3 3 3-3M16 19V5M13 8l3-3 3 3'],
  more: ['M5 12h.01M12 12h.01M19 12h.01'],
  menu: ['M4 7h16M4 12h16M4 17h16'],
  up: ['M6 15l6-6 6 6'],
  down: ['M6 9l6 6 6-6'],
  left: ['M15 6l-6 6 6 6'],
  right: ['M9 6l6 6-6 6'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z', 'M12 9.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5z'],
  'eye-off': ['M4 4l16 16M9.5 5.9A9 9 0 0112 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 01-2.7 3.3M6.3 7.4A16 16 0 002.5 12S6 18.5 12 18.5a9 9 0 004-.9', 'M10.2 10.2a2.5 2.5 0 003.5 3.5'],
  // stavy a věci
  info: ['M12 3.5a8.5 8.5 0 100 17 8.5 8.5 0 000-17z', 'M12 11v5M12 8h.01'],
  alert: ['M12 4l9 16H3z', 'M12 10v4.5M12 17h.01'],
  clock: ['M12 3.5a8.5 8.5 0 100 17 8.5 8.5 0 000-17z', 'M12 7.5V12l3 2'],
  bell: ['M6 16V11a6 6 0 0112 0v5l1.5 2h-15z', 'M10 21h4'],
  cpu: ['M7 7h10v10H7z', 'M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4'],
  user: ['M12 4a4 4 0 100 8 4 4 0 000-8z', 'M4.5 20c.8-4 4-5.5 7.5-5.5s6.7 1.5 7.5 5.5'],
  link: ['M10 14a4 4 0 006 .4l3-3a4 4 0 00-5.7-5.7L12 7', 'M14 10a4 4 0 00-6-.4l-3 3a4 4 0 005.7 5.7L12 17'],
  tag: ['M4 4h8l8 8-8 8-8-8z', 'M8 8h.01'],
  pill: ['M5.5 12.5l7-7a4.2 4.2 0 016 6l-7 7a4.2 4.2 0 01-6-6z', 'M9 9l6 6'],
  syringe: ['M18 3l3 3M19.5 4.5L16 8M12 5l7 7M14 7l-8 8v3h3l8-8M6 18l-3 3', 'M10 11l2 2'],
  lab: ['M9 3h6M10 3v6l-5 9a2 2 0 002 3h10a2 2 0 002-3l-5-9V3', 'M7.5 14h9'],
  doctor: ['M7 3v5a4 4 0 008 0V3M11 12v3a4 4 0 008 0v-2', 'M19 9a2 2 0 100 4 2 2 0 000-4z'],
  moon: ['M19 14a8 8 0 11-9-10 6.5 6.5 0 009 10z'],
  walk: ['M13 4h.01M11 21l2-6-3-3 1-5 3 3h3M10 7L7 9v3M9 15l-2 6'],
  pulse: ['M3 12h4l2-6 4 12 2.5-6H21'],
  note: ['M5 4h14v11l-5 5H5z', 'M19 15h-5v5M9 9h6M9 13h3'],
  mic: ['M12 4a2.5 2.5 0 00-2.5 2.5v5a2.5 2.5 0 005 0v-5A2.5 2.5 0 0012 4z', 'M6.5 11a5.5 5.5 0 0011 0M12 16.5V20'],
  receipt: ['M6 3h12v18l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5L6 21z', 'M9 8h6M9 12h6'],
  car: ['M4 16v-4l2-5h12l2 5v4z', 'M4 12h16M7 16v2M17 16v2'],
  box: ['M4 8h16v12H4zM3 4h18v4H3z', 'M10 12h4'],
  heart: ['M12 20s-8-4.6-8-10.4A4.4 4.4 0 0112 7a4.4 4.4 0 018 2.6C20 15.4 12 20 12 20z'],
  star: ['M12 4l2.5 5.2 5.5.8-4 4 1 5.6-5-2.7-5 2.7 1-5.6-4-4 5.5-.8z'],
  family: ['M8 5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM16.5 7a2 2 0 100 4 2 2 0 000-4z', 'M3.5 19c0-4 2-6 4.5-6s4.5 2 4.5 6M14.5 14c3-1 6 1 6 5'],
};

/** icon('pill') → SVG. Bez popisku je pro čtečky skrytá; s {label} se přečte. Neznámé jméno dá obecnou tečku. */
export function icon(name, { label, size } = {}) {
  const d = PATHS[name] ?? ['M12 12h.01'];
  return svg('svg', { class: `icon icon-${name}`, viewBox: '0 0 24 24', focusable: 'false', ...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': 'true' }), ...(size ? { style: { '--icon': size } } : {}) }, d.map(p => svg('path', { d: p })));
}

/** Znak aplikace: domek se srdcem ve stejném rámu jako FinTerm. */
export const logo = () => svg('svg', { class: 'logo', viewBox: '0 0 64 64', 'aria-hidden': 'true', focusable: 'false' },
  svg('rect', { x: 1, y: 1, width: 62, height: 62, rx: 13, fill: '#11161d', stroke: '#283241', 'stroke-width': 2 }),
  svg('path', { d: 'M13 31L32 14l19 17M18 27v22h28V27', fill: 'none', stroke: '#2962ff', 'stroke-width': 5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
  svg('circle', { cx: 32, cy: 36, r: 5, fill: '#f0a92e' }));
