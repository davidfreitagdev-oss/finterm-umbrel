// Jádro modulu Pošta: načítání (IMAP, Gmail), navazující kroky (AI, faktury, cesty, datová schránka) a pohledy.
// Moduly ai, dokumenty, ucty, cesty, terminy a google se volají jen za běhu přes ctx.api a mohou chybět.
import { HttpError, LockedError, localDay, newId } from '../../util.js';
import { validate } from '../../schema.js';
import { parseMessage, findPart } from '../../mail/mime.js';
import { createGmail, payloadToMessage, RAW_LIMIT } from '../../mail/gmail.js';
import { buildRecord } from './record.js';
import { MAIL } from './schema.js';
import { AUTH_CODES } from '../../mail/imap.js';
import { openImap, detectFolders, syncFolder, fetchPart, ATTACHMENT_LIMIT } from './imapsync.js';

const DAY = 86_400_000;
const iso = ts => new Date(ts).toISOString();
const TEXT_DAYS = 180;
const HEAD_DAYS = 365;
const AI_BUSY = new Set(['ceka', 'bezi']);

export const OUTLOOK_TEXT = 'Outlook.com a Hotmail nejde připojit heslem ani heslem pro aplikace: Microsoft od září 2024 vyžaduje přihlášení OAuth2, které Moje zatím neumí. Můžete si v Outlooku nastavit přeposílání do schránky, kterou připojit jde (Seznam, Gmail).';

const MESSAGES = {
  AUTH: 'Server odmítl přihlášení. Zkontrolujte heslo pro aplikace a uložte ho znovu; dokud to neuděláte, pošta se nenačítá.',
  OAUTH_REQUIRED: OUTLOOK_TEXT,
  TLS: 'Certifikát serveru se nepodařilo ověřit nebo server na tomto portu nemluví přes TLS. Spojení bylo odmítnuto.',
  DNS: 'Server s tímto názvem se nepodařilo najít.',
  REFUSED: 'Server spojení odmítl. Zkontrolujte název serveru a port (obvykle 993).',
  TIMEOUT: 'Server neodpověděl včas.',
  NETWORK: 'Spojení se serverem pošty se přerušilo.',
  TOO_LARGE: 'Server poslal příliš velkou odpověď.',
  UNAVAILABLE: 'Server pošty je dočasně nedostupný, zkusí se to později.',
  PROTOCOL: 'Server pošty odpověděl neočekávaně.',
  FORBIDDEN: 'Server pošty odpověděl neočekávaně.',
  SLOW: 'Načítání trvalo příliš dlouho, pokračuje se příště.',
  STALE: 'Složka se na serveru změnila; načtěte poštu znovu.',
  NOT_FOUND: 'Zpráva nebo příloha už na serveru není.',
  GOOGLE_AUTH: 'Připojení ke Googlu je potřeba obnovit v Nastavení → Google.',
  GMAIL_TOO_LARGE: 'Zpráva nebo příloha je v Gmailu příliš velká na stažení do aplikace. Otevřete ji přímo v Gmailu.',
  RATE: 'Google dočasně omezil počet dotazů, zkusí se to později.',
  NO_GOOGLE: 'Připojení ke Googlu není k dispozici. Připojte Gmail v Nastavení → Google.',
  CONFIG: 'Nastavení schránky je neúplné.',
  ERR: 'Načítání pošty selhalo.',
};

export function classify(e) {
  if (e?.name === 'ImapError') return AUTH_CODES.has(e.code) ? 'AUTH' : MESSAGES[e.code] ? e.code : 'PROTOCOL';
  if (e?.name === 'GmailError') return e.code === 'AUTH' ? 'GOOGLE_AUTH' : e.code === 'TOO_LARGE' ? 'GMAIL_TOO_LARGE' : MESSAGES[e.code] ? e.code : 'ERR';
  if (MESSAGES[e?.code]) return e.code;
  return 'ERR';
}
export const messageFor = code => MESSAGES[code] ?? MESSAGES.ERR;

const safe = async (ctx, what, fn) => {
  try { return await fn(); } catch (e) {
    if (e instanceof LockedError) throw e;
    ctx.log(`posta: ${what} ${String(e?.code ?? e?.name ?? 'ERR').replace(/[^\w-]/g, '').slice(0, 40)}`);
    return undefined;
  }
};

const isHigh = rec => rec.hints?.some(h => h.level === 'high');

// Volitelné části záznamu, které jdou při nesouladu se schématem vynechat. Varování (hints) mezi nimi nejsou: zpráva
// bez varování by vypadala bezpečněji, než je; když neprojdou, zpráva se raději přeskočí.
const DROPPABLE = { messageId: null, inReplyTo: null, references: [], invite: null, links: [], notes: [], quote: null, signature: null, replyTo: [], cc: [], datovka: null, lang: null, authserv: null };

/** Ověří nový záznam proti schématu MAIL; vadnou volitelnou část vynechá. → true = jde uložit */
export function fitSchema(rec) {
  for (let k = 0; k < 10; k++) {
    const { id, ...fields } = rec; // id přidělí aplikace, schéma kolekce ho nezná
    const r = validate(MAIL, fields);
    if (r.ok) return true;
    const top = r.errors[0].path.split(/[.[]/)[0];
    if (!Object.hasOwn(DROPPABLE, top) || JSON.stringify(rec[top]) === JSON.stringify(DROPPABLE[top])) return false;
    rec[top] = structuredClone(DROPPABLE[top]);
  }
  return false;
}

export const dataBoxTerm = r => ({ sourceKey: `datovka-mail:${r.id}`, title: 'Datová schránka: doručení fikcí', neutral: 'Datová schránka', date: r.datovka.fiction, kind: 'datovka', leadDays: [3, 1], link: `#/posta/vse/${r.id}` });
const isEmail = s => typeof s === 'string' && /^[^\s@<>]{1,64}@[A-Za-z0-9.-]{1,253}$/.test(s);

/** Stav zprávy s ohledem na uplynulé odložení. */
export function effectiveState(r, now) {
  return r.state === 'odlozena' && r.snoozeUntil && Date.parse(r.snoozeUntil) <= now ? 'nova' : r.state;
}

/** Zpráva patří do „K vyřízení“: přijatá, nevyřízená, ne hromadná ani zpravodaj. */
export function isTodo(r, now) {
  return r.dir === 'in' && effectiveState(r, now) === 'nova' && !r.bulk && r.ai?.category !== 'newsletter';
}

export function createService(ctx, { connect, tlsConnect, timeout } = {}) {
  const mails = () => ctx.col('mails');
  const sources = () => ctx.col('mailSources');
  const running = new Map();
  const deleting = new Set();

  const aiOn = () => { try { return !!ctx.api.ai?.enabled?.(); } catch { return false; } };
  const settings = () => ctx.settings.get();
  const imapOpts = { connect, tlsConnect, timeout };

  /** Průchod všemi zprávami bez kopírování; `fn` čte, nikdy nemění. */
  function scan(fn) { mails().list(r => { fn(r); return false; }); }

  function ownAddresses(src) {
    return [...new Set([src.address, src.user].filter(isEmail).map(x => x.toLowerCase()))];
  }

  /** Lidé, kterým jste psali: jméno → adresa, pro varování „známé jméno, jiná adresa“. */
  function knownContacts(sourceId) {
    const m = new Map();
    scan(r => {
      if (r.sourceId !== sourceId || r.dir !== 'out' || m.size > 2000) return;
      for (const a of [...r.to, ...r.cc]) if (a.addr && a.name && !m.has(a.addr)) m.set(a.addr, a.name);
    });
    return m;
  }

  const trustedFor = src => (src.trusted?.length ? src.trusted : src.kind === 'gmail' || /^imap\.gmail\.com$/i.test(src.host ?? '') ? ['mx.google.com'] : []);

  /**
   * Oznámení datové schránky: `verified` = odesílatele ověřil server, kterému uživatel důvěřuje teď (odebraná důvěra tak platí
   * hned i pro starší zprávy a nic se nepřepisuje); `confirmed` = ověřené, nebo termín přidal uživatel sám. V záznamu znamená
   * datovka.verified „ověřené při načtení“ a k němu patří termín založený samočinně; ruční potvrzení má verified false.
   */
  function boxState(r) {
    if (!r.datovka) return null;
    const src = r.datovka.verified === true && r.authserv ? sources().get(r.sourceId) : null;
    const verified = !!src && trustedFor(src).some(x => String(x).toLowerCase() === r.authserv);
    return { ...r.datovka, verified, confirmed: verified || (r.datovka.verified !== true && r.flow?.datovka === 'termin') };
  }

  /** Platí ověření i teď? Po zamčení (seznam důvěry nejde přečíst) rozhoduje stav při načtení, aby se navazující kroky neztratily. */
  function verifiedNow(rec) {
    try { return !!boxState(rec)?.verified; } catch (e) { if (!(e instanceof LockedError)) throw e; return !!rec.datovka?.verified; }
  }

  /* ---------- příjem zpráv ---------- */

  /** Uloží nové zprávy jedné dávky a spustí navazující kroky. → ID nových záznamů */
  async function ingest(src, items, info, { fresh = false } = {}) {
    const col = mails();
    const recs = [], extra = [];
    const cutoff = ctx.clock() - HEAD_DAYS * DAY;
    // čerstvě pro každou dávku; odebrání důvěry uprostřed dávky hlídá verifiedNow v afterIngest
    const trusted = trustedFor(sources().get(src.id) ?? src);
    for (const it of items) {
      if (col.by('remoteId', it.remoteId).some(r => r.sourceId === src.id)) continue;
      let built;
      try {
        built = buildRecord(it.msg, { sourceId: src.id, dir: it.dir, remoteId: it.remoteId, gmailThread: it.gmailThread, size: it.size, internalDate: it.internalDate, own: info.own, known: info.known, trusted, attachments: it.attachments });
      } catch { continue; }
      const { rec } = built;
      if (Date.parse(rec.at) < cutoff) continue;
      if (rec.messageId) {
        // po změně UIDVALIDITY nebo u téže zprávy v jiném štítku: jen nové ID, žádný duplikát
        const dup = col.by('messageId', rec.messageId).find(r => r.sourceId === src.id && r.dir === it.dir);
        if (dup) { if (fresh && dup.remoteId !== it.remoteId) await col.patch(dup.id, { remoteId: rec.remoteId }); continue; }
      }
      rec.id = newId();
      if (rec.dir === 'in' && !rec.bulk) rec.ai = { status: 'vypnuto' };
      // jedna zpráva s hodnotou mimo meze schématu nesmí shodit dávku ani zastavit posun UID (pak by načítání stálo navždy)
      if (!fitSchema(rec)) { ctx.log('posta: zprava preskocena (mimo meze)'); continue; }
      recs.push(rec);
      extra.push({ rec, buffers: built.buffers, trips: built.trips, raw: it.raw ?? null });
    }
    if (!recs.length || deleting.has(src.id) || !sources().get(src.id)) return [];
    let saved = recs;
    try { await col.putMany(recs); } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 422) throw e;
      // pojistka: záznam, který přesto neprojde, se přeskočí a ostatní se uloží
      saved = [];
      for (const r of recs) {
        try { await col.put(r); saved.push(r); } catch (e2) {
          if (!(e2 instanceof HttpError) || e2.status !== 422) throw e2;
          ctx.log('posta: zprava preskocena (zapis)');
        }
      }
    }
    const ok = new Set(saved.map(r => r.id));
    for (const x of extra) if (ok.has(x.rec.id)) await afterIngest(x.rec, x);
    return saved.map(r => r.id);
  }

  /** Kroky po uložení nové zprávy: termín fikce, cesty, faktury, třídění AI. */
  async function afterIngest(rec, { buffers, trips, raw }) {
    const flow = { ...rec.flow };
    const high = isHigh(rec);
    // termín z cizího e-mailu jen u ověřeného odesílatele; jinak ho uživatel přidá v detailu zprávy (MODULY kap. 1: návrh)
    const verified = verifiedNow(rec);
    if (verified && ctx.api.terminy?.upsert) {
      const ok = await safe(ctx, 'terminy', () => ctx.api.terminy.upsert(dataBoxTerm(rec)));
      if (ok !== undefined) flow.datovka = 'termin';
    }
    if (rec.datovka) {
      const body = verified ? 'Do datové schránky přišla zpráva. Podrobnosti jsou v části Moje.' : 'Přišel e-mail, který se hlásí jako oznámení z datové schránky. Ověřte ho v části Moje.';
      await safe(ctx, 'notify', () => ctx.notify('posta', { title: 'Datová schránka', body, dedupe: `datovka:${rec.id}` }));
    }
    if (trips.length && !high && ctx.api.cesty?.propose) {
      // celou zprávu přečte modul Cesty sám (stejné klíče jako u ručně nahraného .eml); jinak položky přečtené zde
      const own = trips.map(t => ({ ...t, via: 'jine' }));
      const whole = raw?.length && raw.length <= 8 * 1024 * 1024;
      let ok = await safe(ctx, 'cesty', () => ctx.api.cesty.propose(whole ? [{ eml: raw }] : own, { type: 'mail', ref: rec.id }));
      // Rozbor celé zprávy neproběhl (plná fronta rozborů, zastavení): položky přečtené zde rozbor nepotřebují
      if (ok === undefined && whole) ok = await safe(ctx, 'cesty', () => ctx.api.cesty.propose(own, { type: 'mail', ref: rec.id }));
      if (ok !== undefined) flow.trips = trips.length;
    }
    let files = rec.files;
    if (!high && files.some(f => f.invoice) && ctx.api.dokumenty?.add) ({ files, state: flow.invoice } = await saveInvoices(rec, { buffers, flow }));
    const patch = { flow };
    if (files !== rec.files) patch.files = files;
    if (rec.dir === 'in' && !rec.bulk && !rec.otp && aiOn()) patch.ai = { status: 'ceka' };
    const changed = JSON.stringify(patch.flow) !== JSON.stringify(rec.flow) || patch.files || patch.ai;
    if (changed) await mails().patch(rec.id, patch);
    if (patch.ai) await requestTriage(rec.id);
  }

  async function requestTriage(id) {
    const r = await safe(ctx, 'ai.triage', () => ctx.api.ai.triage(id));
    // modul ai výsledek obvykle zapíše sám; vrátí-li ho rovnou, zapíše se zde
    if (r && typeof r === 'object' && ('category' in r || 'needsReply' in r)) {
      const cur = mails().get(id);
      if (cur) await mails().patch(id, { ai: { ...r, status: r.status ?? 'hotovo', at: r.at ?? iso(ctx.clock()) } });
    }
  }

  async function requestReplies(id, { hint = null, tone = null } = {}) {
    const cur = mails().get(id);
    if (!cur) return;
    await mails().patch(id, { replies: { ...(cur.replies ?? {}), items: cur.replies?.items ?? [], status: 'ceka', hint, tone, at: null, error: null } });
    const r = await safe(ctx, 'ai.replies', () => ctx.api.ai.replies(id, { hint: hint ?? undefined, tone: tone ?? undefined }));
    if (r && typeof r === 'object' && Array.isArray(r.items)) {
      await mails().patch(id, { replies: { status: 'hotovo', items: r.items.slice(0, 3).map(x => ({ title: String(x.title ?? '').slice(0, 60), text: String(x.text ?? '').slice(0, 6000) })), hint, tone, at: iso(ctx.clock()), model: r.model ?? null } });
    }
  }

  /** Faktury v příloze → Dokumenty (kind faktura, čtení), s daty z AI → návrh účtu. */
  async function saveInvoices(rec, { buffers, flow = rec.flow, triage = null }) {
    const files = rec.files.map(f => ({ ...f }));
    let idx = files.map((f, i) => i).filter(i => files[i].invoice && !files[i].docId);
    if (!idx.length && triage) idx = files.map((f, i) => i).filter(i => /pdf|xml|image\//.test(files[i].mime) && !files[i].inline && !files[i].docId).slice(0, 1);
    let docId = files.find(f => f.docId)?.docId ?? null;
    for (const i of idx.slice(0, 3)) {
      let buf = buffers?.get(files[i].part) ?? null;
      if (!buf) buf = await safe(ctx, 'priloha', () => attachmentBytes(rec, files[i]));
      if (!buf?.length) continue;
      const r = await safe(ctx, 'dokumenty', () => ctx.api.dokumenty.add({ buffer: buf, name: files[i].name, title: rec.subject || files[i].name, kind: 'faktura', date: localDay(rec.at), tags: ['pošta'], source: { type: 'mail', ref: rec.id }, read: true }));
      if (r?.id) { files[i].docId = String(r.id).slice(0, 120); docId ??= files[i].docId; }
    }
    let state = docId ? 'ulozeno' : flow?.invoice ?? null;
    if (triage && ctx.api.ucty?.propose) {
      const inv = invoiceFields(triage);
      if (inv.amount !== null || inv.vs) {
        const warnings = rec.hints.filter(h => h.level !== 'info').slice(0, 10).map(h => ({ code: 'POSTA', level: 'warn', text: `E-mail s fakturou: ${h.text}` }));
        const ok = await safe(ctx, 'ucty', () => ctx.api.ucty.propose({ ...inv, source: { type: 'mail', ref: rec.id }, docId, mailId: rec.id, warnings }));
        if (ok !== undefined) state = 'navrzeno';
      }
    }
    return { files, state };
  }

  /* ---------- načítání ---------- */

  async function syncImap(src) {
    const st = settings().mail;
    const imap = await openImap(src, imapOpts);
    try {
      const folders = await detectFolders(imap, src.folders ?? {});
      await sources().patch(src.id, { folders: { inbox: folders.inbox, sent: folders.sent, drafts: folders.drafts }, folderList: folders.all, capabilities: [...imap.caps].slice(0, 60).map(c => c.slice(0, 60)) });
      const info = { own: ownAddresses(src), known: knownContacts(src.id) };
      const ids = [];
      for (const [dir, raw] of [['in', folders.inbox], ['out', folders.sent]]) {
        if (!raw) continue;
        const prev = sources().get(src.id)?.sync?.[dir] ?? null;
        await syncFolder(imap, raw, prev, {
          sinceDays: st.days, max: 200, now: ctx.clock(), deadline: Date.now() + 4 * 60_000,
          onBatch: async (items, { fresh, uidvalidity }) => { ids.push(...await ingest(src, items.map(it => ({ ...it, dir, remoteId: `${dir}:${uidvalidity}:${it.uid}` })), info, { fresh })); },
          onState: async s => { const cur = sources().get(src.id); if (cur) await sources().patch(src.id, { sync: { ...(cur.sync ?? {}), [dir]: s } }); },
        });
      }
      return { count: ids.length, alerts: imap.alerts };
    } finally {
      await imap.logout();
    }
  }

  async function syncGmail(src) {
    const request = ctx.api.google?.request;
    if (typeof request !== 'function') throw Object.assign(new Error('google'), { code: 'NO_GOOGLE' });
    const g = createGmail(request);
    const now = ctx.clock();
    const after = src.gmailAfter ? src.gmailAfter - 2 * 86_400 : Math.floor(now / 1000) - settings().mail.days * 86_400;
    const list = await g.listIds({ afterSec: after, max: 300 });
    const info = { own: ownAddresses(src), known: knownContacts(src.id) };
    const fresh = list.filter(m => !mails().by('remoteId', `g:${m.id}`).some(r => r.sourceId === src.id)).reverse();
    const ids = [];
    for (let i = 0; i < fresh.length; i += 20) {
      const items = [];
      for (const m of fresh.slice(i, i + 20)) {
        try {
          const meta = await g.meta(m.id);
          const labels = Array.isArray(meta?.labelIds) ? meta.labelIds : [];
          if (labels.some(l => ['DRAFT', 'SPAM', 'TRASH', 'CHAT'].includes(l))) continue;
          const size = Number(meta?.sizeEstimate) || 0;
          let raw = null;
          // odhad velikosti od Googlu nemusí sedět: příliš velká celá zpráva se načte jako strom částí
          if (size <= RAW_LIMIT) { try { raw = (await g.raw(m.id)).bytes; } catch (e) { if (e?.code !== 'TOO_LARGE') throw e; } }
          const msg = raw ? parseMessage(raw) : payloadToMessage((await g.full(m.id))?.payload);
          const thread = /^[A-Za-z0-9_-]{1,64}$/.test(meta?.threadId ?? '') ? meta.threadId : m.threadId;
          items.push({ dir: labels.includes('SENT') ? 'out' : 'in', msg, raw, remoteId: `g:${m.id}`, gmailThread: thread, size, internalDate: Number(meta?.internalDate) || null });
        } catch (e) {
          if (e?.code === 'AUTH' || e?.code === 'RATE' || e instanceof LockedError) throw e;
          // zpráva příliš velká i jako strom částí: přeskočí se (zůstane v Gmailu), ostatní se načítají dál
          if (e?.code === 'TOO_LARGE') ctx.log('posta: zpráva z Gmailu je příliš velká, přeskočena');
        }
      }
      ids.push(...await ingest(src, items, info));
    }
    await sources().patch(src.id, { gmailAfter: Math.floor(now / 1000) });
    return { count: ids.length, alerts: [] };
  }

  /** Jeden zdroj; souběžná volání sdílí jeden běh. manual = i před uplynutím prodlevy po chybě. */
  function syncSource(id, { manual = false } = {}) {
    if (running.has(id)) return running.get(id);
    const run = (async () => {
      const src = sources().get(id);
      if (!src) return { id, skipped: 'missing' };
      const now = ctx.clock();
      if (src.state === 'heslo') return { id, skipped: 'heslo' };
      if (!manual && src.nextTryAt && Date.parse(src.nextTryAt) > now) return { id, skipped: 'later' };
      try {
        const r = src.kind === 'imap' ? await syncImap(src) : await syncGmail(src);
        if (sources().get(id)) await sources().patch(id, { state: 'pripojeno', lastSync: iso(now), lastOk: iso(ctx.clock()), error: null, failures: 0, nextTryAt: null, alerts: (r.alerts ?? []).slice(0, 5) });
        return { id, count: r.count };
      } catch (e) {
        if (e instanceof LockedError) throw e;
        const code = classify(e);
        const failures = Math.min(1000, (src.failures ?? 0) + 1);
        const stop = code === 'AUTH' || code === 'OAUTH_REQUIRED';
        const delay = code === 'GOOGLE_AUTH' || code === 'NO_GOOGLE' ? 60 : [5, 15, 60][Math.min(failures, 3) - 1];
        ctx.log(`posta: zdroj ${id.slice(0, 8)} chyba ${code}`);
        if (sources().get(id)) {
          await sources().patch(id, {
            state: stop ? 'heslo' : 'chyba', lastSync: iso(now), error: { code, message: messageFor(code), at: iso(now) }, failures,
            nextTryAt: stop ? null : iso(now + delay * 60_000), alerts: (e.alerts ?? []).slice(0, 5).map(a => String(a).slice(0, 300)),
          });
        }
        return { id, error: code };
      }
    })().finally(() => running.delete(id));
    running.set(id, run);
    return run;
  }

  async function syncAll({ manual = false } = {}) {
    const out = [];
    for (const s of sources().list()) out.push(await syncSource(s.id, { manual }));
    if (!manual) await catchUpAi();
    return out;
  }

  /** AI se připojila později: roztřídit čerstvé nevyřízené zprávy, které čekají ve stavu „vypnuto“. */
  async function catchUpAi() {
    if (!aiOn()) return;
    const now = ctx.clock(), ids = [];
    scan(r => { if (ids.length < 30 && r.ai?.status === 'vypnuto' && isTodo(r, now) && !r.otp && now - Date.parse(r.at) < 3 * DAY) ids.push(r.id); });
    for (const id of ids) { await mails().patch(id, { ai: { status: 'ceka' } }); await requestTriage(id); }
  }

  /** Po otevření části: fronta AI je jen v paměti, rozpracované úlohy se zařadí znovu podle stavu záznamů. */
  async function requeue() {
    if (!aiOn()) return;
    const triage = [], replies = [];
    // modul ai rozpracované úlohy se svým časem (at) obnovuje sám; zde jen ty, které k němu vůbec nedošly
    scan(r => {
      if (AI_BUSY.has(r.ai?.status) && !r.ai.at) triage.push(r.id);
      if (AI_BUSY.has(r.replies?.status) && !r.replies.at) replies.push({ id: r.id, hint: r.replies.hint ?? null, tone: r.replies.tone ?? null });
    });
    for (const id of triage.slice(0, 200)) await requestTriage(id);
    for (const r of replies.slice(0, 50)) await requestReplies(r.id, r);
  }

  /** Po roztřídění AI: návrhy odpovědí, faktura, cesta, upozornění na naléhavé. */
  async function followUp(id) {
    const rec = mails().get(id);
    if (!rec || rec.ai?.status !== 'hotovo') return;
    // text, který dává pokyny pro AI, je znak podvodu: nic automaticky
    const high = isHigh(rec) || rec.ai.category === 'podezrele' || rec.ai.aiInstruction === true;
    const s = settings();
    if (rec.dir === 'in' && rec.ai.needsReply === true && !high && s.mail.autoReplies && !rec.replies && aiOn()) await requestReplies(id, { tone: s.me.replyTone ?? null });
    const after = mails().get(id) ?? rec;
    if (rec.ai.invoice && typeof rec.ai.invoice === 'object' && !high && !['navrzeno'].includes(after.flow?.invoice) && (ctx.api.dokumenty?.add || ctx.api.ucty?.propose)) {
      const r = ctx.api.dokumenty?.add ? await saveInvoices(after, { triage: rec.ai.invoice }) : { files: after.files, state: after.flow?.invoice ?? null };
      if (!ctx.api.dokumenty?.add && ctx.api.ucty?.propose) {
        const inv = invoiceFields(rec.ai.invoice);
        if (inv.amount !== null && (await safe(ctx, 'ucty', () => ctx.api.ucty.propose({ ...inv, source: { type: 'mail', ref: id }, docId: null, mailId: id, warnings: [] }))) !== undefined) r.state = 'navrzeno';
      }
      await mails().patch(id, { files: r.files, flow: { ...(mails().get(id)?.flow ?? {}), invoice: r.state } });
    }
    const trip = [rec.ai.trip].flat().filter(x => x && typeof x === 'object' && !Array.isArray(x)).slice(0, 10);
    if (trip.length && !high && !after.flow?.trips && ctx.api.cesty?.propose) {
      if ((await safe(ctx, 'cesty', () => ctx.api.cesty.propose(trip, { type: 'mail', ref: id }))) !== undefined) await mails().patch(id, { flow: { ...(mails().get(id)?.flow ?? {}), trips: trip.length } });
    }
    if (rec.ai.priority === 1 && s.mail.notifyUrgent && effectiveState(rec, ctx.clock()) === 'nova' && !high) {
      await safe(ctx, 'notify', () => ctx.notify('posta', { title: 'Pošta', body: 'Jeden e-mail je označený jako naléhavý.', dedupe: `urgent:${id}` }));
    }
  }

  /* ---------- přílohy na žádost ---------- */

  async function attachmentBytes(rec, file) {
    const src = sources().get(rec.sourceId);
    if (!src) throw new HttpError(404, 'Zdroj pošty už neexistuje.', { code: 'NOT_FOUND' });
    if (src.kind === 'imap') {
      const m = /^(in|out):(\d+):(\d+)$/.exec(rec.remoteId);
      const folder = m && src.folders?.[m[1] === 'in' ? 'inbox' : 'sent'];
      if (!m || !folder || !/^\d+(?:\.\d+)*$/.test(file.part)) throw new HttpError(404, 'Přílohu nejde na serveru najít.', { code: 'NOT_FOUND' });
      const imap = await openImap(src, imapOpts);
      try { return await fetchPart(imap, folder, +m[2], +m[3], file.part); } finally { await imap.logout(); }
    }
    const request = ctx.api.google?.request;
    if (typeof request !== 'function' || !rec.remoteId.startsWith('g:')) throw new HttpError(409, messageFor('NO_GOOGLE'), { code: 'NO_GOOGLE' });
    // stejný strop jako u IMAP; větší přílohu by Gmail poslal jako odpověď nad strop a připojení by se zbytečně pozastavilo
    if (file.size > ATTACHMENT_LIMIT) throw new HttpError(413, 'Příloha je větší než 25 MB. Stáhněte ji přímo v Gmailu.', { code: 'TOO_LARGE' });
    const g = createGmail(request), gid = rec.remoteId.slice(2);
    if (file.part.startsWith('g:')) {
      const p = findPart(payloadToMessage((await g.full(gid))?.payload).root, file.part);
      if (p?.attachmentId) return g.attachment(gid, p.attachmentId, { size: p.size ?? file.size });
      return p?.content ?? null;
    }
    return findPart(parseMessage((await g.raw(gid)).bytes).root, file.part)?.content ?? null;
  }

  /* ---------- pohledy ---------- */

  /** Kdo čeká na odpověď: poslední zpráva vlákna je přijatá a starší než 3 dny, nebo moje s otázkou a 5 dní bez odezvy. */
  function waiting(now = ctx.clock(), limit = 100) {
    const last = new Map();
    scan(r => {
      const k = `${r.sourceId}|${r.threadId}`;
      const cur = last.get(k);
      if (!cur || r.at > cur.at) last.set(k, r);
    });
    const theirs = [], mine = [];
    for (const r of last.values()) {
      const age = now - Date.parse(r.at);
      if (r.waitHidden || age > 60 * DAY) continue;
      if (r.dir === 'in') {
        if (age < 3 * DAY || r.bulk || isHigh(r) || effectiveState(r, now) !== 'nova') continue;
        if (r.ai?.status === 'hotovo' && r.ai.needsReply !== true) continue; // s AI jen needsReply
        if (r.ai?.category === 'newsletter' || r.ai?.category === 'podezrele') continue;
        theirs.push({ id: r.id, at: r.at });
      } else if (r.question && age >= 5 * DAY) mine.push({ id: r.id, at: r.at });
    }
    // bez AI jich ve velké schránce čekají stovky: kopírují a posílají se jen ty, které čekají nejdéle
    const get = list => list.sort((a, b) => (a.at < b.at ? -1 : 1)).slice(0, limit).map(x => mails().get(x.id)).filter(Boolean);
    return { theirs: get(theirs), mine: get(mine), theirsTotal: theirs.length, mineTotal: mine.length };
  }

  /* ---------- úklid ---------- */

  async function retention() {
    const now = ctx.clock(), del = [], trim = [];
    scan(r => {
      const t = Date.parse(r.at);
      if (now - t > HEAD_DAYS * DAY) del.push(r.id);
      else if (now - t > TEXT_DAYS * DAY && !r.textRemoved) trim.push(r.id);
    });
    // Roční úklid jde dávkou: jedno smazání (jedno zhuštění deníku) a jeden zápis zkrácení, ne stovky zápisů po jedné zprávě.
    if (del.length) await mails().delMany(del);
    const cut = [];
    for (const id of trim) {
      const r = mails().get(id, { clone: false });
      if (!r) continue;
      const ai = r.ai ? { status: r.ai.status, category: r.ai.category ?? null, priority: r.ai.priority ?? null, needsReply: r.ai.needsReply ?? null } : null;
      cut.push({ id, fields: { text: null, quote: null, signature: null, links: [], replies: null, ai, textRemoved: true } });
    }
    // erase: zkrácený text nesmí zůstat čitelný ve starších řádcích deníku (zhustí se jako po smazání)
    if (cut.length) await mails().patchMany(cut, { erase: true });
    return { deleted: del.length, trimmed: trim.length };
  }

  async function wakeSnoozed() {
    const now = ctx.clock(), ids = [];
    scan(r => { if (r.state === 'odlozena' && r.snoozeUntil && Date.parse(r.snoozeUntil) <= now) ids.push(r.id); });
    for (const id of ids) await mails().patch(id, { state: 'nova', snoozeUntil: null });
  }

  /** Smaže zdroj a jeho místní zprávy; pošta na serveru zůstane beze změny. */
  async function removeSource(id) {
    deleting.add(id);
    try {
      const r = running.get(id);
      if (r) await Promise.race([r.catch(() => {}), new Promise(ok => { setTimeout(ok, 10_000).unref?.(); })]);
      const ids = mails().by('sourceId', id).map(m => ({ id: m.id, datovka: !!m.datovka }));
      for (const m of ids) {
        if (m.datovka && ctx.api.terminy?.remove) await safe(ctx, 'terminy', () => ctx.api.terminy.remove(`datovka-mail:${m.id}`));
      }
      // všechny zprávy zdroje jedním smazáním (jedno zhuštění deníku), ne stovky zápisů
      if (ids.length) await mails().delMany(ids.map(m => m.id));
      await sources().del(id);
      return ids.length;
    } finally { deleting.delete(id); }
  }

  return {
    boxState, scan, aiOn, syncSource, syncAll, ingest, followUp, requeue, requestTriage, requestReplies, saveInvoices, attachmentBytes, waiting, retention, wakeSnoozed,
    removeSource, running, trustedFor, ownAddresses, imapOpts,
  };
}

/** Pole faktury z výstupu AI na vstup ucty.propose; nic jiného se nepředá. */
export function invoiceFields(x) {
  const pick = (...keys) => { for (const k of keys) if (x?.[k] !== undefined && x[k] !== null && x[k] !== '') return x[k]; return null; };
  const text = (v, n) => (v === null ? null : String(v).slice(0, n));
  const amount = pick('amount', 'total', 'totalAmount');
  return {
    vendor: text(pick('vendor', 'supplier', 'issuer'), 200), ico: text(pick('ico', 'companyId'), 20),
    amount: Number.isFinite(Number(amount)) && amount !== null ? Math.round(Number(amount) * 100) / 100 : null,
    currency: text(pick('currency'), 3), issued: text(pick('issued', 'issueDate'), 10), due: text(pick('due', 'dueDate'), 10),
    vs: text(pick('vs', 'variableSymbol'), 10), account: text(pick('account', 'bankAccount', 'iban'), 50),
  };
}
