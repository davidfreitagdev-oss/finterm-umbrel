// Malé náhrady cizích modulů pro testy AI, Dokumentů a Zeptat se: kolekce se stejnými názvy jako v MODULY.md a
// zaznamenávající ctx.api. Data jsou vymyšlená (Jan Příklad, example.com, účty z dokumentace).

// Meze polí jako ve skutečném schématu Pošty (posta/schema.js): summary 300, action 160, unsure nejvýš 30.
const AI_MAIL = {
  type: ['object', 'null'], additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['vypnuto', 'ceka', 'bezi', 'hotovo', 'chyba'] }, model: { type: ['string', 'null'] }, at: { type: ['string', 'null'] }, error: { type: ['string', 'null'] },
    unsure: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 120 } }, category: { type: ['string', 'null'] }, priority: { type: ['integer', 'null'] }, summary: { type: ['string', 'null'], maxLength: 300 },
    action: { type: ['string', 'null'], maxLength: 160 }, deadline: { type: ['string', 'null'] }, needsReply: { type: ['boolean', 'null'] }, aiInstruction: { type: ['boolean', 'null'] },
  },
};
const REPLIES = {
  type: ['object', 'null'], additionalProperties: false,
  properties: { status: { type: 'string' }, items: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { title: { type: 'string' }, text: { type: 'string' } } } }, hint: { type: ['string', 'null'] }, at: { type: ['string', 'null'] } },
};
const ANY = { type: ['object', 'null'], additionalProperties: true };
const loose = props => ({ type: 'object', additionalProperties: true, properties: props });

/** Pošta: `strict` = schéma `ai` a `replies` přesně podle MODULY.md (pole navíc odmítne). */
export function postaStub({ strict = true } = {}) {
  return {
    name: 'posta-test',
    init(ctx) {
      ctx.collection('mails', { comp: 'ops', schema: loose(strict ? { ai: AI_MAIL, replies: REPLIES } : { ai: ANY, replies: ANY }) });
    },
  };
}

export function notesStub() {
  return { name: 'poznamky-test', init(ctx) { ctx.collection('notes', { comp: 'private', schema: loose({ text: { type: ['string', 'null'] }, audio: { type: ['string', 'null'] }, ai: ANY }) }); } };
}

export function visitStub(summary) {
  return {
    name: 'zdravi-test',
    init(ctx) {
      ctx.collection('visitPreps', { comp: 'private', schema: loose({ ai: ANY }) });
      if (summary !== undefined) ctx.api.zdravi = { ...(ctx.api.zdravi ?? {}), summary: async () => summary };
    },
  };
}

export function txnsStub() {
  return { name: 'vydaje-test', init(ctx) { ctx.collection('txns', { comp: 'private', schema: loose({}) }); } };
}

/**
 * Zaznamenává volání zdravi.applyReport, ucty.propose a terminy.upsert/remove; volitelně kolekce assets.
 * Chová se jako skutečné moduly tam, kde na tom Dokumenty závisí: applyReport na konci propojí dokument
 * s událostí přes dokumenty.link (zdravi.js), potvrzený účet se splatností dostane vlastní termín ucet:<id> (ucty.js).
 */
export function apiStub(calls, { assets = true, zdravi = true, ucty = true, terminy = true } = {}) {
  return {
    name: 'api-test',
    init(ctx) {
      if (assets) {
        ctx.collection('assets', { comp: 'private', schema: loose({}) });
        // jako skutečný Majetek: zapíše doklad k věci a odkaz do dokumentu (dokumenty.link)
        ctx.api.majetek = {
          attach: async (assetId, docId) => {
            const rec = ctx.col('assets').get(assetId);
            if (!rec || rec.deletedAt) return { ok: false, reason: 'NOT_FOUND' };
            if (!(rec.docIds ?? []).includes(docId)) await ctx.col('assets').patch(assetId, { docIds: [...(rec.docIds ?? []), docId] });
            await ctx.api.dokumenty?.link?.(docId, { col: 'assets', id: assetId });
            return { ok: true, id: assetId };
          },
        };
      }
      if (zdravi) {
        ctx.api.zdravi = {
          ...(ctx.api.zdravi ?? {}),
          applyReport: async (docId, data) => {
            calls.push(['zdravi.applyReport', docId, data]);
            await ctx.api.dokumenty?.link?.(docId, { col: 'healthEvents', id: `doc-${docId}` });
            return { eventId: `doc-${docId}` };
          },
        };
      }
      if (ucty) {
        ctx.api.ucty = {
          propose: async bill => {
            calls.push(['ucty.propose', bill]);
            if (bill.confirmed && bill.due) await ctx.api.terminy?.upsert?.({ sourceKey: 'ucet:u1', title: `Zaplatit ${bill.vendor}`, neutral: 'Splatnost účtu', date: bill.due, kind: 'platba', leadDays: [3, 1], link: '#/vydaje/ucty/u1' });
            return { id: 'u1', duplicate: false, state: 'kuhrade', warnings: [] };
          },
        };
      }
      if (terminy) {
        ctx.api.terminy = {
          upsert: async t => { calls.push(['terminy.upsert', t]); return { ok: true }; },
          remove: async key => { calls.push(['terminy.remove', key]); return { ok: true }; },
        };
      }
    },
  };
}

/** Úkol podle zadání pro model (poslední zpráva). */
export function taskOf(input) {
  const task = input.messages.at(-1).content;
  if (task.startsWith('Předchozí odpověď')) return taskOf({ messages: input.messages.slice(0, -1) });
  if (task.startsWith('Úkol: roztřiď')) return 'triage';
  if (task.startsWith('Úkol: navrhni')) return 'replies';
  if (/Úkol: (toto je část|vytáhni z dokumentu)/.test(task)) return 'doc';
  if (task.includes('seznam obchodníků')) return 'categorize';
  if (task.startsWith('Úkol: poznámka')) return 'note';
  if (task.includes('před návštěvou lékaře')) return 'visit';
  if (task.startsWith('Otázka majitele')) return 'ask';
  return 'neznámý';
}

/** Materiál z druhé zprávy bez značek. */
export function materialOf(input) {
  const m = /^<<<MATERIAL ([0-9a-f]{12})>>>\n([\s\S]*)\n<<<KONEC \1>>>$/.exec(input.messages[1].content);
  return m ? { id: m[1], text: m[2] } : null;
}

export const until = async (fn, ms = 10_000) => {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('test: podmínka nenastala včas');
    await new Promise(r => { setTimeout(r, 15); });
  }
};
