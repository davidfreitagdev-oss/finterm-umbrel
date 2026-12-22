// Domácnost: jen čtení stavů z Home Assistantu přes REST (GET /api/ a GET /api/states). Nic neovládá:
// žádný POST, žádné služby, žádné automatizace. Adresa a dlouhodobý token jsou ve vlastní kolekci `homeConn` (část ops)
// a mění se jen trasou /api/domacnost/pripojeni s potvrzením heslem a zápisem do auditu; v oddílu nastavení `home`
// je jen výběr entit, takže obecná trasa /api/nastaveni adresu ani token změnit nemůže.
// Token je tajný a odchází jen na uloženou adresu. Hodnoty se drží jen v paměti, nic z Home Assistantu se neukládá.
import { HttpError, LockedError, cleanText, sha256hex } from '../util.js';
import { validate } from '../schema.js';

export const DEFAULT_URL = 'http://10.21.0.1:8123';
const ENTITY = '^[a-z0-9_]{1,64}\\.[a-z0-9_]{1,190}$';
const ENTITY_RE = new RegExp(ENTITY);
const MAX_ENTITIES = 60;
const MAX_STATES = 5000;
const CACHE_MS = 20_000;
const TIMEOUT = 10_000;
const MAX_BYTES = 16 * 1024 * 1024;
const STALE_MS = 24 * 3_600_000;
const PATHS = new Set(['api/', 'api/states']); // nic jiného se na Home Assistant nikdy neposílá

const TOKEN = { type: 'string', maxLength: 1000, pattern: '^[\\x21-\\x7e]*$' };
const CONN = 'homeConn';
const CONN_ID = 'homeassistant';
// adresa a token: jen přes vlastní trasy se sudo a auditem (obecná trasa nastavení k nim nemá přístup)
const CONN_SCHEMA = {
  type: 'object',
  properties: { url: { type: 'string', minLength: 1, maxLength: 300 }, token: TOKEN, connectedAt: { type: ['string', 'null'], format: 'datetime' } },
  required: ['url', 'token'],
};
// oddíl nastavení `home`: jen výběr entit (additionalProperties:false → `url` ani `token` sem nejde zapsat)
const HOME = {
  type: 'object',
  properties: {
    entities: { type: 'array', maxItems: MAX_ENTITIES, items: { type: 'object', properties: { id: { type: 'string', pattern: ENTITY }, label: { type: ['string', 'null'], maxLength: 80 } }, required: ['id'] } },
  },
};
const CONNECT = { type: 'object', properties: { url: { type: 'string', minLength: 1, maxLength: 300 }, token: { ...TOKEN, type: ['string', 'null'] } }, required: ['url'] };
const TEST = { type: 'object', properties: { url: { type: ['string', 'null'], maxLength: 300 }, token: { ...TOKEN, type: ['string', 'null'] } } };
const PICK = { type: 'object', properties: { entities: HOME.properties.entities }, required: ['entities'] };

// binary_sensor: text pro stav on / off podle device_class
const BINARY = {
  door: ['otevřeno', 'zavřeno'], window: ['otevřeno', 'zavřeno'], opening: ['otevřeno', 'zavřeno'], garage_door: ['otevřeno', 'zavřeno'],
  motion: ['pohyb', 'klid'], occupancy: ['obsazeno', 'volno'], presence: ['přítomen', 'nepřítomen'], moisture: ['vlhko', 'sucho'],
  smoke: ['kouř', 'v pořádku'], gas: ['plyn', 'v pořádku'], carbon_monoxide: ['oxid uhelnatý', 'v pořádku'], safety: ['nebezpečí', 'v pořádku'],
  problem: ['problém', 'v pořádku'], tamper: ['manipulace', 'v pořádku'], heat: ['horko', 'v pořádku'], cold: ['zima', 'v pořádku'],
  battery: ['slabá baterie', 'baterie v pořádku'], battery_charging: ['nabíjí se', 'nenabíjí se'], connectivity: ['připojeno', 'odpojeno'],
  lock: ['odemčeno', 'zamčeno'], plug: ['zapojeno', 'odpojeno'], power: ['napájení', 'bez napájení'], light: ['světlo', 'tma'],
  vibration: ['vibrace', 'klid'], sound: ['zvuk', 'ticho'], running: ['běží', 'neběží'], update: ['aktualizace', 'aktuální'], moving: ['pohybuje se', 'stojí'],
};
const COMMON = {
  on: 'zapnuto', off: 'vypnuto', unavailable: 'nedostupné', unknown: 'neznámé', home: 'doma', not_home: 'pryč', open: 'otevřeno', closed: 'zavřeno',
  opening: 'otevírá se', closing: 'zavírá se', locked: 'zamčeno', unlocked: 'odemčeno', jammed: 'zaseknuto', playing: 'hraje', paused: 'pozastaveno',
  idle: 'nečinné', standby: 'pohotovost', heat: 'topení', cool: 'chlazení', auto: 'automaticky', heat_cool: 'topení i chlazení', dry: 'vysoušení',
  fan_only: 'ventilace', above_horizon: 'nad obzorem', below_horizon: 'pod obzorem', cleaning: 'uklízí', docked: 'v doku', returning: 'vrací se',
  charging: 'nabíjí', discharging: 'vybíjí', armed_away: 'zajištěno (pryč)', armed_home: 'zajištěno (doma)', armed_night: 'zajištěno (noc)',
  disarmed: 'odjištěno', triggered: 'poplach', pending: 'čeká', arming: 'zajišťuje se',
};
// stav „on“ u těchto tříd je fakt, který stojí za řádek v Dnes (nic se nehodnotí ani nespouští)
const ALARM = new Set(['smoke', 'gas', 'carbon_monoxide', 'moisture', 'safety', 'problem', 'tamper', 'heat']);

const txt = (v, max) => {
  if (v === null || v === undefined || typeof v === 'object') return null;
  const s = cleanText(String(v)).replace(/\s+/g, ' ').trim();
  return s ? [...s].slice(0, max).join('') : null;
};
const iso = v => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const latest = (...vs) => vs.map(iso).filter(Boolean).sort().at(-1) ?? null;

class HaError extends Error {
  constructor(code, message) { super(message); this.name = 'HaError'; this.code = code; }
}

const FETCH_TEXT = {
  TIMEOUT: 'Home Assistant neodpověděl do 10 sekund.',
  NETWORK: 'Spojení s Home Assistantem se nepodařilo. Zkontrolujte adresu a že Home Assistant běží.',
  BAD_URL: 'Adresa Home Assistantu není platná.',
  TOO_LARGE: 'Odpověď Home Assistantu je příliš velká.',
  BLOCKED: 'Adresa Home Assistantu je zablokovaná.',
};

/** Základ adresy: jen http(s), bez jména a hesla, dotazu a kotvy; „…/api“ na konci se ořízne. Neplatná → null. */
export function baseUrl(raw) {
  let u;
  try { u = new URL(String(raw ?? '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password || u.search || u.hash) return null;
  u.pathname = `${u.pathname.replace(/\/+$/, '').replace(/\/api$/, '')}/`;
  return u;
}
const shown = u => u.href.replace(/\/$/, '');

function normState(s) {
  if (!s || typeof s !== 'object' || typeof s.entity_id !== 'string' || !ENTITY_RE.test(s.entity_id)) return null;
  const a = s.attributes && typeof s.attributes === 'object' && !Array.isArray(s.attributes) ? s.attributes : {};
  const raw = typeof s.state === 'string' ? s.state.trim() : typeof s.state === 'number' ? String(s.state) : null;
  const value = raw !== null && /^-?\d{1,15}(\.\d{1,10})?$/.test(raw) ? Number(raw) : null;
  return {
    id: s.entity_id, name: txt(a.friendly_name, 120) ?? s.entity_id, domain: s.entity_id.split('.')[0], state: txt(raw, 255),
    value: Number.isFinite(value) ? value : null, unit: txt(a.unit_of_measurement, 20), deviceClass: txt(a.device_class, 40),
    lastChanged: iso(s.last_changed), lastSeen: latest(s.last_changed, s.last_updated, s.last_reported),
  };
}

/** Text stavu pro dlaždici; číselná hodnota a čas text nepotřebují. */
function stateText(st) {
  if (!st || st.state === null) return null;
  if (st.value !== null && !['unavailable', 'unknown'].includes(st.state)) return null;
  if (st.domain === 'binary_sensor' && (st.state === 'on' || st.state === 'off')) {
    const pair = BINARY[st.deviceClass];
    if (pair) return st.state === 'on' ? pair[0] : pair[1];
  }
  return COMMON[st.state] ?? st.state;
}

function check(schema, value) {
  const { ok, errors } = validate(schema, value);
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path || null });
}

export default {
  name: 'domacnost',
  init(ctx) {
    ctx.settings.extend('home', HOME, { entities: [] });
    const conns = ctx.collection(CONN, { comp: 'ops', schema: CONN_SCHEMA });

    let cache = null; // {key, states: Map|null, okAt, tryAt, error, count}
    let inflight = null;
    /** Připojení (adresa, token) z vlastní kolekce a výběr entit z nastavení. Zavřená část → LockedError. */
    const home = () => {
      const rec = conns.get(CONN_ID);
      return { url: rec?.url || DEFAULT_URL, token: rec?.token ?? '', entities: ctx.settings.get().home.entities ?? [] };
    };
    const saveConn = async ({ url, token, connectedAt }) => { await conns.put({ id: CONN_ID, url, token, connectedAt: connectedAt ?? null }); };

    /** Jediné místo, odkud jde požadavek na Home Assistant: GET na jednu ze dvou pevných cest. */
    async function haGet(path, { url, token }) {
      if (!PATHS.has(path)) throw new Error('domacnost: nepovolená cesta');
      const base = baseUrl(url);
      if (!base) throw new HaError('BAD_URL', FETCH_TEXT.BAD_URL);
      if (!token) throw new HaError('NO_TOKEN', 'Chybí dlouhodobý token.');
      let res;
      try {
        res = await ctx.fetch(new URL(path, base).href, { mode: 'configured', method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, timeout: TIMEOUT, maxBytes: MAX_BYTES });
      } catch (e) {
        throw new HaError(FETCH_TEXT[e?.code] ? e.code : 'NETWORK', FETCH_TEXT[e?.code] ?? FETCH_TEXT.NETWORK);
      }
      if (res.status === 401 || res.status === 403) throw new HaError('TOKEN', 'Home Assistant token nepřijal. Vytvořte nový dlouhodobý token a uložte ho.');
      if (res.status === 404) throw new HaError('NOT_HA', 'Na této adrese neodpovídá rozhraní Home Assistantu.');
      if (res.status >= 300 && res.status < 400) throw new HaError('REDIRECT', 'Adresa přesměrovává jinam. Zadejte přímou adresu Home Assistantu.');
      if (!res.ok) throw new HaError('HTTP', `Home Assistant odpověděl chybou ${res.status}.`);
      try { return await res.json(); } catch { throw new HaError('NOT_HA', 'Odpověď nepřišla od Home Assistantu.'); }
    }

    const cacheKey = ({ url, token }) => sha256hex(`${baseUrl(url)?.href ?? ''}\n${token}`);

    /** Stavy všech entit, nejvýš jednou za 20 s; chyba se zapamatuje vedle posledních známých hodnot. */
    function refresh({ force = false } = {}) {
      const conn = home();
      if (!conn.token) return Promise.resolve(null);
      const key = cacheKey(conn);
      if (cache && cache.key !== key) cache = null;
      if (!force && cache && ctx.clock() - cache.tryAt < CACHE_MS) return Promise.resolve(cache);
      inflight ??= (async () => {
        const at = ctx.clock();
        try {
          const list = await haGet('api/states', conn);
          if (!Array.isArray(list)) throw new HaError('NOT_HA', 'Odpověď nepřišla od Home Assistantu.');
          const states = new Map();
          for (const s of list.slice(0, MAX_STATES)) { const n = normState(s); if (n) states.set(n.id, n); }
          cache = { key, states, okAt: at, tryAt: at, error: null, count: list.length };
        } catch (e) {
          if (!(e instanceof HaError)) throw e;
          ctx.log(`domacnost: ${e.code}`);
          const prev = cache?.key === key ? cache : null;
          cache = { key, states: prev?.states ?? null, okAt: prev?.okAt ?? null, tryAt: at, error: { code: e.code, message: e.message }, count: prev?.count ?? null };
        }
        return cache;
      })().finally(() => { inflight = null; });
      return inflight;
    }

    function tile(sel, st) {
      const now = ctx.clock();
      if (!st) return { id: sel.id, name: sel.label || sel.id, domain: sel.id.split('.')[0], found: false, value: null, unit: null, text: 'v Home Assistantu nenalezeno', time: null, lastChanged: null, lastSeen: null, available: false, stale: false };
      const time = st.deviceClass === 'timestamp' && iso(st.state) ? iso(st.state) : null;
      const available = !['unavailable', 'unknown'].includes(st.state);
      return {
        id: st.id, name: sel.label || st.name, domain: st.domain, found: true, value: available ? st.value : null, unit: st.unit, deviceClass: st.deviceClass,
        text: time ? null : stateText(st), time, lastChanged: st.lastChanged, lastSeen: st.lastSeen, available,
        stale: !!st.lastSeen && now - Date.parse(st.lastSeen) > STALE_MS && st.value !== null,
      };
    }

    /** Stav připojení pro Nastavení: adresa, zda je token uložený (nikdy token sám) a výběr entit. Nic se neposílá. */
    ctx.route('GET', '/api/domacnost/pripojeni', async () => {
      const conn = home();
      return { url: conn.url, token: { set: !!conn.token }, connected: !!conn.token, entities: conn.entities };
    }, { comp: 'ops' });

    ctx.route('GET', '/api/domacnost', async req => {
      const conn = home();
      const out = { url: conn.url, connected: !!conn.token, entities: conn.entities, tiles: [], okAt: null, checkedAt: null, error: null };
      if (!conn.token || !conn.entities.length) return out;
      const c = await refresh({ force: req.query.get('obnovit') === '1' });
      return {
        ...out, tiles: c?.states ? conn.entities.map(e => tile(e, c.states.get(e.id))) : [],
        okAt: c?.okAt ? new Date(c.okAt).toISOString() : null, checkedAt: c?.tryAt ? new Date(c.tryAt).toISOString() : null, error: c?.error ?? null,
      };
    }, { comp: 'ops' });

    ctx.route('GET', '/api/domacnost/entity', async req => {
      const conn = home();
      if (!conn.token) throw new HttpError(422, 'Nejdřív připojte Home Assistant.', { code: 'NOT_CONNECTED' });
      const c = await refresh({ force: req.query.get('obnovit') === '1' });
      if (!c?.states) throw new HttpError(502, c?.error?.message ?? 'Home Assistant neodpověděl.', { code: c?.error?.code ?? 'HA' });
      const items = [...c.states.values()].sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name, 'cs'))
        .map(st => ({ id: st.id, name: st.name, domain: st.domain, value: st.value, unit: st.unit, text: stateText(st), deviceClass: st.deviceClass }));
      return { items, total: c.count, error: c.error };
    }, { comp: 'ops' });

    /** Zkouška spojení: GET /api/ a GET /api/states. Uložený token jde jen na uloženou adresu. */
    ctx.route('POST', '/api/domacnost/zkouska', async req => {
      const body = req.body ?? {};
      check(TEST, body);
      const conn = home();
      const url = body.url || conn.url;
      if (!baseUrl(url)) return { ok: false, code: 'BAD_URL', message: 'Zadejte adresu ve tvaru http://10.21.0.1:8123 (bez jména, hesla a dotazu).' };
      const same = baseUrl(url).href === baseUrl(conn.url)?.href;
      // neuložená adresa chce heslo stejně jako její uložení: bez něj by ukradená relace posílala GET s vlastní hlavičkou
      // Authorization na libovolnou vnitřní adresu a z odpovědi (stav, počet prvků, chyba sítě) zkoumala síť
      if (!same && !req.session?.sudo) throw new HttpError(403, 'Zkouška jiné adresy chce potvrzení heslem.', { code: 'SUDO' });
      const token = body.token || (same ? conn.token : '');
      if (!token) return { ok: false, code: 'NO_TOKEN', message: same ? 'Zadejte dlouhodobý token.' : 'Pro jinou adresu zadejte token znovu; uložený token se na jinou adresu neposílá.' };
      try {
        const api = await haGet('api/', { url, token });
        if (!api || typeof api !== 'object' || typeof api.message !== 'string') return { ok: false, code: 'NOT_HA', message: 'Odpověď nepřišla od Home Assistantu.' };
        const states = await haGet('api/states', { url, token });
        const count = Array.isArray(states) ? states.length : null;
        return { ok: true, code: 'OK', count, message: count === null ? 'Spojení funguje.' : `Spojení funguje. Home Assistant hlásí ${count} ${count === 1 ? 'entitu' : count >= 2 && count <= 4 ? 'entity' : 'entit'}.` };
      } catch (e) {
        if (!(e instanceof HaError)) throw e;
        return { ok: false, code: e.code, message: e.message };
      }
    }, { comp: 'ops' });

    /** Uložení adresy a tokenu (potvrzení heslem). Jiná adresa bez nového tokenu = token se zahodí. */
    ctx.route('PUT', '/api/domacnost/pripojeni', async req => {
      check(CONNECT, req.body);
      const base = baseUrl(req.body.url);
      if (!base || shown(base).length > 300) throw new HttpError(422, 'Zadejte adresu ve tvaru http://10.21.0.1:8123 (bez jména, hesla a dotazu).', { code: 'INVALID', field: 'url' });
      const before = home();
      const rec = conns.get(CONN_ID);
      // uložený token patří své adrese: na jinou adresu (jiný server nebo cesta) bez nového tokenu se zahodí
      const same = baseUrl(before.url)?.href === base.href;
      const token = req.body.token || (same ? before.token : '');
      await saveConn({ url: shown(base), token, connectedAt: req.body.token ? new Date(ctx.clock()).toISOString() : token ? rec?.connectedAt : null });
      cache = null;
      const after = home();
      if (req.body.token) await ctx.audit('sluzba.pripojena', { service: 'homeassistant' });
      else if (before.token && !after.token) await ctx.audit('sluzba.odpojena', { service: 'homeassistant' });
      return { url: after.url, connected: !!after.token, entities: after.entities, tokenDropped: !!before.token && !after.token };
    }, { comp: 'ops', sudo: true });

    ctx.route('DELETE', '/api/domacnost/pripojeni', async () => {
      const before = home();
      const had = !!before.token;
      await saveConn({ url: before.url, token: '', connectedAt: null });
      cache = null;
      if (had) await ctx.audit('sluzba.odpojena', { service: 'homeassistant' });
      return { ok: true, connected: false };
    }, { comp: 'ops', sudo: true });

    ctx.route('PUT', '/api/domacnost/vyber', async req => {
      check(PICK, req.body);
      const seen = new Set();
      const entities = req.body.entities.filter(e => !seen.has(e.id) && seen.add(e.id)).map(e => ({ id: e.id, label: txt(e.label, 80) }));
      await ctx.settings.set({ home: { entities } });
      return { entities: home().entities };
    }, { comp: 'ops' });

    ctx.today(() => {
      let conn;
      try { conn = home(); } catch (e) { if (e instanceof LockedError || e?.code === 'LOCKED') return []; throw e; }
      if (!conn.token || !cache || cache.key !== cacheKey(conn)) return [];
      const out = [];
      if (cache.error) {
        out.push({ id: 'domacnost:spojeni', kind: 'pripojeni', title: 'Home Assistant neodpovídá', sub: `${cache.error.message} Domácnost ukazuje poslední známé hodnoty.`, at: new Date(cache.tryAt).toISOString(), urgency: 1, link: '#/domacnost' });
      }
      if (cache.states && ctx.clock() - cache.okAt < 3_600_000) {
        for (const sel of conn.entities) {
          const st = cache.states.get(sel.id);
          if (!st || st.domain !== 'binary_sensor' || st.state !== 'on' || !ALARM.has(st.deviceClass)) continue;
          out.push({ id: `domacnost:${st.id}`, kind: 'varovani', title: `${txt(sel.label, 80) || st.name}: ${stateText(st)}`, sub: 'Hlásí Home Assistant. Aplikace nic neovládá, jen ukazuje stav.', at: st.lastChanged, urgency: 3, link: '#/domacnost' });
        }
      }
      return out;
    });

    ctx.every('domacnost.stav', 15, async () => {
      const conn = home();
      if (conn.token && conn.entities.length) await refresh({ force: true });
    }, { comp: 'ops' });
    ctx.on('close:ops', () => { cache = null; });
  },
};
