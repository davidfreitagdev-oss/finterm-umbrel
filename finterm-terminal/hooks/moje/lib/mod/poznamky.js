// Poznámky (část `private`): text nebo hlasová nahrávka z telefonu. S AI počítačem se nahrávka přepíše a AI navrhne,
// zda jde o úkol, termín, zápis do deníku nebo jen poznámku. Návrh se nikam nezapíše, dokud ho uživatel nepotvrdí.
import { ConflictError, HttpError, LockedError, localDay } from '../util.js';
import { sniffMime } from '../http.js';
import { check, oneLine, serializer, tidy } from './ukoly/common.js';

const KINDS = ['ukol', 'termin', 'denik', 'poznamka'];
const AI_STATES = ['vypnuto', 'ceka', 'bezi', 'hotovo', 'chyba'];
const KIND_TEXT = { ukol: 'úkol', termin: 'termín', denik: 'zápis do deníku', poznamka: 'poznámka' };
const BLOB = '^[0-9a-f]{32}$';
// Typy podle obsahu (sniffMime), které jsou zvuk: m4a, mp3, ogg, wav; mp4 bez rozlišení zvuk/video (některé diktafony).
const AUDIO_MIME = new Set(['audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'video/mp4']);

const SYMPTOM = {
  type: ['string', 'object'], maxLength: 200,
  properties: { name: { type: ['string', 'null'], maxLength: 120 }, severity: { type: ['integer', 'null'], minimum: 0, maximum: 10 } },
};
// Stav a návrh zapisuje modul ai (MODULY kap. 1 a 5, úloha note.sort): ai.kind, ai.title, ai.due, ai.symptoms.
const AI = {
  type: ['object', 'null'],
  properties: {
    status: { type: 'string', enum: AI_STATES },
    model: { type: ['string', 'null'], maxLength: 200 },
    at: { type: ['string', 'null'], format: 'datetime' },
    error: { type: ['string', 'null'], maxLength: 500 },
    unsure: { type: ['array', 'null'], maxItems: 40, items: { type: 'string', maxLength: 120 } },
    kind: { type: ['string', 'null'], enum: KINDS },
    title: { type: ['string', 'null'], maxLength: 300 },
    due: { type: ['string', 'null'], format: 'date' },
    symptoms: { type: ['array', 'null'], maxItems: 20, items: SYMPTOM },
  },
  required: ['status'],
};
const NOTE = {
  type: 'object',
  properties: {
    text: { type: ['string', 'null'], maxLength: 20000 },
    // 'uzivatel' = text napsal uživatel; jinak je text u nahrávky přepis z AI (modul ai ho ukládá do `text`)
    textBy: { type: ['string', 'null'], enum: ['uzivatel'] },
    blobId: { type: ['string', 'null'], pattern: BLOB },
    fileName: { type: ['string', 'null'], maxLength: 200 },
    mime: { type: ['string', 'null'], maxLength: 100 },
    size: { type: ['integer', 'null'], minimum: 0 },
    transcript: { type: ['string', 'null'], maxLength: 50000 },
    ai: AI,
    state: { type: 'string', enum: ['nova', 'potvrzeno', 'zahozeno'] },
    result: {
      type: ['object', 'null'],
      properties: { type: { type: 'string', enum: KINDS }, ref: { type: ['string', 'null'], maxLength: 200 }, link: { type: ['string', 'null'], maxLength: 300, pattern: '^#/' } },
      required: ['type'],
    },
  },
  required: ['state'],
};

const NEW_NOTE = {
  type: 'object',
  properties: {
    text: { type: ['string', 'null'], maxLength: 20000 },
    // ID blobu (ROZHRANI.md: api.post('/poznamky', {audio: a.blobId})) nebo {blobId, name}
    audio: { type: ['string', 'object', 'null'], pattern: BLOB, properties: { blobId: { type: 'string', pattern: BLOB }, name: { type: ['string', 'null'], maxLength: 200 } }, required: ['blobId'] },
  },
};
const EDIT_NOTE = { type: 'object', properties: { rev: { type: 'integer', minimum: 1 }, text: NEW_NOTE.properties.text }, required: ['rev'] };
const CONFIRM = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: KINDS },
    title: { type: ['string', 'null'], maxLength: 200 },
    due: { type: ['string', 'null'], format: 'date' },
    note: { type: ['string', 'null'], maxLength: 4000 },
    // příznaky do deníku jen ty, které uživatel v kontrole návrhu přijal nebo upravil; z návrhu AI se nic nebere
    symptoms: {
      type: ['array', 'null'], maxItems: 20,
      items: { type: 'object', properties: { name: { type: ['string', 'null'], maxLength: 120 }, severity: { type: ['integer', 'null'], minimum: 0, maximum: 10 } } },
    },
  },
  required: ['kind'],
};

const notFound = () => new HttpError(404, 'Poznámka neexistuje.', { code: 'NOT_FOUND' });

/** Návrh AI z poznámky (jen hotový a se známým druhem). */
export function suggestionOf(n) {
  const a = n?.ai;
  return a?.status === 'hotovo' && KINDS.includes(a.kind) ? { kind: a.kind, title: a.title ?? null, due: a.due ?? null, symptoms: a.symptoms ?? null } : null;
}

/** Krátký název poznámky pro hledání a Dnes: první řádek textu nebo přepisu. */
const headline = n => oneLine((n.text ?? n.transcript ?? '').split('\n')[0], 80) ?? (n.blobId ? 'Hlasová poznámka' : 'Poznámka');

export default {
  name: 'poznamky',
  init(ctx) {
    const now = () => new Date(ctx.clock()).toISOString();
    ctx.collection('notes', { comp: 'private', schema: NOTE, trash: true });
    ctx.blobRefs('notes', n => (n.blobId ? [n.blobId] : []));
    const notes = () => ctx.col('notes');
    const aiOn = () => { try { return ctx.api.ai?.enabled?.() === true; } catch { return false; } };

    function live(id) {
      const n = notes().get(id);
      if (!n || n.deletedAt) throw notFound();
      return n;
    }

    /**
     * Předá poznámku modulu ai: ten nastaví stav (čeká, hotovo, chyba), zapíše přepis a návrh a po otevření části
     * čekající poznámky sám zařadí znovu. Bez AI počítače zůstane stav „vypnuto“ a poznámka je plně použitelná.
     */
    async function sendToAi(n) {
      if (!aiOn()) return n.ai?.status === 'vypnuto' ? n : notes().patch(n.id, { ai: { status: 'vypnuto' } });
      try {
        await ctx.api.ai.note(n.id);
      } catch (e) {
        if (e instanceof LockedError) return n;
        ctx.log(`poznamky: AI ${e?.code ?? e?.name ?? 'ERR'}`);
        return notes().patch(n.id, { ai: { status: 'chyba', at: now(), error: 'Poznámku se nepodařilo předat AI počítači.' } });
      }
      return notes().get(n.id) ?? n;
    }

    /** Typ nahrávky podle obsahu a kontrola, že soubor leží v soukromé části. */
    async function audioMeta(blobId) {
      const info = await ctx.vault.blobInfo(blobId);
      if (info.comp !== 'private') throw new HttpError(422, 'Nahrávka musí být nahraná do soukromé části.', { code: 'INVALID', field: 'audio' });
      let mime = 'application/octet-stream';
      for await (const chunk of ctx.vault.streamBlob(blobId)) { mime = sniffMime(chunk); break; }
      if (!AUDIO_MIME.has(mime)) throw new HttpError(422, 'Soubor není zvuková nahrávka. Nahrajte zvuk ve formátu m4a, mp3, ogg nebo wav.', { code: 'INVALID', field: 'audio' });
      return { size: info.size, mime };
    }

    ctx.route('GET', '/api/poznamky', async req => {
      const items = notes().list({ deleted: req.query.get('smazane') === '1' }).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return { items, ai: { enabled: aiOn() } };
    }, { comp: 'private' });

    ctx.route('GET', '/api/poznamky/:id', async req => live(req.params.id), { comp: 'private' });

    ctx.route('POST', '/api/poznamky', async req => {
      const b = check(NEW_NOTE, req.body);
      const text = tidy(b.text, 20000);
      const file = typeof b.audio === 'string' ? { blobId: b.audio, name: null } : b.audio ?? null;
      if (!text && !file) throw new HttpError(422, 'Napište text nebo přiložte nahrávku.', { code: 'INVALID', field: 'text' });
      const audio = file ? await audioMeta(file.blobId) : null;
      const rec = await notes().put({
        text, textBy: text ? 'uzivatel' : null, blobId: file?.blobId ?? null, fileName: file ? oneLine(file.name, 200) : null, mime: audio?.mime ?? null, size: audio?.size ?? null,
        transcript: null, ai: { status: 'vypnuto' }, state: 'nova', result: null,
      });
      return sendToAi(rec);
    }, { comp: 'private', limit: 128 * 1024 });

    ctx.route('PUT', '/api/poznamky/:id', async req => {
      const b = check(EDIT_NOTE, req.body);
      const n = live(req.params.id);
      const text = tidy(b.text, 20000);
      if (!text && !n.blobId) throw new HttpError(422, 'Poznámka bez nahrávky musí mít text.', { code: 'INVALID', field: 'text' });
      // Přechod 'ceka' → 'bezi' (zapůjčení AI počítači) úpravu nezahodí jako konflikt, ani když se zapíše mezi
      // načtením a uložením (pak se poznámka načte znovu a uloží jednou znovu).
      const save = cur => {
        const rev = ctx.api.ai?.editRev?.('notes', cur, b.rev) ?? b.rev;
        if (cur.rev !== rev) throw new ConflictError();
        // Prázdný text (hlasová poznámka) nepatří uživateli: přepis, který dorazí potom, se uloží jako přepis AI.
        return notes().patch(cur.id, { text, textBy: text ? 'uzivatel' : null }, { rev });
      };
      try { return await save(n); } catch (e) {
        const cur = live(req.params.id);
        if (e?.status !== 409 || cur.rev === n.rev) throw e;
        return save(cur);
      }
    }, { comp: 'private', limit: 128 * 1024 });

    ctx.route('POST', '/api/poznamky/:id/ai', async req => {
      const n = live(req.params.id);
      if (!aiOn()) throw new HttpError(409, 'AI počítač není připojený. Poznámku můžete roztřídit ručně.', { code: 'AI_OFF' });
      if (!n.text && !n.blobId) throw new HttpError(422, 'Poznámka je prázdná.', { code: 'INVALID' });
      return sendToAi(n);
    }, { comp: 'private' });

    /**
     * Potvrzení: teprve teď vznikne úkol, termín nebo zápis do deníku. Potvrzení téže poznámky běží po jednom
     * (dvojí ťuknutí, dvě karty), takže druhé už vidí stav „potvrzeno“ a nic dalšího nezaloží.
     */
    const confirming = serializer();
    ctx.route('POST', '/api/poznamky/:id/potvrdit', async req => {
      const b = check(CONFIRM, req.body);
      live(req.params.id);
      return confirming(req.params.id, () => confirmNote(req.params.id, b));
    }, { comp: 'private' });

    async function confirmNote(id, b) {
      const n = live(id);
      if (n.state === 'potvrzeno') throw new HttpError(409, 'Poznámka už je zpracovaná.', { code: 'DONE' });
      const title = oneLine(b.title, 200) ?? headline(n);
      const body = tidy(b.note, 4000);
      const source = { type: 'poznamka', ref: n.id, link: `#/ukoly/poznamky/${n.id}` };
      let result;
      if (b.kind === 'ukol') {
        if (typeof ctx.api.ukoly?.add !== 'function') throw new HttpError(409, 'Úkoly teď nejsou k dispozici.', { code: 'UNAVAILABLE' });
        const t = await ctx.api.ukoly.add({ title, due: b.due ?? null, note: body, source });
        result = { type: 'ukol', ref: t.id, link: `#/ukoly/ukoly/${t.id}` };
      } else if (b.kind === 'termin') {
        if (!b.due) throw new HttpError(422, 'Termín potřebuje datum.', { code: 'INVALID', field: 'due' });
        if (typeof ctx.api.terminy?.upsert !== 'function') throw new HttpError(409, 'Termíny teď nejsou k dispozici.', { code: 'UNAVAILABLE' });
        const d = await ctx.api.terminy.upsert({ sourceKey: `poznamka:${n.id}`, title, neutral: null, date: b.due, kind: 'jine', leadDays: [7, 1], link: `#/ukoly/poznamky/${n.id}` });
        result = { type: 'termin', ref: d.id, link: `#/ukoly/terminy/${d.id}` };
      } else if (b.kind === 'denik') {
        const add = ctx.api.zdravi?.addDiary;
        if (typeof add !== 'function') throw new HttpError(409, 'Deník ve Zdraví teď není k dispozici. Zkopírujte text a zapište ho v části Zdraví → Deník.', { code: 'NO_DIARY' });
        // jen příznaky potvrzené uživatelem v tomto požadavku (návrh AI se do zdravotních údajů sám nepropíše);
        // síla 0–10 jako v návrhu, stupeň deníku (mírné/střední/silné) z ní určí zdravi.addDiary
        const symptoms = (b.symptoms ?? []).map(x => ({ name: oneLine(x.name, 120), severity: x.severity ?? null })).filter(x => x.name);
        const entry = await add({ date: localDay(ctx.clock()), note: body ?? n.text ?? n.transcript ?? title, symptoms: symptoms.length ? symptoms : null, source });
        result = { type: 'denik', ref: entry?.id ?? null, link: entry?.id ? `#/zdravi/denik/${entry.id}` : '#/zdravi/denik' };
      } else {
        result = { type: 'poznamka', ref: null, link: null };
      }
      return notes().patch(n.id, { state: 'potvrzeno', result });
    }

    ctx.route('POST', '/api/poznamky/:id/zahodit', async req => {
      const n = live(req.params.id);
      return n.state === 'nova' ? notes().patch(n.id, { state: 'zahozeno' }) : n;
    }, { comp: 'private' });

    ctx.route('POST', '/api/poznamky/:id/vratit', async req => {
      const n = live(req.params.id);
      return n.state === 'zahozeno' ? notes().patch(n.id, { state: 'nova' }) : n;
    }, { comp: 'private' });

    ctx.route('DELETE', '/api/poznamky/:id', async req => { live(req.params.id); await notes().del(req.params.id); return { ok: true }; }, { comp: 'private' });
    ctx.route('POST', '/api/poznamky/:id/obnovit', async req => {
      if (!notes().get(req.params.id)?.deletedAt) throw notFound();
      return notes().restore(req.params.id);
    }, { comp: 'private' });
    ctx.route('DELETE', '/api/poznamky/:id/natrvalo', async req => {
      if (!notes().get(req.params.id)?.deletedAt) throw notFound();
      await notes().purge(req.params.id);
      return { ok: true };
    }, { comp: 'private', sudo: true });

    ctx.today(() => notes().list(n => n.state === 'nova' && suggestionOf(n)).map(n => {
      const s = suggestionOf(n);
      return {
        id: `poznamka:${n.id}`, kind: 'navrh', title: `Návrh z poznámky: ${oneLine(s.title, 120) ?? headline(n)}`,
        sub: `AI navrhuje ${KIND_TEXT[s.kind]}${s.due ? ` na ${s.due.split('-').reverse().map(Number).join('. ')}` : ''} · čeká na potvrzení`,
        at: n.ai?.at ?? n.updatedAt, urgency: 1, link: `#/ukoly/poznamky/${n.id}`,
      };
    }));

    ctx.searchable('notes', n => ({ title: headline(n), text: [n.text, n.transcript].filter(Boolean).join('\n'), date: localDay(n.createdAt), kind: 'poznamka', link: `#/ukoly/poznamky/${n.id}` }));
  },
};
