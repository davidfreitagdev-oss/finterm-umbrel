// Cesty: položky z potvrzení (let, vlak, autobus, ubytování, auto, akce) a cesty, které je spojují. Vše v části `ops`.
// Co přijde z cizího textu (e-mail, soubor, AI), je návrh a do cesty se počítá až po potvrzení uživatelem.
// Kontrola dokladů a pojištění čte Dokumenty (část private) jen při odemčení a nic z nich neukládá.
// Syrové zdroje (e-mail, HTML, .ics, .pkpass, soubor) se rozebírají mimo hlavní vlákno přes ctx.offload (lib/travel/index.js), aby velký
// nebo nepřátelský e-mail nezastavil server.
import { HttpError, LockedError, cleanText, diffDays, isDay, localDay } from '../util.js';
import { validate } from '../schema.js';
import * as travel from '../travel.js';
import { createTravelParser } from '../travel/index.js';

const { KINDS, STATES, VIA, KIND_LABEL, UNSURE_FIELDS, startDay, tripRange } = travel;
const ITEMS = 'tripItems';
const TRIPS = 'trips';
const CANCELS = 'tripCancels'; // zrušení, ke kterému ještě nepřišla rezervace (jen klíč a původ)
const CANCEL_DAYS = 400;
const SOURCES = ['mail', 'soubor', 'dokument', 'rucne', 'ai', 'jine'];
const MAX_FILE = travel.LIMIT.file;

const str = (max, extra = {}) => ({ type: ['string', 'null'], maxLength: max, ...extra });
const LOCAL = '^\\d{4}-\\d{2}-\\d{2}(T([01]\\d|2[0-3]):[0-5]\\d)?$';
const TIME = {
  type: 'object',
  properties: {
    local: { type: 'string', pattern: LOCAL },
    offset: { type: ['string', 'null'], pattern: '^(Z|[+-](0\\d|1[0-4]):[0-5]\\d)$' },
    tz: { type: ['string', 'null'], maxLength: 64, pattern: '^[A-Za-z][A-Za-z0-9_+\\-/]{1,63}$' },
  },
  required: ['local'],
};
const CODE = str(8, { pattern: '^[A-Z0-9]{2,8}$' });
const ID = { type: ['string', 'null'], format: 'id' };
const SOURCE = { type: 'object', properties: { type: { type: 'string', enum: SOURCES }, ref: str(200), via: { type: ['string', 'null'], enum: VIA } }, required: ['type'] };
const FIELDS = {
  kind: { type: 'string', enum: KINDS },
  title: { type: 'string', minLength: 1, maxLength: 200 },
  provider: str(120), number: str(40), code: str(60),
  start: TIME, end: { ...TIME, type: ['object', 'null'] },
  from: str(200), fromCode: CODE, to: str(200), toCode: CODE,
  address: str(300), phone: str(60), seat: str(80),
  persons: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 120 } },
  price: { type: ['object', 'null'], properties: { amount: { type: 'number', minimum: 0, maximum: 1e9 }, currency: { type: 'string', pattern: '^[A-Z]{3}$' } }, required: ['amount', 'currency'] },
  url: str(1000, { pattern: '^https://[^\\s<>"\']+$' }),
  note: str(2000),
};
const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    ...FIELDS,
    tripId: ID,
    state: { type: 'string', enum: STATES },
    unsure: { type: 'array', maxItems: 20, items: { type: 'string', enum: UNSURE_FIELDS } },
    source: SOURCE,
    docIds: { type: 'array', maxItems: 20, items: { type: 'string', format: 'id' } },
    key: str(16, { pattern: '^[0-9a-f]{16}$' }),
    evidence: str(8000),
    change: {
      type: ['object', 'null'],
      properties: { state: { type: ['string', 'null'], enum: STATES }, fields: { type: 'object', properties: FIELDS }, source: SOURCE, at: { type: 'string', format: 'datetime' } },
      required: ['at'],
    },
  },
  required: ['kind', 'title', 'start', 'state', 'source'],
};
const TRIP_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string', minLength: 1, maxLength: 120 }, from: { type: ['string', 'null'], format: 'date' }, to: { type: ['string', 'null'], format: 'date' }, note: str(2000) },
  required: ['title'],
};
// nahrání potvrzení: tělo = bajty souboru (application/octet-stream, limit a souběh hlídá jádro), název v X-File-Name
const IMPORT_QUERY = { type: 'object', properties: { ulozit: { type: 'string', enum: ['0', '1'] }, comp: { type: 'string', enum: ['ops'] } } };
const CANCEL_SCHEMA = {
  type: 'object',
  properties: { key: { type: 'string', pattern: '^[0-9a-f]{16}$' }, source: SOURCE, at: { type: 'string', format: 'datetime' } },
  required: ['key', 'source', 'at'],
};
const CONFIRM = { type: 'object', properties: { fields: { type: 'object', properties: FIELDS }, tripId: ID, accept: { type: 'boolean' } } };
const GROUP = {
  type: 'object',
  properties: { tripId: ID, title: { type: ['string', 'null'], minLength: 1, maxLength: 120 }, itemIds: { type: 'array', maxItems: 200, items: { type: 'string', format: 'id' } } },
  required: ['itemIds'],
};
// pole, která novější potvrzení smí doplnit nebo navrhnout ke změně
const MERGE = ['title', 'provider', 'number', 'code', 'start', 'end', 'from', 'fromCode', 'to', 'toCode', 'address', 'phone', 'seat', 'price', 'url', 'persons'];

function check(schema, value) {
  const { ok, errors } = validate(schema, value);
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
}

const empty = v => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const sameTime = (a, b) => (!a && !b) || (!!a && !!b && a.local === b.local && (!a.offset || !b.offset || a.offset === b.offset));
const same = (f, a, b) => (f === 'start' || f === 'end' ? sameTime(a, b) : JSON.stringify(a ?? null) === JSON.stringify(b ?? null));
const plural = (n, one, few, many) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
const czDay = travel.czechDay;
const clock = t => (t?.local?.length > 10 ? `${Number(t.local.slice(11, 13))}:${t.local.slice(14, 16)}` : null);
const relDay = (day, today) => {
  const d = diffDays(today, day);
  return d === 0 ? 'dnes' : d === 1 ? 'zítra' : d === -1 ? 'včera' : d > 0 ? `za ${plural(d, 'den', 'dny', 'dní')}` : czDay(day);
};
/** Popis položky jedním řádkem: „let XV 110 Praha → Lisabon v 6:15“. */
const describe = it => `${KIND_LABEL[it.kind].toLowerCase()} ${it.title}${clock(it.start) ? ` v ${clock(it.start)}` : ''}`;

export default {
  name: 'cesty',
  init(ctx) {
    const items = ctx.collection(ITEMS, { comp: 'ops', schema: ITEM_SCHEMA, trash: true, index: { tripId: true, key: true, state: true } });
    const trips = ctx.collection(TRIPS, { comp: 'ops', schema: TRIP_SCHEMA, trash: true });
    const cancels = ctx.collection(CANCELS, { comp: 'ops', schema: CANCEL_SCHEMA });
    const parser = createTravelParser(ctx.offload);
    const today = () => localDay(ctx.clock());
    const nowIso = () => new Date(ctx.clock()).toISOString();
    const notFound = () => new HttpError(404, 'Záznam neexistuje.', { code: 'NOT_FOUND' });
    const liveItem = id => { const r = items.get(id); if (!r || r.deletedAt) throw notFound(); return r; };
    const liveTrip = id => { const r = trips.get(id); if (!r || r.deletedAt) throw notFound(); return r; };
    const tripOk = id => { const t = id ? trips.get(id) : null; return !!t && !t.deletedAt; };
    const sortItems = list => list.sort((a, b) => travel.instant(a.start) - travel.instant(b.start) || a.start.local.localeCompare(b.start.local));
    const pending = it => it.state === 'navrh' || !!it.change;

    function checkTimes(obj) {
      if (!travel.validLocal(obj.start?.local)) throw new HttpError(422, 'Zadejte platné datum začátku.', { code: 'INVALID', field: 'start' });
      if (obj.end && !travel.validLocal(obj.end.local)) throw new HttpError(422, 'Zadejte platné datum konce.', { code: 'INVALID', field: 'end' });
      if (obj.end && diffDays(obj.end.local.slice(0, 10), obj.start.local.slice(0, 10)) > 1) throw new HttpError(422, 'Konec je před začátkem.', { code: 'INVALID', field: 'end' });
      for (const f of ['start', 'end']) if (obj[f]?.tz && !travel.validZone(obj[f].tz)) throw new HttpError(422, 'Neznámé časové pásmo.', { code: 'INVALID', field: f });
    }
    /** Nově zadaná cesta musí existovat. Nezměněný odkaz na cestu v koši zůstává, aby po obnovení cesty položky nechyběly. */
    function checkTrip(id, old = null) {
      if (id && id !== old && !tripOk(id)) throw new HttpError(422, 'Taková cesta neexistuje.', { code: 'INVALID', field: 'tripId' });
    }

    /* ---------- CRUD ---------- */

    ctx.crud('/api/cesty-polozky', ITEMS, {
      list: (_req, list) => sortItems(list),
      before(obj, _req, old) {
        const out = { ...obj };
        if (old) {
          // původ, klíč a originál mění jen server
          Object.assign(out, { source: old.source, key: old.key ?? null, evidence: old.evidence ?? null });
          if (!('docIds' in obj)) out.docIds = old.docIds ?? [];
          out.change = obj.change === null ? null : old.change ?? null;
          if (!('unsure' in obj)) out.unsure = old.unsure ?? [];
          if (out.state === 'potvrzeno' && old.state !== 'potvrzeno') out.unsure = [];
        } else {
          Object.assign(out, { source: { type: 'rucne', ref: null, via: 'rucne' }, state: obj.state === 'zruseno' ? 'zruseno' : 'potvrzeno', unsure: [], change: null, evidence: null, docIds: Array.isArray(obj.docIds) ? obj.docIds : [] });
        }
        out.tripId ??= null;
        checkTimes(out);
        checkTrip(out.tripId, old?.tripId ?? null);
        out.key ??= travel.itemKey(out);
        return out;
      },
    });
    ctx.crud('/api/cesty', TRIPS, {
      before(obj) {
        if (isDay(obj.from) && isDay(obj.to) && obj.to < obj.from) throw new HttpError(422, 'Konec cesty je před začátkem.', { code: 'INVALID', field: 'to' });
        return { ...obj, title: cleanText(String(obj.title ?? '')).trim(), from: obj.from ?? null, to: obj.to ?? null, note: obj.note ?? null };
      },
    });

    /* ---------- návrhy od jiných modulů a ze souborů ---------- */

    const toBuffer = v => (Buffer.isBuffer(v) ? v : v instanceof Uint8Array ? Buffer.from(v) : typeof v === 'string' ? Buffer.from(v, 'utf8') : null);
    const docIdsOf = x => (Array.isArray(x.docIds) ? x.docIds : []).filter(d => typeof d === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(d)).slice(0, 20);
    /** Syrový zdroj pro rozbor ve vlákně, null = hotová položka, undefined = nepoužitelný nebo příliš velký zdroj. */
    function rawOf(x) {
      const raw = x.eml ?? x.mail;
      if (raw !== undefined) { const b = toBuffer(raw); return b?.length && b.length <= MAX_FILE ? { eml: b } : undefined; }
      if (typeof x.html === 'string') return x.html.length <= MAX_FILE ? { html: x.html } : undefined;
      if (typeof x.ics === 'string') return x.ics.length <= MAX_FILE ? { ics: x.ics } : undefined;
      if (x.pkpass !== undefined) {
        const b = typeof x.pkpass === 'string' ? Buffer.from(x.pkpass, 'base64') : toBuffer(x.pkpass);
        return b?.length && b.length <= MAX_FILE ? { pkpass: b } : undefined;
      }
      if (x.file && typeof x.file === 'object') {
        const b = toBuffer(x.file.buffer);
        return b?.length && b.length <= MAX_FILE ? { file: { name: String(x.file.name ?? '').slice(0, 200), buffer: b } } : undefined;
      }
      return null;
    }

    // Rozbor neproběhl kvůli zátěži (BUSY) nebo zastavení serveru (ABORTED): dočasný stav, jako u Datovky 503 BUSY.
    const busy = e => e?.name === 'TravelParseError' && (e.code === 'BUSY' || e.code === 'ABORTED');
    const busyError = () => new HttpError(503, 'Server teď zpracovává jiné soubory. Zkuste to za chvíli.', { code: 'BUSY' });

    /** Vstup → hotové položky. Syrové zdroje ({eml|html|ics|pkpass|file}) se rozeberou ve vlákně, ostatní jsou položky. */
    async function collect(list, now) {
      const slots = (Array.isArray(list) ? list : [list]).slice(0, travel.LIMIT.items).filter(x => x && typeof x === 'object' && !Array.isArray(x)).map(x => ({ x, raw: rawOf(x) }));
      const raws = slots.filter(sl => sl.raw);
      let parsed = [];
      if (raws.length) {
        try { parsed = await parser.parse(raws.map(sl => sl.raw), { now }); } catch (e) {
          ctx.log(`cesty: rozbor ${e?.code ?? e?.name ?? 'ERR'}`);
          // plná fronta rozborů nebo zastavení serveru: chyba, ne „nic nenalezeno“, aby volající (Pošta) zprávu neodškrtl
          if (busy(e)) throw busyError();
          parsed = [];
        }
      }
      const found = [];
      let k = 0;
      for (const sl of slots) {
        if (sl.raw === undefined) continue;
        if (sl.raw === null) { const it = travel.normalizeItem(sl.x); if (it) found.push(it); continue; }
        const docIds = docIdsOf(sl.x);
        for (const it of parsed[k] ?? []) if (it) found.push({ ...it, docIds });
        k++;
      }
      return found;
    }

    /** Jedna položka → {r: created|updated|changed|duplicate|skipped|orphan, id}. */
    async function merge(it, src) {
      const source = { type: src.type, ref: src.ref, via: src.type === 'ai' ? 'ai' : it.via ?? null };
      const cur = items.by('key', it.key)[0];
      if (!cur) {
        // zahozený návrh se nevrací
        if (items.by('key', it.key, { deleted: true }).length) return { r: 'skipped' };
        // zrušení, ke kterému rezervace ještě nepřišla: zapamatuje se a pozdější rezervace přijde rovnou se zrušením k potvrzení
        if (it.state === 'zruseno') {
          await cancels.put({ id: it.key, key: it.key, source, at: nowIso() });
          return { r: 'orphan' };
        }
        const gone = cancels.get(it.key);
        const fields = Object.fromEntries(Object.keys(FIELDS).map(f => [f, it[f] ?? null]));
        const rec = await items.put({
          ...fields, persons: it.persons ?? [], tripId: null, state: 'navrh', unsure: it.unsure ?? [], source, docIds: it.docIds ?? [], key: it.key, evidence: it.evidence ?? null,
          change: gone ? { state: 'zruseno', fields: {}, source: gone.source, at: gone.at } : null,
        });
        if (gone) await cancels.del(gone.id);
        return { r: 'created', id: rec.id };
      }
      const docIds = [...new Set([...(cur.docIds ?? []), ...(it.docIds ?? [])])].slice(0, 20);
      if (cur.state === 'navrh') {
        if (it.state === 'zruseno') { await items.patch(cur.id, { state: 'zruseno', docIds }); return { r: 'updated', id: cur.id }; }
        const next = { docIds, source, evidence: it.evidence ?? cur.evidence ?? null };
        const unsure = new Set(cur.unsure ?? []);
        for (const f of MERGE) {
          if (empty(it[f])) continue;
          const doubtful = (it.unsure ?? []).includes(f);
          if (doubtful && !empty(cur[f]) && !unsure.has(f)) continue; // jistou hodnotu nejistá nepřepíše
          next[f] = it[f];
          if (doubtful) unsure.add(f); else unsure.delete(f);
        }
        next.unsure = [...unsure];
        await items.patch(cur.id, next);
        return { r: 'updated', id: cur.id };
      }
      // potvrzená nebo zrušená položka: změna jen jako návrh, uživatel ji přijme nebo odmítne
      const fields = {};
      for (const f of MERGE) {
        if (f === 'title' || empty(it[f]) || (it.unsure ?? []).includes(f) || same(f, it[f], cur[f])) continue;
        // jiný zápis stejného místa (palubní vstupenka „Praha“ × potvrzení „Praha Ruzyně“) není změna
        if ((f === 'from' && it.fromCode && it.fromCode === cur.fromCode) || (f === 'to' && it.toCode && it.toCode === cur.toCode)) continue;
        fields[f] = it[f];
      }
      const state = it.state === 'zruseno' && cur.state !== 'zruseno' ? 'zruseno' : null;
      if (!Object.keys(fields).length && !state) {
        if (docIds.length !== (cur.docIds ?? []).length) await items.patch(cur.id, { docIds });
        return { r: 'duplicate', id: cur.id };
      }
      await items.patch(cur.id, { change: { state, fields, source, at: nowIso() }, docIds });
      return { r: 'changed', id: cur.id };
    }

    let proposing = Promise.resolve();
    const serial = fn => { const run = proposing.then(fn); proposing = run.then(() => {}, () => {}); return run; };
    const sourceOf = source => ({ type: SOURCES.includes(source?.type) ? source.type : 'jine', ref: travel.txt(source?.ref, 200) });
    /** Uloží nalezené položky jako návrhy → {out:{found, created, updated, changed, duplicate, skipped, orphan}, ids}. */
    async function store(found, src) {
      const out = { found: found.length, created: 0, updated: 0, changed: 0, duplicate: 0, skipped: 0, orphan: 0 };
      const ids = [];
      for (const it of found.slice(0, travel.LIMIT.items)) {
        const { r, id } = await merge(it, src);
        out[r]++;
        if (id) ids.push(id);
      }
      return { out, ids };
    }

    /** ctx.api.cesty.propose(items[], source) → {found, created, updated, changed, duplicate, skipped, orphan}. Položky jsou vždy návrh. */
    function propose(list, source = {}) {
      return serial(async () => {
        const src = sourceOf(source);
        const found = await collect(list, ctx.clock());
        if (src.type === 'dokument' && /^[A-Za-z0-9_-]{1,120}$/.test(src.ref ?? '')) for (const it of found) it.docIds = [...new Set([...(it.docIds ?? []), src.ref])].slice(0, 20);
        return (await store(found, src)).out;
      });
    }
    ctx.api.cesty = { propose };

    function fileName(header) {
      let s = '';
      try { s = decodeURIComponent(String(header ?? '')); } catch { s = ''; }
      return travel.txt(s.split(/[/\\]/).pop(), 200) ?? 'soubor';
    }

    /** Nahrání potvrzení: bajty souboru (nejvýš 8 MB, souběh nahrání hlídá jádro), ?ulozit=1 uloží originál do Dokumentů. */
    ctx.route('POST', '/api/cesty/rozpoznat', async req => {
      check(IMPORT_QUERY, Object.fromEntries(req.query));
      const buffer = req.body;
      if (!Buffer.isBuffer(buffer) || !buffer.length) throw new HttpError(422, 'Soubor je prázdný.', { code: 'EMPTY' });
      const name = fileName(req.headers['x-file-name']);
      let found;
      try { [found = []] = await parser.parse([{ file: { name, buffer } }], { now: ctx.clock() }); } catch (e) {
        if (e?.name !== 'TravelParseError') throw e;
        if (busy(e)) throw busyError();
        throw new HttpError(422, e.message, { code: e.code });
      }
      let docId = null;
      const docs = ctx.api.dokumenty;
      if (req.query.get('ulozit') === '1' && found.length && typeof docs?.add === 'function') {
        try {
          const r = await docs.add({ buffer, name, title: `Potvrzení cesty (${name})`, kind: 'jine', date: today(), tags: ['cesta'], source: { type: 'cesty', ref: null }, read: false });
          if (typeof r?.id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(r.id)) docId = r.id;
        } catch (e) { ctx.log(`cesty: uložení do dokumentů ${e?.code ?? e?.name ?? 'ERR'}`); }
      }
      const { out, ids } = await serial(() => store(found.map(it => ({ ...it, docIds: docId ? [docId] : [] })), { type: 'soubor', ref: name }));
      // dokument odkazuje zpět na položky, které z něj vznikly nebo se jím doplnily
      if (docId && typeof docs?.link === 'function') {
        for (const id of new Set(ids)) {
          try { await docs.link(docId, { col: ITEMS, id }); } catch (e) { ctx.log(`cesty: odkaz v dokumentech ${e?.code ?? e?.name ?? 'ERR'}`); }
        }
      }
      return { ...out, saved: !!docId };
    }, { comp: 'ops', raw: true, limit: MAX_FILE });

    ctx.route('POST', '/api/cesty-polozky/:id/potvrdit', async req => {
      const body = req.body ?? {};
      check(CONFIRM, body);
      const it = liveItem(req.params.id);
      let next;
      if (it.change) {
        if (body.accept === false) return items.patch(it.id, { change: null }, { rev: it.rev });
        next = { ...it, ...it.change.fields, state: it.change.state ?? it.state, change: null, source: it.change.source ?? it.source };
      } else if (it.state === 'navrh') next = { ...it, state: 'potvrzeno' };
      else throw new HttpError(409, 'Položka už je potvrzená.', { code: 'NOT_PROPOSAL' });
      Object.assign(next, body.fields ?? {});
      if ('tripId' in body) next.tripId = body.tripId;
      if (next.state === 'potvrzeno') next.unsure = [];
      checkTimes(next);
      checkTrip(next.tripId, it.tripId ?? null);
      return items.put(next, { rev: it.rev });
    }, { comp: 'ops' });

    ctx.route('POST', '/api/cesty-polozky/:id/zahodit', async req => {
      const it = liveItem(req.params.id);
      if (it.change) return items.patch(it.id, { change: null }, { rev: it.rev });
      if (it.state !== 'navrh') throw new HttpError(409, 'Potvrzenou položku smažte nebo označte jako zrušenou.', { code: 'NOT_PROPOSAL' });
      await items.del(it.id);
      return { ok: true };
    }, { comp: 'ops' });

    ctx.route('POST', '/api/cesty/seskupit', async req => {
      check(GROUP, req.body);
      const { tripId, title, itemIds } = req.body;
      const list = [...new Set(itemIds)].map(liveItem);
      let trip;
      if (tripId) trip = liveTrip(tripId);
      else {
        if (!title?.trim()) throw new HttpError(422, 'Pojmenujte cestu.', { code: 'INVALID', field: 'title' });
        trip = await trips.put({ title: cleanText(title).trim(), from: null, to: null, note: null });
      }
      if (list.length) await items.putMany(list.map(it => ({ ...it, tripId: trip.id })));
      return { trip, count: list.length };
    }, { comp: 'ops' });

    /**
     * Co ke kontrole návrhu potřebuje review(): kdo návrh připravil (podle zdroje změny, je-li, jinak položky),
     * nejistá pole a varování s pevnými texty (nic z originálu).
     */
    function reviewInfo(it, src) {
      const by = src.via === 'ai' || src.type === 'ai' ? 'ai' : src.type === 'rucne' ? 'rucne' : 'parser';
      const unsure = Array.isArray(it.unsure) ? it.unsure : [];
      const warnings = [];
      if (it.change?.state === 'zruseno') {
        warnings.push({ code: 'zruseni', fields: [], text: 'Novější potvrzení tuto rezervaci ruší. Potvrzením se položka označí jako zrušená.' });
      } else if (it.change) {
        warnings.push({ code: 'zmena', fields: Object.keys(it.change.fields ?? {}), text: 'Novější potvrzení mění už potvrzenou položku. Zkontrolujte změněné údaje.' });
      }
      if (unsure.length) warnings.push({ code: 'nejiste', fields: unsure, text: 'Některé údaje aplikace nepřečetla jistě. Před potvrzením je porovnejte s originálem.' });
      return { proposal: { source: by, via: src.via ?? null }, unsure, warnings };
    }

    /** Originál k návrhu: text e-mailu z Pošty, jinak to, co z potvrzení přečetl parser. K tomu reviewInfo. */
    ctx.route('GET', '/api/cesty-polozky/:id/zdroj', async req => {
      const it = items.get(req.params.id);
      if (!it) throw notFound();
      const src = it.change?.source ?? it.source ?? {};
      const review = reviewInfo(it, src);
      if (src.type === 'mail' && src.ref) {
        let m = null;
        try { m = ctx.col('mails')?.get(src.ref) ?? null; } catch (e) { if (!(e instanceof LockedError)) throw e; }
        if (m && !m.deletedAt) {
          const from = m.from && typeof m.from === 'object' ? m.from.name || m.from.addr : null;
          return { type: 'mail', mailId: m.id, title: cleanText(m.subject ?? '') || 'E-mail', meta: [cleanText(from ?? ''), m.at ?? null].filter(Boolean).join(' · '), at: m.at ?? null, text: cleanText(String(m.text ?? '')).slice(0, 64_000), evidence: it.evidence ?? null, ...review };
        }
      }
      return { type: src.type ?? null, mailId: null, title: src.type === 'soubor' ? src.ref : null, meta: null, at: null, text: null, evidence: it.evidence ?? null, ...review };
    }, { comp: 'ops' });

    /* ---------- přehled a kontrola ---------- */

    function documents() {
      const col = ctx.col('documents');
      if (!col) return undefined;
      if (ctx.vault.info().private !== 'open') return null;
      try {
        // jen to, co kontrola potřebuje; nic z toho se nezapisuje do části ops
        return col.list(d => d.kind === 'doklad' || d.kind === 'pojistka').map(d => ({ kind: d.kind, title: d.title, validTo: d.validTo ?? null, date: d.date ?? null, tags: d.tags ?? [] }));
      } catch (e) {
        if (e instanceof LockedError || e?.code === 'LOCKED') return null;
        throw e;
      }
    }

    function overview() {
      const all = sortItems(items.list());
      const list = trips.list();
      const day = today();
      const out = list.map(t => {
        const its = all.filter(i => i.tripId === t.id);
        const ok = its.filter(i => i.state === 'potvrzeno');
        const range = tripRange(t, ok.length ? ok : its);
        const next = ok.find(i => (travel.endDay(i) ?? '') >= day) ?? null;
        return { ...t, range, count: its.filter(i => i.state !== 'zruseno').length, proposals: its.filter(pending).length, next: next && { id: next.id, kind: next.kind, title: next.title, start: next.start }, past: !!range && range.to < day };
      }).sort((a, b) => (a.range?.from ?? '9999').localeCompare(b.range?.from ?? '9999'));
      return {
        today: day, trips: out, items: all, proposals: all.filter(pending).length,
        suggestions: travel.suggestTrips(all.filter(i => i.state !== 'navrh'), list),
        services: { posta: !!ctx.col('mails'), dokumenty: !!ctx.col('documents'), ukladani: typeof ctx.api.dokumenty?.add === 'function', terminy: typeof ctx.api.terminy?.upsert === 'function' },
      };
    }

    ctx.route('GET', '/api/cesty/prehled', async () => overview(), { comp: 'ops' });
    ctx.route('GET', '/api/cesty/pocet', async () => ({ proposals: items.list(pending).length }), { comp: 'ops' });
    ctx.route('GET', '/api/cesty/:id/kontrola', async req => {
      const trip = liveTrip(req.params.id);
      const docs = documents();
      return { ...travel.checkTrip({ trip, items: items.by('tripId', trip.id), docs, today: today() }), locked: docs === null };
    }, { comp: 'ops' });

    /* ---------- Dnes ---------- */

    ctx.today(() => {
      const day = today();
      const all = items.list();
      const out = [];
      const waiting = all.filter(pending).length;
      if (waiting) {
        out.push({ id: 'cesty:navrhy', kind: 'navrh', title: `Cesty: ${plural(waiting, 'položka čeká', 'položky čekají', 'položek čeká')} na potvrzení`, sub: 'Rezervace z e-mailu nebo ze souboru. Zkontrolujte je a potvrďte, nebo zahoďte.', urgency: 1, link: '#/cesty/navrhy' });
      }
      const docs = ctx.vault.info().private === 'open' ? documents() : null;
      for (const t of trips.list()) {
        const its = all.filter(i => i.tripId === t.id);
        const ok = sortItems(its.filter(i => i.state === 'potvrzeno'));
        const r = tripRange(t, ok);
        if (!r || r.to < day || diffDays(day, r.from) > 30) continue;
        const link = `#/cesty/prehled/${t.id}`;
        const todays = ok.filter(i => startDay(i) === day);
        if (r.from <= day) {
          out.push({ id: `cesta:${t.id}`, kind: 'cesta', title: t.title, sub: [`Probíhá do ${czDay(r.to)}`, todays.length ? `dnes ${todays.map(describe).join(', ')}` : null].filter(Boolean).join(' · '), date: day, urgency: todays.length ? 2 : 1, link });
        } else if (diffDays(day, r.from) <= 14) {
          const firstOne = ok.find(i => startDay(i) === r.from);
          out.push({ id: `cesta:${t.id}`, kind: 'cesta', title: t.title, sub: [`Začíná ${relDay(r.from, day)} (${czDay(r.from)})`, firstOne ? describe(firstOne) : null].filter(Boolean).join(' · '), date: r.from, urgency: diffDays(day, r.from) <= 1 ? 2 : 1, link });
        }
        const { findings } = travel.checkTrip({ trip: t, items: its, docs: docs === null ? [] : docs, today: day });
        for (const f of findings.filter(x => x.level === 'warn' && (docs !== null || !x.code.startsWith('doklad')))) {
          const label = f.code === 'noc' ? 'chybí ubytování' : f.code === 'presun' ? 'chybí přesun' : 'zkontrolujte doklady';
          // název dokladu je ze soukromé části, proto do Dnes jde jen obecná věta
          const sub = f.code === 'doklad' ? 'Některý doklad v Dokumentech neplatí po celou cestu. Podrobnosti jsou v kontrole cesty.' : f.text;
          out.push({ id: `cesta:${t.id}:${f.code}:${f.from ?? out.length}`, kind: 'cesta', title: `${t.title}: ${label}`, sub, date: r.from, urgency: f.code === 'doklad' && diffDays(day, r.from) <= 14 ? 2 : 1, link });
        }
      }
      for (const it of all.filter(i => i.state === 'potvrzeno' && !tripOk(i.tripId))) {
        const d = startDay(it);
        if (d < day || diffDays(day, d) > 7) continue;
        const route = it.from || it.to ? `${it.from ?? it.fromCode ?? '?'} → ${it.to ?? it.toCode ?? '?'}` : it.address;
        out.push({ id: `cesta-polozka:${it.id}`, kind: 'cesta', title: `${KIND_LABEL[it.kind]}: ${it.title}`, sub: [`${relDay(d, day)}${clock(it.start) ? ` v ${clock(it.start)}` : ''}`, route && !it.title.includes(route) ? route : null, it.code ? `kód ${it.code}` : null].filter(Boolean).join(' · '), date: d, urgency: diffDays(day, d) <= 1 ? 2 : 1, link: `#/cesty/polozky/${it.id}` });
      }
      return out;
    });

    /* ---------- hledání ---------- */

    ctx.searchable(ITEMS, r => ({ title: `${KIND_LABEL[r.kind] ?? 'Cesta'}: ${r.title}`, text: [r.provider, r.number, r.code, r.from, r.fromCode, r.to, r.toCode, r.address, r.note].filter(Boolean).join(' '), date: startDay(r), kind: 'cesta', link: `#/cesty/polozky/${r.id}` }));
    ctx.searchable(TRIPS, r => ({ title: r.title, text: r.note ?? '', date: r.from ?? null, kind: 'cesta', link: `#/cesty/prehled/${r.id}` }));

    /* ---------- termíny (úkoly) ---------- */

    let timer = null;
    let syncing = Promise.resolve();
    const known = new Map(); // klíče termínů zapsané v tomto běhu, když nejde číst kolekce termínů
    const scheduleSync = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; syncing = syncing.then(syncDeadlines).catch(e => { if (!(e instanceof LockedError)) ctx.log(`cesty: termíny ${e?.code ?? e?.name ?? 'ERR'}`); }); }, 50);
      timer.unref?.();
    };

    async function syncDeadlines() {
      const terminy = ctx.api.terminy;
      if (typeof terminy?.upsert !== 'function' || ctx.vault.info().ops !== 'open') return;
      const day = today();
      const all = items.list();
      const tripList = trips.list({ deleted: false });
      const wanted = new Map();
      for (const t of tripList) {
        const ok = all.filter(i => i.tripId === t.id && i.state === 'potvrzeno');
        const r = ok.length ? tripRange(t, ok) : null;
        if (!r || r.from < day) continue;
        wanted.set(`cesta:${t.id}`, { sourceKey: `cesta:${t.id}`, title: `Cesta: ${t.title}`, neutral: 'Blíží se cesta', date: r.from, kind: 'jine', leadDays: [7, 1], link: `#/cesty/prehled/${t.id}` });
      }
      for (const it of all) {
        if (it.state !== 'potvrzeno' || tripOk(it.tripId) || startDay(it) < day) continue;
        wanted.set(`cesta-polozka:${it.id}`, { sourceKey: `cesta-polozka:${it.id}`, title: `${KIND_LABEL[it.kind]}: ${it.title}`, neutral: 'Blíží se cesta', date: startDay(it), kind: 'jine', leadDays: [7, 1], link: `#/cesty/polozky/${it.id}` });
      }
      let have = null;
      try { have = ctx.col('deadlines') ? new Map(ctx.col('deadlines').list(d => typeof d.sourceKey === 'string' && /^cesta(-polozka)?:/.test(d.sourceKey)).map(d => [d.sourceKey, d])) : null; } catch { have = null; }
      for (const [k, d] of wanted) {
        const h = have?.get(k) ?? known.get(k);
        if (h && h.title === d.title && h.date === d.date && h.link === d.link) continue;
        await terminy.upsert(d);
        known.set(k, d);
      }
      // smazat jen termíny, jejichž položka nebo cesta zmizela, byla zrušena nebo přesunuta; proběhlé zůstávají
      for (const k of new Set([...(have?.keys() ?? []), ...known.keys()])) {
        if (wanted.has(k)) continue;
        const [type, id] = k.split(':');
        let gone;
        if (type === 'cesta') {
          const t = trips.get(id);
          gone = !t || !!t.deletedAt || !all.some(i => i.tripId === id && i.state === 'potvrzeno');
        } else {
          const it = items.get(id);
          gone = !it || !!it.deletedAt || it.state !== 'potvrzeno' || tripOk(it.tripId);
        }
        if (!gone) continue;
        if (typeof terminy.remove === 'function') await terminy.remove(k);
        known.delete(k);
      }
    }

    ctx.on(`change:${ITEMS}`, scheduleSync);
    ctx.on(`change:${TRIPS}`, scheduleSync);
    ctx.on('open:ops', scheduleSync);
    ctx.on('close:ops', () => { known.clear(); });
    ctx.on('stop', () => { clearTimeout(timer); timer = null; parser.stop(); });
    ctx.daily('cesty.terminy', '04:10', async () => {
      scheduleSync();
      // zapamatovaná zrušení, ke kterým rezervace nepřišla ani po roce, se zahodí
      const limit = ctx.clock() - CANCEL_DAYS * 86_400_000;
      for (const c of cancels.list(r => Date.parse(r.at) < limit)) await cancels.del(c.id);
    }, { comp: 'ops' });
  },
};

