// Pošta: K vyřízení, Čeká na odpověď, Vše a detail zprávy s návrhy odpovědí. Text e-mailu se nikdy nevykresluje
// jako HTML, odkazy z cizích dat jen přes extLink. Aplikace nic neodesílá: odpověď se zkopíruje, otevře v poštovním
// programu nebo v Gmailu, nebo (u IMAP) uloží jako koncept, a to vždy jen na kliknutí.
import { h, mount, safeUrl } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import {
  card, button, badge, aiBadge, notice, empty, list, row, kv, reader, modal, ask, toast, menu, chips, searchField, extLink, errorText, form, icon, copyText,
  hasUnsaved, confirmDiscard,
} from '../core/ui.js';
import { registerPage, href, go, refresh, routeExists, pageAvailable } from '../core/router.js';
import { refreshBadges } from '../core/shell.js';

const SUBS = [{ id: 'k-vyrizeni', label: 'K vyřízení' }, { id: 'ceka', label: 'Čeká na odpověď' }, { id: 'vse', label: 'Vše' }];
const CATEGORY = {
  odpovedet: ['Odpovědět', 'info'], zaplatit: ['Zaplatit', 'warn'], vyridit: ['Vyřídit', 'info'], termin: ['Termín', 'info'],
  informace: ['Informace', 'neutral'], newsletter: ['Zpravodaj', 'neutral'], podezrele: ['Podezřelé', 'bad'],
};
const PRIORITY = { 1: ['Naléhavé', 'bad'], 2: ['Běžné', 'neutral'], 3: ['Počká', 'neutral'] };
const FILL = /\[doplnit[^\]]*\]/i;
const FILTERS = [
  { id: 'prijate', label: 'Přijaté' }, { id: 'odeslane', label: 'Odeslané' }, { id: 'varovani', label: 'S varováním' },
  { id: 'hromadne', label: 'Hromadné' }, { id: 'odlozene', label: 'Odložené' }, { id: 'vyrizene', label: 'Vyřízené' },
];
const TONES = [{ value: 'vykani', label: 'Vykání' }, { value: 'tykani', label: 'Tykání' }, { value: 'neutralni', label: 'Neutrálně' }];

const who = a => (a ? a.name || a.addr || 'neznámý odesílatel' : 'neznámý odesílatel');
const whoFull = a => (a ? (a.name && a.addr ? `${a.name} <${a.addr}>` : a.name || a.addr || null) : null);
const people = l => (l?.length ? l.map(whoFull).filter(Boolean).join(', ') : null);
const subjectOf = m => m.subject || '(bez předmětu)';
const narrow = () => matchMedia('(max-width: 520px)').matches;
const POLL_MS = 15_000;
const BUSY = new Set(['ceka', 'bezi']);
const aiBusy = x => BUSY.has(x?.ai?.status) || BUSY.has(x?.replies?.status);

const fail = e => { if (!isQuiet(e)) toast(errorText(e), 'bad'); };

/** Text odkazu zkrácený se třemi tečkami. Dlouhé slovo bez mezer zalomí CSS jádra (overflow-wrap: anywhere v .line-m a .ext). */
const clip = (text, max) => { const s = String(text ?? ''); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };

/* ---------- odložení ---------- */

function at(daysAhead, hour = 8) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
}

async function setState(id, state, snoozeUntil) {
  try {
    await api.post(`/posta/zpravy/${id}/stav`, snoozeUntil ? { state, snoozeUntil } : { state });
    toast(state === 'vyrizena' ? 'Vyřízeno' : state === 'odlozena' ? `Odloženo do ${fmt.dateTime(snoozeUntil)}` : 'Vráceno k vyřízení', 'good');
    refreshBadges();
    return true;
  } catch (e) { fail(e); return false; }
}

function snoozeCustom(id, done) {
  let m;
  const f = form([
    { name: 'day', label: 'Den', type: 'date', required: true },
    { name: 'time', label: 'Čas', type: 'time', required: true },
  ], { day: null, time: '08:00' }, {
    submit: 'Odložit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const when = new Date(`${v.day}T${v.time}`);
      if (!(when.getTime() > Date.now())) { f.setErrors({ day: 'Zvolte čas v budoucnosti.' }); return; }
      if (await setState(id, 'odlozena', when.toISOString())) { m.close(); done(); }
    },
  });
  m = modal('Odložit do', f, { size: 'narrow' });
}

function snoozeMenu(id, done) {
  const pick = iso => async () => { if (await setState(id, 'odlozena', iso)) done(); };
  return menu([
    { label: 'Do zítřka (8:00)', icon: 'clock', onclick: pick(at(1)) },
    { label: 'Za 3 dny', icon: 'clock', onclick: pick(at(3)) },
    { label: 'Za týden', icon: 'clock', onclick: pick(at(7)) },
    { label: 'Vybrat čas…', icon: 'clock', onclick: () => snoozeCustom(id, done) },
  ], { label: 'Odložit', icon: 'clock', text: 'Odložit', kind: 'plain' });
}

/* ---------- seznamy ---------- */

function flags(m) {
  return [
    m.high ? badge('Vážné varování', 'bad') : m.warn ? badge('Varování', 'warn') : null,
    m.ai?.status === 'hotovo' && m.ai.category ? badge(CATEGORY[m.ai.category]?.[0] ?? m.ai.category, CATEGORY[m.ai.category]?.[1] ?? 'neutral') : null,
    m.ai?.status === 'hotovo' && m.ai.priority === 1 ? badge('Naléhavé', 'bad') : null,
    m.state === 'odlozena' ? badge(`Odloženo do ${fmt.dateTime(m.snoozeUntil)}`, 'neutral') : null,
    m.state === 'vyrizena' && m.dir === 'in' ? badge('Vyřízeno', 'good') : null,
    m.bulk ? badge('Hromadná', 'neutral') : null,
    m.datovka ? badge('Datová schránka', 'warn') : null,
    m.invoice ? badge('Faktura', 'info') : null,
    m.files && !m.invoice ? badge(plural(m.files, 'příloha', 'přílohy', 'příloh'), 'neutral') : null,
    m.replies === 'hotovo' ? aiBadge('návrh odpovědi') : null,
  ].filter(Boolean);
}

/** Akce u řádku seznamu v jedné nabídce: na telefonu se vejde vedle zprávy. */
function rowMenu(m, done, extra = []) {
  const snooze = iso => async () => { if (await setState(m.id, 'odlozena', iso)) done(); };
  const items = m.dir !== 'in' ? [] : m.state === 'nova' ? [
    { label: 'Vyřízeno', icon: 'check', onclick: async () => { if (await setState(m.id, 'vyrizena')) done(); } },
    null,
    { label: 'Odložit do zítřka (8:00)', icon: 'clock', onclick: snooze(at(1)) },
    { label: 'Odložit o 3 dny', icon: 'clock', onclick: snooze(at(3)) },
    { label: 'Odložit o týden', icon: 'clock', onclick: snooze(at(7)) },
    { label: 'Odložit – vybrat čas…', icon: 'clock', onclick: () => snoozeCustom(m.id, done) },
  ] : [{ label: 'Vrátit k vyřízení', icon: 'left', onclick: async () => { if (await setState(m.id, 'nova')) done(); } }];
  const all = [...extra, ...(extra.length && items.length ? [null] : []), ...items];
  return all.length ? menu(all, { label: `Akce se zprávou ${subjectOf(m)}` }) : null;
}

function mailRow(m, sub, { done, actions = true, extra = [] } = {}) {
  const lead = m.dir === 'out' ? `Komu: ${who(m.to?.[0])}${m.toCount > 1 ? ` a další (${m.toCount - 1})` : ''}` : who(m.from);
  const text = m.ai?.status === 'hotovo' && (m.ai.action || m.ai.summary) ? [m.ai.action, m.ai.summary].filter(Boolean).join(' · ') : m.snippet;
  return row({
    title: h('span', subjectOf(m), ' ', flags(m)),
    sub: [lead, text].filter(Boolean).join(' · '),
    // na úzkém displeji jsou akce v detailu zprávy; vedle textu by stránku roztáhly do strany
    meta: fmt.rel(m.at), href: href('posta', sub, m.id), icon: m.dir === 'out' ? 'right' : 'posta', end: actions && !narrow() ? rowMenu(m, done, extra) : null,
  });
}

async function todoView(signal) {
  const box = h('div');
  const load = async () => {
    const r = await api.get('/posta/zpravy', { query: { view: 'k-vyrizeni', limit: 100 }, signal });
    mount(box, card('K vyřízení', { icon: 'posta', meta: r.total ? plural(r.total, 'zpráva', 'zprávy', 'zpráv') : null, flush: true },
      list(r.items, m => mailRow(m, 'k-vyrizeni', { done: load }), {
        label: 'Zprávy k vyřízení',
        empty: empty('Nic nečeká na vyřízení', 'Nové přijaté zprávy, které nejsou hromadné, se objeví tady. Hotové označte „Vyřízeno“, na později „Odložit“. Všechny zprávy najdete v záložce Vše.', { label: 'Zobrazit všechny zprávy', href: href('posta', 'vse'), icon: 'posta' }),
      })));
  };
  await load();
  return box;
}

async function allView(signal) {
  let q = '', filter = [], offset = 0, items = [], total = 0;
  const box = h('div');
  const more = button('Zobrazit další', { onclick: () => load(true) });
  async function load(append = false) {
    offset = append ? offset + 50 : 0;
    const query = { view: 'vse', limit: 50, offset };
    if (q) query.q = q;
    if (filter[0]) query.filtr = filter[0];
    const r = await api.get('/posta/zpravy', { query, signal });
    items = append ? [...items, ...r.items] : r.items;
    total = r.total;
    more.hidden = items.length >= total;
    mount(box, list(items, m => mailRow(m, 'vse', { done: () => load(false), actions: false }), {
      label: 'Všechny zprávy',
      empty: q || filter.length ? h('p.list-empty', 'Nic tomu neodpovídá. Zkuste jiné slovo nebo zrušte filtr.') : empty('Zatím žádné zprávy', 'Po načtení se tu objeví přijaté i odeslané zprávy za nastavené období.', null),
    }));
  }
  await load();
  return card('Všechny zprávy', { icon: 'posta', flush: false },
    h('div.toolbar',
      searchField({ placeholder: 'Hledat v poště', label: 'Hledat v poště', onInput: t => { q = t.trim(); load().catch(fail); } }),
      chips(FILTERS, [], ids => { filter = ids.slice(-1); load().catch(fail); }, { multiple: false, label: 'Filtr zpráv' })),
    box, h('div.row', more));
}

async function waitingView(signal) {
  const box = h('div');
  const load = async () => {
    const w = await api.get('/posta/ceka', { signal });
    const hide = async m => {
      try {
        await api.post(`/posta/zpravy/${m.id}/neodpovidat`, { hide: true });
        toast('Skryto z přehledu', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/posta/zpravy/${m.id}/neodpovidat`, { hide: false }); load(); } } });
        await load();
      } catch (e) { fail(e); }
    };
    const r = (m, lead) => row({
      title: h('span', subjectOf(m), ' ', flags(m)), sub: `${lead} · ${fmt.date(m.at)}`, meta: fmt.rel(m.at), href: href('posta', 'ceka', m.id), icon: m.dir === 'out' ? 'right' : 'posta',
      end: narrow() ? null : rowMenu(m, load, [{ label: 'Neodpovídat (skrýt z přehledu)', icon: 'eye-off', onclick: () => hide(m) }]),
    });
    const cut = (shown, total) => (total > shown.length ? ` · zobrazeno ${shown.length} nejdéle čekajících z ${fmt.num(total, 0)}` : '');
    mount(box,
      card('Čekají na vaši odpověď', { icon: 'posta', meta: `přijaté zprávy starší než 3 dny bez odpovědi${cut(w.theirs, w.theirsTotal)}`, flush: true },
        list(w.theirs, m => r(m, who(m.from)), { label: 'Čekají na vaši odpověď', empty: h('p.list-empty', 'Nikdo nečeká déle než 3 dny. Vlákna, kde je poslední zpráva přijatá a nehromadná, se objeví tady (s AI počítačem jen ta, na která je dobré odpovědět).') })),
      card('Čekáte na odpověď', { icon: 'clock', meta: `vaše otázky bez odezvy přes 5 dní${cut(w.mine, w.mineTotal)}`, flush: true },
        list(w.mine, m => r(m, `Komu: ${who(m.to?.[0])}`), { label: 'Čekáte na odpověď', empty: h('p.list-empty', 'Žádná vaše otázka nečeká déle než 5 dní. Objeví se tu odeslané zprávy s otazníkem, na které nikdo neodpověděl.') })));
  };
  await load();
  return box;
}

/* ---------- detail ---------- */

function mailtoUrl(reply, text) {
  const to = reply.to.map(a => a.addr).join(',');
  const long = text.length > 1800;
  const q = [`subject=${encodeURIComponent(reply.subject)}`];
  if (text && !long) q.push(`body=${encodeURIComponent(text)}`);
  return { url: `mailto:${to.split(',').map(encodeURIComponent).join(',')}?${q.join('&')}`, long };
}

/** Jeden text odpovědi: čtení se zvýrazněním [doplnit …], úprava, kopírování, mailto, Gmail, koncept. */
function replyBlock(m, item, { title, ai, editing = false }) {
  let text = item.text ?? '';
  const original = text;
  const view = h('div');
  // rozepsaný text hlídá jádro (data-unsaved): odchod ze stránky se zeptá a samočinné obnovení ho nepřekreslí
  const unsaved = on => { if (on) ta.dataset.unsaved = ''; else delete ta.dataset.unsaved; };
  const ta = h('textarea.in', { rows: Math.min(14, Math.max(5, text.split('\n').length + 2)), 'aria-label': `Text odpovědi ${title}`, oninput: () => { text = ta.value; unsaved(text !== original && !!text.trim()); sync(); } });
  ta.value = text;
  ta.hidden = !editing;
  const warnBox = h('div');
  const sync = () => {
    mount(view, ta.hidden ? reader(text, { label: `Odpověď: ${title}` }) : null);
    mount(warnBox, FILL.test(text) ? notice('Doplňte místa označená [doplnit …], než odpověď odešlete.', { tone: 'warn' }) : null);
    const { url } = mailtoUrl(m.reply, text);
    mail.href = safeUrl(url);
  };
  const confirmFill = async what => !FILL.test(text) || ask('V textu zůstalo [doplnit …]', `Text obsahuje místa k doplnění. Opravdu ho chcete ${what}? Před odesláním je doplňte.`, { ok: 'Pokračovat' });
  const copy = button('Kopírovat', { icon: 'copy', onclick: async () => {
    if (!(await confirmFill('zkopírovat'))) return;
    if (await copyText(text)) { unsaved(false); toast('Text odpovědi je zkopírovaný', 'good'); }
    else {
      const area = h('textarea.in.mono', { readOnly: true, rows: 8 });
      area.value = text;
      const mm = modal('Zkopírujte ručně', [h('p', 'Prohlížeč kopírování nedovolil. Text je označený, zkopírujte ho klávesami Ctrl+C (na telefonu podržením prstu).'), area], { size: 'narrow', actions: [button('Hotovo', { kind: 'primary', onclick: () => mm.close() })] });
      requestAnimationFrame(() => { area.focus(); area.select(); });
    }
  } });
  const mail = h('a.btn.btn-plain', { href: '#', onclick: async e => {
    const { long } = mailtoUrl(m.reply, text);
    if (FILL.test(text) || long) {
      e.preventDefault();
      if (!(await confirmFill('otevřít v poštovním programu'))) return;
      if (long && (await copyText(text))) toast('Text je dlouhý: je zkopírovaný, vložte ho do zprávy.', 'info');
      location.href = mailtoUrl(m.reply, long ? '' : text).url;
    }
  } }, icon('external'), h('span.btn-l', 'Otevřít v poštovním programu'));
  const edit = button(editing ? 'Hotovo' : 'Upravit', { icon: 'edit', onclick: () => {
    ta.hidden = !ta.hidden;
    edit.querySelector('.btn-l').textContent = ta.hidden ? 'Upravit' : 'Hotovo';
    sync();
    if (!ta.hidden) ta.focus();
  } });
  const gmail = m.reply.gmailUrl ? h('a.btn.btn-plain', { href: m.reply.gmailUrl, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), h('span.btn-l', 'Otevřít vlákno v Gmailu')) : null;
  const draft = m.reply.canDraft ? button('Uložit do Konceptů', { icon: 'download', onclick: async () => {
    if (!text.trim()) { toast('Text odpovědi je prázdný.', 'warn'); return; }
    if (!(await confirmFill('uložit do Konceptů'))) return;
    const ok = await ask('Uložit koncept do schránky?', `Koncept odpovědi pro ${m.reply.to.map(a => a.addr).join(', ')} se uloží do složky Konceptů ve vaší schránce. Nic se neodešle; dokončíte a odešlete ho ve svém poštovním programu.`, { ok: 'Uložit koncept' });
    if (!ok) return;
    try { await api.post(`/posta/zpravy/${m.id}/koncept`, { text }); unsaved(false); toast('Koncept je uložený ve složce Konceptů.', 'good'); } catch (e) { fail(e); }
  } }) : null;
  sync();
  return h('section.col', { 'aria-label': `Odpověď: ${title}` },
    h('div.row', h('h3', title), ai ? aiBadge() : null),
    view, ta, warnBox,
    h('div.row', copy, edit, mail, gmail, draft));
}

function repliesCard(m, { reload, submitted }) {
  const r = m.replies;
  const busy = r && (r.status === 'ceka' || r.status === 'bezi');
  const parts = [];
  if (m.reply.replyToWarning) parts.push(notice(m.reply.replyToWarning, { tone: 'warn', title: 'Pozor:' }));
  if (!m.features.ai) {
    parts.push(notice('Návrhy odpovědí připravuje AI počítač. Po jeho připojení tu budou až tři texty možných odpovědí; zatím odpověď napište sami níže nebo ve svém poštovním programu.', {
      tone: 'ai', action: routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { href: href('nastaveni', 'ai'), size: 'sm' }) : null,
    }));
  }
  if (busy) parts.push(notice('Návrhy odpovědí se připravují. Až budou hotové, stránka se obnoví sama (rozepsaný text nepřepíše).', { tone: 'ai', action: button('Obnovit', { size: 'sm', icon: 'refresh', onclick: reload }) }));
  if (r?.status === 'chyba') parts.push(notice('Návrhy se nepodařilo připravit. Zkuste to znovu, případně s pokynem.', { tone: 'warn' }));
  const items = r?.items ?? [];
  items.forEach(it => parts.push(replyBlock(m, it, { title: it.title || 'Návrh', ai: true })));
  if (items.length) parts.push(h('p.help', 'Návrhy napsala AI z textu zprávy. Před odesláním je zkontrolujte; adresát a předmět určuje aplikace, ne AI.'));
  if (m.features.ai && !m.textRemoved) {
    const high = m.hints.some(x => x.level === 'high');
    const f = form([
      { name: 'hint', label: 'Pokyn pro návrh', type: 'textarea', rows: 2, maxLength: 500, placeholder: 'např. navrhni čtvrtek dopoledne', help: high ? 'Zpráva má vážné varování, proto se návrh nepřipraví bez vašeho pokynu.' : 'Nepovinné. AI ho použije jen pro tuto zprávu.' },
      { name: 'tone', label: 'Oslovení', type: 'select', options: TONES },
    ], { tone: r?.tone ?? 'vykani', hint: r?.hint ?? null }, {
      layout: 'grid', submit: items.length ? 'Vytvořit návrhy znovu' : 'Navrhnout odpovědi', submitIcon: 'refresh',
      onSubmit: async v => { await api.post(`/posta/zpravy/${m.id}/navrhy`, v); f.markSaved(); toast('Návrhy se připravují', 'info'); submitted(); },
    });
    parts.push(f);
  }
  parts.push(replyBlock(m, { text: '' }, { title: 'Vlastní odpověď', ai: false, editing: true }));
  return card('Odpověď', { icon: 'edit', meta: items.length ? plural(items.length, 'návrh', 'návrhy', 'návrhů') : null, id: 'posta-odpoved' }, ...parts);
}

function hintsBox(m) {
  const serious = m.hints.filter(x => x.level !== 'info');
  const info = m.hints.filter(x => x.level === 'info' && x.code !== 'auth-unknown');
  const out = [];
  if (serious.length) {
    out.push(notice(h('ul.plain', serious.map(x => h('li', x.text))), {
      tone: serious.some(x => x.level === 'high') ? 'bad' : 'warn',
      title: serious.some(x => x.level === 'high') ? 'Zpráva má znaky podvodu. Neklikejte na odkazy a neotvírejte přílohy, dokud si odesílatele neověříte jinou cestou.' : 'Na co si dát pozor:',
    }));
  }
  if (info.length) out.push(h('ul.plain.help', info.map(x => h('li', x.text))));
  return out;
}

function flowsBox(m) {
  const out = [];
  const docs = m.files.filter(f => f.docId);
  if (docs.length) out.push(notice(docs.length === 1 ? 'Faktura z přílohy je uložená v Dokumentech.' : `${plural(docs.length, 'příloha je uložená', 'přílohy jsou uložené', 'příloh je uložených')} v Dokumentech.`, { tone: 'good', action: routeExists('dokumenty') ? button('Otevřít Dokumenty', { href: href('dokumenty'), size: 'sm' }) : null }));
  if (m.flow?.invoice === 'navrzeno') out.push(notice('Účet k úhradě je navržený ve Výdajích; potvrďte ho tam.', { tone: 'ai', action: routeExists('vydaje', 'ucty') ? button('Účty k úhradě', { href: href('vydaje', 'ucty'), size: 'sm' }) : null }));
  if (m.ai?.status === 'hotovo' && m.ai.aiInstruction === true) out.push(notice('Text zprávy se snaží dávat pokyny umělé inteligenci. To bývá znak podvodu; návrhy odpovědí se proto automaticky nepřipravují.', { tone: 'warn', title: 'Pozor:' }));
  // modul ai vrací trip jako seznam položek (MODULY.md kap. 5); bez varování a s Cestami se položky navrhnou samy
  const trips = Array.isArray(m.ai?.trip) ? m.ai.trip.filter(x => x && typeof x === 'object') : [];
  if (m.ai?.status === 'hotovo' && trips.length && !m.flow?.trips) {
    const warned = m.hints.some(x => x.level === 'high') || m.ai.category === 'podezrele' || m.ai.aiInstruction === true;
    const why = warned ? 'Do Cest se nepřidaly, protože zpráva má varování.' : !m.features.cesty ? 'Do Cest se nepřidaly, protože Cesty teď nejsou k dispozici.' : 'Do Cest se zatím nepřidaly.';
    out.push(notice(`AI v této zprávě našla údaje o cestě (${plural(trips.length, 'položka', 'položky', 'položek')}). ${why} Jde-li o vaši cestu, přidejte ji v Cestách ručně podle textu zprávy.`, {
      tone: 'ai', title: 'Návrh AI:', action: routeExists('cesty') ? button('Otevřít Cesty', { href: href('cesty'), size: 'sm' }) : null,
    }));
  }
  if (m.flow?.trips) out.push(notice(`Cestovní údaje z této zprávy (${plural(m.flow.trips, 'položka', 'položky', 'položek')}) čekají v Cestách na potvrzení.`, { tone: 'info', action: routeExists('cesty') ? button('Otevřít Cesty', { href: href('cesty'), size: 'sm' }) : null }));
  if (m.datovka && !m.datovka.confirmed) {
    // adresu odesílatele napíše kdokoli: bez ověření (DMARC/DKIM od důvěryhodného serveru) jen výzva a termín na kliknutí
    // termín z doby, kdy se serveru ještě důvěřovalo, zůstal; u vyřízené zprávy je smazaný a vrátí se s ní
    const had = m.flow?.datovka === 'termin';
    const add = m.features.terminy && !(had && m.state === 'vyrizena') ? button(had ? 'Oznámení je pravé' : `Přidat termín fikce ${fmt.date(m.datovka.fiction)}`, { size: 'sm', icon: had ? 'check' : 'plus', onclick: async () => {
      try { await api.post(`/posta/zpravy/${m.id}/datovka-termin`, {}); toast(had ? 'Oznámení je potvrzené.' : 'Termín fikce je přidaný.', 'good'); refresh(); } catch (e) { fail(e); }
    } }) : null;
    out.push(notice(h('div',
      h('p', 'E-mail se hlásí jako oznámení z datové schránky, odesílatele se ale nepodařilo ověřit. Takové oznámení může kdokoli napodobit' + (had ? '. Termín fikce k němu vznikl už dřív.' : ', proto se termín nepřidal sám.')),
      h('ol.steps',
        h('li', 'Přihlaste se do datové schránky sami na datovka.gov.cz, ne přes odkaz v tomto e-mailu.'),
        h('li', `Je-li tam nová zpráva, bez přihlášení by se doručila fikcí ${fmt.date(m.datovka.fiction)}; přihlášením se doručí hned.`),
        h('li', 'Zprávu stáhněte jako ZFO, nahrajte na stránku Datová schránka a tady ji označte jako vyřízenou.')),
      add ? h('p.help', had ? 'Když oznámení sedí, potvrďte ho.' : 'Když oznámení sedí, můžete si termín fikce přidat sami.') : null), {
      tone: 'warn', title: 'Ověřte oznámení z datové schránky', action: add,
    }));
  } else if (m.datovka) {
    out.push(notice(h('div',
      h('p', `Datová schránka hlásí novou zprávu (dodáno ${fmt.date(m.datovka.delivered)}). Bez přihlášení bude doručena fikcí ${fmt.date(m.datovka.fiction)}.`),
      h('ol.steps',
        h('li', 'Přihlaste se do datové schránky na datovka.gov.cz. Přihlášením se zpráva doručí.'),
        h('li', 'V detailu zprávy zvolte Stáhnout zprávu (ZFO).'),
        h('li', 'Soubor nahrajte na stránku Datová schránka a zprávu tady označte jako vyřízenou.')),
      h('p.help', 'Lhůty z obsahu zprávy počítá až dokument; rozhoduje poučení v něm.')), {
      tone: 'warn', title: 'Datová schránka',
      action: pageAvailable('datovka') ? button('Otevřít Datovou schránku', { href: href('datovka'), size: 'sm' }) : null,
    }));
  }
  return out;
}

function aiCard(m) {
  const a = m.ai;
  if (!a || a.status === 'vypnuto') return null;
  if (a.status === 'ceka' || a.status === 'bezi') return notice('AI počítač zprávu třídí a připravuje krátké shrnutí.', { tone: 'ai' });
  if (a.status === 'chyba') return notice('Roztřídění zprávy se nepovedlo. Zpráva je použitelná i bez něj.', { tone: 'warn' });
  return card('Shrnutí', { icon: 'cpu', meta: aiBadge() },
    h('div.row', a.category ? badge(CATEGORY[a.category]?.[0] ?? a.category, CATEGORY[a.category]?.[1]) : null, a.priority ? badge(PRIORITY[a.priority]?.[0] ?? '', PRIORITY[a.priority]?.[1]) : null),
    a.summary ? h('p', a.summary) : null,
    kv([['Co udělat', a.action ?? null], ['Do kdy', a.deadline ? (/^\d{4}-\d\d-\d\d$/.test(a.deadline) ? fmt.date(a.deadline) : a.deadline) : null], ['Odpovědět', a.needsReply === true ? 'ano' : a.needsReply === false ? 'není potřeba' : null]]),
    a.unsure?.length ? h('p.help', 'Některé údaje jsou nejisté; ověřte je v textu zprávy.') : null);
}

function filesCard(m) {
  if (!m.files.length) return null;
  const risky = new Set(m.hints.filter(x => x.code === 'attachment-risk').map(x => x.text));
  return card('Přílohy', { icon: 'download', flush: true }, list(m.files, (f, i) => {
    const danger = [...risky].some(t => t.includes(f.name));
    const save = f.docId ? badge('V Dokumentech', 'good') : m.features.dokumenty && !danger ? button('Do Dokumentů', { size: 'sm', onclick: async () => {
      try { const r = await api.post(`/posta/zpravy/${m.id}/prilohy/${i}/dokumenty`, {}); toast(r.duplicate ? 'Soubor už v Dokumentech je.' : 'Uloženo do Dokumentů', 'good'); refresh(); } catch (e) { fail(e); }
    } }) : null;
    const dl = button('Stáhnout', { size: 'sm', icon: 'download', onclick: async () => {
      if (danger && !(await ask('Stáhnout rizikovou přílohu?', 'Příloha může obsahovat spustitelný kód. Otevírejte ji, jen když odesílateli věříte a soubor čekáte.', { ok: 'Stáhnout', danger: true }))) return;
      try { await api.download(`/posta/zpravy/${m.id}/prilohy/${i}`, { name: f.name }); } catch (e) { fail(e); }
    } });
    return row({ title: h('span', f.name, ' ', danger ? badge('Riziková', 'bad') : null, f.invoice ? badge('Faktura', 'info') : null), sub: `${f.mime} · ${f.size ? fmt.bytes(f.size) : 'velikost neznámá'}`, icon: 'download', end: h('div.row', dl, save) });
  }, { label: 'Přílohy' }));
}

function linksCard(m) {
  if (!m.links?.length) return null;
  return card('Odkazy ve zprávě', { icon: 'link', meta: 'Před otevřením zkontrolujte, kam odkaz vede.', flush: true },
    // text odkazu i cíl bývají dlouhé adresy bez mezer (sledovací odkazy): zkrácené a se zalomením, celý cíl je v odkazu
    list(m.links.slice(0, 30), l => h('div.line', h('span.line-m', extLink(h('span', clip(l.text || l.host, 120)), l.url), h('span.line-s', 'vede na ', l.host ?? ''))), { label: 'Odkazy ve zprávě' }));
}

function inviteCard(m) {
  const i = m.invite;
  if (!i) return null;
  const when = v => (v ? (/^\d{4}-\d\d-\d\d$/.test(v) ? fmt.date(v) : fmt.dateTime(v)) : null);
  const part = { 'NEEDS-ACTION': 'zatím neodpovězeno', ACCEPTED: 'přijato', DECLINED: 'odmítnuto', TENTATIVE: 'možná' };
  return card(i.method === 'CANCEL' ? 'Zrušená událost' : 'Pozvánka', { icon: 'kalendar' },
    kv([['Název', i.summary], ['Začátek', when(i.start)], ['Konec', when(i.end)], ['Místo', i.location], ['Pořadatel', i.organizer], ['Vaše účast', i.partstat ? part[i.partstat] ?? i.partstat : null]]),
    h('p.help', 'Na pozvánku odpovězte ve svém kalendáři nebo poštovním programu; aplikace odpovědi neodesílá.'));
}

async function detail(root, { sub, id, signal, header }) {
  let m;
  try { m = await api.get(`/posta/zpravy/${encodeURIComponent(id)}`, { signal }); } catch (e) {
    if (e?.code === 'NOT_FOUND') { mount(root, empty('Zpráva tu už není', 'Mohla být smazaná po roce, nebo jste odpojili její schránku.', { label: 'Zpět na poštu', href: href('posta', sub), icon: 'left' })); return; }
    throw e;
  }
  // Obnovení celé stránky nesmí smazat rozepsanou odpověď: ručně se nejdřív zeptá, samočinně jen bez rozepsaného textu.
  const ready = h('div');
  let timer = null;
  const watch = () => {
    if (timer || signal.aborted) return;
    const tick = async () => {
      let next = null;
      try { next = await api.get(`/posta/zpravy/${encodeURIComponent(id)}`, { signal, background: true }); } catch { /* další pokus za chvíli */ }
      timer = null;
      if (signal.aborted) return;
      if (next && !aiBusy(next)) {
        if (!hasUnsaved(root)) { refresh(); return; }
        mount(ready, notice('Shrnutí a návrhy odpovědí jsou hotové. Uvidíte je po obnovení stránky; rozepsaný text si před tím zkopírujte.', { tone: 'ai', action: button('Obnovit', { size: 'sm', icon: 'refresh', onclick: reload }) }));
        return;
      }
      timer = setTimeout(tick, POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
  };
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  const reload = async () => { if (await confirmDiscard(root)) refresh(); };
  const submitted = async () => { if (await confirmDiscard(root)) refresh(); else watch(); };
  header.title(subjectOf(m));
  header.sub(`${m.dir === 'out' ? `Komu: ${people(m.to) ?? '–'}` : `Od: ${whoFull(m.from) ?? '–'}`} · ${fmt.dateTime(m.at)}`);
  const back = button('Zpět', { href: href('posta', sub), icon: 'left', kind: 'ghost' });
  const acts = [back];
  if (m.dir === 'in') {
    if (m.state === 'nova') acts.push(button('Vyřízeno', { kind: 'primary', icon: 'check', onclick: async () => { if (await setState(m.id, 'vyrizena')) go(href('posta', sub)); } }), snoozeMenu(m.id, () => go(href('posta', sub))));
    else acts.push(button('Vrátit k vyřízení', { icon: 'left', onclick: async () => { if (await setState(m.id, 'nova')) reload(); } }));
  }
  if (sub === 'ceka' && !m.waitHidden) {
    acts.push(button('Neodpovídat', { icon: 'eye-off', title: 'Skrýt z přehledu Čeká na odpověď', onclick: async () => {
      try { await api.post(`/posta/zpravy/${m.id}/neodpovidat`, { hide: true }); toast('Skryto z přehledu', 'info'); go(href('posta', 'ceka')); } catch (e) { fail(e); }
    } }));
  }
  header.actions(...acts);

  const quote = m.quote ? reader(m.quote, { label: 'Citovaná zpráva' }) : null;
  if (quote) quote.hidden = true;
  const quoteBtn = quote ? button('Zobrazit citovanou zprávu', { kind: 'link', onclick: () => { quote.hidden = !quote.hidden; quoteBtn.querySelector('.btn-l').textContent = quote.hidden ? 'Zobrazit citovanou zprávu' : 'Skrýt citovanou zprávu'; } }) : null;

  const message = card(null, { id: 'posta-zprava' },
    kv([
      ['Od', whoFull(m.from)], ['Komu', people(m.to)], ['Kopie', people(m.cc)], ['Odpověď na', m.replyTo?.length ? people(m.replyTo) : null],
      ['Datum', fmt.dateTime(m.at)], ['Schránka', m.source?.name ?? null],
      ['Stav', m.dir === 'out' ? 'odeslaná' : m.state === 'odlozena' ? `odložená do ${fmt.dateTime(m.snoozeUntil)}` : m.state === 'vyrizena' ? 'vyřízená' : 'k vyřízení'],
    ], { cols: 2 }),
    m.textRemoved ? notice('Text zprávy se po 180 dnech smazal; zůstala jen hlavička. Celá zpráva je dál ve vaší schránce.', { tone: 'info' })
      : reader(m.text || '', { find: (m.text ?? '').length > 600, label: 'Text zprávy' }),
    m.signature ? h('p.help', m.signature) : null,
    quoteBtn, quote,
    m.notes?.includes('hidden-text') ? h('p.help', 'Zpráva obsahovala skrytý text. Ten se nezobrazuje a do zadání pro AI se nedostane.') : null,
    m.draft?.at ? h('p.help', `Koncept odpovědi uložen do schránky ${fmt.rel(m.draft.at)}.`) : null);

  const threadCard = m.thread?.length ? card('Další zprávy ve vlákně', { icon: 'posta', flush: true }, list(m.thread, x => row({
    title: x.subject || '(bez předmětu)', sub: x.dir === 'out' ? 'odeslaná' : who(x.from), meta: fmt.rel(x.at), href: href('posta', sub, x.id), icon: x.dir === 'out' ? 'right' : 'posta',
  }), { label: 'Další zprávy ve vlákně' })) : null;

  mount(root,
    ready,
    ...hintsBox(m),
    ...flowsBox(m),
    aiCard(m),
    inviteCard(m),
    message,
    filesCard(m),
    linksCard(m),
    m.dir === 'in' ? repliesCard(m, { reload, submitted }) : null,
    threadCard);

  // třídění nebo návrhy se připravují: stav se zjišťuje na pozadí, stránka se překreslí až po jejich dokončení
  if (aiBusy(m)) watch();
}

/* ---------- stránka ---------- */

function notConnected(st) {
  return card('Pošta zatím není připojená', { icon: 'posta' },
    empty('Připojte svou schránku', 'Uvidíte tu přijaté i odeslané zprávy za posledních 30 dní, varování před podvodnými zprávami a kdo čeká na vaši odpověď. Aplikace poštu jen čte a nikdy nic neodesílá.', { label: 'Připojit poštu', href: href('nastaveni', 'posta'), icon: 'plus' }),
    h('ul.plain.help',
      h('li', st.features.google ? 'Gmail se připojuje přes Google s oprávněním jen ke čtení.' : 'Seznam a další schránky se připojují heslem pro aplikace (IMAP).'),
      h('li', 'S AI počítačem navíc přibude třídění podle naléhavosti, krátké shrnutí a až tři návrhy odpovědí.'),
      h('li', 'Faktury z příloh se uloží do Dokumentů, potvrzení cest do Cest, oznámení z datové schránky do termínů.')));
}

function statusBox(st) {
  const out = [];
  for (const s of st.sources) {
    if (s.state === 'heslo' || s.state === 'chyba') {
      out.push(notice(`${s.name}: ${s.error?.message ?? 'Načítání se nedaří.'}`, { tone: s.state === 'heslo' ? 'bad' : 'warn', action: button('Nastavení pošty', { href: href('nastaveni', 'posta'), size: 'sm' }) }));
    }
    for (const a of s.alerts ?? []) out.push(notice(`Zpráva od serveru schránky ${s.name}: ${a}`, { tone: 'info' }));
  }
  if (!st.features.ai) {
    out.push(notice('Bez AI počítače vidíte všechny zprávy, varování a kdo čeká na odpověď. Po jeho připojení přibude třídění podle naléhavosti, krátké shrnutí a návrhy odpovědí.', {
      tone: 'ai', action: routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { href: href('nastaveni', 'ai'), size: 'sm' }) : null,
    }));
  }
  const last = st.sources.map(s => s.lastOk).filter(Boolean).sort().at(-1);
  out.push(h('p.help', st.running ? 'Pošta se právě načítá…' : last ? `Naposledy načteno ${fmt.rel(last)}. Nové zprávy se načítají každých 10 minut.` : 'Pošta se zatím nenačetla.'));
  return out;
}

registerPage({
  id: 'posta', label: 'Pošta', icon: 'posta', group: 'den', comp: 'ops', subs: SUBS,
  badge: async () => (await api.get('/posta/pocet', { background: true })).open || null,
  async render(root, { sub, params, signal, header }) {
    if (params.id) { await detail(root, { sub, id: params.id, signal, header }); return; }
    // stav a seznam se načtou naráz; bez připojené schránky se seznam nepoužije, proto jeho chybu ohlásí až čekání níže
    const view = sub === 'ceka' ? waitingView(signal) : sub === 'vse' ? allView(signal) : todoView(signal);
    view.catch(() => {});
    const st = await api.get('/posta/stav', { signal });
    if (!st.sources.length) { mount(root, notConnected(st)); return; }
    header.actions(button('Načíst poštu', {
      icon: 'refresh', onclick: async () => {
        try {
          const r = await api.post('/posta/nacist', {}, { timeout: 60_000 });
          const n = r.results.reduce((s, x) => s + (x.count ?? 0), 0), bad = r.results.filter(x => x.error);
          toast(r.running ? 'Načítání běží na pozadí.' : bad.length ? 'Některou schránku se nepodařilo načíst.' : n ? `Nové zprávy: ${n}` : 'Žádné nové zprávy', bad.length ? 'warn' : 'good');
          refreshBadges();
          refresh();
        } catch (e) { fail(e); }
      },
    }));
    const body = await view;
    if (signal.aborted) return;
    mount(root, ...statusBox(st), body);
  },
});
