// Dokumenty: nahrání (i fotkou z mobilu), seznam s filtrem, detail s náhledem a přečteným textem, sloučení fotek
// stran a kontrola návrhu AI (dokumenty-kontrola.js). Datová schránka a Obálka pro blízké jsou samostatné stránky.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, badge, aiBadge, kv, notice, empty, list, row, table, form, modal, ask, toast, chips, searchField, fileDrop, reader, menu, errorText } from '../core/ui.js';
import { registerPage, href, go, refresh, routeExists, pageLink, getPage } from '../core/router.js';
import { refreshBadges, aiCan, aiMissing, workerReady } from '../core/shell.js';
import { KIND_OPTIONS, kindLabel, reviewView, originalView, assetDialog } from './dokumenty-kontrola.js';

const ACCEPT = 'application/pdf,image/*,text/plain,text/csv,.txt,.csv,.xml';
const MERGEABLE = /^(image\/(jpeg|png|heic|webp|gif)|application\/pdf)$/;
const READABLE = /^(application\/pdf|image\/(jpeg|png|heic|webp|gif)|text\/plain|text\/csv|application\/xml)$/;
const LINKS = { mails: ['E-mail', 'posta'], assets: ['Majetek', 'majetek'], bills: ['Účet k úhradě', 'vydaje'], dataBox: ['Datová schránka', 'datovka'], tripItems: ['Cesta', 'cesty'], healthEvents: ['Zdraví', 'zdravi'], labs: ['Zdraví', 'zdravi'] };
const ALWAYS = new Set(['Druh', 'Datum', 'Soubor', 'Nahráno']);
const SOURCES = { nahrani: 'Nahráno ručně', mail: 'Příloha e-mailu', datovka: 'Datová schránka', poznamka: 'Poznámka' };

// AI dokument čte: úloha čeká ve frontě ('ceka'), nebo ji AI počítač právě počítá ('bezi')
const reading = d => d.ai?.status === 'ceka' || d.ai?.status === 'bezi';
// čekající úlohu připojený AI počítač neumí (chybí mu čtení dokumentů nebo jazykový model): sama se nikdy nedokončí
const needs = d => (d.ai?.step === 'read' ? 'llm' : 'ocr');
const stuck = d => d.ai?.status === 'ceka' && !aiCan(needs(d));
const pendingReview = d => d.state === 'navrh' && d.ai?.status === 'hotovo' && Boolean(d.ai?.hasData || d.ai?.data) && d.source?.type !== 'vydaje';

function stateBadge(d) {
  if (d.deletedAt) return badge('v koši');
  if (stuck(d)) return badge('AI počítač to neumí', 'warn');
  if (reading(d)) return badge('čte se', 'info');
  if (d.ai?.status === 'chyba') return badge('nepřečteno', 'bad');
  if (pendingReview(d)) return aiBadge('návrh AI');
  if (d.state === 'potvrzeno') return badge('potvrzeno', 'good');
  return null;
}

function aiNotice(aiOn) {
  if (aiOn) return null;
  return notice('Dokumenty se uloží a najdete je podle názvu, štítků a poznámky. Text z PDF a fotek přečte a údaje navrhne AI počítač, až ho připojíte; prosté textové soubory se čtou i bez něj.', {
    title: 'AI počítač není připojený.',
    action: routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { href: href('nastaveni', 'ai'), size: 'sm' }) : null,
  });
}

function related() {
  const links = [['datovka', 'Datová schránka'], ['obalka', 'Obálka pro blízké']].filter(([id]) => routeExists(id));
  if (!links.length) return null;
  return h('p.row', h('span.muted', 'Další dokumenty:'), links.map(([id, label]) => pageLink(id, label)));
}

async function uploaded(files) {
  try {
    const r = await api.post('/dokumenty', { files: files.map(f => ({ blobId: f.blobId, name: f.name })) });
    const dup = r.items.filter(i => i.duplicate).length;
    const fresh = r.items.length - dup;
    const dupText = dup === 1 ? 'Tento soubor už v Dokumentech je, nic se nezdvojilo.' : `${plural(dup, 'soubor', 'soubory', 'souborů')} už v Dokumentech ${dup < 5 ? 'jsou' : 'je'}, nic se nezdvojilo.`;
    toast([fresh ? `Uloženo: ${plural(fresh, 'dokument', 'dokumenty', 'dokumentů')}.` : null, dup ? dupText : null, fresh && r.aiEnabled ? 'Text přečte AI počítač.' : null].filter(Boolean).join(' '), 'good');
    refreshBadges();
    if (r.items.length === 1) go(href('dokumenty', 'vse', r.items[0].id));
    else refresh();
  } catch (e) {
    if (!isQuiet(e)) toast(errorText(e), 'bad');
  }
}

function mergeDialog(items) {
  const photos = items.filter(d => MERGEABLE.test(d.mime ?? '')).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).slice(-40);
  let m;
  const f = form(photos.map(d => ({ name: d.id, label: `${d.title}${d.pages > 1 ? ` (${plural(d.pages, 'strana', 'strany', 'stran')})` : ''} · ${fmt.dateTime(d.createdAt)}`, type: 'check' })), {}, {
    submit: 'Sloučit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const ids = photos.filter(d => v[d.id]).map(d => d.id);
      if (ids.length < 2) { toast('Vyberte aspoň dvě strany.', 'warn'); return; }
      const r = await api.post('/dokumenty/sloucit', { ids });
      m.close(true);
      toast(`Sloučeno do jednoho dokumentu (${plural(r.pages, 'strana', 'strany', 'stran')}).`, 'good');
      go(href('dokumenty', 'vse', r.id));
    },
  });
  m = modal('Sloučit fotky stran', [h('p', 'Vyberte fotky stran jednoho dokumentu. Seřadí se podle času nahrání; pořadí pak upravíte v detailu.'), f], { size: 'narrow' });
}

async function listView(root, { signal, header, params }) {
  const trash = params.query.get('kos') === '1';
  const [items, stav] = await Promise.all([
    api.get('/dokumenty', { signal, query: trash ? { smazane: 1 } : {} }),
    api.get('/ai/stav', { signal }).catch(e => { if (isQuiet(e)) throw e; return null; }),
  ]);
  if (signal.aborted) return;
  const aiOn = Boolean(stav?.enabled);
  header.actions(button(trash ? 'Zpět na dokumenty' : 'Koš', { kind: 'ghost', icon: trash ? 'left' : 'trash', href: trash ? href('dokumenty', 'vse') : href('dokumenty', 'vse', { kos: 1 }) }));

  if (trash) {
    mount(root, card('Koš', { icon: 'trash', meta: 'dokumenty se po 30 dnech smažou natrvalo' },
      list(items, d => row({
        title: d.title, sub: [kindLabel(d.kind), d.deletedAt ? `smazáno ${fmt.rel(d.deletedAt)}` : null].filter(Boolean).join(' · '), icon: 'dokumenty',
        end: h('div.row',
          button('Obnovit', { size: 'sm', icon: 'refresh', onclick: async () => { await api.post(`/dokumenty/${d.id}/obnovit`, {}); toast('Dokument je zpátky.', 'good'); refresh(); } }),
          button('Smazat natrvalo', { size: 'sm', kind: 'danger', icon: 'trash', onclick: async () => {
            if (!(await ask('Smazat natrvalo?', 'Dokument i jeho soubor zmizí a nepůjde je obnovit.', { ok: 'Smazat natrvalo', danger: true }))) return;
            await api.del(`/dokumenty/${d.id}/natrvalo`);
            toast('Dokument je smazaný natrvalo.', 'info');
            refresh();
          } })),
      }), { empty: 'Koš je prázdný.' })));
    return;
  }

  if (items.some(reading)) { await workerReady(); if (signal.aborted) return; }
  const drop = fileDrop({ accept: ACCEPT, comp: 'private', signal, hint: 'PDF, fotky nebo textové soubory, nejvýš 40 MB. Stejný soubor se neuloží dvakrát.', onUploaded: uploaded });
  const upload = card('Nahrát dokumenty', { icon: 'upload' }, drop);
  const intro = h('div.col', aiNotice(aiOn), related());
  if (!items.length) {
    mount(root, intro, upload, card(null, {}, empty('Zatím žádné dokumenty', 'Nahrajte první zprávu od lékaře, fakturu, smlouvu nebo fotku dokladu. Na telefonu použijte „Vyfotit“.', { label: 'Vybrat soubory', icon: 'upload', onclick: () => drop.querySelector('.drop-a button')?.click() })));
    return;
  }

  const waiting = items.filter(pendingReview).length;
  let query = '';
  let kinds = [];
  const kindsPresent = [...new Set(items.map(d => d.kind ?? d.ai?.kind ?? null))];
  const box = h('div');
  const tbl = table([
    { key: 'title', label: 'Název', primary: true, render: d => h('span', d.title, d.pages > 1 ? h('span.muted', ` · ${plural(d.pages, 'strana', 'strany', 'stran')}`) : null) },
    { key: 'kind', label: 'Druh', render: d => kindLabel(d.kind) ?? (d.ai?.kind ? h('span', kindLabel(d.ai.kind), ' ', aiBadge('návrh')) : null), value: d => kindLabel(d.kind) ?? '' },
    { key: 'date', label: 'Datum', render: d => (d.date ? fmt.date(d.date) : null), value: d => d.date },
    { key: 'state', label: 'Stav', render: stateBadge, sort: false },
    { key: 'createdAt', label: 'Nahráno', render: d => fmt.date(d.createdAt), value: d => d.createdAt, hideOnCard: true },
  ], [], { sort: { key: 'createdAt', dir: 'desc' }, href: d => href('dokumenty', 'vse', d.id), limit: 50, caption: 'Dokumenty', empty: 'Filtru nic neodpovídá.' });
  const filter = () => {
    const q = query.toLocaleLowerCase('cs');
    tbl.update(items.filter(d => (!kinds.length || kinds.includes(d.kind ?? d.ai?.kind ?? 'bez')) && (!q || [d.title, d.fileName, d.issuer, ...(d.tags ?? [])].some(x => String(x ?? '').toLocaleLowerCase('cs').includes(q)))));
  };
  filter();
  mount(box, tbl);
  const canMerge = items.filter(d => MERGEABLE.test(d.mime ?? '')).length >= 2;
  mount(root,
    intro,
    waiting ? notice(waiting === 1 ? 'Jeden návrh AI čeká na vaši kontrolu.' : `${plural(waiting, 'návrh AI čeká', 'návrhy AI čekají', 'návrhů AI čeká')} na vaši kontrolu.`, { tone: 'ai', action: button('Zkontrolovat', { href: href('dokumenty', 'potvrdit'), size: 'sm' }) }) : null,
    upload,
    card('Všechny dokumenty', { icon: 'dokumenty', meta: plural(items.length, 'dokument', 'dokumenty', 'dokumentů'), flush: false, actions: canMerge ? [button('Sloučit fotky stran', { icon: 'copy', size: 'sm', onclick: () => mergeDialog(items) })] : null },
      h('div.toolbar',
        searchField({ placeholder: 'Hledat v dokumentech', label: 'Hledat v názvu, štítcích a poznámce', onInput: t => { query = t.trim(); filter(); } }),
        kindsPresent.length > 1 ? chips(kindsPresent.map(k => ({ id: k ?? 'bez', label: k ? kindLabel(k) : 'Bez druhu' })), [], ids => { kinds = ids; filter(); }, { label: 'Druh dokumentu' }) : null),
      box,
      h('p.help', 'V obsahu přečteného textu hledá i celkové hledání (Ctrl+K) a stránka Zeptat se.')));
}

function editDialog(d) {
  let m;
  const f = form([
    { name: 'title', label: 'Název', required: true, maxLength: 200 },
    { name: 'kind', label: 'Druh', type: 'select', options: [{ value: '', label: 'Bez druhu' }, ...KIND_OPTIONS] },
    { name: 'date', label: 'Datum dokumentu', type: 'date' },
    { name: 'issuer', label: 'Vydal', maxLength: 200, placeholder: 'firma, úřad, ordinace' },
    { name: 'validTo', label: 'Platí do', type: 'date', help: 'Konec platnosti se objeví v Termínech s obecným názvem.' },
    { name: 'tags', label: 'Štítky', type: 'tags' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, full: true, maxLength: 4000 },
  ], { title: d.title, kind: d.kind ?? '', date: d.date, issuer: d.issuer, validTo: d.validTo, tags: d.tags ?? [], note: d.note }, {
    layout: 'grid', submit: 'Uložit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      await api.put(`/dokumenty/${d.id}`, { rev: d.rev, title: v.title, kind: v.kind || null, date: v.date ?? null, issuer: v.issuer ?? null, validTo: v.validTo ?? null, tags: v.tags ?? [], note: v.note ?? null });
      m.close(true);
      toast('Dokument je uložený.', 'good');
      refresh();
    },
  });
  m = modal('Upravit dokument', f, { size: 'wide' });
}

function partsCard(d) {
  const parts = d.parts ?? [];
  if (parts.length < 2) return null;
  let order = [...parts];
  const box = h('ol.steps');
  const save = button('Uložit pořadí', { size: 'sm', icon: 'check', disabled: true, onclick: async () => {
    await api.post(`/dokumenty/${d.id}/strany`, { order });
    toast('Pořadí stran je uložené, text se přečte znovu.', 'good');
    refresh();
  } });
  const draw = () => mount(box, order.map((id, i) => h('li', h('span.row', `Strana ${i + 1} (soubor …${id.slice(-6)})`,
    button(null, { kind: 'ghost', icon: 'up', size: 'sm', title: `Posunout stranu ${i + 1} výš`, disabled: i === 0, onclick: () => { [order[i - 1], order[i]] = [order[i], order[i - 1]]; save.disabled = false; draw(); } }),
    button(null, { kind: 'ghost', icon: 'down', size: 'sm', title: `Posunout stranu ${i + 1} níž`, disabled: i === order.length - 1, onclick: () => { [order[i + 1], order[i]] = [order[i], order[i + 1]]; save.disabled = false; draw(); } })))));
  draw();
  return card('Strany', { icon: 'copy', meta: plural(parts.length, 'strana', 'strany', 'stran'), actions: [save] }, box);
}

function aiStatus(d) {
  const st = d.ai?.status;
  if (pendingReview(d)) return notice('AI přečetla dokument a navrhla údaje. Zkontrolujte je proti originálu.', { tone: 'ai', action: button('Zkontrolovat návrh', { kind: 'primary', href: href('dokumenty', 'potvrdit', d.id), size: 'sm' }) });
  // nepotvrzený dokument bez návrhu AI jde zkontrolovat ručně (AI počítač je offline, vypnutý nebo dokument nepřečetl)
  const manual = d.state === 'navrh' && !d.ai?.data && d.source?.type !== 'vydaje' ? button('Zkontrolovat ručně', { href: href('dokumenty', 'potvrdit', d.id), size: 'sm' }) : null;
  if (stuck(d)) return notice(`${aiMissing(needs(d))} Do té doby údaje vyplňte ručně.`, { tone: 'warn', action: manual });
  if (st === 'ceka') return notice(manual ? 'Čeká na AI počítač – můžete zkontrolovat ručně.' : d.ai?.step === 'read' ? 'AI počítač připravuje návrh údajů, nebo na něj úloha čeká ve frontě.' : 'AI počítač čte text dokumentu, nebo na něj úloha čeká ve frontě.', { tone: 'info', icon: 'clock', action: manual });
  if (st === 'bezi') return notice(d.ai?.step === 'read' ? 'AI počítač právě připravuje návrh údajů.' : 'AI počítač právě čte text dokumentu.', { tone: 'info', icon: 'clock', action: manual });
  if (st === 'chyba') return notice(d.ai?.error ?? 'Dokument se nepodařilo přečíst.', { tone: 'warn', title: 'Čtení se nepovedlo.', action: manual });
  const off = st === 'vypnuto' && READABLE.test(d.mime ?? '') && !d.aiEnabled ? aiNotice(false) : null;
  return [off, manual ? notice('Údaje dokumentu zatím nikdo nepotvrdil. Bez návrhu AI je zkontrolujete a potvrdíte ručně; zdravotní zpráva se pak objeví ve Zdraví.', { action: manual }) : null];
}

async function detailView(root, { signal, header, id }) {
  const d = await api.get(`/dokumenty/${encodeURIComponent(id)}`, { signal });
  if (d.id !== id) { go(href('dokumenty', 'vse', d.id), { replace: true }); return; }
  if (reading(d)) { await workerReady(); if (signal.aborted) return; }
  const text = d.textState === 'hotovo' ? await api.get(`/dokumenty/${d.id}/text`, { signal }) : { pages: [] };
  if (signal.aborted) return;
  header.title(d.title);
  header.sub(kindLabel(d.kind) ?? null);

  const del = async () => {
    await api.del(`/dokumenty/${d.id}`);
    toast('Dokument je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/dokumenty/${d.id}/obnovit`, {}); go(href('dokumenty', 'vse', d.id)); } } });
    refreshBadges();
    go(href('dokumenty', 'vse'));
  };
  const reread = async () => {
    try {
      await api.post(`/dokumenty/${d.id}/precist`, {});
      toast('Dokument se čte znovu. Návrh se objeví v části K potvrzení.', 'info');
    } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
    refresh();
  };
  const items = d.deletedAt
    ? [{ label: 'Obnovit', icon: 'refresh', onclick: async () => { await api.post(`/dokumenty/${d.id}/obnovit`, {}); refresh(); } }]
    : [
      { label: 'Upravit', icon: 'edit', onclick: () => editDialog(d) },
      READABLE.test(d.mime ?? '') ? { label: d.aiEnabled ? 'Přečíst znovu' : 'Přečíst znovu (chce AI počítač)', icon: 'refresh', disabled: !d.aiEnabled || reading(d), onclick: reread } : null,
      ['uctenka', 'zaruka'].includes(d.kind) && getPage('majetek') ? { label: 'Přiřadit k majetku', icon: 'majetek', onclick: async () => { if (await assetDialog(d)) refresh(); } } : null,
      null,
      { label: 'Přesunout do koše', icon: 'trash', danger: true, onclick: del },
    ].filter((x, i, all) => x !== null || (i > 0 && all[i - 1] !== null));
  header.actions(button('Upravit', { icon: 'edit', onclick: () => editDialog(d), disabled: Boolean(d.deletedAt) }), menu(items, { label: 'Další akce s dokumentem' }));

  const links = (d.links ?? []).map(l => {
    const [label, page] = LINKS[l.col] ?? [l.col, null];
    return page && routeExists(page) ? pageLink(page, label) : h('span', label);
  });
  const pages = (text.pages ?? []).map((p, i) => ({ n: i + 1, text: p.text }));
  mount(root,
    d.deletedAt ? notice('Dokument je v koši.', { tone: 'warn' }) : aiStatus(d),
    h('div.grid.g2',
      h('div.col',
        card('Údaje', { icon: 'dokumenty' }, kv([
          ['Druh', kindLabel(d.kind)],
          ['Datum', d.date ? fmt.date(d.date) : null],
          ['Vydal', d.issuer],
          ['Platí do', d.validTo ? fmt.withRel(d.validTo) : null],
          ['Štítky', d.tags?.length ? h('span.row', d.tags.map(t => badge(t))) : null],
          ['Poznámka', d.note],
          ['Soubor', [d.fileName, fmt.bytes(d.size)].filter(Boolean).join(' · ')],
          ['Původ', SOURCES[d.source?.type] ?? null],
          ['Stav', stateBadge(d)],
          ['Nahráno', fmt.dateTime(d.createdAt)],
          ['Souvisí s', links.length ? h('span.row', links) : null],
        ].filter(([k, v]) => ALWAYS.has(k) || (v !== null && v !== undefined && v !== '')))),
        partsCard(d)),
      h('div.col',
        card('Originál', { icon: 'eye' }, originalView(d, { signal })),
        card('Přečtený text', { icon: 'note', meta: text.truncated ? 'zkráceno' : null },
          pages.length ? reader('', { pages, find: true, label: 'Přečtený text dokumentu' })
            : empty('Text zatím není přečtený', stuck(d) ? aiMissing(needs(d)) : reading(d) ? 'AI počítač na dokumentu pracuje, text se tu objeví sám.' : 'Text z PDF a fotek přečte AI počítač. Bez něj dokument popíšete ručně tlačítkem Upravit.')))));
  if (reading(d)) watch(signal, async () => {
    const now = await api.get(`/dokumenty/${d.id}`, { signal, background: true });
    return `${now.ai?.status}|${now.ai?.step}|${now.textState}` !== `${d.ai?.status}|${d.ai?.step}|${d.textState}`;
  });
}

/**
 * Sleduje změnu na pozadí (požadavky neprodlužují automatické zamčení) a stránku překreslí, až když se něco změní.
 * Nečinná stránka tak relaci nedrží otevřenou.
 */
function watch(signal, changed, ms = 10_000) {
  if (signal.aborted) return;
  const t = setInterval(async () => {
    try { if (await changed()) { clearInterval(t); refresh(); } } catch (e) { if (isQuiet(e)) clearInterval(t); }
  }, ms);
  signal.addEventListener('abort', () => clearInterval(t), { once: true });
}

async function confirmList(root, { signal }) {
  const items = await api.get('/dokumenty', { signal });
  if (signal.aborted) return;
  const todo = items.filter(pendingReview);
  if (items.some(reading)) { await workerReady(); if (signal.aborted) return; }
  const stopped = items.filter(stuck);
  const busy = items.filter(d => reading(d) && !stuck(d));
  const off = items.filter(d => d.ai?.status === 'vypnuto' && READABLE.test(d.mime ?? '')).length;
  mount(root,
    off && !todo.length && !busy.length ? aiNotice(false) : null,
    stopped.length ? notice(`${plural(stopped.length, 'dokument čeká', 'dokumenty čekají', 'dokumentů čeká')} marně. ${aiMissing(...new Set(stopped.map(needs)))} Do té doby údaje vyplňte ručně v detailu dokumentu.`, { tone: 'warn' }) : null,
    busy.length ? notice(`AI počítač právě čte ${plural(busy.length, 'dokument', 'dokumenty', 'dokumentů')}. Návrhy se tu objeví samy.`, { icon: 'clock' }) : null,
    card('Návrhy AI ke kontrole', { icon: 'cpu', meta: todo.length ? plural(todo.length, 'dokument', 'dokumenty', 'dokumentů') : null },
      list(todo, d => row({ title: d.ai.title || d.title, sub: [kindLabel(d.ai.kind), d.fileName].filter(Boolean).join(' · '), meta: fmt.rel(d.ai.at), href: href('dokumenty', 'potvrdit', d.id), icon: 'dokumenty' }), {
        empty: empty('Nic nečeká na potvrzení', 'Když AI počítač přečte nahraný dokument, navrhne druh, datum, částky nebo výsledky. Tady je zkontrolujete proti originálu a teprve pak se zapíšou do Zdraví, Účtů a Termínů.', { label: 'Nahrát dokument', icon: 'upload', href: href('dokumenty', 'vse') }),
      })));
  if (busy.length) watch(signal, async () => (await api.get('/dokumenty/pocet', { signal, background: true })).ceka !== busy.length + stopped.length);
}

registerPage({
  id: 'dokumenty', label: 'Dokumenty', icon: 'dokumenty', group: 'domacnost', comp: 'private',
  subs: [{ id: 'vse', label: 'Vše' }, { id: 'potvrdit', label: 'K potvrzení' }],
  badge: async () => (await api.get('/dokumenty/pocet', { background: true })).navrh || null,
  async render(root, { sub, params, signal, header }) {
    if (sub === 'potvrdit') {
      if (params.id) await reviewView(root, { signal, header, id: params.id });
      else await confirmList(root, { signal, header });
      return;
    }
    if (params.id) await detailView(root, { signal, header, id: params.id });
    else await listView(root, { signal, header, params });
  },
});
