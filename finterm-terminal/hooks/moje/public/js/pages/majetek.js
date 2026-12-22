// Majetek: věci, hlídané termíny (záruka, pojištění, STK/revize, údržba), záznamy s náklady za rok a doklady.
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey, diffDays } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, kv, badge, button, menu, notice, empty, list, row, table, form, modal, ask, toast, fileDrop, stat, statRow, seg, searchField, deferred } from '../core/ui.js';
import { registerPage, href, go, refresh, routeExists } from '../core/router.js';

const KINDS = [['auto', 'Auto'], ['byt', 'Byt'], ['dum', 'Dům'], ['spotrebic', 'Spotřebič'], ['elektronika', 'Elektronika'], ['jine', 'Jiné']];
const KIND_LABEL = Object.fromEntries(KINDS);
const DOC_KINDS = [['uctenka', 'Účtenka'], ['zaruka', 'Záruční list'], ['faktura', 'Faktura'], ['smlouva', 'Smlouva'], ['pojistka', 'Pojistka'], ['doklad', 'Jiný doklad']];
const DOC_LABEL = Object.fromEntries([...DOC_KINDS, ['jine', 'Doklad'], ['datovka', 'Datová zpráva'], ['zdravotni', 'Zdravotní zpráva'], ['vypis', 'Výpis']]);
const CURRENCIES = ['CZK', 'EUR', 'USD'];

const sums = list => (list.length ? list.map(x => fmt.money(x.amount, x.currency)).join(' + ') : null);

function dueTone(day) {
  if (!day) return null;
  const d = diffDays(dayKey(), day);
  return d < 0 ? 'bad' : d <= 30 ? 'warn' : 'good';
}
function dueBadge(day, past = 'po termínu') {
  if (!day) return null;
  const d = diffDays(dayKey(), day);
  return badge(`${fmt.date(day)}${d < 0 ? ` · ${past}` : d <= 30 ? ` · ${fmt.rel(day)}` : ''}`, dueTone(day));
}

/* ---------- formuláře ---------- */

function assetForm(asset, onSaved) {
  let m;
  const f = form([
    { name: 'name', label: 'Název', required: true, maxLength: 200, placeholder: 'např. pračka, auto, byt v Ukázkově' },
    { name: 'kind', label: 'Druh', type: 'select', options: KINDS.map(([value, label]) => ({ value, label })), required: true },
    { name: 'bought', label: 'Koupeno', type: 'date' },
    { name: 'price', label: 'Cena', type: 'money', currencies: CURRENCIES },
    { name: 'vendor', label: 'Prodejce', maxLength: 200 },
    { name: 'serial', label: 'Výrobní číslo nebo VIN', maxLength: 120 },
    { type: 'section', label: 'Hlídané termíny', help: 'Připomínky v Termínech nesou jen druh věci (např. „Konec záruky (spotřebič)“), název zůstává tady.' },
    { name: 'warrantyTo', label: 'Záruka do', type: 'date', help: 'U nové věci koupené jako spotřebitel je to obvykle 24 měsíců od převzetí.' },
    { name: 'insuranceTo', label: 'Pojištění do', type: 'date' },
    { name: 'inspectionTo', label: 'STK nebo revize do', type: 'date', help: 'U auta platnost technické kontroly, u kotle nebo komína termín revize.' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 4000, full: true },
  ], asset ?? { kind: 'spotrebic', currency: 'CZK' }, {
    layout: 'grid', submit: asset ? 'Uložit změny' : 'Přidat věc', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const body = { ...v, currency: v.price === null ? null : v.currency };
      const saved = asset ? await api.put(`/majetek/${asset.id}`, { ...body, rev: asset.rev }) : await api.post('/majetek', body);
      m.close(true);
      onSaved?.(saved);
    },
  });
  m = modal(asset ? 'Upravit věc' : 'Nová věc', f, { size: 'wide' });
  return m;
}

function entryForm(asset, entry) {
  let m;
  const f = form([
    { name: 'date', label: 'Datum', type: 'date', required: true },
    { name: 'title', label: 'Co se dělalo', required: true, maxLength: 200, placeholder: 'např. servisní prohlídka, výměna filtru, oprava' },
    { name: 'cost', label: 'Náklad', type: 'money', currencies: CURRENCIES },
    ...(asset.kind === 'auto' ? [{ name: 'odometer', label: 'Stav tachometru', type: 'number', unit: 'km', min: 0, max: 10_000_000 }] : []),
    { name: 'next', label: 'Příště (servis, kontrola)', type: 'date', help: 'Připomínka přijde do Termínů; platí datum z nejnovějšího záznamu.' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 2000, full: true },
  ], entry ?? { date: dayKey(), currency: 'CZK' }, {
    layout: 'grid', submit: entry ? 'Uložit záznam' : 'Přidat záznam', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const body = { ...v, assetId: asset.id, currency: v.cost === null ? null : v.currency, ...(v.odometer !== undefined ? { odometer: v.odometer === null ? null : Math.round(v.odometer) } : {}) };
      if (entry) await api.put(`/majetek-zaznamy/${entry.id}`, { ...body, rev: entry.rev });
      else await api.post('/majetek-zaznamy', body);
      m.close(true);
      refresh();
    },
  });
  const remove = entry ? button('Smazat záznam', { kind: 'ghost', icon: 'trash', onclick: async () => {
    if (!(await ask('Smazat záznam?', 'Půjde 30 dní obnovit.', { ok: 'Smazat' }))) return;
    await api.del(`/majetek-zaznamy/${entry.id}`);
    m.close(true);
    toast('Záznam je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/majetek-zaznamy/${entry.id}/obnovit`); refresh(); } } });
    refresh();
  } }) : null;
  m = modal(entry ? 'Upravit záznam' : 'Nový záznam', [f, remove ? h('div.row', remove) : null], { size: 'wide' });
}

/* ---------- seznam ---------- */

function costsCard(prehled, signal) {
  const box = h('div');
  const draw = p => mount(box,
    p.years.length > 1 ? seg(p.years.slice(0, 6).map(y => ({ id: String(y), label: String(y) })), String(p.year), y => {
      mount(box, deferred(async s => { draw(await api.get('/majetek/prehled', { query: { rok: y }, signal: s })); return null; }, { signal }));
    }, { label: 'Rok', size: 'sm' }) : null,
    kv([['Náklady ze záznamů', sums(p.costs) ?? 'žádné'], ['Nákupy v roce', sums(p.purchases) ?? 'žádné']]),
    table([
      { key: 'name', label: 'Věc', primary: true },
      { key: 'kind', label: 'Druh', render: r => KIND_LABEL[r.kind] ?? r.kind },
      { key: 'costs', label: `Náklady ${p.year}`, num: true, render: r => sums(r.costs), value: r => r.costs[0]?.amount ?? 0 },
    ], p.byAsset, { href: r => href('majetek', r.assetId), empty: `V roce ${p.year} žádné náklady.`, caption: `Náklady za rok ${p.year}` }));
  draw(prehled);
  return card('Náklady za rok', { icon: 'vydaje' }, box);
}

async function renderList(root, { signal, header }) {
  const [assets, prehled, binned] = await Promise.all([api.get('/majetek', { signal }), api.get('/majetek/prehled', { signal }), trashCount(signal)]);
  const add = () => assetForm(null, saved => go(href('majetek', saved.id)));
  header.actions(
    binned + assets.reduce((n, x) => n + (x.removedFiles ?? []).length, 0) ? button('Koš', { kind: 'ghost', icon: 'trash', href: href('majetek', 'kos') }) : null,
    button('Přidat věc', { kind: 'primary', icon: 'plus', onclick: add }));
  const noTerms = prehled.moduly.terminy ? null : notice('Konec záruky, pojištění a technickou kontrolu připomene stránka Dnes. S modulem Úkoly přibudou v Termínech i s upozorněním do telefonu.', { title: 'Bez Úkolů:' });
  if (!assets.length) {
    mount(root, noTerms, card('Majetek', { icon: 'majetek' },
      empty('Zatím žádný majetek', 'Přidejte auto, byt nebo spotřebič. Aplikace pohlídá konec záruky, pojištění a technickou kontrolu a k věci uloží účtenky a záruční listy.', { label: 'Přidat věc', icon: 'plus', onclick: add })));
    return;
  }
  let query = '';
  const tbl = table([
    { key: 'name', label: 'Věc', primary: true },
    { key: 'kind', label: 'Druh', render: r => KIND_LABEL[r.kind] ?? r.kind },
    { key: 'bought', label: 'Koupeno', render: r => (r.bought ? fmt.date(r.bought) : null), value: r => r.bought ?? '' },
    { key: 'warrantyTo', label: 'Záruka do', render: r => dueBadge(r.warrantyTo, 'skončila'), value: r => r.warrantyTo ?? '' },
    { key: 'insuranceTo', label: 'Pojištění do', render: r => dueBadge(r.insuranceTo), value: r => r.insuranceTo ?? '' },
    { key: 'inspectionTo', label: 'STK / revize', render: r => dueBadge(r.inspectionTo), value: r => r.inspectionTo ?? '' },
  ], assets, { href: r => href('majetek', r.id), caption: 'Majetek', empty: 'Hledání nic nenašlo.' });
  mount(root, noTerms,
    statRow(
      stat('Věcí', assets.length),
      stat(`Náklady ${prehled.year}`, sums(prehled.costs), 'ze záznamů u věcí'),
      stat('Termíny do 90 dnů', prehled.upcoming.length, prehled.upcoming[0] ? `nejbližší ${fmt.rel(prehled.upcoming[0].date)}` : null, { tone: prehled.upcoming.some(u => u.days <= 14) ? 'warn' : null })),
    prehled.upcoming.length ? card('Blíží se', { icon: 'clock' }, list(prehled.upcoming, u => row({
      title: `${u.what}: ${u.name}`, sub: fmt.withRel(u.date), icon: 'clock', href: href('majetek', u.assetId), tone: u.days < 0 ? 'bad' : u.days <= 14 ? 'warn' : null,
    }), { label: 'Blížící se termíny' })) : null,
    card('Věci', { icon: 'majetek', meta: plural(assets.length, 'věc', 'věci', 'věcí'), flush: true },
      h('div.toolbar', searchField({ placeholder: 'Hledat věc', label: 'Hledat v majetku', onInput: t => { query = t.trim().toLowerCase(); tbl.update(assets.filter(a => !query || [a.name, a.vendor, a.serial].some(v => v?.toLowerCase().includes(query)))); } })),
      tbl),
    costsCard(prehled, signal));
}

/* ---------- detail ---------- */

function docsCard(asset, doklady, signal) {
  let kind = 'uctenka';
  const canDocs = doklady.moduly.dokumenty;
  const drop = fileDrop({
    comp: 'private', multiple: true, signal, accept: 'application/pdf,image/*', hint: 'PDF nebo fotka účtenky či záručního listu, nejvýš 40 MB',
    onUploaded: async files => {
      for (const f of files) await api.post(`/majetek/${asset.id}/nahrat`, { blobId: f.blobId, name: f.name, kind });
      toast(canDocs ? 'Doklad je uložený v Dokumentech a připojený k věci.' : 'Doklad je uložený u věci.', 'good');
      refresh();
    },
  });
  const pick = async () => {
    const all = await api.get('/majetek/dokumenty');
    const have = new Set(doklady.docs.map(d => d.id));
    let shown = all.items.filter(d => !have.has(d.id));
    const box = h('div');
    const draw = () => mount(box, list(shown.slice(0, 100), d => row({
      title: d.title, sub: [DOC_LABEL[d.kind] ?? null, d.date ? fmt.date(d.date) : null, d.issuer].filter(Boolean).join(' · '), icon: 'receipt',
      onclick: async () => { await api.post(`/majetek/${asset.id}/doklady`, { docId: d.id }); m.close(); toast('Doklad je připojený.', 'good'); refresh(); },
    }), { empty: 'V Dokumentech není nic dalšího k připojení.', label: 'Dokumenty' }));
    const m = modal('Připojit z Dokumentů', [searchField({ placeholder: 'Hledat dokument', label: 'Hledat dokument', onInput: t => { const q = t.trim().toLowerCase(); shown = all.items.filter(d => !have.has(d.id) && (!q || d.title.toLowerCase().includes(q))); draw(); } }), box], { size: 'wide' });
    draw();
  };
  const docLink = d => (routeExists('dokumenty') && !d.missing ? (routeExists('dokumenty', 'vse') ? href('dokumenty', 'vse', d.id) : href('dokumenty')) : null);
  return card('Doklady', { icon: 'receipt', actions: doklady.moduly.seznamDokumentu ? [button('Připojit z Dokumentů', { icon: 'link', onclick: pick })] : null },
    list([...doklady.docs.map(d => ({ d })), ...doklady.files.map(f => ({ f }))], ({ d, f }) => (d
      ? row({ title: d.title ?? 'Dokument už neexistuje', sub: [DOC_LABEL[d.kind] ?? null, d.date ? fmt.date(d.date) : null].filter(Boolean).join(' · ') || null, icon: 'receipt', href: docLink(d),
        end: button('Odpojit', { size: 'sm', kind: 'ghost', onclick: async () => { await api.del(`/majetek/${asset.id}/doklady/${d.id}`); toast(d.missing ? 'Odkaz na doklad je odebraný.' : 'Doklad je od věci odpojený. V Dokumentech zůstal.', 'info'); refresh(); } }) })
      : row({ title: f.name, sub: `${DOC_LABEL[f.kind] ?? 'Doklad'} · ${fmt.bytes(f.size)} · uloženo u věci`, icon: 'receipt',
        end: h('div.row',
          button('Stáhnout', { size: 'sm', icon: 'download', onclick: () => api.download(`/blobs/${f.blobId}`, { name: f.name }) }),
          button('Odebrat', { size: 'sm', kind: 'ghost', onclick: async () => {
            if (!(await ask('Odebrat doklad od věci?', 'Soubor bude 30 dní v koši Majetku, pak se smaže natrvalo.', { ok: 'Odebrat' }))) return;
            await api.del(`/majetek/${asset.id}/soubory/${f.blobId}`);
            toast('Doklad je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/majetek/${asset.id}/soubory/${f.blobId}/vratit`); refresh(); } } });
            refresh();
          } })) })),
    { empty: 'K věci zatím není žádný doklad.', label: 'Doklady k věci' }),
    h('div.col', h('span.field-l', 'Druh nahrávaného dokladu'), seg(DOC_KINDS.map(([id, label]) => ({ id, label })), kind, v => { kind = v; }, { label: 'Druh dokladu', size: 'sm' })),
    drop,
    canDocs ? null : h('p.help', 'Doklad se uloží přímo k věci. S modulem Dokumenty se navíc přečte a půjde v něm hledat.'));
}

async function renderDetail(root, id, { signal, header }) {
  const [asset, entries, doklady, prehled] = await Promise.all([
    api.get(`/majetek/${encodeURIComponent(id)}`, { signal }), api.get('/majetek-zaznamy', { signal, query: { vec: id } }), api.get(`/majetek/${encodeURIComponent(id)}/doklady`, { signal }).catch(() => null), api.get('/majetek/prehled', { signal }),
  ]);
  if (signal.aborted) return;
  const back = button('Všechny věci', { kind: 'link', icon: 'left', href: href('majetek') });
  header.title(asset.name);
  header.sub(KIND_LABEL[asset.kind] ?? null);
  if (asset.deletedAt) {
    mount(root, back, notice('Věc je v koši. Po 30 dnech se smaže natrvalo.', { tone: 'warn', action: button('Obnovit', { onclick: async () => { await api.post(`/majetek/${asset.id}/obnovit`); refresh(); } }) }));
    return;
  }
  header.actions(button('Upravit', { icon: 'edit', onclick: () => assetForm(asset, () => refresh()) }), menu([
    { label: 'Přesunout do koše', icon: 'trash', danger: true, onclick: async () => {
      if (!(await ask('Přesunout věc do koše?', 'Půjde 30 dní obnovit. Připomínky v Termínech se odeberou.', { ok: 'Přesunout' }))) return;
      await api.del(`/majetek/${asset.id}`);
      toast('Věc je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/majetek/${asset.id}/obnovit`); go(href('majetek', asset.id)); } } });
      go(href('majetek'));
    } },
  ], { label: 'Další akce s věcí' }));

  const car = asset.kind === 'auto';
  const next = entries.find(e => e.next);
  const watched = [
    ['Záruka do', asset.warrantyTo, 'skončila'],
    ['Pojištění do', asset.insuranceTo, 'po termínu'],
    [car ? 'STK platí do' : 'Revize do', asset.inspectionTo, 'po termínu'],
    ['Plánovaná údržba', next?.next ?? null, 'po termínu'],
  ];
  const byYear = new Map();
  for (const e of entries) if (typeof e.cost === 'number') {
    const y = e.date.slice(0, 4), c = e.currency || 'CZK';
    const k = `${y}|${c}`;
    byYear.set(k, Math.round(((byYear.get(k) ?? 0) + e.cost) * 100) / 100);
  }
  const yearRows = [...new Set(entries.map(e => e.date.slice(0, 4)))].sort().reverse()
    .map(y => [y, sums([...byYear].filter(([k]) => k.startsWith(`${y}|`)).map(([k, amount]) => ({ currency: k.split('|')[1], amount })))]).filter(([, v]) => v);

  mount(root, back,
    h('div.grid.g2',
      h('div.col',
        card('Údaje', { icon: 'majetek' }, kv([
          ['Druh', KIND_LABEL[asset.kind]],
          ['Koupeno', asset.bought ? fmt.date(asset.bought) : null],
          ['Cena', asset.price !== null && asset.price !== undefined ? fmt.money(asset.price, asset.currency ?? 'CZK') : null],
          ['Prodejce', asset.vendor],
          [car ? 'VIN' : 'Výrobní číslo', asset.serial],
          ['Poznámka', asset.note],
        ])),
        card('Hlídané termíny', { icon: 'clock' },
          list(watched, ([label, day, past]) => row({ title: label, sub: day ? null : 'nezadáno', meta: day ? dueBadge(day, past) : null, icon: 'clock' }), { label: 'Hlídané termíny' }),
          h('p.help', prehled.moduly.terminy ? 'Připomínky jsou v Termínech jen s druhem věci, bez jejího názvu.' : 'Připomínky ukáže stránka Dnes. S modulem Úkoly přibudou v Termínech i s upozorněním do telefonu.')),
        doklady ? docsCard(asset, doklady, signal) : null),
      h('div.col',
        card('Záznamy', { icon: 'note', meta: 'servis, opravy, náklady', actions: [button('Přidat záznam', { kind: 'primary', icon: 'plus', onclick: () => entryForm(asset) })] },
          table([
            { key: 'date', label: 'Datum', render: e => fmt.date(e.date), value: e => e.date },
            { key: 'title', label: 'Co', primary: true },
            { key: 'cost', label: 'Náklad', num: true, render: e => (typeof e.cost === 'number' ? fmt.money(e.cost, e.currency ?? 'CZK') : null) },
            ...(car ? [{ key: 'odometer', label: 'Tachometr', num: true, render: e => (e.odometer === null || e.odometer === undefined ? null : `${fmt.num(e.odometer, 0)} km`) }] : []),
            { key: 'next', label: 'Příště', render: e => (e.next ? fmt.date(e.next) : null), value: e => e.next ?? '', hideOnCard: !car },
          ], entries, { sort: { key: 'date', dir: 'desc' }, onRow: e => entryForm(asset, e), caption: 'Záznamy k věci', limit: 20, empty: empty('Zatím žádné záznamy', 'Zapište servis, opravu nebo jiný náklad. Součet za rok uvidíte níž.', { label: 'Přidat záznam', icon: 'plus', onclick: () => entryForm(asset) }) })),
        card('Náklady po letech', { icon: 'vydaje' },
          yearRows.length ? kv(yearRows) : h('p.muted', 'Bez nákladů – u záznamů zatím není částka.')))));
}

/* ---------- koš ---------- */

/** Počet položek v koši (věci, záznamy, odebrané soubory) pro odkaz na seznamu. */
async function trashCount(signal) {
  const [a, e] = await Promise.all([api.get('/majetek', { signal, query: { smazane: 1 } }), api.get('/majetek-zaznamy', { signal, query: { smazane: 1 } })]);
  return a.length + e.length;
}

async function renderTrash(root, { signal, header }) {
  const [gone, goneEntries, assets] = await Promise.all([
    api.get('/majetek', { signal, query: { smazane: 1 } }), api.get('/majetek-zaznamy', { signal, query: { smazane: 1 } }), api.get('/majetek', { signal }),
  ]);
  if (signal.aborted) return;
  header.title('Koš – Majetek');
  const names = new Map([...assets, ...gone].map(a => [a.id, a.name]));
  const files = assets.flatMap(a => (a.removedFiles ?? []).map(f => ({ ...f, asset: a })));
  const forever = (title, text, run) => button('Smazat natrvalo', { size: 'sm', kind: 'danger', onclick: async () => {
    if (!(await ask(title, text, { ok: 'Smazat natrvalo', danger: true }))) return;
    await run();
    refresh();
  } });
  const restored = msg => { toast(msg, 'good'); refresh(); };
  mount(root, button('Všechny věci', { kind: 'link', icon: 'left', href: href('majetek') }),
    notice('Smazané věci, záznamy a odebrané doklady tu zůstávají 30 dní, pak se smažou natrvalo. Smazání natrvalo hned chce potvrzení heslem.', { icon: 'trash' }),
    card('Věci', { icon: 'majetek', meta: plural(gone.length, 'věc', 'věci', 'věcí') },
      list(gone, a => row({
        title: a.name, sub: `${KIND_LABEL[a.kind] ?? a.kind} · smazáno ${fmt.date(a.deletedAt)}`, icon: 'majetek', href: href('majetek', a.id),
        end: h('div.row',
          button('Obnovit', { size: 'sm', onclick: async () => { await api.post(`/majetek/${a.id}/obnovit`); restored('Věc je zpět v majetku.'); } }),
          forever('Smazat věc natrvalo?', 'Věc i soubory uložené přímo u ní se smažou a nepůjdou obnovit. Doklady v Dokumentech zůstanou.', () => api.del(`/majetek/${a.id}/natrvalo`))),
      }), { empty: 'Žádná smazaná věc.', label: 'Smazané věci' })),
    card('Záznamy', { icon: 'note', meta: plural(goneEntries.length, 'záznam', 'záznamy', 'záznamů') },
      list(goneEntries, e => row({
        title: e.title, sub: [fmt.date(e.date), names.get(e.assetId) ?? null, typeof e.cost === 'number' ? fmt.money(e.cost, e.currency ?? 'CZK') : null, `smazáno ${fmt.date(e.deletedAt)}`].filter(Boolean).join(' · '), icon: 'note',
        end: h('div.row',
          button('Obnovit', { size: 'sm', onclick: async () => { await api.post(`/majetek-zaznamy/${e.id}/obnovit`); restored('Záznam je zpět u věci.'); } }),
          forever('Smazat záznam natrvalo?', 'Záznam nepůjde obnovit.', () => api.del(`/majetek-zaznamy/${e.id}/natrvalo`))),
      }), { empty: 'Žádný smazaný záznam.', label: 'Smazané záznamy' })),
    card('Odebrané doklady', { icon: 'receipt', meta: plural(files.length, 'soubor', 'soubory', 'souborů') },
      list(files, f => row({
        title: f.name, sub: `${f.asset.name} · ${DOC_LABEL[f.kind] ?? 'Doklad'} · ${fmt.bytes(f.size)} · odebráno ${fmt.date(f.removedAt)}`, icon: 'receipt',
        end: h('div.row',
          button('Vrátit', { size: 'sm', onclick: async () => { await api.post(`/majetek/${f.asset.id}/soubory/${f.blobId}/vratit`); restored('Doklad je zpět u věci.'); } }),
          forever('Smazat doklad natrvalo?', 'Soubor se smaže a nepůjde obnovit.', () => api.del(`/majetek/${f.asset.id}/soubory/${f.blobId}/natrvalo`))),
      }), { empty: 'Žádný odebraný doklad.', label: 'Odebrané doklady' })));
}

registerPage({
  id: 'majetek', label: 'Majetek', icon: 'majetek', group: 'domacnost', comp: 'private',
  // #/majetek/<id> = detail věci, #/majetek/kos = koš (stránka nemá záložky; id věci je 32 znaků hex, „kos“ s ním nekoliduje)
  async render(root, ctx) {
    if (ctx.sub === 'kos') return renderTrash(root, ctx);
    if (ctx.sub && /^[A-Za-z0-9_-]{1,120}$/.test(ctx.sub)) return renderDetail(root, ctx.sub, ctx);
    return renderList(root, ctx);
  },
});
