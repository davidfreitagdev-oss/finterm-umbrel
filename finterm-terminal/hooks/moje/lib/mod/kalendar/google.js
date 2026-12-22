// Google Calendar API přes ctx.api.google.request: events.list se singleEvents (opakování rozbalí Google), syncToken
// pro přírůstky, 410 = načíst celé okno znovu. Modul google řídí přihlášení a povolené hostitele; tady se jen čte.
import { HttpError, LockedError, addDays, cleanText, isDay } from '../../util.js';

const BASE = 'https://www.googleapis.com/calendar/v3';
// Stránka po 500: běžný pracovní kalendář (účastníci, Meet, delší popisy) má u 2 500 výskytů přes 8 MB na stránku.
const PAGE = 500;
const MAX_PAGES = 150;
const MAX_ITEMS = 60_000;
// Strop jedné odpovědi; modul google bez něj bere 8 MB a víc než 40 MB nepovolí.
const MAX_BYTES = 40 * 1024 * 1024;

export class SyncError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    if (status) this.status = status;
  }
}

const clip = (v, n) => (typeof v === 'string' && v.trim() ? cleanText(v).trim().slice(0, n) : null);
const statusOf = e => [e?.status, e?.statusCode, e?.httpStatus, e?.response?.status].find(Number.isInteger) ?? null;

/** Stav připojení Google pro kalendář z google.status(); null = nejde poznat. */
export function calendarConnected(s) {
  const pick = list => (Array.isArray(list) ? list.find(x => x?.service === 'calendar') : null);
  const v = s?.calendar ?? s?.services?.calendar ?? pick(s) ?? pick(s?.services) ?? pick(s?.items);
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v === 'pripojeno';
  if (typeof v.connected === 'boolean') return v.connected;
  return typeof v.state === 'string' ? v.state === 'pripojeno' : null;
}

/**
 * Jedno čtení přes modul google. Snese obě podoby odpovědi: výsledek ctx.fetch ({status, ok, json()}) i rovnou JSON.
 * Chyby převede na SyncError s českou hláškou bez adresy a tokenu.
 */
export async function googleGet(google, url, signal) {
  if (typeof google?.request !== 'function') throw new SyncError('NO_GOOGLE', 'Google kalendář není připojený. Připojte ho v Nastavení → Google.');
  let res;
  try {
    res = await google.request('calendar', url, { method: 'GET', signal, maxBytes: MAX_BYTES });
  } catch (e) {
    if (e instanceof LockedError) throw e;
    const status = statusOf(e);
    if (status === 410 || e?.code === 'GONE' || e?.code === 'FULL_SYNC') throw new SyncError('GONE', 'Google žádá nové načtení.', 410);
    // příliš velká odpověď jedné stránky: připojení Google je v pořádku, jen tento kalendář nejde načíst
    if (e?.code === 'TOO_LARGE') throw new SyncError('TOO_LARGE', 'Kalendář Google poslal příliš velkou odpověď a nepodařilo se ho načíst. Ostatní kalendáře se načítají dál; tento zkuste skrýt v Google Kalendáři nebo v něm smazat staré opakované události.');
    // modul google hlásí GoogleError s kódem a českou zprávou bez adresy a tokenu
    const own = e?.name === 'GoogleError' ? clip(e.message, 200) : null;
    if (status === 401 || ['NOT_CONNECTED', 'NO_GOOGLE', 'REAUTH', 'AUTH', 'CLIENT', 'invalid_grant'].includes(e?.code)) {
      throw new SyncError('NO_GOOGLE', own ? `${own} (Nastavení → Google)` : 'Google kalendář není připojený nebo vyžaduje nové přihlášení. Otevřete Nastavení → Google.');
    }
    if (own) throw new SyncError('GOOGLE', own);
    if (e instanceof HttpError && e.status < 500) throw new SyncError('GOOGLE', clip(e.message, 200) ?? 'Google odmítl požadavek.', e.status);
    throw new SyncError('GOOGLE', 'Google kalendář teď neodpovídá. Zkusí se to znovu později.', status ?? undefined);
  }
  if (res && typeof res === 'object' && Number.isInteger(res.status) && typeof res.json === 'function') {
    if (res.status === 410) throw new SyncError('GONE', 'Google žádá nové načtení.', 410);
    if (res.status === 401 || res.status === 403) throw new SyncError('NO_GOOGLE', 'Google odmítl přístup ke kalendáři. Zkontrolujte připojení v Nastavení → Google.', res.status);
    if (res.status === 404) throw new SyncError('NOT_FOUND', 'Tento kalendář Google už neexistuje nebo k němu nemáte přístup.', 404);
    if (!res.ok) throw new SyncError('GOOGLE', `Google odpověděl chybou ${res.status}. Zkusí se to znovu později.`, res.status);
    return res.json();
  }
  return res;
}

/** Všechny stránky events.list; `params` = {timeMin, timeMax} pro celé okno, nebo {syncToken}. */
export async function listEvents(google, calendarId, params, signal) {
  const base = `${BASE}/calendars/${encodeURIComponent(calendarId || 'primary')}/events`;
  const items = [];
  let pageToken = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ singleEvents: 'true', maxResults: String(PAGE), ...params });
    if (pageToken) q.set('pageToken', pageToken);
    const data = await googleGet(google, `${base}?${q}`, signal);
    if (!data || typeof data !== 'object' || (data.items !== undefined && !Array.isArray(data.items))) throw new SyncError('GOOGLE_FORMAT', 'Google vrátil nečekanou odpověď.');
    items.push(...(data.items ?? []).slice(0, 2500));
    if (items.length > MAX_ITEMS) throw new SyncError('TOO_MANY', 'Kalendář Google má v okně příliš mnoho událostí.');
    if (typeof data.nextPageToken === 'string' && data.nextPageToken) { pageToken = data.nextPageToken.slice(0, 4000); continue; }
    return { items, token: typeof data.nextSyncToken === 'string' && data.nextSyncToken.length <= 4000 ? data.nextSyncToken : null };
  }
  throw new SyncError('TOO_MANY', 'Kalendář Google má v okně příliš mnoho událostí.');
}

/** Seznam kalendářů účtu pro výběr v Nastavení. */
export async function listCalendars(google, signal) {
  const data = await googleGet(google, `${BASE}/users/me/calendarList?maxResults=250&minAccessRole=reader`, signal);
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.filter(c => typeof c?.id === 'string' && c.id.length <= 300).slice(0, 250)
    .map(c => ({ id: c.id, name: clip(c.summaryOverride, 80) ?? clip(c.summary, 80) ?? 'Kalendář', primary: c.primary === true }));
}

/**
 * Položka events.list → podklad pro záznam výskytu (bez id), nebo null (zrušená, pracovní místo, mimo okno, nesmysl).
 * `win` = {fromDay, toDay, from, to} (dny a ms).
 */
export function fromGoogle(it, win) {
  if (!it || typeof it !== 'object' || typeof it.id !== 'string' || !it.id || it.id.length > 1000) return null;
  if (it.status === 'cancelled' || it.eventType === 'workingLocation') return null;
  const allDay = typeof it.start?.date === 'string';
  let start, end;
  if (allDay) {
    start = it.start.date;
    end = typeof it.end?.date === 'string' ? it.end.date : null;
    if (!isDay(start)) return null;
    if (!isDay(end) || end <= start) end = addDays(start, 1);
    if (start >= win.toDay || end <= win.fromDay) return null;
  } else {
    const s = Date.parse(it.start?.dateTime), e = Date.parse(it.end?.dateTime);
    if (!Number.isFinite(s)) return null;
    const stop = Number.isFinite(e) && e >= s ? e : s;
    if (s >= win.to || Math.max(stop, s + 1) <= win.from) return null;
    start = new Date(s).toISOString();
    end = new Date(stop).toISOString();
  }
  const ost = it.originalStartTime;
  const ostMs = Date.parse(ost?.dateTime);
  const recurrenceId = ost ? (isDay(ost.date) ? ost.date : Number.isFinite(ostMs) ? new Date(ostMs).toISOString() : null) : null;
  return {
    key: it.id,
    uid: clip(it.recurringEventId, 1000) ?? clip(it.iCalUID, 1000) ?? clip(it.id, 1000),
    recurrenceId,
    title: clip(it.summary, 500) ?? '',
    location: clip(it.location, 1000),
    note: clip(it.description, 2000),
    allDay,
    start,
    end,
    tz: clip(it.start?.timeZone, 64),
    busy: it.transparency !== 'transparent',
    tentative: it.status === 'tentative',
    declined: Array.isArray(it.attendees) && it.attendees.some(a => a?.self === true && a.responseStatus === 'declined'),
  };
}
