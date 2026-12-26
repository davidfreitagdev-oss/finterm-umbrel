// Modul Pošta (MODULY.md kap. 4): zdroje (Gmail přes připojení Google, IMAP s heslem pro aplikace), zprávy v části ops,
// stavy nova/odložená/vyřízená, varování, „Kdo čeká na odpověď“, návrhy odpovědí od AI. Aplikace nikdy nic neodesílá:
// jediný zápis do schránky je koncept odpovědi přes IMAP APPEND, a to jen na kliknutí uživatele.
import { HttpError, localDay, newId, cleanText } from '../util.js';
import { validate } from '../schema.js';
import { sniffMime } from '../http.js';
import { MAIL, SOURCE, IN_ADD_SOURCE, IN_UPDATE_SOURCE, IN_STATE, IN_HIDE, IN_REPLIES, IN_DRAFT, SETTINGS, SETTINGS_DEFAULTS } from './posta/schema.js';
import { createService, effectiveState, isTodo, messageFor, classify, OUTLOOK_TEXT, dataBoxTerm } from './posta/service.js';
import { openImap, detectFolders, appendDraft, draftExists, normalizePassword } from './posta/imapsync.js';
import { who } from './posta/record.js';
import { buildDraft, isAddress } from '../mail/draft.js';
import { replySubject } from '../mail/quote.js';
import { validHost } from '../mail/imap.js';
import { regDomain } from '../mail/phish.js';
import { createGmail } from '../mail/gmail.js';

const DAY = 86_400_000;
const iso = ts => new Date(ts).toISOString();
const OUTLOOK_HOST = /(^|\.)(office365\.com|outlook\.com|hotmail\.com|live\.com)$/i;
const OUTLOOK_MAIL = /@(outlook\.(com|cz|sk|de)|hotmail\.(com|cz|sk|de)|live\.(com|cz)|msn\.com)$/i;
const fmtDay = d => (d ? `${+d.slice(8, 10)}. ${+d.slice(5, 7)}. ${d.slice(0, 4)}` : '');
const fmtWhen = ts => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return `${p.day}. ${p.month}. ${p.year} v ${p.hour}:${p.minute}`;
};

function input(schema, body) {
  const v = body ?? {};
  const { ok, errors } = validate(schema, v);
  if (!ok) throw new HttpError(422, `${errors[0].message}.`, { code: 'INVALID', field: errors[0].path });
  return v;
}

const bad = (msg, field, code = 'INVALID') => new HttpError(422, msg, { code, field });

/** Zdroj pro rozhraní: heslo jen jako {set}, bez stavu synchronizace. */
function maskSource(s) {
  if (!s) return null;
  const { password, sync, capabilities, gmailAfter, ...rest } = s;
  return { ...rest, password: { set: !!password } };
}

/** Řádek seznamu: jen to, co potřebuje přehled. */
function summarize(r, now) {
  const text = (r.text ?? '').replace(/\s+/g, ' ').trim();
  return {
    id: r.id, sourceId: r.sourceId, dir: r.dir, from: r.from, to: r.to.slice(0, 3), toCount: r.to.length + r.cc.length, subject: r.subject, at: r.at,
    snippet: cleanText(text.slice(0, 180)), state: effectiveState(r, now), snoozeUntil: r.snoozeUntil, bulk: r.bulk,
    high: r.hints.filter(h => h.level === 'high').length, warn: r.hints.filter(h => h.level === 'warn').length,
    ai: r.ai ? { status: r.ai.status, category: r.ai.category ?? null, priority: r.ai.priority ?? null, summary: r.ai.summary ?? null, action: r.ai.action ?? null, needsReply: r.ai.needsReply ?? null } : null,
    files: r.files.length, invoice: r.files.some(f => f.invoice || f.docId), replies: r.replies?.status ?? null, invite: !!r.invite,
    waitHidden: r.waitHidden, textRemoved: r.textRemoved,
  };
}

const priorityOf = r => r.ai?.priority ?? 2;

export function createPosta(opts = {}) {
  return {
    name: 'posta',
    init(ctx) {
      ctx.collection('mails', { comp: 'ops', schema: MAIL, index: { sourceId: true, remoteId: true, threadId: true, messageId: true } });
      ctx.collection('mailSources', { comp: 'ops', schema: SOURCE });
      ctx.settings.extend('mail', SETTINGS, SETTINGS_DEFAULTS);
      const svc = createService(ctx, opts);
      const mails = () => ctx.col('mails');
      const sources = () => ctx.col('mailSources');
      const now = () => ctx.clock();
      const summary = (r, t, box = svc.boxState(r)) => ({ ...summarize(r, t), datovka: box });
      // úpravy schránek jdou po jedné: `untrust` tak vždy odebírá ze seznamu, který uložila předchozí úprava
      let edits = Promise.resolve();
      const inTurn = fn => { const run = edits.then(fn); edits = run.catch(() => {}); return run; };

      /** Pro ostatní moduly (Přehledy): počet e-mailů „K vyřízení“ podle stejného pravidla jako stránka Pošta. */
      function todoCount({ now: t = now() } = {}) {
        let open = 0;
        svc.scan(r => { if (isTodo(r, t)) open++; });
        return open;
      }
      ctx.api.posta = { todoCount };

      const getMail = id => {
        const r = typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? mails().get(id) : null;
        if (!r) throw new HttpError(404, 'Zpráva neexistuje.', { code: 'NOT_FOUND' });
        return r;
      };
      const getSource = id => {
        const s = typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? sources().get(id) : null;
        if (!s) throw new HttpError(404, 'Zdroj pošty neexistuje.', { code: 'NOT_FOUND' });
        return s;
      };
      const features = () => ({
        ai: svc.aiOn(), google: typeof ctx.api.google?.request === 'function', dokumenty: typeof ctx.api.dokumenty?.add === 'function',
        cesty: typeof ctx.api.cesty?.propose === 'function', ucty: typeof ctx.api.ucty?.propose === 'function', terminy: typeof ctx.api.terminy?.upsert === 'function',
      });

      /* ---------- plán a události ---------- */

      ctx.every('posta.nacteni', 10, () => svc.syncAll(), { comp: 'ops' });
      ctx.every('posta.odlozene', 5, () => svc.wakeSnoozed(), { comp: 'ops' });
      ctx.daily('posta.uklid', '03:40', () => svc.retention(), { comp: 'ops' });
      ctx.on('open:ops', () => svc.requeue().catch(e => ctx.log(`posta: fronta ${e?.code ?? e?.name ?? 'ERR'}`)));
      ctx.on('change:mails', ({ id, before, after }) => {
        if (after && !after.deletedAt && after.ai?.status === 'hotovo' && before?.ai?.status !== 'hotovo') {
          svc.followUp(id).catch(e => ctx.log(`posta: navazující krok ${e?.code ?? e?.name ?? 'ERR'}`));
        }
      });

      ctx.searchable('mails', r => ({
        title: r.subject || '(bez předmětu)',
        text: [who(r.from), r.to.map(who).join(', '), r.ai?.summary, r.text, r.files.map(f => f.name).join(' ')].filter(Boolean).join('\n'),
        date: localDay(r.at), kind: 'mail', link: `#/posta/vse/${r.id}`,
      }));

      /* ---------- Dnes ---------- */

      ctx.today(() => {
        const t = now(), items = [];
        for (const s of sources().list()) {
          if (s.state === 'heslo' || (s.state === 'chyba' && (s.failures ?? 0) >= 3)) {
            items.push({ id: `posta-zdroj:${s.id}`, kind: 'pripojeni', title: s.state === 'heslo' ? `Pošta ${s.name}: server odmítl přihlášení` : `Pošta ${s.name} se nenačítá`, sub: s.error?.message ?? null, urgency: 2, link: '#/nastaveni/posta', at: s.lastSync ?? undefined });
          }
        }
        const todo = [], box = [];
        svc.scan(r => {
          if (r.datovka && effectiveState(r, t) !== 'vyrizena') box.push(r);
          if (isTodo(r, t) && t - Date.parse(r.at) < 30 * DAY) todo.push(r);
        });
        for (const r of box.slice(0, 5)) {
          const left = Math.round((Date.parse(`${r.datovka.fiction}T12:00:00Z`) - t) / DAY);
          const action = { label: 'Hotovo', method: 'POST', path: `/posta/zpravy/${r.id}/stav`, body: { state: 'vyrizena' }, done: 'Označeno jako vyřízené' };
          if (!svc.boxState(r).confirmed) {
            // odesílatel neověřený: e-mail se jen hlásí jako oznámení; výzva k ověření přímo v datové schránce, ne termín
            items.push({
              id: `posta-datovka:${r.id}`, kind: 'datovka', title: 'Ověřte oznámení z datové schránky',
              sub: `E-mail se hlásí jako oznámení z datové schránky, odesílatele se ale nepodařilo ověřit. Přihlaste se do datové schránky sami (ne přes odkaz v e-mailu); je-li tam nová zpráva, bez přihlášení by se doručila fikcí ${fmtDay(r.datovka.fiction)}. ${r.flow?.datovka === 'termin' ? 'Termín k němu vznikl už dřív.' : 'Termín přidáte v detailu e-mailu.'}`,
              date: r.datovka.fiction, urgency: 2, link: `#/posta/vse/${r.id}`, action,
            });
            continue;
          }
          items.push({
            id: `posta-datovka:${r.id}`, kind: 'datovka', title: 'Datová schránka: vyzvedněte zprávu a stáhněte ji jako ZFO',
            sub: `Bez přihlášení bude zpráva doručena fikcí ${fmtDay(r.datovka.fiction)}. Přihlášením do schránky se doručí hned; pak ji stáhněte (Stáhnout zprávu, ZFO) a nahrajte do Dokumentů.`,
            date: r.datovka.fiction, urgency: left <= 2 ? 3 : 2, link: `#/posta/vse/${r.id}`, action,
          });
        }
        todo.sort((a, b) => priorityOf(a) - priorityOf(b) || (a.at < b.at ? 1 : -1));
        for (const r of todo.slice(0, 6)) {
          items.push({
            id: `posta:${r.id}`, kind: 'posta', title: r.ai?.action || r.subject || '(bez předmětu)',
            sub: [r.from.name || r.from.addr, r.ai?.action ? r.subject : null, r.ai?.summary].filter(Boolean).join(' · ').slice(0, 300),
            at: r.at, urgency: r.ai?.priority === 1 ? 2 : 1, link: `#/posta/k-vyrizeni/${r.id}`,
            action: { label: 'Vyřízeno', method: 'POST', path: `/posta/zpravy/${r.id}/stav`, body: { state: 'vyrizena' }, done: 'E-mail je vyřízený' },
          });
        }
        if (todo.length > 6) items.push({ id: 'posta:dalsi', kind: 'posta', title: `Další e-maily k vyřízení: ${todo.length - 6}`, sub: 'Celý seznam je na stránce Pošta.', urgency: 0, link: '#/posta/k-vyrizeni' });
        const w = svc.waiting(t, 3);
        for (const r of w.theirs) {
          items.push({ id: `posta-ceka:${r.id}`, kind: 'mail', title: `Čeká na vaši odpověď: ${r.subject || '(bez předmětu)'}`, sub: `${r.from.name || r.from.addr} · přišlo ${fmtDay(localDay(r.at))}`, at: r.at, urgency: 1, link: `#/posta/ceka/${r.id}` });
        }
        return items;
      });

      /* ---------- stav a seznamy ---------- */

      ctx.route('GET', '/api/posta/stav', async () => {
        let google = null;
        if (typeof ctx.api.google?.status === 'function') {
          try {
            const st = await ctx.api.google.status();
            const m = st?.mail ?? st?.services?.mail ?? (Array.isArray(st) ? st.find(s => s?.service === 'mail') : null) ?? null;
            google = { state: m?.state ?? null, account: typeof m?.account === 'string' ? m.account.slice(0, 320) : null };
          } catch { google = { state: null, account: null }; }
        }
        const t = now();
        let open = 0, total = 0;
        svc.scan(r => { total++; if (isTodo(r, t)) open++; });
        return { sources: sources().list().map(maskSource), features: features(), google, running: svc.running.size > 0, counts: { open, total }, settings: ctx.settings.get().mail };
      }, { comp: 'ops' });

      ctx.route('GET', '/api/posta/pocet', async () => ({ open: todoCount() }), { comp: 'ops' });

      ctx.route('GET', '/api/posta/zpravy', async req => {
        const q = req.query;
        const view = q.get('view') ?? 'vse';
        if (!['k-vyrizeni', 'vse'].includes(view)) throw bad('Neznámý pohled.', 'view');
        const filter = q.get('filtr') ?? '';
        if (!['', 'prijate', 'odeslane', 'hromadne', 'varovani', 'odlozene', 'vyrizene'].includes(filter)) throw bad('Neznámý filtr.', 'filtr');
        const limit = Number(q.get('limit') ?? 50), offset = Number(q.get('offset') ?? 0);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw bad('Počet musí být 1 až 200.', 'limit');
        if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw bad('Neplatný posun.', 'offset');
        const text = (q.get('q') ?? '').trim();
        if (text.length > 200) throw bad('Hledaný text je příliš dlouhý.', 'q');
        const t = now();
        const keep = r => {
          if (view === 'k-vyrizeni') return isTodo(r, t);
          const s = effectiveState(r, t);
          return filter === 'prijate' ? r.dir === 'in' : filter === 'odeslane' ? r.dir === 'out' : filter === 'hromadne' ? r.bulk
            : filter === 'varovani' ? r.hints.some(h => h.level !== 'info') : filter === 'odlozene' ? s === 'odlozena' : filter === 'vyrizene' ? s === 'vyrizena' : true;
        };
        let rows;
        if (text) {
          const hits = await ctx.search(text, { limit: 100, kinds: ['mail'] });
          rows = hits.map(h => mails().get(h.ref.split('/')[1])).filter(r => r && keep(r));
        } else {
          rows = [];
          svc.scan(r => { if (keep(r)) rows.push(r); });
          rows.sort(view === 'k-vyrizeni' ? (a, b) => priorityOf(a) - priorityOf(b) || (a.at < b.at ? 1 : -1) : (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
        }
        return { total: rows.length, items: rows.slice(offset, offset + limit).map(r => summary(r, t)) };
      }, { comp: 'ops' });

      ctx.route('GET', '/api/posta/ceka', async () => {
        const t = now(), w = svc.waiting(t);
        return { theirs: w.theirs.map(r => summary(r, t)), mine: w.mine.map(r => summary(r, t)), theirsTotal: w.theirsTotal, mineTotal: w.mineTotal };
      }, { comp: 'ops' });

      ctx.route('GET', '/api/posta/zpravy/:id', async req => {
        const r = getMail(req.params.id), t = now();
        const src = sources().get(r.sourceId);
        const thread = mails().by('threadId', r.threadId).filter(x => x.sourceId === r.sourceId && x.id !== r.id).sort((a, b) => (a.at < b.at ? -1 : 1)).slice(-20)
          .map(x => ({ id: x.id, dir: x.dir, from: x.from, at: x.at, subject: x.subject }));
        const to = (r.dir === 'out' ? r.to : r.replyTo.length ? r.replyTo : [r.from]).filter(a => a.addr && isAddress(a.addr));
        const fromDomain = regDomain((r.from.addr ?? '').split('@')[1] ?? '');
        const replyToOther = r.dir === 'in' && r.replyTo.some(a => regDomain((a.addr ?? '').split('@')[1] ?? '') !== fromDomain);
        const gmailLike = src && (src.kind === 'gmail' || /^imap\.gmail\.com$/i.test(src.host ?? ''));
        const gmailUrl = gmailLike && r.messageId
          ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(src.address ?? '')}#search/rfc822msgid%3A${encodeURIComponent(r.messageId.slice(1, -1))}` : null;
        return {
          ...r, state: effectiveState(r, t), datovka: svc.boxState(r), thread,
          source: src ? { id: src.id, name: src.name, kind: src.kind, address: src.address ?? null } : null,
          reply: {
            to, subject: replySubject(r.subject), gmailUrl, replyToWarning: replyToOther ? `Odpověď by šla na ${r.replyTo.map(a => a.addr).join(', ')}, ne na adresu odesílatele ${r.from.addr}.` : null,
            canDraft: !!(src?.kind === 'imap' && src.folders?.drafts && isAddress(src.address ?? '')), attribution: `Dne ${fmtWhen(r.at)} ${r.from.name || r.from.addr} napsal(a):`,
          },
          features: features(),
        };
      }, { comp: 'ops' });

      /* ---------- akce se zprávou ---------- */

      ctx.route('POST', '/api/posta/zpravy/:id/stav', async req => {
        const v = input(IN_STATE, req.body);
        const r = getMail(req.params.id), t = now();
        const patch = { state: v.state, snoozeUntil: null, doneAt: null };
        if (v.state === 'odlozena') {
          const until = Date.parse(v.snoozeUntil ?? '');
          if (!Number.isFinite(until) || until <= t || until > t + 366 * DAY) throw bad('Zvolte budoucí čas odložení (nejvýš rok dopředu).', 'snoozeUntil');
          patch.snoozeUntil = iso(until);
        }
        if (v.state === 'vyrizena') patch.doneAt = iso(t);
        // před zápisem: zamčení během něj nesmí připravit zprávu o termín. Vrácením se obnoví termín, který u ní kdy vznikl.
        const box = svc.boxState(r), hadTerm = r.flow?.datovka === 'termin' || !!box?.confirmed;
        const out = await mails().patch(r.id, patch);
        if (r.datovka && ctx.api.terminy) {
          try {
            if (v.state === 'vyrizena') await ctx.api.terminy.remove?.(`datovka-mail:${r.id}`);
            else if (r.state === 'vyrizena' && hadTerm) await ctx.api.terminy.upsert?.(dataBoxTerm(r));
          } catch { ctx.log('posta: terminy ERR'); }
        }
        return summary(out, t, box);
      }, { comp: 'ops' });

      // Oznámení z datové schránky od neověřeného odesílatele: termín fikce jen na výslovné potvrzení uživatele.
      ctx.route('POST', '/api/posta/zpravy/:id/datovka-termin', async req => {
        input({ type: 'object', properties: {} }, req.body);
        const r = getMail(req.params.id);
        if (!r.datovka) throw bad('Zpráva není oznámení z datové schránky.', null, 'NOT_DATABOX');
        if (typeof ctx.api.terminy?.upsert !== 'function') throw new HttpError(409, 'Termíny nejsou k dispozici.', { code: 'NO_TERMS' });
        // ruční potvrzení: samo ověření ze serveru, kterému se už nedůvěřuje, se tím nevrací (viz boxState)
        const box = svc.boxState(r).verified ? r.datovka : { ...r.datovka, verified: false };
        try { await ctx.api.terminy.upsert(dataBoxTerm(r)); } catch { throw new HttpError(502, 'Termín se nepodařilo uložit. Zkuste to znovu.', { code: 'TERMS' }); }
        const out = await mails().patch(r.id, { datovka: box, flow: { ...r.flow, datovka: 'termin' } });
        return { ok: true, date: out.datovka.fiction };
      }, { comp: 'ops' });

      ctx.route('POST', '/api/posta/zpravy/:id/neodpovidat', async req => {
        const v = input(IN_HIDE, req.body);
        const r = getMail(req.params.id);
        return summary(await mails().patch(r.id, { waitHidden: v.hide }), now());
      }, { comp: 'ops' });

      ctx.route('POST', '/api/posta/zpravy/:id/roztridit', async req => {
        input({ type: 'object', properties: {} }, req.body);
        const r = getMail(req.params.id);
        if (!svc.aiOn()) throw new HttpError(409, 'AI počítač není připojený nebo je pozastavený.', { code: 'NO_AI' });
        if (r.textRemoved) throw new HttpError(409, 'Text zprávy už je po 180 dnech smazaný.', { code: 'NO_TEXT' });
        await mails().patch(r.id, { ai: { status: 'ceka' } });
        await svc.requestTriage(r.id);
        return { ok: true };
      }, { comp: 'ops' });

      ctx.route('POST', '/api/posta/zpravy/:id/navrhy', async req => {
        const v = input(IN_REPLIES, req.body);
        const r = getMail(req.params.id);
        if (!svc.aiOn()) throw new HttpError(409, 'Návrhy odpovědí připravuje AI počítač; teď není připojený nebo je pozastavený.', { code: 'NO_AI' });
        if (r.textRemoved) throw new HttpError(409, 'Text zprávy už je po 180 dnech smazaný.', { code: 'NO_TEXT' });
        if (r.hints.some(h => h.level === 'high') && !v.hint) throw bad('Zpráva má vážné varování. Když přesto chcete návrh, napište pokyn, co má odpověď obsahovat.', 'hint');
        await svc.requestReplies(r.id, { hint: v.hint ? cleanText(v.hint).trim() : null, tone: v.tone ?? ctx.settings.get().me.replyTone ?? null });
        return mails().get(r.id).replies;
      }, { comp: 'ops' });

      const lastDraft = new Map();
      ctx.route('POST', '/api/posta/zpravy/:id/koncept', async req => {
        const v = input(IN_DRAFT, req.body);
        const r = getMail(req.params.id);
        const src = sources().get(r.sourceId);
        if (!src) throw new HttpError(404, 'Zdroj pošty už neexistuje.', { code: 'NOT_FOUND' });
        if (src.kind !== 'imap') throw bad('Do Gmailu aplikace koncept neukládá: připojení má oprávnění jen ke čtení. Zkopírujte text nebo otevřete vlákno v Gmailu.', null, 'NO_DRAFTS');
        if (!src.folders?.drafts) throw bad('Složku Konceptů se nepodařilo najít. Vyberte ji v Nastavení → Pošta.', null, 'NO_DRAFTS');
        if (!isAddress(src.address ?? '')) throw bad('V Nastavení → Pošta chybí vaše adresa.', null, 'NO_ADDRESS');
        if (Date.now() - (lastDraft.get(r.id) ?? 0) < 10_000) throw new HttpError(429, 'Koncept se právě ukládá. Zkuste to za chvíli.', { code: 'BUSY' });
        lastDraft.set(r.id, Date.now());
        const to = (r.replyTo.length ? r.replyTo : [r.from]).filter(a => a.addr && isAddress(a.addr)).map(a => ({ name: a.name ? cleanText(a.name).replace(/[\r\n]/g, ' ') : null, address: a.addr }));
        if (!to.length) throw bad('Zpráva nemá platnou adresu pro odpověď.', null, 'NO_RECIPIENT');
        const draftId = newId();
        const me = ctx.settings.get().me;
        let buf;
        try {
          buf = buildDraft({
            from: { name: me.name ? cleanText(me.name) : null, address: src.address }, to, subject: r.subject, parent: r.messageId, references: r.references, inReplyTo: r.inReplyTo,
            body: v.text, quoted: v.quote === false ? '' : r.text ?? '', attribution: `Dne ${fmtWhen(r.at)} ${r.from.name || r.from.addr} napsal(a):`, draftId, now: new Date(now()),
          });
        } catch { throw bad('Koncept nejde sestavit: adresa odesílatele nebo příjemce není platná.', null, 'INVALID'); }
        const save = async () => {
          const imap = await openImap(src, svc.imapOpts);
          try { return await appendDraft(imap, src.folders.drafts, buf, draftId); } finally { await imap.logout(); }
        };
        let res;
        try { res = await save(); } catch (e) {
          if (!e?.ambiguous) throw new HttpError(502, messageFor(classify(e)), { code: 'IMAP' });
          // spojení spadlo po odeslání: nejdřív zjistit, zda koncept už ve schránce je
          const imap = await openImap(src, svc.imapOpts).catch(() => null);
          const found = imap ? await draftExists(imap, src.folders.drafts, draftId).catch(() => false) : false;
          await imap?.logout();
          if (!found) throw new HttpError(502, 'Koncept se nepodařilo uložit. Zkuste to znovu.', { code: 'IMAP' });
          res = { uid: null };
        }
        await mails().patch(r.id, { draft: { at: iso(now()), uid: res?.uid ?? null } });
        return { ok: true, folder: src.folders.drafts };
      }, { comp: 'ops' });

      /** Chyba stažení přílohy pro rozhraní: příliš velká (Gmail i IMAP) = 413 s vlastní hláškou, jinak 502. */
      const attachmentError = e => {
        if (e instanceof HttpError) return e;
        const code = classify(e);
        if (code === 'GMAIL_TOO_LARGE') return new HttpError(413, messageFor(code), { code: 'TOO_LARGE' });
        // IMAP: příloha nad 25 MB (podle struktury zprávy nebo po dekódování) i příliš velká odpověď serveru na tuto přílohu
        if (code === 'TOO_LARGE') return new HttpError(413, 'Příloha je příliš velká na stažení do aplikace (nejvýš 25 MB). Otevřete ji přímo ve schránce.', { code: 'TOO_LARGE' });
        return new HttpError(502, messageFor(code), { code: 'REMOTE' });
      };
      const fileOf = (r, n) => {
        const i = Number(n);
        if (!Number.isInteger(i) || i < 0 || i >= r.files.length) throw new HttpError(404, 'Příloha neexistuje.', { code: 'NOT_FOUND' });
        return { i, f: r.files[i] };
      };

      ctx.route('GET', '/api/posta/zpravy/:id/prilohy/:n', async req => {
        const r = getMail(req.params.id), { f } = fileOf(r, req.params.n);
        let buf;
        try { buf = await svc.attachmentBytes(r, f); } catch (e) { throw attachmentError(e); }
        if (!buf) throw new HttpError(404, 'Přílohu se nepodařilo najít.', { code: 'NOT_FOUND' });
        return ctx.file({ body: buf, name: f.name, mime: sniffMime });
      }, { comp: 'ops' });

      ctx.route('POST', '/api/posta/zpravy/:id/prilohy/:n/dokumenty', async req => {
        input({ type: 'object', properties: {} }, req.body);
        const r = getMail(req.params.id), { i, f } = fileOf(r, req.params.n);
        if (typeof ctx.api.dokumenty?.add !== 'function') throw new HttpError(409, 'Dokumenty nejsou k dispozici.', { code: 'NO_DOCS' });
        if (f.docId) return { docId: f.docId, duplicate: true };
        let buf;
        try { buf = await svc.attachmentBytes(r, f); } catch (e) { throw attachmentError(e); }
        if (!buf?.length) throw new HttpError(404, 'Přílohu se nepodařilo najít.', { code: 'NOT_FOUND' });
        const out = await ctx.api.dokumenty.add({ buffer: buf, name: f.name, title: r.subject || f.name, kind: f.invoice ? 'faktura' : 'jine', date: localDay(r.at), tags: ['pošta'], source: { type: 'mail', ref: r.id }, read: true });
        const files = r.files.map((x, k) => (k === i ? { ...x, docId: String(out.id).slice(0, 120) } : x));
        await mails().patch(r.id, { files });
        return { docId: out.id, duplicate: !!out.duplicate };
      }, { comp: 'ops' });

      /* ---------- načítání a zdroje ---------- */

      ctx.route('POST', '/api/posta/nacist', async req => {
        input({ type: 'object', properties: {} }, req.body);
        const all = svc.syncAll({ manual: true });
        const done = await Promise.race([all, new Promise(ok => { setTimeout(() => ok(null), 25_000).unref?.(); })]);
        all.catch(() => {});
        return done ? { running: false, results: done.map(x => ({ id: x.id, count: x.count ?? 0, error: x.error ?? null, skipped: x.skipped ?? null })) } : { running: true, results: [] };
      }, { comp: 'ops' });

      ctx.route('GET', '/api/posta/zdroje', async () => sources().list().map(maskSource), { comp: 'ops' });

      ctx.route('POST', '/api/posta/zdroje', async req => {
        const v = input(IN_ADD_SOURCE, req.body);
        // vlastní server IMAP chce heslo aplikace stejně jako jeho změna (PUT) a odebrání: ukradená relace by jinak natrvalo
        // podstrčila svůj server a přes kódy chyb spojení zkoumala vnitřní síť. Gmail čte jen už připojený účet Google.
        if (v.kind !== 'gmail' && !req.session?.sudo) throw new HttpError(403, 'Připojení schránky chce potvrzení heslem.', { code: 'SUDO' });
        if (sources().count() >= 10) throw bad('Připojit jde nejvýš 10 schránek.', null);
        let rec;
        if (v.kind === 'gmail') {
          if (typeof ctx.api.google?.request !== 'function') throw new HttpError(409, 'Gmail se připojuje přes Nastavení → Google (oprávnění jen ke čtení pošty). Tato část teď není k dispozici.', { code: 'NO_GOOGLE' });
          if (sources().list().some(s => s.kind === 'gmail')) throw bad('Gmail už je připojený.', null, 'DUPLICATE');
          let address = null;
          try { address = (await createGmail(ctx.api.google.request).profile())?.emailAddress ?? null; } catch (e) {
            throw new HttpError(409, classify(e) === 'GOOGLE_AUTH' ? 'Nejdřív připojte Gmail v Nastavení → Google (jen čtení pošty).' : messageFor(classify(e)), { code: 'NO_GOOGLE' });
          }
          rec = { kind: 'gmail', name: v.name?.trim() || 'Gmail', address: isAddress(address ?? '') ? address.toLowerCase() : null, host: null, port: null, user: null, password: null, folders: {}, sync: {}, trusted: ['mx.google.com'], state: 'pripojeno', failures: 0, alerts: [] };
        } else {
          const address = (v.address ?? '').trim().toLowerCase();
          const host = (v.host ?? '').trim().toLowerCase().replace(/\.$/, '');
          const port = v.port ?? 993;
          if (!isAddress(address)) throw bad('Zadejte e-mailovou adresu.', 'address');
          if (OUTLOOK_MAIL.test(address) || OUTLOOK_HOST.test(host)) throw bad(OUTLOOK_TEXT, OUTLOOK_HOST.test(host) ? 'host' : 'address', 'OUTLOOK');
          if (!validHost(host)) throw bad('Zadejte název serveru IMAP, například imap.seznam.cz.', 'host');
          if (port === 143) throw bad('Nešifrovaný port 143 aplikace nepoužívá. Zadejte port pro IMAP přes TLS, obvykle 993.', 'port');
          if (!v.password) throw bad('Zadejte heslo pro aplikace.', 'password');
          const user = (v.user ?? '').trim() || address;
          if (sources().list().some(s => s.kind === 'imap' && s.host === host && (s.user || s.address) === user)) throw bad('Tahle schránka už je připojená.', 'address', 'DUPLICATE');
          const draft = { kind: 'imap', host, port, user, address, password: normalizePassword(host, v.password) };
          let folders;
          try {
            const imap = await openImap(draft, { ...svc.imapOpts, timeout: 20_000 });
            try { folders = await detectFolders(imap); } finally { await imap.logout(); }
          } catch (e) {
            const code = classify(e);
            const field = code === 'AUTH' ? 'password' : code === 'OAUTH_REQUIRED' ? 'host' : ['DNS', 'TLS', 'REFUSED', 'TIMEOUT'].includes(code) ? 'host' : null;
            // [ALERT] od serveru se má ukázat uživateli (RFC 3501, 7.1), často říká, co udělat; jen jako očištěný text
            const alert = (e?.alerts ?? []).map(x => cleanText(String(x)).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 300);
            const msg = code === 'AUTH' ? 'Server odmítl přihlášení. Zkontrolujte adresu a heslo; u Seznamu se zapnutým dvoufázovým ověřením použijte heslo pro aplikace.' : messageFor(code);
            throw bad(alert ? `${msg} Server schránky k tomu píše: „${alert}“` : msg, field, code);
          }
          rec = { ...draft, name: v.name?.trim() || address, folders: { inbox: folders.inbox, sent: folders.sent, drafts: folders.drafts }, folderList: folders.all, sync: {}, trusted: /^imap\.gmail\.com$/.test(host) ? ['mx.google.com'] : [], state: 'pripojeno', failures: 0, alerts: [] };
        }
        const saved = await sources().put(rec);
        await ctx.audit('sluzba.pripojena', { service: `posta-${saved.kind}` });
        svc.syncSource(saved.id, { manual: true }).catch(e => ctx.log(`posta: první načtení ${e?.code ?? e?.name ?? 'ERR'}`));
        return maskSource(saved);
      }, { comp: 'ops' });

      const updateSource = async req => {
        const v = input(IN_UPDATE_SOURCE, req.body);
        if (v.untrust !== undefined && v.trusted !== undefined) throw bad('Pošlete buď celý seznam, nebo jeden server k odebrání.', 'untrust');
        const s = getSource(req.params.id);
        const patch = {};
        if (v.name !== undefined) patch.name = v.name?.trim() || s.name;
        let retrusted = false, trustChange = 'zmeneno';
        // `untrust` odebere jeden server ze současného seznamu: dvě otevřená okna si tak navzájem nic nevrátí (viz inTurn)
        const wanted = v.untrust !== undefined ? (s.trusted ?? []).filter(x => String(x).toLowerCase() !== v.untrust) : v.trusted;
        if (wanted !== undefined) {
          patch.trusted = [...new Set(wanted)];
          // Odebrat důvěryhodný ověřovací server (i výchozí mx.google.com u Gmailu) = zprávy s DMARC fail ztratí vážné
          // varování. Přidat server = jeho dmarc/dkim=pass začne platit: podvržené oznámení datové schránky s hlavičkou
          // od cizího serveru by se stalo ověřeným (termín fikce, upozornění). Obojí oslabuje ochranu: jen s heslem aplikace.
          const norm = list => new Set(list.map(x => String(x).toLowerCase()));
          const before = norm(svc.trustedFor(s)), after = norm(svc.trustedFor({ ...s, trusted: patch.trusted }));
          retrusted = before.size !== after.size || [...before].some(x => !after.has(x));
          trustChange = [...before].every(x => after.has(x)) ? 'nastaveno' : [...after].every(x => before.has(x)) ? 'smazano' : 'zmeneno';
          if (retrusted && !req.session?.sudo) throw new HttpError(403, 'Změna důvěryhodných ověřovacích serverů chce potvrzení heslem.', { code: 'SUDO', field: 'trusted' });
        }
        if (v.folders) {
          const known = new Set((s.folderList ?? []).map(f => f.raw));
          for (const [k, x] of Object.entries(v.folders)) if (x && !known.has(x)) throw bad('Tahle složka na serveru není.', `folders.${k}`);
          // „nevybráno“ (null nebo '') se uloží jako '': další načtení ho nepřepíše automaticky nalezenou složkou
          const chosen = Object.fromEntries(Object.entries(v.folders).map(([k, x]) => [k, x || '']));
          patch.folders = { ...s.folders, ...chosen };
        }
        if (s.kind === 'imap') {
          const host = v.host !== undefined ? (v.host ?? '').trim().toLowerCase() : s.host;
          const port = v.port !== undefined ? v.port ?? 993 : s.port;
          const address = v.address !== undefined ? (v.address ?? '').trim().toLowerCase() : s.address;
          if (!validHost(host)) throw bad('Zadejte název serveru IMAP.', 'host');
          if (OUTLOOK_HOST.test(host) || OUTLOOK_MAIL.test(address ?? '')) throw bad(OUTLOOK_TEXT, 'host', 'OUTLOOK');
          if (port === 143) throw bad('Nešifrovaný port 143 aplikace nepoužívá. Zadejte port pro IMAP přes TLS, obvykle 993.', 'port');
          if (!isAddress(address ?? '')) throw bad('Zadejte e-mailovou adresu.', 'address');
          const moved = host !== s.host || port !== s.port;
          const pass = typeof v.password === 'string' ? v.password : null;
          // uložené heslo patří svému serveru: při změně serveru bez nového hesla se zahodí
          if (moved && !pass) throw bad('Při změně serveru zadejte heslo znovu.', 'password');
          const user = v.user !== undefined ? (v.user ?? '').trim() || address : s.user;
          // Uložené heslo patří svému serveru a uživateli: přesměrovat zdroj jinam z ukradené relace nesmí jít bez hesla
          // aplikace. Samotné nové heslo k IMAP (obnova po odmítnutém přihlášení) potvrzení nechce.
          const relinked = moved || user !== s.user;
          if (relinked && s.password && !req.session?.sudo) throw new HttpError(403, 'Změna serveru nebo uživatele schránky chce potvrzení heslem.', { code: 'SUDO', field: moved ? 'host' : 'user' });
          Object.assign(patch, { host, port, address, user });
          if (pass) {
            patch.password = normalizePassword(host, pass);
            patch.state = 'pripojeno';
            patch.failures = 0;
            patch.nextTryAt = null;
            patch.error = null;
          }
          if (moved) patch.sync = {};
        }
        const out = await sources().patch(s.id, patch);
        if (retrusted) {
          await ctx.audit('nastaveni.zmena', { section: 'posta', field: 'trusted', change: trustChange });
        }
        if (s.kind === 'imap' && (out.host !== s.host || out.port !== s.port || out.user !== s.user)) {
          await ctx.audit('nastaveni.zmena', { section: 'posta', field: out.host !== s.host || out.port !== s.port ? 'server' : 'user', change: 'zmeneno' });
        }
        if (patch.password) svc.syncSource(s.id, { manual: true }).catch(() => {});
        return maskSource(out);
      };
      ctx.route('PUT', '/api/posta/zdroje/:id', req => inTurn(() => updateSource(req)), { comp: 'ops' });

      ctx.route('DELETE', '/api/posta/zdroje/:id', async req => {
        const s = getSource(req.params.id);
        const removed = await svc.removeSource(s.id);
        await ctx.audit('sluzba.odpojena', { service: `posta-${s.kind}`, count: removed });
        return { ok: true, removed };
      }, { comp: 'ops', sudo: true });

      ctx.route('POST', '/api/posta/zdroje/:id/nacist', async req => {
        input({ type: 'object', properties: {} }, req.body);
        const s = getSource(req.params.id);
        const run = svc.syncSource(s.id, { manual: true });
        const r = await Promise.race([run, new Promise(ok => { setTimeout(() => ok(null), 25_000).unref?.(); })]);
        run.catch(() => {});
        return r ? { running: false, count: r.count ?? 0, error: r.error ?? null, skipped: r.skipped ?? null } : { running: true };
      }, { comp: 'ops' });
    },
  };
}

export default createPosta();
