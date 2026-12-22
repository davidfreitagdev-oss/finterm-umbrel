// Datová schránka: archiv ručně nahraných souborů ZFO (zprávy a doručenky), přílohy do Dokumentů, lhůty z předvoleb,
// připomínka přerazítkování. Aplikace se do schránky nikdy nepřihlašuje: přihlášení má účinky doručení.
import { ConflictError, HttpError, ID_RE, LockedError, addMonths, diffDays, localDay, newId, sha256hex } from '../util.js';
import { validate } from '../schema.js';
import { describeError, sniffMime } from '../http.js';
import { DEADLINE_NOTE, PRESETS, PRESET_IDS, ZFO_MIME, ZfoError, computeDeadline, readZfoOffload } from '../zfo.js';

const COL = 'dataBox';
const SYNC = 'dataBoxSync';
const MB = 1024 * 1024;
const CHECK_EVERY_DAYS = 30;
const CHECK_BYTES = 200 * MB;
const RESTAMP_MONTHS = 60;
const PROMPT_DAYS = 30;

const text = max => ({ type: ['string', 'null'], maxLength: max });
const day = { type: ['string', 'null'], format: 'date' };
const time = { type: ['string', 'null'], format: 'datetime' };
const hex64 = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const blobId = { type: 'string', pattern: '^[0-9a-f]{32}$' };
const SEALS = ['sedi', 'nesedi', 'zadna', 'nejde'];
const FORMATS = ['zfo', 'xml'];

const VERSION = {
  type: 'object',
  properties: { blobId, sha256: hex64, size: { type: 'integer', minimum: 1 }, format: { enum: FORMATS }, uploadedAt: { type: 'string', format: 'datetime' }, sealedAt: time, seal: { enum: SEALS } },
  required: ['blobId', 'sha256', 'size', 'uploadedAt'],
};

const SCHEMA = {
  type: 'object',
  properties: {
    dmId: { type: 'string', pattern: '^[0-9A-Za-z_-]{1,32}$' },
    type: { enum: ['zprava', 'dorucenka'] },
    dir: { type: ['string', 'null'], enum: ['prijata', 'odeslana'] },
    format: { enum: FORMATS },
    msgType: { type: ['string', 'null'], pattern: '^[A-Z]{1,2}$' },
    sender: text(500), senderBox: text(20), senderAddress: text(500), senderType: { type: ['integer', 'null'], minimum: 0, maximum: 999 },
    recipient: text(500), recipientBox: text(20), recipientAddress: text(500), toHands: text(200),
    subject: text(500),
    ref: { type: 'object', properties: { senderRef: text(100), senderIdent: text(100), recipientRef: text(100), recipientIdent: text(100) } },
    legal: text(200),
    personal: { type: ['boolean', 'null'] },
    substAllowed: { type: ['boolean', 'null'] },
    delivered: time, accepted: time,
    status: { type: ['integer', 'null'], minimum: 0, maximum: 99 },
    how: { type: ['string', 'null'], enum: ['prihlasenim', 'fikci'] },
    events: { type: 'array', maxItems: 50, items: { type: 'object', properties: { at: time, code: text(8), text: text(1000) } } },
    files: {
      type: 'array', maxItems: 200,
      items: {
        type: 'object',
        properties: { name: { type: 'string', minLength: 1, maxLength: 255 }, mime: text(121), role: text(20), size: { type: 'integer', minimum: 0 }, sha256: hex64, blobId: { type: ['string', 'null'], format: 'id' }, docId: { type: ['string', 'null'], format: 'id' } },
        required: ['name', 'size', 'sha256'],
      },
    },
    blobId, sha256: hex64, size: { type: 'integer', minimum: 1, maximum: 40 * MB },
    versions: { type: 'array', maxItems: 20, items: VERSION },
    seal: { enum: SEALS }, sealedAt: time,
    uploadedAt: { type: 'string', format: 'datetime' },
    checkedAt: time,
    integrity: { type: ['string', 'null'], enum: ['ok', 'zmena'] },
    deadline: day,
    deadlineType: { type: ['string', 'null'], enum: PRESET_IDS },
    deadlineBase: day,
    restampAt: day,
    note: text(4000),
    source: { type: 'object', properties: { type: { enum: ['soubor', 'priloha'] }, ref: text(255) } },
  },
  required: ['dmId', 'type', 'blobId', 'sha256', 'size', 'uploadedAt', 'files', 'seal'],
};

const SYNC_SCHEMA = { type: 'object', properties: { hash: { type: 'string', maxLength: 64 }, keys: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 120 } } }, required: ['hash'] };

const IMPORT = {
  type: 'object',
  properties: { files: { type: 'array', maxItems: 20, items: { type: 'object', properties: { blobId, name: { type: ['string', 'null'], maxLength: 255 } }, required: ['blobId'] } } },
  required: ['files'],
};
const DEADLINE = { type: 'object', properties: { preset: { enum: PRESET_IDS }, date: day, rev: { type: ['integer', 'null'], minimum: 1 } }, required: ['preset'] };
const NOTE = { type: 'object', properties: { note: text(4000) } };
const AS_DOC = { type: 'object', properties: { blobId, name: { type: ['string', 'null'], maxLength: 255 } }, required: ['blobId'] };

function check(schema, body) {
  const { ok, errors } = validate(schema, body);
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
}

const czDay = d => (d ? `${Number(d.slice(8, 10))}. ${Number(d.slice(5, 7))}. ${d.slice(0, 4)}` : '');
const plainName = n => (typeof n === 'string' && n.trim() ? [...n.trim()].slice(0, 255).join('') : 'soubor.zfo');

function fieldsOf(rec) {
  const { id: _i, rev: _r, createdAt: _c, updatedAt: _u, deletedAt: _d, ...rest } = rec;
  return rest;
}

/** Údaje obálky ze souboru; uživatelská pole (poznámka, lhůta) se tu nemění. */
function envelope(z) {
  const keys = ['format', 'type', 'dir', 'msgType', 'dmId', 'sender', 'senderBox', 'senderAddress', 'senderType', 'recipient', 'recipientBox', 'recipientAddress', 'toHands',
    'subject', 'ref', 'legal', 'personal', 'substAllowed', 'delivered', 'accepted', 'status', 'how', 'events'];
  return Object.fromEntries(keys.map(k => [k, z[k] ?? null]));
}

/* ---------- který soubor zprávy je hlavní ---------- */

// Zapečetěné ZFO má přednost před nepodepsaným XML; soubor, jehož obsah pečeti neodpovídá, je nejhorší.
const SEAL_RANK = { sedi: 4, nejde: 3, zadna: 2, nesedi: 0 };
const fileRank = f => ((f.format ?? 'zfo') === 'xml' ? 1 : SEAL_RANK[f.seal] ?? 0);
/** Čas pečeti; pozdější než nahrání (cizí soubor) se nebere, platí čas nahrání. */
const sealTime = f => (f.sealedAt && f.sealedAt <= f.uploadedAt ? f.sealedAt : null);

/**
 * Je soubor `a` lepší hlavní soubor než `b`? Rozhoduje kvalita, mezi stejně dobrými novější pečeť (přerazítkování),
 * pak novější nahrání. Pořadí nahrání samo nerozhoduje: starší stažení ani XML nevytlačí přerazítkované ZFO.
 */
export function betterFile(a, b) {
  const ra = fileRank(a), rb = fileRank(b);
  if (ra !== rb) return ra > rb;
  const sa = sealTime(a) ?? '', sb = sealTime(b) ?? '';
  if (sa !== sb) return sa > sb;
  return (a.uploadedAt ?? '') >= (b.uploadedAt ?? '');
}

/**
 * Konec platnosti razítka podle hlavního souboru: zhruba 5 let od pečeti (nebo od nahrání). Jen u zpráv
 * a jen u ZFO s pečetí; XML ani ZFO bez pečeti razítko nemají a přerazítkovat nejdou.
 */
export function restampOf(type, f) {
  if (type !== 'zprava' || (f.format ?? 'zfo') === 'xml' || f.seal === 'zadna') return null;
  return addMonths(localDay(sealTime(f) ?? f.uploadedAt), RESTAMP_MONTHS);
}

const mainFile = r => ({ blobId: r.blobId, sha256: r.sha256, size: r.size, format: r.format ?? 'zfo', uploadedAt: r.uploadedAt, sealedAt: r.sealedAt ?? null, seal: r.seal });

/** Pořadí přílohy z adresy; mimo rozsah = 404. */
function fileIndex(raw, count) {
  const n = /^\d{1,3}$/.test(raw) ? Number(raw) : -1;
  if (n < 0 || n >= count) throw new HttpError(404, 'Příloha neexistuje.', { code: 'NOT_FOUND' });
  return n;
}

export default {
  name: 'datovka',
  init(ctx) {
    ctx.collection(COL, { comp: 'private', schema: SCHEMA, trash: true, index: { dmId: true } });
    ctx.collection(SYNC, { comp: 'private', schema: SYNC_SCHEMA });
    ctx.blobRefs(COL, r => [r.blobId, ...(r.versions ?? []).map(v => v.blobId)]);

    const col = () => ctx.col(COL);
    const now = () => new Date(ctx.clock()).toISOString();
    const today = () => localDay(ctx.clock());
    const hasDocs = () => typeof ctx.api.dokumenty?.add === 'function';
    const hasTerms = () => typeof ctx.api.terminy?.upsert === 'function';
    const live = id => {
      const r = ID_RE.test(id) ? col().get(id) : null;
      if (!r || r.deletedAt) throw new HttpError(404, 'Zpráva neexistuje.', { code: 'NOT_FOUND' });
      return r;
    };
    const quietLog = (what, e) => { if (!(e instanceof LockedError)) ctx.log(`datovka: ${what} ${describeError(e)}`); };

    // Nahrávání a zápisy z jedné zprávy jdou po jednom, aby dvě stejná ZFO nevytvořila dva záznamy.
    let chain = Promise.resolve();
    const serial = fn => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };

    /* ---------- termíny (hlídač v modulu Úkoly) ---------- */

    function wantedTerms(rec) {
      if (!rec || rec.deletedAt) return [];
      const link = `#/datovka/zpravy/${rec.id}`;
      const out = [];
      // do části ops jde jen neutrální text: žádný předmět ani odesílatel
      if (rec.deadline && rec.deadlineType !== 'zadna') {
        out.push({ sourceKey: `datovka:${rec.id}:lhuta`, title: 'Lhůta u datové zprávy', neutral: 'Blíží se lhůta u datové zprávy', date: rec.deadline, kind: 'datovka', leadDays: [7, 3, 1], link });
      }
      if (rec.restampAt) {
        out.push({ sourceKey: `datovka:${rec.id}:razitko`, title: 'Přerazítkovat datovou zprávu', neutral: 'Přerazítkovat datovou zprávu', date: rec.restampAt, kind: 'datovka', leadDays: [60, 14, 1], link });
      }
      return out;
    }

    let syncChain = Promise.resolve();
    async function syncNow(id) {
      const api = ctx.api.terminy;
      if (typeof api?.upsert !== 'function') return false;
      const want = wantedTerms(col().get(id));
      const hash = want.length ? sha256hex(JSON.stringify(want)).slice(0, 32) : null;
      const state = ctx.col(SYNC).get(id);
      if ((state?.hash ?? null) === hash) return true;
      try {
        for (const t of want) await api.upsert(t);
        for (const key of state?.keys ?? []) if (!want.some(t => t.sourceKey === key)) await api.remove?.(key);
      } catch (e) { quietLog('termíny', e); return false; }
      if (hash) await ctx.col(SYNC).put({ id, hash, keys: want.map(t => t.sourceKey) });
      else await ctx.col(SYNC).del(id);
      return true;
    }
    const syncTerms = id => { const run = syncChain.then(() => syncNow(id)); syncChain = run.catch(e => quietLog('termíny', e)); return run; };

    ctx.on(`change:${COL}`, ({ id, before, after }) => {
      // smazání, obnovení z koše a vymazání natrvalo přes společné trasy
      if (!!(before && !before.deletedAt) !== !!(after && !after.deletedAt)) syncTerms(id).catch(e => quietLog('termíny', e));
    });
    ctx.on('open:private', async () => {
      if (!hasTerms()) return;
      const ids = new Set([...col().list(), ...col().list({ deleted: true })].map(r => r.id));
      for (const s of ctx.col(SYNC).list()) ids.add(s.id);
      for (const id of ids) await syncTerms(id).catch(e => quietLog('termíny', e));
    });

    /* ---------- nahrání ---------- */

    async function attachToDocs(recId, z, prev = []) {
      const add = ctx.api.dokumenty?.add;
      const date = localDay(z.accepted ?? z.delivered) ?? today();
      const out = [];
      for (const f of z.files) {
        let docId = prev.find(p => p.sha256 === f.sha256 && p.docId)?.docId ?? null;
        if (!docId && typeof add === 'function' && f.size && f.data && f.role !== 'signature' && f.role !== 'meta') {
          const title = [...(z.files.length > 1 && z.subject ? `${z.subject} – ${f.name}` : z.subject ?? f.name)].slice(0, 200).join('');
          try {
            const r = await add({ buffer: f.data, name: f.name, title, kind: 'datovka', date, tags: ['datová schránka'], source: { type: 'datovka', ref: recId }, read: true, link: { col: COL, id: recId } });
            docId = typeof r?.id === 'string' && ID_RE.test(r.id) ? r.id : null;
          } catch (e) { quietLog('příloha do dokumentů', e); }
        }
        out.push({ name: f.name, mime: f.mime, role: f.role, size: f.size, sha256: f.sha256, blobId: null, docId });
      }
      return out;
    }

    /** Údaje ze souboru, které by neprošly schématem záznamu: zpráva se odmítne dřív, než se cokoli uloží. */
    function contentProblem(z, file) {
      const probe = {
        ...envelope(z), ...file, blobId: '0'.repeat(32), versions: [], checkedAt: file.uploadedAt, integrity: 'ok',
        files: z.files.map(f => ({ name: f.name, mime: f.mime, role: f.role, size: f.size, sha256: f.sha256, blobId: null, docId: null })),
      };
      return validate(SCHEMA, probe).ok ? null : 'Zpráva obsahuje údaj v nečekaném tvaru, proto ji aplikace neuloží. Stáhněte ji z portálu znovu.';
    }

    /**
     * Uloží jedno ZFO. `blobId` = už uložený původní soubor; bez něj se bajty zapíšou, až když jsou potřeba.
     * Duplicita se pozná podle čísla zprávy a druhu, ne podle otisku: dvě stažení téže zprávy se mohou lišit.
     * Volá se jen přes serial(). Mezi čtením a zápisem jsou await (Dokumenty, zápis souboru), proto se záznam po nich
     * čte znovu a mění se jen pole souboru a obálky: lhůta a poznámka uložené mezitím zůstanou.
     */
    async function importBuffer(buf, { blobId: stored = null, name, source }) {
      let z;
      try { z = await readZfoOffload(ctx.offload, buf, { data: true }); } catch (e) {
        if (e instanceof ZfoError) return { name, ok: false, code: e.code, message: e.message };
        throw e;
      }
      const sha = sha256hex(buf);
      const at = now();
      const file = { sha256: sha, size: buf.length, format: z.format, seal: z.seal, sealedAt: z.sealedAt, uploadedAt: at };
      const problem = contentProblem(z, file);
      if (problem) return { name, ok: false, code: 'OBSAH', message: problem };
      const same = [...col().by('dmId', z.dmId), ...col().by('dmId', z.dmId, { deleted: true })].filter(r => r.type === z.type);
      const existing = same.find(r => !r.deletedAt) ?? same[0] ?? null;
      const view = (rec, status) => ({ name, ok: true, status, id: rec.id, type: rec.type, dir: rec.dir, subject: rec.subject, sender: rec.sender });
      if (existing && (existing.sha256 === sha || existing.versions.some(v => v.sha256 === sha))) {
        const rec = existing.deletedAt ? await col().restore(existing.id) : existing;
        return view(rec, 'duplicate');
      }
      const id = existing?.id ?? newId();
      // nový soubor se stane hlavním, jen když je lepší; jinak se jen přidá mezi verze (obálka a přílohy zůstanou z hlavního)
      const promote = !existing || betterFile(file, mainFile(existing));
      file.blobId = stored ?? (await ctx.vault.writeBlob('private', buf)).id;
      const files = promote ? await attachToDocs(id, z, existing?.files ?? []) : null;
      const cur = existing ? col().get(id) : null;
      let rec;
      try {
        if (!cur) {
          rec = await col().put({
            id, ...envelope(z), ...file, files: files ?? (await attachToDocs(id, z)), versions: [], checkedAt: at, integrity: 'ok',
            deadline: null, deadlineType: null, deadlineBase: null, restampAt: restampOf(z.type, file), note: null, source,
          });
        } else if (promote) {
          const versions = [...cur.versions, mainFile(cur)].slice(-20);
          rec = await col().patch(id, { ...envelope(z), ...file, files, versions, checkedAt: at, integrity: 'ok', restampAt: restampOf(z.type, file) });
        } else {
          rec = await col().patch(id, { versions: [...cur.versions, file].slice(-20) });
        }
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 422) throw e;
        quietLog('uložení zprávy', e);
        return { name, ok: false, code: 'OBSAH', message: 'Zpráva obsahuje údaj v nečekaném tvaru, proto ji aplikace neuloží. Stáhněte ji z portálu znovu.' };
      }
      if (rec.deletedAt) rec = await col().restore(id);
      await syncTerms(id);
      return view(rec, existing ? 'version' : 'new');
    }

    /** Uložený soubor zprávy; `data` jako u readZfo (true = obsah všech příloh, číslo = jen té jedné). */
    async function readStored(rec, data = true) {
      const buf = await ctx.vault.readBlob(rec.blobId);
      try { return await readZfoOffload(ctx.offload, buf, { data }); } catch (e) {
        if (e instanceof ZfoError) throw new HttpError(422, 'Uložený soubor zprávy nejde přečíst.', { code: 'ZFO' });
        throw e;
      }
    }

    /** Kontrola, že uložený soubor je stejný jako při nahrání. Do záznamu jde jen výsledek. */
    async function verify(rec) {
      let same = false;
      try { same = sha256hex(await ctx.vault.readBlob(rec.blobId)) === rec.sha256; } catch (e) {
        if (e instanceof LockedError) throw e;
        quietLog('kontrola souboru', e);
      }
      return col().patch(rec.id, { checkedAt: now(), integrity: same ? 'ok' : 'zmena' });
    }

    /* ---------- trasy ---------- */

    ctx.route('GET', '/api/datovka/stav', async () => ({
      moduly: { dokumenty: hasDocs(), terminy: hasTerms(), ai: !!ctx.api.ai?.enabled?.() },
      presets: PRESETS, note: DEADLINE_NOTE, count: col().count(),
    }), { comp: 'private' });

    const when = r => r.accepted ?? r.delivered ?? r.uploadedAt;
    ctx.crud('/api/datovka', COL, {
      list: (_req, items) => items.sort((a, b) => (when(a) < when(b) ? 1 : when(a) > when(b) ? -1 : 0)),
      before: (body, _req, old) => {
        if (!old) throw new HttpError(422, 'Zprávu přidáte nahráním souboru ZFO.', { code: 'INVALID' });
        check(NOTE, body);
        return { ...fieldsOf(old), note: body.note ?? null };
      },
    });

    ctx.route('POST', '/api/datovka/nahrat', async req => {
      check(IMPORT, req.body);
      const results = [];
      for (const f of req.body.files) {
        const name = plainName(f.name);
        results.push(await serial(async () => {
          let info;
          try { info = await ctx.vault.blobInfo(f.blobId); } catch {
            return { name, ok: false, code: 'NENALEZEN', message: 'Nahraný soubor se na serveru nenašel. Nahrajte ho znovu.' };
          }
          if (info.comp !== 'private') return { name, ok: false, code: 'CAST', message: 'Soubor nebyl nahraný do soukromé části trezoru. Nahrajte ho znovu.' };
          return importBuffer(await ctx.vault.readBlob(f.blobId), { blobId: f.blobId, name, source: { type: 'soubor', ref: name } });
        }));
      }
      return { results };
    }, { comp: 'private' });

    ctx.route('GET', '/api/datovka/:id/lhuty', async req => {
      const rec = live(req.params.id);
      return { note: DEADLINE_NOTE, presets: PRESETS.map(p => ({ ...p, ...(computeDeadline(p.id, rec) ?? { date: null, base: null }) })) };
    }, { comp: 'private' });

    ctx.route('POST', '/api/datovka/:id/lhuta', async req => {
      check(DEADLINE, req.body);
      const rec = live(req.params.id);
      if (req.body.rev && req.body.rev !== rec.rev) throw new ConflictError();
      const { preset } = req.body;
      let deadline = null, deadlineBase = null;
      if (preset === 'vlastni') {
        if (!req.body.date) throw new HttpError(422, 'Zadejte datum konce lhůty podle poučení.', { code: 'INVALID', field: 'date' });
        deadline = req.body.date;
      } else if (preset !== 'zadna') {
        const c = computeDeadline(preset, rec);
        if (!c) throw new HttpError(422, 'Ve zprávě chybí den doručení, proto lhůtu nejde spočítat. Zvolte jinou lhůtu a zadejte datum podle poučení.', { code: 'NO_BASE', field: 'preset' });
        deadline = c.date;
        deadlineBase = c.base;
      }
      const next = await col().patch(rec.id, { deadline, deadlineType: preset, deadlineBase }, { rev: rec.rev });
      await syncTerms(rec.id);
      return next;
    }, { comp: 'private' });

    ctx.route('DELETE', '/api/datovka/:id/lhuta', async req => {
      const rec = live(req.params.id);
      const next = await col().patch(rec.id, { deadline: null, deadlineType: null, deadlineBase: null }, { rev: rec.rev });
      await syncTerms(rec.id);
      return next;
    }, { comp: 'private' });

    ctx.route('POST', '/api/datovka/:id/kontrola', async req => verify(live(req.params.id)), { comp: 'private' });

    ctx.route('GET', '/api/datovka/:id/soubor', async req => {
      const rec = live(req.params.id);
      const raw = req.query.get('verze');
      const k = raw === null ? null : /^\d{1,2}$/.test(raw) ? Number(raw) : -1;
      if (k !== null && (k < 0 || k >= rec.versions.length)) throw new HttpError(404, 'Tato verze souboru neexistuje.', { code: 'NOT_FOUND' });
      const src = k === null ? rec : rec.versions[k];
      const { size } = await ctx.vault.blobInfo(src.blobId);
      const ext = (src.format ?? 'zfo') === 'xml' ? 'xml' : 'zfo';
      return ctx.file({ body: ctx.vault.streamBlob(src.blobId), size, mime: ext === 'xml' ? 'application/xml' : ZFO_MIME, name: `${rec.type === 'dorucenka' ? 'dorucenka' : 'zprava'}_${rec.dmId}${k === null ? '' : `_verze-${k + 1}`}.${ext}` });
    }, { comp: 'private' });

    ctx.route('GET', '/api/datovka/:id/prilohy/:n', async req => {
      const rec = live(req.params.id);
      const n = fileIndex(req.params.n, rec.files.length);
      const z = await readStored(rec, n);
      const f = z.files[n];
      if (!f || f.sha256 !== rec.files[n].sha256) throw new HttpError(409, 'Příloha v uloženém souboru neodpovídá záznamu.', { code: 'MISMATCH' });
      return ctx.file({ body: f.data, name: rec.files[n].name, mime: sniffMime });
    }, { comp: 'private' });

    ctx.route('POST', '/api/datovka/:id/prilohy/:n/nacist', async req => serial(async () => {
      const rec = live(req.params.id);
      const n = fileIndex(req.params.n, rec.files.length);
      const f = (await readStored(rec, n)).files[n];
      if (!f?.size) throw new HttpError(422, 'Příloha je prázdná.', { code: 'EMPTY' });
      return importBuffer(f.data, { name: rec.files[n].name, source: { type: 'priloha', ref: rec.id } });
    }), { comp: 'private' });

    ctx.route('POST', '/api/datovka/:id/dokumenty', async req => serial(async () => {
      if (!hasDocs()) throw new HttpError(409, 'Modul Dokumenty není k dispozici.', { code: 'NO_MODULE' });
      const rec = live(req.params.id);
      const z = await readStored(rec);
      const files = await attachToDocs(rec.id, { ...z, subject: rec.subject }, rec.files);
      return col().patch(rec.id, { files });
    }), { comp: 'private' });

    // Formulář Software602 (také .zfo) nebo jiný soubor, který není datovou zprávou, jde uložit jako obyčejný dokument.
    ctx.route('POST', '/api/datovka/jako-dokument', async req => {
      check(AS_DOC, req.body);
      if (!hasDocs()) throw new HttpError(409, 'Modul Dokumenty není k dispozici.', { code: 'NO_MODULE' });
      let info;
      try { info = await ctx.vault.blobInfo(req.body.blobId); } catch { throw new HttpError(404, 'Nahraný soubor se na serveru nenašel. Nahrajte ho znovu.', { code: 'NOT_FOUND' }); }
      if (info.comp !== 'private') throw new HttpError(422, 'Soubor nebyl nahraný do soukromé části trezoru.', { code: 'INVALID' });
      const name = plainName(req.body.name);
      const r = await ctx.api.dokumenty.add({ buffer: await ctx.vault.readBlob(req.body.blobId), name, title: name, kind: 'jine', date: today(), tags: [], source: { type: 'soubor', ref: name }, read: false });
      return { docId: typeof r?.id === 'string' ? r.id : null, duplicate: !!r?.duplicate };
    }, { comp: 'private' });

    /* ---------- Dnes, hledání, kontrola souborů ---------- */

    ctx.today(() => {
      const items = [];
      const d = today();
      const terms = hasTerms();
      for (const r of col().list()) {
        const link = `#/datovka/zpravy/${r.id}`;
        const what = r.subject ?? `Zpráva č. ${r.dmId}`;
        if (r.integrity === 'zmena') items.push({ id: `datovka:soubor:${r.id}`, kind: 'varovani', title: 'Uložený soubor datové zprávy je poškozený', sub: `${what} · nahrajte ZFO znovu`, urgency: 3, link });
        if (!terms && r.deadline && r.deadlineType !== 'zadna') {
          const left = diffDays(d, r.deadline);
          if (left >= -3 && left <= 14) {
            items.push({ id: `datovka:lhuta:${r.id}`, kind: 'datovka', title: left < 0 ? 'Lhůta u datové zprávy uplynula' : 'Lhůta u datové zprávy', sub: `${what} · ${left < 0 ? 'uplynula' : 'do'} ${czDay(r.deadline)}. ${DEADLINE_NOTE}`, date: r.deadline, urgency: left <= 1 ? 3 : left <= 5 ? 2 : 1, link });
          }
        }
        if (!terms && r.restampAt && diffDays(d, r.restampAt) <= 30) {
          items.push({ id: `datovka:razitko:${r.id}`, kind: 'datovka', title: 'Přerazítkovat datovou zprávu', sub: `${what} · razítko v souboru platí zhruba do ${czDay(r.restampAt)}`, date: r.restampAt, urgency: 1, link });
        }
        if (r.type === 'zprava' && r.dir === 'prijata' && !r.deadlineType && diffDays(localDay(r.uploadedAt), d) <= PROMPT_DAYS) {
          items.push({ id: `datovka:volba:${r.id}`, kind: 'datovka', title: 'Zkontrolujte lhůtu u datové zprávy', sub: `${what}${r.sender ? ` · ${r.sender}` : ''}`, date: localDay(r.uploadedAt), urgency: 1, link });
        }
      }
      return items;
    });

    ctx.searchable(COL, r => ({
      title: r.subject ?? `Datová zpráva č. ${r.dmId}`,
      text: [r.type === 'dorucenka' ? 'doručenka' : 'datová zpráva', r.sender, r.recipient, r.dmId, r.ref?.senderRef, r.ref?.senderIdent, r.ref?.recipientRef, r.ref?.recipientIdent, r.note, ...r.files.map(f => f.name)].filter(Boolean).join(' '),
      date: r.accepted ?? r.delivered ?? r.uploadedAt,
      kind: 'datovka',
      link: `#/datovka/zpravy/${r.id}`,
    }));

    ctx.every('datovka.kontrola', 6 * 60, async () => {
      const d = today();
      const due = col().list(r => !r.checkedAt || diffDays(localDay(r.checkedAt), d) >= CHECK_EVERY_DAYS)
        .sort((a, b) => ((a.checkedAt ?? '') < (b.checkedAt ?? '') ? -1 : 1));
      let bytes = 0;
      for (const r of due) {
        if (bytes >= CHECK_BYTES) break;
        bytes += r.size;
        await serial(() => verify(r));
      }
    }, { comp: 'private' });
  },
};
