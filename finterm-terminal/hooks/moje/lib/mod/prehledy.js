// Přehledy: ranní upozornění jen s počty (a pohybem portfolia z FinTermu), týdenní a měsíční přehled s historií.
// Uložený přehled obsahuje jen data z části ops; výdaje ze soukromé části se dopočítají až při otevření přehledu.
import { HttpError, LockedError, addDays, addMonths, localDay, zonedToUtc } from '../util.js';
import { check, delivered, notifyStatus, shortDay, weekday } from './ukoly/common.js';
import { briefText, buildReport, livePrivate, morningCounts, reportText } from './prehledy/compute.js';

/** Souhrn portfolia uvnitř sítě Umbrelu; proměnná FINTERM_URL mění jen adresu serveru (vývoj a testy). */
export const FINTERM_URL = 'http://finterm-terminal_web_1:8420/api/souhrn';
const TICK_MINUTES = 1;
const BRIEF_WINDOW_MIN = 180;
const NOTIFY_LATE_MS = 12 * 3600_000;
const RETRY_MS = 30 * 60_000;
const PORTFOLIO_CACHE_MS = 5 * 60_000;
const MONTHLY_AT = '06:00';
const STATE_ID = 'stav';

const INT = { type: 'integer', minimum: 0 };
const TITLE = { type: ['string', 'null'], maxLength: 200 };
const METRIC = { type: 'object', properties: { value: { type: ['number', 'null'] }, base: { type: ['number', 'null'] }, days: INT } };
const REPORT = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['tyden', 'mesic'] },
    from: { type: 'string', format: 'date' },
    to: { type: 'string', format: 'date' },
    seenAt: { type: ['string', 'null'], format: 'datetime' },
    // od kdy má odejít upozornění na přehled (null = zatím ne, u měsíce čeká na import výpisu)
    announceAt: { type: ['string', 'null'], format: 'datetime' },
    notifiedAt: { type: ['string', 'null'], format: 'datetime' },
    tasks: {
      type: ['object', 'null'],
      properties: {
        done: INT, open: INT, overdue: INT,
        doneTitles: { type: 'array', maxItems: 20, items: TITLE },
        next: { type: 'array', maxItems: 20, items: { type: 'object', properties: { title: TITLE, due: { type: 'string', format: 'date' } }, required: ['due'] } },
      },
    },
    deadlines: {
      type: ['object', 'null'],
      properties: {
        done: INT, overdue: INT,
        next: { type: 'array', maxItems: 20, items: { type: 'object', properties: { title: TITLE, date: { type: 'string', format: 'date' }, kind: { type: ['string', 'null'], maxLength: 20 } }, required: ['date'] } },
      },
    },
    bills: {
      type: ['object', 'null'],
      properties: { paid: INT, due: INT, overdue: INT, sums: { type: 'array', maxItems: 10, items: { type: 'object', properties: { currency: { type: 'string', pattern: '^[A-Z]{3}$' }, amount: { type: ['number', 'null'] } } } } },
    },
    mail: { type: ['object', 'null'], properties: { received: INT, waiting: INT } },
    calendar: { type: ['object', 'null'], properties: { next: INT } },
    body: { type: ['object', 'null'], properties: { sleepMin: METRIC, steps: METRIC } },
  },
  required: ['type', 'from', 'to'],
};
const STATE = {
  type: 'object',
  properties: {
    since: { type: ['string', 'null'], format: 'datetime' },
    briefDay: { type: ['string', 'null'], format: 'date' },
    briefAt: { type: ['string', 'null'], format: 'datetime' },
    briefStatus: { type: ['string', 'null'], maxLength: 20 },
    fintermAt: { type: ['string', 'null'], format: 'datetime' },
    fintermError: { type: ['string', 'null'], maxLength: 20 },
  },
};
const SETTINGS = {
  type: 'object',
  properties: {
    finterm: { type: 'boolean' }, // denní pohyb portfolia v ranním přehledu
    monthly: { type: 'boolean' },
  },
};
const PREVIEW = { type: 'object', properties: { typ: { type: 'string', enum: ['tyden', 'mesic'] } } };
const momentOf = (day, time) => { const [y, m, d] = day.split('-').map(Number); return zonedToUtc({ y, m, d, h: Number(time.slice(0, 2)), min: Number(time.slice(3, 5)) }); };
const monthOf = day => day.slice(0, 7);
const monthRange = month => { const from = `${month}-01`; return { from, to: addDays(addMonths(from, 1), -1) }; };
const notFound = () => new HttpError(404, 'Přehled neexistuje.', { code: 'NOT_FOUND' });

/** Krátký název období: „týden 15.–21. 12.“, „listopad 2026“. */
const MONTHS = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
export function periodLabel(r) {
  if (r.type === 'mesic') return `${MONTHS[Number(r.from.slice(5, 7)) - 1]} ${r.from.slice(0, 4)}`;
  return `týden ${shortDay(r.from, r.to).replace(/ \d{4}$/, '')}–${shortDay(r.to, r.to)}`;
}

export default {
  name: 'prehledy',
  init(ctx) {
    const { clock } = ctx;
    const now = () => new Date(clock()).toISOString();
    const col = name => ctx.col(name);

    ctx.settings.extend('prehledy', SETTINGS, { finterm: true, monthly: false });
    ctx.collection('reports', { comp: 'ops', schema: REPORT });
    ctx.collection('reportState', { comp: 'ops', schema: STATE });
    const reports = () => ctx.col('reports');
    // výdaje do měsíce podle dne provedení nebo zaúčtování, stejně jako v modulu výdajů (jeho oddíl nastavení)
    const monthBy = () => (ctx.settings.peek()?.vydaje?.monthBy === 'zauctovano' ? 'zauctovano' : 'provedeno');

    const getState = () => ctx.col('reportState').get(STATE_ID) ?? {};
    async function setState(partial) {
      const prev = getState();
      const { id: _i, rev: _r, createdAt: _c, updatedAt: _u, ...rest } = prev;
      return ctx.col('reportState').put({ id: STATE_ID, ...rest, ...partial });
    }

    // ───────── FinTerm ─────────

    const fintermUrl = ctx.env.FINTERM_URL ? `${ctx.env.FINTERM_URL.replace(/\/+$/, '')}/api/souhrn` : FINTERM_URL;
    let cache = null;
    /** Pohyb portfolia za den. Klíč si obě části aplikace odvodí samy (ctx.fintermKey), nikdy se neloguje; ven jde jen kód chyby. */
    async function portfolio({ fresh = false } = {}) {
      if (!ctx.settings.get().prehledy.finterm || !ctx.fintermKey) return { status: 'off' };
      if (!fresh && cache && clock() - cache.at < PORTFOLIO_CACHE_MS) return cache.value;
      let value;
      try {
        const res = await ctx.fetch(fintermUrl, { mode: 'configured', headers: { 'X-Finterm-Klic': ctx.fintermKey, Accept: 'application/json' }, timeout: 10_000, maxBytes: 64 * 1024 });
        if (res.status === 401 || res.status === 403) value = { status: 'error', error: 'KEY' };
        else if (!res.ok) value = { status: 'error', error: 'HTTP' };
        else {
          let j = null;
          try { j = await res.json(); } catch { /* níže */ }
          if (!j || typeof j !== 'object' || !('dayPct' in j)) value = { status: 'error', error: 'FORMAT' };
          else {
            const pct = typeof j.dayPct === 'number' && Number.isFinite(j.dayPct) && Math.abs(j.dayPct) < 1000 ? Math.round(j.dayPct * 100) / 100 : null;
            value = { status: 'ok', dayPct: pct, currency: /^[A-Z]{3}$/.test(j.currency ?? '') ? j.currency : null, asOf: typeof j.asOf === 'string' && !Number.isNaN(Date.parse(j.asOf)) ? new Date(j.asOf).toISOString() : null };
          }
        }
      } catch (e) {
        value = { status: 'error', error: e?.code === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK' };
      }
      if (value.status === 'error') ctx.log(`prehledy: FinTerm ${value.error}`);
      cache = { at: clock(), value };
      const prev = getState();
      const error = value.status === 'error' ? value.error : null;
      if (prev.fintermError !== error || !prev.fintermAt || clock() - Date.parse(prev.fintermAt) > 3600_000) await setState({ fintermAt: now(), fintermError: error });
      return value;
    }
    ctx.on('change:settings', () => { cache = null; });

    // ───────── ranní upozornění ─────────

    async function composeBrief(day) {
      const counts = morningCounts(col, day, clock(), ctx.api);
      const pf = await portfolio();
      return { counts, portfolio: pf, text: briefText(counts, pf) };
    }

    /**
     * Čas ranního přehledu pro plánovač: z nastavení; padne-li do tiché doby (ctx.notify.quiet), až její konec.
     * null = vypnutý (plánovač dnes neběží). Zavřené nastavení vyhodí LockedError, plánovač to bere jako null.
     */
    function briefTime() {
      const all = ctx.settings.get();
      if (!all.brief.enabled) return null;
      const { time } = all.brief, end = all.notify.quietTo;
      return ctx.notify.quiet?.(momentOf(localDay(clock()), time)) === true && /^\d{2}:\d{2}$/.test(end ?? '') ? end : time;
    }

    /**
     * Ranní přehled jednou denně přes ctx.daily: den běhu si pamatuje plánovač (i přes restart) a zmeškaný běh dožene
     * nejvýš BRIEF_WINDOW_MIN po plánovaném čase. Přehled nastavený do tiché doby odejde, až skončí.
     */
    async function morning() {
      const t = clock(), day = localDay(t), time = briefTime();
      // dohnání včerejšího běhu po půlnoci: ranní přehled za včerejšek už nemá smysl
      if (!time || t < momentOf(day, time)) return;
      const s = getState();
      if (s.briefDay === day && s.briefStatus !== 'pozde') return;
      // den se zapíše předem: restart během odesílání ranní přehled nezopakuje
      await setState({ briefDay: day, briefAt: now(), briefStatus: 'odesila' });
      const { text } = await composeBrief(day);
      const r = await ctx.notify('rano', { title: 'Ranní přehled', body: text, dedupe: `rano:${day}` });
      // odložené upozornění (reason 'quiet') jádro zapečetí a pošle po tiché době i po restartu
      await setState({ briefStatus: notifyStatus(r) });
    }
    ctx.daily('prehledy.rano', briefTime, morning, { comp: 'ops', catchUpHours: BRIEF_WINDOW_MIN / 60 });

    /** Ranní přehled, který plánovač v okně nestihl (aplikace byla vypnutá nebo zamčená), se v Nastavení ukáže jako vynechaný. */
    async function missed(t) {
      const time = briefTime(), day = localDay(t);
      if (!time || getState().briefDay === day) return;
      if (t - momentOf(day, time) > BRIEF_WINDOW_MIN * 60_000) await setState({ briefDay: day, briefStatus: 'pozde' });
    }

    // ───────── týdenní a měsíční přehled ─────────

    async function store(type, from, to, extra = {}) {
      const id = type === 'tyden' ? `tyden-${to}` : `mesic-${monthOf(from)}`;
      const body = buildReport(col, { from, to, today: localDay(clock()), now: clock(), api: ctx.api });
      const old = reports().get(id);
      return reports().put({ id, type, ...body, seenAt: old?.seenAt ?? null, announceAt: old?.announceAt ?? null, notifiedAt: old?.notifiedAt ?? null, ...extra });
    }

    /**
     * Upozornění na připravený přehled: od `announceAt` nejvýš 12 hodin, jednou. V tiché době se nečeká v paměti jádra
     * (restart by ho ztratil), ale zkusí se po jejím konci; nefunkční kanál nejdřív za 30 minut.
     */
    const retryAt = new Map();
    async function announce(r, settings) {
      if (!r?.announceAt || r.notifiedAt) return r;
      const t = clock(), due = Date.parse(r.announceAt);
      if (t < due || t - due > NOTIFY_LATE_MS) return r;
      const enabled = r.type === 'tyden' ? settings.weekly.enabled : settings.prehledy.monthly;
      if (!enabled || ctx.notify.quiet?.(t) === true || (retryAt.get(r.id) ?? 0) > t) return r;
      const res = await ctx.notify(r.type === 'tyden' ? 'tyden' : 'mesic', { title: 'Přehled', body: reportText(r.type, r), dedupe: r.id });
      if (!delivered(res)) { retryAt.set(r.id, t + RETRY_MS); return r; }
      retryAt.delete(r.id);
      return reports().patch(r.id, { notifiedAt: now() });
    }

    async function pending(t, settings) {
      for (const r of reports().list(x => x.announceAt && !x.notifiedAt)) await announce(r, settings);
    }

    async function weekly(t, settings) {
      const w = settings.weekly;
      const day = localDay(t);
      let target = null;
      for (let i = 0; i < 8 && !target; i++) {
        const d = addDays(day, -i);
        if (weekday(d) === w.day && momentOf(d, w.time) <= t) target = d;
      }
      if (!target || reports().get(`tyden-${target}`)) return;
      const at = momentOf(target, w.time);
      const since = Date.parse(getState().since ?? now());
      if (at < since) return;
      await store('tyden', addDays(target, -6), target, { announceAt: new Date(at).toISOString() });
    }

    /**
     * Nahrává uživatel výpisy? Ano, když modul výdajů má součty za daný nebo předchozí měsíc. Pak se o měsíci dá
     * vědět až po importu výpisu; kdo výpisy nenahrává (nebo s tím přestal), dostane upozornění 1. den v 6:00.
     */
    function importsExpected(month) {
      const sums = ctx.col('monthSummary');
      if (!sums) return false;
      try { return !!(sums.get(month) || sums.get(monthOf(addMonths(`${month}-01`, -1)))); } catch { return false; }
    }

    async function monthlyFallback(t) {
      const day = localDay(t);
      const month = monthOf(addMonths(`${monthOf(day)}-01`, -1));
      const at = momentOf(`${monthOf(day)}-01`, MONTHLY_AT);
      if (t < at || reports().get(`mesic-${month}`)) return;
      if (at < Date.parse(getState().since ?? now())) return;
      const { from, to } = monthRange(month);
      await store('mesic', from, to, { announceAt: importsExpected(month) ? null : new Date(at).toISOString() });
    }

    /** Import výpisu za minulý měsíc: přehled za měsíc (když ještě není) a jednou upozornění, až výpisy pokryjí celý měsíc. */
    async function afterImport(month, complete) {
      const day = localDay(clock());
      if (month !== monthOf(addMonths(`${monthOf(day)}-01`, -1))) return;
      const { from, to } = monthRange(month);
      let r = reports().get(`mesic-${month}`) ?? await store('mesic', from, to);
      if (!complete || r.notifiedAt) return;
      if (!r.announceAt || clock() - Date.parse(r.announceAt) > NOTIFY_LATE_MS) r = await reports().patch(r.id, { announceAt: now() });
      await announce(r, ctx.settings.get());
    }
    ctx.on('change:monthSummary', ({ id, after }) => {
      if (!after || !/^\d{4}-\d{2}$/.test(id)) return undefined;
      return afterImport(id, after.complete !== false).catch(e => { if (!(e instanceof LockedError)) ctx.log(`prehledy: měsíc ${e?.code ?? e?.name}`); });
    });

    /** Pokrývají výpisy celý měsíc? null = nevíme (modul výdajů chybí nebo za měsíc nic není). */
    function monthComplete(r) {
      if (r.type !== 'mesic') return null;
      try { return ctx.col('monthSummary')?.get(r.from.slice(0, 7))?.complete ?? null; } catch { return null; }
    }

    let running = null;
    async function tick() {
      const t = clock();
      if (!getState().since) await setState({ since: now() });
      const settings = ctx.settings.get();
      for (const step of [missed, weekly, monthlyFallback, pending]) {
        try { await step(t, settings); } catch (e) {
          if (e instanceof LockedError) throw e;
          ctx.log(`prehledy: ${step.name} ${e?.code ?? e?.name ?? 'ERR'}`);
        }
      }
    }
    ctx.every('prehledy.hodiny', TICK_MINUTES, () => (running ??= tick().finally(() => { running = null; })), { comp: 'ops' });

    // ───────── trasy ─────────

    const summary = r => ({ id: r.id, type: r.type, from: r.from, to: r.to, label: periodLabel(r), createdAt: r.createdAt, seenAt: r.seenAt ?? null, tasksDone: r.tasks?.done ?? null, next: (r.tasks?.next.length ?? 0) + (r.deadlines?.next.length ?? 0) });

    ctx.route('GET', '/api/prehledy', async () => {
      const all = ctx.settings.get();
      const s = getState();
      return {
        items: reports().list().sort((a, b) => (a.to < b.to ? 1 : a.to > b.to ? -1 : a.type < b.type ? -1 : 1)).map(summary),
        brief: { enabled: all.brief.enabled, time: all.brief.time, lastDay: s.briefDay ?? null, lastStatus: s.briefStatus ?? null },
        weekly: { enabled: all.weekly.enabled, day: all.weekly.day, time: all.weekly.time },
        monthly: { enabled: all.prehledy.monthly, expenses: !!ctx.col('txns') },
        finterm: { on: all.prehledy.finterm, error: all.prehledy.finterm ? s.fintermError ?? null : null, at: s.fintermAt ?? null },
        channel: all.notify.channel,
      };
    }, { comp: 'ops' });

    ctx.route('GET', '/api/prehledy/rano', async () => {
      const day = localDay(clock());
      const b = await composeBrief(day);
      return { day, counts: b.counts, text: b.text, portfolio: b.portfolio };
    }, { comp: 'ops' });

    /** Přehled za právě běžící týden nebo měsíc; nic se neukládá. */
    ctx.route('GET', '/api/prehledy/nahled', async req => {
      const { typ = 'tyden' } = check(PREVIEW, Object.fromEntries(req.query));
      const day = localDay(clock());
      const range = typ === 'tyden' ? { from: addDays(day, -6), to: day } : { from: `${monthOf(day)}-01`, to: day };
      const report = { id: null, type: typ, ...buildReport(col, { ...range, today: day, now: clock(), api: ctx.api }) };
      return { report: { ...report, label: periodLabel(report) }, live: livePrivate(col, range, { monthBy: monthBy() }), preview: true };
    }, { comp: 'ops' });

    ctx.route('GET', '/api/prehledy/:id', async req => {
      if (!/^(tyden-\d{4}-\d{2}-\d{2}|mesic-\d{4}-\d{2})$/.test(req.params.id)) throw notFound();
      let r = reports().get(req.params.id);
      if (!r) throw notFound();
      if (!r.seenAt) r = await reports().patch(r.id, { seenAt: now() });
      // výdaje ze soukromé části jen k zobrazení: do uloženého přehledu se nepropisují
      return { report: { ...r, label: periodLabel(r) }, live: { ...livePrivate(col, { from: r.from, to: r.to }, { monthBy: monthBy() }), complete: monthComplete(r) } };
    }, { comp: 'ops' });

    ctx.route('POST', '/api/prehledy/rano/poslat', async () => {
      const all = ctx.settings.get();
      if (all.notify.channel === 'none') throw new HttpError(409, 'Nejdřív v Nastavení → Upozornění vyberte a uložte, kam upozornění posílat.', { code: 'NO_CHANNEL' });
      if (ctx.notify.quiet?.() === true) return { status: 'quiet' };
      const b = await composeBrief(localDay(clock()));
      const r = await ctx.notify('rano', { title: 'Ranní přehled', body: b.text, dedupe: 'rano-ted', dedupeMs: 20_000 });
      return { status: notifyStatus(r), text: b.text };
    }, { comp: 'ops' });

    ctx.route('POST', '/api/prehledy/finterm/zkouska', async () => {
      const pf = await portfolio({ fresh: true });
      return pf;
    }, { comp: 'ops' });

    ctx.route('POST', '/api/upozorneni/zkouska', async () => {
      const all = ctx.settings.get();
      if (all.notify.channel === 'none') throw new HttpError(409, 'Nejdřív vyberte a uložte, kam upozornění posílat.', { code: 'NO_CHANNEL' });
      // tichá doba: zkouška by odešla až ráno, a to nikdo nečeká
      if (ctx.notify.quiet?.() === true) return { status: 'quiet', results: [] };
      const r = await ctx.notify('zkouska', { title: 'Moje', body: 'Zkušební upozornění z části Moje. Když ho vidíte, upozornění fungují.', dedupe: 'zkouska', dedupeMs: 20_000 });
      return { status: notifyStatus(r), results: (r.results ?? []).map(x => ({ channel: x.channel, ok: x.ok, status: x.status ?? null, error: x.error ?? null })) };
    }, { comp: 'ops' });

    // ───────── Dnes ─────────

    ctx.today(() => {
      const items = [];
      const weekAgo = new Date(clock() - 7 * 86_400_000).toISOString();
      const fresh = reports().list(r => !r.seenAt && r.createdAt >= weekAgo).sort((a, b) => (a.to < b.to ? 1 : -1))[0];
      if (fresh) {
        items.push({ id: `prehled:${fresh.id}`, kind: 'prehled', title: fresh.type === 'tyden' ? 'Týdenní přehled je připravený' : 'Měsíční přehled je připravený', sub: `${periodLabel(fresh)} · co se splnilo a co čeká`, date: fresh.to, urgency: 0, link: `#/prehledy/${fresh.id}` });
      }
      return items;
    });
  },
};
