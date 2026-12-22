// Kalendář: připojené kalendáře (Google přes Calendar API, odkaz iCal, místní) a jejich výskyty v okně −60 až +400 dní.
// Rozbor iCal běží mimo hlavní vlákno přes ctx.offload (lib/ical). Stránka dostává i vrstvy z jiných modulů (termíny, úkoly, platby, cesty,
// zdravotní návštěvy); ty se jen čtou, nikam se nekopírují. Adresa iCal je tajná: API ji vrací jen jako {set:true}.
import { ConflictError, HttpError, LockedError, addDays, cleanText, dayStart, diffDays, isDay, localDay, sha256hex, zonedToUtc } from '../util.js';
import { validate } from '../schema.js';
import { FetchError } from '../fetch.js';
import { LIMITS } from '../ical/ical.js';
import { ParseError, checkIcalUrl, createIcalParser } from '../ical/index.js';
import { ADD_CALENDAR, CALENDAR, COLORS, EDIT_CALENDAR, EVENT, EVENT_FIELDS, LOCAL_EVENT, LOCAL_EVENT_EDIT, SETTINGS } from './kalendar/schemas.js';
import { SyncError, calendarConnected, fromGoogle, listCalendars, listEvents } from './kalendar/google.js';
import { layerItems } from './kalendar/layers.js';

export const PAST_DAYS = 60;
export const FUTURE_DAYS = 400;
const SYNC_MINUTES = 30;
const FETCH_TIMEOUT = 120_000;
const MAX_REDIRECTS = 3; // odkaz iCal sdílí služba kalendáře; delší řetěz přesměrování nedává smysl
const MANUAL_WAIT = 110_000;
const MAX_RANGE_DAYS = 100;
const TODAY_MAX = 30;
const BATCH = 250;

const clip = (v, n) => (typeof v === 'string' && v.trim() ? cleanText(v).trim().slice(0, n) : null);
const iso = ms => new Date(ms).toISOString();
const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const timeOf = ms => hhmm.format(ms);
const shortTime = t => (t ? t.replace(/^0(\d)/, '$1') : t);

/** Okno výskytů kolem dneška (místní den v Praze). */
export function windowOf(now) {
  const today = localDay(now);
  const fromDay = addDays(today, -PAST_DAYS), toDay = addDays(today, FUTURE_DAYS + 1);
  return { today, fromDay, toDay, from: dayStart(fromDay), to: dayStart(toDay) };
}

/** Stálé ID výskytu: opakované načtení stejný výskyt přepíše, nezdvojí. */
const eventId = (calId, uid, rid) => `${calId.slice(0, 8)}-${sha256hex(`${calId}\n${uid}\n${rid}`).slice(0, 40)}`;

const bad = (message, field) => new HttpError(422, message, { code: 'INVALID', field });
function checkBody(schema, value) {
  const { ok, errors } = validate(schema, value ?? {});
  if (!ok) throw bad(`${errors[0].message}.`, errors[0].path || null);
  return value;
}

const FETCH_MESSAGES = {
  BLOCKED: 'Adresa vede do soukromé sítě, kalendář se nenačetl.',
  TIMEOUT: 'Server kalendáře neodpověděl do 2 minut.',
  TOO_LARGE: 'Kalendář je větší než 40 MB.',
  REDIRECTS: 'Server kalendáře přesměrovává příliš mnohokrát.',
  BAD_URL: 'Server kalendáře přesměroval na nepovolenou adresu.',
};

/** Chyba synchronizace → {code, message} bez adresy kalendáře a bez obsahu odpovědi. */
function describe(e) {
  if (e instanceof SyncError || e instanceof ParseError) return { code: e.code, message: e.message.slice(0, 300) };
  if (e instanceof FetchError) return { code: e.code, message: FETCH_MESSAGES[e.code] ?? 'Spojení se serverem kalendáře se nepodařilo.' };
  if (e instanceof HttpError && e.status < 500) return { code: String(e.code ?? 'CHYBA').slice(0, 40), message: e.message.slice(0, 300) };
  return { code: 'CHYBA', message: 'Kalendář se nepodařilo načíst.' };
}

function httpProblem(status) {
  if (status === 404 || status === 410) return new SyncError('NOT_FOUND', 'Na této adrese už kalendář není (chyba 404). Adresa mohla být zrušena, vložte novou.', status);
  if (status === 401 || status === 403) return new SyncError('DENIED', 'Server kalendáře odmítl přístup. Zkontrolujte, že je adresa celá a platná.', status);
  return new SyncError('HTTP', `Server kalendáře odpověděl chybou ${status}. Zkusí se to znovu později.`, status);
}

/** Kalendář pro rozhraní: tajné údaje jen jako {set}, vnitřní stav synchronizace vůbec. */
function publicCalendar(c, running = false) {
  if (!c) return null;
  const { url, syncToken, hash, hashDay, hashMe, fullDay, ...rest } = c;
  return { ...rest, url: c.kind === 'ical' ? { set: !!url } : undefined, running };
}

/** Pole záznamu výskytu v pevném pořadí (pro porovnání beze změny pořadí klíčů). */
function pick(r) {
  const out = {};
  for (const k of EVENT_FIELDS) out[k] = r[k] ?? (k === 'busy' ? true : k === 'tentative' || k === 'declined' || k === 'rep' ? false : null);
  return out;
}
const same = (a, b) => JSON.stringify(pick(a)) === JSON.stringify(pick(b));

/** Jeden výskyt každé řady (nejbližší budoucí, jinak poslední) je „zástupce“ pro hledání, aby týdenní porada nezaplavila výsledky. */
function markRep(list, now) {
  const today = localDay(now), groups = new Map();
  for (const e of list) {
    const k = e.uid ?? e.id;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  for (const g of groups.values()) {
    g.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    const ahead = g.find(e => (e.allDay ? e.end > today : Date.parse(e.end) > now)) ?? g.at(-1);
    for (const e of g) e.rep = e === ahead;
  }
}

/** Výskyt pro rozhraní: den a čas v Praze, celodenní bez posunu. */
function view(ev, cal) {
  const base = {
    id: ev.id, layer: 'udalosti', calendarId: ev.calendarId, calendar: cal?.name ?? null, color: cal?.color ?? 'c1', kind: cal?.kind ?? null,
    title: ev.title || null, sub: ev.location ?? null, editable: cal?.kind === 'mistni', busy: ev.busy !== false, tentative: !!ev.tentative, declined: !!ev.declined, done: false,
  };
  if (ev.allDay) {
    const last = addDays(ev.end, -1);
    return { ...base, allDay: true, day: ev.start, endDay: last > ev.start ? last : ev.start, time: null, endTime: null, at: null };
  }
  const s = Date.parse(ev.start), e = Date.parse(ev.end);
  if (e <= s) return { ...base, allDay: false, day: localDay(s), endDay: localDay(s), time: timeOf(s), endTime: null, at: ev.start, end: ev.end };
  // endDay = poslední den, do kterého událost zasahuje; konec o půlnoci proto patří k němu jako „24:00“, ne „0:00“
  const endTime = timeOf(e);
  return { ...base, allDay: false, day: localDay(s), endDay: localDay(e - 1), time: timeOf(s), endTime: endTime === '00:00' ? '24:00' : endTime, at: ev.start, end: ev.end };
}

/** Rozsah [fromDay, toDay) jako dny i okamžiky; celodenní výskyty se porovnávají po dnech, bez převodu času. */
function range(fromDay, toDay) {
  return { fromDay, toDay, from: dayStart(fromDay), to: dayStart(toDay) };
}

/** Překrývá výskyt rozsah? */
function overlaps(ev, r) {
  if (ev.allDay) return ev.start < r.toDay && ev.end > r.fromDay;
  const s = Date.parse(ev.start), e = Date.parse(ev.end);
  return s < r.to && Math.max(e, s + 1) > r.from;
}

/** Formulář místní události → začátek a konec. Čas je místní v Praze, celodenní události se nepřevádějí. */
function localTimes(v) {
  const allDay = v.allDay === true || (v.allDay !== false && !v.time);
  const endDate = v.endDate ?? v.date;
  if (endDate < v.date) throw bad('Konec nesmí být před začátkem.', 'endDate');
  if (diffDays(v.date, endDate) > 366) throw bad('Událost může trvat nejvýš rok.', 'endDate');
  if (allDay) return { allDay: true, start: v.date, end: addDays(endDate, 1), tz: null };
  if (!v.time) throw bad('Zadejte čas začátku, nebo zvolte celodenní událost.', 'time');
  const at = (day, t) => { const [y, m, d] = day.split('-').map(Number), [h, min] = t.split(':').map(Number); return zonedToUtc({ y, m, d, h, min }); };
  const s = at(v.date, v.time);
  let e;
  if (v.endTime) {
    e = at(endDate, v.endTime);
    // bez data konce a s dřívějším časem jde událost přes půlnoc
    if (e <= s && !v.endDate) e = at(addDays(v.date, 1), v.endTime);
    if (e < s) throw bad('Konec nesmí být před začátkem.', 'endTime');
  } else e = endDate === v.date ? s + 3_600_000 : at(endDate, v.time);
  return { allDay: false, start: iso(s), end: iso(e), tz: 'Europe/Prague' };
}

/** Hodnoty formuláře z uloženého výskytu (místní čas). */
function formOf(ev) {
  if (ev.allDay) {
    const last = addDays(ev.end, -1);
    return { allDay: true, date: ev.start, endDate: last > ev.start ? last : null, time: null, endTime: null };
  }
  const s = Date.parse(ev.start), e = Date.parse(ev.end);
  const endDay = localDay(e);
  return { allDay: false, date: localDay(s), endDate: endDay !== localDay(s) ? endDay : null, time: timeOf(s), endTime: e > s ? timeOf(e) : null };
}

export default {
  name: 'kalendar',
  init(ctx) {
    ctx.collection('calendars', { comp: 'ops', schema: CALENDAR });
    ctx.collection('events', { comp: 'ops', schema: EVENT, index: { calendarId: true }, trash: true });
    ctx.settings.extend('kalendar', SETTINGS, { emails: [] });

    const ical = createIcalParser(ctx.offload);
    const cals = () => ctx.col('calendars');
    const events = () => ctx.col('events');
    const running = new Map();   // id kalendáře → běžící synchronizace
    const tried = new Map();     // id kalendáře → poslední pokus (ms), jen v paměti
    const background = new Set();
    let stopped = false;

    const later = (what, promise) => {
      const p = promise.catch(e => { if (!(e instanceof LockedError)) ctx.log(`kalendar: ${what} ${e?.code ?? e?.name ?? 'ERR'}`); }).finally(() => background.delete(p));
      background.add(p);
      return p;
    };

    // Zápis do zavřené části by se zapečetil a použil až po odemčení; výsledek synchronizace tam nepatří, zahodí se.
    const alive = () => { if (stopped || ctx.vault.info().ops !== 'open') throw new LockedError('ops'); };
    const enabledCalendars = () => new Map(cals().list(c => c.enabled).map(c => [c.id, c]));

    /**
     * Pro ostatní moduly (Přehledy): počet událostí ze zapnutých kalendářů, které uživatel neodmítl a zasahují do dnů
     * `fromDay` až `toDay` (bez něj). `notBefore` (ms) vynechá časové události, které už skončily (jako Dnes).
     */
    function count(fromDay, toDay, { notBefore = null } = {}) {
      if (!isDay(fromDay) || !isDay(toDay)) throw new TypeError('kalendar.count: neplatný den');
      const on = enabledCalendars(), r = range(fromDay, toDay);
      return events().list(e => on.has(e.calendarId) && !e.declined && overlaps(e, r)
        && !(notBefore !== null && !e.allDay && Math.max(Date.parse(e.end), Date.parse(e.start) + 60_000) <= notBefore)).length;
    }
    ctx.api.kalendar = { count };
    const emails = () => {
      try { return (ctx.settings.get().kalendar?.emails ?? []).map(e => e.toLowerCase()); } catch { return []; }
    };

    // ───────────── zápis výskytů ─────────────

    /**
     * Nahradí výskyty kalendáře novým seznamem; zapíše jen změny. Odstraněné jdou do koše, který se sám vyprázdní.
     * `fresh` před každým zápisem ověří, že kalendář mezitím nikdo neodpojil ani mu nezměnil adresu (jinak vyhodí Stale).
     * Návrat z koše i mazání jdou dávkou (restoreMany, delMany): změna UID u tisíců výskytů = pár zápisů, ne tisíce.
     */
    async function replaceEvents(cal, list, now, fresh) {
      const col = events();
      const want = new Map();
      let n = 0;
      // velký kalendář: po dávkách pustit ke slovu ostatní požadavky
      const breathe = async () => { if (++n % 2_000 === 0) await new Promise(r => { setImmediate(r); }); };
      for (const e of list) {
        const { id, ...fields } = e;
        if (validate(EVENT, fields).ok) want.set(id, e);
        await breathe();
      }
      markRep([...want.values()], now);
      // uložené výskyty se jen porovnávají: bez hluboké kopie tisíců záznamů
      const current = col.by('calendarId', cal.id, { clone: false });
      const byId = new Map(current.map(r => [r.id, r]));
      const binned = new Set(col.by('calendarId', cal.id, { deleted: true, fields: ['id'] }).map(r => r.id));
      const puts = [], back = [];
      for (const e of want.values()) {
        await breathe();
        const cur = byId.get(e.id);
        if (cur && same(cur, e)) continue;
        if (binned.has(e.id)) back.push(e.id);
        puts.push(e);
      }
      // smazaný výskyt, který se ve zdroji znovu objevil, se nejdřív vrátí z koše (put koš nemění)
      if (back.length) { fresh(); await col.restoreMany(back); }
      for (let i = 0; i < puts.length; i += BATCH) { fresh(); await col.putMany(puts.slice(i, i + BATCH)); }
      const gone = current.filter(r => !want.has(r.id)).map(r => r.id);
      if (gone.length) { fresh(); await col.delMany(gone); }
      return want.size;
    }

    // Událost iCal bez UID má od rozboru stálý náhradní klíč; s prázdným UID by se dvě takové se stejným začátkem slily.
    const record = (cal, o, type) => ({
      id: o.id ?? eventId(cal.id, o.uid ?? (o.key ? `\u0000${o.key}` : ''), o.rid),
      calendarId: cal.id, uid: o.uid ? o.uid.slice(0, 1000) : null, recurrenceId: o.recurrenceId ?? null,
      title: clip(o.title, 500) ?? '', location: clip(o.location, 1000), note: clip(o.note, 2000),
      allDay: o.allDay, start: o.allDay ? o.start : iso(Date.parse(o.start)), end: o.allDay ? o.end : iso(Date.parse(o.end)), tz: clip(o.tz, 64),
      busy: o.busy !== false, tentative: !!o.tentative, declined: !!o.declined, rep: false, source: { type, ref: cal.id },
    });

    // ───────────── synchronizace ─────────────

    async function syncIcal(cal, win, force, now, fresh) {
      const res = await ctx.fetch(cal.url, { mode: 'public', timeout: FETCH_TIMEOUT, maxBytes: LIMITS.bytes, maxRedirects: MAX_REDIRECTS, headers: { accept: 'text/calendar, text/plain;q=0.5, */*;q=0.1' } });
      if (!res.ok) throw httpProblem(res.status);
      const me = emails();
      const meKey = sha256hex(me.join(',')).slice(0, 16);
      // obsah se rozebere znovu jednou denně (posune se okno), jinak jen když se změnil
      const prevHash = !force && cal.hashDay === win.today && cal.hashMe === meKey ? cal.hash : null;
      const r = await ical.parse(res.body, { from: win.from, to: win.to, fromDay: win.fromDay, toDay: win.toDay, me, prevHash });
      if (r.same) return {};
      const list = r.events.map(o => record(cal, {
        uid: o.uid || null, key: o.uid ? null : o.key, rid: o.recurrenceId ?? o.start, recurrenceId: o.recurrenceId ?? null, title: o.summary, location: o.location, note: o.description,
        allDay: o.allDay, start: o.start, end: o.end, tz: o.tz, busy: o.busy, tentative: o.status === 'TENTATIVE', declined: o.partstat === 'DECLINED',
      }, 'ical'));
      const count = await replaceEvents(cal, list, now, fresh);
      return { hash: r.hash, hashDay: win.today, hashMe: meKey, count, warnings: r.warnings.slice(0, 20).map(w => cleanText(w).slice(0, 200)), feedName: clip(r.name, 200) };
    }

    async function syncGoogle(cal, win, force, now, fresh) {
      const google = ctx.api.google;
      // ID instance od Googlu je jedinečné; přírůstek podle něj pozná i smazaný výskyt
      const gid = key => eventId(cal.id, 'google', key);
      const toRecord = o => record(cal, { ...o, id: gid(o.key) }, 'google');
      // jednou denně celé okno (posune se a odstraní staré), mezi tím jen změny přes syncToken
      if (!force && cal.syncToken && cal.fullDay === win.today) {
        try {
          const { items, token } = await listEvents(google, cal.googleId, { syncToken: cal.syncToken });
          const current = new Map(events().by('calendarId', cal.id).map(r => [r.id, r]));
          for (const it of items) {
            const id = gid(typeof it?.id === 'string' ? it.id : '');
            const o = fromGoogle(it, win);
            if (o) current.set(id, toRecord(o)); else current.delete(id);
          }
          const count = await replaceEvents(cal, [...current.values()].map(pickWithId), now, fresh);
          return { syncToken: token ?? cal.syncToken, count };
        } catch (e) {
          if (e?.code !== 'GONE') throw e;
          ctx.log(`kalendar: ${cal.id.slice(0, 8)} Google žádá nové načtení`);
        }
      }
      const { items, token } = await listEvents(google, cal.googleId, { timeMin: iso(win.from), timeMax: iso(win.to) });
      const list = items.map(it => fromGoogle(it, win)).filter(Boolean).map(toRecord);
      const count = await replaceEvents(cal, list, now, fresh);
      return { syncToken: token, fullDay: win.today, count, warnings: [] };
    }
    const pickWithId = r => ({ id: r.id, ...pick(r) });

    /** Adresa se během synchronizace změnila (nebo kalendář zmizel): výsledek staré adresy se nezapíše. */
    class Stale extends Error {}
    const changed = (a, b) => !b || a.url !== b.url || a.googleId !== b.googleId;

    async function doSync(id, force) {
      // Nová adresa uložená během běžící synchronizace se načte hned po ní, ne až při dalším plánovaném běhu.
      for (let round = 0; ; round++) {
        const cal = cals().get(id);
        if (!cal || cal.kind === 'mistni') return cal;
        const now = ctx.clock();
        tried.set(id, now);
        const win = windowOf(now);
        const fresh = () => { alive(); if (changed(cal, cals().get(id))) throw new Stale(); };
        let patch = null;
        try {
          const result = cal.kind === 'ical' ? await syncIcal(cal, win, force || round > 0, now, fresh) : await syncGoogle(cal, win, force || round > 0, now, fresh);
          patch = { state: 'ok', error: null, failures: 0, lastOk: iso(now), lastSync: iso(now), ...result };
        } catch (e) {
          if (e instanceof LockedError || e?.code === 'LOCKED') throw e;
          if (!(e instanceof Stale)) {
            const err = describe(e);
            ctx.log(`kalendar: ${cal.id.slice(0, 8)} ${err.code}`);
            patch = { state: 'chyba', error: { ...err, at: iso(now) }, failures: Math.min(1_000_000, (cal.failures ?? 0) + 1), lastSync: iso(now) };
            // odmítnutý syncToken (400): příště celé okno, jinak by se chyba opakovala
            if (cal.kind === 'google' && e?.status === 400) patch.syncToken = null;
          }
        }
        alive();
        const cur = cals().get(id);
        if (!cur) return null; // mezitím odpojen
        if (!patch || changed(cal, cur)) {
          if (round < 2) continue;
          return cur;
        }
        return cals().patch(id, patch);
      }
    }

    function sync(id, { force = false } = {}) {
      if (running.has(id)) return running.get(id);
      const p = doSync(id, force).finally(() => running.delete(id));
      running.set(id, p);
      return p;
    }

    function due(cal, now) {
      const last = Math.max(tried.get(cal.id) ?? 0, Date.parse(cal.lastSync ?? '') || 0);
      const minutes = cal.failures ? Math.min(360, SYNC_MINUTES * 2 ** Math.min(cal.failures - 1, 4)) : SYNC_MINUTES;
      return now - last >= minutes * 60_000 - 60_000;
    }

    /**
     * Výskyty kalendářů, které už neexistují (odpojení se sudo, i přerušené zamčením nebo restartem). Uživatel je smazal heslem
     * potvrzenou akcí, proto nezůstávají 30 dní v koši s obsahem: živé i ty v koši (i prázdné náhrady ze starších verzí)
     * se smažou natrvalo jedním zápisem a jedním zhuštěním deníku (purgeMany), takže nezůstanou ani ve starších řádcích.
     */
    async function removeOrphans() {
      const known = new Set(cals().list().map(c => c.id));
      const col = events();
      const orphan = r => !known.has(r.calendarId);
      const ids = [...col.list(orphan, { fields: ['id'] }), ...col.list(orphan, { deleted: true, fields: ['id'] })].map(r => r.id);
      if (!ids.length || stopped) return;
      alive();
      await col.purgeMany(ids);
    }

    // Úklid běží vždy jen jednou; odpojení během běhu ho zopakuje.
    let cleaning = null, cleanAgain = false;
    function cleanup() {
      if (cleaning) { cleanAgain = true; return cleaning; }
      cleaning = (async () => {
        do { cleanAgain = false; await removeOrphans(); } while (cleanAgain && !stopped);
      })().finally(() => { cleaning = null; });
      return cleaning;
    }

    ctx.every('kalendar.sync', 5, async () => {
      // úklid po odpojení velkého kalendáře může trvat; synchronizace ostatních na něj nečeká
      if (!cleaning) await cleanup();
      const now = ctx.clock();
      for (const cal of cals().list(c => c.enabled && c.kind !== 'mistni')) {
        if (stopped) return;
        if (due(cal, now)) await sync(cal.id);
      }
    }, { comp: 'ops' });

    ctx.on('stop', async () => {
      stopped = true;
      ical.stop();
      await Promise.allSettled([...running.values(), ...background]);
    });

    // ───────────── kalendáře ─────────────

    const getCal = id => {
      const c = cals().get(id);
      if (!c) throw new HttpError(404, 'Kalendář neexistuje.', { code: 'NOT_FOUND' });
      return c;
    };
    const nextColor = () => {
      const used = cals().list().map(c => c.color);
      return COLORS.find(c => !used.includes(c)) ?? COLORS[used.length % COLORS.length];
    };

    ctx.route('GET', '/api/kalendar/kalendare', async () => ({
      items: cals().list().sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).map(c => publicCalendar(c, running.has(c.id))),
      google: typeof ctx.api.google?.request === 'function',
      tzdata: process.versions.tz ?? null,
    }), { comp: 'ops' });

    ctx.route('POST', '/api/kalendar/kalendare', async req => {
      const v = checkBody(ADD_CALENDAR, req.body);
      const base = {
        kind: v.kind, name: cleanText(v.name).trim() || 'Kalendář', color: v.color ?? nextColor(), enabled: true, url: null, googleId: null, syncToken: null,
        state: v.kind === 'mistni' ? 'ok' : 'ceka', error: null, failures: 0, lastOk: null, lastSync: null, count: 0, warnings: [], feedName: null,
        hash: null, hashDay: null, hashMe: null, fullDay: null,
      };
      if (v.kind === 'ical') {
        base.url = checkIcalUrl(v.url);
        if (cals().list(c => c.kind === 'ical' && c.url === base.url).length) throw new HttpError(409, 'Tento kalendář už je připojený.', { code: 'DUPLICATE', field: 'url' });
      } else if (v.kind === 'google') {
        if (typeof ctx.api.google?.request !== 'function') throw new HttpError(409, 'Nejdřív připojte Google v Nastavení → Google.', { code: 'NO_GOOGLE' });
        base.googleId = v.googleId ?? 'primary';
        if (cals().list(c => c.kind === 'google' && c.googleId === base.googleId).length) throw new HttpError(409, 'Tento kalendář Google už je připojený.', { code: 'DUPLICATE', field: 'googleId' });
      } else if (v.url || v.googleId) throw bad('Místní kalendář nemá adresu.', v.url ? 'url' : 'googleId');
      const cal = await cals().put(base);
      if (v.kind !== 'mistni') {
        await ctx.audit('sluzba.pripojena', { service: `kalendar-${v.kind}` });
        later('synchronizace', sync(cal.id));
      }
      return publicCalendar(cal, running.has(cal.id));
    }, { comp: 'ops' });

    ctx.route('PUT', '/api/kalendar/kalendare/:id', async req => {
      const v = checkBody(EDIT_CALENDAR, req.body);
      const cal = getCal(req.params.id);
      if (cal.rev !== v.rev) throw new ConflictError();
      const patch = {};
      if (v.name !== undefined) patch.name = cleanText(v.name).trim() || cal.name;
      if (v.color !== undefined) patch.color = v.color;
      if (v.enabled !== undefined) patch.enabled = v.enabled;
      if (typeof v.url === 'string') {
        if (cal.kind !== 'ical') throw bad('Adresu má jen kalendář iCal.', 'url');
        const url = checkIcalUrl(v.url);
        if (url !== cal.url) Object.assign(patch, { url, hash: null, hashDay: null, state: 'ceka', error: null, failures: 0 });
      } else if (v.url === null && cal.kind === 'ical') throw bad('Kalendář iCal potřebuje adresu.', 'url');
      const out = await cals().patch(cal.id, patch, { rev: v.rev });
      // hledání bere jen výskyty zapnutých kalendářů a název kalendáře: po změně se index výskytů přepočte na pozadí
      if (out.enabled !== cal.enabled || out.name !== cal.name) ctx.reindex('events');
      if (patch.url || (patch.enabled && !cal.enabled && cal.kind !== 'mistni')) later('synchronizace', sync(cal.id, { force: true }));
      return publicCalendar(out, running.has(cal.id));
    }, { comp: 'ops' });

    // Odpojení natrvalo smaže i místní kopii výskytů (u místního kalendáře jeho události), proto chce heslo. Výskyty zmizí
    // z přehledu hned se smazáním kalendáře; jejich obsah přepíše úklid na pozadí (removeOrphans).
    ctx.route('DELETE', '/api/kalendar/kalendare/:id', async req => {
      const cal = getCal(req.params.id);
      // trvale i se zhuštěním deníku: starší verze záznamu s tajnou adresou v něm nezůstanou
      await cals().purge(cal.id);
      if (cal.kind !== 'mistni') await ctx.audit('sluzba.odpojena', { service: `kalendar-${cal.kind}` });
      const count = events().by('calendarId', cal.id).length;
      later('odpojení', cleanup());
      return { ok: true, events: count };
    }, { comp: 'ops', sudo: true });

    ctx.route('POST', '/api/kalendar/kalendare/:id/obnovit', async req => {
      const cal = getCal(req.params.id);
      if (cal.kind === 'mistni') return publicCalendar(cal);
      let timer;
      const done = await Promise.race([sync(cal.id, { force: true }).then(() => true), new Promise(r => { timer = setTimeout(r, MANUAL_WAIT, false); })]).finally(() => clearTimeout(timer));
      return publicCalendar(cals().get(cal.id), !done);
    }, { comp: 'ops' });

    ctx.route('GET', '/api/kalendar/google', async () => {
      const google = ctx.api.google;
      if (typeof google?.request !== 'function') return { available: false, connected: false, calendars: [] };
      let connected = null;
      try { connected = calendarConnected(await google.status?.()); } catch { connected = null; }
      if (connected === false) return { available: true, connected: false, calendars: [] };
      try {
        return { available: true, connected: true, calendars: await listCalendars(google) };
      } catch (e) {
        if (e instanceof LockedError) throw e;
        return { available: true, connected: e?.code === 'NO_GOOGLE' ? false : connected ?? false, calendars: [], error: describe(e).message };
      }
    }, { comp: 'ops' });

    // ───────────── přehled pro stránku ─────────────

    ctx.route('GET', '/api/kalendar', async req => {
      const from = req.query.get('od'), to = req.query.get('do');
      if (!isDay(from)) throw bad('Zadejte platný první den.', 'od');
      if (!isDay(to) || to < from) throw bad('Zadejte platný poslední den.', 'do');
      if (diffDays(from, to) > MAX_RANGE_DAYS) throw bad(`Rozsah může mít nejvýš ${MAX_RANGE_DAYS} dní.`, 'do');
      const all = cals().list();
      const on = new Map(all.filter(c => c.enabled).map(c => [c.id, c]));
      const r = range(from, addDays(to, 1));
      const items = events().list(e => on.has(e.calendarId) && overlaps(e, r)).map(e => view(e, on.get(e.calendarId)));
      const other = layerItems(ctx, from, to);
      return {
        from, to, today: localDay(ctx.clock()),
        items: [...items, ...other.items],
        layers: [{ id: 'udalosti', label: 'Události', available: true, locked: false, count: items.length }, ...other.layers],
        calendars: all.map(c => ({ id: c.id, name: c.name, color: c.color, kind: c.kind, enabled: c.enabled, state: c.state, error: c.error?.message ?? null, failures: c.failures ?? 0 })),
      };
    }, { comp: 'ops' });

    // ───────────── místní události ─────────────

    async function localCalendar(id) {
      if (id) {
        const c = cals().get(id);
        if (!c || c.kind !== 'mistni') throw bad('Události jde zapisovat jen do místního kalendáře.', 'calendarId');
        return c;
      }
      const first = cals().list(c => c.kind === 'mistni').sort((x, y) => (x.createdAt < y.createdAt ? -1 : 1))[0];
      if (first) return first;
      return cals().put({ kind: 'mistni', name: 'Moje události', color: nextColor(), enabled: true, state: 'ok', error: null, failures: 0, count: 0, warnings: [] });
    }

    function editableEvent(id, { deleted = false } = {}) {
      const ev = events().get(id);
      if (!ev || !!ev.deletedAt !== deleted) throw new HttpError(404, 'Událost neexistuje.', { code: 'NOT_FOUND' });
      const cal = cals().get(ev.calendarId);
      if (!cal) throw new HttpError(404, 'Událost neexistuje.', { code: 'NOT_FOUND' });
      if (cal.kind !== 'mistni') throw new HttpError(409, 'Tuto událost můžete změnit jen ve zdrojovém kalendáři.', { code: 'READONLY' });
      return { ev, cal };
    }

    const localRecord = (cal, v, id) => ({
      id, calendarId: cal.id, uid: null, recurrenceId: null, title: cleanText(v.title).trim(), location: clip(v.location, 300), note: clip(v.note, 4000),
      ...localTimes(v), busy: true, tentative: false, declined: false, rep: true, source: { type: 'mistni', ref: cal.id },
    });

    // Seznam místních událostí; ?smazane=1 = koš. Události z Googlu a iCal tu nejsou: jejich koš plní a vyprazdňuje
    // synchronizace a smazat nebo vrátit je jde jen ve zdrojovém kalendáři.
    ctx.route('GET', '/api/kalendar/udalosti', async req => {
      const deleted = req.query.get('smazane') === '1';
      const local = new Map(cals().list(c => c.kind === 'mistni').map(c => [c.id, c]));
      return events().list(e => local.has(e.calendarId), { deleted })
        .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
        .map(e => ({ ...view(e, local.get(e.calendarId)), ...(deleted ? { deletedAt: e.deletedAt } : {}) }));
    }, { comp: 'ops' });

    ctx.route('POST', '/api/kalendar/udalosti', async req => {
      const v = checkBody(LOCAL_EVENT, req.body);
      const cal = await localCalendar(v.calendarId);
      const saved = await events().put(localRecord(cal, v));
      return view(saved, cal);
    }, { comp: 'ops' });

    ctx.route('GET', '/api/kalendar/udalosti/:id', async req => {
      const ev = events().get(req.params.id);
      const cal = ev && cals().get(ev.calendarId);
      if (!ev || ev.deletedAt || !cal) throw new HttpError(404, 'Událost neexistuje.', { code: 'NOT_FOUND' });
      return { ...view(ev, cal), rev: ev.rev, location: ev.location, note: ev.note, tz: ev.tz, source: ev.source.type, form: cal.kind === 'mistni' ? formOf(ev) : null };
    }, { comp: 'ops' });

    ctx.route('PUT', '/api/kalendar/udalosti/:id', async req => {
      const v = checkBody(LOCAL_EVENT_EDIT, req.body);
      const { ev } = editableEvent(req.params.id);
      if (ev.rev !== v.rev) throw new ConflictError();
      const cal = await localCalendar(v.calendarId ?? ev.calendarId);
      const saved = await events().put(localRecord(cal, v, ev.id), { rev: v.rev });
      return view(saved, cal);
    }, { comp: 'ops' });

    // Do koše (30 dní jde vrátit); natrvalo maže úklid jádra nebo /natrvalo s heslem.
    ctx.route('DELETE', '/api/kalendar/udalosti/:id', async req => {
      const { ev } = editableEvent(req.params.id);
      await events().del(ev.id);
      return { ok: true };
    }, { comp: 'ops' });

    ctx.route('POST', '/api/kalendar/udalosti/:id/obnovit', async req => {
      const { ev, cal } = editableEvent(req.params.id, { deleted: true });
      return view(await events().restore(ev.id), cal);
    }, { comp: 'ops' });

    ctx.route('DELETE', '/api/kalendar/udalosti/:id/natrvalo', async req => {
      const { ev } = editableEvent(req.params.id, { deleted: true });
      await events().purge(ev.id);
      return { ok: true };
    }, { comp: 'ops', sudo: true });

    // ───────────── Dnes a hledání ─────────────

    ctx.today(() => {
      const now = ctx.clock(), today = localDay(now), tomorrow = addDays(today, 1);
      const on = enabledCalendars();
      const r = range(today, addDays(today, 2)), split = dayStart(tomorrow);
      const out = [];
      for (const ev of events().list(e => on.has(e.calendarId) && !e.declined && overlaps(e, r))) {
        const v = view(ev, on.get(ev.calendarId));
        // už skončila; událost bez délky (připomínka) zmizí minutu po začátku
        if (!ev.allDay && Math.max(Date.parse(ev.end), Date.parse(ev.start) + 60_000) <= now) continue;
        const isToday = ev.allDay ? v.day <= today && v.endDay >= today : Date.parse(ev.start) < split;
        const day = isToday ? today : tomorrow;
        let when;
        const dm = d => `${Number(d.slice(8))}. ${Number(d.slice(5, 7))}.`;
        const [t1, t2] = [shortTime(v.time), shortTime(v.endTime)];
        if (ev.allDay) when = v.endDay > day ? `celý den, do ${dm(v.endDay)}` : 'celý den';
        else if (t2 && v.endDay !== v.day) when = v.day < today ? `do ${dm(v.endDay)} ${t2}` : `${t1} – ${dm(v.endDay)} ${t2}`;
        else when = t2 ? `${t1}–${t2}` : t1;
        out.push({
          id: `kalendar:${ev.id}`, kind: 'schuzka', title: ev.title || 'Událost bez názvu',
          sub: [isToday ? when : `zítra ${when}`, ev.location, ev.tentative ? 'nepotvrzená' : null].filter(Boolean).join(' · '),
          ...(ev.allDay || Date.parse(ev.start) < r.from ? { date: day } : { at: ev.start }),
          urgency: isToday ? 2 : 1, link: `#/kalendar/mesic/${ev.id}?den=${day}`,
        });
      }
      out.sort((x, y) => y.urgency - x.urgency || String(x.at ?? x.date).localeCompare(String(y.at ?? y.date)));
      out.splice(TODAY_MAX);
      // porucha připojení až po druhém neúspěchu, ať jedna výpadková noc nestraší
      for (const c of on.values()) {
        if (c.kind === 'mistni' || c.state !== 'chyba' || (c.failures ?? 0) < 2) continue;
        out.push({ id: `kalendar-chyba:${c.id}`, kind: 'pripojeni', title: 'Kalendář se nepodařilo načíst', sub: `${c.name}: ${c.error?.message ?? 'neznámá chyba'}`, urgency: 1, link: '#/nastaveni/kalendare' });
      }
      return out;
    });

    ctx.searchable('events', r => {
      if (!r.rep) return null;
      const cal = cals().get(r.calendarId);
      if (!cal?.enabled) return null;
      const day = r.allDay ? r.start : localDay(Date.parse(r.start));
      return { title: r.title || 'Událost bez názvu', text: [r.location, r.note, cal.name].filter(Boolean).join('\n'), date: r.start, kind: 'udalost', link: `#/kalendar/mesic/${r.id}?den=${day}` };
    });
  },
};
