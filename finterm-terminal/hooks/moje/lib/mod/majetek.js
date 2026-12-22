// Majetek: věci s nákupem, zárukou, pojištěním a technickou kontrolou, záznamy o údržbě a nákladech, vazba na doklady.
// Termíny jdou do hlídače v modulu Úkoly jen s neutrálním textem; název věci zůstává v soukromé části.
import { HttpError, ID_RE, LockedError, addDays, diffDays, localDay, sha256hex, sumMoney } from '../util.js';
import { validate } from '../schema.js';
import { describeError, sniffMime } from '../http.js';

const ASSETS = 'assets';
// uplynulé pojištění a STK se ještě měsíc ukazují jako „po termínu“, pak z přehledu i hlídače zmizí
const OVERDUE_DAYS = 30;
// soubor odebraný od věci se 30 dní drží (jde vrátit), teprve pak se uvolní
const KEEP_REMOVED_DAYS = 30;
const LOG = 'assetLog';
const SYNC = 'assetsSync';

export const KINDS = Object.freeze({ auto: 'auto', dum: 'dům', byt: 'byt', spotrebic: 'spotřebič', elektronika: 'elektronika', jine: 'jiné' });
const DOC_KINDS = ['uctenka', 'zaruka', 'faktura', 'smlouva', 'pojistka', 'doklad', 'jine'];
const DOC_LABELS = { uctenka: 'Účtenka', zaruka: 'Záruční list', faktura: 'Faktura', smlouva: 'Smlouva', pojistka: 'Pojistka', doklad: 'Doklad', jine: 'Doklad' };

const text = max => ({ type: ['string', 'null'], maxLength: max });
const day = { type: ['string', 'null'], format: 'date' };
const id = { type: 'string', format: 'id' };
const money = { type: ['number', 'null'], minimum: -1e10, maximum: 1e10 };
const currency = { type: ['string', 'null'], pattern: '^[A-Z]{3}$' };

const FILE_PROPS = { blobId: { type: 'string', pattern: '^[0-9a-f]{32}$' }, name: { type: 'string', minLength: 1, maxLength: 255 }, mime: text(120), size: { type: 'integer', minimum: 0 }, kind: { enum: DOC_KINDS }, addedAt: { type: 'string', format: 'datetime' } };
const FILE_REQUIRED = ['blobId', 'name', 'size', 'kind', 'addedAt'];
const ASSET = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 200 },
    kind: { enum: Object.keys(KINDS) },
    bought: day, price: { ...money, minimum: 0 }, currency,
    vendor: text(200), serial: text(120),
    warrantyTo: day, insuranceTo: day, inspectionTo: day,
    docIds: { type: 'array', maxItems: 100, items: id },
    // dokumenty, které na věc odkazují samy (links v Dokumentech), ale uživatel je od věci odpojil
    detachedDocIds: { type: 'array', maxItems: 200, items: id },
    files: { type: 'array', maxItems: 50, items: { type: 'object', properties: FILE_PROPS, required: FILE_REQUIRED } },
    removedFiles: { type: 'array', maxItems: 50, items: { type: 'object', properties: { ...FILE_PROPS, removedAt: { type: 'string', format: 'datetime' } }, required: [...FILE_REQUIRED, 'removedAt'] } },
    note: text(4000),
  },
  required: ['name', 'kind'],
};
// co smí poslat formulář; doklady a soubory mají vlastní trasy
const MANAGED = ['docIds', 'detachedDocIds', 'files', 'removedFiles'];
const ASSET_INPUT = { ...ASSET, properties: Object.fromEntries(Object.entries(ASSET.properties).filter(([k]) => !MANAGED.includes(k))) };

const ENTRY = {
  type: 'object',
  properties: {
    assetId: id,
    date: { type: 'string', format: 'date' },
    title: { type: 'string', minLength: 1, maxLength: 200 },
    cost: money, currency,
    odometer: { type: ['integer', 'null'], minimum: 0, maximum: 10_000_000 },
    docId: { type: ['string', 'null'], format: 'id' },
    next: day,
    note: text(2000),
  },
  required: ['assetId', 'date', 'title'],
};

const SYNC_SCHEMA = { type: 'object', properties: { hash: { type: 'string', maxLength: 64 }, keys: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 120 } } }, required: ['hash'] };
const LINK = { type: 'object', properties: { docId: id }, required: ['docId'] };
const UPLOAD = { type: 'object', properties: { blobId: { type: 'string', pattern: '^[0-9a-f]{32}$' }, name: { type: ['string', 'null'], maxLength: 255 }, kind: { enum: DOC_KINDS } }, required: ['blobId', 'kind'] };

function check(schema, body) {
  const { ok, errors } = validate(schema, body);
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
}

const czDay = d => (d ? `${Number(d.slice(8, 10))}. ${Number(d.slice(5, 7))}. ${d.slice(0, 4)}` : '');

/** Součty po měnách: [{currency, amount}] seřazené, CZK první. */
function byCurrency(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (typeof r.amount !== 'number') continue;
    const c = r.currency || 'CZK';
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c).push(r.amount);
  }
  return [...groups].map(([c, list]) => ({ currency: c, amount: sumMoney(list) })).sort((a, b) => (a.currency === 'CZK' ? -1 : b.currency === 'CZK' ? 1 : a.currency.localeCompare(b.currency)));
}

export default {
  name: 'majetek',
  init(ctx) {
    ctx.collection(ASSETS, { comp: 'private', schema: ASSET, trash: true });
    ctx.collection(LOG, { comp: 'private', schema: ENTRY, trash: true, index: { assetId: true } });
    ctx.collection(SYNC, { comp: 'private', schema: SYNC_SCHEMA });
    ctx.blobRefs(ASSETS, r => [...(r.files ?? []), ...(r.removedFiles ?? [])].map(f => f.blobId));

    const assets = () => ctx.col(ASSETS);
    const log = () => ctx.col(LOG);
    const today = () => localDay(ctx.clock());
    const hasDocs = () => typeof ctx.api.dokumenty?.add === 'function';
    const hasTerms = () => typeof ctx.api.terminy?.upsert === 'function';
    const quietLog = (what, e) => { if (!(e instanceof LockedError)) ctx.log(`majetek: ${what} ${describeError(e)}`); };
    const live = assetId => {
      const r = ID_RE.test(assetId) ? assets().get(assetId) : null;
      if (!r || r.deletedAt) throw new HttpError(404, 'Věc neexistuje.', { code: 'NOT_FOUND' });
      return r;
    };
    const entries = assetId => log().by('assetId', assetId).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

    /* ---------- termíny ---------- */

    /** Data, která hlídá Úkoly. Neutrální text: druh věci ano, její název ne. */
    function dates(rec) {
      if (!rec || rec.deletedAt) return [];
      const what = KINDS[rec.kind] ?? 'jiné';
      const car = rec.kind === 'auto';
      const link = `#/majetek/${rec.id}`;
      const out = [];
      if (rec.warrantyTo && rec.warrantyTo >= today()) out.push({ key: 'zaruka', label: 'Konec záruky', date: rec.warrantyTo, kind: 'zaruka', neutral: 'Blíží se konec záruky', leadDays: [30, 7] });
      const recent = d => d >= addDays(today(), -OVERDUE_DAYS);
      if (rec.insuranceTo && recent(rec.insuranceTo)) out.push({ key: 'pojisteni', label: 'Konec pojištění', date: rec.insuranceTo, kind: 'pojisteni', neutral: 'Blíží se konec pojištění', leadDays: [30, 7, 1] });
      if (rec.inspectionTo && recent(rec.inspectionTo)) out.push({ key: 'kontrola', label: car ? 'Technická kontrola' : 'Revize', date: rec.inspectionTo, kind: car ? 'auto' : 'jine', neutral: car ? 'Blíží se technická kontrola' : 'Blíží se revize', leadDays: [30, 7, 1] });
      const next = entries(rec.id).find(e => e.next);
      if (next && next.next >= today()) out.push({ key: 'udrzba', label: 'Plánovaná údržba', date: next.next, kind: car ? 'auto' : 'jine', neutral: 'Blíží se plánovaná údržba', leadDays: [14, 1] });
      return out.map(x => ({ ...x, link, title: `${x.label} (${what})`, sourceKey: `majetek:${rec.id}:${x.key}` }));
    }

    const termOf = x => ({ sourceKey: x.sourceKey, title: x.title, neutral: x.neutral, date: x.date, kind: x.kind, leadDays: x.leadDays, link: x.link });

    let syncChain = Promise.resolve();
    async function syncNow(assetId) {
      const api = ctx.api.terminy;
      if (typeof api?.upsert !== 'function') return false;
      const want = dates(assets().get(assetId)).map(termOf);
      const hash = want.length ? sha256hex(JSON.stringify(want)).slice(0, 32) : null;
      const state = ctx.col(SYNC).get(assetId);
      if ((state?.hash ?? null) === hash) return true;
      try {
        for (const t of want) await api.upsert(t);
        for (const key of state?.keys ?? []) if (!want.some(t => t.sourceKey === key)) await api.remove?.(key);
      } catch (e) { quietLog('termíny', e); return false; }
      if (hash) await ctx.col(SYNC).put({ id: assetId, hash, keys: want.map(t => t.sourceKey) });
      else await ctx.col(SYNC).del(assetId);
      return true;
    }
    const syncTerms = assetId => { const run = syncChain.then(() => syncNow(assetId)); syncChain = run.catch(e => quietLog('termíny', e)); return run; };

    ctx.on(`change:${ASSETS}`, ({ id: assetId }) => { syncTerms(assetId).catch(e => quietLog('termíny', e)); });
    ctx.on(`change:${LOG}`, ({ before, after }) => {
      for (const a of new Set([before?.assetId, after?.assetId].filter(Boolean))) syncTerms(a).catch(e => quietLog('termíny', e));
    });
    async function syncAll() {
      if (!hasTerms()) return;
      const ids = new Set([...assets().list(), ...assets().list({ deleted: true })].map(r => r.id));
      for (const s of ctx.col(SYNC).list()) ids.add(s.id);
      for (const a of ids) await syncTerms(a).catch(e => quietLog('termíny', e));
    }
    ctx.on('open:private', syncAll);
    // uplynulá záruka, proběhlá údržba a měsíc prošlé pojištění či STK z hlídače zmizí i bez nového odemčení
    ctx.daily('majetek.terminy', '03:40', syncAll, { comp: 'private' });

    /* ---------- doklady ---------- */

    function documents() {
      try { return ctx.col('documents')?.list() ?? null; } catch (e) { if (e instanceof LockedError) throw e; return null; }
    }
    const docView = d => ({ id: d.id, title: d.title ?? d.fileName ?? 'Dokument', kind: d.kind ?? null, date: d.date ?? null, issuer: d.issuer ?? null });

    /**
     * Doklady věci: odkazy z věci i dokumenty, které na věc odkazují samy (přiřazení v Dokumentech).
     * Dokument odpojený od věci (detachedDocIds) se vynechá, i když jeho odkaz v Dokumentech zůstal.
     */
    function linkedDocs(rec) {
      const docs = documents();
      if (!docs) return rec.docIds.map(d => ({ id: d, title: null, kind: null, date: null, missing: true }));
      const byId = new Map(docs.map(d => [d.id, d]));
      const ids = new Set(rec.docIds);
      const detached = new Set(rec.detachedDocIds ?? []);
      for (const d of docs) if (!detached.has(d.id) && Array.isArray(d.links) && d.links.some(l => l?.col === ASSETS && l?.id === rec.id)) ids.add(d.id);
      return [...ids].map(d => (byId.has(d) ? docView(byId.get(d)) : { id: d, title: null, kind: null, date: null, missing: true }));
    }
    /** Pole věci po připojení dokladu: v docIds, a pokud byl dřív odpojený, už ne mezi odpojenými. */
    const attached = (rec, docId) => ({ docIds: rec.docIds.includes(docId) ? rec.docIds : [...rec.docIds, docId], detachedDocIds: (rec.detachedDocIds ?? []).filter(d => d !== docId) });

    /**
     * Pro ostatní moduly (Dokumenty → „Přiřadit k majetku“): připojí doklad k věci a zapíše odkaz i do dokumentu
     * (dokumenty.link). → {ok:true, id} | {ok:false, reason:'NOT_FOUND'|'INVALID'}. Kolekci assets zapisuje jen Majetek.
     */
    async function attach(assetId, docId) {
      if (typeof docId !== 'string' || !ID_RE.test(docId)) return { ok: false, reason: 'INVALID' };
      const rec = typeof assetId === 'string' ? assets().get(assetId) : null;
      if (!rec || rec.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
      if (!rec.docIds.includes(docId) || (rec.detachedDocIds ?? []).includes(docId)) await assets().patch(rec.id, attached(rec, docId));
      try { await ctx.api.dokumenty?.link?.(docId, { col: ASSETS, id: rec.id }); } catch (e) { quietLog('odkaz v dokumentu', e); }
      return { ok: true, id: rec.id };
    }
    ctx.api.majetek = { attach };

    /* ---------- trasy ---------- */

    const assetBefore = (body, _req, old) => {
      check(ASSET_INPUT, body);
      return { ...body, docIds: old?.docIds ?? [], detachedDocIds: old?.detachedDocIds ?? [], files: old?.files ?? [], removedFiles: old?.removedFiles ?? [] };
    };
    ctx.crud('/api/majetek', ASSETS, {
      list: (_req, items) => items.sort((a, b) => a.name.localeCompare(b.name, 'cs')),
      before: assetBefore,
    });

    ctx.crud('/api/majetek-zaznamy', LOG, {
      list: (req, items) => {
        const a = req.query.get('vec');
        return items.filter(e => !a || e.assetId === a).sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
      },
      before: (body, _req, old) => {
        check(ENTRY, body);
        live(body.assetId);
        if (old && old.assetId !== body.assetId) throw new HttpError(422, 'Záznam nejde přesunout k jiné věci.', { code: 'INVALID', field: 'assetId' });
        return body;
      },
    });

    ctx.route('GET', '/api/majetek/prehled', async req => {
      const raw = req.query.get('rok');
      const thisYear = Number(today().slice(0, 4));
      const year = raw === null ? thisYear : /^\d{4}$/.test(raw) ? Number(raw) : NaN;
      if (!(year >= 1900 && year <= 2200)) throw new HttpError(422, 'Neplatný rok.', { code: 'INVALID', field: 'rok' });
      const list = assets().list();
      const names = new Map(list.map(a => [a.id, a]));
      const inYear = log().list(e => e.date.startsWith(`${year}-`) && names.has(e.assetId));
      const years = new Set([thisYear, ...log().list().map(e => Number(e.date.slice(0, 4))), ...list.filter(a => a.bought).map(a => Number(a.bought.slice(0, 4)))]);
      const d = today();
      const upcoming = list.flatMap(a => dates(a).map(x => ({ assetId: a.id, name: a.name, kind: a.kind, what: x.label, date: x.date, days: diffDays(d, x.date) })))
        .filter(x => x.days >= -OVERDUE_DAYS && x.days <= 90).sort((x, y) => (x.date < y.date ? -1 : 1));
      return {
        year, years: [...years].filter(y => y >= 1900 && y <= 2200).sort((x, y) => y - x),
        costs: byCurrency(inYear.map(e => ({ amount: e.cost, currency: e.currency }))),
        purchases: byCurrency(list.filter(a => a.bought?.startsWith(`${year}-`)).map(a => ({ amount: a.price, currency: a.currency }))),
        byAsset: list.map(a => ({ assetId: a.id, name: a.name, kind: a.kind, costs: byCurrency(inYear.filter(e => e.assetId === a.id).map(e => ({ amount: e.cost, currency: e.currency }))) })).filter(x => x.costs.length),
        upcoming,
        moduly: { dokumenty: hasDocs(), terminy: hasTerms(), seznamDokumentu: documents() !== null },
      };
    }, { comp: 'private' });

    ctx.route('GET', '/api/majetek/dokumenty', async () => {
      const docs = documents();
      if (!docs) return { available: false, items: [] };
      const items = docs.map(docView).sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? ''))).slice(0, 500);
      return { available: true, items };
    }, { comp: 'private' });

    ctx.route('GET', '/api/majetek/:id/doklady', async req => {
      const rec = live(req.params.id);
      return { docs: linkedDocs(rec), files: rec.files, moduly: { dokumenty: hasDocs(), seznamDokumentu: documents() !== null } };
    }, { comp: 'private' });

    ctx.route('POST', '/api/majetek/:id/doklady', async req => {
      check(LINK, req.body);
      const rec = live(req.params.id);
      const docs = documents();
      if (docs && !docs.some(d => d.id === req.body.docId)) throw new HttpError(404, 'Dokument neexistuje.', { code: 'NOT_FOUND', field: 'docId' });
      if (rec.docIds.includes(req.body.docId) && !(rec.detachedDocIds ?? []).includes(req.body.docId)) return rec;
      const next = await assets().patch(rec.id, attached(rec, req.body.docId), { rev: rec.rev });
      try { await ctx.api.dokumenty?.link?.(req.body.docId, { col: ASSETS, id: rec.id }); } catch (e) { quietLog('odkaz v dokumentu', e); }
      return next;
    }, { comp: 'private' });

    // Odpojí doklad od věci, ať je u ní zapsaný (docIds), nebo na ni odkazuje sám dokument. Dokument v Dokumentech zůstane.
    ctx.route('DELETE', '/api/majetek/:id/doklady/:docId', async req => {
      const rec = live(req.params.id);
      const docId = req.params.docId;
      if (!linkedDocs(rec).some(d => d.id === docId)) throw new HttpError(404, 'Doklad u věci není.', { code: 'NOT_FOUND' });
      const detached = [...(rec.detachedDocIds ?? []).filter(d => d !== docId), docId].slice(-200);
      const next = await assets().patch(rec.id, { docIds: rec.docIds.filter(d => d !== docId), detachedDocIds: detached }, { rev: rec.rev });
      // odkaz na věc zmizí i z dokumentu; detachedDocIds zůstává pojistkou, kdyby Dokumenty odkaz neodebraly
      try { await ctx.api.dokumenty?.unlink?.(docId, { col: ASSETS, id: rec.id }); } catch (e) { quietLog('odpojení v dokumentu', e); }
      return next;
    }, { comp: 'private' });

    // Nový doklad: s modulem Dokumenty se z něj stane dokument (přečte se, jde v něm hledat), bez něj zůstane přímo u věci.
    ctx.route('POST', '/api/majetek/:id/nahrat', async req => {
      check(UPLOAD, req.body);
      const rec = live(req.params.id);
      let info;
      try { info = await ctx.vault.blobInfo(req.body.blobId); } catch { throw new HttpError(404, 'Nahraný soubor se na serveru nenašel. Nahrajte ho znovu.', { code: 'NOT_FOUND' }); }
      if (info.comp !== 'private') throw new HttpError(422, 'Soubor nebyl nahraný do soukromé části trezoru.', { code: 'INVALID' });
      const name = typeof req.body.name === 'string' && req.body.name.trim() ? [...req.body.name.trim()].slice(0, 255).join('') : 'doklad';
      if (hasDocs()) {
        const r = await ctx.api.dokumenty.add({
          buffer: await ctx.vault.readBlob(req.body.blobId), name, title: `${DOC_LABELS[req.body.kind]}: ${rec.name}`.slice(0, 200), kind: req.body.kind,
          date: rec.bought ?? today(), tags: ['majetek'], source: { type: 'majetek', ref: rec.id }, read: true, link: { col: ASSETS, id: rec.id },
        });
        const docId = typeof r?.id === 'string' && ID_RE.test(r.id) ? r.id : null;
        if (!docId) throw new HttpError(502, 'Dokument se nepodařilo uložit.', { code: 'DOC' });
        const cur = assets().get(rec.id);
        return cur.docIds.includes(docId) && !(cur.detachedDocIds ?? []).includes(docId) ? cur : assets().patch(rec.id, attached(cur, docId), { rev: cur.rev });
      }
      if (rec.files.some(f => f.blobId === req.body.blobId)) return rec;
      let head = Buffer.alloc(0);
      for await (const part of ctx.vault.streamBlob(req.body.blobId)) { head = part; break; }
      const file = { blobId: req.body.blobId, name, mime: sniffMime(head), size: info.size, kind: req.body.kind, addedAt: new Date(ctx.clock()).toISOString() };
      return assets().patch(rec.id, { files: [...rec.files, file] }, { rev: rec.rev });
    }, { comp: 'private' });

    // Odebraný soubor jde 30 dní vrátit (koš na stránce Majetek); natrvalo ho smaže jen potvrzení heslem nebo uplynutí lhůty.
    ctx.route('DELETE', '/api/majetek/:id/soubory/:blobId', async req => {
      const rec = live(req.params.id);
      const file = rec.files.find(f => f.blobId === req.params.blobId);
      if (!file) throw new HttpError(404, 'Soubor u věci není.', { code: 'NOT_FOUND' });
      const removed = [...(rec.removedFiles ?? []), { ...file, removedAt: new Date(ctx.clock()).toISOString() }].slice(-50);
      return assets().patch(rec.id, { files: rec.files.filter(f => f.blobId !== file.blobId), removedFiles: removed }, { rev: rec.rev });
    }, { comp: 'private' });

    ctx.route('POST', '/api/majetek/:id/soubory/:blobId/vratit', async req => {
      const rec = live(req.params.id);
      const file = (rec.removedFiles ?? []).find(f => f.blobId === req.params.blobId);
      if (!file) throw new HttpError(404, 'Soubor v koši není.', { code: 'NOT_FOUND' });
      if (rec.files.length >= 50) throw new HttpError(422, 'U věci je už 50 souborů. Nejdřív některý odeberte.', { code: 'LIMIT' });
      const { removedAt: _r, ...back } = file;
      return assets().patch(rec.id, { files: [...rec.files, back], removedFiles: rec.removedFiles.filter(f => f.blobId !== file.blobId) }, { rev: rec.rev });
    }, { comp: 'private' });

    ctx.route('DELETE', '/api/majetek/:id/soubory/:blobId/natrvalo', async req => {
      const r = ID_RE.test(req.params.id) ? assets().get(req.params.id) : null;
      if (!r || !(r.removedFiles ?? []).some(f => f.blobId === req.params.blobId)) throw new HttpError(404, 'Soubor v koši není.', { code: 'NOT_FOUND' });
      await assets().patch(r.id, { removedFiles: r.removedFiles.filter(f => f.blobId !== req.params.blobId) }, { rev: r.rev });
      return { ok: true };
    }, { comp: 'private', sudo: true });

    /** Soubory odebrané před víc než 30 dny se uvolní (úklid jádra je pak smaže). */
    async function purgeRemovedFiles() {
      const limit = new Date(ctx.clock() - KEEP_REMOVED_DAYS * 86_400_000).toISOString();
      for (const r of [...assets().list(), ...assets().list({ deleted: true })]) {
        const keep = (r.removedFiles ?? []).filter(f => f.removedAt > limit);
        if (keep.length !== (r.removedFiles ?? []).length) await assets().patch(r.id, { removedFiles: keep }).catch(e => quietLog('úklid souborů', e));
      }
    }
    ctx.daily('majetek.kos', '03:50', purgeRemovedFiles, { comp: 'private' });

    /* ---------- Dnes a hledání ---------- */

    // S modulem Úkoly hlídá data jeho seznam termínů; bez něj je ukáže Dnes (jen při otevřené soukromé části).
    ctx.today(() => {
      const list = assets().list();
      if (hasTerms()) return [];
      const d = today();
      return list.flatMap(a => dates(a).map(x => ({ x, a, left: diffDays(d, x.date) })))
        .filter(({ left }) => left >= -30 && left <= 30)
        .map(({ x, a, left }) => ({
          id: `majetek:${a.id}:${x.key}`, kind: 'majetek', title: `${x.label}: ${a.name}`,
          sub: left < 0 ? `uplynulo ${czDay(x.date)}` : `${czDay(x.date)}`, date: x.date, urgency: left < 0 ? 2 : left <= 7 ? 2 : 1, link: x.link,
        }));
    });

    ctx.searchable(ASSETS, r => ({
      title: r.name,
      text: [KINDS[r.kind], r.vendor, r.serial, r.note].filter(Boolean).join(' '),
      date: r.bought, kind: 'majetek', link: `#/majetek/${r.id}`,
    }));
    ctx.searchable(LOG, e => ({ title: e.title, text: e.note ?? '', date: e.date, kind: 'majetek', link: `#/majetek/${e.assetId}` }));
  },
};
