// Vrstvy kalendáře z kolekcí jiných modulů. Jen se čtou a posílají do rozhraní, nic se z nich nekopíruje ani neukládá.
// Zdravotní návštěvy (část private) jen při otevřené části; chybějící modul = vrstva není k dispozici.
import { LockedError, cleanText, isDay, round2 } from '../../util.js';

const PER_LAYER = 1_000;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/;

const text = (v, n = 300) => (typeof v === 'string' && v.trim() ? cleanText(v).trim().replace(/\s+/g, ' ').slice(0, n) : null);
const join = (...parts) => parts.filter(Boolean).join(' · ') || null;
const overlaps = (day, endDay, from, to) => day <= to && endDay >= from;

const DEADLINE_KINDS = { doklad: 'Doklad', smlouva: 'Smlouva', pojisteni: 'Pojištění', auto: 'Auto', zdravi: 'Zdraví', zaruka: 'Záruka', platba: 'Platba', datovka: 'Datová schránka', jine: null };
const TRIP_KINDS = { let: 'Let', vlak: 'Vlak', autobus: 'Autobus', ubytovani: 'Ubytování', auto: 'Auto', akce: 'Akce', jine: 'Cesta' };
const HEALTH_TYPES = { navsteva: 'Návštěva lékaře', vysetreni: 'Vyšetření', hospitalizace: 'Hospitalizace', operace: 'Operace', nemoc: 'Nemoc', uraz: 'Úraz', jine: 'Zdravotní záznam' };

/** Místní čas cesty se nepřepočítává: z „2026-12-24T08:15“ (i s posunem) se vezme den a čas, jak jsou zapsané. */
function localPart(v) {
  const raw = typeof v === 'string' ? v : typeof v?.local === 'string' ? v.local : null;
  const m = raw ? LOCAL.exec(raw) : null;
  if (!m || !isDay(m[1])) return null;
  return { day: m[1], time: m[2] && HHMM.test(m[2]) ? m[2] : null, tz: typeof v?.tz === 'string' ? v.tz.slice(0, 64) : null };
}

export const LAYERS = [
  {
    id: 'terminy', label: 'Termíny', col: 'deadlines',
    map: d => {
      // splatnost účtu už ukazuje vrstva Platby
      if (d.state === 'skryto' || !isDay(d.date) || String(d.sourceKey ?? '').startsWith('ucet:')) return null;
      return {
        day: d.date, title: text(d.title) ?? text(d.neutral) ?? 'Termín', sub: DEADLINE_KINDS[d.kind] ?? null, done: d.state === 'hotovo',
        link: typeof d.link === 'string' && /^#\/[A-Za-z0-9/_?=&.-]{0,200}$/.test(d.link) ? d.link : '#/ukoly/terminy',
      };
    },
  },
  {
    id: 'ukoly', label: 'Úkoly', col: 'tasks',
    map: t => (isDay(t.due) ? { day: t.due, time: HHMM.test(t.dueTime ?? '') ? t.dueTime : null, title: text(t.title) ?? 'Úkol', sub: null, done: t.done === true, link: `#/ukoly/ukoly/${t.id}` } : null),
  },
  {
    id: 'platby', label: 'Platby', col: 'bills',
    map: b => {
      // návrh z e-mailu ani zrušený účet se nepočítá, dokud ho uživatel nepotvrdí
      if (!['kuhrade', 'zaplaceno'].includes(b.state) || !isDay(b.due)) return null;
      const amount = typeof b.amount === 'number' && Number.isFinite(b.amount) ? round2(b.amount) : null;
      return { day: b.due, title: text(b.vendor) ?? 'Účet', sub: b.state === 'zaplaceno' ? 'zaplaceno' : 'k úhradě', amount, currency: typeof b.currency === 'string' && /^[A-Z]{3}$/.test(b.currency) ? b.currency : null, done: b.state === 'zaplaceno', link: `#/vydaje/ucty/${b.id}` };
    },
  },
  {
    id: 'cesty', label: 'Cesty', col: 'tripItems',
    map: c => {
      if (c.state !== 'potvrzeno') return null;
      const s = localPart(c.start), e = localPart(c.end);
      if (!s) return null;
      const route = text(c.from, 80) && text(c.to, 80) ? `${text(c.from, 80)} → ${text(c.to, 80)}` : null;
      return {
        day: s.day, endDay: e && e.day >= s.day ? e.day : s.day, time: s.time, endTime: e?.time ?? null,
        title: text(c.title) ?? TRIP_KINDS[c.kind] ?? 'Cesta', sub: join(route, text(c.provider, 80)),
        tzNote: s.tz && s.tz !== 'Europe/Prague' && s.time ? `místní čas (${s.tz})` : null, done: false, link: '#/cesty',
      };
    },
  },
  {
    id: 'zdravi', label: 'Zdravotní návštěvy', col: 'healthEvents', private: true,
    map: z => {
      if (!isDay(z.date)) return null;
      return {
        day: z.date, endDay: isDay(z.endDate) && z.endDate >= z.date ? z.endDate : z.date,
        title: text(z.title) ?? HEALTH_TYPES[z.type] ?? 'Zdravotní záznam', sub: join(text(z.doctor, 120), text(z.facility, 120)), done: false, link: '#/zdravi/osa',
      };
    },
  },
];

/**
 * Položky cizích vrstev v rozsahu dnů [from, to] (včetně). → {items, layers:[{id, label, available, locked, count}]}
 * Položka: {id, layer, title, sub, day, endDay, time, endTime, done, link, …}.
 */
export function layerItems(ctx, from, to) {
  const items = [], layers = [];
  for (const L of LAYERS) {
    const col = ctx.col(L.col);
    const info = { id: L.id, label: L.label, available: !!col, locked: false, count: 0 };
    layers.push(info);
    if (!col) continue;
    if (L.private && ctx.vault.info().private !== 'open') { info.locked = true; continue; }
    let recs;
    try {
      recs = col.list();
    } catch (e) {
      if (e instanceof LockedError || e?.code === 'LOCKED') { info.locked = true; continue; }
      info.available = false;
      ctx.log(`kalendar: vrstva ${L.id} ${e?.code ?? e?.name ?? 'ERR'}`);
      continue;
    }
    for (const r of recs) {
      let v;
      try { v = L.map(r); } catch { v = null; }
      if (!v) continue;
      const endDay = v.endDay ?? v.day;
      if (!overlaps(v.day, endDay, from, to)) continue;
      items.push({ id: `${L.id}:${r.id}`, layer: L.id, time: null, endTime: null, ...v, endDay });
      if (++info.count >= PER_LAYER) break;
    }
  }
  return { items, layers };
}
