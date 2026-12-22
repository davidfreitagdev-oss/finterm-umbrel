// Úkoly → Poznámky: text nebo hlasová nahrávka z telefonu. S AI počítačem přepis a návrh (úkol, termín, deník), vždy k potvrzení.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, menu, badge, aiBadge, empty, notice, modal, form, ask, toast, errorText, fileDrop, review, copyButton } from '../core/ui.js';
import { routeExists } from '../core/router.js';
import { refreshBadges, aiCan, aiMissing, workerReady } from '../core/shell.js';
import { textBlock } from './ukoly-spolecne.js';

const KINDS = ['ukol', 'termin', 'denik', 'poznamka'];
const KIND_TEXT = { ukol: 'úkol', termin: 'termín', denik: 'zápis do deníku', poznamka: 'jen poznámka' };
const KIND_OPTIONS = [{ value: 'ukol', label: 'Úkol' }, { value: 'termin', label: 'Termín' }, { value: 'denik', label: 'Zápis do deníku' }, { value: 'poznamka', label: 'Jen poznámka' }];
const RESULT_TEXT = { ukol: 'Otevřít úkol', termin: 'Otevřít termín', denik: 'Otevřít deník', poznamka: null };
const POLL_MS = 15_000;

// návrh zapisuje modul ai přímo do n.ai (kind, title, due, symptoms); přepis nahrávky ukládá do `text` (bez textBy) nebo do `transcript`
const suggestionOf = n => (n.ai?.status === 'hotovo' && KINDS.includes(n.ai.kind) ? { kind: n.ai.kind, title: n.ai.title ?? null, due: n.ai.due ?? null } : null);
/** Příznaky z návrhu AI (text nebo {name, severity}); do deníku jdou jen ty, které uživatel v kontrole přijme. */
const symptomsOf = n => (Array.isArray(n.ai?.symptoms) ? n.ai.symptoms : [])
  .map(x => (typeof x === 'string' ? { name: x, severity: null } : { name: x?.name ?? null, severity: Number.isInteger(x?.severity) ? x.severity : null }))
  .filter(x => x.name).slice(0, 20);
const severity = v => (Number.isFinite(v) ? Math.min(10, Math.max(0, Math.round(v))) : null);
const typed = n => (n.text && (n.textBy === 'uzivatel' || !n.blobId) ? n.text : null);
const transcriptOf = n => n.transcript ?? (n.blobId && n.text && n.textBy !== 'uzivatel' ? n.text : null);
const sourceText = n => [typed(n), transcriptOf(n)].filter(Boolean).join('\n\n');

/** Co poznámka od AI počítače potřebuje: nahrávka bez přepisu přepis řeči, jinak jazykový model. */
const needs = n => (n.blobId && !transcriptOf(n) ? 'stt' : 'llm');
const stuck = n => n.ai?.status === 'ceka' && !aiCan(needs(n));

function aiStateBadge(n) {
  switch (n.ai?.status) {
    case 'ceka': return stuck(n) ? badge('AI počítač to neumí', 'warn') : badge('čeká na AI počítač', 'info');
    case 'bezi': return badge('AI zpracovává', 'info');
    case 'chyba': return badge('AI nezpracovala', 'warn');
    default: return null;
  }
}
function stateBadge(n) {
  if (n.state === 'potvrzeno') return badge(n.result?.type === 'poznamka' ? 'ponecháno jako poznámka' : `zapsáno: ${KIND_TEXT[n.result?.type] ?? 'hotovo'}`, 'good');
  if (n.state === 'zahozeno') return badge('návrh zahozen');
  return null;
}

/** Deník spravuje modul Zdraví; když zápis z poznámky nejde, nabídne text ke zkopírování a cestu do deníku. */
function diaryFallback(n, message) {
  const text = sourceText(n);
  modal('Zápis do deníku', h('div.col',
    h('p', message),
    h('div.row', copyButton(text, { label: 'Zkopírovat text poznámky' }),
      routeExists('zdravi', 'denik') ? button('Otevřít deník', { icon: 'zdravi', href: '#/zdravi/denik' }) : null)), { size: 'narrow' });
}

async function confirm(n, body, done) {
  try {
    const r = await api.post(`/poznamky/${n.id}/potvrdit`, body);
    const link = r.result?.link;
    toast(body.kind === 'poznamka' ? 'Poznámka zůstává jako poznámka.' : `Hotovo: ${KIND_TEXT[body.kind]} je zapsaný.`, 'good', link && RESULT_TEXT[body.kind] ? { action: { label: RESULT_TEXT[body.kind], onclick: () => { location.hash = link; } } } : {});
    refreshBadges();
    done();
    return true;
  } catch (e) {
    if (e?.code === 'NO_DIARY') { diaryFallback(n, e.message); return false; }
    throw e;
  }
}

/** Návrh AI vedle originálu: každé pole přijmout, upravit nebo vynechat. */
function reviewSuggestion(n, s, done) {
  const unsure = new Set(n.ai?.unsure ?? []);
  const symptoms = symptomsOf(n);
  let m;
  const el = review({
    title: 'Návrh z poznámky',
    source: { text: sourceText(n) || 'Poznámka nemá text ani přepis.', title: n.blobId && !typed(n) ? 'Přepis nahrávky' : 'Poznámka', meta: fmt.dateTime(n.createdAt) },
    fields: [
      { name: 'kind', label: 'Co to je', type: 'select', options: KIND_OPTIONS, value: s.kind, unsure: unsure.has('kind') },
      { name: 'title', label: 'Název', value: s.title ?? null, unsure: unsure.has('title') },
      { name: 'due', label: 'Datum', type: 'date', value: s.due ?? null, unsure: unsure.has('due') },
    ],
    // příznaky jen pro zápis do deníku: každý jde přijmout, upravit nebo vynechat, nic se nezapíše samo
    groups: symptoms.map((x, i) => ({
      name: 'symptoms', title: `Příznak do deníku ${i + 1}`, optional: true, include: s.kind === 'denik',
      fields: [
        { name: 'name', label: 'Příznak', value: x.name, maxLength: 120, unsure: unsure.has('symptoms') },
        { name: 'severity', label: 'Síla (0–10)', type: 'number', min: 0, max: 10, value: x.severity, unsure: unsure.has('symptoms') },
      ],
    })),
    submit: 'Potvrdit a zapsat',
    onSubmit: async v => {
      const kind = v.kind ?? s.kind;
      if (kind === 'termin' && !v.due) { toast('Termín potřebuje datum. Datum upravte nebo zvolte jiný druh.', 'warn'); return; }
      const picked = kind === 'denik' ? (v.symptoms ?? []).filter(x => x?.name).map(x => ({ name: x.name, severity: severity(x.severity) })) : [];
      if (await confirm(n, { kind, title: v.title, due: v.due, ...(picked.length ? { symptoms: picked } : {}) }, done)) m.close();
    },
    onReject: async () => { await api.post(`/poznamky/${n.id}/zahodit`); m.close(); done(); },
  });
  m = modal('Zkontrolovat návrh', h('div.col',
    h('p.help', 'Úkol a termín budou vidět i bez odemčení soukromé části (v přehledech a upozorněních), text poznámky ne.'),
    symptoms.length ? h('p.help', 'Příznaky AI jen opsala z poznámky. Do deníku se zapíšou jen ty, které necháte zaškrtnuté a přijmete, a jen u zápisu do deníku.') : null,
    el), { size: 'wide' });
}

/** Ruční roztřídění (bez AI nebo jinak, než AI navrhla). */
function sortManually(n, done) {
  const s = suggestionOf(n);
  const first = (n.text ?? n.transcript ?? '').split('\n')[0].slice(0, 200);
  let m;
  const f = form([
    { name: 'kind', label: 'Udělat z poznámky', type: 'radio', options: KIND_OPTIONS, required: true },
    { name: 'title', label: 'Název', maxLength: 200, full: true, when: v => v.kind !== 'poznamka' && v.kind !== 'denik' },
    { name: 'due', label: 'Datum', type: 'date', when: v => v.kind === 'ukol' || v.kind === 'termin', help: 'U termínu je povinné.' },
    { name: 'note', label: 'Text zápisu', type: 'textarea', rows: 3, maxLength: 4000, full: true, when: v => v.kind === 'denik' },
  ], { kind: s?.kind ?? 'ukol', title: s?.title ?? first, due: s?.due ?? null, note: sourceText(n).slice(0, 4000) }, {
    submit: 'Zapsat', submitIcon: 'check', cancel: 'Zrušit', onCancel: () => m.close(),
    extra: h('p.help', 'Úkol a termín budou vidět i bez odemčení soukromé části (v přehledech a upozorněních), text poznámky ne.'),
    onSubmit: async (v, fm) => {
      if (v.kind === 'termin' && !v.due) { fm.setErrors({ due: 'Termín potřebuje datum.' }); return; }
      if (await confirm(n, { kind: v.kind, title: v.title, due: v.due, note: v.note }, done)) m.close();
    },
  });
  m = modal('Roztřídit poznámku', f, { size: 'narrow' });
}

function editText(n, done) {
  let m;
  const f = form([{ name: 'text', label: 'Text poznámky', type: 'textarea', rows: 6, maxLength: 20000, required: !n.blobId, full: true }], { text: n.text }, {
    submit: 'Uložit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => { await api.put(`/poznamky/${n.id}`, { rev: n.rev, text: v.text }); m.close(); toast('Poznámka je uložená.', 'good'); done(); },
  });
  m = modal('Upravit poznámku', f, { size: 'narrow' });
}

async function remove(n, done) {
  if (!(await ask('Přesunout poznámku do koše?', n.blobId ? 'Smaže se i nahrávka. Půjde 30 dní obnovit v Nastavení → Koš.' : 'Půjde 30 dní obnovit v Nastavení → Koš.', { ok: 'Přesunout do koše' }))) return;
  await api.del(`/poznamky/${n.id}`);
  done();
  refreshBadges();
  toast('Poznámka je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/poznamky/${n.id}/obnovit`); done(); } } });
}

/** Přehrávač se načte až na požádání: nahrávky jsou šifrované a velké. */
function audioBlock(n, signal) {
  const box = h('div.row');
  const play = button('Přehrát nahrávku', {
    icon: 'mic', onclick: async () => {
      try {
        const url = await api.blobUrl(n.blobId, { signal });
        mount(box, h('audio', { controls: true, src: url, preload: 'metadata', 'aria-label': `Nahrávka ${n.fileName ?? ''}`.trim() }));
        box.querySelector('audio')?.play?.().catch(() => {});
      } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
    },
  });
  mount(box, play, h('span.muted', [n.fileName, n.size ? fmt.bytes(n.size) : null].filter(Boolean).join(' · ')));
  return box;
}

function noteItem(n, ctx) {
  const { aiOn, reload, signal } = ctx;
  const s = suggestionOf(n);
  const waiting = ['ceka', 'bezi'].includes(n.ai?.status);
  const actions = [
    n.state !== 'potvrzeno' ? { label: 'Roztřídit ručně', icon: 'ukoly', onclick: () => sortManually(n, reload) } : null,
    aiOn && !waiting && n.state === 'nova' && !s ? { label: 'Roztřídit pomocí AI', icon: 'cpu', onclick: async () => { await api.post(`/poznamky/${n.id}/ai`); reload(); } } : null,
    n.state === 'zahozeno' ? { label: 'Vrátit návrh', icon: 'refresh', onclick: async () => { await api.post(`/poznamky/${n.id}/vratit`); reload(); } } : null,
    { label: 'Upravit text', icon: 'edit', onclick: () => editText(n, reload) },
    n.blobId ? { label: 'Stáhnout nahrávku', icon: 'download', onclick: () => api.download(`/blobs/${n.blobId}`, { signal }) } : null,
  ].filter(Boolean);
  actions.push(null, { label: 'Přesunout do koše', icon: 'trash', danger: true, onclick: () => remove(n, reload) });
  const body = [];
  if (typed(n)) body.push(...textBlock(typed(n)));
  if (n.blobId) body.push(audioBlock(n, signal));
  if (transcriptOf(n)) body.push(h('div', h('p.help', 'Přepis nahrávky ', aiBadge('přepis AI')), ...textBlock(transcriptOf(n))));
  if (s && n.state === 'nova') {
    const what = `${KIND_TEXT[s.kind]}${s.title ? ` „${s.title}“` : ''}${s.due ? ` na ${fmt.date(s.due)}` : ''}`;
    body.push(notice(`${what[0].toUpperCase()}${what.slice(1)}. Nic se nezapíše, dokud to nepotvrdíte.`, {
      tone: 'ai', title: 'Návrh AI:',
      action: h('div.row', button('Zkontrolovat a potvrdit', { kind: 'primary', size: 'sm', icon: 'check', onclick: () => reviewSuggestion(n, s, reload) }),
        button('Zahodit návrh', { kind: 'ghost', size: 'sm', onclick: async () => { await api.post(`/poznamky/${n.id}/zahodit`); reload(); refreshBadges(); } })),
    }));
  }
  if (stuck(n)) body.push(notice(`${aiMissing(needs(n))} Poznámku zatím můžete roztřídit ručně.`, { tone: 'warn' }));
  if (n.ai?.status === 'chyba') body.push(notice(n.ai.error ?? 'AI počítač poznámku nezpracoval. Můžete ji roztřídit ručně.', { tone: 'warn', action: aiOn ? button('Zkusit znovu', { size: 'sm', onclick: async () => { await api.post(`/poznamky/${n.id}/ai`); reload(); } }) : null }));
  if (n.state === 'potvrzeno' && n.result?.link && RESULT_TEXT[n.result.type] && routeExists(n.result.link.replace(/^#\//, '').split(/[/?]/)[0])) {
    body.push(h('p', h('a', { href: n.result.link }, RESULT_TEXT[n.result.type])));
  }
  const when = fmt.dateTime(n.createdAt);
  const el = card(when, { id: `poznamka-${n.id}`, headingLevel: 3, meta: h('span.row', n.blobId ? badge('hlas') : null, aiStateBadge(n), stateBadge(n)), actions: [menu(actions, { label: `Akce s poznámkou z ${when}` })] }, body);
  el.tabIndex = -1;
  return el;
}

export async function renderNotes(root, { params, signal }) {
  let data = { items: [], ai: { enabled: false } };
  const box = h('div.col');
  const status = h('div');

  async function load({ bg = false } = {}) {
    data = await api.get('/poznamky', { signal, background: bg });
    // schopnosti AI počítače: jestli čekající poznámku vůbec umí zpracovat
    if (data.items.some(n => n.ai?.status === 'ceka')) await workerReady();
    if (signal.aborted) return;
    draw();
  }

  const write = form([
    { name: 'text', label: 'Nová poznámka', type: 'textarea', rows: 3, maxLength: 20000, required: true, full: true, placeholder: 'Co nechcete zapomenout – úkol, termín, jak se cítíte…' },
  ], {}, {
    submit: 'Uložit poznámku', submitIcon: 'check',
    onSubmit: async (v, f) => {
      await api.post('/poznamky', { text: v.text });
      f.set({});
      toast(data.ai.enabled ? 'Poznámka je uložená, AI ji roztřídí.' : 'Poznámka je uložená.', 'good');
      await load();
    },
  });
  const drop = fileDrop({
    accept: 'audio/*', multiple: false, voice: true, comp: 'private', signal,
    label: 'Přetáhněte sem hlasovou nahrávku',
    hint: 'V telefonu stiskněte Nahrát hlas, nebo vyberte nahrávku z Diktafonu. Nahrávání přímo ve stránce by vyžadovalo HTTPS, proto přes soubor.',
    onUploaded: async ([a]) => {
      try {
        await api.post('/poznamky', { audio: { blobId: a.blobId, name: a.name } });
        drop.reset();
        toast('Hlasová poznámka je uložená.', 'good');
        await load();
      } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
    },
  });

  function draw() {
    const items = data.items;
    mount(status, data.ai.enabled ? null : notice('Bez AI počítače se poznámky ukládají a nahrávky si můžete přehrát, roztřídíte je ručně. Po připojení AI počítače se nahrávky přepíšou a AI navrhne, jestli jde o úkol, termín nebo zápis do deníku – vždy jen jako návrh k potvrzení.', {
      tone: 'info', icon: 'cpu', action: routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { size: 'sm', href: '#/nastaveni/ai' }) : null,
    }));
    const open = items.filter(n => n.state === 'nova' && suggestionOf(n)).length;
    mount(box, items.length
      ? [h('h2.sr', 'Poznámky'), h('p.muted', [plural(items.length, 'poznámka', 'poznámky', 'poznámek'), open ? `${open} k potvrzení` : null].filter(Boolean).join(' · ')),
        ...items.map(n => noteItem(n, { aiOn: data.ai.enabled, reload: () => load(), signal }))]
      : card(null, {}, empty('Zatím žádné poznámky', 'Napište poznámku nahoře, nebo v telefonu nahrajte hlasovou poznámku. Poznámky leží v soukromé části trezoru.')));
  }

  mount(root,
    h('div.grid.g2', card('Napsat', { icon: 'note' }, write), card('Nahrát hlas', { icon: 'mic' }, drop)),
    status, box);
  await load();
  if (signal.aborted) return;

  // výsledky AI přicházejí na pozadí: dokud něco čeká, seznam se občas obnoví
  const timer = setInterval(() => {
    if (data.items.some(n => ['ceka', 'bezi'].includes(n.ai?.status)) && !root.querySelector('form.form')?.dirty) load({ bg: true }).catch(() => {});
  }, POLL_MS);
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });

  if (params.id) {
    const el = document.getElementById(`poznamka-${params.id}`);
    if (el) { el.scrollIntoView({ block: 'center' }); el.focus({ preventScroll: true }); } else toast('Poznámka už neexistuje, nebo je v koši.', 'info');
  }
}
