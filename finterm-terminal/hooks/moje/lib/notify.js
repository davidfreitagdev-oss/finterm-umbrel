// Upozornění přes ntfy, Telegram a webhook. Ve výchozím stavu odchází jen obecný text bez obsahu a jmen.
import { isIP } from 'node:net';
import { isPrivateIp } from './fetch.js';

const APP_TITLE = 'Moje';
const SOURCE = 'moje';
const TIMEOUT_MS = 10_000;
const MAX_REPLY_BYTES = 64 * 1024;
const DEDUPE_MS = 12 * 3600_000;
const FLUSH_MS = 60_000;
const FLUSH_TRIES = 5;
const MAX_LINES = 10;
const MAX_DEFERRED = 200;
// ntfy delší zprávu než 4 096 bajtů změní na přílohu, Telegram ji odmítne.
const MAX_MESSAGE_BYTES = 3900;
// Odložená upozornění se zapečetí do části ops, aby přežila restart (jen obecný text, bez názvu a podrobností).
export const SEALED_NOTIFY = 'notify.deferred';
const REASONS = { sent: null, failed: 'error', duplicate: 'duplicate', deferred: 'quiet', off: 'no-channel', locked: 'locked', stopped: 'disabled' };
const outcome = (status, results = []) => ({ sent: status === 'sent', reason: REASONS[status], status, results });

const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const line = (v, max) => text(v).replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, max);
const block = (v, max) => text(v).replace(/\r\n?/g, '\n').replace(/[^\P{C}\n]/gu, ' ').slice(0, max);

export const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

function clip(s, maxBytes = MAX_MESSAGE_BYTES) {
  if (Buffer.byteLength(s) <= maxBytes) return s;
  let out = '';
  let size = 3;
  for (const ch of s) {
    size += Buffer.byteLength(ch);
    if (size > maxBytes) break;
    out += ch;
  }
  return `${out}…`;
}

function webUrl(value) {
  try {
    const url = new URL(text(value));
    return /^https?:$/.test(url.protocol) && url.hostname && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

// Vlastní server = adresa mimo veřejný internet. U veřejné domény nejde poznat, komu patří, proto se nepočítá.
export function isOwnServer(value) {
  const url = webUrl(value);
  if (!url) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (isIP(host)) return isPrivateIp(host);
  return !host.includes('.') || /\.(ts\.net|local|lan|internal|home\.arpa|localhost)$/.test(host);
}

// Tiché hodiny mohou přecházet přes půlnoc; čas konce už tichý není.
export function inQuietHours(quiet, ts) {
  if (!quiet || quiet.enabled === false || !isTime(quiet.from) || !isTime(quiet.to) || quiet.from === quiet.to) return false;
  const now = timeFormat.format(ts);
  return quiet.from < quiet.to ? now >= quiet.from && now < quiet.to : now >= quiet.from || now < quiet.to;
}

export function createNotify(ctx) {
  const { clock } = ctx;
  const sent = new Map();
  let deferred = [];
  let timer = null;
  let flushing = null;
  let stopped = false;

  async function settings() {
    try {
      return await ctx.settings.get();
    } catch (err) {
      if (err?.code !== 'LOCKED') ctx.log(`notify: nastavení ${err?.code ?? err?.name ?? 'ERR'}`);
      return null;
    }
  }

  function channels(all) {
    const out = [];
    const ntfy = webUrl(all.ntfy?.url);
    if (ntfy) {
      const auth = text(all.ntfy.token) ? { Authorization: `Bearer ${text(all.ntfy.token)}` } : {};
      out.push({
        name: 'ntfy',
        url: ntfy.href,
        mode: 'configured',
        build: ({ title, message, high }) => ({
          headers: { Title: encodeHeader(title), Priority: high ? '4' : '3', Tags: 'bell', ...auth },
          body: message,
        }),
      });
    }
    const token = text(all.telegram?.token);
    const chat = line(String(all.telegram?.chat ?? ''), 100);
    // Token se vkládá do adresy, proto jen v přesném tvaru, který Telegram vydává.
    if (/^\d+:[\w-]+$/.test(token) && chat) {
      out.push({
        name: 'telegram',
        url: `https://api.telegram.org/bot${token}/sendMessage`,
        mode: 'public',
        build: ({ title, message }) => ({
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chat, text: `${title}\n${message}`, disable_web_page_preview: true }),
        }),
      });
    }
    const hook = webUrl(all.webhook?.url);
    if (hook) {
      out.push({
        name: 'webhook',
        url: hook.href,
        mode: 'configured',
        build: ({ title, message }) => ({
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: SOURCE, title, message, ts: clock() }),
        }),
      });
    }
    return out;
  }

  // Chyba se vrací jen jako kód: text chyby by mohl obsahovat adresu s tokenem.
  async function post({ name: channel, url, mode }, request) {
    const abort = new AbortController();
    let deadline;
    const limit = new Promise((_, reject) => {
      deadline = setTimeout(() => {
        abort.abort();
        reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
      }, TIMEOUT_MS);
    });
    try {
      const res = await Promise.race([
        ctx.fetch(url, { mode, method: 'POST', timeout: TIMEOUT_MS, maxBytes: MAX_REPLY_BYTES, signal: abort.signal, ...request }),
        limit,
      ]);
      const ok = res.status >= 200 && res.status < 300;
      if (!ok) ctx.log(`notify: ${channel} odpověděl ${res.status}`);
      return { channel, ok, status: res.status, error: ok ? null : 'HTTP' };
    } catch (err) {
      const error = String(err?.code ?? err?.name ?? 'ERR').replace(/[^\w-]/g, '').slice(0, 40);
      ctx.log(`notify: ${channel} ${error}`);
      return { channel, ok: false, status: null, error };
    } finally {
      clearTimeout(deadline);
    }
  }

  async function send(all, items) {
    const detailed = all.notify?.details === true && isOwnServer(all.ntfy?.url);
    const high = items.some((i) => i.high);
    const plain = compose(items, false);
    return Promise.all(channels(all).map((ch) => {
      const content = detailed && ch.name === 'ntfy' ? compose(items, true) : plain;
      return post(ch, ch.build({ ...content, high }));
    }));
  }

  function compose(items, detailed) {
    if (detailed && items.length === 1) {
      const [i] = items;
      return { title: i.title || APP_TITLE, message: clip([i.body, i.detail].filter(Boolean).join('\n')) };
    }
    const lines = [...new Set(items.map((i) => (detailed
      ? [i.title && i.title !== i.body ? `${i.title}: ${i.body}` : i.body, i.detail].filter(Boolean).join('\n')
      : i.body)))];
    const rest = lines.length - MAX_LINES;
    if (rest > 0) lines.splice(MAX_LINES, rest, `a další (${rest})`);
    return { title: APP_TITLE, message: clip(lines.join('\n')) };
  }

  function prune() {
    for (const [key, until] of sent) if (until <= clock()) sent.delete(key);
  }

  function arm() {
    if (timer || stopped || !deferred.length) return;
    timer = setInterval(() => { flush().catch((err) => ctx.log(`notify: ${err?.code ?? err?.name ?? 'ERR'}`)); }, FLUSH_MS);
    timer.unref?.();
  }

  /* --- zapečetěná fronta: přežije restart --- */

  // Zapečetění i úklid schránky po jednom, aby úklid nepovažoval právě zapečetěnou položku za cizí.
  let sealing = Promise.resolve();
  const exclusive = (fn) => {
    const run = sealing.then(fn);
    sealing = run.then(() => {}, () => {});
    return run;
  };
  // Zapečetěné položky, které už odešly nebo je nahradilo novější znění; při úklidu se ze schránky smažou.
  const finished = new Set();
  const canSeal = () => typeof ctx.vault?.seal === 'function' && typeof ctx.vault?.drainInbox === 'function';

  function persist(item) {
    if (!canSeal()) return Promise.resolve();
    return exclusive(async () => {
      // Jen obecný text a klíč: název a podrobnosti mohou pocházet z obsahu, do schránky nepatří.
      item.sealId = await ctx.vault.seal('ops', SEALED_NOTIFY, { kind: item.kind, body: item.body, high: item.high, key: item.key, window: item.window, at: item.at });
      if (!deferred.includes(item)) finished.add(item.sealId);
    }).catch((err) => ctx.log(`notify: zapečetění ${err?.code ?? err?.name ?? 'ERR'}`));
  }

  function retire(items) {
    for (const i of items) if (i.sealId) finished.add(i.sealId);
  }

  const revive = (obj) => {
    const body = line(obj?.body, 300);
    if (!body) return null;
    return {
      kind: line(obj.kind, 60) || 'upozorneni', title: '', body, detail: '', high: obj.high === true,
      key: typeof obj.key === 'string' ? obj.key.slice(0, 500) : null, window: Number.isFinite(obj.window) && obj.window > 0 ? obj.window : DEDUPE_MS, tries: 0,
      at: Number.isFinite(obj.at) ? obj.at : 0,
    };
  };

  /** Načte zapečetěná upozornění z minulého běhu a smaže ze schránky ta, která už odešla. Chce otevřenou část ops. */
  function syncSealed() {
    if (!canSeal()) return Promise.resolve();
    return exclusive(async () => {
      // Druhé kolo smaže položky, které v prvním nahradilo novější znění se stejným klíčem.
      for (let pass = 0; pass < 2; pass++) {
        const live = new Set(deferred.map((i) => i.sealId).filter(Boolean));
        let again = false;
        await ctx.vault.drainInbox('ops', async (_type, obj, { id }) => {
          if (live.has(id)) return false;
          if (finished.delete(id)) return true;
          const item = stopped ? null : revive(obj);
          if (!item) return true;
          const same = item.key ? deferred.findIndex((d) => d.key === item.key) : -1;
          if (same >= 0) {
            // platí novější znění
            if (deferred[same].at > item.at) return true;
            if (deferred[same].sealId) { finished.add(deferred[same].sealId); again = true; }
            deferred[same] = item;
          } else deferred.push(item);
          item.sealId = id;
          live.add(id);
          return false;
        }, { types: [SEALED_NOTIFY] });
        if (!again) break;
      }
      arm();
    }).catch((err) => { if (err?.code !== 'LOCKED') ctx.log(`notify: schránka ${err?.code ?? err?.name ?? 'ERR'}`); });
  }

  /** Je teď (nebo v čase `ts`) tichá doba podle nastavení? Zavřené nastavení = false. */
  function quiet(ts = clock()) {
    try {
      const all = ctx.settings.get();
      return inQuietHours(all?.notify?.quiet, ts);
    } catch {
      return false;
    }
  }

  // Výsledek {sent, reason, status, results}. reason: null (odesláno) | 'quiet' (odloženo do konce tiché doby) |
  // 'no-channel' | 'duplicate' | 'locked' (nastavení je v zavřené části) | 'error' | 'disabled' (server končí).
  // status (sent | failed | duplicate | deferred | off | locked | stopped) zůstává kvůli starším volajícím.
  // Neúspěšné odeslání se do okna `dedupe` nepočítá, volající ho může zopakovat.
  async function notify(kind, { title, body, detail, dedupe, dedupeMs = DEDUPE_MS, priority } = {}) {
    const item = {
      kind: String(kind), title: line(title, 120), body: line(body, 300), detail: block(detail, 2000), high: priority === 'high', key: null, window: dedupeMs, tries: 0, at: clock(),
    };
    if (!item.body) throw new TypeError('notify: chybí body');
    if (stopped) return outcome('stopped');
    const all = await settings();
    if (!all) return outcome('locked');
    if (!channels(all).length) return outcome('off');

    prune();
    if (dedupe !== undefined && dedupe !== null) item.key = `${item.kind}\n${dedupe}`;
    if (inQuietHours(all.notify?.quiet, clock())) {
      // Ve frontě na ráno platí poslední znění; klíč odeslaný už před tichými hodinami se nezařadí.
      const same = item.key ? deferred.findIndex((d) => d.key === item.key) : -1;
      const dropped = [];
      if (same >= 0) {
        dropped.push(deferred[same]);
        deferred[same] = item;
      } else if (item.key && sent.has(item.key)) return outcome('duplicate');
      else deferred.push(item);
      if (deferred.length > MAX_DEFERRED) dropped.push(deferred.shift());
      retire(dropped);
      arm();
      await persist(item);
      if (dropped.some((i) => i.sealId)) await syncSealed();
      return outcome('deferred');
    }
    if (item.key) {
      if (sent.has(item.key)) return outcome('duplicate');
      sent.set(item.key, clock() + item.window);
    }
    const results = await send(all, [item]);
    const ok = results.some((r) => r.ok);
    if (!ok && item.key) sent.delete(item.key);
    return outcome(ok ? 'sent' : 'failed', results);
  }

  // Po konci tichých hodin odejdou všechna odložená upozornění jako jedno.
  function flush() {
    flushing ??= flushNow().finally(() => { flushing = null; });
    return flushing;
  }

  async function flushNow() {
    if (!deferred.length) return;
    const all = await settings();
    if (!all || inQuietHours(all.notify?.quiet, clock())) return;
    const batch = deferred;
    deferred = [];
    let done = batch;
    if (channels(all).length && batch.length) {
      prune();
      for (const i of batch) if (i.key) sent.set(i.key, clock() + i.window);
      const results = await send(all, batch);
      if (!results.some((r) => r.ok)) {
        for (const i of batch) {
          if (i.key) sent.delete(i.key);
          i.tries += 1;
        }
        const again = batch.filter((i) => i.tries < FLUSH_TRIES);
        if (again.length < batch.length) ctx.log(`notify: neodesláno ${batch.length - again.length} odložených upozornění`);
        done = batch.filter((i) => !again.includes(i));
        deferred = [...again, ...deferred];
      }
    }
    // Bez kanálu (uživatel upozornění vypnul) se odložená zahodí i ze schránky.
    retire(done);
    if (done.length) await syncSealed();
    if (!deferred.length) {
      clearInterval(timer);
      timer = null;
    }
  }

  // Zapečetěná upozornění zůstanou ve schránce a odejdou po příštím otevření části ops.
  function stop() {
    stopped = true;
    clearInterval(timer);
    timer = null;
    deferred = [];
  }

  // Podrobnosti mohou pocházet z obsahu zavřené části, obecný text ne.
  const forget = () => { for (const i of deferred) { i.title = ''; i.detail = ''; } };
  for (const comp of ['ops', 'private', 'all']) ctx.on(`close:${comp}`, forget);
  ctx.on('open:ops', async () => {
    await syncSealed();
    await flush().catch((err) => ctx.log(`notify: ${err?.code ?? err?.name ?? 'ERR'}`));
  });

  return Object.assign(notify, { flush, stop, quiet, status: () => ({ deferred: deferred.length }) });
}
