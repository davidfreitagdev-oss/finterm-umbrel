// Nastavení: jeden záznam v části `ops`. Tajné údaje se ven vracejí jen jako {set:true|false}.
import { HttpError } from './util.js';
import { validate, assertSchema } from './schema.js';
import { registerSelfCheck } from './selfcheck.js';

const COLLECTION = 'settings';
const ID = 'settings';
const HOME_LIMIT = 64 * 1024;
const TIME = '^([01]\\d|2[0-3]):[0-5]\\d$';

const text = (maxLength, pattern) => ({ type: ['string', 'null'], maxLength, ...(pattern ? { pattern } : {}) });
const object = properties => ({ type: 'object', properties });

const CORE = {
  lockMinutes: { type: 'integer', minimum: 5, maximum: 120 },
  strict: { type: 'boolean' },
  allowLan: { type: 'boolean' },
  notify: object({
    channel: { type: 'string', enum: ['none', 'ntfy', 'telegram', 'webhook'] },
    ntfy: object({ url: text(500), topic: text(64, '^[A-Za-z0-9_-]*$'), token: { ...text(200, '^[\\x21-\\x7e]*$'), secret: true } }),
    telegram: object({ token: { ...text(100, '^(\\d+:[\\w-]+)?$'), secret: true }, chatId: text(64, '^(-?\\d+|@\\w+)?$') }),
    webhook: object({ url: text(1000) }),
    details: { type: 'boolean' },
    quietFrom: text(5, `^$|${TIME}`),
    quietTo: text(5, `^$|${TIME}`),
  }),
  me: object({ name: text(120), signature: text(2000), replyTone: { type: 'string', enum: ['vykani', 'tykani', 'neutralni'] } }),
  brief: object({ enabled: { type: 'boolean' }, time: { type: 'string', pattern: TIME } }),
  // 1 = pondělí … 7 = neděle
  weekly: object({ enabled: { type: 'boolean' }, day: { type: 'integer', minimum: 1, maximum: 7 }, time: { type: 'string', pattern: TIME } }),
  home: { type: 'object', additionalProperties: true },
};

const DEFAULTS = {
  lockMinutes: 15,
  strict: false,
  allowLan: false,
  notify: {
    channel: 'none',
    ntfy: { url: '', topic: '', token: '' },
    telegram: { token: '', chatId: '' },
    webhook: { url: '' },
    details: false,
    quietFrom: '22:00',
    quietTo: '07:00',
  },
  me: { name: '', signature: '', replyTone: 'vykani' },
  brief: { enabled: false, time: '07:00' },
  weekly: { enabled: false, day: 7, time: '18:00' },
  home: {},
};

// Změna některým z těchto směrů zeslabuje ochranu, proto chce heslo.
const WEAKER = {
  allowLan: (a, b) => !a.allowLan && b.allowLan,
  strict: (a, b) => a.strict && !b.strict,
  lockMinutes: (a, b) => b.lockMinutes > a.lockMinutes,
  details: (a, b) => !a.notify.details && b.notify.details,
  // Podrobnosti odcházejí na adresu ntfy; přesměrovat je jinam je stejné zeslabení jako je zapnout.
  detailsTarget: (a, b) => b.notify.details && detailsTarget(a) !== detailsTarget(b),
};

function detailsTarget({ notify: { channel, ntfy } }) {
  return JSON.stringify([channel, String(ntfy.url ?? '').trim().replace(/\/+$/, ''), ntfy.topic ?? '']);
}

// Cíl upozornění: adresa a přístup každého kanálu. Stejné pravidlo jako u služeb modulů: první vyplnění heslo nechce,
// přepsání nebo smazání uloženého údaje a přepnutí nastaveného kanálu jinam (i vypnutí, po němž by šlo nastavit jiný) ano.
const NOTIFY_TARGET = [['ntfy', 'url'], ['ntfy', 'topic'], ['ntfy', 'token'], ['telegram', 'token'], ['telegram', 'chatId'], ['webhook', 'url']];
const targetValue = (k, v) => { const s = String(v ?? '').trim(); return k === 'url' ? s.replace(/\/+$/, '') : s; };

/** Změny cíle upozornění [{field, change:'nastaveno'|'smazano'|'zmeneno'}], bez hodnot. */
function notifyChanges(a, b) {
  const out = [];
  const [x, y] = [a.notify.channel, b.notify.channel];
  if (x !== y) out.push({ field: 'channel', change: x === 'none' ? 'nastaveno' : y === 'none' ? 'smazano' : 'zmeneno' });
  for (const [ch, k] of NOTIFY_TARGET) {
    const was = targetValue(k, a.notify[ch]?.[k]), is = targetValue(k, b.notify[ch]?.[k]);
    if (was !== is) out.push({ field: `${ch}.${k}`, change: !was ? 'nastaveno' : !is ? 'smazano' : 'zmeneno' });
  }
  return out;
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = v => structuredClone(v);

// Údaj s takovým názvem se skryje, i když ho modul ve schématu jako tajný neoznačil.
const SECRET_NAME = /(?:token|secret|passwo?r?d|passkey|heslo|api[_-]?key)$/i;
// Klíč: samotné „key“, „…Key“ ve stylu camelCase a „…_key“/„…-key“. Slova jako monkey nebo hockey ne (malé k bez oddělovače),
// ani běžné názvy, které tajné nejsou (sortKey, publicKey …).
const KEY_NAME = /^(?:key|Key|KEY)$|[a-z\d]Key$|[_-](?:key|KEY)$/;
const NOT_SECRET_KEY = /(?:sort|group|cache|dedupe|primary|foreign|lookup|hot|shortcut|map|index|row|column|public|partition)[_-]?key$/i;
export const isSecretName = key => SECRET_NAME.test(key) || (KEY_NAME.test(key) && !NOT_SECRET_KEY.test(key));
// Adresa služby: samotné slovo v libovolné velikosti písmen (url, URL), přípona ve stylu camelCase (baseUrl, baseURL)
// nebo za oddělovačem (imap_host). Slova jako report nebo curl ne (malé písmeno bez oddělovače).
const SERVER_WORD = /^(?:url|server|host|hostname|port|scheme|protocol|address|adresa|endpoint)$/i;
const SERVER_SUFFIX = /(?:Url|URL|Host|HOST|Hostname|HOSTNAME|Port|PORT|Server|SERVER|Endpoint|ENDPOINT)$|[_-](?:url|URL|host|HOST|hostname|HOSTNAME|port|PORT|server|SERVER|endpoint|ENDPOINT)$/;
const SERVER_NAME = { test: key => SERVER_WORD.test(key) || SERVER_SUFFIX.test(key) };
const SERVICE = /^[a-z][a-z0-9-]{1,39}$/;
const FIELD_PATH = /^[A-Za-z0-9_]+(?:\[\])?(?:\.[A-Za-z0-9_]+(?:\[\])?)*$/;

const origin = v => {
  const t = String(v ?? '').trim();
  try { const u = new URL(t); return `${u.protocol}//${u.host || u.pathname}`; } catch { return t.replace(/\/+$/, '').toLowerCase(); }
};

function withDefaults(base, over) {
  if (!isObject(base) || !isObject(over)) return clone(over === undefined ? base : over);
  const out = {};
  for (const k of new Set([...Object.keys(base), ...Object.keys(over)])) out[k] = withDefaults(base[k], over[k]);
  return out;
}

/** Schéma bez vlastních značek; cesty označené `secret:true` se přidají do `secrets`. */
function stripMarks(schema, path, secrets) {
  if (!isObject(schema)) return schema;
  const { secret, ...rest } = schema;
  if (secret) secrets.add(path);
  if (rest.properties) rest.properties = Object.fromEntries(Object.entries(rest.properties).map(([k, s]) => [k, stripMarks(s, `${path}.${k}`, secrets)]));
  if (isObject(rest.items)) rest.items = stripMarks(rest.items, `${path}[]`, secrets);
  if (isObject(rest.additionalProperties)) rest.additionalProperties = stripMarks(rest.additionalProperties, `${path}.*`, secrets);
  return rest;
}

export function createSettings(ctx) {
  const secrets = new Set();
  const schemas = {};
  const defaults = clone(DEFAULTS);
  const extended = new Set();
  // oddíl → {sudo:Set(cest), service}; `home` patří modulu domácnosti i tehdy, když ho žádný modul neupřesnil
  const guarded = new Map([['home', { sudo: new Set(), service: null }]]);
  let cache = null;
  let queue = Promise.resolve();

  for (const [k, s] of Object.entries(CORE)) schemas[k] = assertSchema(stripMarks(s, k, secrets));

  ctx.collection(COLLECTION, { comp: 'ops', schema: { type: 'object', properties: { data: { type: 'object', additionalProperties: true } }, required: ['data'] } });

  const forget = () => { cache = null; };
  ctx.on(`change:${COLLECTION}`, forget);
  ctx.on('close:ops', forget);

  const isSecret = (path, key) => secrets.has(path) || isSecretName(key);

  /**
   * Modul si přidá vlastní oddíl; `home` je připravený pro domácnost a smí ho upřesnit jeden modul. `secret:true` u pole = tajný údaj.
   * Tajné údaje a adresy služeb (názvy url/host/server …, i `…Url`) mění obecné PUT /api/nastaveni jen se sudo a zapíše to do auditu.
   * `sudo:[cesty]` výslovně přidá další pole (cesta uvnitř oddílu, u seznamu `pole[].x`), `audit:'sluzba'` = pojmenovaná služba:
   * uložení tajného údaje se pak zapíše jako sluzba.pripojena, smazání jako sluzba.odpojena; ostatní změny jako nastaveni.zmena.
   */
  function extend(name, schema, defs = {}, { sudo = [], audit } = {}) {
    if (!/^[a-z][A-Za-z0-9]{1,39}$/.test(name) || extended.has(name) || (name in CORE && name !== 'home')) throw new Error(`settings.extend: oddíl ${name} nejde přidat`);
    if (schema?.type !== 'object') throw new Error('settings.extend: schéma musí být objekt');
    if (!Array.isArray(sudo) || sudo.some(p => typeof p !== 'string' || !FIELD_PATH.test(p))) throw new Error(`settings.extend: oddíl ${name} má neplatný seznam sudo`);
    if (audit !== undefined && (typeof audit !== 'string' || !SERVICE.test(audit))) throw new Error(`settings.extend: oddíl ${name} má neplatný název služby pro audit`);
    const found = new Set();
    const clean = assertSchema(stripMarks(schema, name, found));
    const { ok, errors } = validate(clean, defs);
    if (!ok) throw new Error(`settings.extend: výchozí hodnoty oddílu ${name} neodpovídají schématu (${errors[0].path})`);
    for (const p of found) secrets.add(p);
    schemas[name] = clean;
    defaults[name] = clone(defs);
    extended.add(name);
    guarded.set(name, { sudo: new Set(sudo.map(p => `${name}.${p}`)), service: audit ?? null });
    forget();
  }

  // Prázdný je i objekt bez klíčů: tak se zahodí tajný objekt (emptyLike) a maska ho hlásí jako {set:false}.
  const empty = v => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (isObject(v) && !Object.keys(v).length);
  const same = (a, b) => (empty(a) && empty(b)) || JSON.stringify(a) === JSON.stringify(b);

  /**
   * Citlivá pole oddílu: `path` ve tvaru schématu (seznam = `[]`) → {key, value}. Klíč odliší položky seznamu podle `id`,
   * jinak podle pořadí. Výslovně označené pole (sudo) se porovnává celé, i když je to objekt.
   */
  function sensitive(section, value) {
    const { sudo } = guarded.get(section);
    const out = new Map();
    const walk = (v, path, key, name) => {
      if (sudo.has(path)) { out.set(key, { path, kind: name && isSecret(path, name) ? 'secret' : 'sudo', value: v }); return; }
      // Tajný údaj nebo adresa se seznamem či objektem jako hodnotou se porovnává celý (mask ho také skryje celý).
      if ((Array.isArray(v) || isObject(v)) && name && isSecret(path, name)) { out.set(key, { path, kind: 'secret', value: v }); return; }
      if (Array.isArray(v) && name && SERVER_NAME.test(name)) { out.set(key, { path, kind: 'server', value: v }); return; }
      if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[]`, `${key}[${isObject(x) && typeof x.id === 'string' ? `id=${x.id}` : i}]`, '')); return; }
      if (isObject(v)) { for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, `${key}.${k}`, k); return; }
      if (isSecret(path, name)) out.set(key, { path, kind: 'secret', value: v });
      else if (SERVER_NAME.test(name)) out.set(key, { path, kind: 'server', value: v });
    };
    walk(value, section, section, section);
    return out;
  }

  /** Změněná citlivá pole v oddílech modulů: [{section, field, kind, change:'nastaveno'|'smazano'|'zmeneno'}], bez hodnot. */
  function sensitiveChanges(prev, next) {
    const out = [];
    for (const section of guarded.keys()) {
      if (!(section in schemas)) continue;
      const a = sensitive(section, prev[section]), b = sensitive(section, next[section]);
      for (const key of new Set([...a.keys(), ...b.keys()])) {
        const x = a.get(key), y = b.get(key);
        if (same(x?.value, y?.value)) continue;
        const { path, kind } = y ?? x;
        const change = empty(x?.value) ? 'nastaveno' : empty(y?.value) ? 'smazano' : 'zmeneno';
        out.push({ section, field: path.slice(section.length + 1).replace(/\[\]/g, ''), kind, change });
      }
    }
    return out;
  }

  const auditField = c => ctx.audit('nastaveni.zmena', { section: c.section, field: c.field.replace(/[^A-Za-z0-9_.]/g, '').slice(0, 60) || '?', change: c.change });
  // Tajný údaj oddílu s volbou `audit` zapisuje set() (každá cesta, i vlastní trasa modulu), proto ho trasa přeskočí.
  const serviceSecret = c => !!guarded.get(c.section)?.service && c.kind === 'secret';

  /** Změny citlivých polí z obecného PUT /api/nastaveni (bez hodnot). */
  async function recordSensitive(changes) {
    for (const c of changes) if (!serviceSecret(c)) await auditField(c);
  }

  /** Oddíl s volbou `audit`: vyplnění a smazání tajného údaje = připojení a odpojení služby, ať ho změní kdokoli. */
  async function recordServices(prev, next) {
    for (const c of sensitiveChanges(prev, next)) {
      if (!serviceSecret(c)) continue;
      if (c.change === 'zmeneno') await auditField(c);
      else await ctx.audit(c.change === 'nastaveno' ? 'sluzba.pripojena' : 'sluzba.odpojena', { service: guarded.get(c.section).service });
    }
  }

  function check(value) {
    const { ok, errors } = validate({ type: 'object', properties: schemas }, value);
    if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path });
    for (const [field, url] of [['notify.ntfy.url', value.notify.ntfy.url], ['notify.webhook.url', value.notify.webhook.url]]) {
      if (!url) continue;
      let u = null;
      try { u = new URL(url); } catch { /* ohlásí se níže */ }
      if (!u || !/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password) throw new HttpError(422, 'Zadejte adresu ve tvaru http://… nebo https://… bez jména a hesla.', { code: 'INVALID', field });
    }
    if (JSON.stringify(value.home).length > HOME_LIMIT) throw new HttpError(422, 'Nastavení domácnosti je příliš velké.', { code: 'INVALID', field: 'home' });
  }

  function current() {
    const stored = ctx.col(COLLECTION).get(ID)?.data ?? {};
    if (!cache) {
      const value = {};
      for (const [k, schema] of Object.entries(schemas)) {
        const merged = withDefaults(defaults[k], stored[k]);
        // oddíl uložený jinou verzí aplikace nesmí shodit celé nastavení
        value[k] = validate(schema, merged).ok ? merged : clone(defaults[k]);
      }
      cache = value;
    }
    return cache;
  }

  /** Celé nastavení včetně tajných údajů, jen pro server. Zavřená část → LockedError. */
  const get = () => clone(current());

  /** Totéž bez výjimky: null, když je část zavřená. */
  function peek() {
    try { return current(); } catch (e) { if (e?.code === 'LOCKED') return null; throw e; }
  }

  // Tajný údaj se skryje celý, i když je jeho hodnotou seznam nebo objekt ({value}, {user, pin}): vnitřní pole
  // s netajným názvem by jinak odešla v otevřeném tvaru.
  function mask(v, path = '') {
    if (Array.isArray(v)) return v.map(x => mask(x, `${path}[]`));
    if (!isObject(v)) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => {
      const p = path ? `${path}.${k}` : k;
      if (!isSecret(p, k)) return [k, mask(x, p)];
      return [k, { set: isObject(x) ? Object.keys(x).length > 0 : Array.isArray(x) ? x.length > 0 : x !== null && x !== undefined && x !== '' }];
    }));
  }

  // Uložený tajný údaj patří svému serveru: když se změní schéma, host nebo port a ve stejném požadavku
  // nepřijde nový, zahodí se, aby neodešel na cizí adresu. Jiná cesta na stejném serveru ho ponechá.
  function apply(prev, patch, path, { moved = false, keep = true } = {}) {
    const base = isObject(prev) ? prev : {};
    const here = moved || Object.keys(patch).some(k => SERVER_NAME.test(k) && !isObject(patch[k]) && origin(patch[k]) !== origin(base[k]));
    const out = keep ? { ...base } : {};
    for (const [k, v] of Object.entries(patch)) {
      const p = path ? `${path}.${k}` : k;
      if (isSecret(p, k) && (v === null || typeof v !== 'object' || 'set' in v)) {
        out[k] = isObject(v) ? (v.set && !here ? base[k] ?? '' : emptyLike(base[k])) : v ?? '';
      } else if (Array.isArray(v)) {
        const old = Array.isArray(base[k]) ? base[k] : [];
        out[k] = v.map((x, i) => (isObject(x) ? apply(x.id === undefined ? old[i] : old.find(o => o?.id === x.id), x, `${p}[]`, { moved: here, keep: false }) : x));
      } else out[k] = isObject(v) ? apply(base[k], v, p, { moved: here }) : v;
    }
    if (here) for (const [k, v] of Object.entries(out)) if (!(k in patch)) out[k] = dropSecrets(v, k, path ? `${path}.${k}` : k);
    return out;
  }

  // Prázdná hodnota stejného druhu: tajný údaj v podobě seznamu nebo objektu se zahodí celý.
  const emptyLike = x => (Array.isArray(x) ? [] : isObject(x) ? {} : '');

  function dropSecrets(v, key, path) {
    if (key && isSecret(path, key) && (Array.isArray(v) || isObject(v))) return emptyLike(v);
    if (Array.isArray(v)) return v.map(x => dropSecrets(x, '', `${path}[]`));
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dropSecrets(x, k, `${path}.${k}`)]));
    return isSecret(path, key) && v ? '' : v;
  }

  /** Sloučí část nastavení. `guard(prev, next)` smí uložení zastavit výjimkou. */
  function set(partial, guard) {
    const run = queue.then(async () => {
      if (!isObject(partial)) throw new HttpError(422, 'Neplatné nastavení.', { code: 'INVALID' });
      const prev = current();
      const unknown = Object.keys(partial).find(k => !Object.hasOwn(schemas, k));
      if (unknown !== undefined) throw new HttpError(422, 'Neznámé pole.', { code: 'INVALID', field: unknown.slice(0, 40) });
      const next = {};
      for (const k of Object.keys(schemas)) {
        next[k] = !(k in partial) ? prev[k] : isObject(partial[k]) && isObject(prev[k]) ? apply(prev[k], partial[k], k) : partial[k];
      }
      check(next);
      guard?.(prev, next);
      await ctx.col(COLLECTION).put({ id: ID, data: clone(next) });
      forget();
      await record(prev, next);
      await recordServices(prev, next);
      return get();
    });
    queue = run.then(() => {}, () => {});
    return run;
  }

  async function record(prev, next) {
    for (const [field, a, b] of [['allowLan', prev.allowLan, next.allowLan], ['strict', prev.strict, next.strict], ['lockMinutes', prev.lockMinutes, next.lockMinutes], ['details', prev.notify.details, next.notify.details]]) {
      if (a !== b) await ctx.audit('nastaveni.zabezpeceni', { field, value: b });
    }
    if (prev.notify.channel !== next.notify.channel) {
      if (prev.notify.channel !== 'none') await ctx.audit('sluzba.odpojena', { service: prev.notify.channel });
      if (next.notify.channel !== 'none') await ctx.audit('sluzba.pripojena', { service: next.notify.channel });
    }
  }

  ctx.route('GET', '/api/nastaveni', async () => mask(current()), { comp: 'ops' });
  // samokontrola provozu (práva datové složky, uživatel procesu, kód jen pro čtení, zhuštění); jen ano/ne, bez cest
  registerSelfCheck(ctx);
  // Tajný údaj nebo adresa služby v oddílu modulu: přesměrovat nebo odpojit službu z ukradené relace nesmí jít bez hesla.
  ctx.route('PUT', '/api/nastaveni', async req => {
    let touched = [], target = [];
    const saved = await set(req.body, (prev, next) => {
      if (!req.session.sudo && Object.values(WEAKER).some(f => f(prev, next))) throw new HttpError(403, 'Změna zeslabí ochranu, potvrďte ji heslem.', { code: 'SUDO' });
      target = notifyChanges(prev, next);
      const moved = target.find(c => c.change !== 'nastaveno');
      if (moved && !req.session.sudo) throw new HttpError(403, 'Změna cíle upozornění chce potvrzení heslem.', { code: 'SUDO', field: `notify.${moved.field}` });
      touched = sensitiveChanges(prev, next);
      // první vyplnění prázdného pole službu jen připojuje; přepsat nebo smazat uložený údaj chce heslo
      const strong = touched.find(c => c.change !== 'nastaveno');
      if (strong && !req.session.sudo) throw new HttpError(403, 'Změna připojení služby chce potvrzení heslem.', { code: 'SUDO', field: `${strong.section}.${strong.field}` });
    });
    await recordSensitive(touched);
    // Přepnutí kanálu zapisuje record() jako připojení a odpojení služby.
    for (const c of target) if (c.field !== 'channel') await ctx.audit('nastaveni.zmena', { section: 'notify', field: c.field, change: c.change });
    return mask(saved);
  }, { comp: 'ops' });

  return { get, set, peek, extend, masked: () => mask(current()) };
}
