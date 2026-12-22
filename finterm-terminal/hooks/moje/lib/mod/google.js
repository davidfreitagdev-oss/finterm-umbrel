// Připojení ke Googlu: tři nezávislá připojení (Google Health, Kalendář, Gmail) přes OAuth klienta typu Desktop app,
// PKCE S256 a ruční vložení adresy po souhlasu. Jen čtecí oprávnění; nic, co umí odesílat nebo měnit, se nežádá ani nepřijme.
// Obnovovací token a tajný klíč klienta leží šifrovaně v části ops, přístupový token jen v paměti.
import { createHash, randomBytes } from 'node:crypto';
import { HttpError, LockedError, cleanText, safeEqual } from '../util.js';
import { validate } from '../schema.js';

const COL = 'googleConn';
export const SERVICES = ['health', 'calendar', 'mail'];
const LABELS = { health: 'Google Health', calendar: 'Kalendář Google', mail: 'Gmail' };
const PURPOSE = {
  health: 'Spánek, kroky, tep, HRV a další údaje z náramku do stránky Zařízení.',
  calendar: 'Události z Kalendáře Google do stránky Kalendář.',
  mail: 'Pošta z Gmailu do stránky Pošta, jen ke čtení.',
};

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const ISSUER = 'https://accounts.google.com';
/** Klient typu Desktop app smí vracet na libovolný port 127.0.0.1; stránka se nenačte a uživatel adresu zkopíruje. */
export const REDIRECT_URI = 'http://127.0.0.1:8421/';

const S = 'https://www.googleapis.com/auth/';
export const SCOPES = Object.freeze({
  health: [
    `${S}googlehealth.activity_and_fitness.readonly`,
    `${S}googlehealth.health_metrics_and_measurements.readonly`,
    `${S}googlehealth.sleep.readonly`,
    `${S}googlehealth.settings.readonly`,
  ],
  calendar: [`${S}calendar.events.readonly`, `${S}calendar.calendarlist.readonly`],
  mail: [`${S}gmail.readonly`],
});
const SCOPE_LABELS = {
  [`${S}googlehealth.activity_and_fitness.readonly`]: 'Aktivita a cvičení',
  [`${S}googlehealth.health_metrics_and_measurements.readonly`]: 'Tep, HRV, SpO₂, dech, teplota, váha',
  [`${S}googlehealth.sleep.readonly`]: 'Spánek',
  [`${S}googlehealth.settings.readonly`]: 'Náramek: poslední synchronizace a baterie',
  [`${S}calendar.events.readonly`]: 'Události kalendáře (jen čtení)',
  [`${S}calendar.calendarlist.readonly`]: 'Seznam kalendářů (jen čtení)',
  [`${S}gmail.readonly`]: 'Pošta Gmail (jen čtení)',
};
// Google k udělenému oprávnění někdy přidá přihlašovací údaje účtu; ty nic nemění ani neodesílají.
const HARMLESS = new Set(['openid', 'email', 'profile', `${S}userinfo.email`, `${S}userinfo.profile`]);

/**
 * Kam smí google.request: jen hostitel své služby. oauth2.googleapis.com (token, odvolání, tokeninfo) volá jen tento
 * modul sám; přes request by šel přístupový token na tokeninfo nebo GET na /revoke.
 */
const HOSTS = { health: ['health.googleapis.com'], calendar: ['www.googleapis.com'], mail: ['gmail.googleapis.com'] };

/** Odkazy pro průvodce. V rozhraní nesmí být cizí adresy napevno, proto je posílá server. */
const LINKS = {
  personal: 'https://console.cloud.google.com/auth/overview/personal',
  healthApi: 'https://console.cloud.google.com/apis/library/health.googleapis.com',
  calendarApi: 'https://console.cloud.google.com/flows/enableapi?apiid=calendar-json.googleapis.com',
  gmailApi: 'https://console.cloud.google.com/flows/enableapi?apiid=gmail.googleapis.com',
  mfa: 'https://docs.cloud.google.com/docs/authentication/mfa-requirement',
  personalHelp: 'https://support.google.com/cloud/answer/15549945',
  permissions: 'https://myaccount.google.com/permissions',
};

const PENDING_MS = 15 * 60_000;
const TOKEN_SLACK_MS = 60_000;
const BACKOFF_MIN_MS = 60_000;
const BACKOFF_MAX_MS = 3600_000;
const SOON_MS = 3 * 86_400_000;

const CLIENT_ID = '^[0-9]{3,30}-[a-z0-9]{8,80}\\.apps\\.googleusercontent\\.com$';
const CLIENT_SECRET = '^[A-Za-z0-9_-]{8,100}$';
const TEXT = (max) => ({ type: ['string', 'null'], maxLength: max });

const CONN_SCHEMA = {
  type: 'object',
  properties: {
    service: { type: 'string', enum: SERVICES },
    clientId: { type: 'string', maxLength: 200 },
    clientSecret: { type: 'string', maxLength: 200 },
    refreshToken: { type: 'string', maxLength: 2000 },
    scope: { type: 'string', maxLength: 2000 },
    account: TEXT(200),
    connectedAt: { type: 'string', format: 'datetime' },
    state: { type: 'string', enum: ['pripojeno', 'znovu', 'chyba'] },
    expiresAt: { type: ['string', 'null'], format: 'datetime' },
    expiresNote: TEXT(400),
    lastError: { type: ['object', 'null'], properties: { code: { type: 'string', maxLength: 60 }, at: { type: 'string', format: 'datetime' } }, required: ['code', 'at'] },
    lastOkAt: { type: ['string', 'null'], format: 'datetime' },
  },
  required: ['service', 'clientId', 'clientSecret', 'refreshToken', 'scope', 'connectedAt', 'state'],
};

const START_SCHEMA = {
  type: 'object',
  properties: {
    clientId: {
      type: 'string', maxLength: 200, pattern: CLIENT_ID,
      patternMessage: 'ID klienta začíná číslem projektu a končí na .apps.googleusercontent.com. Najdete ho v konzoli Google Cloud (Google Auth Platform → Clients) nebo ve staženém souboru JSON jako client_id; zkopírujte ho celé a bez mezer',
    },
    clientSecret: {
      type: ['string', 'object'], maxLength: 100, pattern: CLIENT_SECRET,
      patternMessage: 'Tajný klíč klienta mívá na začátku GOCSPX- a nejsou v něm mezery. Najdete ho ve staženém souboru JSON jako client_secret; zkopírujte ho celý',
      properties: { set: { type: 'boolean' } },
    },
  },
};
const FINISH_SCHEMA = { type: 'object', properties: { url: { type: 'string', minLength: 1, maxLength: 4000 } }, required: ['url'] };

/**
 * Chyba volání Googlu pro ostatní moduly. code: NOT_CONNECTED | REAUTH | SCOPE | HOST | METHOD | TEMP | AUTH | CLIENT |
 * TOO_LARGE (odpověď nad `maxBytes` požadavku; připojení se kvůli ní nepozastaví, `maxBytes` je v chybě).
 */
export class GoogleError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'GoogleError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const ERROR_TEXT = {
  invalid_grant: 'Přístup vypršel nebo byl u Googlu odvolán. Připojte znovu.',
  invalid_client: 'Google nezná tohoto klienta nebo nesouhlasí tajný klíč klienta. Zkontrolujte údaje z konzole Google Cloud.',
  ACCOUNT_NOT_LINKED: 'Účet Google není propojený s aplikací Google Health. Přihlaste se do aplikace Google Health v telefonu a připojte znovu.',
  scope: 'Chybí některá oprávnění. Připojte znovu a na obrazovce souhlasu zaškrtněte všechna.',
};

const iso = (ts) => new Date(ts).toISOString();
const b64url = (buf) => buf.toString('base64url');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function check(schema, value) {
  const r = validate(schema, value);
  if (!r.ok) throw new HttpError(422, `${r.errors[0].message}.`, { code: 'INVALID', field: r.errors[0].path || null });
}

function parseJson(res) {
  try { return JSON.parse(res.body.toString('utf8')); } catch { return null; }
}

/** Google vrací důvod chyby API v error.errors[0].reason nebo error.details[].reason. */
function reasonOf(body) {
  const e = body?.error;
  if (!isObject(e)) return null;
  return e.errors?.[0]?.reason ?? e.details?.find?.((d) => d?.reason)?.reason ?? e.status ?? null;
}

const RATE = /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|RESOURCE_EXHAUSTED|backendError/;

export default {
  name: 'google',
  init(ctx) {
    ctx.collection(COL, { comp: 'ops', schema: CONN_SCHEMA });

    const tokens = new Map();     // služba → {token, exp}; jen v paměti
    const refreshing = new Map(); // služba → slib běžící obnovy
    const pending = new Map();    // služba → rozpracovaný souhlas (state, verifier, odkaz na souhlas, klient); jednorázový
    // služba → klient posledního pokusu {clientId, clientSecret, at}. Přežije nepovedený souhlas, aby nový začátek téhož
    // připojení nechtěl tajný klíč znovu; state a verifier má každý začátek vždy nové. Jen v paměti a jen PENDING_MS.
    const attempts = new Map();
    const pause = new Map();      // služba → {until, delay} po přechodné chybě

    // Každé zamčení zvýší epochu. Obnova tokenu nebo požadavek, který začal před zamčením, po návratu z čekání
    // token nezapíše a ke Googlu nic nepošle (jinak by přístupový token zamčení přežil).
    let epoch = 0;
    const forget = () => { epoch++; tokens.clear(); refreshing.clear(); pending.clear(); attempts.clear(); };
    for (const comp of ['ops', 'all']) ctx.on(`close:${comp}`, forget);
    function alive(since) {
      if (since !== epoch || ctx.vault.info().ops !== 'open') throw new LockedError('ops');
    }

    const col = () => ctx.col(COL);
    const conn = (service) => col().get(service);
    const now = () => ctx.clock();
    /** Záznam z pending nebo attempts, dokud platí. Prošlý se hned zahodí, aby tajný klíč nezůstával v paměti. */
    function live(map, service) {
      const p = map.get(service);
      if (!p) return null;
      if (now() - p.at < PENDING_MS) return p;
      map.delete(service);
      return null;
    }

    async function mark(service, patch) {
      const rec = conn(service);
      if (!rec) return null;
      return col().patch(service, patch);
    }

    async function needReconnect(service, code) {
      tokens.delete(service);
      const before = conn(service);
      await mark(service, { state: 'znovu', lastError: { code, at: iso(now()) } });
      if (before && before.state !== 'znovu') {
        // text bez jmen a obsahu; podrobnosti jsou jen v aplikaci
        await ctx.notify('pripojeni', { title: 'Moje', body: 'Připojení ke Googlu je potřeba obnovit.', dedupe: `google-znovu-${service}` }).catch(() => {});
      }
    }

    function transient(service, retryAfterS) {
      const prev = pause.get(service);
      const delay = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, prev ? prev.delay * 2 : BACKOFF_MIN_MS, (retryAfterS || 0) * 1000));
      const until = now() + delay;
      pause.set(service, { until, delay });
      return new GoogleError('TEMP', 'Google je teď nedostupný nebo hlásí přetížení. Zkusí se to později.', { retryAt: iso(until) });
    }

    function paused(service) {
      const p = pause.get(service);
      if (p && now() < p.until) throw new GoogleError('TEMP', 'Google je teď nedostupný nebo hlásí přetížení. Zkusí se to později.', { retryAt: iso(p.until) });
    }

    async function post(url, params) {
      return ctx.fetch(url, { mode: 'public', method: 'POST', body: new URLSearchParams(params), timeout: 20_000, maxBytes: 256 * 1024 });
    }

    /** Nový přístupový token z obnovovacího. invalid_grant = konec, přestat zkoušet. */
    async function refresh(service) {
      const since = epoch;
      const rec = conn(service);
      if (!rec) throw new GoogleError('NOT_CONNECTED', 'Google není připojený.');
      let res;
      try {
        res = await post(TOKEN_URL, { client_id: rec.clientId, client_secret: rec.clientSecret, refresh_token: rec.refreshToken, grant_type: 'refresh_token' });
      } catch {
        alive(since);
        throw transient(service);
      }
      alive(since);
      const j = parseJson(res);
      if (res.ok && typeof j?.access_token === 'string') {
        const life = Number.isFinite(j.expires_in) ? j.expires_in * 1000 : 3600_000;
        tokens.set(service, { token: j.access_token, exp: now() + life - TOKEN_SLACK_MS });
        const patch = {};
        if (rec.state !== 'pripojeno' && rec.lastError?.code !== 'ACCOUNT_NOT_LINKED') { patch.state = 'pripojeno'; patch.lastError = null; }
        if (Number.isFinite(j.refresh_token_expires_in)) Object.assign(patch, expiry(j.refresh_token_expires_in));
        if (Object.keys(patch).length) await mark(service, patch);
        return j.access_token;
      }
      if (res.status === 429 || res.status >= 500) throw transient(service, Number(res.headers.get('retry-after')));
      const code = typeof j?.error === 'string' ? j.error.slice(0, 60) : `HTTP_${res.status}`;
      if (code === 'invalid_grant') {
        await needReconnect(service, code);
        throw new GoogleError('REAUTH', ERROR_TEXT.invalid_grant);
      }
      await mark(service, { state: 'chyba', lastError: { code, at: iso(now()) } });
      throw new GoogleError('CLIENT', ERROR_TEXT[code] ?? 'Google odmítl obnovit přístup.');
    }

    async function accessToken(service, force = false) {
      const t = tokens.get(service);
      if (!force && t && t.exp > now()) return t.token;
      if (force) tokens.delete(service);
      if (!refreshing.has(service)) {
        const p = refresh(service).finally(() => { if (refreshing.get(service) === p) refreshing.delete(service); });
        refreshing.set(service, p);
      }
      return refreshing.get(service);
    }

    function expiry(seconds) {
      const at = now() + seconds * 1000;
      return {
        expiresAt: iso(at),
        expiresNote: 'Google omezil platnost přístupu. Projekt nejspíš není v osobním režimu (Personal), například je ve stavu Testing, kde přístup platí jen 7 dní. Založte nový projekt v osobním režimu a připojte znovu.',
      };
    }

    function allowedMethod(method, url) {
      if (method === 'GET') return true;
      // Google Health počítá součty (rollUp, dailyRollUp) jen přes POST; nic jiného se nesmí poslat.
      return method === 'POST' && url.hostname === 'health.googleapis.com' && /\/dataPoints:(?:rollUp|dailyRollUp)$/.test(url.pathname);
    }

    /**
     * ctx.api.google.request(service, url, {method:'GET'|'POST', query, body (objekt → JSON), headers, timeout, maxBytes, signal})
     *   → odpověď ctx.fetch {status, ok, headers, body, json(), text()} pro všechny stavy kromě níže uvedených.
     * Vyhodí GoogleError: NOT_CONNECTED, REAUTH (je potřeba znovu připojit), HOST, METHOD, TEMP (přechodné, s retryAt),
     * AUTH (ani nový přístupový token neplatí), CLIENT (vadný klient), TOO_LARGE (odpověď nad maxBytes, bez pozastavení). Stav 400, 403 (bez limitu), 404 a 410 vrací volajícímu.
     */
    async function request(service, target, opts = {}) {
      if (!SERVICES.includes(service)) throw new GoogleError('NOT_CONNECTED', 'Neznámé připojení Google.');
      let url;
      try { url = new URL(target); } catch { throw new GoogleError('HOST', 'Neplatná adresa.'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !HOSTS[service].includes(url.hostname)) {
        throw new GoogleError('HOST', 'Adresa mimo povolené služby Googlu.');
      }
      for (const [k, v] of Object.entries(opts.query ?? {})) for (const x of [v].flat()) if (x !== undefined && x !== null) url.searchParams.append(k, String(x));
      const method = String(opts.method ?? 'GET').toUpperCase();
      if (!allowedMethod(method, url)) throw new GoogleError('METHOD', 'Tento požadavek by u Googlu něco měnil; aplikace smí jen číst.');
      const rec = conn(service);
      if (!rec) throw new GoogleError('NOT_CONNECTED', `${LABELS[service]} není připojený.`);
      if (rec.state === 'znovu') throw new GoogleError('REAUTH', ERROR_TEXT.invalid_grant);
      paused(service);
      const since = epoch;
      const maxBytes = Math.min(opts.maxBytes ?? 8 * 1024 * 1024, 40 * 1024 * 1024);

      const send = async (token) => {
        alive(since);
        const headers = { Accept: 'application/json', ...opts.headers, Authorization: `Bearer ${token}` };
        let body;
        if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['Content-Type'] = 'application/json'; }
        try {
          return await ctx.fetch(url.href, { mode: 'public', method, headers, body, timeout: opts.timeout ?? 30_000, maxBytes, signal: opts.signal });
        } catch (e) {
          if (e?.code === 'ABORTED') throw e;
          // Příliš velká odpověď není porucha Googlu: týká se jen tohoto požadavku, připojení se nepozastaví.
          if (e?.code === 'TOO_LARGE') throw new GoogleError('TOO_LARGE', 'Odpověď Googlu je větší, než aplikace u tohoto požadavku přijme.', { maxBytes });
          throw transient(service);
        }
      };

      let res = await send(await accessToken(service));
      if (res.status === 401) {
        res = await send(await accessToken(service, true));
        if (res.status === 401) throw new GoogleError('AUTH', 'Google odmítl přístupový token.');
      }
      if (res.status === 429 || res.status >= 500 || (res.status === 403 && RATE.test(String(reasonOf(parseJson(res)) ?? '')))) {
        throw transient(service, Number(res.headers.get('retry-after')));
      }
      pause.delete(service);
      // úspěšné volání po chybě (například účet mezitím propojený s Google Health) chybu ruší
      if (res.ok && rec.state === 'chyba') await mark(service, { state: 'pripojeno', lastError: null, lastOkAt: iso(now()) }).catch(() => {});
      else if (res.ok && (!rec.lastOkAt || now() - Date.parse(rec.lastOkAt) > 3600_000)) await mark(service, { lastOkAt: iso(now()) }).catch(() => {});
      return res;
    }

    const grantedOf = (rec) => (rec?.scope ?? '').split(/\s+/).filter(Boolean);

    /** Stav pro ostatní moduly i rozhraní, bez tajných údajů. Zavřená část ops → LockedError. */
    function describe(service) {
      const rec = conn(service);
      const granted = grantedOf(rec);
      const shared = rec ? SERVICES.filter((s) => s !== service && conn(s)?.clientId === rec.clientId) : [];
      const p = live(pending, service);
      return {
        service,
        label: LABELS[service],
        purpose: PURPOSE[service],
        state: rec ? rec.state : 'nepripojeno',
        account: rec?.account ?? null,
        connectedAt: rec?.connectedAt ?? null,
        clientId: rec?.clientId ?? null,
        clientSecret: { set: !!rec?.clientSecret },
        scopes: SCOPES[service].map((scope) => ({ scope, label: SCOPE_LABELS[scope], granted: !!rec && granted.includes(scope) })),
        missing: rec ? SCOPES[service].filter((s) => !granted.includes(s)).map((s) => SCOPE_LABELS[s]) : [],
        expiresAt: rec?.expiresAt ?? null,
        expiresNote: rec?.expiresNote ?? null,
        lastError: rec?.lastError ? { ...rec.lastError, message: ERROR_TEXT[rec.lastError.code] ?? 'Google ohlásil chybu.' } : null,
        lastOkAt: rec?.lastOkAt ?? null,
        sharedWith: shared,
        // rozpracovaný pokus po zavření okna: tentýž odkaz (tentýž state a PKCE), jaký vydal začátek; tajný klíč nikdy
        pending: p ? { url: p.url, clientId: p.clientId, expiresAt: iso(p.at + PENDING_MS) } : null,
        // klient posledního pokusu, ke kterému server ještě drží tajný klíč
        retryClientId: live(attempts, service)?.clientId ?? null,
      };
    }

    function status() {
      return Object.fromEntries(SERVICES.map((s) => {
        const d = describe(s);
        return [s, { state: d.state, account: d.account, connectedAt: d.connectedAt, scopes: grantedOf(conn(s)).filter((x) => SCOPES[s].includes(x)), missing: d.missing, expiresAt: d.expiresAt }];
      }));
    }

    ctx.api.google = { request, status };

    // ───────────── trasy ─────────────

    const serviceOf = (req) => {
      const s = req.params.service;
      if (!SERVICES.includes(s)) throw new HttpError(404, 'Neznámé připojení.', { code: 'NOT_FOUND' });
      return s;
    };

    ctx.route('GET', '/api/google', async () => ({
      redirectUri: REDIRECT_URI,
      links: LINKS,
      services: SERVICES.map(describe),
    }), { comp: 'ops' });

    ctx.route('POST', '/api/google/:service/zacit', async (req) => {
      const service = serviceOf(req);
      const body = isObject(req.body) ? req.body : {};
      check(START_SCHEMA, body);
      const own = conn(service), last = live(attempts, service);
      const clientId = body.clientId ?? own?.clientId ?? last?.clientId;
      if (!clientId) throw new HttpError(422, 'Zadejte ID klienta (Client ID) z konzole Google Cloud.', { code: 'INVALID', field: 'clientId' });
      let clientSecret = typeof body.clientSecret === 'string' ? body.clientSecret : null;
      // nový začátek téhož připojení: klíč z posledního pokusu (je novější než uložený), jen pro stejné ID klienta
      if (!clientSecret && last?.clientId === clientId) clientSecret = last.clientSecret;
      // „Připojit znovu“ a druhé připojení ve stejném projektu: uložený tajný klíč téhož klienta
      if (!clientSecret) clientSecret = SERVICES.map(conn).find((r) => r?.clientId === clientId)?.clientSecret ?? null;
      if (!clientSecret) throw new HttpError(422, 'Zadejte tajný klíč klienta (Client secret).', { code: 'INVALID', field: 'clientSecret' });

      const verifier = b64url(randomBytes(48));
      const state = b64url(randomBytes(32));
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: SCOPES[service].join(' '),
        code_challenge: b64url(createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
        state,
        access_type: 'offline',
        prompt: 'consent',
      });
      const url = `${AUTH_URL}?${q}`, at = now();
      pending.set(service, { state, verifier, url, clientId, clientSecret, at });
      attempts.set(service, { clientId, clientSecret, at });
      return { url, redirectUri: REDIRECT_URI, expiresAt: iso(at + PENDING_MS) };
    }, { comp: 'ops', limit: 8 * 1024 });

    // sudo: dokončení ukládá klienta a účet, ze kterého pak čte Pošta, Kalendář a Health. Bez hesla by ukradená relace
    // nahradila připojení uživatele svým účtem Google (účinek jako chráněné odpojení) a podstrčila cizí poštu a data.
    ctx.route('POST', '/api/google/:service/dokoncit', async (req) => {
      const service = serviceOf(req);
      check(FINISH_SCHEMA, req.body);
      const p = live(pending, service);
      if (!p) {
        throw new HttpError(422, 'Žádost o připojení vypršela (platí 15 minut). Začněte připojení znovu.', { code: 'EXPIRED', field: 'url' });
      }
      const bad = (msg, code = 'INVALID') => new HttpError(422, msg, { code, field: 'url' });
      let u;
      try { u = new URL(req.body.url.trim()); } catch { throw bad('Vložte celou adresu z řádku prohlížeče. Začíná http://127.0.0.1:8421/'); }
      const back = new URL(REDIRECT_URI);
      if (u.protocol !== back.protocol || u.hostname !== back.hostname || u.port !== back.port || u.pathname !== back.pathname) {
        throw bad('Tohle není adresa, na kterou Google po souhlasu vrací. Má začínat http://127.0.0.1:8421/');
      }
      const error = u.searchParams.get('error');
      if (error) {
        pending.delete(service);
        throw bad(error === 'access_denied' ? 'Souhlas nebyl udělen. Začněte připojení znovu a na obrazovce Googlu klepněte na Pokračovat.' : 'Google připojení odmítl. Začněte znovu.', 'DENIED');
      }
      const state = u.searchParams.get('state');
      if (!state || !safeEqual(state, p.state)) throw bad('Adresa nepatří k tomuto připojení (nesouhlasí kontrolní kód). Vložte adresu z posledního souhlasu, nebo začněte znovu.', 'STATE');
      const iss = u.searchParams.get('iss');
      if (iss !== null && iss !== ISSUER) throw bad('Adresa nepochází od Googlu.', 'ISSUER');
      const code = u.searchParams.get('code');
      if (!code || code.length > 1024 || !/^[\x21-\x7e]+$/.test(code)) throw bad('V adrese chybí kód od Googlu. Zkopírujte celou adresu.');
      pending.delete(service);
      const since = epoch;

      let res;
      try {
        res = await post(TOKEN_URL, { client_id: p.clientId, client_secret: p.clientSecret, code, code_verifier: p.verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT_URI });
      } catch {
        throw new HttpError(502, 'Google teď neodpovídá. Začněte připojení znovu za chvíli.', { code: 'GOOGLE_DOWN' });
      }
      // zamčeno během výměny kódu: tokeny se nikam nezapíšou ani nezůstanou v paměti
      alive(since);
      const j = parseJson(res);
      if (!res.ok || typeof j?.access_token !== 'string') {
        if (res.status >= 500 || res.status === 429) throw new HttpError(502, 'Google teď neodpovídá. Začněte připojení znovu za chvíli.', { code: 'GOOGLE_DOWN' });
        if (j?.error === 'invalid_client' || j?.error === 'unauthorized_client') {
          attempts.delete(service); // špatný klíč se znovu nenabídne
          throw new HttpError(422, ERROR_TEXT.invalid_client, { code: 'CLIENT', field: 'url' });
        }
        throw bad('Kód od Googlu už neplatí (byl použitý nebo vypršel). Začněte připojení znovu.', 'CODE');
      }

      // Odvolání u Googlu ruší oprávnění celého projektu, tedy i ostatní připojení se stejným
      // klientem a dosavadní připojení této služby. Nutné je jen u širších oprávnění; token bez potřebných oprávnění
      // nebo bez trvalého přístupu nic neumožní a odvolá se, jen když tím nic jiného nezanikne.
      const sameClient = SERVICES.filter((s) => conn(s)?.clientId === p.clientId);
      const token = j.refresh_token || j.access_token;
      const reject = async (msg, hint, code, { always = false } = {}) => {
        if (!always && sameClient.length) throw bad(`${msg} ${hint}`, code);
        let revoked = false;
        try {
          const r = await post(REVOKE_URL, { token });
          revoked = r.ok || (r.status === 400 && parseJson(r)?.error === 'invalid_token');
        } catch { revoked = false; }
        if (!always) throw bad(`${msg} ${hint}`, code);
        if (!revoked) throw bad(`${msg} Google se nepodařilo zastihnout, proto přístup odvolejte ručně v účtu Google (Zabezpečení → Aplikace třetích stran). ${hint}`, code);
        for (const s of sameClient) await needReconnect(s, 'invalid_grant');
        const names = sameClient.map((s) => LABELS[s]).join(', ');
        const lost = sameClient.length ? ` Tím přestalo platit i dosavadní připojení ${names} ze stejného projektu; po opravě ${sameClient.length > 1 ? 'je' : 'ho'} připojte znovu.` : '';
        throw bad(`${msg} Připojení jsme u Googlu hned zrušili.${lost} ${hint}`, code);
      };
      const granted = String(j.scope ?? '').split(/\s+/).filter(Boolean);
      const extra = granted.filter((s) => !SCOPES[service].includes(s) && !HARMLESS.has(s));
      if (extra.length) {
        await reject('Google udělil širší oprávnění, než aplikace žádala.', 'Zkontrolujte projekt v Google Cloud a začněte znovu.', 'SCOPE', { always: true });
      }
      if (!granted.some((s) => SCOPES[service].includes(s))) {
        await reject('Neudělili jste žádné z potřebných oprávnění.', 'Začněte znovu a zaškrtněte všechna nabídnutá.', 'SCOPE');
      }
      if (typeof j.refresh_token !== 'string' || !j.refresh_token) {
        await reject('Google nevrátil trvalý přístup.', 'Začněte připojení znovu.', 'NO_REFRESH');
      }

      const rec = {
        id: service, service, clientId: p.clientId, clientSecret: p.clientSecret, refreshToken: j.refresh_token,
        scope: granted.join(' '), account: null, connectedAt: iso(now()), state: 'pripojeno',
        expiresAt: null, expiresNote: null, lastError: null, lastOkAt: iso(now()),
        ...(Number.isFinite(j.refresh_token_expires_in) ? expiry(j.refresh_token_expires_in) : {}),
      };
      // token do paměti dřív než zápis: změna připojení hned spouští první synchronizaci jiných modulů
      tokens.set(service, { token: j.access_token, exp: now() + (Number.isFinite(j.expires_in) ? j.expires_in * 1000 : 3600_000) - TOKEN_SLACK_MS });
      pause.delete(service);
      await col().put(rec);
      attempts.delete(service); // klíč už je uložený v připojení
      await ctx.audit('sluzba.pripojena', { service: `google.${service}` });
      await verifyAccount(service);
      return describe(service);
    }, { comp: 'ops', limit: 16 * 1024, sudo: true });

    /** Ověří účet a zjistí jeho adresu. Výpadek sítě připojení nezruší. */
    async function verifyAccount(service) {
      const target = {
        health: 'https://health.googleapis.com/v4/users/me/identity',
        calendar: 'https://www.googleapis.com/calendar/v3/users/me/calendarList/primary',
        mail: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      }[service];
      try {
        const res = await request(service, target);
        const j = parseJson(res);
        if (res.ok) {
          const account = service === 'mail' ? j?.emailAddress : service === 'calendar' ? j?.id : null;
          await mark(service, { account: typeof account === 'string' ? cleanText(account).slice(0, 200) : null });
        } else if (service === 'health' && /ACCOUNT_NOT_LINKED/.test(JSON.stringify(j?.error ?? {}))) {
          await mark(service, { state: 'chyba', lastError: { code: 'ACCOUNT_NOT_LINKED', at: iso(now()) } });
        }
      } catch (e) {
        if (e instanceof LockedError) throw e;
        ctx.log(`google: ověření účtu ${service} ${e?.code ?? e?.name}`);
      }
    }

    ctx.route('DELETE', '/api/google/:service', async (req) => {
      const service = serviceOf(req);
      const rec = conn(service);
      if (!rec) throw new HttpError(404, 'Toto připojení neexistuje.', { code: 'NOT_FOUND' });
      let revoked = false;
      try {
        const res = await post(REVOKE_URL, { token: rec.refreshToken });
        // 400 invalid_token = token už u Googlu neplatí, odvolávat není co
        revoked = res.ok || (res.status === 400 && parseJson(res)?.error === 'invalid_token');
      } catch { revoked = false; }
      await col().del(service);
      tokens.delete(service);
      pending.delete(service);
      attempts.delete(service);
      pause.delete(service);
      // Odvolání u Googlu ruší všechna oprávnění celého projektu, tedy i druhé připojení se stejným klientem.
      const shared = SERVICES.filter((s) => s !== service && conn(s)?.clientId === rec.clientId);
      if (revoked) for (const s of shared) await needReconnect(s, 'invalid_grant');
      await ctx.audit('sluzba.odpojena', { service: `google.${service}` });
      return { ok: true, revoked, affected: revoked ? shared : [], permissionsUrl: LINKS.permissions };
    }, { comp: 'ops', sudo: true });

    // ───────────── Dnes ─────────────

    ctx.today(() => {
      const out = [];
      for (const s of SERVICES) {
        const rec = conn(s);
        if (!rec) continue;
        if (rec.state === 'znovu') {
          out.push({ id: `google:znovu:${s}`, kind: 'pripojeni', title: 'Znovu připojit Google', sub: `${LABELS[s]}: přístup vypršel nebo byl odvolán. Uložená data zůstávají.`, urgency: 2, link: '#/nastaveni/google', action: { label: 'Otevřít nastavení', href: '#/nastaveni/google' } });
        } else if (rec.state === 'chyba') {
          out.push({ id: `google:chyba:${s}`, kind: 'pripojeni', title: 'Připojení Google hlásí chybu', sub: `${LABELS[s]}: ${ERROR_TEXT[rec.lastError?.code] ?? 'zkontrolujte připojení v nastavení.'}`, urgency: 1, link: '#/nastaveni/google' });
        } else if (rec.expiresAt && Date.parse(rec.expiresAt) - now() < SOON_MS) {
          out.push({ id: `google:vyprsi:${s}`, kind: 'pripojeni', title: 'Přístup ke Googlu brzy vyprší', sub: `${LABELS[s]}: platí do ${new Date(rec.expiresAt).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}. Projekt není v osobním režimu.`, urgency: 2, link: '#/nastaveni/google' });
        }
      }
      return out;
    });
  },
};
