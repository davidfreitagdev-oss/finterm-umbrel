// Dokumenty (část private): nahrané soubory, přečtený text, návrh AI a jeho potvrzení. Stejný soubor (sha256) se
// nezdvojí. Přidání z jiného modulu jde i do zavřené části: soubor se zašifruje veřejným klíčem a záznam se zapečetí
// do schránky `docInbox`, kterou modul zpracuje po otevření (MODULY.md kap. 6, SPEC 4.4).
import { HttpError, LockedError, cleanText, isDay, localDay, newId, sha256hex } from '../util.js';
import { validate } from '../schema.js';
import { sniffMime } from '../http.js';
import { CONFIRM, KINDS, applyDeadlines, deadlineSpecs, dispatch, syncValidity } from './dokumenty/potvrdit.js';

const HEX32 = '^[0-9a-f]{32}$';
const HEX64 = '^[0-9a-f]{64}$';
const COL_NAME = '^[A-Za-z][A-Za-z0-9_-]{0,63}$';
const ID = { type: 'string', format: 'id' };
const str = (max, min = 0) => ({ type: ['string', 'null'], maxLength: max, ...(min ? { minLength: min } : {}) });
const date = { type: ['string', 'null'], format: 'date' };
const SOURCE = { type: ['object', 'null'], additionalProperties: false, properties: { type: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,39}$' }, ref: str(200) }, required: ['type'] };
const LINK = { type: 'object', additionalProperties: false, properties: { col: { type: 'string', pattern: COL_NAME }, id: ID }, required: ['col', 'id'] };
const TAGS = { type: ['array', 'null'], maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } };

const DOCUMENT = {
  type: 'object',
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    kind: { type: ['string', 'null'], enum: [...KINDS, null] },
    date,
    issuer: str(200),
    blobId: { type: 'string', pattern: HEX32 },
    fileName: str(200),
    mime: str(100),
    size: { type: 'integer', minimum: 0, maximum: 1e12 },
    sha256: { type: 'string', pattern: HEX64 },
    parts: { type: ['array', 'null'], maxItems: 60, items: { type: 'string', pattern: HEX32 } },
    hashes: { type: 'array', maxItems: 60, items: { type: 'string', pattern: HEX64 } },
    aliases: { type: 'array', maxItems: 60, items: ID },
    tags: TAGS,
    note: str(4000),
    validTo: date,
    links: { type: 'array', maxItems: 200, items: LINK },
    source: SOURCE,
    textState: { type: 'string', enum: ['zadny', 'ceka', 'hotovo', 'chyba'] },
    ai: { type: ['object', 'null'], additionalProperties: true },
    state: { type: 'string', enum: ['navrh', 'potvrzeno'] },
    confirmedAt: { type: ['string', 'null'], format: 'datetime' },
    deadlineKeys: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 200 } },
    // potvrzené lhůty (jen datum a popis); po obnovení z koše se z nich termíny zapíšou znovu
    deadlines: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, properties: { date, text: str(300) }, required: ['date'] } },
    assets: { type: 'array', maxItems: 50, items: ID },
  },
  required: ['title', 'blobId', 'sha256', 'hashes', 'textState', 'state'],
};

const DOC_TEXT = {
  type: 'object',
  properties: {
    pages: { type: 'array', maxItems: 1000, items: { type: 'object', additionalProperties: false, properties: { n: { type: 'integer', minimum: 0, maximum: 100_000 }, text: { type: 'string', maxLength: 200_000 }, source: { type: 'string', enum: ['text', 'ocr'] }, conf: { type: ['number', 'null'] }, part: { type: 'integer', minimum: 0, maximum: 100 } }, required: ['n', 'text', 'source'] } },
    truncated: { type: 'boolean' },
  },
  required: ['pages'],
};

const INBOX = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['add', 'link', 'unlink'] },
    docId: ID,
    blobId: { type: ['string', 'null'], pattern: HEX32 },
    name: str(200), title: str(200), kind: { type: ['string', 'null'], enum: [...KINDS, null] }, date, tags: TAGS, source: SOURCE,
    read: { type: 'boolean' }, sha256: { type: ['string', 'null'], pattern: HEX64 }, mime: str(100), size: { type: ['integer', 'null'], minimum: 0 },
    link: { ...LINK, type: ['object', 'null'] },
    at: { type: 'string', format: 'datetime' },
  },
  required: ['op', 'docId', 'at'],
};

// Vstupy tras
const UPLOAD = {
  type: 'object', additionalProperties: false, required: ['files'],
  properties: {
    files: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: true, required: ['blobId'], properties: { blobId: { type: 'string', pattern: HEX32 }, name: str(200) } } },
    kind: { type: ['string', 'null'], enum: [...KINDS, null] },
    tags: TAGS,
    read: { type: 'boolean' },
  },
};
const EDIT = {
  type: 'object', additionalProperties: false, required: ['rev', 'title'],
  properties: { rev: { type: 'integer', minimum: 1 }, title: { type: 'string', minLength: 1, maxLength: 200 }, kind: { type: ['string', 'null'], enum: [...KINDS, null] }, date, issuer: str(200), tags: TAGS, note: str(4000), validTo: date },
};
const MERGE = { type: 'object', additionalProperties: false, required: ['ids'], properties: { ids: { type: 'array', maxItems: 30, items: ID } } };
const ORDER = { type: 'object', additionalProperties: false, required: ['order'], properties: { order: { type: 'array', maxItems: 60, items: { type: 'string', pattern: HEX32 } } } };
const ASSET = { type: 'object', additionalProperties: false, required: ['assetId'], properties: { assetId: ID } };
const EMPTY = { type: 'object', additionalProperties: false, properties: {} };

const MERGEABLE = new Set(['image/jpeg', 'image/png', 'image/heic', 'image/webp', 'image/gif', 'application/pdf']);
const TEXT_MIME = new Set(['text/plain', 'text/csv', 'application/xml']);
const MAX_TEXT = 1_500_000;
const MAX_BUFFER = 40 * 1024 * 1024;

const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const notFound = () => new HttpError(404, 'Dokument neexistuje.', { code: 'NOT_FOUND' });

function check(schema, body) {
  const { ok, errors } = validate(schema, body ?? {});
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
  return body;
}

/** Stálé ID podle obsahu: stejný soubor dostane vždy stejné ID, i když přijde do zavřené části. */
export const docIdFor = sha => `d${sha256hex(Buffer.from(`moje/dokument|${sha}`)).slice(0, 31)}`;

const titleFrom = name => {
  const t = cleanText(String(name ?? '')).replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (t || 'Dokument').slice(0, 200);
};
const cleanTags = tags => (Array.isArray(tags) ? [...new Set(tags.map(t => cleanText(String(t)).trim().slice(0, 40)).filter(Boolean))].slice(0, 20) : []);
const cleanSource = s => (isRecord(s) && typeof s.type === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(s.type) ? { type: s.type, ref: s.ref == null ? null : String(s.ref).slice(0, 200) } : null);
const cleanLink = l => (isRecord(l) && typeof l.col === 'string' && new RegExp(COL_NAME).test(l.col) && typeof l.id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(l.id) ? { col: l.col, id: l.id } : null);
const addLink = (links, l) => (l && !(links ?? []).some(x => x.col === l.col && x.id === l.id) ? [...(links ?? []), l].slice(-200) : links ?? []);

export default {
  name: 'dokumenty',
  init(ctx) {
    const iso = () => new Date(ctx.clock()).toISOString();
    const docs = ctx.collection('documents', { comp: 'private', schema: DOCUMENT, trash: true, index: { hashes: true, aliases: true } });
    const texts = ctx.collection('docTexts', { comp: 'private', schema: DOC_TEXT });
    const inbox = ctx.collection('docInbox', { comp: 'private', schema: INBOX });
    ctx.blobRefs('documents', rec => [rec.blobId, ...(rec.parts ?? [])].filter(Boolean));
    ctx.blobRefs('docInbox', rec => (rec.blobId ? [rec.blobId] : []));

    const ai = () => ctx.api.ai;
    const aiOn = () => { try { return Boolean(ai()?.enabled?.()); } catch { return false; } };

    // Úpravy jednoho dokumentu v tomto modulu jdou po sobě (souběžné nahrání téhož souboru, sloučení, potvrzení).
    const chains = new Map();
    function serial(key, fn) {
      const run = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
      const tail = run.then(() => {}, () => {});
      chains.set(key, tail);
      tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
      return run;
    }
    // Dva zámky: `op:<id>` drží celou akci uživatele s dokumentem včetně volání cizích modulů (Zdraví, Účty,
    // Termíny), `documents:<id>` jen čtení a zápis záznamu. Pod `documents:<id>` se nikdy nevolá cizí modul, a cizí
    // moduly volají jen `link()`, který bere `documents:<id>`. Zámky se tak nemohou zablokovat navzájem
    // (zdravi.applyReport na konci volá dokumenty.link).
    const write = (id, fn) => serial(`documents:${id}`, fn);
    const op = (id, fn) => serial(`op:${id}`, fn);
    /** Stálé ID dokumentu i pro dřívější ID sloučené strany, aby zámek patřil záznamu. */
    const canonical = id => resolve(id, { deleted: true })?.id ?? id;

    /** Dokument podle ID nebo dřívějšího ID (sloučené strany). */
    function resolve(id, { deleted = false } = {}) {
      const direct = docs.get(id);
      if (direct && (deleted || !direct.deletedAt)) return direct;
      const via = docs.by('aliases', id)[0] ?? (deleted ? docs.by('aliases', id, { deleted: true })[0] : null);
      return via ?? null;
    }

    function byHash(sha) {
      return docs.by('hashes', sha)[0] ?? docs.by('hashes', sha, { deleted: true })[0] ?? null;
    }

    /** Prostý text (txt, csv, xml) se přečte rovnou na serveru, i bez AI počítače. */
    async function extractText(id) {
      const doc = docs.get(id);
      if (!doc || !TEXT_MIME.has(doc.mime) || doc.textState === 'hotovo') return;
      const buf = await ctx.vault.readBlob(doc.blobId);
      const body = cleanText(new TextDecoder('utf-8').decode(buf.subarray(0, MAX_TEXT * 2))).slice(0, MAX_TEXT);
      const pages = [];
      for (let i = 0, n = 1; i < body.length; i += 20_000, n++) pages.push({ n, text: body.slice(i, i + 20_000), source: 'text', conf: null, part: 0 });
      await texts.put({ id, pages, truncated: buf.length > MAX_TEXT * 2 });
      await docs.patch(id, { textState: 'hotovo' });
    }

    /** Po nahrání: prostý text hned, ostatní čte AI počítač (když je připojený a `read` není vypnuté). */
    function startReading(id, { read = true } = {}) {
      Promise.resolve()
        .then(() => serial(`documents:${id}`, () => extractText(id)))
        .then(() => (read && aiOn() ? ai().readDocument(id) : null))
        .catch(e => { if (!(e instanceof LockedError)) ctx.log(`dokumenty: čtení ${e?.code ?? e?.name ?? 'ERR'}`); });
    }

    /** Založí dokument nebo vrátí existující se stejným obsahem. Část private musí být otevřená. */
    async function create({ blobId, sha, mime, size, name, title, kind, date: day, tags, source, link, read = true }) {
      const existing = byHash(sha);
      if (existing) {
        let rec = existing;
        if (rec.deletedAt) rec = await docs.restore(rec.id);
        const links = addLink(rec.links, cleanLink(link));
        if (links !== rec.links && links.length !== (rec.links ?? []).length) rec = await docs.patch(rec.id, { links });
        // Druh určený volajícím (např. „vypis“ z Výdajů) doplní dokumentu, který druh ještě nemá; jinak by ho AI
        // počítač přečetl jako obecný dokument. Druh zvolený uživatelem se nemění.
        if (!rec.kind && KINDS.includes(kind)) rec = await docs.patch(rec.id, { kind });
        return { id: rec.id, duplicate: true, restored: Boolean(existing.deletedAt), doc: rec };
      }
      const id = docIdFor(sha);
      const doc = await docs.put({
        id, title: title ? cleanText(String(title)).trim().slice(0, 200) || titleFrom(name) : titleFrom(name),
        kind: KINDS.includes(kind) ? kind : null, date: isDay(day) ? day : null, issuer: null,
        blobId, fileName: name ? cleanText(String(name)).slice(0, 200) : null, mime, size, sha256: sha, parts: null,
        hashes: [sha], aliases: [], tags: cleanTags(tags), note: null, validTo: null,
        links: addLink([], cleanLink(link)), source: cleanSource(source), textState: 'zadny',
        ai: { status: !aiOn() ? 'vypnuto' : read ? 'ceka' : null, at: iso() }, state: 'navrh', confirmedAt: null, deadlineKeys: [], assets: [],
      });
      return { id, duplicate: false, doc };
    }

    // ───────────── schránka pro zavřenou část ─────────────

    let draining = null;
    async function drainInbox() {
      if (ctx.vault.info().private !== 'open') return;
      if (draining) { await draining; return drainInbox(); }
      draining = (async () => {
        let list;
        try { list = inbox.list().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)); } catch (e) { if (e instanceof LockedError) return; throw e; }
        for (const item of list) {
          try {
            await serial(`documents:${item.docId}`, async () => {
              if (item.op === 'link') {
                const doc = resolve(item.docId, { deleted: true });
                if (doc) await docs.patch(doc.id, { links: addLink(doc.links, cleanLink(item.link)) });
              } else if (item.op === 'unlink') {
                const doc = resolve(item.docId, { deleted: true });
                if (doc) await dropLink(doc, cleanLink(item.link));
              } else {
                const r = await create({ blobId: item.blobId, sha: item.sha256, mime: item.mime, size: item.size, name: item.name, title: item.title, kind: item.kind, date: item.date, tags: item.tags, source: item.source, link: null, read: item.read !== false });
                // Volající dostal stálé ID podle obsahu; když už stejný obsah leží v jiném (sloučeném) dokumentu, ID se na něj převede.
                if (r.id !== item.docId) {
                  const doc = docs.get(r.id);
                  if (!doc.aliases.includes(item.docId)) await docs.patch(r.id, { aliases: [...doc.aliases, item.docId].slice(-60) });
                }
                if (!r.duplicate) startReading(r.id, { read: item.read !== false });
              }
            });
            await inbox.del(item.id);
          } catch (e) {
            if (e instanceof LockedError) return;
            ctx.log(`dokumenty: schránka ${e?.code ?? e?.name ?? 'ERR'}`);
          }
        }
      })();
      try { await draining; } finally { draining = null; }
    }
    ctx.on('open:private', () => drainInbox());
    ctx.on('change:docInbox', ({ after }) => { if (after && ctx.vault.info().private === 'open') drainInbox().catch(() => {}); });

    // ───────────── funkce pro ostatní moduly ─────────────

    async function add({ buffer, name = null, title = null, kind = null, date: day = null, tags = [], source = null, read = true, link = null } = {}) {
      if (!(buffer instanceof Uint8Array) || !buffer.length) throw new TypeError('dokumenty.add: chybí obsah souboru');
      if (buffer.length > MAX_BUFFER) throw new HttpError(413, 'Soubor je větší než 40 MB.', { code: 'TOO_LARGE' });
      const buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const sha = sha256hex(buf);
      const mime = sniffMime(buf);
      if (ctx.vault.info().private !== 'open') {
        const { id: blobId } = await ctx.vault.writeBlob('private', buf);
        const docId = docIdFor(sha);
        await inbox.put({ id: newId(), op: 'add', docId, blobId, name: name ? String(name).slice(0, 200) : null, title: title ? String(title).slice(0, 200) : null, kind: KINDS.includes(kind) ? kind : null, date: isDay(day) ? day : null, tags: cleanTags(tags), source: cleanSource(source), read: read !== false, sha256: sha, mime, size: buf.length, link: cleanLink(link), at: iso() });
        if (cleanLink(link)) await inbox.put({ id: newId(), op: 'link', docId, link: cleanLink(link), at: iso() });
        return { id: docId, duplicate: false, pending: true };
      }
      return serial(`hash:${sha}`, async () => {
        const known = byHash(sha);
        let blobId = known?.blobId;
        if (!known) blobId = (await ctx.vault.writeBlob('private', buf)).id;
        const r = await create({ blobId, sha, mime, size: buf.length, name, title, kind, date: day, tags, source, link, read: read !== false });
        if (!r.duplicate) startReading(r.id, { read: read !== false });
        return { id: r.id, duplicate: r.duplicate, kind: r.doc.kind ?? null };
      });
    }

    async function link(docId, target) {
      const l = cleanLink(target);
      if (!l) throw new TypeError('dokumenty.link: neplatný odkaz');
      if (ctx.vault.info().private !== 'open') {
        await inbox.put({ id: newId(), op: 'link', docId, link: l, at: iso() });
        return { ok: true, pending: true };
      }
      return serial(`documents:${docId}`, async () => {
        const doc = resolve(docId, { deleted: true });
        if (!doc) return { ok: false };
        await docs.patch(doc.id, { links: addLink(doc.links, l) });
        return { ok: true, id: doc.id };
      });
    }

    /** Odebere odkaz z dokumentu (a u věci z Majetku i z pole `assets`); volá se pod zámkem `documents:<id>`. */
    async function dropLink(doc, l) {
      if (!l) return doc;
      const links = (doc.links ?? []).filter(x => !(x.col === l.col && x.id === l.id));
      const assets = l.col === 'assets' ? (doc.assets ?? []).filter(a => a !== l.id) : doc.assets ?? [];
      if (links.length === (doc.links ?? []).length && assets.length === (doc.assets ?? []).length) return doc;
      return docs.patch(doc.id, { links, assets });
    }

    /** Opak `link`: cizí modul odpojil svůj záznam od dokumentu (např. Majetek doklad od věci). Dokument zůstává. */
    async function unlink(docId, target) {
      const l = cleanLink(target);
      if (!l) throw new TypeError('dokumenty.unlink: neplatný odkaz');
      if (ctx.vault.info().private !== 'open') {
        await inbox.put({ id: newId(), op: 'unlink', docId, link: l, at: iso() });
        return { ok: true, pending: true };
      }
      return serial(`documents:${docId}`, async () => {
        const doc = resolve(docId, { deleted: true });
        if (!doc) return { ok: false };
        await dropLink(doc, l);
        return { ok: true, id: doc.id };
      });
    }

    function text(docId) {
      const doc = resolve(docId, { deleted: true });
      if (!doc) return null;
      const t = texts.get(doc.id);
      const pages = (t?.pages ?? []).filter(p => p.text.trim());
      return pages.length ? pages.map(p => p.text).join('\n\n') : null;
    }

    ctx.api.dokumenty = { add, link, unlink, text };

    // ───────────── přečtený text smazaného dokumentu ─────────────

    /** Text smazaného dokumentu zmizí i z deníku na disku (purge hned zhustí), ne jen ze seznamu. */
    async function dropText(id) {
      if (texts.get(id)) await texts.purge(id);
    }
    // Dokument zmizel natrvalo (i automatickým vyprázdněním koše po 30 dnech): jeho přečtený text také.
    ctx.on('change:documents', ({ id, after }) => {
      if (after !== null) return;
      write(id, () => dropText(id)).catch(e => { if (!(e instanceof LockedError)) ctx.log(`dokumenty: úklid textu ${e?.code ?? e?.name ?? 'ERR'}`); });
    });
    // Po otevření úklid textů, ke kterým už žádný dokument (ani v koši) neexistuje.
    ctx.on('open:private', async () => {
      try {
        for (const t of texts.list()) if (!docs.get(t.id)) await write(t.id, () => (docs.get(t.id) ? null : dropText(t.id)));
      } catch (e) { if (!(e instanceof LockedError)) ctx.log(`dokumenty: úklid textů ${e?.code ?? e?.name ?? 'ERR'}`); }
    });

    // ───────────── trasy ─────────────

    const live = id => { const d = resolve(id); if (!d) throw notFound(); return d; };
    const light = d => ({
      id: d.id, rev: d.rev, title: d.title, kind: d.kind, date: d.date, issuer: d.issuer, fileName: d.fileName, mime: d.mime, size: d.size,
      tags: d.tags ?? [], state: d.state, textState: d.textState, validTo: d.validTo, source: d.source, pages: d.parts?.length ?? 1,
      createdAt: d.createdAt, deletedAt: d.deletedAt ?? null, links: (d.links ?? []).length,
      ai: { status: d.ai?.status ?? null, error: d.ai?.error ?? null, at: d.ai?.at ?? null, title: d.ai?.data?.title ?? null, kind: d.ai?.data?.kind ?? null, hasData: Boolean(d.ai?.data) },
    });
    // Výpis nahraný z Výdajů potvrzuje modul Výdaje ve svém importu, ne tady.
    // AI dokument čte: úloha čeká ve frontě ('ceka'), nebo ji AI počítač právě počítá ('bezi', modul ai při zapůjčení)
    const reading = d => d.ai?.status === 'ceka' || d.ai?.status === 'bezi';
    const pendingReview = d => d.state === 'navrh' && d.ai?.status === 'hotovo' && isRecord(d.ai?.data) && d.source?.type !== 'vydaje';
    const opts = { comp: 'private' };

    ctx.route('GET', '/api/dokumenty', async req => {
      const deleted = req.query.get('smazane') === '1';
      return docs.list(undefined, { deleted }).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map(light);
    }, opts);

    ctx.route('GET', '/api/dokumenty/pocet', async () => {
      const all = docs.list();
      return { navrh: all.filter(pendingReview).length, ceka: all.filter(d => reading(d)).length, chyba: all.filter(d => d.ai?.status === 'chyba').length };
    }, opts);

    ctx.route('GET', '/api/dokumenty/majetek', async () => {
      const assets = ctx.col('assets');
      if (!assets) return { available: false, items: [] };
      return { available: true, items: assets.list().map(a => ({ id: a.id, name: cleanText(String(a.name ?? 'Bez názvu')).slice(0, 200), kind: a.kind ?? null })).sort((a, b) => a.name.localeCompare(b.name, 'cs')) };
    }, opts);

    ctx.route('GET', '/api/dokumenty/:id', async req => {
      const d = resolve(req.params.id, { deleted: true });
      if (!d) throw notFound();
      return { ...d, aiEnabled: aiOn() };
    }, opts);

    ctx.route('GET', '/api/dokumenty/:id/text', async req => {
      const d = resolve(req.params.id, { deleted: true });
      if (!d) throw notFound();
      const t = texts.get(d.id);
      return { pages: (t?.pages ?? []).map(p => ({ n: p.n, text: p.text, source: p.source, part: p.part ?? 0 })), truncated: Boolean(t?.truncated) };
    }, opts);

    ctx.route('POST', '/api/dokumenty', async req => {
      const body = check(UPLOAD, req.body);
      if (!body.files.length) throw new HttpError(422, 'Vyberte aspoň jeden soubor.', { code: 'INVALID', field: 'files' });
      const out = [];
      for (const f of body.files) {
        let info;
        try { info = await ctx.vault.blobInfo(f.blobId); } catch { throw new HttpError(422, 'Nahraný soubor nebyl nalezen. Nahrajte ho znovu.', { code: 'INVALID', field: 'files' }); }
        if (info.comp !== 'private') throw new HttpError(422, 'Soubor patří do jiné části trezoru.', { code: 'INVALID', field: 'files' });
        const buf = await ctx.vault.readBlob(f.blobId);
        const sha = sha256hex(buf);
        const r = await serial(`hash:${sha}`, () => create({ blobId: f.blobId, sha, mime: sniffMime(buf), size: buf.length, name: f.name ?? null, kind: body.kind ?? null, tags: body.tags ?? [], source: { type: 'nahrani', ref: null }, read: body.read !== false }));
        if (!r.duplicate) {
          // prostý text se přečte hned, aby ho detail po nahrání rovnou ukázal
          await serial(`documents:${r.id}`, () => extractText(r.id));
          startReading(r.id, { read: body.read !== false });
        }
        out.push({ id: r.id, duplicate: r.duplicate, restored: Boolean(r.restored), title: r.doc.title });
      }
      return { items: out, aiEnabled: aiOn() };
    }, opts);

    ctx.route('PUT', '/api/dokumenty/:id', async req => {
      const body = check(EDIT, req.body);
      const id = canonical(req.params.id);
      return op(id, async () => {
        const { before, rec } = await write(id, async () => {
          const d = live(id);
          // Během čtení (ai.status 'ceka' nebo 'bezi') zůstává dokument návrhem, aby se výsledek AI dal zkontrolovat.
          const keepDraft = pendingReview(d) || reading(d);
          const fields = {
            title: cleanText(body.title).trim().slice(0, 200) || d.title, kind: body.kind ?? null, date: body.date ?? null, issuer: body.issuer ? cleanText(body.issuer).trim() || null : null,
            tags: cleanTags(body.tags), note: body.note ? cleanText(body.note) : null, validTo: body.validTo ?? null,
            ...(keepDraft ? {} : { state: 'potvrzeno' }),
          };
          // Přechod čtení 'ceka' → 'bezi' (zapůjčení AI počítači) úpravu nezahodí jako konflikt, ani když se zapíše
          // mezi načtením a uložením (pak se záznam načte znovu a uloží jednou znovu).
          const save = cur => docs.patch(cur.id, fields, { rev: ctx.api.ai?.editRev?.('documents', cur, body.rev) ?? body.rev });
          try { return { before: d, rec: await save(d) }; } catch (e) {
            const cur = live(id);
            if (e?.status !== 409 || cur.rev === d.rev) throw e;
            return { before: d, rec: await save(cur) };
          }
        });
        if ((before.validTo ?? null) === (rec.validTo ?? null) && !(rec.validTo && before.kind !== rec.kind)) return rec;
        const set = await syncValidity(ctx, rec);
        return write(id, async () => {
          const cur = live(id);
          const key = `doklad:${id}`;
          const keys = set ? [...new Set([...(cur.deadlineKeys ?? []), key])] : (cur.deadlineKeys ?? []).filter(k => k !== key);
          return docs.patch(id, { deadlineKeys: keys });
        });
      });
    }, opts);

    ctx.route('DELETE', '/api/dokumenty/:id', async req => {
      const id = canonical(req.params.id);
      return op(id, async () => {
        const d = await write(id, async () => { const x = live(id); await docs.del(x.id); return x; });
        const remove = ctx.api.terminy?.remove;
        if (typeof remove === 'function') for (const k of d.deadlineKeys ?? []) await Promise.resolve(remove(k)).catch(() => {});
        return { ok: true, id: d.id };
      });
    }, opts);

    ctx.route('POST', '/api/dokumenty/:id/obnovit', async req => {
      check(EMPTY, req.body);
      const id = req.params.id;
      return op(id, async () => {
        const rec = await write(id, async () => {
          const d = docs.get(id);
          if (!d?.deletedAt) throw notFound();
          return docs.restore(d.id);
        });
        // Vrátí se platnost i potvrzené lhůty (při smazání se z Termínů odebraly všechny).
        const r = await applyDeadlines(ctx, deadlineSpecs({ id, kind: rec.kind, validTo: rec.validTo, deadlines: rec.deadlines }), [], { log: ctx.log });
        if (!r) return rec;
        return write(id, () => docs.patch(id, { deadlineKeys: r.keys }));
      });
    }, opts);

    ctx.route('DELETE', '/api/dokumenty/:id/natrvalo', async req => op(req.params.id, () => write(req.params.id, async () => {
      const d = docs.get(req.params.id);
      if (!d?.deletedAt) throw notFound();
      await dropText(d.id);
      await docs.purge(d.id);
      return { ok: true };
    })), { ...opts, sudo: true });

    ctx.route('POST', '/api/dokumenty/:id/precist', async req => {
      check(EMPTY, req.body);
      const id = canonical(req.params.id);
      return op(id, () => reread(id));
    }, opts);

    async function reread(id) {
      const d = live(id);
      const fn = ai()?.readDocument;
      if (typeof fn !== 'function') throw new HttpError(409, 'Čtení dokumentů není k dispozici.', { code: 'NO_AI' });
      const r = await fn(d.id, { force: true, prio: 8 });
      if (!r.ok && r.reason === 'OFF') throw new HttpError(409, 'AI počítač není připojený. Připojte ho v Nastavení → AI počítač.', { code: 'NO_AI' });
      if (!r.ok && r.reason === 'TYPE') throw new HttpError(422, 'Tento typ souboru AI počítač neumí přečíst.', { code: 'TYPE' });
      // Nové čtení = nový návrh ke kontrole, i když byl dokument už potvrzený nebo ručně upravený.
      if (r.status === 'ceka') {
        await write(d.id, async () => { const cur = docs.get(d.id); if (cur && !cur.deletedAt && cur.state !== 'navrh') await docs.patch(d.id, { state: 'navrh' }); });
      }
      return { ...r, doc: light(docs.get(d.id)) };
    }

    ctx.route('POST', '/api/dokumenty/:id/potvrdit', async req => {
      const body = check(CONFIRM, req.body);
      const id = canonical(req.params.id);
      return op(id, async () => {
        const d = live(id);
        // Cizí moduly se volají bez zámku záznamu: zdravi.applyReport sám volá dokumenty.link() (zámek documents:<id>).
        const out = await dispatch(ctx, d, body.data, { log: ctx.log });
        const rec = await write(id, () => docs.patch(live(id).id, { ...out.fields, state: 'potvrzeno', confirmedAt: iso(), deadlineKeys: out.deadlineKeys }));
        return { doc: light(rec), results: out.results, skipped: out.skipped, failed: out.failed, offerAsset: out.offerAsset && Boolean(ctx.col('assets')) };
      });
    }, opts);

    ctx.route('POST', '/api/dokumenty/:id/zahodit', async req => {
      check(EMPTY, req.body);
      const id = canonical(req.params.id);
      return op(id, () => write(id, async () => {
        const d = live(id);
        const rec = await docs.patch(d.id, { state: 'potvrzeno', ai: { ...(d.ai ?? {}), data: null, unsure: [], status: reading(d) ? d.ai.status : 'hotovo' } });
        return light(rec);
      }));
    }, opts);

    ctx.route('POST', '/api/dokumenty/sloucit', async req => {
      const body = check(MERGE, req.body);
      const ids = [...new Set(body.ids)];
      if (ids.length < 2) throw new HttpError(422, 'Vyberte aspoň dvě strany.', { code: 'INVALID', field: 'ids' });
      const list = ids.map(id => live(id));
      if (new Set(list.map(d => d.id)).size !== list.length) throw new HttpError(422, 'Stejná strana je vybraná dvakrát.', { code: 'INVALID', field: 'ids' });
      if (list.some(d => !MERGEABLE.has(d.mime))) throw new HttpError(422, 'Sloučit jde jen fotky a PDF.', { code: 'INVALID', field: 'ids' });
      const [main, ...rest] = list;
      const parts = list.flatMap(d => (d.parts?.length ? d.parts : [d.blobId]));
      if (parts.length > 60) throw new HttpError(422, 'Dokument může mít nejvýše 60 stran.', { code: 'INVALID', field: 'ids' });
      return op(main.id, () => write(main.id, async () => {
        // odkazy a štítky z aktuálního záznamu (dokumenty.link mohl mezitím přidat odkaz)
        const cur = live(main.id);
        const rec = await docs.patch(main.id, {
          parts, hashes: [...new Set(list.flatMap(d => d.hashes ?? [d.sha256]))].slice(0, 60),
          aliases: [...new Set([...cur.aliases ?? [], ...rest.flatMap(d => [d.id, ...(d.aliases ?? [])])])].slice(-60),
          links: rest.reduce((acc, d) => (d.links ?? []).reduce(addLink, acc), cur.links ?? []),
          tags: cleanTags([...(cur.tags ?? []), ...rest.flatMap(d => d.tags ?? [])]),
          textState: 'zadny', state: 'navrh', ai: { status: aiOn() ? 'ceka' : 'vypnuto', at: iso() },
        });
        await texts.del(main.id);
        // Sloučené záznamy zmizí natrvalo: jejich soubory teď patří hlavnímu dokumentu a ID přešla do aliases.
        for (const d of rest) {
          await texts.del(d.id);
          await docs.del(d.id);
          await docs.purge(d.id);
        }
        startReading(main.id);
        return light(rec);
      }));
    }, opts);

    ctx.route('POST', '/api/dokumenty/:id/strany', async req => {
      const body = check(ORDER, req.body);
      const id = canonical(req.params.id);
      return op(id, () => write(id, async () => {
        const d = live(id);
        const now = d.parts ?? [d.blobId];
        if (body.order.length !== now.length || [...body.order].sort().join() !== [...now].sort().join()) throw new HttpError(422, 'Pořadí musí obsahovat právě všechny strany dokumentu.', { code: 'INVALID', field: 'order' });
        const rec = await docs.patch(d.id, { parts: body.order, blobId: body.order[0], textState: 'zadny', ...(aiOn() ? { state: 'navrh' } : {}), ai: { status: aiOn() ? 'ceka' : 'vypnuto', at: iso() } });
        await texts.del(d.id);
        startReading(d.id);
        return light(rec);
      }));
    }, opts);

    // Přiřazení k věci zapisuje Majetek sám (majetek.attach); kolekci assets tento modul jen čte. majetek.attach
    // volá zpět dokumenty.link, proto běží mimo zámek `documents:<id>` (jen pod `op:<id>`).
    ctx.route('POST', '/api/dokumenty/:id/majetek', async req => {
      const body = check(ASSET, req.body);
      const attach = ctx.api.majetek?.attach;
      if (typeof attach !== 'function') throw new HttpError(409, 'Modul Majetek není k dispozici.', { code: 'NO_MODULE' });
      const id = canonical(req.params.id);
      return op(id, async () => {
        const d = await write(id, async () => live(id));
        const r = await attach(body.assetId, d.id);
        if (!r?.ok) throw new HttpError(404, 'Tato věc v Majetku neexistuje.', { code: 'NOT_FOUND', field: 'assetId' });
        return write(id, async () => {
          const cur = live(id);
          const rec = await docs.patch(cur.id, { links: addLink(cur.links, { col: 'assets', id: body.assetId }), assets: [...new Set([...(cur.assets ?? []), body.assetId])].slice(-50) });
          return light(rec);
        });
      });
    }, opts);

    // ───────────── hledání a Dnes ─────────────

    ctx.searchable('documents', d => {
      const t = texts.get(d.id);
      const body = (t?.pages ?? []).map(p => p.text).join('\n');
      return {
        title: cleanText(d.title),
        text: cleanText([d.issuer, d.fileName, (d.tags ?? []).join(' '), d.note, d.state === 'potvrzeno' ? null : d.ai?.data?.summary, body].filter(Boolean).join('\n')),
        date: d.date ?? d.createdAt, kind: 'dokument', link: `#/dokumenty/vse/${d.id}`,
      };
    });

    ctx.today(() => {
      const list = docs.list(pendingReview).sort((a, b) => (a.ai.at < b.ai.at ? 1 : -1));
      return list.slice(0, 10).map(d => ({
        id: `dokument:${d.id}`, kind: 'navrh', title: cleanText(`Zkontrolujte návrh AI: ${d.ai.data.title || d.title}`),
        sub: cleanText([d.fileName, d.ai.data.date ? `ze dne ${d.ai.data.date.split('-').reverse().map(Number).join('. ')}` : null].filter(Boolean).join(' · ')) || null,
        date: localDay(d.ai.at), urgency: 1, link: `#/dokumenty/potvrdit/${d.id}`,
      }));
    });
  },
};
