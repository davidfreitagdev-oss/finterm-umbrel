// Cesty: rezervace z potvrzení (k potvrzení), cesty, které je spojují, a kontrola nocí, přesunů a dokladů.
// Časy jsou místní, jak stojí v potvrzení: zobrazují se z textu, nikdy se nepřepočítávají na čas prohlížeče.
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey } from '../core/fmt.js';
import { api, isQuiet, ApiError } from '../core/api.js';
import {
  card, button, menu, notice, empty, list, row, table, form, modal, ask, toast, badge, aiBadge, kv, reader, fileDrop, searchField, chips,
  errorText, deferred, extLink, copyButton,
} from '../core/ui.js';
import { review } from '../core/review.js';
import { registerPage, href, go, refresh, routeExists } from '../core/router.js';
import { refreshBadges } from '../core/shell.js';

const KINDS = [['let', 'Let'], ['vlak', 'Vlak'], ['autobus', 'Autobus'], ['ubytovani', 'Ubytování'], ['auto', 'Auto'], ['akce', 'Akce'], ['jine', 'Jiné']];
const KIND_LABEL = Object.fromEntries(KINDS);
const KIND_ICON = { let: 'cesty', vlak: 'cesty', autobus: 'cesty', ubytovani: 'domacnost', auto: 'car', akce: 'star', jine: 'cesty' };
const TRANSPORT = new Set(['let', 'vlak', 'autobus']);
const MOVE = new Set(['let', 'vlak', 'autobus', 'auto', 'jine']);
const CURRENCIES = ['CZK', 'EUR', 'USD', 'GBP', 'CHF', 'PLN', 'HUF'];
const SOURCE_LABEL = { mail: 'z e-mailu', soubor: 'ze souboru', dokument: 'z dokumentu', rucne: 'zapsáno ručně', ai: 'návrh AI', jine: 'od jiné části aplikace' };
const VIA_LABEL = { jsonld: 'strukturovaná data v potvrzení', microdata: 'strukturovaná data v potvrzení', ics: 'kalendář .ics', pkpass: 'palubní vstupenka .pkpass', ai: 'přečetla AI', rucne: 'ručně' };
const LEVEL = { warn: ['zkontrolujte', 'warn', 'alert'], info: ['pro informaci', 'info', 'info'], good: ['v pořádku', 'good', 'check'] };
// položky, které se v celém rozhraní zapisují zpět beze změny (PUT nahrazuje celý záznam)
const ALL = ['kind', 'title', 'provider', 'number', 'code', 'start', 'end', 'from', 'fromCode', 'to', 'toCode', 'address', 'phone', 'seat', 'persons', 'price', 'url', 'note', 'tripId', 'state'];
const MAX_FILE = 8 * 1024 * 1024;

const dayOf = t => t?.local?.slice(0, 10) ?? null;
const hhmm = t => (t?.local?.length > 10 ? t.local.slice(11, 16) : null);
const clock = t => (hhmm(t) ? `${Number(hhmm(t).slice(0, 2))}:${hhmm(t).slice(3)}` : null);
const when = t => (t ? [fmt.date(dayOf(t)), clock(t)].filter(Boolean).join(' ') : null);
const zone = t => (t?.tz ? t.tz : t?.offset ? `UTC${t.offset === 'Z' ? '' : t.offset}` : null);
const place = (name, code) => (name && code ? `${name} (${code})` : name ?? code ?? null);
const route = it => (it.from || it.to || it.fromCode || it.toCode ? `${place(it.from, it.fromCode) ?? '?'} → ${place(it.to, it.toCode) ?? '?'}` : null);
const rangeText = r => (!r ? 'bez termínu' : r.from === r.to ? fmt.date(r.from) : `${fmt.date(r.from)} – ${fmt.date(r.to)}`);
const pending = it => it.state === 'navrh' || !!it.change;
const count = n => plural(n, 'položka', 'položky', 'položek');
const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj?.[k] ?? (k === 'persons' ? [] : null)]));
/** Sloveso ve shodě s počtem: „přibyla 1 položka“, „přibyly 3 položky“, „přibylo 5 položek“. */
const added = n => `${n === 1 ? 'přibyla' : n >= 2 && n <= 4 ? 'přibyly' : 'přibylo'} ${count(n)}`;
/** Volby cesty ve formuláři: nadcházející cesty a vždy i ta, do které položka patří (i když už proběhla). */
const tripOptions = (trips, keep) => trips.filter(t => !t.past || t.id === keep);
// nejisté pole položky (unsure ze serveru) → pole formuláře, která k němu patří
const UNSURE_FORM = {
  kind: ['kind'], title: ['title'], start: ['startDate', 'startTime'], end: ['endDate', 'endTime'], from: ['from'], to: ['to'], number: ['number'],
  provider: ['provider'], code: ['code'], seat: ['seat'], address: ['address'], price: ['price', 'currency'],
};
const UNSURE_OF = Object.fromEntries(Object.entries(UNSURE_FORM).flatMap(([k, names]) => names.map(n => [n, k])));

/** Chyby serveru u času (`start`, `end.local`, `fields.end`) patří k polím data ve formuláři, ne nad formulář. */
async function withFields(fn) {
  try { return await fn(); } catch (e) {
    const f = typeof e?.field === 'string' ? e.field.replace(/^fields\./, '') : null;
    if (f && /^(start|end)(\.|$)/.test(f)) e.field = f.startsWith('start') ? 'startDate' : 'endDate';
    else if (f && f !== e.field) e.field = f;
    throw e;
  }
}

function stateBadge(it) {
  if (it.change) return badge(it.change.state === 'zruseno' ? 'zrušení k potvrzení' : 'změna k potvrzení', 'warn');
  if (it.state === 'navrh') return it.source?.via === 'ai' ? aiBadge() : badge('k potvrzení', 'warn');
  if (it.state === 'zruseno') return badge('zrušeno', 'bad');
  return null;
}
const sourceText = it => {
  const s = it.change?.source ?? it.source ?? {};
  return [SOURCE_LABEL[s.type] ?? null, s.type === 'soubor' && s.ref ? s.ref : null, s.via && s.via !== 'rucne' && s.type !== 'ai' ? VIA_LABEL[s.via] : null].filter(Boolean).join(' · ');
};

function itemRow(it, o = {}) {
  const inTitle = (it.from || it.to) && [it.from, it.to].filter(Boolean).every(x => it.title.includes(x));
  const sub = [route(it) && !inTitle ? route(it) : null, it.provider, it.code ? `kód ${it.code}` : null, it.seat].filter(Boolean).join(' · ');
  return row({ icon: KIND_ICON[it.kind], title: `${clock(it.start) ? `${clock(it.start)} · ` : ''}${KIND_LABEL[it.kind]}: ${it.title}`, sub: sub || null, meta: stateBadge(it), href: href('cesty', 'polozky', it.id), ...o });
}

/* ---------- formuláře ---------- */

function itemFields(trips) {
  return [
    { name: 'kind', label: 'Druh', type: 'select', required: true, options: KINDS.map(([value, label]) => ({ value, label })) },
    { name: 'title', label: 'Název', required: true, maxLength: 200, placeholder: 'např. Hotel U Příkladu', help: 'U spojů se název složí ze spoje a trasy.' },
    { name: 'startDate', label: 'Začátek', type: 'date', required: true },
    { name: 'startTime', label: 'Čas začátku', type: 'time', help: 'Místní čas, jak stojí v potvrzení.' },
    { name: 'endDate', label: 'Konec', type: 'date' },
    { name: 'endTime', label: 'Čas konce', type: 'time' },
    { name: 'from', label: 'Odkud', maxLength: 200, when: v => MOVE.has(v.kind) },
    { name: 'to', label: 'Kam', maxLength: 200, when: v => MOVE.has(v.kind) },
    { name: 'number', label: 'Spoj', maxLength: 40, placeholder: 'např. XV 110', when: v => TRANSPORT.has(v.kind) },
    { name: 'provider', label: 'Dopravce nebo poskytovatel', maxLength: 120 },
    { name: 'code', label: 'Kód rezervace', maxLength: 60 },
    { name: 'seat', label: 'Místo, sedadlo nebo pokoj', maxLength: 80 },
    { name: 'address', label: 'Adresa', maxLength: 300, full: true },
    { name: 'price', label: 'Cena', type: 'money', currencies: CURRENCIES },
    { name: 'url', label: 'Odkaz na rezervaci', type: 'url', maxLength: 1000, help: 'Jen adresa https://. Sám se nikdy neotevře.' },
    { name: 'tripId', label: 'Cesta', type: 'select', options: trips.map(t => ({ value: t.id, label: t.title })), placeholder: 'bez cesty' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 2000, full: true },
  ];
}

const formValue = it => ({
  kind: it?.kind ?? 'let', title: it?.title ?? '', startDate: dayOf(it?.start), startTime: hhmm(it?.start), endDate: dayOf(it?.end), endTime: hhmm(it?.end),
  from: it?.from ?? null, to: it?.to ?? null, number: it?.number ?? null, provider: it?.provider ?? null, code: it?.code ?? null, seat: it?.seat ?? null,
  address: it?.address ?? null, price: it?.price?.amount ?? null, currency: it?.price?.currency ?? 'CZK', url: it?.url ?? null, tripId: it?.tripId ?? null, note: it?.note ?? null,
});

/** Hodnoty formuláře → pole položky; posun a pásmo původního času zůstanou (mění se místní čas na stejném místě). */
function changes(v, base = {}) {
  const time = (d, tm, old) => (!d ? null : { local: tm ? `${d}T${tm}` : d, offset: tm ? old?.offset ?? null : null, tz: old?.tz ?? null });
  const out = {
    kind: v.kind, title: v.title, provider: v.provider, code: v.code, seat: v.seat, address: v.address, url: v.url, note: v.note,
    start: time(v.startDate, v.startTime, base.start), end: time(v.endDate, v.endTime, base.end),
    price: v.price === null || v.price === undefined ? null : { amount: v.price, currency: v.currency },
  };
  if ('from' in v) { out.from = v.from; if (v.from !== (base.from ?? null)) out.fromCode = null; }
  if ('to' in v) { out.to = v.to; if (v.to !== (base.to ?? null)) out.toCode = null; }
  if ('number' in v) out.number = v.number;
  return out;
}

/** `trips` = všechny cesty; ve volbě jsou nadcházející a ta, do které položka patří nebo se přidává (i proběhlá). */
async function editItem(it, trips, { tripId } = {}) {
  let m;
  const f = form(itemFields(tripOptions(trips, it ? it.tripId : tripId)), it ? formValue(it) : { ...formValue(null), tripId: tripId ?? null, kind: 'let' }, {
    layout: 'grid', submit: it ? 'Uložit' : 'Přidat', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const ch = changes(v, it ?? {});
      await withFields(() => (it
        ? api.put(`/cesty-polozky/${it.id}`, { ...pick(it, ALL), ...ch, tripId: v.tripId || null, rev: it.rev })
        : api.post('/cesty-polozky', { ...ch, tripId: v.tripId || null })));
      m.close(true);
    },
  });
  m = modal(it ? 'Upravit položku' : 'Nová položka', f, { size: 'wide' });
  if (await m.closed) { toast(it ? 'Položka je uložená.' : 'Položka je přidaná.', 'good'); refresh(); }
}

/**
 * Kdo návrh připravil, podle serveru (GET …/zdroj → proposal.source; u změny rezervace rozhoduje zdroj změny, ne položky):
 * AI má vlastní štítek, rozpoznání potvrzení rezervace a ruční zápis neutrální.
 */
function proposalOf(src) {
  const by = src?.proposal?.source;
  if (by === 'ai') return { source: 'ai' };
  if (by === 'rucne') return { source: 'rucne', label: 'zapsáno ručně', intro: 'Údaje zapsal člověk ručně. Zkontrolujte je; nic se nezapíše, dokud nepotvrdíte.' };
  return {
    source: 'parser', label: 'z potvrzení rezervace',
    intro: 'Údaje aplikace vyčetla z potvrzení rezervace. Porovnejte je s originálem; nic se nezapíše, dokud nepotvrdíte.',
  };
}
/** Varování serveru ke kontrole (zrušení, změna, nejistá pole): pevné texty bez obsahu originálu. */
const warningsOf = src => (Array.isArray(src?.warnings) ? src.warnings : [])
  .filter(w => typeof w?.text === 'string' && w.text)
  .map(w => notice(w.text, { tone: 'warn' }));

/**
 * Kontrola návrhu vedle originálu přes review(): každé pole jde přijmout, opravit nebo vynechat, nejistá pole je potřeba rozhodnout,
 * jinak potvrzení nejde uložit. Druh, název a začátek vynechat nejde. Na úzkém displeji přepínač mezi návrhem a originálem.
 */
async function confirmItem(it, trips, signal) {
  let src;
  try { src = await api.get(`/cesty-polozky/${it.id}/zdroj`, { signal }); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); return; }
  const initial = formValue(it);
  const unsure = new Set(it.unsure ?? []);
  const fields = itemFields(tripOptions(trips, it.tripId)).filter(f => !f.when || f.when(initial)).flatMap(({ when, help, currencies, ...f }) => {
    const one = { ...f, value: initial[f.name], unsure: unsure.has(UNSURE_OF[f.name]) };
    // cena: částka a měna zvlášť, aby šla každá přijmout nebo opravit
    return f.type === 'money'
      ? [{ ...one, type: 'number' }, { name: 'currency', label: 'Měna', type: 'select', options: CURRENCIES, value: initial.currency, unsure: one.unsure }]
      : [one];
  });
  let m;
  const el = review({
    title: `${KIND_LABEL[it.kind]}: ${it.title}`, proposal: proposalOf(src), notices: warningsOf(src), source: sourcePane(it, src), fields,
    onSubmit: async v => {
      // ApiError: review() ukáže text chyby uživateli (obecná chyba by skončila hláškou „Něco se pokazilo“)
      const missing = ['kind', 'title', 'startDate'].find(n => !v[n]);
      if (missing) throw new ApiError('Druh, název a začátek vynechat nejde: přijměte je, nebo je opravte.', { status: 422, code: 'INVALID', field: missing });
      await api.post(`/cesty-polozky/${it.id}/potvrdit`, { fields: changes({ ...v, currency: v.currency || 'CZK' }, it), tripId: v.tripId || null });
      m.close(true);
    },
  });
  m = modal('Zkontrolovat a potvrdit', el, { size: 'wide' });
  if (await m.closed) { toast('Položka je potvrzená.', 'good'); refreshBadges(); refresh(); }
}

async function editTrip(trip) {
  let m;
  const f = form([
    { name: 'title', label: 'Název cesty', required: true, maxLength: 120, placeholder: 'např. Lisabon' },
    { name: 'from', label: 'Od', type: 'date', help: 'Nepovinné; jinak podle položek.' },
    { name: 'to', label: 'Do', type: 'date' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 2000, full: true },
  ], trip ?? {}, {
    layout: 'grid', submit: trip ? 'Uložit' : 'Vytvořit cestu', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const saved = trip ? await api.put(`/cesty/${trip.id}`, { ...v, rev: trip.rev }) : await api.post('/cesty', v);
      m.close(saved);
    },
  });
  m = modal(trip ? 'Upravit cestu' : 'Nová cesta', f, { size: 'narrow' });
  const saved = await m.closed;
  if (!saved) return;
  if (trip) refresh(); else go(href('cesty', 'prehled', saved.id));
}

async function group({ title, tripId, itemIds }) {
  if (tripId) {
    await api.post('/cesty/seskupit', { tripId, itemIds });
    toast(`Do cesty ${added(itemIds.length)}.`, 'good');
    refresh();
    return;
  }
  let m;
  const f = form([{ name: 'title', label: 'Název cesty', required: true, maxLength: 120 }], { title }, {
    submit: 'Vytvořit cestu', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => { const r = await api.post('/cesty/seskupit', { title: v.title, itemIds }); m.close(r.trip); },
  });
  m = modal('Spojit do cesty', f, { size: 'narrow' });
  const trip = await m.closed;
  if (trip) go(href('cesty', 'prehled', trip.id));
}

async function assign(it, trips) {
  let m;
  const f = form([
    { name: 'tripId', label: 'Cesta', type: 'select', options: [...trips.map(t => ({ value: t.id, label: t.title })), { value: 'nova', label: 'Nová cesta…' }], placeholder: 'bez cesty' },
    { name: 'title', label: 'Název nové cesty', maxLength: 120, when: v => v.tripId === 'nova', required: true },
  ], { tripId: it.tripId ?? '' }, {
    submit: 'Uložit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      if (v.tripId === 'nova') await api.post('/cesty/seskupit', { title: v.title, itemIds: [it.id] });
      else if (v.tripId) await api.post('/cesty/seskupit', { tripId: v.tripId, itemIds: [it.id] });
      else await api.put(`/cesty-polozky/${it.id}`, { ...pick(it, ALL), tripId: null, rev: it.rev });
      m.close(true);
    },
  });
  m = modal('Zařadit do cesty', f, { size: 'narrow' });
  if (await m.closed) refresh();
}

async function removeItem(it, { back } = {}) {
  if (!(await ask('Přesunout položku do koše?', 'Půjde 30 dní obnovit v Nastavení → Koš.', { ok: 'Přesunout do koše' }))) return;
  await api.del(`/cesty-polozky/${it.id}`);
  toast('Položka je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/cesty-polozky/${it.id}/obnovit`); refresh(); } } });
  if (back) go(back); else refresh();
}

/* ---------- nahrání potvrzení ---------- */

function importDialog(services) {
  const out = h('div.col', { role: 'status' });
  const save = h('input', { type: 'checkbox', checked: true });
  const saveBox = services?.ukladani ? h('label.chk', save, h('span', 'Uložit originál do Dokumentů (třeba palubní vstupenku pro telefon)')) : null;
  let found = 0;
  const drop = fileDrop({
    accept: '.eml,.ics,.pkpass,.html,.htm,.json,message/rfc822,text/calendar,text/html,application/vnd.apple.pkpass', camera: false, voice: false,
    label: 'Přetáhněte sem potvrzení', hint: 'E-mail uložený jako .eml, kalendář .ics, palubní vstupenka .pkpass nebo uložená stránka .html. Nejvýš 8 MB.',
    onFiles: async files => {
      for (const file of files) {
        if (file.size > MAX_FILE) { out.append(notice(`${file.name}: soubor je větší než 8 MB.`, { tone: 'bad' })); continue; }
        try {
          // bajty souboru jako nahrání (application/octet-stream): limit 8 MB a souběh nahrání hlídá server
          const r = await api.upload(file, { comp: 'ops', name: file.name, path: `/cesty/rozpoznat${save.checked && saveBox ? '?ulozit=1' : ''}` });
          found += r.created + r.updated + r.changed;
          const parts = [
            r.created ? plural(r.created, 'nová položka', 'nové položky', 'nových položek') : null,
            r.updated ? plural(r.updated, 'položka doplněna', 'položky doplněny', 'položek doplněno') : null,
            r.changed ? plural(r.changed, 'navržená změna', 'navržené změny', 'navržených změn') : null,
            r.duplicate ? `už známé: ${r.duplicate}` : null, r.skipped ? `dříve zahozené: ${r.skipped}` : null,
            r.orphan ? `zrušení bez dřívější rezervace: ${r.orphan} (až rezervace přijde, nabídne se rovnou se zrušením k potvrzení)` : null,
          ].filter(Boolean);
          out.append(r.found
            ? notice(`${file.name}: ${parts.join(', ')}.${r.saved ? ' Originál je v Dokumentech.' : ''}`, { tone: 'good' })
            : notice(`${file.name}: rezervaci jsem v souboru nenašel. Přeposlaný e-mail údaje často ztrácí; v poštovním programu zprávu uložte jako .eml, nebo položku zapište ručně.`, { tone: 'warn' }));
        } catch (e) {
          if (!isQuiet(e)) out.append(notice(`${file.name}: ${errorText(e)}`, { tone: 'bad' }));
        }
      }
      if (found) m.setActions(button('Zkontrolovat návrhy', { kind: 'primary', icon: 'check', onclick: () => { m.close(true); go(href('cesty', 'navrhy')); } }), button('Zavřít', { onclick: () => m.close(true) }));
    },
  });
  const m = modal('Nahrát potvrzení', h('div.col',
    h('p', 'Aplikace přečte strukturované údaje, které dopravci a hotely vkládají do potvrzení. Nic se nestahuje a žádný odkaz se neotevře; každá nalezená položka počká na vaše potvrzení.'),
    drop, saveBox, out), { actions: [button('Zavřít', { onclick: () => m.close(found > 0) })] });
  m.closed.then(changed => { if (changed) { refreshBadges(); refresh(); } });
}

/* ---------- pohledy ---------- */

function headerActions(header, data, extra = []) {
  header.actions(
    button('Nahrát potvrzení', { kind: 'primary', icon: 'upload', onclick: () => importDialog(data.services) }),
    menu([
      { label: 'Přidat položku ručně', icon: 'plus', onclick: () => editItem(null, data.trips) },
      { label: 'Nová cesta', icon: 'cesty', onclick: () => editTrip(null) },
      ...extra,
    ], { label: 'Další akce' }));
}

function missingServices(s) {
  const lines = [
    !s.posta ? 'Pošta: potvrzení z e-mailů se tu nabídnou samy ke kontrole.' : null,
    !s.dokumenty ? 'Dokumenty: kontrola platnosti pasu, občanky a cestovního pojištění.' : null,
    !s.terminy ? 'Úkoly: odjezd se objeví v termínech a připomene se týden a den předem.' : null,
  ].filter(Boolean);
  if (!lines.length) return null;
  return card('Co přibude po zapnutí dalších částí', { icon: 'info' }, h('ul.plain', lines.map(l => h('li', l))),
    routeExists('nastaveni', 'posta') && !s.posta ? h('div.row', button('Nastavit poštu', { href: href('nastaveni', 'posta'), size: 'sm' })) : null);
}

function overview(root, data, header) {
  headerActions(header, data);
  const today = data.today ?? dayKey();
  const live = new Set(data.trips.map(t => t.id));
  const upcoming = data.trips.filter(t => !t.past);
  const past = data.trips.filter(t => t.past).reverse();
  const loose = data.items.filter(it => it.state === 'potvrzeno' && !live.has(it.tripId) && (dayOf(it.end) ?? dayOf(it.start)) >= today);
  const byId = new Map(data.items.map(it => [it.id, it]));
  const tripTitle = id => data.trips.find(t => t.id === id)?.title ?? 'cesta';

  if (!data.items.length && !data.trips.length) {
    mount(root,
      empty('Zatím žádné cesty', 'Sem patří letenky, jízdenky, ubytování, půjčená auta a vstupenky. Nahrajte potvrzení (.eml, .ics, .pkpass) nebo položku zapište ručně. Položky blízko sebe nabídnu spojit do jedné cesty a zkontroluji noci, přesuny a doklady.',
        { label: 'Nahrát potvrzení', icon: 'upload', onclick: () => importDialog(data.services) }),
      h('div.row', button('Zapsat ručně', { icon: 'plus', onclick: () => editItem(null, []) })),
      missingServices(data.services));
    return;
  }
  const tripRow = t => {
    const now = t.range && t.range.from <= today && today <= t.range.to;
    return row({
      icon: 'cesty', title: t.title, href: href('cesty', 'prehled', t.id),
      sub: [rangeText(t.range), count(t.count), t.proposals ? `${t.proposals} k potvrzení` : null, t.next && !t.past ? `další: ${KIND_LABEL[t.next.kind].toLowerCase()} ${when(t.next.start)}` : null].filter(Boolean).join(' · '),
      meta: now ? badge('probíhá', 'info') : t.range && !t.past ? fmt.rel(t.range.from) : null,
    });
  };
  mount(root,
    data.proposals ? notice(`${plural(data.proposals, 'položka z potvrzení čeká', 'položky z potvrzení čekají', 'položek z potvrzení čeká')} na kontrolu.`, { tone: 'warn', action: button('Zkontrolovat', { href: href('cesty', 'navrhy'), size: 'sm' }) }) : null,
    data.suggestions.length ? card('Návrhy spojení do cest', { icon: 'cesty', meta: 'položky do dvou dnů od sebe' },
      list(data.suggestions, s => {
        const its = s.itemIds.map(id => byId.get(id)).filter(Boolean);
        const days = its.map(i => dayOf(i.start)).sort();
        return row({
          icon: 'plus', title: s.type === 'nova' ? s.title : `Přidat do cesty ${tripTitle(s.tripId)}`,
          sub: `${rangeText({ from: days[0], to: days.at(-1) })} · ${its.map(i => `${KIND_LABEL[i.kind].toLowerCase()} ${i.title}`).join(', ')}`,
          end: button(s.type === 'nova' ? 'Spojit do cesty' : 'Přidat', { size: 'sm', onclick: () => group(s) }),
        });
      })) : null,
    card('Nadcházející a probíhající', { icon: 'cesty', meta: upcoming.length ? plural(upcoming.length, 'cesta', 'cesty', 'cest') : null },
      list(upcoming, tripRow, { empty: 'Žádná nadcházející cesta. Spojte položky do cesty, nebo vytvořte novou.' })),
    loose.length ? card('Položky mimo cesty', { icon: 'kalendar' }, list(loose, it => itemRow(it))) : null,
    past.length ? card('Proběhlé cesty', { icon: 'clock' }, list(past.slice(0, 10), tripRow)) : null,
    missingServices(data.services),
    h('p.help', 'Časy jsou místní, jak stojí v potvrzení; nepřepočítávají se.'));
}

function findingsList(k) {
  return list(k.findings, f => {
    const [label, tone, ic] = LEVEL[f.level] ?? LEVEL.info;
    return row({ icon: ic, title: f.text, meta: badge(label, tone) });
  }, { empty: 'Nic ke kontrole.' });
}

async function tripDetail(root, data, id, { signal, header }) {
  const trip = data.trips.find(t => t.id === id);
  if (!trip) { mount(root, empty('Cesta neexistuje', 'Možná je v koši.', { label: 'Zpět na Cesty', href: href('cesty') })); return; }
  header.title(trip.title);
  header.sub(rangeText(trip.range));
  const its = data.items.filter(it => it.tripId === id);
  // i v proběhlé cestě se nová i upravená položka nabídne v této cestě (editItem přidá cestu do voleb)
  const others = data.trips;
  header.actions(
    button('Přidat položku', { kind: 'primary', icon: 'plus', onclick: () => editItem(null, others, { tripId: id }) }),
    menu([
      { label: 'Upravit cestu', icon: 'edit', onclick: () => editTrip(trip) },
      null,
      { label: 'Smazat cestu', icon: 'trash', danger: true, onclick: async () => {
        if (!(await ask('Přesunout cestu do koše?', 'Položky zůstanou zachované. Cesta půjde 30 dní obnovit v Nastavení → Koš.', { ok: 'Přesunout do koše' }))) return;
        await api.del(`/cesty/${id}`);
        toast('Cesta je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/cesty/${id}/obnovit`); go(href('cesty', 'prehled', id)); } } });
        go(href('cesty'));
      } },
    ], { label: 'Akce cesty' }));
  const days = [...new Set(its.map(it => dayOf(it.start)))].sort();
  mount(root,
    card('Kontrola', { icon: 'check', meta: 'noci, přesuny, doklady a pojištění' },
      deferred(async s => findingsList(await api.get(`/cesty/${id}/kontrola`, { signal: s })), { signal, label: 'Kontroluji cestu…' })),
    card('Program', { icon: 'kalendar', meta: count(its.filter(i => i.state !== 'zruseno').length) },
      days.length ? h('div.col', days.map(d => h('section', h('h3', fmt.day(d)), list(its.filter(it => dayOf(it.start) === d), it => itemRow(it, {
        end: menu([{ label: 'Upravit', icon: 'edit', onclick: () => editItem(it, others) }, { label: 'Odebrat z cesty', icon: 'x', onclick: async () => { await api.put(`/cesty-polozky/${it.id}`, { ...pick(it, ALL), tripId: null, rev: it.rev }); refresh(); } }], { label: `Akce: ${it.title}` }),
      })))))
        : empty('Cesta je zatím prázdná', 'Přidejte let, vlak, ubytování nebo akci – ručně, nebo nahrajte potvrzení.', { label: 'Přidat položku', icon: 'plus', onclick: () => editItem(null, others, { tripId: id }) })),
    trip.note ? card('Poznámka', { icon: 'note' }, h('p', trip.note)) : null,
    h('p.help', 'Časy jsou místní, jak stojí v potvrzení; nepřepočítávají se.'));
}

/** Uložené originály v Dokumentech (např. palubní vstupenka): odkaz na každý, nebo aspoň zmínka, když Dokumenty chybí. */
function savedOriginals(it) {
  const ids = (it.docIds ?? []).filter(Boolean);
  if (!ids.length) return null;
  if (!routeExists('dokumenty')) return h('p.help', ids.length === 1 ? 'Originál je uložený v Dokumentech.' : `Originály jsou uložené v Dokumentech (${ids.length}).`);
  return h('div.row', ids.map((d, i) => button(ids.length === 1 ? 'Originál v Dokumentech' : `Originál ${i + 1} v Dokumentech`, { icon: 'dokumenty', size: 'sm', href: href('dokumenty', 'vse', d) })));
}

/** Originál položky: text (v něm hledá „Najít v originálu“), odkaz na e-mail, uložené originály a co aplikace přečetla. */
function sourcePane(it, src) {
  const parts = [];
  const text = src?.text ? reader(src.text, { title: src.title ?? 'Originál', meta: src.meta || null, find: true, label: 'Originál' }) : null;
  if (text) {
    parts.push(text);
    if (src.mailId && routeExists('posta')) parts.push(h('div.row', button('Otevřít e-mail', { icon: 'posta', size: 'sm', href: href('posta', 'vse', src.mailId) })));
  }
  const saved = savedOriginals(it);
  if (saved) parts.push(saved);
  const read = src?.evidence ? reader(src.evidence, { title: 'Co aplikace z potvrzení přečetla', label: 'Přečtené údaje' }) : null;
  if (read) parts.push(read);
  const el = parts.length ? h('div.col', parts) : h('p.muted', 'Originál k této položce není uložený.');
  const find = text ?? read;
  if (find) el.highlight = q => find.highlight(q);
  return el;
}

function original(it, signal) {
  return deferred(async s => sourcePane(it, await api.get(`/cesty-polozky/${it.id}/zdroj`, { signal: s })), { signal, label: 'Načítám originál…' });
}

function details(it, trips) {
  const doubt = f => ((it.unsure ?? []).includes(f) ? badge('nejisté', 'warn') : null);
  const v = (text, f) => (text === null || text === undefined || text === '' ? null : h('span', text, doubt(f) ? ' ' : null, doubt(f)));
  const trip = trips.find(t => t.id === it.tripId);
  return kv([
    ['Druh', v(KIND_LABEL[it.kind], 'kind')],
    ['Začátek', v([when(it.start), zone(it.start)].filter(Boolean).join(' · '), 'start')],
    ['Konec', v([when(it.end), zone(it.end)].filter(Boolean).join(' · '), 'end')],
    MOVE.has(it.kind) ? ['Odkud', v(place(it.from, it.fromCode), 'from')] : null,
    MOVE.has(it.kind) ? ['Kam', v(place(it.to, it.toCode), 'to')] : null,
    TRANSPORT.has(it.kind) ? ['Spoj', v(it.number, 'number')] : null,
    ['Dopravce nebo poskytovatel', v(it.provider, 'provider')],
    ['Kód rezervace', it.code ? h('span', it.code, ' ', copyButton(it.code, { size: 'sm' })) : null],
    ['Místo', v(it.seat, 'seat')],
    ['Adresa', v(it.address, 'address')],
    it.phone ? ['Telefon', it.phone] : null,
    it.persons?.length ? ['Cestující', it.persons.join(', ')] : null,
    ['Cena', v(it.price ? fmt.money(it.price.amount, it.price.currency) : null, 'price')],
    it.url ? ['Odkaz', extLink('Otevřít rezervaci', it.url)] : null,
    ['Cesta', trip ? h('a', { href: href('cesty', 'prehled', trip.id) }, trip.title) : null],
    ['Původ', sourceText(it) || null],
    it.note ? ['Poznámka', it.note] : null,
  ].filter(Boolean).filter(([k, val]) => k === 'Začátek' || (val !== null && val !== undefined && val !== '')));
}

function changeView(it) {
  const c = it.change;
  const names = { title: 'Název', provider: 'Dopravce', number: 'Spoj', code: 'Kód rezervace', start: 'Začátek', end: 'Konec', from: 'Odkud', fromCode: 'Kód odkud', to: 'Kam', toCode: 'Kód kam', address: 'Adresa', phone: 'Telefon', seat: 'Místo', price: 'Cena', url: 'Odkaz', persons: 'Cestující' };
  const show = (f, x) => (f === 'start' || f === 'end' ? when(x) : f === 'price' ? (x ? fmt.money(x.amount, x.currency) : null) : Array.isArray(x) ? x.join(', ') : x);
  return h('div.col',
    c.state === 'zruseno' ? notice('Podle novějšího potvrzení je rezervace zrušená.', { tone: 'warn' }) : null,
    Object.keys(c.fields ?? {}).length ? kv(Object.entries(c.fields).map(([f, x]) => [names[f] ?? f, `${show(f, it[f]) ?? 'bez údaje'} → ${show(f, x) ?? 'bez údaje'}`])) : null,
    h('p.help', `Návrh změny ${sourceText(it)}.`));
}

async function proposals(root, data, { signal, header }) {
  headerActions(header, data);
  const items = data.items.filter(pending);
  const trips = data.trips;
  if (!items.length) {
    mount(root, empty('Nic nečeká na potvrzení', 'Sem přicházejí rezervace z e-mailů a nahraných souborů. Každou zkontrolujete proti originálu a potvrdíte, než se započítá do cesty.',
      { label: 'Nahrát potvrzení', icon: 'upload', onclick: () => importDialog(data.services) }), missingServices(data.services));
    return;
  }
  const easy = items.filter(it => !it.change && !it.unsure?.length);
  const act = async (fn, text) => { await fn(); toast(text, 'good'); refreshBadges(); refresh(); };
  mount(root,
    notice('Potvrzení mohl poslat kdokoli. Položka se do cesty a termínů započítá, až ji potvrdíte; pole označená „nejisté“ porovnejte s originálem.', { tone: 'info' }),
    easy.length > 1 ? h('div.row', button(`Potvrdit vše bez nejistých údajů (${easy.length})`, { icon: 'check', onclick: () => act(async () => { for (const it of easy) await api.post(`/cesty-polozky/${it.id}/potvrdit`, {}); }, `Potvrzeno: ${count(easy.length)}.`) })) : null,
    items.map(it => {
      const box = h('div.col');
      // originál nahradí celý řádek s tlačítkem: uvnitř .row (flex) by dlouhé řádky roztáhly stránku do šířky
      const showRow = h('div.row', button('Zobrazit originál', { icon: 'eye', size: 'sm', onclick: () => { showRow.replaceWith(original(it, signal)); } }));
      const actions = it.change
        ? [button('Přijmout změnu', { kind: 'primary', icon: 'check', onclick: () => act(() => api.post(`/cesty-polozky/${it.id}/potvrdit`, { accept: true }), 'Změna je přijatá.') }),
          button('Ponechat beze změny', { onclick: () => act(() => api.post(`/cesty-polozky/${it.id}/zahodit`), 'Položka zůstává beze změny.') })]
        : [button(it.unsure?.length ? 'Zkontrolovat a potvrdit' : 'Potvrdit', { kind: 'primary', icon: 'check', onclick: () => (it.unsure?.length ? confirmItem(it, trips, signal) : act(() => api.post(`/cesty-polozky/${it.id}/potvrdit`, {}), 'Položka je potvrzená.')) }),
          button('Upravit', { icon: 'edit', onclick: () => confirmItem(it, trips, signal) }),
          button('Zahodit', { kind: 'ghost', icon: 'trash', onclick: async () => {
            if (!(await ask('Zahodit návrh?', 'Položka se do cest nezapíše a stejná rezervace se už znovu nenabídne. Půjde 30 dní obnovit v Nastavení → Koš.', { ok: 'Zahodit', danger: true }))) return;
            await api.post(`/cesty-polozky/${it.id}/zahodit`);
            toast('Návrh je zahozený.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/cesty-polozky/${it.id}/obnovit`); refreshBadges(); refresh(); } } });
            refreshBadges();
            refresh();
          } })];
      mount(box, it.change ? changeView(it) : details(it, data.trips), showRow, h('div.row', actions));
      return card(`${KIND_LABEL[it.kind]}: ${it.title}`, { icon: KIND_ICON[it.kind], meta: stateBadge(it) }, box);
    }));
}

async function itemDetail(root, data, id, { signal, header }) {
  const it = data.items.find(x => x.id === id);
  if (!it) { mount(root, empty('Položka neexistuje', 'Možná je v koši.', { label: 'Všechny položky', href: href('cesty', 'polozky') })); return; }
  const trips = tripOptions(data.trips, it.tripId);
  header.title(`${KIND_LABEL[it.kind]}: ${it.title}`);
  header.sub(when(it.start));
  header.actions(
    pending(it) ? button('Zkontrolovat', { kind: 'primary', icon: 'check', href: href('cesty', 'navrhy') }) : button('Upravit', { icon: 'edit', onclick: () => editItem(it, data.trips) }),
    menu([
      { label: 'Zařadit do cesty', icon: 'cesty', onclick: () => assign(it, trips) },
      it.state === 'potvrzeno' ? { label: 'Označit jako zrušené', icon: 'x', onclick: async () => { await api.put(`/cesty-polozky/${it.id}`, { ...pick(it, ALL), state: 'zruseno', rev: it.rev }); refresh(); } } : null,
      null,
      { label: 'Smazat', icon: 'trash', danger: true, onclick: () => removeItem(it, { back: it.tripId ? href('cesty', 'prehled', it.tripId) : href('cesty', 'polozky') }) },
    ].filter((x, i, a) => x !== null || (i > 0 && a[i - 1] !== null)), { label: 'Akce položky' }));
  mount(root, h('div.grid.g2',
    card('Údaje', { icon: KIND_ICON[it.kind], meta: stateBadge(it) }, details(it, data.trips), h('p.help', 'Časy jsou místní, jak stojí v potvrzení.')),
    card('Originál', { icon: 'dokumenty' }, original(it, signal))));
}

function allItems(root, data, header) {
  headerActions(header, data);
  if (!data.items.length) { overview(root, data, header); return; }
  const trips = new Map(data.trips.map(t => [t.id, t]));
  let q = '', kinds = [];
  const tbl = table([
    { key: 'start', label: 'Začátek', render: r => when(r.start), value: r => r.start.local },
    { key: 'title', label: 'Položka', primary: true, render: r => `${KIND_LABEL[r.kind]}: ${r.title}`, value: r => r.title },
    { key: 'route', label: 'Trasa nebo místo', render: r => route(r) ?? r.address, value: r => route(r) ?? r.address, hideOnCard: false },
    { key: 'state', label: 'Stav', render: r => stateBadge(r) ?? 'potvrzeno', value: r => (r.change ? 'zmena' : r.state), sort: true },
    { key: 'trip', label: 'Cesta', render: r => trips.get(r.tripId)?.title ?? null, value: r => trips.get(r.tripId)?.title ?? null },
  ], data.items, { sort: { key: 'start', dir: 'desc' }, href: r => href('cesty', 'polozky', r.id), limit: 50, empty: 'Žádná položka neodpovídá.', caption: 'Položky cest' });
  const apply = () => {
    const n = q.trim().toLowerCase();
    tbl.update(data.items.filter(it => (!kinds.length || kinds.includes(it.kind)) && (!n || [it.title, it.provider, it.code, it.from, it.to, it.address, it.number].filter(Boolean).join(' ').toLowerCase().includes(n))));
  };
  const present = KINDS.filter(([k]) => data.items.some(it => it.kind === k));
  mount(root, card(null, { flush: true },
    h('div.toolbar', searchField({ placeholder: 'Hledat podle názvu, kódu nebo místa', label: 'Hledat v položkách', onInput: t => { q = t; apply(); } }),
      present.length > 1 ? chips(present.map(([id, label]) => ({ id, label, count: data.items.filter(it => it.kind === id).length })), [], ids => { kinds = ids; apply(); }, { label: 'Druh' }) : null),
    tbl));
}

registerPage({
  id: 'cesty', label: 'Cesty', icon: 'cesty', group: 'domacnost', comp: 'ops',
  subs: [{ id: 'prehled', label: 'Cesty' }, { id: 'navrhy', label: 'K potvrzení' }, { id: 'polozky', label: 'Všechny položky' }],
  badge: async () => (await api.get('/cesty/pocet', { background: true })).proposals || null,
  async render(root, ctx) {
    const data = await api.get('/cesty/prehled', { signal: ctx.signal });
    if (ctx.signal.aborted) return;
    const id = ctx.params.id;
    if (ctx.sub === 'navrhy') return proposals(root, data, ctx);
    if (ctx.sub === 'polozky') return id ? itemDetail(root, data, id, ctx) : allItems(root, data, ctx.header);
    return id ? tripDetail(root, data, id, ctx) : overview(root, data, ctx.header);
  },
});
