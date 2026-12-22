// Datová schránka: archiv ručně nahraných souborů ZFO. Aplikace se do schránky nikdy nepřihlašuje (přihlášení = doručení).
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey, diffDays } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, kv, badge, button, menu, notice, empty, list, row, table, form, modal, ask, toast, fileDrop, errorText, searchField, chips } from '../core/ui.js';
import { registerPage, href, go, refresh, routeExists } from '../core/router.js';

const KIND = { zprava: 'Zpráva', dorucenka: 'Doručenka' };
const DIR = { prijata: 'přijatá', odeslana: 'odeslaná' };
const HOW = { prihlasenim: 'přihlášením do schránky', fikci: 'fikcí (uplynutím 10 dnů od dodání)' };
const ROLE = { main: 'hlavní dokument', enclosure: 'příloha', signature: 'podpis', meta: 'metadata' };
const STATUS = { 1: 'podaná', 2: 'opatřená razítkem', 3: 's nebezpečným obsahem', 4: 'dodaná', 5: 'doručená fikcí', 6: 'doručená přihlášením', 7: 'přečtená', 8: 'nedoručitelná', 9: 'smazaná', 10: 'v datovém trezoru' };
const MSG_TYPE = { V: 'veřejná', K: 'poštovní (komerční)' };
const DEADLINE_NOTE = 'Rozhoduje poučení v dokumentu.';
const NO_LOGIN = 'Aplikace se do datové schránky nikdy nepřihlašuje a přihlašovací údaje od vás nechce: přihlášení má účinky doručení. Zprávy si stáhněte z portálu jako soubor ZFO a nahrajte je sem.';

const subjectOf = r => r.subject ?? `Zpráva č. ${r.dmId}`;
const whenOf = r => r.accepted ?? r.delivered ?? r.uploadedAt;
const counterpart = r => (r.dir === 'odeslana' ? r.recipient : r.sender);
const kindOf = f => ((f.format ?? 'zfo') === 'xml' ? 'XML' : 'ZFO');

function deadlineBadge(r) {
  if (!r.deadline) return r.type === 'zprava' && r.dir === 'prijata' && !r.deadlineType ? badge('zvolte lhůtu', 'info') : null;
  // dnešek v Europe/Prague, ne v UTC: po půlnoci je včerejší lhůta už uplynulá
  const days = diffDays(dayKey(), r.deadline);
  return badge(`do ${fmt.withRel(r.deadline)}`, days < 0 ? 'bad' : days <= 5 ? 'warn' : 'neutral');
}

function moduleNotices(moduly) {
  return [
    moduly.dokumenty ? null : notice('Přílohy zůstávají v uloženém souboru ZFO a stáhnete je tady. S modulem Dokumenty se navíc uloží mezi dokumenty a půjde v nich hledat (s AI počítačem i v textu PDF).', { title: 'Bez Dokumentů:' }),
    moduly.terminy ? null : notice('Lhůty a přerazítkování připomene stránka Dnes. S modulem Úkoly přibudou v Termínech i s upozorněním do telefonu.', { title: 'Bez Úkolů:' }),
  ];
}

/* ---------- nahrání ---------- */

function resultRow(r, moduly) {
  if (!r.ok) {
    const save = r.code === 'FORMULAR' && moduly.dokumenty && r.blobId
      ? button('Uložit jako dokument', { size: 'sm', onclick: async () => { await api.post('/datovka/jako-dokument', { blobId: r.blobId, name: r.name }); toast('Soubor je uložený v Dokumentech.', 'good'); } })
      : null;
    return row({ title: r.name, sub: r.message, icon: 'alert', tone: 'bad', end: save });
  }
  const what = { new: 'Uloženo', version: 'Nová verze stejné zprávy', duplicate: 'Už je v archivu' }[r.status];
  return row({ title: r.subject ?? r.name, sub: `${what} · ${KIND[r.type]}${r.dir ? ` ${DIR[r.dir]}` : ''}${r.sender ? ` · ${r.sender}` : ''}`, icon: r.status === 'duplicate' ? 'info' : 'check', tone: r.status === 'new' ? 'good' : null, href: href('datovka', 'zpravy', r.id) });
}

/** Výběr souborů, nahrání po deseti a výsledek u každého souboru. */
function uploader(moduly, { signal, onDone, showArchive = false } = {}) {
  const results = h('div.dv-results', { 'aria-live': 'polite' });
  const drop = fileDrop({
    multiple: true, comp: 'private', camera: false, voice: false, signal,
    label: 'Přetáhněte sem soubory ZFO', hint: 'Zprávy i doručenky, víc najednou, každý soubor nejvýš 40 MB.',
    onUploaded: async uploaded => {
      mount(results, h('p.muted', 'Čtu soubory…'));
      const all = [];
      try {
        for (let i = 0; i < uploaded.length; i += 10) {
          const part = uploaded.slice(i, i + 10);
          const { results: got } = await api.post('/datovka/nahrat', { files: part.map(f => ({ blobId: f.blobId, name: f.name })) }, { signal, timeout: 180_000 });
          all.push(...got.map((g, k) => ({ ...g, blobId: part[k].blobId })));
        }
      } catch (e) {
        if (isQuiet(e)) return;
        mount(results, notice(errorText(e), { tone: 'bad' }));
        return;
      }
      const saved = all.filter(r => r.ok && r.status !== 'duplicate').length;
      mount(results, h('p', { role: 'status' }, saved ? `Uloženo: ${plural(saved, 'zpráva', 'zprávy', 'zpráv')}.` : 'Nic nového se neuložilo.'), list(all, r => resultRow(r, moduly), { label: 'Výsledek nahrání' }),
        showArchive && all.some(r => r.ok) ? h('div.row', button('Zobrazit archiv', { kind: 'primary', icon: 'box', onclick: () => refresh() })) : null);
      onDone?.(all);
    },
  });
  return h('div.col', drop, results);
}

function openUpload(moduly) {
  let changed = false;
  const m = modal('Nahrát datové zprávy', [h('p.help', 'Na portálu otevřete zprávu a zvolte Detail zprávy → STÁHNOUT ZPRÁVU (ZFO). Doručenka: Doručenka → VÍCE → Uložit doručenku.'), uploader(moduly, { onDone: () => { changed = true; } })], {
    size: 'wide', actions: [button('Hotovo', { kind: 'primary', onclick: () => m.close() })], onClose: () => { if (changed) refresh(); },
  });
}

/* ---------- seznam ---------- */

async function renderList(root, { signal, header }) {
  const [stav, items] = await Promise.all([api.get('/datovka/stav', { signal }), api.get('/datovka', { signal })]);
  header.actions(button('Nahrát ZFO', { kind: 'primary', icon: 'upload', onclick: () => openUpload(stav.moduly) }));
  const intro = notice(NO_LOGIN, { icon: 'shield', action: button('Proč a jak', { kind: 'link', href: href('datovka', 'jak') }) });
  if (!items.length) {
    const none = empty('Zatím žádné datové zprávy', 'Na portálu datovka.gov.cz otevřete zprávu a zvolte STÁHNOUT ZPRÁVU (ZFO). Soubor nahrajte sem – zprávy i doručenky, víc najednou.');
    mount(root, intro, ...moduleNotices(stav.moduly),
      card('Archiv datových zpráv', { icon: 'box' }, none,
        // po prvním uložení už „Zatím žádné…“ neplatí; výsledek nahrání a tlačítko „Zobrazit archiv“ zůstanou
        uploader(stav.moduly, { signal, showArchive: true, onDone: all => { if (all.some(r => r.ok)) none.remove(); } })));
    return;
  }
  let filter = ['vse'], query = '';
  const tbl = table([
    { key: 'subject', label: 'Předmět', primary: true, render: r => subjectOf(r), value: r => subjectOf(r) },
    { key: 'who', label: 'Odesílatel / příjemce', render: r => counterpart(r), value: r => counterpart(r) ?? '' },
    { key: 'when', label: 'Doručeno', render: r => fmt.date(whenOf(r)), value: r => whenOf(r) },
    { key: 'deadline', label: 'Lhůta', render: deadlineBadge, value: r => r.deadline ?? '' },
    { key: 'kind', label: 'Druh', render: r => badge(r.type === 'dorucenka' ? 'doručenka' : DIR[r.dir] ?? 'zpráva', r.type === 'dorucenka' ? 'info' : 'neutral'), sort: false },
  ], items, { sort: { key: 'when', dir: 'desc' }, href: r => href('datovka', 'zpravy', r.id), limit: 50, caption: 'Datové zprávy', empty: 'Filtru nic neodpovídá.', rowClass: r => (r.integrity === 'zmena' ? 'is-warn' : null) });
  const apply = () => {
    const q = query.toLowerCase();
    tbl.update(items.filter(r => {
      const f = filter[0] ?? 'vse';
      if (f === 'prijate' && !(r.type === 'zprava' && r.dir === 'prijata')) return false;
      if (f === 'odeslane' && r.dir !== 'odeslana') return false;
      if (f === 'dorucenky' && r.type !== 'dorucenka') return false;
      if (f === 'lhuty' && !r.deadline) return false;
      return !q || [r.subject, r.sender, r.recipient, r.dmId, r.ref?.senderRef].some(v => v && v.toLowerCase().includes(q));
    }));
  };
  const count = pred => items.filter(pred).length;
  mount(root, intro, ...moduleNotices(stav.moduly),
    card('Archiv datových zpráv', { icon: 'box', meta: plural(items.length, 'soubor', 'soubory', 'souborů'), flush: true },
      h('div.toolbar',
        chips([{ id: 'vse', label: 'Vše' }, { id: 'prijate', label: 'Přijaté', count: count(r => r.type === 'zprava' && r.dir === 'prijata') }, { id: 'odeslane', label: 'Odeslané', count: count(r => r.dir === 'odeslana') }, { id: 'dorucenky', label: 'Doručenky', count: count(r => r.type === 'dorucenka') }, { id: 'lhuty', label: 'S lhůtou', count: count(r => r.deadline) }],
          filter, ids => { filter = ids; apply(); }, { multiple: false, label: 'Zobrazit' }),
        searchField({ placeholder: 'Hledat předmět, úřad, číslo jednací', label: 'Hledat ve zprávách', onInput: t => { query = t.trim(); apply(); } })),
      tbl));
}

/* ---------- detail ---------- */

function partyLine(name, box) {
  if (!name && !box) return null;
  return `${name ?? 'bez jména'}${box ? ` (schránka ${box})` : ''}`;
}

function deadlineCard(rec, lhuty, moduly) {
  const body = h('div.col');
  const show = () => {
    const p = lhuty.presets.find(x => x.id === rec.deadlineType);
    if (rec.deadlineType === 'zadna') {
      mount(body, h('p', 'U této zprávy jste zvolili, že žádnou lhůtu nehlídá.'), h('div.row', button('Změnit', { icon: 'edit', onclick: edit })));
      return;
    }
    mount(body,
      h('p.dv-deadline', h('strong', `do ${fmt.date(rec.deadline)}`), fmt.rel(rec.deadline) === fmt.date(rec.deadline) ? null : ` (${fmt.rel(rec.deadline)})`),
      p ? h('p', p.label, p.law ? h('span.muted', ` · ${p.law}`) : null) : null,
      rec.deadlineBase ? h('p.help', `Počítáno od ${fmt.date(rec.deadlineBase)}; den doručení se nepočítá, konec připadající na víkend nebo svátek se posouvá na další pracovní den.`) : null,
      notice(DEADLINE_NOTE, { tone: 'warn' }),
      h('div.row', button('Změnit', { icon: 'edit', onclick: edit }), button('Zrušit volbu', { kind: 'ghost', onclick: async () => { await api.del(`/datovka/${rec.id}/lhuta`); refresh(); } })));
  };
  const edit = () => {
    const opts = lhuty.presets.map(p => ({ value: p.id, label: p.date ? `${p.label} – do ${fmt.date(p.date)}` : p.label }));
    const f = form([
      { name: 'preset', label: 'Druh dokumentu podle poučení', type: 'select', options: opts, required: true, placeholder: 'Vyberte…' },
      { name: 'date', label: 'Konec lhůty podle poučení', type: 'date', required: true, when: v => v.preset === 'vlastni' },
    ], { preset: rec.deadlineType ?? '', date: rec.deadlineType === 'vlastni' ? rec.deadline : null }, {
      submit: 'Uložit lhůtu', cancel: rec.deadlineType ? 'Zrušit' : null, onCancel: rec.deadlineType ? show : null,
      onSubmit: async v => { await api.post(`/datovka/${rec.id}/lhuta`, { preset: v.preset, date: v.date ?? null, rev: rec.rev }); refresh(); },
    });
    mount(body,
      h('p', 'Aplikace lhůtu nikdy neodhaduje. Podle poučení na konci dokumentu vyberte, o jaký dokument jde; konec lhůty se spočítá od doručení.'),
      notice(DEADLINE_NOTE, { tone: 'warn' }), f);
  };
  if (rec.deadlineType) show(); else edit();
  return card('Lhůta', { icon: 'clock', id: 'dv-lhuta' }, body,
    moduly.terminy ? h('p.help', 'Připomínka lhůty je v Termínech jen s větou „Lhůta u datové zprávy“, bez předmětu a odesílatele.') : h('p.help', 'Připomínku lhůty ukáže stránka Dnes. S modulem Úkoly přibude i v Termínech s upozorněním do telefonu.'));
}

function filesCard(rec, moduly) {
  const docsLink = id => (routeExists('dokumenty') ? button('V Dokumentech', { size: 'sm', kind: 'ghost', icon: 'dokumenty', href: routeExists('dokumenty', 'vse') ? href('dokumenty', 'vse', id) : href('dokumenty') }) : null);
  const isZfo = f => /\.zfo$/i.test(f.name) || f.mime === 'application/vnd.software602.filler.form-xml-zip';
  const missing = rec.files.filter(f => !f.docId && f.size && f.role !== 'signature' && f.role !== 'meta').length;
  const actions = moduly.dokumenty && missing ? [button('Uložit do Dokumentů', { icon: 'dokumenty', onclick: async () => { await api.post(`/datovka/${rec.id}/dokumenty`); toast('Přílohy jsou v Dokumentech.', 'good'); refresh(); } })] : null;
  return card('Přílohy', { icon: 'dokumenty', meta: plural(rec.files.length, 'soubor', 'soubory', 'souborů'), actions },
    list(rec.files, (f, n) => row({
      title: f.name, sub: [ROLE[f.role] ?? null, fmt.bytes(f.size), f.docId ? 'uloženo v Dokumentech' : null].filter(Boolean).join(' · '), icon: 'receipt',
      end: h('div.row',
        button('Stáhnout', { size: 'sm', icon: 'download', onclick: () => api.download(`/datovka/${rec.id}/prilohy/${n}`, { name: f.name }) }),
        f.docId ? docsLink(f.docId) : null,
        isZfo(f) ? button('Načíst jako zprávu', { size: 'sm', onclick: async () => {
          const r = await api.post(`/datovka/${rec.id}/prilohy/${n}/nacist`);
          if (!r.ok) { toast(r.message, 'bad'); return; }
          toast(r.status === 'duplicate' ? 'Tato zpráva už v archivu je.' : 'Zpráva z přílohy je uložená.', 'good');
          go(href('datovka', 'zpravy', r.id));
        } }) : null),
    }), { empty: rec.type === 'dorucenka' ? 'Doručenka přílohy nemá.' : 'Zpráva nemá přílohy.', label: 'Přílohy zprávy' }),
    moduly.dokumenty || !rec.files.length ? null : h('p.help', 'Přílohy jsou uložené v souboru ZFO. S modulem Dokumenty se uloží i mezi dokumenty a půjde v nich hledat.'));
}

function fileCard(rec) {
  const integrity = rec.integrity === 'zmena'
    ? notice('Uložený soubor se od nahrání změnil nebo je poškozený. Stáhněte zprávu z portálu znovu a nahrajte ji.', { tone: 'bad' })
    : notice(`Soubor je od nahrání beze změny${rec.checkedAt ? ` (kontrola ${fmt.dateTime(rec.checkedAt)})` : ''}.`, { tone: 'good' });
  const seal = {
    sedi: 'obsah souboru pečeti odpovídá; kdo pečeť vydal, aplikace neposuzuje',
    nesedi: null, zadna: 'soubor pečeť nemá', nejde: 'pečeť se nepodařilo posoudit',
  }[rec.seal];
  return card(`Soubor ${kindOf(rec)}`, { icon: 'shield', actions: [button(`Stáhnout ${kindOf(rec)}`, { icon: 'download', onclick: () => api.download(`/datovka/${rec.id}/soubor`) })] },
    integrity,
    rec.seal === 'nesedi' ? notice('Obsah souboru neodpovídá pečeti, kterou nese. Soubor mohl být po stažení změněn. Stáhněte zprávu z portálu znovu.', { tone: 'warn' }) : null,
    kv([
      ['Nahráno', fmt.dateTime(rec.uploadedAt)],
      ['Velikost', fmt.bytes(rec.size)],
      ['Pečeť', seal],
      ['Číslo zprávy', rec.dmId],
    ]),
    rec.restampAt ? h('p', `Časové razítko v souboru platí zhruba do ${fmt.withRel(rec.restampAt, ', ')}. Před tím soubor na portálu datovka.gov.cz zdarma přerazítkujte a novou verzi nahrajte sem – přiřadí se k této zprávě.`) : null,
    rec.restampAt ? h('p.help', 'Pozor: přihlášením na portál se doručí i všechny zprávy, které ve schránce čekají.') : null,
    rec.versions.length ? h('div',
      h('h3', 'Další soubory téže zprávy'),
      h('p.help', 'Hlavní je soubor s pečetí, u více takových ten s nejnovější pečetí (po přerazítkování). Ostatní nahrané soubory zůstávají tady.'),
      list(rec.versions, (v, k) => row({ title: `Verze ${k + 1} (${kindOf(v)}${v.seal === 'nesedi' ? ', obsah neodpovídá pečeti' : (v.format ?? 'zfo') === 'xml' ? ', bez pečeti' : ''})`, sub: `nahráno ${fmt.dateTime(v.uploadedAt)} · ${fmt.bytes(v.size)}`, end: button('Stáhnout', { size: 'sm', icon: 'download', onclick: () => api.download(`/datovka/${rec.id}/soubor`, { query: { verze: k } }) }) }), { label: 'Další soubory zprávy' })) : null,
    h('div.row', button('Zkontrolovat soubor', { icon: 'refresh', onclick: async () => { const r = await api.post(`/datovka/${rec.id}/kontrola`); toast(r.integrity === 'ok' ? 'Soubor je od nahrání beze změny.' : 'Soubor se změnil nebo je poškozený.', r.integrity === 'ok' ? 'good' : 'bad'); refresh(); } })));
}

async function renderDetail(root, { params, signal, header }) {
  const id = params.id;
  const [rec, stav, lhuty, all] = await Promise.all([
    api.get(`/datovka/${encodeURIComponent(id)}`, { signal }), api.get('/datovka/stav', { signal }), api.get(`/datovka/${encodeURIComponent(id)}/lhuty`, { signal }).catch(() => null), api.get('/datovka', { signal }),
  ]);
  if (signal.aborted) return;
  header.title(subjectOf(rec));
  header.sub(`${KIND[rec.type]}${rec.dir ? ` ${DIR[rec.dir]}` : ''} · ${fmt.date(whenOf(rec))}`);
  const back = button('Všechny zprávy', { kind: 'link', icon: 'left', href: href('datovka') });
  if (rec.deletedAt) {
    mount(root, back, notice('Zpráva je v koši. Po 30 dnech se smaže natrvalo.', { tone: 'warn', action: button('Obnovit', { onclick: async () => { await api.post(`/datovka/${rec.id}/obnovit`); refresh(); } }) }));
    return;
  }
  header.actions(menu([
    { label: `Stáhnout ${kindOf(rec)}`, icon: 'download', onclick: () => api.download(`/datovka/${rec.id}/soubor`) },
    null,
    { label: 'Přesunout do koše', icon: 'trash', danger: true, onclick: async () => {
      if (!(await ask('Přesunout zprávu do koše?', 'Půjde 30 dní obnovit. Přílohy uložené v Dokumentech zůstanou.', { ok: 'Přesunout' }))) return;
      await api.del(`/datovka/${rec.id}`);
      toast('Zpráva je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/datovka/${rec.id}/obnovit`); go(href('datovka', 'zpravy', rec.id)); } } });
      go(href('datovka'));
    } },
  ], { label: 'Další akce se zprávou' }));

  const twin = all.find(r => r.dmId === rec.dmId && r.id !== rec.id);
  const parent = rec.source?.type === 'priloha' ? all.find(r => r.id === rec.source.ref) : null;
  const eventsList = rec.events.length ? h('div', h('h3', 'Události'), list(rec.events, e => row({ title: e.text ?? e.code ?? 'událost', sub: e.at ? fmt.dateTime(e.at) : null, icon: 'clock' }), { label: 'Události doručenky' })) : null;
  const note = form([{ name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, maxLength: 4000, placeholder: 'Např. odvolání podáno 10. 1.' }], { note: rec.note }, {
    submit: 'Uložit poznámku', success: 'Poznámka je uložená.',
    onSubmit: async v => { await api.put(`/datovka/${rec.id}`, { note: v.note, rev: rec.rev }); refresh(); },
  });

  mount(root, back,
    h('div.grid.g2',
      h('div.col',
        card(KIND[rec.type], { icon: 'box' },
          kv([
            ['Odesílatel', partyLine(rec.sender, rec.senderBox)],
            ['Adresa odesílatele', rec.senderAddress],
            ['Příjemce', partyLine(rec.recipient, rec.recipientBox)],
            rec.toHands ? ['K rukám', rec.toHands] : null,
            ['Dodáno do schránky', rec.delivered ? fmt.dateTime(rec.delivered) : null],
            ['Doručeno', rec.accepted ? `${fmt.dateTime(rec.accepted)}${rec.how ? `, ${HOW[rec.how]}` : ''}` : null],
            rec.status ? ['Stav ve schránce', STATUS[rec.status] ?? String(rec.status)] : null,
            ['Číslo jednací odesílatele', rec.ref?.senderRef],
            ['Spisová značka odesílatele', rec.ref?.senderIdent],
            rec.ref?.recipientRef ? ['Naše číslo jednací', rec.ref.recipientRef] : null,
            rec.ref?.recipientIdent ? ['Naše spisová značka', rec.ref.recipientIdent] : null,
            rec.legal ? ['Zmocnění', rec.legal] : null,
            rec.personal !== null ? ['Do vlastních rukou', rec.personal ? 'ano' : 'ne'] : null,
            rec.msgType ? ['Druh zprávy', MSG_TYPE[rec.msgType] ?? rec.msgType] : null,
          ]),
          eventsList,
          twin ? h('p', button(twin.type === 'dorucenka' ? 'Doručenka k této zprávě' : 'Zpráva k této doručence', { kind: 'link', icon: 'link', href: href('datovka', 'zpravy', twin.id) })) : null,
          parent ? h('p', button(`Načteno z přílohy zprávy „${subjectOf(parent)}“`, { kind: 'link', icon: 'link', href: href('datovka', 'zpravy', parent.id) })) : null),
        rec.type === 'zprava' && lhuty ? deadlineCard(rec, lhuty, stav.moduly) : null),
      h('div.col',
        filesCard(rec, stav.moduly),
        fileCard(rec),
        card('Poznámka', { icon: 'note' }, note))));
}

/* ---------- koš a nápověda ---------- */

async function renderTrash(root, { signal }) {
  const items = await api.get('/datovka', { signal, query: { smazane: 1 } });
  mount(root, card('Koš', { icon: 'trash', meta: 'zprávy se po 30 dnech smažou natrvalo' },
    list(items, r => row({
      title: subjectOf(r), sub: `smazáno ${fmt.date(r.deletedAt)} · ${counterpart(r) ?? ''}`, icon: 'box',
      end: h('div.row',
        button('Obnovit', { size: 'sm', onclick: async () => { await api.post(`/datovka/${r.id}/obnovit`); toast('Zpráva je zpět v archivu.', 'good'); refresh(); } }),
        button('Smazat natrvalo', { size: 'sm', kind: 'danger', onclick: async () => {
          if (!(await ask('Smazat zprávu natrvalo?', 'Soubor ZFO se smaže a nepůjde obnovit. Přílohy v Dokumentech zůstanou.', { ok: 'Smazat natrvalo', danger: true }))) return;
          await api.del(`/datovka/${r.id}/natrvalo`);
          refresh();
        } })),
    }), { empty: 'Koš je prázdný.', label: 'Zprávy v koši' })));
}

async function renderHelp(root, { signal }) {
  const stav = await api.get('/datovka/stav', { signal });
  mount(root, h('div.grid.g2',
    h('div.col',
      card('Proč se aplikace do schránky nepřihlašuje', { icon: 'shield' },
        h('p', 'Přihlášení do datové schránky má účinky doručení: zprávy, které ve schránce čekají, jsou okamžikem přihlášení doručené a začnou běžet lhůty. Platí to i pro přihlášení aplikace.'),
        h('p', 'Aplikace proto přihlašovací údaje ke schránce nikdy nechce, nikde je neukládá a do schránky nevstupuje. Kdy se přihlásíte, rozhodujete vy.'),
        notice('Kdo po vás chce přihlašovací údaje ke schránce jménem této aplikace, není to ona.', { tone: 'warn' })),
      card('Jak zprávu uložit', { icon: 'download' },
        h('ol.steps',
          h('li', 'Přihlaste se na portál datovka.gov.cz (tím se čekající zprávy doručí).'),
          h('li', 'Otevřete zprávu a zvolte Detail zprávy → STÁHNOUT ZPRÁVU (ZFO).'),
          h('li', 'Doručenku k odeslané zprávě uložíte přes Doručenka → VÍCE → Uložit doručenku.'),
          h('li', 'Soubory nahrajte na stránce Zprávy, klidně víc najednou.')),
        h('p.help', 'Archiv ZIP se všemi přílohami obálku zprávy neobsahuje, proto nahrávejte soubor ZFO. Soubory .zfo z formulářů Software602 nejsou datové zprávy; aplikace je pozná a nabídne uložit mezi dokumenty.')),
      card('Jak dlouho jsou zprávy ve schránce', { icon: 'clock' },
        h('p', 'Schránka zprávu smaže 90 dní poté, co se přihlásí někdo, kdo k ní má přístup (u zprávy doručené fikcí se 90 dní počítá až od přihlášení). Bez přihlášení zůstává zpráva ve schránce 3 roky.'),
        h('p', 'Doručenku jde stáhnout i po smazání zprávy. Zprávy si proto po přečtení ukládejte sem.'))),
    h('div.col',
      card('Co aplikace o souboru tvrdí', { icon: 'info' },
        h('p', 'Při nahrání si aplikace zapamatuje otisk souboru a pravidelně kontroluje, že je soubor od nahrání beze změny. Ukládá původní bajty, takže soubor jde kdykoli stáhnout a předložit.'),
        h('p', 'Pravost zprávy úředně posoudí jen portál datové schránky. Aplikace pravost neposuzuje.')),
      card('Lhůty', { icon: 'clock' },
        h('p', 'Lhůtu aplikace nikdy neodhaduje z textu zprávy. Vyberete druh dokumentu podle poučení a aplikace spočítá konec: den doručení se nepočítá, konec na víkend nebo svátek se posouvá na další pracovní den.'),
        notice(DEADLINE_NOTE, { tone: 'warn' }),
        list(stav.presets.filter(p => p.days || p.months), p => row({ title: p.label, sub: `${p.span ?? (p.months ? plural(p.months, 'měsíc', 'měsíce', 'měsíců') : plural(p.days, 'den', 'dny', 'dnů'))}${p.from === 'delivered' ? ' od dodání' : ' od doručení'} · ${p.law}` }), { label: 'Předvolby lhůt' })),
      card('Přerazítkování', { icon: 'refresh' },
        h('p', 'Časové razítko v souboru ZFO platí zhruba 5 let. Aplikace vám to včas připomene; soubor pak na portálu zdarma přerazítkujete a novou verzi nahrajete sem. Přiřadí se ke stejné zprávě a starší verze zůstane.')))));
}

registerPage({
  id: 'datovka', label: 'Datová schránka', icon: 'box', group: 'domacnost', comp: 'private',
  subs: [{ id: 'zpravy', label: 'Zprávy' }, { id: 'jak', label: 'Jak na to' }, { id: 'kos', label: 'Koš' }],
  async render(root, ctx) {
    if (ctx.sub === 'jak') return renderHelp(root, ctx);
    if (ctx.sub === 'kos') return renderTrash(root, ctx);
    if (ctx.params.id) return renderDetail(root, ctx);
    return renderList(root, ctx);
  },
});
