// Zeptat se: hledání ve vašich záznamech běží vždy; s AI počítačem navíc odpověď vlastními slovy s citacemi.
// Odpověď bez citace se neukazuje jako fakt; „V datech jsem to nenašel.“ je správná odpověď. Historie dotazů.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { icon } from '../core/icons.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, iconButton, aiBadge, badge, notice, empty, list, row, progress, toast, ask, errorText } from '../core/ui.js';
import { registerPage, href, go, refresh, routeExists } from '../core/router.js';

const POLL_MS = 2000;
const POLL_MAX_MS = 20 * 60_000;
const KIND_ICON = { dokument: 'dokumenty', dokumenty: 'dokumenty', posta: 'posta', mail: 'posta', zdravi: 'zdravi', ukol: 'ukoly', termin: 'clock', udalost: 'kalendar', kalendar: 'kalendar', ucet: 'receipt', platba: 'receipt', vydaje: 'vydaje', majetek: 'majetek', cesta: 'cesty', poznamka: 'note', datovka: 'dokumenty' };
// 'bezi' = AI počítač odpověď právě počítá (zapůjčení úlohy), 'ceka' = úloha čeká ve frontě
const WAITING = new Set(['ceka', 'bezi']);
// Hledaný text nepatří do adresy: prohlížeč ji ukládá do trvalé (i synchronizované) historie mimo trezor.
// Adresa nese jen klíč do paměti stránky (#/zeptat/hledat?h=…); po obnovení stránky se text nezachová.
const SEARCHES = new Map();
const SEARCHES_MAX = 20;
function remember(text) {
  const r = new Uint32Array(2);
  crypto.getRandomValues(r);
  const key = r[0].toString(36) + r[1].toString(36);
  SEARCHES.set(key, text);
  while (SEARCHES.size > SEARCHES_MAX) SEARCHES.delete(SEARCHES.keys().next().value);
  return key;
}
const STATUS = { ceka: ['čeká na AI', 'info'], bezi: ['AI odpovídá', 'info'], hotovo: ['odpovězeno', 'good'], chyba: ['nepodařilo se', 'bad'], vypnuto: ['jen hledání', 'neutral'] };

// /api/hledat vrací úryvek jako objekt {text, marks}; prostý text bere také.
const snippetText = s => (typeof s === 'string' ? (s === '[object Object]' ? null : s) : s?.text ?? null);

function aiOffNotice() {
  return notice('S AI počítačem se můžete ptát vlastními slovy, třeba „Kdy jsem byl naposledy u zubaře?“, a dostanete odpověď s odkazy na vaše záznamy. Hledání funguje i bez něj.', {
    title: 'AI počítač není připojený.',
    action: routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { href: href('nastaveni', 'ai'), size: 'sm' }) : null,
  });
}

function hitRow(hit) {
  const snip = snippetText(hit.snippet);
  return row({
    title: hit.n ? `[${hit.n}] ${hit.title}` : hit.title,
    sub: [snip, hit.date ? fmt.date(hit.date) : null].filter(Boolean).join(' · ') || null,
    icon: KIND_ICON[hit.kind] ?? 'search',
    href: typeof hit.link === 'string' && hit.link.startsWith('#/') ? hit.link : undefined,
  });
}

/** Odpověď AI: s citacemi jako odpověď, bez citací jen jako neověřený text na vyžádání. */
function answerCard(rec, { onRetry }) {
  const st = rec.ai?.status;
  const head = { icon: 'cpu', meta: rec.at ? fmt.dateTime(rec.at) : null };
  if (WAITING.has(st)) {
    return card('Odpověď AI', head, h('p', 'AI počítač odpověď připravuje. Na počítači bez grafické karty to může trvat i několik minut.'), progress(null, { label: 'Čekám na odpověď AI' }),
      rec.hits?.length ? h('p.help', `Dostal ${plural(rec.hits.length, 'úryvek', 'úryvky', 'úryvků')} z hledání níže.`) : null);
  }
  if (st === 'vypnuto') return aiOffNotice();
  if (st === 'chyba') return card('Odpověď AI', head, notice(rec.ai.error ?? 'Odpověď se nepodařilo připravit.', { tone: 'warn', title: 'Nepodařilo se.' }), h('div.row', button('Zkusit znovu', { icon: 'refresh', onclick: onRetry })));
  if (st !== 'hotovo') return null;
  if (rec.notFound) {
    return card('Odpověď AI', head, h('p.answer', 'V datech jsem to nenašel.'),
      h('p.help', rec.hits?.length ? 'Úryvky z hledání odpověď neobsahují. Zkuste otázku položit jinými slovy nebo projděte výsledky hledání.' : 'Hledání k otázce nic nenašlo. Zkuste jiná slova.'));
  }
  const cited = (rec.hits ?? []).filter(x => (rec.cites ?? []).includes(x.n));
  if (!cited.length) {
    const hidden = h('div', { hidden: true }, h('p.muted', rec.answer ?? ''), h('p.help', 'Tento text nemá oporu ve vašich záznamech.'));
    const toggle = button('Zobrazit neověřenou odpověď', { size: 'sm', kind: 'ghost', icon: 'eye', onclick: () => { hidden.hidden = !hidden.hidden; toggle.querySelector('.btn-l').textContent = hidden.hidden ? 'Zobrazit neověřenou odpověď' : 'Skrýt neověřenou odpověď'; } });
    toggle.setAttribute('aria-expanded', 'false');
    toggle.addEventListener('click', () => toggle.setAttribute('aria-expanded', String(!hidden.hidden)));
    return card('Odpověď AI', head, notice('AI odpověděla bez odkazu na vaše záznamy, proto odpověď neukazujeme jako fakt.', { tone: 'warn' }), toggle, hidden);
  }
  return card('Odpověď AI', { ...head, actions: [aiBadge('odpověď AI')] },
    h('p.answer', rec.answer),
    (rec.unsure ?? []).includes('answer') ? h('p.help', 'Údaj označený [neověřený údaj] v citovaných záznamech není.') : null,
    h('h3.card-st', 'Zdroje'),
    list(cited, hitRow, { label: 'Zdroje odpovědi' }),
    h('p.help', 'Odpověď složila AI z úryvků vašich záznamů. Před rozhodnutím otevřete zdroj.'));
}

/** Sleduje rozpracovaný dotaz, dokud AI neodpoví; vrací prvek, který se sám překresluje. */
function liveAnswer(rec, signal) {
  const box = h('div');
  const started = Date.now();
  let timer = null;
  const retry = async () => {
    try { draw(await api.post(`/zeptat/${rec.id}/znovu`, {}, { signal })); poll(); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
  };
  const draw = r => { mount(box, answerCard(r, { onRetry: retry })); };
  function poll() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (signal.aborted) return;
      try {
        const r = await api.get(`/zeptat/${rec.id}`, { signal, background: true });
        if (signal.aborted) return;
        if (!WAITING.has(r.ai?.status)) { draw(r); return; }
        if (Date.now() - started < POLL_MAX_MS) poll();
      } catch (e) { if (!isQuiet(e)) mount(box, notice(errorText(e), { tone: 'bad' })); }
    }, POLL_MS);
  }
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  draw(rec);
  if (WAITING.has(rec.ai?.status)) poll();
  return box;
}

async function searchView(root, { signal, params, header }) {
  const askId = params.query.get('dotaz');
  // ?q= jen z odkazu zvenku (napsaná adresa): text se přesune do paměti a z adresy zmizí
  const outside = params.query.get('q');
  const q = (outside ?? SEARCHES.get(params.query.get('h') ?? '') ?? '').trim().slice(0, 200);
  if (outside !== null) history.replaceState(history.state, '', href('zeptat', 'hledat', { h: q ? remember(q) : undefined, dotaz: askId ?? undefined }));
  const stav = await api.get('/ai/stav', { signal }).catch(e => { if (isQuiet(e)) throw e; return null; });
  const aiOn = Boolean(stav?.enabled);
  const [found, rec] = await Promise.all([
    q ? api.get('/hledat', { signal, query: { q, limit: 20 } }) : null,
    askId ? api.get(`/zeptat/${encodeURIComponent(askId)}`, { signal }).catch(e => { if (isQuiet(e)) throw e; return null; }) : null,
  ]);
  if (signal.aborted) return;

  const input = h('input.in', { type: 'search', name: 'q', value: q, maxLength: 300, placeholder: aiOn ? 'Na co se chcete zeptat?' : 'Co hledáte?', 'aria-label': aiOn ? 'Otázka nebo hledaný text' : 'Hledaný text', autocomplete: 'off', enterkeyhint: 'search' });
  const text = () => input.value.replace(/\s+/g, ' ').trim();
  const doSearch = () => { const t = text(); if (t) go(href('zeptat', 'hledat', { h: remember(t.slice(0, 200)) })); else input.focus(); };
  const doAsk = async () => {
    const t = text();
    if (!t) { input.focus(); return; }
    const r = await api.post('/zeptat', { q: t.slice(0, 300) });
    go(href('zeptat', 'hledat', { h: remember(t.slice(0, 200)), dotaz: r.id }));
  };
  const f = h('form.col', { onsubmit: e => { e.preventDefault(); doSearch(); }, role: 'search' },
    h('div.searchf.big', icon('search'), input),
    h('div.row',
      button('Hledat', { type: 'submit', icon: 'search', kind: aiOn ? 'plain' : 'primary' }),
      aiOn ? button('Zeptat se AI', { kind: 'primary', icon: 'cpu', onclick: doAsk }) : null));

  const results = found ? card('Výsledky hledání', { icon: 'search', meta: found.items.length ? plural(found.items.length, 'výsledek', 'výsledky', 'výsledků') : null },
    list(found.items, it => hitRow({ ...it, n: null }), { empty: empty('Nic jsem nenašel', 'Zkuste jiné slovo nebo jen jeho začátek. Hledá se bez ohledu na diakritiku ve všech odemčených záznamech.') }))
    : null;

  mount(root,
    card(null, {}, f, h('p.help', aiOn ? '„Hledat“ najde záznamy podle slov. „Zeptat se AI“ navíc nechá AI počítač odpovědět vlastními slovy jen z nalezených záznamů, s odkazy na ně.' : 'Hledá se v poště, dokumentech, zdraví, úkolech a dalších částech, které jsou odemčené.')),
    aiOn ? null : aiOffNotice(),
    rec ? liveAnswer(rec, signal) : null,
    results,
    !q && !rec ? card('Příklady', { icon: 'info' }, h('ul.plain',
      h('li', 'Kdy jsem byl naposledy u zubaře?'), h('li', 'Kolik jsem platil za vodu?'), h('li', 'Kdy končí platnost občanky?'), h('li', 'Co mi poslala pojišťovna?'))) : null);
  if (!q) input.focus();
}

async function historyView(root, { signal, header }) {
  const r = await api.get('/zeptat', { signal });
  if (signal.aborted) return;
  header.actions(r.items.length ? button('Smazat historii', { kind: 'ghost', icon: 'trash', onclick: async () => {
    if (!(await ask('Smazat historii dotazů?', 'Dotazy přesunete do koše (Nastavení → Koš); po 30 dnech se smažou natrvalo.', { ok: 'Smazat historii', danger: true }))) return;
    await api.del('/zeptat');
    toast('Historie je smazaná.', 'info');
    refresh();
  } }) : null);
  mount(root, card('Historie dotazů', { icon: 'clock' },
    list(r.items, it => row({
      title: it.q,
      sub: it.status === 'hotovo' ? (it.notFound ? 'V datech jsem to nenašel.' : it.cited ? it.answer : 'Odpověď bez citace') : STATUS[it.status]?.[0] ?? null,
      meta: fmt.rel(it.at), icon: 'zeptat', href: href('zeptat', 'historie', it.id),
      end: iconButton('trash', `Smazat dotaz ${it.q}`, { size: 'sm', onclick: async () => {
        await api.del(`/zeptat/${it.id}`);
        toast('Dotaz je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/zeptat/${it.id}/obnovit`, {}); refresh(); } } });
        refresh();
      } }),
    }), { empty: empty('Zatím žádné dotazy', r.aiEnabled ? 'Otázky, které položíte AI, se uloží sem i s odpovědí a odkazy.' : 'Až připojíte AI počítač, otázky položené vlastními slovy se uloží sem i s odpovědí.', { label: 'Položit otázku', icon: 'zeptat', href: href('zeptat', 'hledat') }) })));
}

async function historyDetail(root, { signal, header, id }) {
  const rec = await api.get(`/zeptat/${encodeURIComponent(id)}`, { signal });
  if (signal.aborted) return;
  header.title(rec.q);
  const [label, tone] = STATUS[rec.ai?.status] ?? ['', 'neutral'];
  header.actions(button('Zeptat se znovu', { icon: 'refresh', onclick: async () => {
    await api.post(`/zeptat/${rec.id}/znovu`, {});
    refresh();
  }, disabled: Boolean(rec.deletedAt) }));
  mount(root,
    h('p.row', badge(label, tone), h('span.muted', fmt.dateTime(rec.at))),
    liveAnswer(rec, signal),
    rec.hits?.length ? card('Úryvky z hledání', { icon: 'search', meta: 'tyto dostala AI' }, list(rec.hits, hitRow)) : card(null, {}, empty('K otázce se nic nenašlo', 'Hledání v záznamech nevrátilo žádný výsledek.')));
}

registerPage({
  id: 'zeptat', label: 'Zeptat se', icon: 'zeptat', group: 'prehled',
  subs: [{ id: 'hledat', label: 'Hledání a dotazy' }, { id: 'historie', label: 'Historie' }],
  async render(root, { sub, params, signal, header }) {
    if (sub === 'historie') {
      if (params.id) await historyDetail(root, { signal, header, id: params.id });
      else await historyView(root, { signal, header });
      return;
    }
    await searchView(root, { signal, params, header });
  },
});
