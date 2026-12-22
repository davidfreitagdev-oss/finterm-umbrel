// Zeptat se: otázka vlastními slovy nad vašimi záznamy. Hledání běží vždy (ctx.search); s AI počítačem dostane model
// nejvýš 12 očíslovaných úryvků a odpoví s citacemi. Otázky a odpovědi jsou v části private (úryvky mohou být odtud).
import { HttpError, cleanText } from '../util.js';
import { validate } from '../schema.js';

const MAX_HITS = 12;
const ID = { type: 'string', format: 'id' };
const str = max => ({ type: ['string', 'null'], maxLength: max });
const HIT = {
  type: 'object', additionalProperties: false, required: ['n', 'ref', 'title'],
  properties: { n: { type: 'integer', minimum: 1, maximum: MAX_HITS }, ref: { type: 'string', maxLength: 200 }, title: { type: 'string', maxLength: 300 }, snippet: str(400), date: str(40), kind: str(40), link: str(300) },
};
const ASK = {
  type: 'object',
  required: ['q', 'at', 'hits'],
  properties: {
    q: { type: 'string', minLength: 1, maxLength: 300 },
    at: { type: 'string', format: 'datetime' },
    hits: { type: 'array', maxItems: MAX_HITS, items: HIT },
    answer: str(1500),
    cites: { type: 'array', maxItems: MAX_HITS, items: { type: 'integer', minimum: 1, maximum: MAX_HITS } },
    notFound: { type: ['boolean', 'null'] },
    unsure: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 60 } },
    ai: { type: 'object', additionalProperties: false, properties: { status: { type: 'string', enum: ['vypnuto', 'ceka', 'bezi', 'hotovo', 'chyba'] }, model: str(200), at: { type: ['string', 'null'], format: 'datetime' }, error: str(300) } },
  },
};
const QUESTION = { type: 'object', additionalProperties: false, required: ['q'], properties: { q: { type: 'string', minLength: 1, maxLength: 300 } } };
const EMPTY = { type: 'object', additionalProperties: false, properties: {} };

// Slova otázky, která v záznamech nic nehledají („kdy jsem byl naposledy u…“).
const STOP = new Set(('a aby ale ani asi az bude budu byl byla byli bylo byt co cim do i jak jake jaky jaka jake jakou je jeho jeji jen jsem jsi jsme jste k kam kde kdo kdy kdyz ke kolik ktery ktera ktere ma mam mame mate me mi mne mu muj moje na nad naposledy ne nebo nejak neco nekdy ni no o od pak po pod pro proc s se si sve svuj ta tak take te tedy ten to tom tu ty u uz v ve vic za ze zda zase'
  + ' what when where who how the is was did do does my i a an of in on for to').split(' '));

function check(schema, body) {
  const { ok, errors } = validate(schema, body ?? {});
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
  return body;
}

const fold = s => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();

/** Dotaz pro hledání: bez slov otázky; když nezbude nic, celá otázka. */
export function searchQuery(q) {
  const words = q.match(/[\p{L}\p{N}]+/gu) ?? [];
  const kept = words.filter(w => !STOP.has(fold(w)));
  return (kept.length ? kept : words).join(' ').slice(0, 200);
}

export default {
  name: 'zeptat',
  init(ctx) {
    const iso = () => new Date(ctx.clock()).toISOString();
    const asks = ctx.collection('asks', { comp: 'private', schema: ASK, trash: true });
    const aiOn = () => { try { return Boolean(ctx.api.ai?.enabled?.()); } catch { return false; } };
    const opts = { comp: 'private' };
    const missing = () => new HttpError(404, 'Dotaz neexistuje.', { code: 'NOT_FOUND' });

    async function hitsFor(q) {
      const found = await ctx.search(searchQuery(q), { limit: MAX_HITS });
      return found.slice(0, MAX_HITS).map((h, i) => ({
        n: i + 1,
        ref: String(h.ref).slice(0, 200),
        title: cleanText(h.title || 'Bez názvu').slice(0, 300),
        snippet: cleanText(typeof h.snippet === 'string' ? h.snippet : h.snippet?.text ?? '').slice(0, 400) || null,
        date: h.date ? String(h.date).slice(0, 40) : null,
        kind: h.kind ? String(h.kind).slice(0, 40) : null,
        link: typeof h.link === 'string' && h.link.startsWith('#/') ? h.link.slice(0, 300) : null,
      }));
    }

    async function run(id) {
      // Když hledání nic nenašlo, odpověď je jasná a AI počítač se nezatěžuje.
      if (!asks.get(id)?.hits?.length) {
        await asks.patch(id, { answer: 'V datech jsem to nenašel.', cites: [], notFound: true, unsure: [], ai: { status: 'hotovo', model: null, at: iso(), error: null } });
        return;
      }
      const fn = ctx.api.ai?.ask;
      if (typeof fn !== 'function' || !aiOn()) {
        await asks.patch(id, { ai: { status: 'vypnuto', model: null, at: iso(), error: null } });
        return;
      }
      await fn(id);
    }

    const light = r => ({ id: r.id, q: r.q, at: r.at, status: r.ai?.status ?? null, notFound: r.notFound ?? null, cited: (r.cites ?? []).length, answer: r.answer ? r.answer.slice(0, 160) : null });

    ctx.route('GET', '/api/zeptat', async req => {
      const deleted = req.query.get('smazane') === '1';
      return { items: asks.list(undefined, { deleted }).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 200).map(light), aiEnabled: aiOn() };
    }, opts);

    ctx.route('GET', '/api/zeptat/:id', async req => {
      const r = asks.get(req.params.id);
      if (!r) throw missing();
      return { ...r, aiEnabled: aiOn() };
    }, opts);

    ctx.route('POST', '/api/zeptat', async req => {
      const { q } = check(QUESTION, req.body);
      const question = cleanText(q).replace(/\s+/g, ' ').trim();
      if (!question) throw new HttpError(422, 'Napište otázku.', { code: 'INVALID', field: 'q' });
      const rec = await asks.put({ q: question, at: iso(), hits: await hitsFor(question), answer: null, cites: [], notFound: null, unsure: [], ai: { status: 'ceka', model: null, at: iso(), error: null } });
      await run(rec.id);
      return asks.get(rec.id);
    }, opts);

    ctx.route('POST', '/api/zeptat/:id/znovu', async req => {
      check(EMPTY, req.body);
      const r = asks.get(req.params.id);
      if (!r || r.deletedAt) throw missing();
      await asks.patch(r.id, { hits: await hitsFor(r.q), at: iso() });
      await run(r.id);
      return asks.get(r.id);
    }, opts);

    ctx.route('DELETE', '/api/zeptat/:id', async req => {
      const r = asks.get(req.params.id);
      if (!r || r.deletedAt) throw missing();
      await asks.del(r.id);
      return { ok: true };
    }, opts);

    ctx.route('DELETE', '/api/zeptat', async () => {
      const list = asks.list();
      for (const r of list) await asks.del(r.id);
      return { ok: true, count: list.length };
    }, opts);

    ctx.route('POST', '/api/zeptat/:id/obnovit', async req => {
      check(EMPTY, req.body);
      const r = asks.get(req.params.id);
      if (!r?.deletedAt) throw missing();
      return asks.restore(r.id);
    }, opts);

    ctx.route('DELETE', '/api/zeptat/:id/natrvalo', async req => {
      const r = asks.get(req.params.id);
      if (!r?.deletedAt) throw missing();
      await asks.purge(r.id);
      return { ok: true };
    }, { ...opts, sudo: true });
  },
};
