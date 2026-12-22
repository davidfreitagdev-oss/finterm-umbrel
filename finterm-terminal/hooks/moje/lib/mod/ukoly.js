// Úkoly (s opakováním) a hlídač termínů. Obojí v části `ops`. Termíny zakládají i jiné moduly přes ctx.api.terminy
// se stálým sourceKey; oznámení odchází jednou za každý předstih a stav je v kolekci, takže restart nic nezopakuje.
import { ConflictError, HttpError, LockedError, cleanText, diffDays, isDay, localDay, sha256hex } from '../util.js';
import {
  DEADLINE_KINDS, KIND_LABEL, LINK, TIME, check, delivered, neutralOf, nextDue, oneLine, plural, relDays, safeTitle, serializer, shortDay, tidy,
} from './ukoly/common.js';

const DEFAULT_LEAD = [30, 7, 1];
const CHECK_MINUTES = 30;
const TASK_DAYS_AHEAD = 3;
const DEADLINE_DAYS_AHEAD = 14;
const DONE_VISIBLE_DAYS = 30;
const MAX_TOGETHER = 10;

const SOURCE = {
  type: ['object', 'null'],
  properties: {
    type: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' },
    ref: { type: ['string', 'null'], maxLength: 200 },
    link: { type: ['string', 'null'], maxLength: 300, pattern: LINK },
  },
  required: ['type'],
};
// anchor = první termín řady; drží den v měsíci (31. 1. → 28. 2. → 31. 3.). Určuje ho server, ze vstupu se nepřebírá.
const REPEAT = {
  type: ['object', 'null'],
  properties: {
    every: { type: 'integer', minimum: 1, maximum: 365 },
    unit: { type: 'string', enum: ['den', 'tyden', 'mesic', 'rok'] },
    anchor: { type: ['string', 'null'], format: 'date' },
  },
  required: ['every', 'unit'],
};
const LEAD = { type: 'array', maxItems: 6, items: { type: 'integer', minimum: 0, maximum: 365 } };

const TASK = {
  type: 'object',
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    note: { type: ['string', 'null'], maxLength: 4000 },
    due: { type: ['string', 'null'], format: 'date' },
    dueTime: { type: ['string', 'null'], pattern: TIME },
    priority: { type: 'integer', minimum: 1, maximum: 3 },
    repeat: REPEAT,
    done: { type: 'boolean' },
    doneAt: { type: ['string', 'null'], format: 'datetime' },
    source: SOURCE,
  },
  required: ['title', 'done'],
};

// vstup z rozhraní: jen pole, která uživatel upravuje (původ a čas splnění určuje server)
const TASK_INPUT = {
  type: 'object',
  properties: Object.fromEntries(['title', 'note', 'due', 'dueTime', 'priority', 'repeat', 'done'].map(k => [k, TASK.properties[k]])),
  required: ['title'],
};

const DEADLINE_FIELDS = {
  // druh zdroje, obvykle s ID za dvojtečkou (doklad:<id>, prevence:<kód>); jediný termín modulu smí být jen druh (lekarnicka)
  sourceKey: { type: 'string', minLength: 3, maxLength: 160, pattern: '^[a-z][a-z0-9-]{1,30}(:[\\x21-\\x7e]{1,120})?$' },
  title: { type: 'string', minLength: 1, maxLength: 200 },
  neutral: { type: ['string', 'null'], maxLength: 120 },
  date: { type: 'string', format: 'date' },
  kind: { type: 'string', enum: DEADLINE_KINDS },
  // začátek období, ve kterém je čas termín vyřídit (prevence); po termínu je až po `date`
  from: { type: ['string', 'null'], format: 'date' },
  leadDays: LEAD,
  link: { type: ['string', 'null'], maxLength: 300, pattern: LINK },
};
const DEADLINE = {
  type: 'object',
  properties: {
    ...DEADLINE_FIELDS,
    state: { type: 'string', enum: ['aktivni', 'hotovo', 'skryto'] },
    note: { type: ['string', 'null'], maxLength: 2000 },
    manual: { type: 'boolean' },
    leadCustom: { type: 'boolean' },
    notified: LEAD,
    notifiedFor: { type: ['string', 'null'], format: 'date' },
    doneAt: { type: ['string', 'null'], format: 'datetime' },
  },
  required: ['sourceKey', 'title', 'date', 'kind', 'leadDays', 'state'],
};
// Změny termínů přijaté při zavřené části: použijí se po otevření (poslední změna stejného klíče platí).
const QUEUE = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['upsert', 'remove'] },
    sourceKey: DEADLINE_FIELDS.sourceKey,
    data: { type: ['object', 'null'], properties: DEADLINE_FIELDS },
  },
  required: ['op', 'sourceKey'],
};

// vstupy tras
const NEW_DEADLINE = {
  type: 'object',
  properties: {
    title: DEADLINE_FIELDS.title, neutral: DEADLINE_FIELDS.neutral, date: DEADLINE_FIELDS.date, kind: DEADLINE_FIELDS.kind, leadDays: LEAD,
    note: { type: ['string', 'null'], maxLength: 2000 },
  },
  required: ['title', 'date', 'kind'],
};
const EDIT_DEADLINE = {
  type: 'object',
  properties: { ...NEW_DEADLINE.properties, rev: { type: 'integer', minimum: 1 }, state: DEADLINE.properties.state },
  required: ['rev'],
};
const STATE_BODY = { type: 'object', properties: { state: DEADLINE.properties.state }, required: ['state'] };

/** Stálé ID termínu podle klíče zdroje: opakované uložení přepíše týž záznam. */
export const deadlineId = sourceKey => sha256hex(`moje/termin|${sourceKey}`).slice(0, 32);

const notFound = () => new HttpError(404, 'Záznam neexistuje.', { code: 'NOT_FOUND' });
const uniqLead = list => [...new Set(list)].sort((a, b) => b - a);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export default {
  name: 'ukoly',
  init(ctx) {
    const { clock } = ctx;
    const now = () => new Date(clock()).toISOString();
    const today = () => localDay(clock());
    const privateOpen = () => ctx.vault.info().private === 'open';

    ctx.collection('tasks', { comp: 'ops', schema: TASK, trash: true });
    ctx.collection('deadlines', { comp: 'ops', schema: DEADLINE, trash: true, index: { sourceKey: true } });
    ctx.collection('deadlineQueue', { comp: 'ops', schema: QUEUE });
    const tasks = () => ctx.col('tasks');
    const deadlines = () => ctx.col('deadlines');

    // ───────── úkoly ─────────

    /** Kotva řady zůstává, dokud uživatel nezmění termín ani krok opakování; jinak začíná od nového termínu. */
    function repeatOf(obj, old) {
      if (!obj.repeat) return null;
      const { every, unit } = obj.repeat;
      const due = obj.due ?? null;
      const keep = old?.repeat && old.repeat.every === every && old.repeat.unit === unit && (old.due ?? null) === due;
      return { every, unit, anchor: keep ? old.repeat.anchor ?? old.due ?? null : due };
    }

    function cleanTask(obj, old) {
      check(TASK_INPUT, obj);
      const done = obj.done === true;
      return {
        title: oneLine(obj.title, 200) ?? '',
        note: tidy(obj.note, 4000),
        due: obj.due ?? null,
        dueTime: obj.due ? obj.dueTime ?? null : null,
        priority: obj.priority ?? 2,
        repeat: repeatOf(obj, old),
        done,
        doneAt: done ? (old?.done ? old.doneAt ?? now() : now()) : null,
        // původ určuje jen server (ukoly.add), z rozhraní se nepřebírá
        source: old?.source ?? null,
      };
    }

    /**
     * Opakovaný úkol: po splnění vznikne další výskyt, ze každého výskytu nejvýš jeden. Vrácení a nové splnění
     * kteréhokoli (i staršího) výskytu nic nezdvojí: rozhoduje, zda už nějaký úkol (otevřený, hotový i v koši)
     * vznikl z tohoto výskytu. Termín se počítá od kotvy řady, aby se den v měsíci neposouval.
     */
    async function spawnNext(t) {
      const fromThis = r => r.source?.type === 'opakovani' && r.source.ref === t.id;
      if (tasks().list(fromThis).length || tasks().list(fromThis, { deleted: true }).length) return;
      const day = today();
      const anchor = isDay(t.repeat.anchor) ? t.repeat.anchor : t.due ?? day;
      const after = t.due && t.due > day ? t.due : day;
      const due = nextDue(anchor, t.repeat, after);
      const repeat = { every: t.repeat.every, unit: t.repeat.unit, anchor };
      await tasks().put({ title: t.title, note: t.note ?? null, due, dueTime: t.dueTime ?? null, priority: t.priority ?? 2, repeat, done: false, doneAt: null, source: { type: 'opakovani', ref: t.id, link: null } });
    }
    // splnění přes trasu i přes úpravu záznamu spouští totéž; souběžné volání čeká na jediné založení
    const spawning = new Map();
    function ensureNext(t) {
      if (!spawning.has(t.id)) spawning.set(t.id, spawnNext(t).finally(() => spawning.delete(t.id)));
      return spawning.get(t.id);
    }
    ctx.on('change:tasks', ({ before, after }) => {
      if (!before || before.done || !after?.done || after.deletedAt || !after.repeat) return undefined;
      return ensureNext(after).catch(e => { if (!(e instanceof LockedError)) ctx.log(`ukoly: opakování ${e?.code ?? e?.name}`); });
    });

    async function setDone(id, done) {
      const t = tasks().get(id);
      if (!t || t.deletedAt) throw notFound();
      if (t.done === done) return t;
      const r = await tasks().patch(id, { done, doneAt: done ? now() : null });
      // odpověď až s dalším výskytem, aby ho rozhraní po obnovení hned ukázalo
      if (done && r.repeat) await ensureNext(r).catch(e => { if (!(e instanceof LockedError)) ctx.log(`ukoly: opakování ${e?.code ?? e?.name}`); });
      return r;
    }

    /**
     * ctx.api.ukoly.add – úkol z jiné části aplikace; stejný zdroj podruhé vrátí už založený otevřený úkol.
     * Volání se stejným zdrojem běží po jednom, jinak by souběžná volání založila úkol vícekrát.
     */
    const bySource = serializer();
    async function addTask({ title, due = null, note = null, source = null } = {}) {
      const rec = { title: oneLine(title, 200), note: tidy(note, 4000), due: isDay(due) ? due : null, dueTime: null, priority: 2, repeat: null, done: false, doneAt: null, source: source ? { type: source.type, ref: source.ref == null ? null : String(source.ref), link: source.link ?? null } : null };
      check(TASK, rec);
      if (!rec.source?.ref) return tasks().put(rec);
      return bySource(`${rec.source.type}|${rec.source.ref}`, async () => {
        try {
          const found = tasks().list(r => !r.done && r.source?.type === rec.source.type && r.source.ref === rec.source.ref)[0];
          if (found) return found;
        } catch (e) { if (!(e instanceof LockedError)) throw e; }
        return tasks().put(rec);
      });
    }

    ctx.crud('/api/tasks', 'tasks', {
      list: (req, items) => {
        if (req.query.get('vse') === '1' || req.query.get('smazane') === '1') return items;
        const since = new Date(clock() - DONE_VISIBLE_DAYS * 86_400_000).toISOString();
        return items.filter(t => !t.done || (t.doneAt ?? t.updatedAt) >= since);
      },
      before: (obj, _req, old) => cleanTask(obj, old),
    });
    ctx.route('POST', '/api/tasks/:id/hotovo', async req => setDone(req.params.id, true), { comp: 'ops' });
    ctx.route('POST', '/api/tasks/:id/znovu', async req => setDone(req.params.id, false), { comp: 'ops' });

    ctx.route('GET', '/api/ukoly/pocet', async () => {
      const d = today();
      const open = tasks().list(t => !t.done);
      const soon = deadlines().list(x => x.state === 'aktivni' && diffDays(d, x.date) <= 7);
      return {
        open: open.length,
        overdue: open.filter(t => t.due && t.due < d).length,
        today: open.filter(t => t.due === d).length,
        deadlines: soon.length,
      };
    }, { comp: 'ops' });

    // ───────── termíny ─────────

    function normalize(input) {
      if (!input || typeof input !== 'object') throw new HttpError(422, 'Chybí údaje termínu.', { code: 'INVALID' });
      const d = {
        sourceKey: typeof input.sourceKey === 'string' ? input.sourceKey.trim() : input.sourceKey,
        title: oneLine(input.title, 200),
        neutral: oneLine(input.neutral, 120),
        date: input.date,
        kind: DEADLINE_KINDS.includes(input.kind) ? input.kind : 'jine',
        from: isDay(input.from) && input.from < input.date ? input.from : null,
        // prázdný seznam = bez upozornění; chybějící = výchozí 30, 7 a 1 den
        leadDays: uniqLead(Array.isArray(input.leadDays) ? input.leadDays : DEFAULT_LEAD),
        link: typeof input.link === 'string' && input.link ? input.link : null,
      };
      return check({ type: 'object', properties: DEADLINE_FIELDS, required: ['sourceKey', 'title', 'date', 'kind', 'leadDays'] }, d);
    }

    /** Termín z jiného modulu. Stejné datum = stav i odeslaná oznámení zůstanou; nové datum = nový běh od začátku. */
    async function applyUpsert(d) {
      const id = deadlineId(d.sourceKey);
      const prev = deadlines().get(id);
      const sameDate = prev?.date === d.date;
      const rec = {
        id, ...d,
        leadDays: prev?.leadCustom ? prev.leadDays : d.leadDays,
        leadCustom: prev?.leadCustom ?? false,
        state: prev && sameDate ? prev.state : 'aktivni',
        note: prev?.note ?? null,
        manual: false,
        notified: prev && sameDate && prev.notifiedFor === d.date ? prev.notified ?? [] : [],
        notifiedFor: d.date,
        doneAt: prev && sameDate ? prev.doneAt ?? null : null,
      };
      if (prev) {
        const { rev: _r, createdAt: _c, updatedAt: _u, deletedAt: _d, ...old } = prev;
        if (same(Object.fromEntries(Object.keys(rec).map(k => [k, old[k] ?? null])), Object.fromEntries(Object.keys(rec).map(k => [k, rec[k] ?? null])))) return prev;
      }
      return deadlines().put(rec);
    }

    async function applyRemove(sourceKey) {
      const id = deadlineId(sourceKey);
      if (!deadlines().get(id)) return false;
      // zdroj zanikl: smazat úplně, aby se při případném návratu zdroje termín založil znovu
      return deadlines().purge(id);
    }

    /** Je část otevřená a načtená? Jinak jde změna do fronty, která se použije po otevření. */
    function readable() {
      try { deadlines().count(); return true; } catch (e) { if (e instanceof LockedError) return false; throw e; }
    }

    async function upsert(input) {
      const d = normalize(input);
      if (!readable()) {
        await ctx.col('deadlineQueue').put({ id: deadlineId(d.sourceKey), op: 'upsert', sourceKey: d.sourceKey, data: d });
        return { id: deadlineId(d.sourceKey), queued: true };
      }
      return applyUpsert(d);
    }

    async function remove(sourceKey) {
      const key = normalize({ sourceKey, title: 'x', date: '2000-01-01' }).sourceKey;
      if (!readable()) {
        await ctx.col('deadlineQueue').put({ id: deadlineId(key), op: 'remove', sourceKey: key, data: null });
        return true;
      }
      return applyRemove(key);
    }

    let draining = null;
    async function drainQueue() {
      const q = ctx.col('deadlineQueue');
      for (const item of q.list().sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1))) {
        try {
          if (item.op === 'upsert' && item.data) await applyUpsert(normalize(item.data));
          else if (item.op === 'remove') await applyRemove(item.sourceKey);
        } catch (e) {
          if (e instanceof LockedError) return;
          ctx.log(`ukoly: fronta termínů ${e?.code ?? e?.name}`);
        }
        await q.del(item.id);
      }
    }
    const drain = () => {
      if (!readable()) return undefined;
      draining ??= drainQueue().catch(e => { if (!(e instanceof LockedError)) ctx.log(`ukoly: fronta ${e?.code ?? e?.name}`); }).finally(() => { draining = null; });
      return draining;
    };
    ctx.on('open:ops', drain);
    ctx.on('change:deadlineQueue', ({ after }) => (after ? Promise.resolve().then(drain) : undefined));

    ctx.api.terminy = { upsert, remove };
    ctx.api.ukoly = { add: addTask };

    const liveDeadline = id => {
      const d = deadlines().get(id);
      if (!d || d.deletedAt) throw notFound();
      return d;
    };

    ctx.route('GET', '/api/terminy', async req => deadlines().list({ deleted: req.query.get('smazane') === '1' }), { comp: 'ops' });

    ctx.route('POST', '/api/terminy', async req => {
      const b = check(NEW_DEADLINE, req.body);
      const sourceKey = `rucne:${sha256hex(`${now()}|${Math.random()}`).slice(0, 24)}`;
      const d = normalize({ ...b, sourceKey, link: null });
      return deadlines().put({ id: deadlineId(sourceKey), ...d, state: 'aktivni', note: tidy(b.note, 2000), manual: true, leadCustom: Array.isArray(b.leadDays), notified: [], notifiedFor: d.date, doneAt: null });
    }, { comp: 'ops' });

    ctx.route('PUT', '/api/terminy/:id', async req => {
      const b = check(EDIT_DEADLINE, req.body);
      const old = liveDeadline(req.params.id);
      if (old.rev !== b.rev) throw new ConflictError();
      const next = { ...old };
      if (!old.manual) {
        // termín spravuje jiná část aplikace: název, datum a druh se mění tam, tady jen předstih, stav a poznámka
        for (const k of ['title', 'date', 'kind', 'neutral']) {
          if (b[k] !== undefined && (k === 'title' || k === 'neutral' ? oneLine(b[k], 200) : b[k]) !== (old[k] ?? null)) {
            throw new HttpError(422, 'Tento termín vznikl jinde v aplikaci. Název a datum změňte u jeho zdroje.', { code: 'MANAGED', field: k });
          }
        }
      } else {
        if (b.title !== undefined) next.title = oneLine(b.title, 200);
        if (b.neutral !== undefined) next.neutral = oneLine(b.neutral, 120);
        if (b.kind !== undefined) next.kind = b.kind;
        if (b.date !== undefined && b.date !== old.date) { next.date = b.date; next.notified = []; next.notifiedFor = b.date; }
      }
      if (b.leadDays !== undefined) { next.leadDays = uniqLead(b.leadDays); next.leadCustom = true; }
      if (b.note !== undefined) next.note = tidy(b.note, 2000);
      if (b.state !== undefined && b.state !== old.state) { next.state = b.state; next.doneAt = b.state === 'hotovo' ? now() : null; }
      const { rev, createdAt: _c, updatedAt: _u, ...rec } = next;
      return deadlines().put(rec, { rev });
    }, { comp: 'ops' });

    ctx.route('POST', '/api/terminy/:id/stav', async req => {
      const { state } = check(STATE_BODY, req.body);
      const old = liveDeadline(req.params.id);
      if (old.state === state) return old;
      return deadlines().patch(old.id, { state, doneAt: state === 'hotovo' ? now() : null });
    }, { comp: 'ops' });

    ctx.route('DELETE', '/api/terminy/:id', async req => { liveDeadline(req.params.id); await deadlines().del(req.params.id); return { ok: true }; }, { comp: 'ops' });
    ctx.route('POST', '/api/terminy/:id/obnovit', async req => {
      if (!deadlines().get(req.params.id)?.deletedAt) throw notFound();
      return deadlines().restore(req.params.id);
    }, { comp: 'ops' });
    ctx.route('DELETE', '/api/terminy/:id/natrvalo', async req => {
      if (!deadlines().get(req.params.id)?.deletedAt) throw notFound();
      await deadlines().purge(req.params.id);
      return { ok: true };
    }, { comp: 'ops', sudo: true });

    // ───────── oznámení termínů ─────────

    /** Text upozornění: jen neutrální popis a kdy, nikdy název termínu. */
    const bodyOf = (d, left) => `${neutralOf(d)}: ${relDays(left)}`;

    async function notifyDeadlines() {
      // Hranice předstihu se překračuje o půlnoci, tedy v tiché době: nic neoznačovat a poslat po jejím konci
      // jedním upozorněním (tichou dobu určuje jádro, ctx.notify.quiet).
      if (ctx.notify.quiet?.(clock()) === true) return;
      const day = today();
      const hits = [];
      for (const d of deadlines().list(x => x.state === 'aktivni')) {
        const left = diffDays(day, d.date);
        if (left < 0) continue;
        const sent = d.notifiedFor === d.date ? d.notified ?? [] : [];
        const due = d.leadDays.filter(l => left <= l && !sent.includes(l));
        if (due.length) hits.push({ d, left, before: sent, after: uniqLead([...sent, ...due]) });
      }
      if (!hits.length) return;
      hits.sort((a, b) => a.left - b.left);
      const batch = hits.slice(0, MAX_TOGETHER);
      // zapsat předem: pád nebo restart během odesílání nesmí upozornění zopakovat
      for (const h of batch) await deadlines().patch(h.d.id, { notified: h.after, notifiedFor: h.d.date });
      const one = batch.length === 1;
      const body = one ? bodyOf(batch[0].d, batch[0].left) : `Blíží se ${plural(batch.length, 'termín', 'termíny', 'termínů')}, nejbližší ${relDays(batch[0].left)}`;
      const detail = batch.map(h => `${cleanText(h.d.title)} – ${relDays(h.left)}`).join('\n');
      const r = await ctx.notify('termin', { title: 'Termíny', body, detail, dedupe: batch.map(h => `${h.d.id}:${h.d.date}:${h.after.join(',')}`).join('|') });
      if (!delivered(r)) {
        // kanál nefunguje, nastavení je zamčené nebo jádro upozornění odložilo: zkusit znovu při dalším běhu;
        // stejný klíč dedupe zajistí, že už odeslané upozornění nepřijde podruhé
        for (const h of batch) await deadlines().patch(h.d.id, { notified: h.before, notifiedFor: h.d.date }).catch(() => {});
      }
    }
    ctx.every('ukoly.terminy', CHECK_MINUTES, notifyDeadlines, { comp: 'ops' });

    // ───────── Dnes a hledání ─────────

    // den ukazuje Dnes samo (pole date), podtitul nese jen to, co v něm není
    function taskSub(t, left) {
      const parts = [left < 0 ? 'po termínu' : null, t.dueTime ? `v ${t.dueTime}` : null, t.priority === 1 ? 'důležité' : null, t.repeat ? 'opakuje se' : null].filter(Boolean);
      return parts.length ? parts.join(' · ') : null;
    }

    ctx.today(() => {
      const day = today();
      const items = [];
      for (const t of tasks().list(r => !r.done && r.due)) {
        const left = diffDays(day, t.due);
        if (left > TASK_DAYS_AHEAD) continue;
        items.push({
          id: `ukol:${t.id}`, kind: 'ukol', title: t.title, sub: taskSub(t, left), date: t.due,
          urgency: left < 0 ? 3 : left === 0 ? 2 : 1, link: `#/ukoly/ukoly/${t.id}`,
          action: { label: 'Hotovo', method: 'POST', path: `/tasks/${t.id}/hotovo`, done: 'Úkol je hotový.', icon: 'check' },
        });
      }
      const open = privateOpen();
      for (const d of deadlines().list(x => x.state === 'aktivni')) {
        const left = diffDays(day, d.date);
        const running = left >= 0 && !!d.from && d.from <= day;
        if (left > DEADLINE_DAYS_AHEAD && !running) continue;
        // Splatnost účtu hlásí Účty („Zaplaceno“) a docházející lék Zdraví (jen s otevřenou soukromou částí). Druhá položka
        // s „Vyřízeno“ by uzavřela jen termín a účet by zůstal nezaplacený.
        if (d.sourceKey.startsWith('ucet:') || (open && d.sourceKey.startsWith('lek:'))) continue;
        items.push({
          id: `termin:${d.id}`, kind: 'termin', title: safeTitle(d, open), sub: `${KIND_LABEL[d.kind]} · ${left < 0 ? 'po termínu, ' : running ? `je čas od ${shortDay(d.from, day)}, nejpozději ` : ''}${shortDay(d.date, day)}`, date: d.date,
          urgency: left < 0 ? 3 : left <= 1 ? 2 : left <= 7 || running ? 1 : 0, link: d.link ?? `#/ukoly/terminy/${d.id}`,
          action: { label: 'Vyřízeno', method: 'POST', path: `/terminy/${d.id}/stav`, body: { state: 'hotovo' }, done: 'Termín je vyřízený.', icon: 'check' },
        });
      }
      return items;
    });

    ctx.searchable('tasks', t => ({ title: t.title, text: t.note ?? '', date: t.due ?? null, kind: 'ukol', link: `#/ukoly/ukoly/${t.id}` }));
    ctx.searchable('deadlines', d => ({ title: safeTitle(d), text: d.kind === 'zdravi' ? '' : d.note ?? '', date: d.date, kind: 'termin', link: `#/ukoly/terminy/${d.id}` }));
  },
};
