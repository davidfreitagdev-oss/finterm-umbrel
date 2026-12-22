// Zdraví: profil, události, léky se zásobou, lékárnička, výsledky, očkování, prevence, deník, příprava k lékaři,
// nouzová karta, časová osa a import péče od pojišťovny. Vše v části private. Aplikace nic nehodnotí ani nedoporučuje:
// „mimo mez“ je jen porovnání s mezí ze zprávy, termíny prevence jsou spočtené z vyhlášky a vašich záznamů.
import { ConflictError, HttpError, ID_RE, LockedError, addDays, cleanText, diffDays, isDay, localDay, normText, sha256hex } from '../util.js';
import { validate } from '../schema.js';
import * as S from './zdravi/schemas.js';
import { loadData } from './zdravi/data.js';
import { createLabIndex, orientRef, outOfRange, parseLabValue, parseRange, seriesKey, toCanonical, unitKey, implausible } from './zdravi/labs.js';
import { ageAt, preventionPlan, vaccinationPlan, vaccineFamily } from './zdravi/plan.js';
import { isActive, scheduleText, stockState, withHistory } from './zdravi/meds.js';
import { careFromFhir, careFromTable, decodeText, detectDelimiter, parseCsv } from './zdravi/pece.js';

export const COL = {
  profile: 'healthProfile', events: 'healthEvents', meds: 'meds', cabinet: 'medCabinet', labs: 'labs', vacc: 'vaccinations',
  prev: 'prevention', diary: 'diary', preps: 'visitPreps', imports: 'healthImports',
};
const P = { comp: 'private' };
const PROFILE_ID = 'me';
const MED_SOON_DAYS = 7;
// Léky ze zprávy se zapíšou jako užívané jen u čerstvé zprávy; ze starší zůstanou u události a jdou převzít ručně.
const REPORT_MEDS_DAYS = 30;
const IMPORT_LIMIT = 20 * 1024 * 1024;
// Text termínů leží v části ops a odchází v upozorněních: nesmí obsahovat název léku, diagnózu ani jiný zdravotní údaj.
const NEUTRAL = 'Připomínka z části Moje';
const OUR_KEYS = /^(?:lek:|prevence:|ockovani:|lekarnicka$|kontrola:)/;
const ACTIVE_STATES = new Set(['v-terminu', 'blizi-se', 'po-terminu']);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = v => (Array.isArray(v) ? v : []);
const SYSTEM = ['id', 'rev', 'createdAt', 'updatedAt', 'deletedAt'];
const fieldsOf = rec => { const out = { ...rec }; for (const k of SYSTEM) delete out[k]; return out; };
const dayOf = v => (typeof v === 'string' && isDay(v.slice(0, 10)) ? v.slice(0, 10) : null);
const txt = (v, max) => (typeof v === 'string' && v.trim() ? cleanText(v.trim()).slice(0, max) : null);
/** Číslo do textu s desetinnou čárkou („5,2“). */
const decimal = n => String(n).replace('.', ',');
const numOrNull = v => {
  if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) < 1e9 ? v : null;
  if (typeof v === 'string') { const p = parseLabValue(v); return p.value !== null && Math.abs(p.value) < 1e9 ? p.value : null; }
  return null;
};
const czDate = d => { const [y, m, dd] = d.split('-'); return `${Number(dd)}. ${Number(m)}. ${y}`; };
const pl = (n, one, few, many) => `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
const join = (...parts) => parts.filter(Boolean).join(' · ') || null;

function check(schema, value) {
  const { ok, errors } = validate(schema, value);
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
}

/** Rodné číslo (10 číslic s kontrolou modulo 11, nebo 9 číslic s lomítkem) nikde v textu profilu. */
export function birthNumberIn(value, path = '') {
  if (typeof value === 'string') {
    for (const m of value.matchAll(/(?<!\d)(\d{2})(\d{2})(\d{2})\s*(\/?)\s*(\d{3,4})(?!\d)/g)) {
      const [, , mm, dd, slash, tail] = m;
      const month = Number(mm) % 50 % 20, d = Number(dd);
      if (month < 1 || month > 12 || d < 1 || d > 31) continue;
      if (tail.length === 3 && !slash) continue;
      if (tail.length === 4) {
        const n = BigInt(m[1] + mm + dd + tail);
        const head = BigInt(m[1] + mm + dd + tail.slice(0, 3));
        if (n % 11n !== 0n && !(head % 11n === 10n && tail.endsWith('0'))) continue;
      }
      return path || 'text';
    }
    return null;
  }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) { const p = birthNumberIn(value[i], `${path}[${i}]`); if (p) return p; } return null; }
  if (isObj(value)) { for (const [k, v] of Object.entries(value)) { const p = birthNumberIn(v, path ? `${path}.${k}` : k); if (p) return p; } }
  return null;
}

function init(ctx) {
  const data = loadData();
  const labIndex = createLabIndex(data.analytes);
  const prevItems = data.prevention;
  const prevCodes = new Set(prevItems.map(i => i.code));
  const vykonToPrevention = new Map();
  for (const it of prevItems) for (const c of [...(it.vykony ?? []), ...(it.vykony2027 ?? [])]) if (!vykonToPrevention.has(c)) vykonToPrevention.set(c, it.code);

  const coll = (name, schema, opts = {}) => ctx.collection(name, { comp: 'private', schema, ...opts });
  coll(COL.profile, S.profile);
  coll(COL.events, S.event, { trash: true });
  coll(COL.meds, S.med, { trash: true });
  coll(COL.cabinet, S.cabinet, { trash: true });
  coll(COL.labs, S.lab, { trash: true });
  coll(COL.vacc, S.vaccination, { trash: true });
  coll(COL.prev, S.prevention);
  coll(COL.diary, S.diary, { trash: true });
  coll(COL.preps, S.visitPrep, { trash: true });
  coll(COL.imports, S.careImport);
  ctx.blobRefs(COL.imports, r => (r.blobId ? [r.blobId] : []));
  ctx.settings.extend('zdravi', S.settings, { terminy: true });

  const col = name => ctx.col(name);
  const today = () => localDay(ctx.clock());
  const nowIso = () => new Date(ctx.clock()).toISOString();
  const profile = () => col(COL.profile).get(PROFILE_ID) ?? {};
  const deadlinesOn = () => ctx.settings.peek()?.zdravi?.terminy !== false;
  const missing = () => new HttpError(404, 'Záznam neexistuje.', { code: 'NOT_FOUND' });
  const live = (name, id) => { const r = col(name).get(id); if (!r || r.deletedAt) throw missing(); return r; };
  const optionalCol = name => { try { return ctx.col(name) ?? null; } catch { return null; } };
  const aiOn = () => { try { return !!ctx.api.ai?.enabled?.(); } catch { return false; } };

  /* ---------- profil ---------- */

  const profileOut = rec => {
    const t = today();
    return { ...rec, id: PROFILE_ID, rev: rec.rev ?? null, age: rec.birthDate ? ageAt(rec.birthDate, t) : null };
  };

  ctx.route('GET', '/api/zdravi/profil', async () => profileOut(profile()), P);
  ctx.route('PUT', '/api/zdravi/profil', async req => {
    if (!isObj(req.body)) throw new HttpError(422, 'Očekává se objekt.', { code: 'INVALID' });
    const { rev, age: _age, ...rest } = req.body;
    const fields = fieldsOf(rest);
    const old = col(COL.profile).get(PROFILE_ID);
    if (old && rev !== old.rev) throw new ConflictError();
    const next = { ...(old ? fieldsOf(old) : {}), ...fields };
    check(S.profile, next);
    const where = birthNumberIn(next);
    if (where) throw new HttpError(422, 'Rodné číslo se do aplikace neukládá. Smažte ho prosím.', { code: 'BIRTH_NUMBER', field: where });
    const saved = await col(COL.profile).put({ id: PROFILE_ID, ...next }, { rev: old ? old.rev : undefined });
    scheduleSync();
    return profileOut(saved);
  }, P);

  /* ---------- CRUD se slučováním: PUT mění jen poslaná pole, pole spravovaná serverem zůstávají ---------- */

  const merge = (keep = []) => (obj, _req, old) => {
    const next = old ? { ...fieldsOf(old), ...obj } : { ...obj };
    for (const k of keep) next[k] = old ? old[k] ?? null : null;
    return next;
  };

  ctx.crud('/api/zdravi/udalosti', COL.events, {
    before: (obj, req, old) => {
      const next = merge(['source'])(obj, req, old);
      if (!old) next.docIds ??= [];
      return next;
    },
  });

  ctx.crud('/api/zdravi/leky', COL.meds, {
    before: (obj, req, old) => {
      const next = merge(['source', 'history'])(obj, req, old);
      if (next.stock && next.stock.count !== null && next.stock.count !== undefined && !next.stock.at) next.stock = { ...next.stock, at: today() };
      return withHistory(next, old, today());
    },
    list: (_req, items) => items.map(m => ({ ...m, stockState: stockState(m, today()), scheduleText: scheduleText(m.schedule), active: isActive(m, today()) })),
  });

  ctx.route('POST', '/api/zdravi/leky/:id/zasoba', async req => {
    check(S.stockInput, req.body);
    const m = live(COL.meds, req.params.id);
    const { add = null, count = null } = req.body;
    if (add === null && count === null) throw new HttpError(422, 'Zadejte počet kusů.', { code: 'INVALID', field: 'add' });
    const left = stockState(m, today())?.left ?? m.stock?.count ?? 0;
    const next = count !== null ? count : Math.round((left + add) * 100) / 100;
    const saved = await col(COL.meds).patch(m.id, { stock: { count: next, at: today() } });
    scheduleSync();
    return { ...saved, stockState: stockState(saved, today()), scheduleText: scheduleText(saved.schedule), active: isActive(saved, today()) };
  }, P);

  ctx.crud('/api/zdravi/lekarnicka', COL.cabinet, { before: merge() });

  const labFrom = (o, extra = {}) => {
    const next = { ...o, ...extra };
    if ((next.value === null || next.value === undefined) && typeof next.valueText === 'string') {
      const p = parseLabValue(next.valueText);
      next.value = p.value;
      next.valueText = p.valueText;
    }
    if ((next.lo === null || next.lo === undefined) && (next.hi === null || next.hi === undefined) && next.refText) Object.assign(next, parseRange(next.refText));
    next.lo ??= null;
    next.hi ??= null;
    const a = labIndex.match(next.name, next.unit);
    next.code = a?.code ?? null;
    return next;
  };
  ctx.crud('/api/zdravi/nalezy', COL.labs, { before: (obj, req, old) => labFrom(merge(['source', 'docId', 'eventId'])(obj, req, old)) });

  ctx.crud('/api/zdravi/ockovani', COL.vacc, {
    before: (obj, req, old) => {
      const next = merge(['source'])(obj, req, old);
      next.code = vaccineFamily(data.vaccines, next);
      return next;
    },
  });

  ctx.crud('/api/zdravi/denik', COL.diary, {
    before: (obj, req, old) => {
      // původ (např. potvrzená poznámka) zapisuje jen zdravi.addDiary, rozhraní ho nemění
      const next = merge(['source'])(obj, req, old);
      next.date ??= today();
      next.at ??= old?.at ?? nowIso();
      return next;
    },
  });

  ctx.crud('/api/zdravi/k-lekari', COL.preps, {
    before: (obj, req, old) => {
      const next = merge(['ai'])(obj, req, old);
      next.include ??= { meds: true, allergies: true, diagnoses: true, labs: true, diary: true, timeline: true };
      next.questions ??= [];
      next.timeline ??= [];
      return next;
    },
  });

  /* ---------- souhrn karty (pro AI a list k lékaři) ---------- */

  function latestLabs(rows, since) {
    const best = new Map();
    for (const r of rows) {
      if (since && r.date < since) continue;
      const k = seriesKey(r);
      const cur = best.get(k);
      if (!cur || r.date > cur.date) best.set(k, r);
    }
    return [...best.values()].map(r => ({ ...r, out: outOfRange(r) })).sort((a, b) => Number(!!b.out) - Number(!!a.out) || (a.date < b.date ? 1 : -1));
  }

  function diaryDigest(rows) {
    const symptoms = new Map();
    let painMax = null, painSum = 0, painDays = 0, moodSum = 0, moodN = 0, energySum = 0, energyN = 0;
    for (const r of rows) {
      for (const s of r.symptoms ?? []) {
        const k = normText(s.name);
        const cur = symptoms.get(k) ?? { name: s.name, days: new Set(), maxSeverity: 0 };
        cur.days.add(r.date);
        cur.maxSeverity = Math.max(cur.maxSeverity, s.severity);
        symptoms.set(k, cur);
      }
      if (Number.isInteger(r.pain)) { painMax = Math.max(painMax ?? 0, r.pain); painSum += r.pain; painDays++; }
      if (Number.isInteger(r.mood)) { moodSum += r.mood; moodN++; }
      if (Number.isInteger(r.energy)) { energySum += r.energy; energyN++; }
    }
    const avg = (s, n) => (n ? Math.round((s / n) * 10) / 10 : null);
    return {
      entries: rows.length,
      symptoms: [...symptoms.values()].map(s => ({ name: s.name, days: s.days.size, maxSeverity: s.maxSeverity })).sort((a, b) => b.days - a.days).slice(0, 20),
      pain: { max: painMax, avg: avg(painSum, painDays), days: painDays },
      mood: { avg: avg(moodSum, moodN) },
      energy: { avg: avg(energySum, energyN) },
      notes: rows.filter(r => r.note).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 10).map(r => ({ date: r.date, note: r.note.slice(0, 300) })),
    };
  }

  /**
   * Souhrn karty, který vybírá server: profil (alergie, diagnózy), aktivní léky, poslední výsledky za rok,
   * události a deník od poslední návštěvy. {prepId} přidá přípravu k lékaři a deník od poslední návštěvy stejné odbornosti
   * (modul ai volá summary({prepId}) pro přípravu, ke které chystá otázky). Bez prepId: deník od poslední návštěvy.
   */
  function summary({ prepId = null, since = null } = {}) {
    const t = today();
    const p = profile();
    const prep = typeof prepId === 'string' && prepId ? col(COL.preps).get(prepId) : null;
    const events = col(COL.events).list().sort((a, b) => (a.date < b.date ? 1 : -1));
    const sameKind = e => !prep?.specialty || normText(e.specialty) === normText(prep.specialty);
    const lastVisit = events.find(e => e.date < t && (e.type === 'navsteva' || e.type === 'vysetreni') && sameKind(e)) ?? null;
    const from = dayOf(since) ?? lastVisit?.date ?? addDays(t, -90);
    return {
      generatedAt: nowIso(),
      today: t,
      profile: {
        age: p.birthDate ? ageAt(p.birthDate, t) : null, sex: p.sex ?? null,
        allergies: list(p.allergies), allergiesNone: !!p.allergiesNone, diagnoses: list(p.diagnoses), implants: list(p.implants),
        smoking: p.smoking ?? null, bloodType: p.bloodType ?? null,
      },
      meds: col(COL.meds).list(m => isActive(m, t)).map(m => ({ name: m.name, substance: m.substance ?? null, dose: m.dose ?? null, schedule: scheduleText(m.schedule), since: m.since ?? null, reason: m.reason ?? null })),
      medsNone: !!p.medsNone,
      labs: latestLabs(col(COL.labs).list(), addDays(t, -365)).slice(0, 20).map(r => ({ date: r.date, name: r.name, value: r.value, valueText: r.valueText ?? null, unit: r.unit ?? null, lo: r.lo, hi: r.hi, refText: r.refText ?? null, flag: r.flag ?? null, outOfRange: r.out })),
      events: events.slice(0, 10).map(e => ({ date: e.date, type: e.type, title: e.title, specialty: e.specialty ?? null, diagnoses: list(e.diagnoses) })),
      lastVisit: lastVisit ? { date: lastVisit.date, title: lastVisit.title, specialty: lastVisit.specialty ?? null } : null,
      diary: { since: from, ...diaryDigest(col(COL.diary).list(r => r.date >= from && r.date <= t)) },
      prep: prep && !prep.deletedAt ? { date: prep.date ?? null, doctor: prep.doctor ?? null, specialty: prep.specialty ?? null, reason: prep.reason, questions: list(prep.questions) } : null,
    };
  }

  ctx.route('GET', '/api/zdravi/k-lekari/:id/podklad', async req => {
    const prep = live(COL.preps, req.params.id);
    const p = profile();
    return { prep, person: { name: p.name ?? null, birthDate: p.birthDate ?? null, insurer: p.insurer ?? null, gp: p.gp ?? null }, summary: summary({ prepId: prep.id }), ai: aiOn() };
  }, P);

  ctx.route('POST', '/api/zdravi/k-lekari/:id/ai', async req => {
    const prep = live(COL.preps, req.params.id);
    const ai = ctx.api.ai;
    if (!aiOn() || typeof ai?.visit !== 'function') throw new HttpError(409, 'AI počítač není připojený. Otázky můžete napsat sami.', { code: 'AI_OFF' });
    try { await ai.visit(prep.id); } catch (e) {
      if (e instanceof HttpError) throw e;
      ctx.log(`zdravi: ai.visit ${e?.code ?? e?.name ?? 'ERR'}`);
      throw new HttpError(502, 'Úlohu pro AI počítač se nepodařilo zařadit. Zkuste to později.', { code: 'AI_FAILED' });
    }
    const after = col(COL.preps).get(prep.id);
    if (after && !after.ai) return col(COL.preps).patch(prep.id, { ai: { status: 'ceka', at: nowIso() } });
    return after;
  }, P);

  ctx.route('POST', '/api/zdravi/k-lekari/:id/prevzit', async req => {
    check(S.takeQuestionsInput, req.body);
    const prep = live(COL.preps, req.params.id);
    const q = [...list(prep.questions)];
    for (const x of list(req.body.questions)) { const v = cleanText(x).trim(); if (v && !q.some(y => normText(y) === normText(v))) q.push(v); }
    const tl = [...list(prep.timeline)];
    for (const x of list(req.body.timeline)) { const v = { date: x.date ?? null, text: cleanText(x.text).trim() }; if (v.text && !tl.some(y => normText(y.text) === normText(v.text))) tl.push(v); }
    if (q.length > 30 || tl.length > 20) throw new HttpError(422, 'Podklad má příliš mnoho otázek nebo bodů.', { code: 'INVALID', field: 'questions' });
    return col(COL.preps).patch(prep.id, { questions: q, timeline: tl });
  }, P);

  /* ---------- zpráva z dokumentu ---------- */

  /** Uloží záznamy a ty, které byly v koši, vrátí: zápis je výslovné potvrzení uživatele. */
  async function putLive(name, rows) {
    if (!rows.length) return;
    const c = col(name);
    const trashed = new Set(rows.filter(r => c.get(r.id)?.deletedAt).map(r => r.id));
    await c.putMany(rows);
    for (const id of trashed) await c.restore(id);
  }

  /** Lék ze zprávy jako užívaný; stálé ID podle dokumentu a názvu, takže se nezdvojí. false = už existuje. */
  async function addReportMed(docId, m, date) {
    const medsCol = col(COL.meds);
    const id = `docm-${docId}-${sha256hex(normText(m.name)).slice(0, 10)}`;
    if (medsCol.get(id)) return false;
    await medsCol.put({ id, name: m.name, dose: m.dose ?? null, schedule: m.schedule ? { rano: null, poledne: null, vecer: null, noc: null, everyDays: null, text: m.schedule } : null, since: date, history: [], source: { type: 'dokument', ref: docId } });
    return true;
  }

  /**
   * Zapíše potvrzenou lékařskou zprávu: událost (stálé ID podle dokumentu), výsledky a u čerstvé zprávy (do 30 dní)
   * chybějící léky. Léky ze starší zprávy zůstanou jen u události, převzít je jde v detailu události.
   * Opakované potvrzení téhož dokumentu záznamy přepíše (i z koše vrátí), nezdvojí.
   */
  async function applyReport(docId, input) {
    if (typeof docId !== 'string' || !ID_RE.test(docId)) throw new TypeError('zdravi.applyReport: neplatné docId');
    const d = isObj(input?.health) ? input.health : isObj(input) ? input : {};
    let doc = null;
    try { doc = optionalCol('documents')?.get(docId) ?? null; } catch (e) { if (!(e instanceof LockedError)) throw e; }
    const t = today();
    const date = dayOf(d.visitDate) ?? dayOf(input?.date) ?? dayOf(doc?.date) ?? t;
    const facility = txt(d.facility, 200) ?? txt(d.issuer ?? input?.issuer, 200);
    const specialty = txt(d.specialty, 120);
    const diagnoses = list(d.diagnoses).slice(0, 40).map(x => ({ code: txt(x?.code, 16), name: txt(typeof x === 'string' ? x : x?.name, 300) })).filter(x => x.code || x.name);
    const meds = list(d.meds).slice(0, 40).map(x => ({ name: txt(typeof x === 'string' ? x : x?.name, 200), dose: txt(x?.dose, 120), schedule: txt(x?.schedule, 200) })).filter(x => x.name);
    const recs = list(d.recommendations).map(x => txt(typeof x === 'string' ? x : x?.text, 1000)).filter(Boolean).slice(0, 30);
    const follow = isObj(d.followUp) && (dayOf(d.followUp.date) || txt(d.followUp.text, 500)) ? { date: dayOf(d.followUp.date), text: txt(d.followUp.text, 500) } : null;
    const labsIn = list(d.labs).slice(0, 300);
    const events = col(COL.events);
    const own = events.get(`doc-${docId}`);
    // Dokument, který uživatel připojil k události zapsané ručně (POST /api/zdravi/udalosti/:id/dokumenty), patří k ní:
    // potvrzení zprávy druhou událost nezaloží, jen v té ruční doplní prázdné údaje (co uživatel zapsal, nepřepíše).
    const manual = own && !own.deletedAt ? null
      : events.list(e => !e.deletedAt && e.id !== `doc-${docId}` && list(e.docIds).includes(docId)).sort((x, y) => (x.id < y.id ? -1 : 1))[0] ?? null;
    const eventId = manual?.id ?? `doc-${docId}`;
    const existing = manual ?? own;
    const text = [txt(d.summary ?? input?.summary, 4000), recs.length ? `Doporučení:\n${recs.map(r => `– ${r}`).join('\n')}` : null, follow?.text ? `Kontrola: ${follow.text}` : null].filter(Boolean).join('\n\n') || null;
    const fromReport = {
      id: eventId, date, endDate: null,
      type: !diagnoses.length && !meds.length && labsIn.length ? 'vysetreni' : 'navsteva',
      title: txt(d.title, 200) ?? txt(input?.title, 200) ?? txt(doc?.title, 200) ?? (specialty ? `Zpráva – ${specialty}` : 'Lékařská zpráva'),
      doctor: txt(d.doctor, 200), facility, specialty, diagnoses, meds, text, followUp: follow,
      procedures: existing?.procedures ?? [], amount: existing?.amount ?? null,
      docIds: [...new Set([docId, ...list(existing?.docIds)])].slice(0, 30), source: { type: 'dokument', ref: docId },
    };
    const empty = v => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
    if (manual) {
      const fills = Object.fromEntries(['doctor', 'facility', 'specialty', 'diagnoses', 'meds', 'text', 'followUp'].filter(k => empty(manual[k]) && !empty(fromReport[k])).map(k => [k, fromReport[k]]));
      if (Object.keys(fills).length) await events.patch(manual.id, fills);
    } else {
      await events.put(fromReport);
      if (events.get(eventId)?.deletedAt) await events.restore(eventId);
    }

    const labs = col(COL.labs);
    const rows = [];
    labsIn.forEach((l, i) => {
      const name = txt(l?.name, 200);
      if (!name) return;
      const v = typeof l.value === 'number' ? { value: numOrNull(l.value), valueText: txt(l.valueText, 200) } : parseLabValue(l.value);
      rows.push(labFrom({
        id: `doc-${docId}-${i}`, date: dayOf(l.date) ?? date, name, value: v.value, valueText: v.valueText ?? txt(l.valueText, 200),
        unit: txt(l.unit, 40), lo: numOrNull(l.lo), hi: numOrNull(l.hi), refText: txt(l.refText, 120), flag: txt(l.flag, 20),
        lab: facility, docId, eventId, note: null, source: { type: 'dokument', ref: docId },
      }));
    });
    const keep = new Set(rows.map(r => r.id));
    for (const r of labs.list(x => x.docId === docId && !keep.has(x.id))) await labs.del(r.id);
    await putLive(COL.labs, rows);

    // Zpráva starší než měsíc nepopisuje, co berete dnes: léky z ní zůstanou jen u události (nouzová karta, list K lékaři).
    let added = 0;
    if (date >= addDays(t, -REPORT_MEDS_DAYS)) {
      const have = new Set(col(COL.meds).list(m => isActive(m, t)).map(m => normText(m.name)));
      for (const m of meds) {
        const key = normText(m.name);
        if (have.has(key)) continue;
        if (await addReportMed(docId, m, date)) added++;
        have.add(key);
      }
    }
    try { await ctx.api.dokumenty?.link?.(docId, { col: COL.events, id: eventId }); } catch (e) { ctx.log(`zdravi: propojení dokumentu ${e?.code ?? e?.name ?? 'ERR'}`); }
    scheduleSync();
    return { eventId, labs: rows.length, meds: added, followUp: !!follow?.date };
  }

  /** Převzetí léku zapsaného u události (ze zprávy) do užívaných: rozhodne uživatel, ne import. */
  /**
   * Připojí k události dokument z Dokumentů (zpráva, výsledky, recept): docIds u události a zpětný odkaz v dokumentu
   * přes dokumenty.link. Dokument musí existovat a nesmí být v koši; stejný dokument se nepřipojí dvakrát.
   */
  const LINK_DOC = { type: 'object', additionalProperties: false, required: ['docId'], properties: { docId: { type: 'string', pattern: '^[a-f0-9]{32}$' } } };
  ctx.route('POST', '/api/zdravi/udalosti/:id/dokumenty', async req => {
    check(LINK_DOC, req.body);
    live(COL.events, req.params.id);
    const docs = optionalCol('documents');
    if (!docs) throw new HttpError(409, 'Aplikace Dokumenty tu není, dokument nejde připojit.', { code: 'NO_DOCUMENTS' });
    const doc = docs.get(req.body.docId);
    if (!doc || doc.deletedAt) throw new HttpError(422, 'Dokument nebyl nalezen.', { code: 'NOT_FOUND', field: 'docId' });
    // Seznam se zapisuje celý, proto s verzí: souběžné připojení (druhá karta, API) by jinak přepsalo dřívější dokument,
    // a ten by měl zpětný odkaz na událost, aniž by u ní byl. Při konfliktu se seznam načte znovu.
    for (let attempt = 1; ; attempt++) {
      const ev = live(COL.events, req.params.id);
      const ids = list(ev.docIds);
      if (!ids.includes(doc.id) && ids.length >= 30) throw new HttpError(422, 'K události jde připojit nejvýš 30 dokumentů.', { code: 'TOO_MANY', field: 'docId' });
      let rec = ev;
      if (!ids.includes(doc.id)) {
        try { rec = await col(COL.events).patch(ev.id, { docIds: [...ids, doc.id] }, { rev: ev.rev }); } catch (e) {
          if (e instanceof ConflictError && attempt < 5) continue;
          throw e;
        }
      }
      try { await ctx.api.dokumenty?.link?.(doc.id, { col: COL.events, id: ev.id }); } catch (e) { ctx.log(`zdravi: propojení dokumentu ${e?.code ?? e?.name ?? 'ERR'}`); }
      return rec;
    }
  }, P);

  ctx.route('POST', '/api/zdravi/udalosti/:id/prevzit-lek', async req => {
    check(S.takeMedInput, req.body);
    const ev = live(COL.events, req.params.id);
    const m = list(ev.meds).find(x => normText(x.name) === normText(req.body.name));
    if (!m?.name) throw new HttpError(404, 'Takový lék u události není.', { code: 'NOT_FOUND', field: 'name' });
    const t = today();
    if (col(COL.meds).list(x => isActive(x, t)).some(x => normText(x.name) === normText(m.name))) throw new HttpError(409, 'Tento lék už mezi užívanými je.', { code: 'EXISTS' });
    const docId = ev.source?.type === 'dokument' && ev.source.ref ? ev.source.ref : null;
    const id = `${docId ? `docm-${docId}` : `evm-${ev.id}`}-${sha256hex(normText(m.name)).slice(0, 10)}`;
    const old = col(COL.meds).get(id);
    const rec = { id, name: m.name, dose: m.dose ?? null, schedule: m.schedule ? { rano: null, poledne: null, vecer: null, noc: null, everyDays: null, text: m.schedule } : null, since: ev.date, until: null, history: old?.history ?? [], source: docId ? { type: 'dokument', ref: docId } : { type: 'udalost', ref: ev.id } };
    await col(COL.meds).put(rec);
    if (old?.deletedAt) await col(COL.meds).restore(id);
    scheduleSync();
    const saved = col(COL.meds).get(id);
    return { ...saved, stockState: stockState(saved, t), scheduleText: scheduleText(saved.schedule), active: isActive(saved, t) };
  }, P);

  /* ---------- výsledky ---------- */

  const analyteOf = r => (r.code ? labIndex.byCode(r.code) : null);

  function convertRow(r) {
    const a = analyteOf(r);
    const value = a ? toCanonical(a, r.value, r.unit) : null;
    const lo = a ? toCanonical(a, r.lo, r.unit) : null;
    const hi = a ? toCanonical(a, r.hi, r.unit) : null;
    return { value, lo, hi, unit: value !== null ? a.unit : null };
  }

  function labGroups() {
    const groups = new Map();
    for (const r of col(COL.labs).list()) {
      const k = seriesKey(r);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    return groups;
  }

  /**
   * Řada pro graf jen z hodnot ve stejné jednotce: převedené do základní jednotky analytu, jinak nejpočetnější skupina
   * podle původní jednotky. Seznam (trend) i detail tak kreslí stejnou řadu. Řádky musí být seřazené podle data.
   */
  function chartSeries(rows, a) {
    const byUnit = new Map();
    for (const r of rows) {
      const c = convertRow(r);
      const v = c.value ?? r.value;
      if (v === null || v === undefined) continue;
      const u = c.value !== null ? `=${a.unit}` : unitKey(r.unit) || '-';
      if (!byUnit.has(u)) byUnit.set(u, []);
      byUnit.get(u).push({ r, c, v });
    }
    return a && byUnit.has(`=${a.unit}`) ? byUnit.get(`=${a.unit}`) : [...byUnit.values()].sort((x, y) => y.length - x.length)[0] ?? [];
  }

  ctx.route('GET', '/api/zdravi/vysledky', async () => {
    const out = [];
    for (const [key, rows] of labGroups()) {
      rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const last = rows.at(-1);
      const a = analyteOf(last);
      const spark = chartSeries(rows, a).map(x => x.v).slice(-12);
      out.push({
        key, code: last.code ?? null, name: a?.name ?? last.name, panel: a?.panel ?? null, count: rows.length,
        last: { id: last.id, date: last.date, value: last.value, valueText: last.valueText ?? null, unit: last.unit ?? null, lo: last.lo, hi: last.hi, refText: last.refText ?? null, flag: last.flag ?? null, out: outOfRange(last) },
        outCount: rows.filter(r => outOfRange(r)).length, spark,
      });
    }
    return { items: out.sort((x, y) => (x.last.date < y.last.date ? 1 : x.last.date > y.last.date ? -1 : x.name.localeCompare(y.name, 'cs'))) };
  }, P);

  ctx.route('GET', '/api/zdravi/vysledky/:key', async req => {
    const rows = labGroups().get(req.params.key);
    if (!rows) throw missing();
    rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const a = analyteOf(rows.at(-1));
    const p = profile();
    const conv = rows.map(r => ({ r, c: convertRow(r) }));
    const main = chartSeries(rows, a);
    const canonical = !!main.length && main[0].c.value !== null;
    const pick = x => (canonical ? x.c : x.r);
    const withRef = [...main].reverse().find(x => pick(x).lo !== null || pick(x).hi !== null);
    let ref = withRef ? { lo: pick(withRef).lo, hi: pick(withRef).hi, kind: 'zprava', date: withRef.r.date } : null;
    if (!ref && a && canonical) {
      const o = orientRef(a, { sex: p.sex ?? null, age: p.birthDate ? ageAt(p.birthDate, rows.at(-1).date) : null });
      if (o) ref = { lo: o.lo, hi: o.hi, kind: 'orientacni', source: o.source };
    }
    const unit = canonical ? a.unit : main[0]?.r.unit ?? null;
    const used = main.length;
    const withValue = conv.filter(x => x.r.value !== null && x.r.value !== undefined).length;
    return {
      key: req.params.key,
      analyte: a ? { code: a.code, name: a.name, panel: a.panel ?? null, unit: a.unit, decimals: a.decimals ?? null, note: a.note ?? null, loinc: a.loinc ?? null } : null,
      name: a?.name ?? rows.at(-1).name,
      rows: conv.map(({ r, c }) => ({ ...r, out: outOfRange(r), converted: c.value !== null && unitKey(r.unit) !== unitKey(a?.unit) ? c : null, implausible: a ? implausible(a, r.value, r.unit) : false })).reverse(),
      chart: { unit, points: main.map(x => [x.r.date, pick(x).value]), ref, excluded: withValue - used, converted: canonical && main.some(x => unitKey(x.r.unit) !== unitKey(a.unit)) },
      loincNotice: data.analyteMeta?.loincNotice ?? null,
    };
  }, P);

  ctx.route('GET', '/api/zdravi/analyty', async () => ({
    items: data.analytes.map(a => ({ code: a.code, name: a.name, panel: a.panel ?? null, unit: a.unit, units: [...new Set([a.unit, ...(a.unitAliases ?? []), ...(a.conversions ?? []).map(c => c.from)])] })),
  }), P);

  /* ---------- prevence a očkování ---------- */

  function careDone() {
    const done = new Map();
    for (const e of col(COL.events).list()) {
      for (const p of e.procedures ?? []) {
        if (!p.code || (p.count ?? 1) <= 0) continue;
        if (!done.has(p.code)) done.set(p.code, []);
        done.get(p.code).push({ date: e.date });
      }
    }
    return done;
  }

  function lastPsa() {
    const a = labIndex.byCode('PSA');
    const rows = col(COL.labs).list(r => r.code === 'PSA').sort((x, y) => (x.date < y.date ? 1 : -1));
    for (const r of rows) {
      const v = toCanonical(a, r.value, r.unit);
      if (v !== null) return { date: r.date, value: v };
    }
    return null;
  }

  function plans() {
    const t = today();
    const p = profile();
    const records = new Map(col(COL.prev).list().map(r => [r.code, r]));
    const prevention = preventionPlan({ items: prevItems, today: t, profile: p, records, done: careDone(), psa: lastPsa() });
    const vaccines = vaccinationPlan({ items: data.vaccines, today: t, profile: p, doses: col(COL.vacc).list() });
    return { prevention, vaccines };
  }

  ctx.route('GET', '/api/zdravi/prevence', async () => {
    const t = today();
    const p = profile();
    const { prevention, vaccines } = plans();
    const version = data.preventionMeta?.version ?? null;
    return {
      today: t, rulesVersion: version, stale: !!version && addDays(version, 365) < t,
      needsProfile: !p.birthDate || !p.sex, items: prevention, vaccines,
      sources: { ...(data.preventionMeta?.sources ?? {}), ...(data.vaccineMeta?.sources ?? {}) },
    };
  }, P);

  ctx.route('PUT', '/api/zdravi/prevence/:code', async req => {
    const code = req.params.code;
    if (!prevCodes.has(code)) throw missing();
    check(S.preventionInput, req.body);
    const old = col(COL.prev).get(code);
    const next = { ...(old ? fieldsOf(old) : {}), ...req.body, code };
    if (next.lastDone && next.lastDone > today()) throw new HttpError(422, 'Datum provedení nesmí být v budoucnosti.', { code: 'INVALID', field: 'lastDone' });
    if (req.body.lastDone) next.never = false;
    if (req.body.never) next.lastDone = null;
    const saved = await col(COL.prev).put({ id: code, ...next });
    scheduleSync();
    return saved;
  }, P);

  /* ---------- časová osa ---------- */

  function timeline() {
    const t = today();
    const items = [];
    const events = col(COL.events).list();
    const linkedDocs = new Set(events.flatMap(e => e.docIds ?? []));
    for (const e of events) {
      items.push({ id: `e-${e.id}`, date: e.date, kind: 'udalost', type: e.type, title: e.title, sub: join(e.specialty, e.doctor, e.facility), ref: { col: COL.events, id: e.id }, source: e.source?.type ?? null, docIds: e.docIds ?? [] });
    }
    const byVisit = new Map();
    for (const r of col(COL.labs).list()) {
      const k = `${r.date}|${r.docId ?? r.lab ?? ''}`;
      if (!byVisit.has(k)) byVisit.set(k, []);
      byVisit.get(k).push(r);
    }
    for (const [k, rows] of byVisit) {
      const out = rows.filter(r => outOfRange(r)).length;
      const names = rows.map(r => r.name);
      items.push({
        id: `l-${sha256hex(k).slice(0, 16)}`, date: rows[0].date, kind: 'nalez', type: null,
        title: rows.length === 1 ? `Výsledek: ${rows[0].name}` : `Výsledky (${rows.length})`,
        sub: join(rows[0].lab, `${names.slice(0, 4).join(', ')}${names.length > 4 ? ' …' : ''}`, out ? `mimo mez: ${out}` : null),
        ref: { col: COL.labs, id: rows[0].id }, key: seriesKey(rows[0]), docIds: rows[0].docId ? [rows[0].docId] : [],
      });
    }
    for (const v of col(COL.vacc).list()) {
      items.push({ id: `v-${v.id}`, date: v.date, kind: 'ockovani', type: null, title: `Očkování: ${v.disease}`, sub: join(v.product, v.booster ? 'přeočkování' : v.doseNo ? `${v.doseNo}. dávka` : null, v.place), ref: { col: COL.vacc, id: v.id } });
    }
    for (const m of col(COL.meds).list()) {
      if (m.since) items.push({ id: `ms-${m.id}`, date: m.since, kind: 'lek', type: 'zacatek', title: `Začátek užívání: ${m.name}`, sub: join(m.dose, scheduleText(m.schedule)), ref: { col: COL.meds, id: m.id } });
      if (m.until && m.until <= t) items.push({ id: `mu-${m.id}`, date: m.until, kind: 'lek', type: 'konec', title: `Konec užívání: ${m.name}`, sub: m.reason ?? null, ref: { col: COL.meds, id: m.id } });
      (m.history ?? []).forEach((h, i) => {
        if (h.date) items.push({ id: `mh-${m.id}-${i}`, date: h.date, kind: 'lek', type: 'zmena', title: `Změna dávky: ${m.name}`, sub: join(h.dose ? `dříve ${h.dose}` : null, scheduleText(h.schedule)), ref: { col: COL.meds, id: m.id } });
      });
    }
    let documents = 0;
    try {
      for (const d of optionalCol('documents')?.list(x => x.kind === 'zdravotni' && x.state !== 'navrh') ?? []) {
        if (linkedDocs.has(d.id)) continue;
        const date = dayOf(d.date) ?? localDay(d.createdAt);
        if (!date) continue;
        documents++;
        items.push({ id: `d-${d.id}`, date, kind: 'dokument', type: null, title: d.title || 'Zdravotní dokument', sub: d.issuer ?? null, ref: { col: 'documents', id: d.id } });
      }
    } catch (e) { if (!(e instanceof LockedError)) ctx.log(`zdravi: osa dokumenty ${e?.code ?? e?.name ?? 'ERR'}`); }
    items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? -1 : 1));
    return { items: items.slice(0, 5000), total: items.length, documents: !!optionalCol('documents') };
  }

  /**
   * Zdravotní zprávy v Dokumentech, které ještě nikdo nepotvrdil (stav návrh): s návrhem AI, nebo čekající na AI počítač či bez něj.
   * Na časovou osu se dostanou až potvrzením (zdravi.applyReport); Zdraví je proto ukazuje zvlášť, s cestou ke kontrole.
   */
  function pendingReports() {
    try {
      // dokument připojený k události už k ní patří (uživatel ho zapsal sám), kontrolu nepotřebuje
      const linked = new Set(col(COL.events).list().flatMap(e => list(e.docIds)));
      return (optionalCol('documents')?.list(d => d.state === 'navrh' && d.source?.type !== 'vydaje' && !linked.has(d.id) && (d.kind === 'zdravotni' || d.ai?.data?.kind === 'zdravotni')) ?? [])
        .sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1)).slice(0, 20)
        .map(d => ({ id: d.id, title: d.ai?.data?.title || d.title, date: dayOf(d.date) ?? localDay(d.createdAt), ai: d.ai?.status ?? null, proposal: d.ai?.status === 'hotovo' && isObj(d.ai?.data) }));
    } catch (e) {
      if (!(e instanceof LockedError)) ctx.log(`zdravi: zprávy ke kontrole ${e?.code ?? e?.name ?? 'ERR'}`);
      return [];
    }
  }

  ctx.route('GET', '/api/zdravi/osa', async () => ({ ...timeline(), reports: pendingReports() }), P);

  /* ---------- import péče ---------- */

  /**
   * Klíče řádků zapsaných dřívějšími importy. Počítají se i záznamy v koši: co jste smazali, se znovu nenabídne
   * (`trashed` = klíče jen ze smazaných záznamů, pro vysvětlení v návrhu).
   */
  function knownKeys() {
    const live = new Set(), gone = new Set();
    for (const name of [COL.events, COL.vacc, COL.labs]) {
      for (const r of col(name).list()) for (const k of r.source?.keys ?? []) live.add(k);
      for (const r of col(name).list({ deleted: true })) for (const k of r.source?.keys ?? []) gone.add(k);
    }
    const trashed = new Set([...gone].filter(k => !live.has(k)));
    return { all: new Set([...live, ...gone]), trashed };
  }

  const procKey = p => (p.code ? `c:${p.code}` : `n:${normText(p.name ?? '')}`);
  const round2 = v => Math.round(v * 100) / 100;

  /**
   * Výkony události po přidání nových řádků z importu: k dřívějším výkonům se přičtou jen řádky s neznámým klíčem
   * (storno ubere), výkony s nulovým počtem zmizí a částka se sečte z výsledných výkonů.
   */
  function mergeProcedures(oldProcs, groupProcs, known) {
    const map = new Map();
    for (const p of oldProcs) {
      const k = procKey(p);
      const cur = map.get(k) ?? { code: p.code ?? null, name: p.name ?? null, count: 0, amount: null };
      cur.count += p.count ?? 1;
      if (p.amount !== null && p.amount !== undefined) cur.amount = round2((cur.amount ?? 0) + p.amount);
      map.set(k, cur);
    }
    const fresh = [];
    for (const p of groupProcs) {
      // návrh bez řádků (starší tvar) se bere celý
      const parts = Array.isArray(p.parts) ? p.parts.filter(x => !known.has(x.key)) : [{ key: null, count: p.count ?? 1, amount: p.amount ?? null }];
      if (!parts.length) continue;
      const k = procKey(p);
      const cur = map.get(k) ?? { code: p.code ?? null, name: p.name ?? null, count: 0, amount: null };
      cur.name ??= p.name ?? null;
      for (const x of parts) {
        cur.count += x.count;
        if (x.amount !== null && x.amount !== undefined) cur.amount = round2((cur.amount ?? 0) + x.amount);
        if (x.key) fresh.push(x.key);
      }
      map.set(k, cur);
    }
    const procedures = [...map.values()].filter(p => p.count > 0).map(p => ({ ...p, count: round2(p.count) })).slice(0, 300);
    const amounts = procedures.filter(p => p.amount !== null);
    return { procedures, amount: amounts.length ? round2(amounts.reduce((sum, p) => sum + p.amount, 0)) : null, fresh };
  }

  /**
   * Import péče čte jen soubor nahraný do soukromé části (POST /api/blobs?comp=private). Po návrhu (i po chybě, která
   * nový pokus se stejným souborem nedovolí) se soubor uvolní přes ctx.releaseBlob: jádro ho smaže, jen když na něj
   * neodkazuje žádný záznam (soubor z Dokumentů tak zůstane). Bez releaseBlob ho smaže až úklid souborů bez odkazu.
   */
  ctx.route('POST', '/api/zdravi/import', async req => {
    check(S.importInput, req.body);
    const { blobId, insurer = null, fileName = null, mapping = null } = req.body;
    let info;
    try { info = await ctx.vault.blobInfo(blobId); } catch (e) {
      if (e instanceof LockedError) throw e;
      throw new HttpError(404, 'Nahraný soubor jsem nenašel. Nahrajte ho prosím znovu.', { code: 'NOT_FOUND', field: 'blobId' });
    }
    if (info.comp !== 'private') throw new HttpError(422, 'Soubor pro import péče musí být nahraný do soukromé části. Nahrajte ho prosím znovu.', { code: 'INVALID', field: 'blobId' });
    let keep = false;
    try {
      return await importCare({ blobId, insurer, fileName, mapping });
    } catch (e) {
      // s ručním přiřazením sloupců se pošle stejný soubor znovu
      keep = e?.code === 'MAPPING' || e instanceof LockedError;
      throw e;
    } finally {
      if (!keep) await Promise.resolve(ctx.releaseBlob?.(blobId)).catch(e => ctx.log(`zdravi: uvolnění souboru importu ${e?.code ?? e?.name ?? 'ERR'}`));
    }
  }, { ...P, limit: 64 * 1024 });

  async function importCare({ blobId, insurer, fileName, mapping }) {
    let buf;
    try { buf = await ctx.vault.readBlob(blobId); } catch (e) {
      if (e instanceof LockedError) throw e;
      throw new HttpError(404, 'Nahraný soubor jsem nenašel. Nahrajte ho prosím znovu.', { code: 'NOT_FOUND', field: 'blobId' });
    }
    if (buf.length > IMPORT_LIMIT) throw new HttpError(413, 'Soubor je pro import příliš velký (nejvýš 20 MB).', { code: 'TOO_LARGE' });
    const head = buf.subarray(0, 8).toString('latin1');
    if (head.startsWith('%PDF')) throw new HttpError(422, 'PDF přehled nahrajte do Dokumentů. Přečte ho AI počítač a péči navrhne k potvrzení.', { code: 'PDF' });
    if (head.startsWith('PK')) throw new HttpError(422, 'Archiv ZIP nejdřív rozbalte a nahrajte soubor CSV nebo JSON, který je uvnitř.', { code: 'ZIP' });
    const text = decodeText(buf);
    const { all: known, trashed } = knownKeys();
    let result;
    if (/^\s*[{[]/.test(text)) {
      let json;
      try { json = JSON.parse(text); } catch { throw new HttpError(422, 'Soubor JSON nejde přečíst.', { code: 'FORMAT' }); }
      result = careFromFhir(json, { known });
    } else {
      const rows = parseCsv(text, detectDelimiter(text));
      result = careFromTable(rows, { mapping, known, preventionCodes: vykonToPrevention });
    }
    if (!result.groups.length) throw new HttpError(422, 'V souboru jsem nenašel žádnou péči k zapsání.', { code: 'NOTHING' });
    // Původní soubor (jméno a číslo pojištěnce) se k návrhu nepřipojuje; uvolní ho trasa (ctx.releaseBlob).
    // Jméno souboru se neukládá: soubory od pojišťoven ho mívají se jménem nebo číslem pojištěnce (`fileName` z požadavku
    // se přijme, ale zahodí). Hlavička se uloží, jen když ji import rozpoznal sám: při ručním přiřazení může být
    // „hlavička“ ve skutečnosti řádek dat se jménem a číslem pojištěnce.
    void fileName;
    const columns = mapping ? [] : result.columns.map(c => cleanText(c).slice(0, 300));
    return col(COL.imports).put({
      at: nowIso(), insurer: txt(insurer, 80), fileName: null, blobId: null, format: result.format,
      columns: birthNumberIn(columns) ? [] : columns, mapping: result.mapping, rows: result.rows, skipped: result.skipped,
      groups: result.groups.map(g => ({
        ...g, title: txt(g.title, 300), provider: txt(g.provider, 300), specialty: txt(g.specialty, 300),
        trashed: !!g.already && g.keys.every(k => trashed.has(k)),
      })),
      state: 'navrh', confirmedAt: null, created: null,
    });
  }


  ctx.route('GET', '/api/zdravi/import', async () => ({
    items: col(COL.imports).list().sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 30)
      .map(({ groups, ...r }) => ({ ...r, groups: groups?.length ?? 0, pending: (groups ?? []).filter(g => !g.already).length })),
  }), P);

  ctx.route('GET', '/api/zdravi/import/:id', async req => live(COL.imports, req.params.id), P);

  ctx.route('POST', '/api/zdravi/import/:id/potvrdit', async req => {
    check(S.confirmInput, req.body);
    const imp = live(COL.imports, req.params.id);
    if (imp.state !== 'navrh') throw new HttpError(409, 'Tento import je už vyřízený.', { code: 'DONE' });
    const chosen = new Set(req.body.groups);
    const { all: known } = knownKeys();
    const events = [], vaccines = [], labs = [], cancel = [];
    const src = keys => ({ type: imp.format === 'fhir' ? 'ezkarta' : 'pojistovna', ref: imp.id, keys: [...new Set(keys)].slice(-5000) });
    for (const g of imp.groups) {
      if (!chosen.has(g.id)) continue;
      const keys = g.keys.filter(k => !known.has(k));
      if (!keys.length) continue;
      if (g.kind === 'udalost') {
        const id = `imp-${g.id}`;
        const old = col(COL.events).get(id);
        const m = mergeProcedures(old?.procedures ?? [], g.procedures ?? [], known);
        const rec = {
          id, date: g.date, endDate: old?.endDate ?? null, type: old?.type ?? g.type ?? 'navsteva', title: old?.title ?? (g.title || 'Vykázaná péče'), doctor: old?.doctor ?? null,
          facility: old?.facility ?? g.provider ?? null, specialty: old?.specialty ?? g.specialty ?? null,
          diagnoses: old?.diagnoses ?? [], meds: old?.meds ?? [], text: old?.text ?? null, followUp: old?.followUp ?? null,
          procedures: m.procedures, amount: m.amount, docIds: old?.docIds ?? [], source: src([...(old?.source?.keys ?? []), ...keys]),
        };
        // návštěva z FHIR výkony nemá; zrušená je jen ta, které storno vzalo všechny výkony
        if (m.procedures.length || !(g.procedures ?? []).length) { events.push(rec); continue; }
        // Storno zrušilo všechny vykázané výkony: návštěva bez vlastního obsahu jde do koše, jinak zůstane bez výkonů.
        if (!old) continue;
        cancel.push({ rec, trash: !old.deletedAt && !rec.text && !rec.diagnoses.length && !rec.docIds.length && !rec.meds.length, live: !old.deletedAt });
      } else if (g.kind === 'ockovani') {
        const product = g.product || 'Neuvedená vakcína';
        const disease = g.disease || product;
        vaccines.push({ id: `imp-${g.id}`, date: g.date, code: vaccineFamily(data.vaccines, { product, disease }), disease: disease.slice(0, 120), product: product.slice(0, 120), batch: g.batch ?? null, doseNo: g.doseNo ?? null, booster: false, place: null, by: null, note: null, source: src(keys) });
      } else if (g.kind === 'nalez') {
        labs.push(labFrom({ id: `imp-${g.id}`, date: g.date, name: g.name, value: g.value ?? null, valueText: g.valueText ?? null, unit: g.unit ?? null, lo: g.lo ?? null, hi: g.hi ?? null, refText: g.refText ?? null, flag: g.flag ?? null, lab: null, docId: null, eventId: null, note: null, source: src(keys) }));
      }
    }
    await putLive(COL.events, events);
    await putLive(COL.vacc, vaccines);
    await putLive(COL.labs, labs);
    // zrušené návštěvy: klíče storna se zapíšou (oprava se nenabídne znovu), návštěva v koši v koši zůstane
    if (cancel.length) await col(COL.events).putMany(cancel.map(c => c.rec));
    for (const c of cancel) if (c.trash) await col(COL.events).del(c.rec.id);
    const created = { events: events.length, vaccinations: vaccines.length, labs: labs.length, cancelled: cancel.filter(c => c.live).length };
    await col(COL.imports).put({ ...fieldsOf(imp), id: imp.id, state: 'potvrzeno', confirmedAt: nowIso(), groups: [], blobId: null, created }, { rev: imp.rev });
    scheduleSync();
    return created;
  }, P);

  ctx.route('POST', '/api/zdravi/import/:id/zahodit', async req => {
    const imp = live(COL.imports, req.params.id);
    if (imp.state !== 'navrh') throw new HttpError(409, 'Tento import je už vyřízený.', { code: 'DONE' });
    await col(COL.imports).put({ ...fieldsOf(imp), id: imp.id, state: 'zahozeno', groups: [], blobId: null }, { rev: imp.rev });
    return { ok: true };
  }, P);

  /* ---------- přehled ---------- */

  function attention() {
    const t = today();
    const meds = [];
    for (const m of col(COL.meds).list(x => isActive(x, t))) {
      const s = stockState(m, t);
      if (s && s.daysLeft <= MED_SOON_DAYS) meds.push({ m, s });
    }
    const cabinet = col(COL.cabinet).list();
    const expired = cabinet.filter(c => c.expires && c.expires < t);
    const soon = cabinet.filter(c => c.expires && c.expires >= t && c.expires <= addDays(t, 30));
    const imports = col(COL.imports).list(r => r.state === 'navrh');
    const preps = col(COL.preps).list(p => !p.done && p.date && (p.date === t || p.date === addDays(t, 1)));
    return { t, meds, expired, soon, imports, preps };
  }

  ctx.route('GET', '/api/zdravi/prehled', async () => {
    const a = attention();
    const p = profile();
    const { prevention, vaccines } = plans();
    const top = prevention.filter(i => !i.mergeWith);
    const count = (arr, st) => arr.filter(i => i.status === st).length;
    const latest = latestLabs(col(COL.labs).list(), null);
    const diaryLast = col(COL.diary).list().sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : (x.at ?? '') < (y.at ?? '') ? 1 : -1))[0] ?? null;
    const missingProfile = [!p.birthDate && 'datum narození', !p.sex && 'pohlaví', !p.allergiesNone && !list(p.allergies).length && 'alergie', !p.contacts?.length && 'kontakt pro případ nouze'].filter(Boolean);
    return {
      today: a.t,
      profile: { exists: !!p.rev, age: p.birthDate ? ageAt(p.birthDate, a.t) : null, missing: missingProfile, reviewedAt: p.reviewedAt ?? null },
      meds: { active: col(COL.meds).list(m => isActive(m, a.t)).length, low: a.meds.map(({ m, s }) => ({ id: m.id, name: m.name, daysLeft: s.daysLeft, runOut: s.runOut })) },
      cabinet: { total: col(COL.cabinet).count(), expired: a.expired.length, soon: a.soon.length },
      labs: { series: latest.length, out: latest.filter(r => r.out).length, last: latest.map(r => r.date).sort().at(-1) ?? null },
      // včetně očkování: je na stejné stránce a přehled nesmí psát „nic k vyřízení“, když se blíží přeočkování
      prevention: { poTerminu: count([...top, ...vaccines], 'po-terminu'), bliziSe: count([...top, ...vaccines], 'blizi-se'), nevim: count(top, 'nevim'), potvrdit: count(top, 'potvrdit'), vaccinesDue: vaccines.filter(v => v.status === 'po-terminu' || v.status === 'blizi-se').length,
        next: top.filter(i => ACTIVE_STATES.has(i.status) && i.dueFrom).sort((x, y) => (x.dueFrom < y.dueFrom ? -1 : 1)).slice(0, 3).map(i => ({ code: i.code, name: i.name, status: i.status, dueFrom: i.dueFrom })) },
      diary: { last: diaryLast ? { date: diaryLast.date, id: diaryLast.id } : null, count: col(COL.diary).count() },
      events: { count: col(COL.events).count(), recent: col(COL.events).list().sort((x, y) => (x.date < y.date ? 1 : -1)).slice(0, 5).map(e => ({ id: e.id, date: e.date, type: e.type, title: e.title, sub: join(e.specialty, e.facility) })) },
      imports: a.imports.map(r => ({ id: r.id, at: r.at, pending: r.groups.filter(g => !g.already).length })),
      preps: a.preps.map(r => ({ id: r.id, date: r.date, doctor: r.doctor ?? null, specialty: r.specialty ?? null })),
      reports: pendingReports(),
      services: { ai: aiOn(), aiModule: !!ctx.api.ai, terminy: typeof ctx.api.terminy?.upsert === 'function', dokumenty: !!optionalCol('documents') },
      settings: { terminy: deadlinesOn() },
    };
  }, P);

  ctx.route('GET', '/api/zdravi/pocet', async () => {
    const a = attention();
    const n = a.meds.length + a.imports.length + (a.expired.length ? 1 : 0);
    return { n: n || null };
  }, P);

  ctx.route('GET', '/api/zdravi/karta', async () => {
    const t = today();
    const p = profile();
    return {
      profile: profileOut(p),
      meds: col(COL.meds).list(m => isActive(m, t)).map(m => ({ name: m.name, dose: m.dose ?? null, schedule: scheduleText(m.schedule) })),
      today: t,
    };
  }, P);

  /* ---------- Dnes ---------- */

  ctx.today(() => {
    const a = attention();
    const items = [];
    for (const { m, s } of a.meds) {
      items.push({
        id: `zdravi-lek-${m.id}`, kind: 'lek', title: `Dochází lék ${m.name}`,
        sub: s.daysLeft === 0 ? 'Zásoba je podle výpočtu spotřebovaná · objednejte recept' : `Zásoba na ${pl(s.daysLeft, 'den', 'dny', 'dní')}, do ${czDate(s.runOut)} · objednejte recept`,
        date: s.runOut, urgency: s.daysLeft <= 2 ? 3 : 2, link: `#/zdravi/leky/${m.id}`, action: { label: 'Doplnit zásobu', href: `#/zdravi/leky/${m.id}` },
      });
    }
    if (a.expired.length) items.push({ id: 'zdravi-lekarnicka', kind: 'zdravi', title: 'V domácí lékárničce jsou prošlé léky', sub: `${pl(a.expired.length, 'položka', 'položky', 'položek')} po datu použitelnosti`, urgency: 1, link: '#/zdravi/leky/lekarnicka' });
    for (const r of a.imports) {
      const n = r.groups.filter(g => !g.already).length;
      items.push({ id: `zdravi-import-${r.id}`, kind: 'navrh', title: 'Import péče čeká na potvrzení', sub: `${pl(n, 'záznam', 'záznamy', 'záznamů')} ke kontrole`, at: r.at, urgency: 1, link: `#/zdravi/osa/import-${r.id}` });
    }
    for (const r of a.preps) {
      items.push({ id: `zdravi-k-lekari-${r.id}`, kind: 'zdravi', title: r.date === a.t ? 'Dnes k lékaři' : 'Zítra k lékaři', sub: join(r.doctor ?? r.specialty, 'podklady k vytištění'), date: r.date, urgency: 2, link: `#/zdravi/k-lekari/${r.id}` });
    }
    return items;
  });

  /* ---------- hledání ---------- */

  const clean = s => (s === null || s === undefined ? '' : cleanText(String(s)));
  ctx.searchable(COL.events, r => ({ title: clean(r.title), text: clean([r.doctor, r.facility, r.specialty, ...(r.diagnoses ?? []).map(d => `${d.code ?? ''} ${d.name ?? ''}`), r.text].filter(Boolean).join('\n')), date: r.date, kind: 'zdravi', link: `#/zdravi/osa/${r.id}` }));
  ctx.searchable(COL.meds, r => ({ title: clean(r.name), text: clean([r.substance, r.dose, scheduleText(r.schedule), r.reason, r.note].filter(Boolean).join('\n')), date: r.since ?? null, kind: 'zdravi', link: `#/zdravi/leky/${r.id}` }));
  ctx.searchable(COL.cabinet, r => ({ title: clean(r.name), text: clean([r.place, r.note].filter(Boolean).join('\n')), date: null, kind: 'zdravi', link: '#/zdravi/leky/lekarnicka' }));
  ctx.searchable(COL.labs, r => ({ title: clean(`${r.name} ${typeof r.value === 'number' ? decimal(r.value) : r.valueText ?? ''} ${r.unit ?? ''}`.trim()), text: clean([r.lab, r.refText, r.note].filter(Boolean).join('\n')), date: r.date, kind: 'zdravi', link: `#/zdravi/vysledky/${encodeURIComponent(seriesKey(r))}` }));
  ctx.searchable(COL.vacc, r => ({ title: clean(`Očkování: ${r.disease}`), text: clean([r.product, r.batch, r.place, r.note].filter(Boolean).join('\n')), date: r.date, kind: 'zdravi', link: '#/zdravi/prevence/ockovani' }));
  ctx.searchable(COL.diary, r => ({ title: clean(`Deník ${czDate(r.date)}`), text: clean([...(r.symptoms ?? []).map(s => s.name), ...(r.tags ?? []), r.note].filter(Boolean).join('\n')), date: r.date, kind: 'zdravi', link: `#/zdravi/denik/${r.id}` }));
  ctx.searchable(COL.preps, r => ({ title: clean(`K lékaři: ${r.doctor ?? r.specialty ?? czDate(r.date ?? today())}`), text: clean([r.reason, ...(r.questions ?? []), r.note].filter(Boolean).join('\n')), date: r.date ?? null, kind: 'zdravi', link: `#/zdravi/k-lekari/${r.id}` }));

  /* ---------- termíny (hlídač v modulu úkoly) ---------- */

  const pushed = new Map();
  let syncTimer = null, syncing = null, again = false;

  function wanted() {
    const t = today();
    const want = new Map();
    const add = (sourceKey, title, date, leadDays, link, from) => { if (isDay(date)) want.set(sourceKey, { sourceKey, title, neutral: NEUTRAL, date, kind: 'zdravi', leadDays, link, ...(from ? { from } : {}) }); };
    // Prevence a očkování mají období: termín je jeho poslední den (stejně se počítá „po termínu“ na stránce Zdraví),
    // připomíná se od jeho začátku. Po konci nároku už prohlídku nejde využít.
    const addPeriod = (sourceKey, title, i, link) => {
      const end = i.eligibleTo && i.dueBy && i.eligibleTo < i.dueBy ? i.eligibleTo : i.dueBy;
      if (!end || end <= i.dueFrom) { add(sourceKey, title, i.dueFrom, [30, 7], link); return; }
      const span = diffDays(i.dueFrom, end);
      add(sourceKey, title, end, [...new Set([Math.min(span, 365), 30, 7])].filter(n => n <= span), link, i.dueFrom);
    };
    for (const m of col(COL.meds).list(x => isActive(x, t))) {
      const s = stockState(m, t);
      if (s && (!m.until || s.runOut <= m.until)) add(`lek:${m.id}`, 'Doplnit zásobu léku', s.runOut, [MED_SOON_DAYS, 2], '#/zdravi/leky');
    }
    const { prevention, vaccines } = plans();
    for (const i of prevention) if (!i.mergeWith && ACTIVE_STATES.has(i.status) && i.dueFrom && (i.auto || i.confirmed)) addPeriod(`prevence:${i.code}`, 'Preventivní prohlídka', i, '#/zdravi/prevence');
    for (const v of vaccines) if (v.tracked && ACTIVE_STATES.has(v.status) && v.dueFrom) addPeriod(`ockovani:${v.code}`, 'Očkování', v, '#/zdravi/prevence/ockovani');
    const exp = col(COL.cabinet).list(c => c.expires && c.expires >= t).map(c => c.expires).sort()[0];
    if (exp) add('lekarnicka', 'Zkontrolovat domácí lékárničku', exp, [14], '#/zdravi/leky/lekarnicka');
    for (const e of col(COL.events).list(x => x.followUp?.date && x.followUp.date >= t)) add(`kontrola:${e.id}`, 'Kontrola u lékaře', e.followUp.date, [14, 2], '#/zdravi/osa');
    return want;
  }

  /** Srovná termíny v hlídači s plánem. Bez modulu úkolů nebo s vypnutou volbou jen uklidí, co sem dřív poslal. */
  async function sync() {
    const t = ctx.api.terminy;
    if (typeof t?.upsert !== 'function') return { skipped: true };
    const want = deadlinesOn() ? wanted() : new Map();
    let upserts = 0, removed = 0;
    for (const [k, v] of want) {
      const sig = JSON.stringify(v);
      if (pushed.get(k) === sig) continue;
      try { await t.upsert(v); pushed.set(k, sig); upserts++; } catch (e) { ctx.log(`zdravi: termín ${e?.code ?? e?.name ?? 'ERR'}`); }
    }
    const ours = new Set([...pushed.keys()]);
    try { for (const d of optionalCol('deadlines')?.list() ?? []) if (typeof d.sourceKey === 'string' && OUR_KEYS.test(d.sourceKey)) ours.add(d.sourceKey); } catch (e) { if (!(e instanceof LockedError)) ctx.log(`zdravi: čtení termínů ${e?.code ?? e?.name ?? 'ERR'}`); }
    for (const k of ours) {
      if (want.has(k)) continue;
      try { await t.remove?.(k); pushed.delete(k); removed++; } catch (e) { ctx.log(`zdravi: odebrání termínu ${e?.code ?? e?.name ?? 'ERR'}`); }
    }
    return { upserts, removed };
  }

  /** Jedna synchronizace najednou; změny během ní spustí další po jejím konci. */
  function runSync() {
    if (syncing) { again = true; return syncing; }
    syncing = (async () => {
      try {
        do { again = false; await sync(); } while (again);
      } catch (e) { if (!(e instanceof LockedError)) ctx.log(`zdravi: synchronizace ${e?.code ?? e?.name ?? 'ERR'}`); } finally { syncing = null; }
    })();
    return syncing;
  }

  function scheduleSync(ms = 1500) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = null; runSync(); }, ms);
    syncTimer.unref?.();
  }

  // výsledky kvůli PSA (termín programu prostaty se počítá z posledního výsledku)
  for (const name of [COL.meds, COL.cabinet, COL.vacc, COL.prev, COL.events, COL.profile, COL.labs]) ctx.on(`change:${name}`, () => scheduleSync());
  ctx.on('change:settings', () => scheduleSync());
  ctx.on('open:private', () => scheduleSync(200));
  // Importy péče uložené dřív nesly jméno souboru a hlavičku z ručního přiřazení (obojí může nést jméno a číslo
  // pojištěnce): po otevření části se jednou vyčistí. Po opravě je `fileName` vždy null, takže je to bezpečně opakovatelné.
  // Jeden zápis s erase:true: starší verze záznamů se jménem a číslem pojištěnce se pak z deníku zhustí.
  ctx.on('open:private', () => Promise.resolve().then(async () => {
    const c = col(COL.imports);
    const old = c.list(x => x.fileName);
    if (old.length) await c.patchMany(old.map(r => ({ id: r.id, rev: r.rev, fields: { fileName: null, columns: [] } })), { erase: true });
  }).catch(e => { if (!(e instanceof LockedError)) ctx.log(`zdravi: úklid importů ${e?.code ?? e?.name ?? 'ERR'}`); }));
  ctx.on('close:private', () => { clearTimeout(syncTimer); syncTimer = null; });
  ctx.on('stop', () => { clearTimeout(syncTimer); syncTimer = null; });
  ctx.daily('zdravi.terminy', '05:40', () => runSync(), { comp: 'private' });

  /** Síla příznaku 0–10 (Poznámky, AI) → stupeň deníku 1 mírné, 2 střední, 3 silné; bez síly = střední. */
  const diarySeverity = v => {
    const n = Number(v);
    if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return 2;
    return n <= 3 ? 1 : n <= 6 ? 2 : 3;
  };

  /**
   * Zápis do deníku z jiného modulu (Poznámky po potvrzení uživatelem). Jen datum, poznámka a příznaky; nálada,
   * energie a bolest zůstanou prázdné. → {id}. Prázdný zápis odmítne (TypeError).
   */
  async function addDiary({ date = null, note = null, symptoms = null, source = null } = {}) {
    const text = typeof note === 'string' ? cleanText(note).trim().slice(0, 4000) || null : null;
    const seen = new Set(), sym = [];
    for (const x of Array.isArray(symptoms) ? symptoms : []) {
      const name = typeof x?.name === 'string' ? cleanText(x.name).replace(/\s+/g, ' ').trim().slice(0, 80).trim() : '';
      const key = normText(name);
      if (!name || seen.has(key) || sym.length >= 20) continue;
      seen.add(key);
      sym.push({ name, severity: diarySeverity(x.severity) });
    }
    if (!text && !sym.length) throw new TypeError('zdravi.addDiary: prázdný zápis');
    const src = source && typeof source.type === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(source.type)
      ? { type: source.type, ref: source.ref === null || source.ref === undefined ? null : String(source.ref).slice(0, 200) } : null;
    const rec = await col(COL.diary).put({ date: isDay(date) ? date : today(), at: nowIso(), mood: null, energy: null, pain: null, symptoms: sym, tags: [], note: text, source: src });
    return { id: rec.id };
  }

  ctx.api.zdravi = { applyReport, summary, addDiary };
  // pro testy: okamžité srovnání termínů (jinak běží samo po změnách); mimo výčet, rozhraní pro moduly jsou jen funkce výše
  Object.defineProperty(ctx.api.zdravi, 'syncDeadlines', { value: runSync, enumerable: false });
}

export default { name: 'zdravi', init };
