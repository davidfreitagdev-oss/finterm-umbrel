// AI: jediný vlastník úloh pro AI počítač (llm, ocr, stt). Zadání, schémata, ukotvení a fronta jsou tady, worker jen počítá.
// Výsledky se zapisují do záznamů ostatních modulů přes jejich kolekce a pole `ai`/`replies` (MODULY.md kap. 1, 5).
// Výstup AI je vždy návrh; do karty, termínů a účtů se zapíše až po potvrzení uživatelem (to dělají moduly záznamů).
import fs from 'node:fs';
import { HttpError, LockedError, cleanText, localDay, newId } from '../util.js';
import { validate } from '../schema.js';
import { sniffMime } from '../http.js';
import * as P from '../ai/prompts.js';
import * as S from '../ai/schemas.js';
import * as G from '../ai/ground.js';
import { mergeDocParts } from '../ai/merge.js';

const LABELS = {
  'mail.triage': 'Třídění pošty',
  'mail.replies': 'Návrhy odpovědí',
  'doc.ocr': 'Čtení dokumentů (OCR)',
  'doc.read': 'Rozbor dokumentů',
  'txn.categorize': 'Kategorie plateb',
  'note.stt': 'Přepis hlasových poznámek',
  'note.sort': 'Třídění poznámek',
  'visit.prep': 'Příprava k lékaři',
  ask: 'Otázky',
};

const ERROR_TEXT = {
  CONTEXT: 'Text je pro jazykový model příliš dlouhý.',
  TIMEOUT: 'AI počítač úlohu nestihl včas.',
  ABANDONED: 'AI počítač úlohu opakovaně nedokončil.',
  INVALID: 'AI opakovaně vrátila odpověď, kterou nešlo použít.',
  BAD_RESULT: 'AI počítač vrátil neplatný výsledek.',
  BLOB: 'Soubor pro AI počítač se nepodařilo přečíst.',
  PASSWORD: 'Dokument je chráněný heslem.',
  CORRUPT: 'Soubor je poškozený.',
  TYPE: 'Tento typ souboru AI počítač neumí přečíst.',
  UNSUPPORTED_TYPE: 'Tento typ souboru AI počítač neumí přečíst.',
  TOOL_CRASH: 'Soubor se nepodařilo zpracovat.',
  TOOL_LIMIT: 'Soubor je na zpracování příliš velký.',
  HANDLER: 'Výsledek se nepodařilo uložit.',
  UNSUPPORTED: 'AI počítač tento druh úlohy neumí.',
  EMPTY: 'V nahrávce ani v souboru nebyl rozpoznán žádný text.',
  QUEUE_FULL: 'Fronta pro AI počítač je plná.',
  INPUT_TOO_LARGE: 'Vstup je pro AI počítač příliš velký.',
  NO_TEXT: 'Dokument zatím nemá přečtený text.',
};
const errorText = code => ERROR_TEXT[code] ?? 'AI počítač úlohu nezpracoval.';

// Worker typ pozná podle obsahu a přečte i WebP a GIF (moje_worker.py: sniff, IMAGE_KINDS).
const OCR_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp', 'image/gif']);
const TEXT_MIME = new Set(['text/plain', 'text/csv', 'application/xml']);
const AUDIO_MIME = new Set(['audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'video/mp4']);
const BLOB_ID = /^[0-9a-f]{32}$/;
const MAX_TEXT_CHARS = 1_500_000;
const PENDING_TTL_MS = 6 * 3600_000;
const TONES = ['vykani', 'tykani', 'neutralni'];
// Nejvýš tolik návrhů odpovědi (S.REPLIES); model jich občas vrátí víc.
const REPLIES_MAX = 3;

// Meze volných textů v cílových kolekcích (posta/schema.js, MODULY.md kap. 5, CONFIRM v dokumentech, asks).
// Náhrada neověřeného údaje značkou text prodlouží, proto se po ukotvení zkracuje znovu.
const MAX = { mailSummary: 300, mailAction: 160, mailUnsure: 30, docTitle: 120, docSummary: 600, docRecommendation: 500, noteTitle: 120, visitQuestion: 200, visitText: 200, askAnswer: 1500, askUnsure: 20, replyTitle: 60, replyText: 6000 };

const FALLBACK_CATEGORIES = [
  ['potraviny', 'Potraviny'], ['restaurace', 'Restaurace a rozvoz jídla'], ['bydleni', 'Bydlení'], ['energie', 'Energie'],
  ['doprava', 'Doprava'], ['auto', 'Auto'], ['zdravi', 'Zdraví a lékárna'], ['obleceni', 'Oblečení'], ['domacnost', 'Domácnost'],
  ['elektronika', 'Elektronika'], ['zabava', 'Zábava a volný čas'], ['cestovani', 'Cestování'], ['vzdelavani', 'Vzdělávání'],
  ['deti', 'Děti'], ['predplatne', 'Předplatné'], ['dary', 'Dary'], ['poplatky', 'Poplatky'], ['ostatni', 'Ostatní'],
].map(([id, label]) => ({ id, label }));

const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// Úloha je rozpracovaná: čeká ve frontě ('ceka'), nebo ji právě počítá AI počítač ('bezi', nastaví zapůjčení úlohy).
const AI_BUSY = new Set(['ceka', 'bezi']);
const short = id => String(id).slice(0, 8);

/** Dávka ai.categorize čekající na AI počítač: klíče (ID pohybu nebo název obchodníka) a seznam kategorií. */
const TXN_BATCH = {
  type: 'object', additionalProperties: false,
  properties: {
    rows: { type: 'array', maxItems: 40, items: { type: 'object', additionalProperties: false, required: ['k', 'merchant', 'keys'], properties: { k: { type: 'string', pattern: '^m[0-9]{1,2}$' }, merchant: { type: 'string', minLength: 1, maxLength: 120 }, keys: { type: 'array', maxItems: 2000, items: { type: 'string', minLength: 1, maxLength: 200 } } } } },
    categories: { type: 'array', maxItems: 60, items: { type: 'object', additionalProperties: false, required: ['id', 'label'], properties: { id: { type: 'string', pattern: '^[a-z0-9_-]{1,40}$' }, label: { type: 'string', maxLength: 60 } } } },
    at: { type: 'string', format: 'datetime' },
  },
  required: ['rows', 'categories', 'at'],
};

export default {
  name: 'ai',
  init(ctx) {
    const iso = () => new Date(ctx.clock()).toISOString();
    const col = name => ctx.col(name) ?? null;

    // Čekající dávky kategorií plateb (část private): mapování m1… → ID pohybů nebo názvy obchodníků.
    ctx.collection('aiTxnBatches', { comp: 'private', schema: TXN_BATCH });

    // ───────────── evidence úloh (jen počty a časy, žádný obsah) ─────────────

    const pending = new Map(); // klíč → {task, comp, since}
    const counters = Object.fromEntries(Object.keys(LABELS).map(t => [t, { done: 0, failed: 0, invalid: 0, totalS: 0, timed: 0 }]));
    const errors = [];

    function noteError(task, code) {
      errors.unshift({ at: iso(), task, code: String(code ?? 'WORKER').slice(0, 40), text: errorText(code) });
      errors.length = Math.min(errors.length, 20);
    }

    function settled(key, task, ok) {
      const p = pending.get(key);
      pending.delete(key);
      const c = counters[task];
      if (!c) return;
      if (ok) c.done += 1; else c.failed += 1;
      if (p && ok) { c.totalS += (ctx.clock() - p.since) / 1000; c.timed += 1; }
    }

    const isPending = key => {
      const p = pending.get(key);
      return Boolean(p && ctx.clock() - p.since < PENDING_TTL_MS);
    };

    for (const comp of ['ops', 'private', 'all']) {
      ctx.on(`close:${comp}`, () => {
        for (const [k, p] of pending) if (comp === 'all' || p.comp === comp) pending.delete(k);
      });
    }

    /** Zařadí úlohu; chyba fronty (plná, velký vstup) se vrátí jako kód. */
    function submit(spec, task) {
      try {
        const queued = ctx.jobs.enqueue(spec);
        if (queued && !pending.has(spec.key)) pending.set(spec.key, { task, comp: spec.comp, since: ctx.clock() });
        return queued ? { ok: true } : { ok: false, code: 'LOCKED' };
      } catch (e) {
        if (e instanceof HttpError) return { ok: false, code: e.code ?? 'QUEUE' };
        throw e;
      }
    }

    function enabled() {
      try { return Boolean(ctx.jobs.status().paired); } catch { return false; }
    }

    // Úpravy jednoho záznamu jdou po sobě (výsledky smí přijít souběžně).
    const chains = new Map();
    function serial(key, fn) {
      const run = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
      const tail = run.then(() => {}, () => {});
      chains.set(key, tail);
      tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
      return run;
    }

    /**
     * Zápis do cizího záznamu. Schéma kolekce patří jinému modulu: když pole navíc nepřijme (422), zapíše se jen
     * to, co předepisuje MODULY.md.
     */
    async function patchRec(name, id, fields, minimal) {
      const c = col(name);
      if (!c) return false;
      try {
        await c.patch(id, fields);
      } catch (e) {
        if (!minimal || !(e instanceof HttpError) || e.status !== 422) throw e;
        await c.patch(id, minimal);
      }
      return true;
    }

    // ───────────── obecný běh úlohy pro jazykový model ─────────────

    /*
     * Úloha: comp, prio, key(meta), load(meta) → stav | null (záznam zmizel nebo jde o starší běh),
     * build(stav, meta) → zadání se `source` pro ukotvení, schema(stav), check(hodnota, stav) → problémy,
     * apply(stav, hodnota, výsledek, meta, zadání), fail(stav, chyba, meta).
     */
    const TASKS = {};

    async function launch(task, meta) {
      const T = TASKS[task];
      const state = await T.load(meta);
      if (!state) return { ok: false, code: 'GONE' };
      const b = await T.build(state, meta);
      if (!b) return { ok: false, code: 'NO_TEXT' };
      const messages = meta.try ? [...b.messages, P.repair(meta.problems)] : b.messages;
      return submit({
        key: T.key(meta), kind: 'llm', comp: T.comp, prio: meta.prio ?? T.prio, handler: `ai.${task}`, meta,
        input: { messages, schema: T.schema(state), maxTokens: b.maxTokens, temperature: meta.try ? 0.2 : 0, context: P.contextFor(messages, b.maxTokens) },
        limits: { maxS: b.maxS },
      }, task);
    }

    /**
     * Úloha právě odešla AI počítači (zapůjčení): stav záznamu stejného běhu 'ceka' → 'bezi'. Volá se ve stejném pořadí
     * zámků jako výsledek, takže výsledek, který dorazí hned potom, stav vždy přepíše.
     */
    async function markRunning(name, rec, field = 'ai') {
      const slot = rec?.[field];
      if (!isRecord(slot) || slot.status !== 'ceka') return;
      const c = col(name);
      if (!c) return;
      const saved = await c.patch(rec.id, { [field]: { ...slot, status: 'bezi' } });
      const key = `${name}:${rec.id}`;
      leased.delete(key);
      leased.set(key, saved.rev);
      if (leased.size > 500) leased.delete(leased.keys().next().value);
    }
    // Přechod 'ceka' → 'bezi' mění rev záznamu, ale ne údaje, které uživatel upravuje. Úprava načtená těsně před
    // zapůjčením proto nemá skončit konfliktem: editRev ji pustí, jen když od načtení přibyl právě tento jeden zápis.
    const leased = new Map(); // `${kolekce}:${id}` → rev, který zapsal přechod na 'bezi'
    /**
     * ctx.api.ai.editRev(kolekce, aktuální záznam, rev z formuláře) → rev, se kterým se má úprava uložit. Když úprava
     * přesto skončí konfliktem (přechod se zapsal mezi načtením a uložením), volající záznam načte a zkusí to jednou znovu.
     */
    function editRev(name, rec, rev) {
      const to = rec?.id ? leased.get(`${name}:${rec.id}`) : undefined;
      return to !== undefined && rec.rev === to && rev === to - 1 ? to : rev;
    }

    /** Po restartu se úloha ve stavu 'bezi' ztratila; než se zařadí znovu, záznam zase jen čeká ve frontě. */
    function backToWaiting(name, id, field = 'ai') {
      return serial(`${name}:${id}`, async () => {
        const rec = col(name)?.get(id);
        if (rec && isRecord(rec[field]) && rec[field].status === 'bezi') await patchRec(name, id, { [field]: { ...rec[field], status: 'ceka' } });
      });
    }

    function registerLlm(task, T) {
      TASKS[task] = T;
      if (T.slot) {
        ctx.jobs.onLease(`ai.${task}`, meta => serial(T.lock(meta), async () => {
          const state = await T.load(meta);
          if (state) await markRunning(...T.slot(state));
        }));
      }
      ctx.jobs.handler(`ai.${task}`, (result, meta) => serial(T.lock(meta), async () => {
        const key = T.key(meta);
        const state = await T.load(meta);
        if (!state) { pending.delete(key); return; }
        const b = await T.build(state, meta);
        const schema = T.schema(state);
        const parsed = P.parseJson(result.text);
        let problems = parsed.error ? [parsed.error] : [];
        if (result.truncated) problems.push('odpověď byla useknutá, piš kratší texty');
        // Úprava před kontrolou schématu (např. oříznutí nadbytečných položek), ať neplatí celá odpověď.
        if (!problems.length && T.prepare) parsed.value = T.prepare(parsed.value);
        if (!problems.length) {
          const v = validate(schema, parsed.value);
          if (!v.ok) problems = v.errors.slice(0, 8).map(e => `${e.path || 'odpověď'}: ${e.message}`);
        }
        if (!problems.length && T.check) problems = T.check(parsed.value, state) ?? [];
        if (problems.length || !b) {
          counters[task].invalid += 1;
          const tries = meta.try ?? 0;
          if (b && tries < 2) {
            const again = await launch(task, { ...meta, try: tries + 1, problems });
            if (again.ok) return;
          }
          settled(key, task, false);
          noteError(task, 'INVALID');
          ctx.log(`ai: ${task} ${short(meta.id ?? meta.batch ?? '')} neplatná odpověď`);
          await T.fail(state, { code: 'INVALID' }, meta);
          return;
        }
        await T.apply(state, parsed.value, result, meta, b);
        settled(key, task, true);
      }));
      ctx.jobs.failed(`ai.${task}`, (error, meta) => serial(T.lock(meta), async () => {
        settled(T.key(meta), task, false);
        noteError(task, error?.code);
        const state = await T.load(meta);
        if (state) await T.fail(state, error, meta);
      }));
    }

    const aiFields = (rec, fields) => ({ ...(isRecord(rec.ai) ? rec.ai : {}), ...fields });
    const freeText = (s, source, base) => G.scrub(s, source, { base });

    // ───────────── pošta: třídění ─────────────

    const mailFresh = (m, field) => {
      const rec = col('mails')?.get(m.id);
      if (!rec || rec.deletedAt) return null;
      const slot = rec[field];
      return isRecord(slot) && AI_BUSY.has(slot.status) && slot.at === m.at ? { rec } : null;
    };

    /** Položky cesty z e-mailu: datum a čas jen ze zdroje, rezervační kód také; pro modul Cesty jako návrh AI. */
    function groundTrips(list, source, base, unsure) {
      return (list ?? []).map((t, i) => {
        const fields = [];
        for (const f of ['start', 'end']) {
          const v = t[f];
          if (!v) continue;
          const [day, time] = v.split('T');
          if (!G.dateOk(day, source, base)) { t[f] = null; fields.push(f); continue; }
          if (time && !G.scrub(time, source).text.includes(time)) { t[f] = day; fields.push(f); }
        }
        if (t.code && !G.ok(t.code, source, 'text')) { t.code = null; fields.push('code'); }
        for (const f of ['title', 'provider', 'from', 'to']) if (t[f] && !G.ok(t[f], source, 'text')) fields.push(f);
        for (const f of fields) unsure.push(`trip[${i}].${f}`);
        return { ...t, ai: true, unsure: fields };
      });
    }

    registerLlm('mail.triage', {
      comp: 'ops', prio: 6,
      key: m => `ai:mail:${m.id}:triage`,
      lock: m => `mails:${m.id}`,
      load: m => mailFresh(m, 'ai'),
      slot: ({ rec }) => ['mails', rec, 'ai'],
      build: ({ rec }, m) => P.triage(rec, { seed: `triage|${m.id}|${m.at}` }),
      schema: () => S.TRIAGE,
      async apply({ rec }, v, res, m, b) {
        const base = localDay(rec.at) ?? localDay(ctx.clock());
        if (v.invoice) {
          v.invoice.ico = G.digitsOnly(v.invoice.ico);
          v.invoice.vs = G.digitsOnly(v.invoice.vs);
          v.invoice.currency = /^[A-Za-z]{3}$/.test(v.invoice.currency ?? '') ? v.invoice.currency.toUpperCase() : null;
        }
        const unsure = G.ground(v, [
          { path: 'deadline', kind: 'date' }, { path: 'invoice.amount', kind: 'value' }, { path: 'invoice.issued', kind: 'date' },
          { path: 'invoice.due', kind: 'date' }, { path: 'invoice.vs', kind: 'digits' }, { path: 'invoice.ico', kind: 'digits' },
          { path: 'invoice.account', kind: 'account' }, { path: 'invoice.vendor', kind: 'text', drop: false },
        ], b.source, { base });
        for (const [f, max] of [['summary', MAX.mailSummary], ['action', MAX.mailAction]]) {
          if (v[f] === null || v[f] === undefined) continue;
          const s = freeText(v[f], b.source, base);
          if (s.changed) { v[f] = s.text; unsure.push(f); }
          v[f] = G.fit(v[f], max);
        }
        v.trip = groundTrips(v.trip, b.source, base, unsure);
        const core = { status: 'hotovo', model: res.model ?? null, at: iso(), error: null, unsure: [...new Set(unsure)].slice(0, MAX.mailUnsure), category: v.category, priority: v.priority, summary: v.summary, action: v.action, deadline: v.deadline, needsReply: v.needsReply, aiInstruction: v.aiInstruction };
        await patchRec('mails', rec.id, { ai: aiFields(rec, { ...core, invoice: v.invoice, trip: v.trip }) }, { ai: aiFields(rec, core) });
      },
      async fail({ rec }, err) {
        await patchRec('mails', rec.id, { ai: aiFields(rec, { status: 'chyba', at: iso(), error: errorText(err?.code) }) });
      },
    });

    // ───────────── pošta: návrhy odpovědí ─────────────

    function signature() {
      const me = ctx.settings.peek()?.me ?? {};
      return cleanText(String(me.signature || me.name || '')).trim().slice(0, 2000);
    }

    registerLlm('mail.replies', {
      comp: 'ops', prio: 7,
      key: m => `ai:mail:${m.id}:replies`,
      lock: m => `mails:${m.id}`,
      load: m => mailFresh(m, 'replies'),
      slot: ({ rec }) => ['mails', rec, 'replies'],
      build: ({ rec }, m) => P.replies(rec, { seed: `replies|${m.id}|${m.at}`, hint: rec.replies?.hint ?? null, tone: m.tone }),
      schema: () => S.REPLIES,
      // Víc než 3 návrhy: platí první 3 (jinak by po 3 pokusech skončilo vše chybou bez návrhů).
      prepare: v => (Array.isArray(v?.items) && v.items.length > REPLIES_MAX ? { ...v, items: v.items.slice(0, REPLIES_MAX) } : v),
      check: v => (v.items.length ? [] : ['items: odpověď musí obsahovat aspoň jeden návrh']),
      async apply({ rec }, v, res, m, b) {
        const source = [b.source, rec.replies?.hint ?? ''].join('\n');
        const sign = signature();
        let changed = false;
        const items = v.items.map(it => {
          const t = G.scrub(it.text.trim(), source, { replace: G.fillFor, base: localDay(rec.at) });
          const title = G.scrub(it.title.trim(), source, { replace: () => '…' });
          changed ||= t.changed;
          const body = t.text.trimEnd();
          const text = sign && !body.endsWith(sign) ? `${G.fit(body, MAX.replyText - sign.length - 1)}\n${sign}` : G.fit(body, MAX.replyText);
          return { title: G.fit(title.text, MAX.replyTitle), text };
        });
        const base = { status: 'hotovo', items, hint: rec.replies?.hint ?? null, at: iso() };
        await patchRec('mails', rec.id, { replies: { ...base, model: res.model ?? null, error: null, unsure: changed ? ['items'] : [] } }, { replies: base });
      },
      async fail({ rec }, err) {
        const prev = isRecord(rec.replies) ? rec.replies : {};
        const base = { status: 'chyba', items: Array.isArray(prev.items) ? prev.items : [], hint: prev.hint ?? null, at: iso() };
        await patchRec('mails', rec.id, { replies: { ...base, error: errorText(err?.code) } }, { replies: base });
      },
    });

    // ───────────── dokumenty ─────────────

    const docs = () => col('documents');
    const texts = () => col('docTexts');

    function docState(m, step) {
      const doc = docs()?.get(m.id);
      if (!doc || doc.deletedAt || !isRecord(doc.ai) || doc.ai.run !== m.run || doc.ai.step !== step) return null;
      return doc;
    }

    const docKind = doc => (BLOB_ID.test(doc.blobId ?? '') ? sniffKind(doc.mime) : 'none');
    function sniffKind(mime) {
      if (OCR_MIME.has(mime)) return 'ocr';
      if (TEXT_MIME.has(mime)) return 'text';
      return 'none';
    }

    const isStatement = doc => doc?.kind === 'vypis';
    function docChunks(id, doc) {
      const t = texts()?.get(id);
      return P.chunkPages(t?.pages ?? [], isStatement(doc) ? P.STATEMENT_CHUNK : {});
    }

    async function patchDoc(doc, fields) {
      return docs().patch(doc.id, fields);
    }

    function launchOcr(doc, run, part, of) {
      const blobs = Array.isArray(doc.parts) && doc.parts.length ? doc.parts : [doc.blobId];
      return submit({
        key: `ai:doc:${doc.id}:ocr:${part}`, kind: 'ocr', comp: 'private', prio: Number.isInteger(doc.ai?.prio) ? doc.ai.prio : 5, handler: 'ai.doc.ocr',
        meta: { id: doc.id, run, part, of },
        input: { blobId: blobs[part], mime: doc.mime ?? 'application/octet-stream', langs: 'ces+eng', maxPages: 50 },
        limits: { maxS: 3600 },
      }, 'doc.ocr');
    }

    async function startRead(doc, run) {
      const { chunks, truncated } = docChunks(doc.id, doc);
      if (!chunks.length) {
        await patchDoc(doc, { ai: aiFields(doc, { status: 'chyba', step: 'hotovo', at: iso(), error: errorText('EMPTY'), parts: null }) });
        return { ok: false, code: 'EMPTY' };
      }
      await patchDoc(doc, { ai: aiFields(doc, { step: 'read', parts: chunks.map(() => null), of: chunks.length, partial: truncated }) });
      let last = { ok: true };
      for (let k = 0; k < chunks.length; k++) last = await launch('doc.read', { id: doc.id, run, chunk: k, of: chunks.length, try: 0 });
      return last;
    }

    /** Text bez OCR (txt, csv, xml) se přečte rovnou na serveru. */
    async function extractText(doc) {
      const buf = await ctx.vault.readBlob(doc.blobId);
      const text = cleanText(new TextDecoder('utf-8').decode(buf.subarray(0, MAX_TEXT_CHARS * 2))).slice(0, MAX_TEXT_CHARS);
      const pages = [];
      for (let i = 0, n = 1; i < text.length; i += 20_000, n++) pages.push({ n, text: text.slice(i, i + 20_000), source: 'text', conf: null, part: 0 });
      await texts().put({ id: doc.id, pages, truncated: buf.length > MAX_TEXT_CHARS * 2 });
      return pages.length > 0;
    }

    ctx.jobs.handler('ai.doc.ocr', (result, meta) => serial(`documents:${meta.id}`, async () => {
      const key = `ai:doc:${meta.id}:ocr:${meta.part}`;
      const doc = docState(meta, 'ocr');
      if (!doc) { pending.delete(key); return; }
      const prev = texts().get(meta.id);
      const all = [...(prev?.pages ?? []).filter(p => p.part !== meta.part), ...result.pages.map(p => ({ n: p.n, text: p.text, source: p.source, conf: p.conf, part: meta.part }))]
        .sort((a, b) => a.part - b.part || a.n - b.n);
      let total = 0;
      const pages = all.filter(p => (total += p.text.length) <= MAX_TEXT_CHARS).slice(0, 1000);
      await texts().put({ id: meta.id, pages, truncated: Boolean(prev?.truncated || result.truncated || pages.length < all.length) });
      settled(key, 'doc.ocr', true);
      if (meta.part + 1 < meta.of) {
        await patchDoc(doc, { ai: aiFields(doc, { at: iso() }) });
        launchOcr(doc, meta.run, meta.part + 1, meta.of);
        return;
      }
      if (!pages.some(p => p.text.trim())) {
        await patchDoc(doc, { textState: 'hotovo', ai: aiFields(doc, { status: 'chyba', step: 'hotovo', at: iso(), error: errorText('EMPTY') }) });
        return;
      }
      await patchDoc(doc, { textState: 'hotovo', ai: aiFields(doc, { step: 'read', at: iso() }) });
      await startRead(docs().get(meta.id), meta.run);
    }));

    ctx.jobs.onLease('ai.doc.ocr', meta => serial(`documents:${meta.id}`, async () => {
      const doc = docState(meta, 'ocr');
      if (doc) await markRunning('documents', doc);
    }));

    ctx.jobs.failed('ai.doc.ocr', (error, meta) => serial(`documents:${meta.id}`, async () => {
      settled(`ai:doc:${meta.id}:ocr:${meta.part}`, 'doc.ocr', false);
      noteError('doc.ocr', error?.code);
      const doc = docState(meta, 'ocr');
      if (doc) await patchDoc(doc, { textState: 'chyba', ai: aiFields(doc, { status: 'chyba', step: 'hotovo', at: iso(), error: errorText(error?.code) }) });
    }));

    const DOC_SPECS = [
      { path: 'date', kind: 'date' }, { path: 'validTo', kind: 'date' }, { path: 'issuer', kind: 'text', drop: false },
      { path: 'invoice.amount', kind: 'value' }, { path: 'invoice.issued', kind: 'date' }, { path: 'invoice.due', kind: 'date' },
      { path: 'invoice.vs', kind: 'digits' }, { path: 'invoice.ico', kind: 'digits' }, { path: 'invoice.account', kind: 'account' },
      { path: 'invoice.vendor', kind: 'text', drop: false },
      { path: 'health.visitDate', kind: 'date' }, { path: 'health.doctor', kind: 'text', drop: false }, { path: 'health.facility', kind: 'text', drop: false },
      { path: 'health.labs[].value', kind: 'value' },
      // referenční meze bývají rozpětím „3,9–5,6“ (i „150-400“ bez jednotky): doloží je mez rozpětí ('limit');
      // hodnota nálezu výše ('value') se proti mezím neověřuje, záměna hodnoty a meze zůstane nejistá
      { path: 'health.labs[].lo', kind: 'limit' }, { path: 'health.labs[].hi', kind: 'limit' },
      { path: 'health.labs[].name', kind: 'text', drop: false }, { path: 'health.meds[].name', kind: 'text', drop: false },
      { path: 'health.meds[].dose', kind: 'text', drop: false }, { path: 'health.diagnoses[].code', kind: 'text' },
      { path: 'health.followUp.date', kind: 'date' }, { path: 'deadlines[].date', kind: 'date' },
    ];

    // částky a zůstatky výpisu: dvojice s haléři „8,40 - 150,00“ je částka a zůstatek, ne rozpětí ('money', ground.js)
    const STATEMENT_SPECS = [
      { path: 'statement.account', kind: 'account' }, { path: 'statement.opening', kind: 'money' }, { path: 'statement.closing', kind: 'money' },
      { path: 'statement.from', kind: 'date' }, { path: 'statement.to', kind: 'date' },
      { path: 'statement.txns[].date', kind: 'date' }, { path: 'statement.txns[].amount', kind: 'money' }, { path: 'statement.txns[].counterAccount', kind: 'account' },
      { path: 'statement.txns[].vs', kind: 'digits' }, { path: 'statement.txns[].ks', kind: 'digits' }, { path: 'statement.txns[].ss', kind: 'digits' },
      { path: 'statement.txns[].counterName', kind: 'text', drop: false },
    ];

    /** Výsledek jednoho úseku: ukotvení proti textu úseku. */
    function groundDoc(v, source, base) {
      if (v.invoice) {
        v.invoice.ico = G.digitsOnly(v.invoice.ico);
        v.invoice.vs = G.digitsOnly(v.invoice.vs);
        v.invoice.currency = /^[A-Za-z]{3}$/.test(v.invoice.currency ?? '') ? v.invoice.currency.toUpperCase() : null;
      }
      if (v.statement) {
        for (const t of v.statement.txns) for (const k of ['vs', 'ks', 'ss']) t[k] = G.digitsOnly(t[k]);
        v.statement.currency = /^[A-Za-z]{3}$/.test(v.statement.currency ?? '') ? v.statement.currency.toUpperCase() : null;
      }
      const unsure = G.ground(v, v.statement ? [...DOC_SPECS, ...STATEMENT_SPECS] : DOC_SPECS, source, { base });
      for (const [f, max] of [['title', MAX.docTitle], ['summary', MAX.docSummary]]) {
        const s = freeText(v[f], source, base);
        if (s.changed) { v[f] = s.text; unsure.push(f); }
        v[f] = G.fit(v[f], max);
      }
      for (const [i, r] of (v.health?.recommendations ?? []).entries()) {
        const s = freeText(r, source, base);
        if (s.changed) unsure.push(`health.recommendations[${i}]`);
        v.health.recommendations[i] = G.fit(s.text, MAX.docRecommendation);
      }
      return { data: v, unsure };
    }

    registerLlm('doc.read', {
      comp: 'private', prio: 5,
      key: m => `ai:doc:${m.id}:read:${m.chunk}`,
      lock: m => `documents:${m.id}`,
      slot: ({ doc }) => ['documents', doc, 'ai'],
      load(m) {
        const doc = docState(m, 'read');
        if (!doc) return null;
        const chunk = docChunks(m.id, doc).chunks[m.chunk];
        return chunk ? { doc, chunk } : null;
      },
      build: ({ doc, chunk }, m) => (isStatement(doc) ? P.statementRead : P.docRead)(chunk, { seed: `doc|${m.id}|${m.run}|${m.chunk}`, part: m.chunk + 1, of: m.of }),
      schema: ({ doc }) => (isStatement(doc) ? S.DOC_STATEMENT : S.DOC_READ),
      async apply({ doc }, v, res, m, b) {
        const base = doc.date ?? localDay(doc.createdAt) ?? localDay(ctx.clock());
        const part = groundDoc(v, b.source, base);
        const parts = Array.isArray(doc.ai.parts) && doc.ai.parts.length === m.of ? [...doc.ai.parts] : Array(m.of).fill(null);
        parts[m.chunk] = part;
        if (parts.some(p => !p)) {
          await patchDoc(doc, { ai: aiFields(doc, { parts, model: res.model ?? null }) });
          return;
        }
        const merged = mergeDocParts(parts);
        await patchDoc(doc, { ai: aiFields(doc, { status: 'hotovo', step: 'hotovo', at: iso(), model: res.model ?? null, error: null, unsure: merged.unsure, data: merged.data, parts: null }) });
      },
      async fail({ doc }, err) {
        await patchDoc(doc, { ai: aiFields(doc, { status: 'chyba', step: 'hotovo', at: iso(), error: errorText(err?.code), parts: null }) });
      },
    });

    async function readDocument(docId, { force = false, prio } = {}) {
      return serial(`documents:${docId}`, async () => {
        const c = docs();
        if (!c) return { ok: false, reason: 'NO_MODULE' };
        const doc = c.get(docId);
        if (!doc || doc.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
        const kind = docKind(doc);
        if (kind === 'none') {
          await patchDoc(doc, { ai: aiFields(doc, { status: 'chyba', step: 'hotovo', at: iso(), error: errorText('TYPE') }) });
          return { ok: false, reason: 'TYPE' };
        }
        const run = newId().slice(0, 16);
        const hasText = doc.textState === 'hotovo' && texts().get(doc.id)?.pages?.some(p => p.text.trim());
        if (kind === 'text' && (!hasText || force)) {
          if (!(await extractText(doc))) {
            await patchDoc(doc, { textState: 'hotovo', ai: aiFields(doc, { status: 'chyba', step: 'hotovo', at: iso(), error: errorText('EMPTY') }) });
            return { ok: false, reason: 'EMPTY' };
          }
          await patchDoc(doc, { textState: 'hotovo' });
        }
        if (!enabled()) {
          await patchDoc(c.get(doc.id), { ai: aiFields(doc, { status: 'vypnuto', step: 'hotovo', at: iso(), error: null, run: null, parts: null }) });
          return { ok: false, reason: 'OFF' };
        }
        const fresh = c.get(doc.id);
        if (kind === 'ocr' && (!hasText || force)) {
          const blobs = Array.isArray(fresh.parts) && fresh.parts.length ? fresh.parts : [fresh.blobId];
          await patchDoc(fresh, { textState: 'ceka', ai: aiFields(fresh, { status: 'ceka', run, step: 'ocr', at: iso(), error: null, unsure: [], data: null, parts: null, of: blobs.length, prio: prio ?? null }) });
          await texts().del(doc.id).catch(() => {});
          const r = launchOcr(c.get(doc.id), run, 0, blobs.length);
          return { ok: r.ok, reason: r.code ?? null, status: 'ceka' };
        }
        await patchDoc(fresh, { ai: aiFields(fresh, { status: 'ceka', run, step: 'read', at: iso(), error: null, unsure: [], data: null, parts: null }) });
        const r = await startRead(c.get(doc.id), run);
        return { ok: r.ok, reason: r.code ?? null, status: 'ceka' };
      });
    }

    /** Po otevření nebo po restartu: pokračuje tam, kde čtení dokumentu skončilo. */
    async function resumeDoc(doc) {
      const run = doc.ai.run;
      if (!run) return;
      if (doc.ai.step === 'ocr') {
        const blobs = Array.isArray(doc.parts) && doc.parts.length ? doc.parts : [doc.blobId];
        const done = new Set((texts().get(doc.id)?.pages ?? []).map(p => p.part));
        let part = 0;
        while (part < blobs.length - 1 && done.has(part)) part++;
        if (!isPending(`ai:doc:${doc.id}:ocr:${part}`)) launchOcr(doc, run, part, blobs.length);
        return;
      }
      if (doc.ai.step === 'read') {
        const of = doc.ai.of ?? docChunks(doc.id, doc).chunks.length;
        const parts = Array.isArray(doc.ai.parts) ? doc.ai.parts : [];
        for (let k = 0; k < of; k++) {
          if (parts[k] || isPending(`ai:doc:${doc.id}:read:${k}`)) continue;
          await launch('doc.read', { id: doc.id, run, chunk: k, of, try: 0 });
        }
      }
    }

    // ───────────── výdaje: kategorie obchodníků ─────────────

    // Dávka čeká v soukromé části (aiTxnBatches): {rows:[{k, merchant, keys}], categories, at}. Fronta úloh je jen
    // v paměti; výsledek zapečetěný při zamčení i úloha zahozená restartem se tak po otevření zapíše (resume).
    // Do AI počítače jdou jen názvy obchodníků (k = m1…); ID pohybů zůstávají tady.
    const BATCH_TTL_MS = 30 * 86_400_000;
    const txnBatches = () => col('aiTxnBatches');

    function categoryList(given) {
      if (Array.isArray(given) && given.length) {
        return given.filter(c => c && typeof c.id === 'string' && /^[a-z0-9_-]{1,40}$/.test(c.id)).slice(0, 60).map(c => ({ id: c.id, label: cleanText(String(c.label ?? c.nazev ?? c.id)).slice(0, 60) }));
      }
      try {
        const data = JSON.parse(fs.readFileSync(new URL('../data/kategorie.json', import.meta.url), 'utf8'));
        const list = (data.kategorie ?? []).filter(k => k.typ === 'vydaj' && /^[a-z0-9_-]{1,40}$/.test(k.id)).map(k => ({ id: k.id, label: String(k.nazev ?? k.id).slice(0, 60) }));
        if (list.length) return list;
      } catch { /* soubor patří výdajům; když chybí, platí výchozí seznam */ }
      return FALLBACK_CATEGORIES;
    }

    registerLlm('txn.categorize', {
      comp: 'private', prio: 2,
      key: m => `ai:txn:${m.batch}`,
      lock: m => `txn:${m.batch}`,
      load: m => txnBatches()?.get(m.batch) ?? null,
      build: (batch, m) => P.categorize(batch.rows.map(r => ({ key: r.k, merchant: r.merchant })), batch.categories, { seed: `txn|${m.batch}` }),
      schema: batch => S.categorize(batch.rows.map(r => r.k), batch.categories.map(c => c.id)),
      async apply(batch, v, res, m) {
        const txns = col('txns');
        if (!txns) { await txnBatches().del(m.batch); return; }
        const byK = new Map(batch.rows.map(r => [r.k, r]));
        const free = t => !t.deletedAt && t.by !== 'uzivatel' && t.by !== 'pravidlo';
        // jen pole kategorie a jen u pohybu ve verzi, kterou jsme viděli (rev): ruční zařazení mezitím má přednost.
        // Celá dávka jedním zápisem (tisíce plateb jednoho obchodníka = jeden zápis, ne tisíce).
        const want = new Map();
        for (const { key, category } of v.items) {
          const row = byK.get(key);
          if (!row) continue;
          for (const k of row.keys) {
            const direct = txns.get(k, { clone: false });
            const targets = direct ? [direct] : txns.list(t => t.merchant === k, { clone: false });
            for (const t of targets.filter(free)) {
              if (t.category === category && t.by === 'ai') continue;
              want.set(t.id, { id: t.id, rev: t.rev, fields: { category, by: 'ai' } });
            }
          }
        }
        if (want.size) {
          try { await txns.patchMany([...want.values()]); } catch (e) { if (e instanceof LockedError) throw e; ctx.log(`ai: kategorie ${e?.code ?? 'ERR'}`); }
        }
        await txnBatches().del(m.batch);
      },
      async fail(_batch, _err, m) { await txnBatches().del(m.batch); },
    });

    async function categorize(list, { categories } = {}) {
      if (!Array.isArray(list)) throw new TypeError('ai.categorize: očekává se seznam');
      const groups = new Map();
      for (const it of list.slice(0, 5000)) {
        if (!isRecord(it) || typeof it.key !== 'string' || !it.key || it.key.length > 200) continue;
        const merchant = cleanText(String(it.merchant ?? '')).replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!merchant) continue;
        const g = groups.get(merchant.toLowerCase()) ?? { merchant, keys: [] };
        g.keys.push(it.key);
        groups.set(merchant.toLowerCase(), g);
      }
      if (!groups.size) return { queued: 0 };
      if (!enabled()) return { queued: 0, reason: 'OFF' };
      const cats = categoryList(categories);
      const all = [...groups.values()];
      let queued = 0;
      for (let i = 0; i < all.length; i += 40) {
        const batch = newId().slice(0, 16);
        await txnBatches().put({ id: batch, rows: all.slice(i, i + 40).map((g, j) => ({ k: `m${j + 1}`, merchant: g.merchant, keys: g.keys.slice(0, 2000) })), categories: cats, at: iso() });
        const r = await launch('txn.categorize', { batch, try: 0 });
        if (r.ok) queued += 1; else await txnBatches().del(batch);
      }
      return { queued };
    }

    // ───────────── poznámky ─────────────

    const noteText = rec => [rec.text, rec.transcript].find(t => typeof t === 'string' && t.trim()) ?? null;
    const noteAudio = rec => [rec.audio, rec.audioBlobId, rec.blobId].find(v => typeof v === 'string' && BLOB_ID.test(v)) ?? null;

    function noteFresh(m) {
      const rec = col('notes')?.get(m.id);
      if (!rec || rec.deletedAt || !isRecord(rec.ai) || !AI_BUSY.has(rec.ai.status) || rec.ai.at !== m.at) return null;
      return { rec };
    }

    registerLlm('note.sort', {
      comp: 'private', prio: 6,
      key: m => `ai:note:${m.id}:sort`,
      lock: m => `notes:${m.id}`,
      load: noteFresh,
      slot: ({ rec }) => ['notes', rec, 'ai'],
      build: ({ rec }, m) => (noteText(rec) ? P.noteSort(noteText(rec), { seed: `note|${m.id}|${m.at}`, day: localDay(rec.createdAt) ?? localDay(ctx.clock()) }) : null),
      schema: () => S.NOTE_SORT,
      async apply({ rec }, v, res, m, b) {
        const base = localDay(rec.createdAt) ?? localDay(ctx.clock());
        const unsure = G.ground(v, [{ path: 'due', kind: 'date' }], b.source, { base });
        const t = freeText(v.title, b.source, base);
        if (t.changed) unsure.push('title');
        v.title = G.fit(t.text, MAX.noteTitle);
        const core = { status: 'hotovo', model: res.model ?? null, at: iso(), error: null, unsure, kind: v.kind, title: v.title, due: v.due };
        await patchRec('notes', rec.id, { ai: aiFields(rec, { ...core, symptoms: v.symptoms }) }, { ai: aiFields(rec, core) });
      },
      async fail({ rec }, err) {
        await patchRec('notes', rec.id, { ai: aiFields(rec, { status: 'chyba', at: iso(), error: errorText(err?.code) }) });
      },
    });

    async function launchStt(rec, at) {
      const blobId = noteAudio(rec);
      let mime = 'audio/mp4';
      try { mime = sniffMime((await ctx.vault.readBlob(blobId)).subarray(0, 65_536)); } catch (e) { if (e instanceof LockedError) throw e; }
      if (!AUDIO_MIME.has(mime)) {
        await patchRec('notes', rec.id, { ai: aiFields(rec, { status: 'chyba', at: iso(), error: errorText('TYPE') }) });
        return { ok: false, code: 'TYPE' };
      }
      return submit({ key: `ai:note:${rec.id}:stt`, kind: 'stt', comp: 'private', prio: 6, handler: 'ai.note.stt', meta: { id: rec.id, at }, input: { blobId, mime, lang: 'cs' }, limits: { maxS: 3600 } }, 'note.stt');
    }

    ctx.jobs.handler('ai.note.stt', (result, meta) => serial(`notes:${meta.id}`, async () => {
      const key = `ai:note:${meta.id}:stt`;
      const st = noteFresh(meta);
      if (!st) { pending.delete(key); return; }
      const transcript = cleanText(result.text ?? '').replace(/[ \t]+/g, ' ').trim().slice(0, 20_000);
      if (!transcript) {
        settled(key, 'note.stt', false);
        noteError('note.stt', 'EMPTY');
        await patchRec('notes', st.rec.id, { ai: aiFields(st.rec, { status: 'chyba', at: iso(), error: errorText('EMPTY') }) });
        return;
      }
      // text, který napsal uživatel (i úprava uložená během přepisu), přepis nepřepíše: patří do `transcript`
      const own = st.rec.textBy === 'uzivatel' && typeof st.rec.text === 'string' && st.rec.text.trim();
      // do `text` jde přepis jen bez textu uživatele; textBy se pak vynuluje, aby se přepis neukázal jako text uživatele
      await patchRec('notes', st.rec.id, own ? { transcript } : { text: transcript, ...(st.rec.textBy ? { textBy: null } : {}) }, { transcript });
      settled(key, 'note.stt', true);
      await launch('note.sort', { id: meta.id, at: meta.at, try: 0 });
    }));
    ctx.jobs.onLease('ai.note.stt', meta => serial(`notes:${meta.id}`, async () => {
      const st = noteFresh(meta);
      if (st) await markRunning('notes', st.rec);
    }));
    ctx.jobs.failed('ai.note.stt', (error, meta) => serial(`notes:${meta.id}`, async () => {
      settled(`ai:note:${meta.id}:stt`, 'note.stt', false);
      noteError('note.stt', error?.code);
      const st = noteFresh(meta);
      if (st) await patchRec('notes', st.rec.id, { ai: aiFields(st.rec, { status: 'chyba', at: iso(), error: errorText(error?.code) }) });
    }));

    async function note(noteId) {
      return serial(`notes:${noteId}`, async () => {
        const c = col('notes');
        if (!c) return { ok: false, reason: 'NO_MODULE' };
        const rec = c.get(noteId);
        if (!rec || rec.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
        const at = iso();
        if (!enabled()) {
          await patchRec('notes', noteId, { ai: aiFields(rec, { status: 'vypnuto', at }) });
          return { ok: false, reason: 'OFF' };
        }
        if (!noteText(rec) && !noteAudio(rec)) return { ok: false, reason: 'EMPTY' };
        await patchRec('notes', noteId, { ai: aiFields(rec, { status: 'ceka', at, error: null }) });
        const fresh = c.get(noteId);
        const r = noteText(fresh) ? await launch('note.sort', { id: noteId, at, try: 0 }) : await launchStt(fresh, at);
        return { ok: r.ok, reason: r.code ?? null, status: 'ceka' };
      });
    }

    // ───────────── zdraví: příprava na návštěvu ─────────────

    /** Text pro model z libovolného souhrnu: „klíč: hodnota“ po řádcích, seznamy s pomlčkou. */
    function asText(v, depth = 0) {
      const pad = '  '.repeat(depth);
      if (v === null || v === undefined || v === '') return '';
      if (typeof v !== 'object') return String(v);
      if (Array.isArray(v)) return v.map(x => `${pad}- ${typeof x === 'object' && x !== null ? asText(x, depth + 1).trimStart() : x}`).join('\n');
      return Object.entries(v).filter(([, x]) => x !== null && x !== undefined && x !== '' && !(Array.isArray(x) && !x.length))
        .map(([k, x]) => (typeof x === 'object' ? `${pad}${k}:\n${asText(x, depth + 1)}` : `${pad}${k}: ${x}`)).join('\n');
    }

    /** Výtah z karty, když modul zdraví vlastní souhrn nenabízí: jen kolekce ke čtení, žádný zápis. */
    function healthSummary() {
      const today = localDay(ctx.clock());
      const safe = (name, fn) => { try { const c = col(name); return c ? fn(c) : null; } catch (e) { if (e instanceof LockedError) throw e; return null; } };
      const profile = safe('healthProfile', c => c.get('me'));
      const meds = safe('meds', c => c.list(m => !m.until || m.until >= today).slice(0, 40).map(m => ({ lék: m.name, síla: m.dose, dávkování: m.schedule?.text ?? [m.schedule?.rano, m.schedule?.poledne, m.schedule?.vecer, m.schedule?.noc].map(x => x ?? 0).join('-'), od: m.since })));
      const labs = safe('labs', c => c.list().sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 30).map(l => ({ datum: l.date, vyšetření: l.name, hodnota: l.value ?? l.valueText, jednotka: l.unit, meze: l.refText })));
      const events = safe('healthEvents', c => c.list().sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10).map(e => ({ datum: e.date, událost: e.title, lékař: e.doctor })));
      const diary = safe('diary', c => c.list().sort((a, b) => ((a.date ?? a.createdAt) < (b.date ?? b.createdAt) ? 1 : -1)).slice(0, 30).map(d => ({ datum: d.date ?? localDay(d.createdAt), příznaky: Array.isArray(d.symptoms) ? d.symptoms.map(s => s?.name ?? s).join(', ') : null, poznámka: typeof d.note === 'string' ? d.note.slice(0, 200) : null })));
      return asText({ alergie: profile?.allergies, 'trvalé diagnózy': profile?.diagnoses, léky: meds, 'poslední výsledky': labs, 'poslední události': events, deník: diary });
    }

    /** Souhrn karty pro přípravu `prepId`: zdraví z něj vybere deník od poslední návštěvy téže odbornosti. */
    async function visitSummary(prepId) {
      const own = ctx.api.zdravi?.summary;
      if (typeof own === 'function') {
        const s = await own({ prepId });
        if (typeof s === 'string' && s.trim()) return s;
        if (isRecord(s)) return asText(s);
      }
      return healthSummary();
    }

    registerLlm('visit.prep', {
      comp: 'private', prio: 7,
      key: m => `ai:visit:${m.id}`,
      lock: m => `visitPreps:${m.id}`,
      slot: ({ rec }) => ['visitPreps', rec, 'ai'],
      load(m) {
        const rec = col('visitPreps')?.get(m.id);
        if (!rec || rec.deletedAt || !isRecord(rec.ai) || !AI_BUSY.has(rec.ai.status) || rec.ai.at !== m.at) return null;
        return { rec };
      },
      async build({ rec }, m) {
        const summary = await visitSummary(rec.id);
        const doctor = [rec.doctor, rec.specialty].filter(x => typeof x === 'string').join(', ') || null;
        return P.visitPrep(summary || 'Bez záznamů.', { seed: `visit|${m.id}|${m.at}`, doctor, reason: typeof rec.reason === 'string' ? rec.reason : null });
      },
      schema: () => S.VISIT_PREP,
      async apply({ rec }, v, res, m, b) {
        const base = localDay(ctx.clock());
        const unsure = G.ground(v, [{ path: 'timeline[].date', kind: 'date' }], b.source, { base });
        v.questions = v.questions.map((q, i) => { const s = freeText(q, b.source, base); if (s.changed) unsure.push(`questions[${i}]`); return G.fit(s.text, MAX.visitQuestion); });
        v.timeline = v.timeline.map((t, i) => { const s = freeText(t.text, b.source, base); if (s.changed) unsure.push(`timeline[${i}].text`); return { date: t.date, text: G.fit(s.text, MAX.visitText) }; });
        await patchRec('visitPreps', rec.id, { ai: aiFields(rec, { status: 'hotovo', model: res.model ?? null, at: iso(), error: null, unsure, questions: v.questions, timeline: v.timeline }) });
      },
      async fail({ rec }, err) {
        await patchRec('visitPreps', rec.id, { ai: aiFields(rec, { status: 'chyba', at: iso(), error: errorText(err?.code) }) });
      },
    });

    async function visit(prepId) {
      return serial(`visitPreps:${prepId}`, async () => {
        const c = col('visitPreps');
        if (!c) return { ok: false, reason: 'NO_MODULE' };
        const rec = c.get(prepId);
        if (!rec || rec.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
        const at = iso();
        if (!enabled()) {
          await patchRec('visitPreps', prepId, { ai: aiFields(rec, { status: 'vypnuto', at }) });
          return { ok: false, reason: 'OFF' };
        }
        await patchRec('visitPreps', prepId, { ai: aiFields(rec, { status: 'ceka', at, error: null }) });
        const r = await launch('visit.prep', { id: prepId, at, try: 0 });
        return { ok: r.ok, reason: r.code ?? null, status: 'ceka' };
      });
    }

    // ───────────── otázky ─────────────

    registerLlm('ask', {
      comp: 'private', prio: 8,
      key: m => `ai:ask:${m.id}`,
      lock: m => `asks:${m.id}`,
      slot: ({ rec }) => ['asks', rec, 'ai'],
      load(m) {
        const rec = col('asks')?.get(m.id);
        if (!rec || rec.deletedAt || !isRecord(rec.ai) || !AI_BUSY.has(rec.ai.status) || rec.ai.at !== m.at) return null;
        return { rec };
      },
      build: ({ rec }, m) => P.ask(rec.q, rec.hits ?? [], { seed: `ask|${m.id}|${m.at}` }),
      schema: () => S.ASK,
      async apply({ rec }, v, res, m, b) {
        const hits = rec.hits ?? [];
        const cites = [...new Set(v.cites)].filter(n => hits.some(h => h.n === n)).sort((a, z) => a - z);
        const unsure = cites.length < new Set(v.cites).size ? ['cites'] : [];
        const notFound = v.notFound || !hits.length;
        const cited = hits.filter(h => cites.includes(h.n));
        const source = (cited.length ? cited : hits).map(h => [h.title, h.date, h.snippet].filter(Boolean).join('\n')).join('\n\n');
        let answer = v.answer.trim();
        if (notFound) answer = answer || 'V datech jsem to nenašel.';
        else {
          const s = G.scrub(answer, source, { base: localDay(ctx.clock()) });
          if (s.changed) { answer = s.text; unsure.push('answer'); }
        }
        await col('asks').patch(rec.id, { answer: G.fit(answer, MAX.askAnswer), cites: notFound ? [] : cites, notFound, unsure: unsure.slice(0, MAX.askUnsure), ai: { status: 'hotovo', model: res.model ?? null, at: iso(), error: null } });
      },
      async fail({ rec }, err) {
        await col('asks').patch(rec.id, { ai: { status: 'chyba', model: null, at: iso(), error: errorText(err?.code) } });
      },
    });

    async function ask(askId) {
      return serial(`asks:${askId}`, async () => {
        const c = col('asks');
        if (!c) return { ok: false, reason: 'NO_MODULE' };
        const rec = c.get(askId);
        if (!rec || rec.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
        const at = iso();
        if (!enabled()) {
          await c.patch(askId, { ai: { status: 'vypnuto', model: null, at, error: null } });
          return { ok: false, reason: 'OFF' };
        }
        await c.patch(askId, { answer: null, cites: [], notFound: null, unsure: [], ai: { status: 'ceka', model: null, at, error: null } });
        const r = await launch('ask', { id: askId, at, try: 0 });
        return { ok: r.ok, reason: r.code ?? null, status: 'ceka' };
      });
    }

    // ───────────── pošta: veřejné funkce ─────────────

    async function triage(mailId) {
      return serial(`mails:${mailId}`, async () => {
        const c = col('mails');
        if (!c) return { ok: false, reason: 'NO_MODULE' };
        const rec = c.get(mailId);
        if (!rec || rec.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
        const at = iso();
        if (!enabled()) {
          await patchRec('mails', mailId, { ai: aiFields(rec, { status: 'vypnuto', at }) });
          return { ok: false, reason: 'OFF' };
        }
        await patchRec('mails', mailId, { ai: aiFields(rec, { status: 'ceka', at, error: null }) });
        const r = await launch('mail.triage', { id: mailId, at, try: 0 });
        return { ok: r.ok, reason: r.code ?? null, status: 'ceka' };
      });
    }

    async function replies(mailId, { hint = null, tone = null } = {}) {
      if (hint !== null && (typeof hint !== 'string' || hint.length > P.LIMITS.hint)) throw new HttpError(422, `Pokyn pro návrhy může mít nejvýše ${P.LIMITS.hint} znaků.`, { code: 'INVALID', field: 'hint' });
      return serial(`mails:${mailId}`, async () => {
        const c = col('mails');
        if (!c) return { ok: false, reason: 'NO_MODULE' };
        const rec = c.get(mailId);
        if (!rec || rec.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
        const prev = isRecord(rec.replies) ? rec.replies : {};
        const at = iso();
        const items = Array.isArray(prev.items) ? prev.items : [];
        const cleanHint = hint ? cleanText(hint).trim() || null : null;
        if (!enabled()) {
          await patchRec('mails', mailId, { replies: { status: 'vypnuto', items, hint: cleanHint, at } });
          return { ok: false, reason: 'OFF' };
        }
        const t = TONES.includes(tone) ? tone : ctx.settings.peek()?.me?.replyTone ?? 'vykani';
        await patchRec('mails', mailId, { replies: { status: 'ceka', items, hint: cleanHint, at } });
        const r = await launch('mail.replies', { id: mailId, at, tone: t, try: 0, prio: cleanHint ? 8 : undefined });
        return { ok: r.ok, reason: r.code ?? null, status: 'ceka' };
      });
    }

    // ───────────── pokračování po otevření a po restartu ─────────────

    async function resume(comp) {
      if (!enabled()) return;
      const each = async (name, filter, fn) => {
        let list = [];
        try { list = col(name)?.list(filter) ?? []; } catch (e) { if (e instanceof LockedError) return; throw e; }
        for (const rec of list) {
          try { await fn(rec); } catch (e) { if (e instanceof LockedError) return; ctx.log(`ai: obnova ${name} ${e?.code ?? e?.name ?? 'ERR'}`); }
        }
      };
      if (comp === 'ops') {
        await each('mails', r => AI_BUSY.has(r.ai?.status) && typeof r.ai.at === 'string', async r => {
          if (isPending(`ai:mail:${r.id}:triage`)) return;
          await backToWaiting('mails', r.id, 'ai');
          await launch('mail.triage', { id: r.id, at: r.ai.at, try: 0 });
        });
        await each('mails', r => AI_BUSY.has(r.replies?.status) && typeof r.replies.at === 'string', async r => (isPending(`ai:mail:${r.id}:replies`) ? null : backToWaiting('mails', r.id, 'replies').then(() => launch('mail.replies', { id: r.id, at: r.replies.at, tone: ctx.settings.peek()?.me?.replyTone ?? 'vykani', try: 0 }))));
        return;
      }
      // Bez běhu (nahráno, ale čtení se nestihlo spustit) se čtení spustí celé; jinak pokračuje, kde skončilo.
      await each('documents', r => AI_BUSY.has(r.ai?.status), async r => {
        if (r.ai.status === 'bezi' && [...pending.keys()].some(k => k.startsWith(`ai:doc:${r.id}:`))) return;
        await backToWaiting('documents', r.id);
        await (r.ai.run ? serial(`documents:${r.id}`, () => resumeDoc(docs().get(r.id))) : readDocument(r.id));
      });
      await each('notes', r => AI_BUSY.has(r.ai?.status) && typeof r.ai.at === 'string', async r => {
        if (isPending(`ai:note:${r.id}:stt`) || isPending(`ai:note:${r.id}:sort`)) return;
        await backToWaiting('notes', r.id);
        if (noteText(r)) await launch('note.sort', { id: r.id, at: r.ai.at, try: 0 });
        else if (noteAudio(r)) await launchStt(r, r.ai.at);
      });
      await each('visitPreps', r => AI_BUSY.has(r.ai?.status) && typeof r.ai.at === 'string', r => (isPending(`ai:visit:${r.id}`) ? null : backToWaiting('visitPreps', r.id).then(() => launch('visit.prep', { id: r.id, at: r.ai.at, try: 0 }))));
      await each('asks', r => AI_BUSY.has(r.ai?.status) && typeof r.ai.at === 'string', r => (isPending(`ai:ask:${r.id}`) ? null : backToWaiting('asks', r.id).then(() => launch('ask', { id: r.id, at: r.ai.at, try: 0 }))));
      // kategorie plateb: dávka starší než 30 dní se zahodí (Výdaje se zeptají znovu), ostatní se zařadí znovu
      await each('aiTxnBatches', () => true, async r => {
        if (!(Date.parse(r.at) > ctx.clock() - BATCH_TTL_MS)) { await txnBatches().del(r.id); return; }
        if (!isPending(`ai:txn:${r.id}`)) await launch('txn.categorize', { batch: r.id, try: 0 });
      });
    }

    ctx.on('open:ops', () => resume('ops'));
    ctx.on('open:private', () => resume('private'));
    ctx.every('ai.pokracovani-ops', 10, () => resume('ops'), { comp: 'ops' });
    ctx.every('ai.pokracovani-private', 10, () => resume('private'), { comp: 'private' });

    // ───────────── stav a Dnes ─────────────

    function overview() {
      const w = ctx.jobs.status();
      const waitingBy = {};
      for (const [, p] of pending) if (ctx.clock() - p.since < PENDING_TTL_MS) waitingBy[p.task] = (waitingBy[p.task] ?? 0) + 1;
      const round = v => Math.round(v * 10) / 10;
      return {
        enabled: Boolean(w.paired),
        worker: { paired: w.paired, online: w.online, lastSeen: w.lastSeen, name: w.name, paused: w.paused, problem: w.problem, waiting: w.waiting, running: w.running, perKind: w.perKind, speed: w.speed },
        tasks: Object.entries(LABELS).map(([task, label]) => {
          const c = counters[task];
          return { task, label, waiting: waitingBy[task] ?? 0, done: c.done, failed: c.failed, invalid: c.invalid, avgS: c.timed ? round(c.totalS / c.timed) : null };
        }),
        errors: errors.map(e => ({ ...e, label: LABELS[e.task] ?? e.task })),
      };
    }

    ctx.route('GET', '/api/ai/stav', async () => overview());

    ctx.today(() => {
      const w = ctx.jobs.status();
      if (!w.paired) return [];
      const items = [];
      if (w.problem) items.push({ id: 'ai:problem', kind: 'pripojeni', title: 'AI počítač hlásí potíž', sub: 'Fronta na chvíli stojí. Podrobnosti najdete v nastavení.', urgency: 1, link: '#/nastaveni/ai' });
      const stale = !w.online && w.waiting > 0 && (!w.lastSeen || ctx.clock() - Date.parse(w.lastSeen) > 3600_000);
      if (stale) items.push({ id: 'ai:offline', kind: 'pripojeni', title: 'AI počítač je offline', sub: `Čeká úloh: ${w.waiting}. Zapněte AI počítač nebo zkontrolujte připojení.`, urgency: 1, link: '#/nastaveni/ai' });
      return items;
    });

    ctx.api.ai = { enabled, readDocument, triage, replies, categorize, note, visit, ask, editRev };
  },
};
