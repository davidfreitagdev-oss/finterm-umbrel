// Obálka pro blízké: co má rodina vědět, kdyby se vám něco stalo. Čtení, změny i tisk chtějí heslo znovu (sudo).
// Hesla a záchranný klíč do obálky nepatří: text, který je připomíná, server odmítne nebo nechá potvrdit.
import crypto from 'node:crypto';
import { ConflictError, HttpError, LockedError, addMonths, cleanText, diffDays, localDay, sha256hex } from '../util.js';
import { validate } from '../schema.js';
import { describeError } from '../http.js';
import { B32, secretHints as sharedHints } from '../../public/js/pages/obalka-tajne.js';

const COL = 'obalka';
const ID = 'obalka';
const REVIEW_MONTHS = 12;
const TERM_KEY = 'obalka:revize';

export const SECTIONS = Object.freeze([
  { id: 'klic', label: 'Kde je záchranný klíč', help: 'Napište, kde je vytištěný záchranný klíč k této aplikaci a jak se k němu blízcí dostanou (třeba „v trezoru v ložnici, obálka s nápisem Moje“). Samotný klíč ani heslo sem nepište.' },
  { id: 'smlouvy', label: 'Důležité smlouvy a dokumenty', help: 'Nájem, hypotéka, závěť, plné moci, doklady k bytu nebo autu. U každého napište, kde je originál.' },
  { id: 'ucty', label: 'Účty a pojištění', help: 'Banky, spoření, penzijní připojištění, investice a pojistky: název instituce a druh produktu. Čísla smluv můžete doplnit, hesla ani PIN ne.' },
  { id: 'digitalni', label: 'Digitální účty', help: 'E-mail, telefon, sociální sítě, předplatné, úložiště s fotkami. Napište, co se má s účtem stát (zrušit, zachovat, stáhnout fotky). Přístup řešte správcem hesel nebo nouzovým kontaktem u služby, ne heslem v obálce.' },
  { id: 'prani', label: 'Přání', help: 'Co je pro vás důležité: péče o zvířata, pohřeb, komu co předat. Obálka nenahrazuje závěť.' },
  { id: 'kontakty', label: 'Koho kontaktovat', help: 'Rodina, přátelé, lékař, advokát, notář, zaměstnavatel: jméno, vztah a telefon.' },
]);
const SECTION_IDS = SECTIONS.map(s => s.id);

const text = max => ({ type: ['string', 'null'], maxLength: max });
const sections = { type: 'object', properties: Object.fromEntries(SECTION_IDS.map(id => [id, text(8000)])) };
const SCHEMA = {
  type: 'object',
  properties: { sections, reviewedAt: { type: ['string', 'null'], format: 'date' }, printedAt: { type: ['string', 'null'], format: 'datetime' }, terms: text(64) },
  required: ['sections'],
};
const SAVE = { type: 'object', properties: { sections, rev: { type: ['integer', 'null'], minimum: 1 }, confirm: { type: 'boolean' } }, required: ['sections'] };

/* ---------- co vypadá jako tajný údaj ---------- */

/**
 * Má řetězec 34 znaků platné kontrolní znaky záchranného klíče (10 bitů, stejný výpočet jako v trezoru)? Jen předvýběr:
 * zda jde o klíč tohoto trezoru, rozhodne až ctx.vault.isRecoveryKey (náhodný řetězec projde jednou z 1024).
 */
function validRecoveryKey(s) {
  if (s.length !== 34 || [...s].some(c => !B32.includes(c))) return false;
  const raw = Buffer.alloc(20);
  let acc = 0, bits = 0, at = 0;
  for (const c of s.slice(0, 32)) {
    acc = (acc << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; raw[at++] = acc >> bits; acc &= (1 << bits) - 1; }
  }
  const h = crypto.createHash('sha256').update('moje/v1/recovery-check').update(raw).digest();
  const v = (h[0] << 2) | (h[1] >> 6);
  return B32[v >> 5] + B32[v & 31] === s.slice(32);
}

/**
 * Najde v textu, co vypadá jako záchranný klíč nebo heslo: [{kind:'klic'|'heslo', line}] bez nalezeného textu.
 * Pravidla sdílí se stránkou (public/js/pages/obalka-tajne.js); klíč se hledá v celém textu části, i rozepsaný
 * přes víc řádků, s čísly skupin nebo oddělený čárkou či lomítkem, a tady se navíc ověří jeho kontrolní znaky.
 */
export const secretHints = value => sharedHints(value, validRecoveryKey);

// Víc kandidátů s platnými kontrolními znaky v jednom uložení se už neověřuje a bere se jako klíč (uložit nejde):
// šetří to limit trezoru (30 kontrol za minutu) a náhodně jich tolik v textu být nemůže.
const KEY_CHECKS_MAX = 5;

/**
 * Totéž co secretHints pro víc textů naráz, ale klíč se ověří přesně: kandidát s platnými kontrolními znaky jde do
 * `isRecoveryKey` (ctx.vault.isRecoveryKey). Klíč tohoto trezoru = 'klic', ostatní řetězce v jeho tvaru = 'heslo'.
 * Kontrolní znaky jsou nutná podmínka platného klíče, takže předvýběr žádný klíč nepropustí. Kandidáti se nikam
 * neukládají ani nelogují. 429 RATE_LIMIT z trezoru projde dál (volající nesmí nic uložit).
 */
export async function findSecrets(texts, isRecoveryKey) {
  const shaped = new Set();
  for (const t of texts) sharedHints(t, k => { if (validRecoveryKey(k)) shaped.add(k); return false; });
  const keys = new Set();
  let checked = 0;
  for (const k of shaped) {
    if (checked >= KEY_CHECKS_MAX) { keys.add(k); continue; }
    checked++;
    if (await isRecoveryKey(k)) keys.add(k);
  }
  return texts.map(t => sharedHints(t, k => keys.has(k)));
}

/* ---------- předvyplnění z cizích kolekcí (jen čtení) ---------- */

const str = (v, max = 200) => (typeof v === 'string' && v.trim() ? [...cleanText(v).replace(/\s+/g, ' ').trim()].slice(0, max).join('') : null);

function contactLine(c, relationFallback) {
  if (typeof c === 'string') c = { name: c };
  if (!c || typeof c !== 'object') return null;
  const name = str(c.name ?? c.jmeno ?? c.title);
  const relation = str(c.relation ?? c.relationship ?? c.vztah ?? c.role, 80) ?? relationFallback;
  const phone = str(c.phone ?? c.tel ?? c.telefon, 40);
  const email = str(c.email ?? c.mail, 200);
  if (!name && !phone) return null;
  return `${name ?? 'Bez jména'}${relation ? ` (${relation})` : ''}${phone ? `: ${phone}` : ''}${email ? `, ${email}` : ''}`;
}

/** Nouzové kontakty a lékaři ze zdravotního profilu (kolekce modulu Zdraví); tvar čte opatrně. */
function profileContacts(ctx) {
  let p = null;
  try { p = ctx.col('healthProfile')?.get('me') ?? null; } catch (e) { if (e instanceof LockedError) throw e; return []; }
  if (!p || typeof p !== 'object') return [];
  const lines = [];
  for (const key of ['emergencyContacts', 'emergency', 'contacts', 'nouzoveKontakty']) {
    if (Array.isArray(p[key])) for (const c of p[key].slice(0, 20)) lines.push(contactLine(c, null));
  }
  for (const [key, label] of [['gp', 'praktický lékař'], ['practitioner', 'praktický lékař'], ['generalPractitioner', 'praktický lékař'], ['doctor', 'praktický lékař'], ['dentist', 'zubař'], ['gyn', 'gynekolog']]) {
    if (p[key]) lines.push(contactLine(p[key], label));
  }
  return [...new Set(lines.filter(Boolean))].slice(0, 30);
}

const DOC_KINDS = { smlouva: 'smlouva', doklad: 'doklad', pojistka: 'pojistka', zaruka: 'záruční list', vypis: 'výpis' };
const KIND_ORDER = Object.keys(DOC_KINDS);
const czDay = d => (d ? `${Number(d.slice(8, 10))}. ${Number(d.slice(5, 7))}. ${d.slice(0, 4)}` : null);

/** Smlouvy, pojistky a doklady z Dokumentů jako řádky k doplnění, kde je originál. */
function documentLines(ctx) {
  let docs = [];
  try { docs = ctx.col('documents')?.list() ?? []; } catch (e) { if (e instanceof LockedError) throw e; return []; }
  return docs.filter(d => DOC_KINDS[d?.kind] && d.state !== 'navrh')
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || String(a.title ?? '').localeCompare(String(b.title ?? ''), 'cs'))
    .slice(0, 100)
    .map(d => {
      const extra = [str(d.issuer, 120), d.validTo ? `platí do ${czDay(d.validTo)}` : null].filter(Boolean).join(', ');
      return `${str(d.title, 160) ?? 'Dokument bez názvu'} – ${DOC_KINDS[d.kind]}${extra ? ` (${extra})` : ''}; originál: [doplnit, kde je]`;
    });
}

export default {
  name: 'obalka',
  init(ctx) {
    ctx.collection(COL, { comp: 'private', schema: SCHEMA });
    const col = () => ctx.col(COL);
    const today = () => localDay(ctx.clock());
    const hasTerms = () => typeof ctx.api.terminy?.upsert === 'function';
    const moduly = () => ({ terminy: hasTerms(), zdravi: !!ctx.col('healthProfile'), dokumenty: !!ctx.col('documents') });

    const filled = rec => !!rec && SECTION_IDS.some(id => rec.sections?.[id]?.trim());
    const reviewDue = rec => (rec?.reviewedAt ? addMonths(rec.reviewedAt, REVIEW_MONTHS) : null);

    /** Připomínka revize v Termínech; text je neutrální, obsah obálky do části ops nikdy nejde. */
    const wantTerm = rec => (rec && filled(rec) && rec.reviewedAt
      ? { sourceKey: TERM_KEY, title: 'Zkontrolovat obálku pro blízké', neutral: 'Zkontrolujte obálku pro blízké', date: reviewDue(rec), kind: 'jine', leadDays: [14, 1], link: '#/obalka' }
      : null);
    /** Otisk termínu, který má v hlídači být; rec.terms = otisk toho, který tam opravdu je. */
    const termHash = rec => { const want = wantTerm(rec); return want ? sha256hex(JSON.stringify(want)).slice(0, 32) : null; };
    const termInSync = rec => hasTerms() && (rec?.terms ?? null) === termHash(rec);

    async function syncTerm(rec) {
      const want = wantTerm(rec);
      const hash = termHash(rec);
      if (!hasTerms() || (rec?.terms ?? null) === hash) return rec?.terms ?? null;
      try {
        if (want) await ctx.api.terminy.upsert(want);
        else await ctx.api.terminy.remove?.(TERM_KEY);
        return hash;
      } catch (e) {
        if (!(e instanceof LockedError)) ctx.log(`obalka: termín ${describeError(e)}`);
        return rec?.terms ?? null;
      }
    }

    async function save(fields, rev) {
      const cur = col().get(ID);
      if (rev && cur && cur.rev !== rev) throw new ConflictError();
      const next = { sections: cur?.sections ?? {}, reviewedAt: cur?.reviewedAt ?? null, printedAt: cur?.printedAt ?? null, terms: cur?.terms ?? null, ...fields };
      next.terms = await syncTerm(next);
      return col().put({ id: ID, ...next }, cur ? { rev: cur.rev } : {});
    }

    /**
     * Termín, který se při uložení nepovedl zapsat (Úkoly chyběly nebo hlídač selhal), se doplní při odemčení
     * a denní kontrolou. Do té doby revizi připomene Dnes.
     */
    async function resync() {
      if (!hasTerms()) return;
      const rec = col().get(ID);
      if (!rec || termInSync(rec)) return;
      const terms = await syncTerm(rec);
      if (terms === (rec.terms ?? null)) return;
      try { await col().patch(ID, { terms }, { rev: rec.rev }); } catch (e) {
        // souběžné uložení obálky si termín zapsalo samo
        if (!(e instanceof ConflictError)) throw e;
      }
    }
    const resyncQuietly = () => resync().catch(e => { if (!(e instanceof LockedError)) ctx.log(`obalka: termín ${describeError(e)}`); });
    ctx.on('open:private', resyncQuietly);
    ctx.daily('obalka.termin', '03:45', resyncQuietly, { comp: 'private' });

    const view = rec => ({ data: rec, reviewDue: reviewDue(rec), today: today(), sections: SECTIONS, moduly: moduly() });

    ctx.route('GET', '/api/obalka/stav', async () => {
      const rec = col().get(ID);
      return { filled: filled(rec), reviewedAt: rec?.reviewedAt ?? null, reviewDue: reviewDue(rec), printedAt: rec?.printedAt ?? null, moduly: moduly() };
    }, { comp: 'private' });

    ctx.route('GET', '/api/obalka', async () => ({
      ...view(col().get(ID)),
      suggestions: { kontakty: profileContacts(ctx), smlouvy: documentLines(ctx) },
    }), { comp: 'private', sudo: true });

    ctx.route('PUT', '/api/obalka', async req => {
      const { ok, errors } = validate(SAVE, req.body);
      if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
      const clean = Object.fromEntries(SECTION_IDS.map(id => [id, typeof req.body.sections[id] === 'string' && req.body.sections[id].trim() ? req.body.sections[id].replace(/\r\n?/g, '\n') : null]));
      let hits;
      try { hits = await findSecrets(SECTIONS.map(s => clean[s.id]), ctx.vault.isRecoveryKey); } catch (e) {
        if (e?.status !== 429) throw e;
        const wait = Number.isInteger(e.extra?.retryIn) ? ` za ${e.extra.retryIn} s` : ' za minutu';
        throw Object.assign(new HttpError(429, `Obálku teď nejde zkontrolovat, jestli v ní není záchranný klíč: kontrol bylo v poslední minutě příliš mnoho. Nic se neuložilo. Zkuste ji uložit znovu${wait}.`, { code: 'RATE_LIMIT' }), e.extra?.retryIn ? { extra: { retryIn: e.extra.retryIn } } : {});
      }
      for (const [i, s] of SECTIONS.entries()) {
        const hit = hits[i];
        const key = hit.find(x => x.kind === 'klic');
        if (key) throw new HttpError(422, `Na ${key.line}. řádku části „${s.label}“ je záchranný klíč. Do obálky ho nepište – napište jen, kde je uložený.`, { code: 'KLIC', field: `sections.${s.id}` });
        if (hit.length && !req.body.confirm) {
          throw new HttpError(422, `Na ${hit[0].line}. řádku části „${s.label}“ je text, který vypadá jako heslo nebo PIN. Hesla do obálky nepatří.`, { code: 'HESLO', field: `sections.${s.id}` });
        }
      }
      return view(await save({ sections: clean, reviewedAt: today() }, req.body.rev));
    }, { comp: 'private', sudo: true });

    ctx.route('POST', '/api/obalka/zkontrolovano', async () => {
      if (!col().get(ID)) throw new HttpError(404, 'Obálka zatím není vyplněná.', { code: 'NOT_FOUND' });
      return view(await save({ reviewedAt: today() }));
    }, { comp: 'private', sudo: true });

    ctx.route('POST', '/api/obalka/tisk', async () => {
      if (!filled(col().get(ID))) throw new HttpError(404, 'Obálka zatím není vyplněná.', { code: 'NOT_FOUND' });
      const rec = await save({ printedAt: new Date(ctx.clock()).toISOString() });
      await ctx.audit('obalka.tisk', {});
      return view(rec);
    }, { comp: 'private', sudo: true });

    ctx.route('DELETE', '/api/obalka', async () => {
      const cur = col().get(ID);
      if (!cur) return { ok: true };
      if (cur.terms && hasTerms()) {
        try { await ctx.api.terminy.remove?.(TERM_KEY); } catch (e) { if (!(e instanceof LockedError)) ctx.log(`obalka: termín ${describeError(e)}`); }
      }
      await col().del(ID);
      return { ok: true };
    }, { comp: 'private', sudo: true });

    // Bez modulu Úkoly (nebo dokud se termín do hlídače nepodařilo zapsat) připomene revizi Dnes; obsah obálky se do Dnes nikdy nedostane.
    ctx.today(() => {
      const rec = col().get(ID);
      if (!filled(rec) || !rec.reviewedAt || termInSync(rec)) return [];
      const left = diffDays(today(), reviewDue(rec));
      if (left > 14) return [];
      return [{ id: 'obalka:revize', kind: 'termin', title: 'Zkontrolujte obálku pro blízké', sub: `Naposledy zkontrolovaná ${czDay(rec.reviewedAt)}. Jednou ročně je dobré ji projít.`, date: reviewDue(rec), urgency: left < 0 ? 2 : 1, link: '#/obalka' }];
    });
  },
};
