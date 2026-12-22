// Potvrzení návrhu dokumentu a rozeslání údajů podle druhu (MODULY.md kap. 6). Údaje jdou jen do modulů, které
// existují; chybějící modul se ohlásí a údaje zůstanou v dokumentu. Termíny (část ops) dostanou jen obecný název
// bez obsahu dokumentu, podrobnosti jsou za odkazem v soukromé části.

const str = (max) => ({ type: ['string', 'null'], maxLength: max });
const date = { type: ['string', 'null'], format: 'date' };
const num = { type: ['number', 'null'], minimum: -1e12, maximum: 1e12 };
const obj = (properties, nullable = true) => ({ type: nullable ? ['object', 'null'] : 'object', additionalProperties: false, properties });
const list = (items, maxItems) => ({ type: ['array', 'null'], maxItems, items });

export const KINDS = ['zdravotni', 'faktura', 'uctenka', 'smlouva', 'doklad', 'zaruka', 'pojistka', 'vypis', 'datovka', 'jine'];

export const CONFIRM = obj({
  data: obj({
    title: { type: 'string', minLength: 1, maxLength: 200 },
    kind: { type: ['string', 'null'], enum: [...KINDS, null] },
    date,
    issuer: str(200),
    summary: str(1000),
    validTo: date,
    invoice: obj({ vendor: str(200), ico: { type: ['string', 'null'], pattern: '^[0-9]{6,8}$' }, amount: num, currency: { type: ['string', 'null'], pattern: '^[A-Z]{3}$' }, issued: date, due: date, vs: { type: ['string', 'null'], pattern: '^[0-9]{1,10}$' }, account: str(64) }),
    health: obj({
      visitDate: date, doctor: str(200), facility: str(200), specialty: str(120),
      diagnoses: list(obj({ code: str(20), name: str(300) }, false), 40),
      meds: list(obj({ name: str(200), dose: str(120), schedule: str(200) }, false), 60),
      labs: list(obj({ name: str(200), value: num, valueText: str(120), unit: str(40), lo: num, hi: num, refText: str(120), flag: str(10) }, false), 200),
      recommendations: list({ type: ['string', 'null'], maxLength: 500 }, 30),
      followUp: obj({ date, text: str(500) }),
    }),
    deadlines: list(obj({ date, text: str(300) }, false), 20),
  }, false),
}, false);
CONFIRM.required = ['data'];
CONFIRM.properties.data.required = ['title'];

const DEADLINE_KIND = { doklad: 'doklad', zaruka: 'zaruka', pojistka: 'pojisteni', smlouva: 'smlouva', faktura: 'platba', zdravotni: 'zdravi', datovka: 'datovka' };
const VALID_TITLE = {
  doklad: 'Končí platnost dokladu', zaruka: 'Končí záruka', pojistka: 'Končí pojistka', smlouva: 'Končí smlouva',
};

const blank = v => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const compact = o => Object.fromEntries(Object.entries(o).filter(([, v]) => !blank(v)));
const someValue = o => o && Object.values(o).some(v => !blank(v));

/**
 * doc = záznam dokumentu, data = potvrzené údaje (CONFIRM.data). Vrací {fields, results, skipped, offerAsset, deadlineKeys}.
 * fields = co se zapíše do dokumentu; samotný zápis dělá volající.
 */
export async function dispatch(ctx, doc, data, { log }) {
  const kind = data.kind ?? doc.kind ?? 'jine';
  const results = {};
  const skipped = [];
  const failed = [];
  const call = async (name, fn) => {
    try { results[name] = await fn(); } catch (e) {
      if (e?.code === 'LOCKED') throw e;
      failed.push(name);
      log(`dokumenty: potvrzení ${name} ${e?.code ?? e?.name ?? 'ERR'}`);
    }
  };
  if (kind === 'zdravotni' && someValue(data.health)) {
    const fn = ctx.api.zdravi?.applyReport;
    if (typeof fn === 'function') {
      await call('zdravi', () => fn(doc.id, compact({ ...data.health, date: data.date, title: data.title, issuer: data.issuer, summary: data.summary })));
    } else skipped.push('zdravi');
  }

  if (kind === 'faktura' && someValue(data.invoice)) {
    const fn = ctx.api.ucty?.propose;
    if (typeof fn === 'function') {
      const inv = data.invoice;
      await call('ucty', () => fn({
        vendor: inv.vendor ?? data.issuer ?? null, ico: inv.ico ?? null, amount: inv.amount ?? null, currency: inv.currency ?? 'CZK',
        issued: inv.issued ?? data.date ?? null, due: inv.due ?? null, vs: inv.vs ?? null, account: inv.account ?? null,
        source: { type: 'dokument', ref: doc.id }, docId: doc.id, mailId: doc.source?.type === 'mail' ? doc.source.ref ?? null : null,
        warnings: [], confirmed: true,
      }));
    } else skipped.push('ucty');
  }

  // Splatnost faktury hlídá modul Účty vlastním termínem (ucet:<id>); stejná lhůta z dokumentu by ho jen zdvojila.
  const billedDue = kind === 'faktura' && results.ucty && data.invoice?.due ? data.invoice.due : null;
  const deadlines = (data.deadlines ?? []).filter(d => d?.date && d.date !== billedDue).slice(0, 20).map(d => ({ date: d.date, text: d.text ?? null }));

  // Termíny: stálý klíč podle dokumentu, opakované potvrzení přepíše, co bylo.
  const wanted = deadlineSpecs({ id: doc.id, kind, validTo: data.validTo ?? null, deadlines });
  const previous = Array.isArray(doc.deadlineKeys) ? doc.deadlineKeys : [];
  let deadlineKeys = previous;
  if (wanted.length || previous.length) {
    const r = await applyDeadlines(ctx, wanted, previous, { log });
    if (!r) {
      if (wanted.length) skipped.push('terminy');
    } else {
      if (r.failed) failed.push('terminy');
      results.terminy = r.keys.length;
      deadlineKeys = r.keys;
    }
  }

  return {
    // Platnost a lhůty se zapíšou vždy (i prázdné), aby dokument odpovídal tomu, co je v Termínech, a po obnovení
    // z koše šly termíny vrátit.
    fields: { ...compact({ title: data.title, kind, date: data.date ?? null, issuer: data.issuer ?? null }), validTo: data.validTo ?? null, deadlines },
    results, skipped: [...new Set(skipped)], failed: [...new Set(failed)], deadlineKeys,
    offerAsset: kind === 'uctenka' || kind === 'zaruka',
  };
}

/** Termíny dokumentu z jeho platnosti a potvrzených lhůt: jen obecné názvy, podrobnosti za odkazem. */
export function deadlineSpecs({ id, kind, validTo, deadlines }) {
  const link = `#/dokumenty/vse/${id}`;
  const wanted = [];
  if (validTo) {
    wanted.push({ sourceKey: `doklad:${id}`, title: VALID_TITLE[kind] ?? 'Končí platnost dokumentu', neutral: 'Blíží se konec platnosti dokumentu', date: validTo, kind: DEADLINE_KIND[kind] ?? 'doklad', leadDays: [30, 7, 1], link });
  }
  (deadlines ?? []).filter(d => d?.date).slice(0, 20).forEach((d, i) => {
    wanted.push({ sourceKey: `doklad:${id}:${i + 1}`, title: kind === 'faktura' ? 'Splatnost podle dokumentu' : 'Lhůta z dokumentu', neutral: 'Blíží se lhůta z dokumentu', date: d.date, kind: DEADLINE_KIND[kind] ?? 'jine', leadDays: [7, 1], link });
  });
  return wanted;
}

/**
 * Zapíše termíny a odebere ty z `previous`, které už nejsou potřeba. null = modul Termíny chybí.
 * Vrací {keys, failed}.
 */
export async function applyDeadlines(ctx, wanted, previous = [], { log = () => {} } = {}) {
  const upsert = ctx.api.terminy?.upsert;
  const remove = ctx.api.terminy?.remove;
  if (typeof upsert !== 'function') return null;
  const keys = [];
  let failed = false;
  for (const t of wanted) {
    try { await upsert(t); keys.push(t.sourceKey); } catch (e) {
      if (e?.code === 'LOCKED') throw e;
      failed = true;
      log(`dokumenty: termín ${e?.code ?? e?.name ?? 'ERR'}`);
    }
  }
  for (const k of previous.filter(k => !keys.includes(k))) {
    if (typeof remove === 'function') await Promise.resolve(remove(k)).catch(() => {});
  }
  return { keys, failed };
}

/** Termín k ručně zadané platnosti (úprava dokumentu bez AI). */
export async function syncValidity(ctx, doc) {
  const upsert = ctx.api.terminy?.upsert;
  const remove = ctx.api.terminy?.remove;
  const key = `doklad:${doc.id}`;
  try {
    if (doc.validTo && !doc.deletedAt && typeof upsert === 'function') {
      await upsert({ sourceKey: key, title: VALID_TITLE[doc.kind] ?? 'Končí platnost dokumentu', neutral: 'Blíží se konec platnosti dokumentu', date: doc.validTo, kind: DEADLINE_KIND[doc.kind] ?? 'doklad', leadDays: [30, 7, 1], link: `#/dokumenty/vse/${doc.id}` });
      return true;
    }
    if (typeof remove === 'function') await remove(key);
  } catch (e) {
    if (e?.code === 'LOCKED') throw e;
  }
  return false;
}
