// Stránka Zdraví: přehled, profil (údaje pro kartu a výpočty), časová osa a import péče od pojišťovny.
// Podstránky Léky, Výsledky, Prevence, Deník, K lékaři a Nouzová karta jsou v souborech zdravi-*.js.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet, ApiError } from '../core/api.js';
import {
  card, stat, statRow, kv, badge, button, iconButton, notice, empty, list, row, form, modal, toast, chips, searchField, fileDrop, errorText, ask, table,
} from '../core/ui.js';
import { registerPage, href, refresh, go, routeExists, pageAvailable } from '../core/router.js';
import { TEXT, EVENT_TYPES, INSURERS, eventTypeLabel, statusBadge, footer, trash, disclaimer, limitsText, exactNum } from './zdravi-spolecne.js';
import { renderLeky } from './zdravi-leky.js';
import { renderVysledky } from './zdravi-vysledky.js';
import { renderPrevence } from './zdravi-prevence.js';
import { renderDenik } from './zdravi-denik.js';
import { renderKLekari, renderKarta } from './zdravi-lekar.js';

/* ───────────── profil ───────────── */

const SEX = [{ value: 'F', label: 'žena' }, { value: 'M', label: 'muž' }];
const BLOOD = ['0+', '0-', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-'];
const SMOKING = [{ value: 'nikdy', label: 'nekouřím a nekouřil(a) jsem' }, { value: 'byvaly', label: 'bývalý kuřák' }, { value: 'kurak', label: 'kouřím' }];
const SEVERITY = [{ value: 'mirna', label: 'mírná' }, { value: 'stredni', label: 'střední' }, { value: 'tezka', label: 'těžká' }];

async function saveProfile(p, patch) {
  return api.put('/zdravi/profil', { rev: p.rev, ...patch });
}

/** Základní údaje profilu v okně; seznamy (alergie, diagnózy …) se upravují zvlášť. */
export async function editProfile(p) {
  let m;
  const f = form([
    { type: 'section', label: 'Osobní údaje', help: TEXT.noBirthNumber },
    { name: 'name', label: 'Jméno a příjmení', maxLength: 120, autocomplete: 'name' },
    { name: 'birthDate', label: 'Datum narození', type: 'date', help: 'Podle něj se počítá plán prevence.' },
    { name: 'sex', label: 'Pohlaví', type: 'select', options: SEX },
    { name: 'heightCm', label: 'Výška', type: 'number', unit: 'cm', min: 40, max: 260 },
    { name: 'insurer', label: 'Zdravotní pojišťovna', type: 'select', options: INSURERS },
    { type: 'section', label: 'Krevní skupina', help: 'Na kartě je jen informativní; zdravotníci ji před transfuzí ověřují sami.' },
    { name: 'bloodType', label: 'Krevní skupina', type: 'select', options: BLOOD },
    { name: 'bloodTypeSource', label: 'Odkud ji znáte', placeholder: 'např. průkaz dárce krve', maxLength: 200 },
    { name: 'bloodTypeDate', label: 'Datum zjištění', type: 'date' },
    { type: 'section', label: 'Lékaři' },
    { name: 'gpName', label: 'Praktický lékař', maxLength: 200 },
    { name: 'gpPhone', label: 'Telefon praktického lékaře', type: 'tel', maxLength: 40 },
    { name: 'dentistName', label: 'Zubař', maxLength: 200 },
    { name: 'dentistPhone', label: 'Telefon zubaře', type: 'tel', maxLength: 40 },
    { name: 'gynName', label: 'Gynekolog', maxLength: 200, when: v => v.sex === 'F' },
    { name: 'gynPhone', label: 'Telefon gynekologa', type: 'tel', maxLength: 40, when: v => v.sex === 'F' },
    { type: 'section', label: 'Pro výpočet prevence', help: 'Kouření je podmínkou programu časného záchytu karcinomu plic, rok menopauzy programu osteoporózy.' },
    { name: 'smokingState', label: 'Kouření', type: 'select', options: SMOKING },
    { name: 'packYears', label: 'Balíčkoroky', type: 'number', min: 0, max: 300, help: 'Počet krabiček denně × počet let kouření.', when: v => v.smokingState === 'kurak' || v.smokingState === 'byvaly' },
    { name: 'menopauseYear', label: 'Rok menopauzy', type: 'number', min: 1900, max: 2100, when: v => v.sex === 'F' },
    { type: 'section', label: 'Pro záchranáře' },
    { name: 'allergiesNone', label: 'Nemám žádné známé alergie', type: 'check', help: 'Bez zaškrtnutí a bez zapsaných alergií stojí na kartě „Alergie: neuvedeno“.' },
    { name: 'medsNone', label: 'Neužívám žádné léky', type: 'check' },
    { name: 'pregnant', label: 'Jsem těhotná', type: 'check', when: v => v.sex === 'F' },
    { name: 'donor', label: 'Dárcovství orgánů', maxLength: 200, placeholder: 'např. nesouhlas je v registru' },
    { name: 'wishes', label: 'Dříve vyslovené přání', type: 'textarea', rows: 2, maxLength: 1000 },
    { name: 'emergencyNote', label: 'Další údaje pro záchranáře', type: 'textarea', rows: 2, maxLength: 1000, placeholder: 'např. kardiostimulátor, epilepsie, beru léky na ředění krve' },
  ], {
    ...p, gpName: p.gp?.name, gpPhone: p.gp?.phone, dentistName: p.dentist?.name, dentistPhone: p.dentist?.phone, gynName: p.gyn?.name, gynPhone: p.gyn?.phone,
    smokingState: p.smoking?.state, packYears: p.smoking?.packYears,
  }, {
    layout: 'grid', submit: 'Uložit profil', cancel: 'Zrušit', onCancel: () => m.close(), success: 'Profil je uložený.',
    onSubmit: async v => {
      const doc = (name, phone, old) => (name || phone ? { name: name ?? null, phone: phone ?? null, address: old?.address ?? null } : null);
      await saveProfile(p, {
        name: v.name, birthDate: v.birthDate, sex: v.sex || null, heightCm: v.heightCm, insurer: v.insurer || null,
        bloodType: v.bloodType || null, bloodTypeSource: v.bloodTypeSource, bloodTypeDate: v.bloodTypeDate,
        gp: doc(v.gpName, v.gpPhone, p.gp), dentist: doc(v.dentistName, v.dentistPhone, p.dentist), gyn: v.sex === 'F' ? doc(v.gynName, v.gynPhone, p.gyn) : p.gyn ?? null,
        smoking: v.smokingState ? { state: v.smokingState, packYears: v.packYears ?? null } : null,
        menopauseYear: v.sex === 'F' && Number.isInteger(v.menopauseYear) ? v.menopauseYear : null,
        allergiesNone: !!v.allergiesNone && !(p.allergies ?? []).length, medsNone: !!v.medsNone, pregnant: v.sex === 'F' && !!v.pregnant,
        donor: v.donor, wishes: v.wishes, emergencyNote: v.emergencyNote,
      });
      m.close(true);
    },
  });
  m = modal('Zdravotní profil', f, { size: 'wide' });
  if (await m.closed) refresh();
}

const LISTS = {
  allergies: {
    label: 'Alergie', add: 'Přidat alergii', icon: 'alert',
    fields: [{ name: 'name', label: 'Na co', required: true, maxLength: 120 }, { name: 'reaction', label: 'Projev', maxLength: 200, placeholder: 'např. otok, vyrážka' }, { name: 'severity', label: 'Závažnost', type: 'select', options: SEVERITY }],
    show: x => [x.name, [x.reaction, SEVERITY.find(s => s.value === x.severity)?.label].filter(Boolean).join(', ') || null],
  },
  diagnoses: {
    label: 'Trvalé diagnózy', add: 'Přidat diagnózu', icon: 'doctor',
    fields: [{ name: 'name', label: 'Název', required: true, maxLength: 200, placeholder: 'např. cukrovka 2. typu' }, { name: 'code', label: 'Kód MKN-10', maxLength: 16, placeholder: 'např. E11' }, { name: 'since', label: 'Od kdy', maxLength: 20, placeholder: 'např. 2019' }],
    show: x => [x.name, [x.code, x.since && `od ${x.since}`].filter(Boolean).join(' · ') || null],
  },
  implants: {
    label: 'Implantáty a přístroje', add: 'Přidat implantát', icon: 'heart',
    fields: [{ name: 'name', label: 'Co', required: true, maxLength: 200, placeholder: 'např. kardiostimulátor' }, { name: 'note', label: 'Poznámka', maxLength: 300 }],
    show: x => [x.name, x.note],
  },
  contacts: {
    label: 'Kontakty pro případ nouze', add: 'Přidat kontakt', icon: 'family', max: 5,
    fields: [{ name: 'name', label: 'Jméno', required: true, maxLength: 120 }, { name: 'relation', label: 'Vztah', maxLength: 60, placeholder: 'např. manželka' }, { name: 'phone', label: 'Telefon', type: 'tel', maxLength: 40 }],
    show: x => [x.name, [x.relation, x.phone].filter(Boolean).join(' · ') || null],
  },
};

function editListItem(p, key, index = null) {
  const def = LISTS[key];
  const items = [...(p[key] ?? [])];
  let m;
  const f = form(def.fields, index === null ? {} : items[index], {
    submit: index === null ? def.add : 'Uložit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const item = Object.fromEntries(def.fields.map(x => [x.name, v[x.name] ?? null]));
      if (index === null) items.push(item); else items[index] = item;
      await saveProfile(p, { [key]: items, ...(key === 'allergies' ? { allergiesNone: false } : {}) });
      m.close(true);
    },
  });
  m = modal(index === null ? def.add : def.label, f, { size: 'narrow' });
  m.closed.then(r => { if (r) refresh(); });
}

function profileList(p, key) {
  const def = LISTS[key];
  const items = p[key] ?? [];
  const full = def.max && items.length >= def.max;
  const none = key === 'allergies' && !items.length ? (p.allergiesNone ? 'Žádné známé alergie.' : 'Neuvedeno. Doplňte alergie, nebo v profilu zaškrtněte, že žádné nemáte.') : 'Zatím nic.';
  return h('div.col',
    h('div.row', h('h3', def.label), button(def.add, { size: 'sm', icon: 'plus', disabled: full, onclick: () => editListItem(p, key) })),
    list(items, (x, i) => {
      const [title, sub] = def.show(x);
      return row({
        title, sub, icon: def.icon,
        end: h('div.row',
          iconButton('edit', `Upravit: ${title}`, { size: 'sm', onclick: () => editListItem(p, key, i) }),
          iconButton('trash', `Odebrat: ${title}`, { size: 'sm', onclick: async () => { if (await ask(`Odebrat „${title}“?`, null, { ok: 'Odebrat', danger: true })) { await saveProfile(p, { [key]: items.filter((_, j) => j !== i) }); refresh(); } } })),
      });
    }, { empty: none }));
}

function profileCard(p) {
  const doctor = d => (d?.name || d?.phone ? [d.name, d.phone].filter(Boolean).join(', ') : null);
  return card('Profil', { icon: 'user', actions: [button('Upravit profil', { kind: 'primary', icon: 'edit', onclick: () => editProfile(p) })] },
    kv([
      ['Jméno', p.name ?? null],
      ['Narození', p.birthDate ? `${fmt.date(p.birthDate)} (${plural(p.age, 'rok', 'roky', 'let')})` : null],
      ['Pohlaví', SEX.find(s => s.value === p.sex)?.label ?? null],
      ['Krevní skupina', p.bloodType ? [p.bloodType, p.bloodTypeSource, p.bloodTypeDate && fmt.date(p.bloodTypeDate)].filter(Boolean).join(' · ') : null],
      ['Pojišťovna', p.insurer ?? null],
      ['Praktický lékař', doctor(p.gp)],
      ['Zubař', doctor(p.dentist)],
      ['Kouření', p.smoking?.state ? [SMOKING.find(s => s.value === p.smoking.state)?.label, p.smoking.packYears ? `${fmt.num(p.smoking.packYears)} balíčkoroků` : null].filter(Boolean).join(', ') : null],
    ], { cols: 2 }),
    h('div.grid.g2', profileList(p, 'allergies'), profileList(p, 'diagnoses'), profileList(p, 'implants'), profileList(p, 'contacts')),
    h('p.help', TEXT.noBirthNumber));
}

/* ───────────── přehled ───────────── */

/* ───────────── zprávy od lékaře (Dokumenty) ───────────── */

const DOC_ACCEPT = 'application/pdf,image/*,text/plain,.txt';
const docsReady = available => available && routeExists('dokumenty');
const reviewHref = id => href('dokumenty', 'potvrdit', id);
/** Stav nepotvrzené zprávy srozumitelně: návrh AI, nebo čekání na AI počítač s možností ruční kontroly. */
const reportState = r => (r.proposal ? 'AI navrhla údaje – zkontrolujte je'
  : r.ai === 'ceka' || r.ai === 'bezi' ? 'čeká na AI počítač – můžete zkontrolovat ručně'
    : r.ai === 'chyba' ? 'AI počítač ji nepřečetl – zkontrolujte ručně' : 'bez AI počítače – zkontrolujte ručně');
const reportNotice = r => notice(`Zpráva „${r.title}“: ${reportState(r)}.`, { tone: r.proposal ? 'ai' : 'info', action: button(r.proposal ? 'Zkontrolovat návrh' : 'Zkontrolovat ručně', { size: 'sm', href: reviewHref(r.id) }) });

/** Nahraje soubor do Dokumentů jako zdravotní zprávu; vrací {id, duplicate, title, aiEnabled}. read:false = AI ho nečte. */
async function addReport(file, { read = true } = {}) {
  const r = await api.post('/dokumenty', { files: [{ blobId: file.blobId, name: file.name ?? null }], kind: 'zdravotni', read });
  return { ...r.items[0], aiEnabled: r.aiEnabled };
}

/**
 * Nahrát zprávu od lékaře: uloží se do Dokumentů jako zdravotní zpráva. S AI počítačem ji přečte a navrhne údaje; bez něj
 * (nebo když nechcete čekat) se zkontroluje ručně a potvrzením se zapíše do Zdraví.
 */
function uploadReport() {
  let m;
  const f = form([
    { name: 'file', label: 'Zpráva', type: 'file', accept: DOC_ACCEPT, comp: 'private', placeholder: 'Přetáhněte sem zprávu', required: true, full: true },
  ], {}, {
    submit: 'Nahrát', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      if (!v.file) throw new ApiError('Vyberte soubor se zprávou.', { status: 422, code: 'INVALID', field: 'file' });
      m.close(await addReport(v.file));
    },
  });
  m = modal('Nahrát zprávu od lékaře', [h('p', 'Zpráva se uloží do Dokumentů. Údaje z ní (datum, lékař, výsledky, léky) se do Zdraví zapíšou, až je zkontrolujete a potvrdíte.'), f], { size: 'narrow' });
  m.closed.then(r => {
    if (!r) return;
    if (r.duplicate) toast('Tento soubor už v Dokumentech je, nic se nezdvojilo.', 'info');
    if (r.aiEnabled && !r.duplicate) { toast('Zprávu přečte AI počítač a navrhne údaje. Nechcete čekat? Zkontrolujte ji ručně.', 'good'); refresh(); return; }
    go(reviewHref(r.id));
  });
}

/** Dlaždice Prevence: „nic k vyřízení“ jen když je z čeho počítat; jinak řekne, co doplnit. */
function preventionStat(d) {
  const p = d.prevention, due = p.poTerminu + p.bliziSe, noProfile = d.profile.missing.some(x => x === 'datum narození' || x === 'pohlaví');
  const sub = noProfile ? 'doplňte datum narození a pohlaví'
    : [p.nevim ? `u ${plural(p.nevim, 'prohlídky', 'prohlídek', 'prohlídek')} chybí datum poslední návštěvy` : null, p.potvrdit ? `${p.potvrdit} k potvrzení` : null].filter(Boolean).join(', ') || null;
  return stat('Prevence', due ? `${due} k vyřízení` : noProfile || p.nevim ? 'chybí údaje' : 'nic k vyřízení', sub, { tone: p.poTerminu ? 'warn' : null });
}

async function renderPrehled(root, { signal, params, header }) {
  const [d, p] = await Promise.all([api.get('/zdravi/prehled', { signal }), api.get('/zdravi/profil', { signal })]);
  if (signal.aborted) return;
  const docs = docsReady(d.services.dokumenty);
  header.actions(
    docs ? button('Nahrát zprávu od lékaře', { icon: 'upload', onclick: () => uploadReport() }) : null,
    button('Zapsat do deníku', { icon: 'note', href: href('zdravi', 'denik', 'novy') }));
  const todo = [
    ...(docs ? d.reports ?? [] : []).map(r => ({ title: r.proposal ? 'Zpráva od lékaře: návrh AI ke kontrole' : 'Zpráva od lékaře čeká na kontrolu', sub: `${r.title} · ${reportState(r)}`, href: reviewHref(r.id), icon: 'dokumenty' })),
    ...d.meds.low.map(m => ({ title: `Dochází ${m.name}`, sub: m.daysLeft ? `zásoba na ${plural(m.daysLeft, 'den', 'dny', 'dní')}, do ${fmt.date(m.runOut)} · objednejte recept` : 'zásoba je podle výpočtu spotřebovaná · objednejte recept', href: href('zdravi', 'leky', m.id), icon: 'pill' })),
    ...d.imports.map(r => ({ title: 'Import péče čeká na potvrzení', sub: `${plural(r.pending, 'záznam', 'záznamy', 'záznamů')} ke kontrole`, href: href('zdravi', 'osa', `import-${r.id}`), icon: 'upload' })),
    ...d.preps.map(r => ({ title: r.date === d.today ? 'Dnes k lékaři' : 'Zítra k lékaři', sub: [r.doctor ?? r.specialty, 'podklady k vytištění'].filter(Boolean).join(' · '), href: href('zdravi', 'k-lekari', r.id), icon: 'doctor' })),
    d.cabinet.expired ? { title: 'V lékárničce jsou prošlé léky', sub: plural(d.cabinet.expired, 'položka', 'položky', 'položek'), href: href('zdravi', 'leky', 'lekarnicka'), icon: 'box' } : null,
    d.prevention.poTerminu ? { title: 'Prevence po termínu', sub: plural(d.prevention.poTerminu, 'položka', 'položky', 'položek'), href: href('zdravi', 'prevence'), icon: 'clock' } : null,
  ].filter(Boolean);

  const services = [
    !d.services.terminy ? 'Připomínky (léky, prevence, lékárnička) se objeví v Úkolech → Termíny, až bude modul Úkoly k dispozici.' : !d.settings.terminy ? 'Připomínky zdraví v Termínech máte vypnuté.' : null,
    !d.services.ai ? 'Po připojení AI počítače se zprávy od lékaře přečtou samy (vy je jen potvrdíte) a K lékaři navrhne otázky. Bez něj vše zapíšete ručně.' : null,
    !d.services.dokumenty ? 'Zdravotní dokumenty se v časové ose ukážou, až budou v aplikaci Dokumenty.' : null,
  ].filter(Boolean);

  const toggle = d.services.terminy ? button(d.settings.terminy ? 'Vypnout připomínky v Termínech' : 'Zapnout připomínky v Termínech', {
    size: 'sm', onclick: async () => {
      await api.put('/nastaveni', { zdravi: { terminy: !d.settings.terminy } });
      toast(d.settings.terminy ? 'Připomínky zdraví v Termínech jsou vypnuté.' : 'Připomínky zdraví v Termínech jsou zapnuté.', 'good');
      refresh();
    },
  }) : null;

  mount(root,
    d.profile.missing.length ? notice(`V profilu chybí: ${d.profile.missing.join(', ')}.`, { tone: 'warn', action: button('Doplnit profil', { size: 'sm', onclick: () => editProfile(p) }) }) : null,
    todo.length ? card('Vyžaduje pozornost', { icon: 'alert' }, list(todo, x => row(x))) : null,
    statRow(
      stat('Užívané léky', d.meds.active, d.meds.low.length ? `${d.meds.low.length} dochází` : 'zásoba v pořádku', { tone: d.meds.low.length ? 'warn' : null }),
      preventionStat(d),
      stat('Výsledky mimo mez', d.labs.series ? d.labs.out : null, d.labs.series ? 'podle mezí ze zpráv' : 'zatím žádné výsledky'),
      stat('Deník', d.diary.last ? fmt.rel(d.diary.last.date) : null, d.diary.last ? plural(d.diary.count, 'zápis', 'zápisy', 'zápisů') : 'zatím bez zápisu')),
    disclaimer(),
    h('div.grid.g2',
      card('Nejbližší prevence', { icon: 'shield', actions: [button('Celý plán', { size: 'sm', href: href('zdravi', 'prevence') })] },
        d.prevention.next.length ? list(d.prevention.next, i => row({ title: i.name, sub: `od ${fmt.date(i.dueFrom)}`, meta: statusBadge(i.status), href: href('zdravi', 'prevence') }))
          : empty('Termíny zatím nejsou', d.profile.age === null ? 'Doplňte datum narození a pohlaví, plán se pak spočítá podle vyhlášky.' : 'Zapište, kdy jste byli naposledy na prohlídkách.', { label: 'Otevřít prevenci', href: href('zdravi', 'prevence') })),
      card('Poslední události', { icon: 'clock', actions: [button('Časová osa', { size: 'sm', href: href('zdravi', 'osa') })] },
        d.events.recent.length ? list(d.events.recent, e => row({ title: e.title, sub: [fmt.date(e.date), eventTypeLabel(e.type), e.sub].filter(Boolean).join(' · '), href: href('zdravi', 'osa', e.id), icon: 'doctor' }))
          : empty('Zatím žádné události', docs ? 'Zapište návštěvu lékaře, nahrajte zprávu od lékaře (tlačítko nahoře; zkontrolovat ji jde i bez AI počítače), nebo importujte přehled péče od pojišťovny.' : 'Zapište návštěvu lékaře, nebo importujte přehled péče od pojišťovny.', { label: 'Nová událost', href: href('zdravi', 'osa', 'nova') }))),
    profileCard(p),
    card('Připojení a připomínky', { icon: 'link', actions: toggle ? [toggle] : null },
      services.length ? list(services, s => h('p', s), { divided: true }) : h('p', 'AI počítač, Dokumenty i připomínky v Termínech jsou připojené.'),
      h('p.help', 'Připomínky v Termínech mají jen obecný text („Doplnit zásobu léku“, „Preventivní prohlídka“), bez názvů léků a diagnóz.')),
    footer());
  if (params.id === 'profil') editProfile(p);
}

/* ───────────── časová osa ───────────── */

const KINDS = [{ id: 'udalost', label: 'Události' }, { id: 'nalez', label: 'Výsledky' }, { id: 'ockovani', label: 'Očkování' }, { id: 'lek', label: 'Léky' }, { id: 'dokument', label: 'Dokumenty' }];
const KIND_ICON = { udalost: 'doctor', nalez: 'lab', ockovani: 'syringe', lek: 'pill', dokument: 'dokumenty' };
const norm = s => String(s ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * Dokumenty, které jde k události připojit (bez již připojených); zdravotní napřed. Bez Dokumentů null: stránka se zavádí
 * i bez serverového modulu, proto rozhoduje pageAvailable (stránka i modul), jinak by dotaz skončil 404.
 */
async function attachableDocs(ev) {
  if (!pageAvailable('dokumenty')) return null;
  try {
    const have = new Set(ev?.docIds ?? []);
    return (await api.get('/dokumenty')).filter(d => !d.deletedAt && !have.has(d.id))
      .sort((a, b) => (a.kind === 'zdravotni') - (b.kind === 'zdravotni') || (a.createdAt < b.createdAt ? -1 : 1)).reverse().slice(0, 300)
      .map(d => ({ value: d.id, label: [d.title, d.date ? fmt.date(d.date) : null].filter(Boolean).join(' · ') }));
  } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); return null; }
}

async function eventForm(ev, onDone) {
  const docs = await attachableDocs(ev);
  let m;
  // Odeslání má až tři kroky (událost, nový soubor, připojení). Když selže pozdější krok, okno zůstane otevřené
  // a opakované odeslání naváže: upraví už uloženou událost (s její aktuální verzí) a nový soubor nenahrává znovu.
  let cur = ev, uploaded = null;
  const dx = (ev?.diagnoses ?? []).map(d => [d.code, d.name].filter(Boolean).join(' ')).join('\n');
  const f = form([
    { name: 'date', label: 'Datum', type: 'date', required: true },
    { name: 'type', label: 'Druh', type: 'select', options: EVENT_TYPES, required: true },
    { name: 'title', label: 'Název', required: true, maxLength: 200, placeholder: 'např. Kontrola u kardiologa', full: true },
    { name: 'doctor', label: 'Lékař', maxLength: 200 },
    { name: 'facility', label: 'Zařízení', maxLength: 200 },
    { name: 'specialty', label: 'Odbornost', maxLength: 120 },
    { name: 'endDate', label: 'Do (u hospitalizace, nemoci)', type: 'date' },
    { name: 'diagnoses', label: 'Diagnózy', type: 'textarea', rows: 2, full: true, help: 'Každou na samostatný řádek, kód MKN-10 na začátek (např. „J06.9 akutní infekce horních cest dýchacích“).' },
    { name: 'text', label: 'Poznámka', type: 'textarea', rows: 4, full: true, maxLength: 20000 },
    { name: 'followDate', label: 'Další kontrola', type: 'date' },
    { name: 'followText', label: 'Co na kontrole', maxLength: 500 },
    // zpráva nebo výsledky k události: existující dokument, nebo nový soubor (uloží se do Dokumentů jako zdravotní zpráva)
    docs ? { name: 'docId', label: 'Připojit dokument z Dokumentů', type: 'select', options: docs, placeholder: docs.length ? 'žádný' : 'v Dokumentech nic dalšího není', full: true } : null,
    docs ? { name: 'newDoc', label: 'Nebo nahrát nový dokument', type: 'file', accept: DOC_ACCEPT, comp: 'private', placeholder: 'Přetáhněte sem zprávu nebo výsledky', full: true, help: 'Uloží se do Dokumentů jako zdravotní zpráva a připojí se k této události.' } : null,
  ].filter(Boolean), { ...(ev ?? { type: 'navsteva' }), diagnoses: dx, followDate: ev?.followUp?.date, followText: ev?.followUp?.text }, {
    layout: 'grid', submit: ev ? 'Uložit' : 'Zapsat událost', cancel: 'Zrušit', onCancel: () => m.close(cur !== ev),
    onSubmit: async v => {
      const diagnoses = String(v.diagnoses ?? '').split('\n').map(s => s.trim()).filter(Boolean).slice(0, 40).map(s => {
        const x = /^([A-Z]\d{2}(?:\.?\d{1,2})?)\s+(.+)$/.exec(s);
        return x ? { code: x[1], name: x[2] } : { code: null, name: s };
      });
      const body = { date: v.date, endDate: v.endDate, type: v.type, title: v.title, doctor: v.doctor, facility: v.facility, specialty: v.specialty, diagnoses, text: v.text, followUp: v.followDate || v.followText ? { date: v.followDate, text: v.followText } : null };
      cur = cur ? await api.put(`/zdravi/udalosti/${cur.id}`, { ...body, rev: cur.rev }) : await api.post('/zdravi/udalosti', { ...body, meds: [], procedures: [], amount: null });
      // nový soubor AI nečte (read:false): údaje k události zapisujete sami, návrh by jen zdvojil událost
      if (v.newDoc && uploaded?.blobId !== v.newDoc.blobId) uploaded = { blobId: v.newDoc.blobId, id: (await addReport(v.newDoc, { read: false })).id };
      for (const docId of new Set([v.docId, v.newDoc ? uploaded.id : null].filter(Boolean))) {
        if (!(cur.docIds ?? []).includes(docId)) cur = await api.post(`/zdravi/udalosti/${cur.id}/dokumenty`, { docId });
      }
      m.close(true);
    },
  });
  m = modal(ev ? 'Upravit událost' : 'Nová událost', f, { size: 'wide' });
  m.closed.then(r => { if (r) onDone?.(); });
}

async function eventDetail(id) {
  let ev, active = new Set();
  try {
    ev = await api.get(`/zdravi/udalosti/${encodeURIComponent(id)}`);
    if (ev.meds?.length) active = new Set((await api.get('/zdravi/leky')).filter(x => x.active).map(x => norm(x.name)));
  } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); return; }
  let m;
  // Léky ze zprávy se mezi užívané zapíšou samy jen u čerstvé zprávy; ostatní převezme uživatel, když je bere dál.
  const takeable = (ev.meds ?? []).filter(x => x.name && !active.has(norm(x.name)));
  const take = async x => {
    try {
      await api.post(`/zdravi/udalosti/${encodeURIComponent(ev.id)}/prevzit-lek`, { name: x.name });
      toast('Lék je mezi užívanými.', 'good');
      m.close();
      refresh();
    } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
  };
  const src = { dokument: 'ze zprávy v Dokumentech', pojistovna: 'z přehledu péče od pojišťovny', ezkarta: 'z balíčku FHIR' }[ev.source?.type] ?? null;
  const content = [
    kv([
      ['Datum', ev.endDate ? `${fmt.date(ev.date)} – ${fmt.date(ev.endDate)}` : fmt.date(ev.date)],
      ['Druh', eventTypeLabel(ev.type)], ['Lékař', ev.doctor ?? null], ['Zařízení', ev.facility ?? null], ['Odbornost', ev.specialty ?? null],
      ['Diagnózy', ev.diagnoses?.length ? ev.diagnoses.map(d => [d.code, d.name].filter(Boolean).join(' ')).join('; ') : null],
      ['Léky ze zprávy', ev.meds?.length ? ev.meds.map(x => [x.name, x.dose, x.schedule].filter(Boolean).join(' ')).join('; ') : null],
      ['Další kontrola', ev.followUp ? [ev.followUp.date && fmt.date(ev.followUp.date), ev.followUp.text].filter(Boolean).join(' · ') : null],
      ['Původ', src],
    ]),
    takeable.length ? h('div.col', h('h3', 'Léky ze zprávy, které nemáte mezi užívanými'),
      list(takeable, x => row({ title: x.name, sub: [x.dose, x.schedule].filter(Boolean).join(' · ') || null, icon: 'pill', end: button('Převzít', { size: 'sm', icon: 'plus', onclick: () => take(x) }) }), { label: 'Léky ze zprávy' }),
      h('p.help', 'Berete-li lék dál, převezměte ho: objeví se v Lécích, na nouzové kartě i na listu K lékaři.')) : null,
    ev.text ? h('div.col', h('h3', 'Poznámka'), ...ev.text.split(/\n{2,}/).map(t => h('p', t))) : null,
    ev.procedures?.length ? h('div.col', h('h3', 'Vykázané výkony'), table([
      { key: 'code', label: 'Kód' }, { key: 'name', label: 'Název', primary: true }, { key: 'count', label: 'Počet', num: true }, { key: 'amount', label: 'Body nebo Kč', num: true },
    ], ev.procedures, { sort: false, caption: 'Vykázané výkony' })) : null,
    ev.docIds?.length && routeExists('dokumenty') ? h('div.row', ev.docIds.map(id => button('Otevřít zdrojový dokument', { size: 'sm', icon: 'dokumenty', href: href('dokumenty', 'vse', id) }))) : null,
  ];
  m = modal(ev.title, content, {
    size: 'wide',
    actions: [
      button('Smazat', { kind: 'danger', icon: 'trash', onclick: async () => { if (await trash(`/zdravi/udalosti/${ev.id}`, 'událost')) { m.close(); refresh(); } } }),
      button('Upravit', { kind: 'primary', icon: 'edit', onclick: () => { m.close(); eventForm(ev, refresh); } }),
    ],
  });
}

async function renderOsa(root, { signal, params, header }) {
  if (params.id === 'import') return renderImportStart(root, { signal, header });
  if (params.id?.startsWith('import-')) return renderImportReview(root, { signal, header, id: params.id.slice(7) });
  const [d, imports] = await Promise.all([api.get('/zdravi/osa', { signal }), api.get('/zdravi/import', { signal })]);
  if (signal.aborted) return;
  const docs = docsReady(d.documents);
  header.actions(
    docs ? button('Nahrát zprávu od lékaře', { icon: 'upload', onclick: () => uploadReport() }) : null,
    button('Import péče', { icon: 'upload', href: href('zdravi', 'osa', 'import') }),
    button('Nová událost', { kind: 'primary', icon: 'plus', onclick: () => eventForm(null, refresh) }));
  let kinds = [], query = '';
  const box = h('div');
  const draw = () => {
    const q = norm(query);
    const items = d.items.filter(i => (!kinds.length || kinds.includes(i.kind)) && (!q || norm(`${i.title} ${i.sub ?? ''}`).includes(q)));
    const link = i => (i.kind === 'nalez' && i.key ? href('zdravi', 'vysledky', i.key) : i.kind === 'ockovani' ? href('zdravi', 'prevence', 'ockovani') : i.kind === 'lek' ? href('zdravi', 'leky', i.ref.id) : i.kind === 'dokument' && routeExists('dokumenty') ? href('dokumenty', 'vse', i.ref.id) : null);
    mount(box, list(items.slice(0, 300), i => row({
      title: i.title, sub: [fmt.date(i.date), i.kind === 'udalost' ? eventTypeLabel(i.type) : null, i.sub].filter(Boolean).join(' · '), icon: KIND_ICON[i.kind] ?? 'dot',
      meta: i.source === 'pojistovna' ? badge('pojišťovna') : i.source === 'dokument' ? badge('ze zprávy') : null,
      ...(i.kind === 'udalost' ? { onclick: () => eventDetail(i.ref.id) } : { href: link(i) }),
    }), { empty: d.items.length ? 'Filtru nic neodpovídá.' : empty('Časová osa je zatím prázdná', `Sem se skládají návštěvy, výsledky, očkování, změny léků a zdravotní dokumenty. Začněte zápisem návštěvy${docs ? ', nahrajte zprávu od lékaře (potvrzená zpráva se sem zapíše i bez AI počítače)' : ''}, nebo importujte přehled péče od pojišťovny.`, { label: 'Nová událost', icon: 'plus', onclick: () => eventForm(null, refresh) }), label: 'Časová osa' }),
    items.length > 300 ? h('p.help', `Zobrazeno 300 z ${items.length}. Zužte výběr filtrem nebo hledáním.`) : null);
  };
  const pending = imports.items.filter(r => r.state === 'navrh');
  mount(root,
    pending.map(r => notice(`Import péče ze ${fmt.dateTime(r.at)} čeká na potvrzení (${plural(r.pending, 'záznam', 'záznamy', 'záznamů')}).`, { tone: 'ai', action: button('Zkontrolovat', { size: 'sm', href: href('zdravi', 'osa', `import-${r.id}`) }) })),
    // nepotvrzené zprávy na ose ještě nejsou: zapíše je až potvrzení (s návrhem AI i ručně)
    docs ? (d.reports ?? []).map(reportNotice) : null,
    card(null, {},
      h('div.toolbar', chips(KINDS.map(k => ({ ...k, count: d.items.filter(i => i.kind === k.id).length })), [], v => { kinds = v; draw(); }, { label: 'Druh záznamu' }),
        searchField({ placeholder: 'Hledat v časové ose', onInput: t => { query = t; draw(); } })),
      box,
      disclaimer(),
      d.documents ? null : h('p.help', 'Zdravotní dokumenty se tu ukážou, až budou v aplikaci Dokumenty.')),
    footer());
  draw();
  if (params.id === 'nova') eventForm(null, refresh);
  else if (params.id && !params.id.startsWith('import')) eventDetail(params.id);
}

/* ───────────── import péče ───────────── */

const ROLE_LABELS = { date: 'Datum', provider: 'Poskytovatel', icp: 'IČP pracoviště', specialty: 'Odbornost', code: 'Kód výkonu', name: 'Název výkonu', count: 'Počet', amount: 'Body nebo Kč', kind: 'Druh péče' };

async function startImport(up, insurer, mapping = null) {
  try {
    const r = await api.post('/zdravi/import', { blobId: up.blobId, insurer, fileName: up.name, mapping });
    go(href('zdravi', 'osa', `import-${r.id}`));
  } catch (e) {
    if (e?.code === 'MAPPING' && e.data?.preview) { mappingDialog(up, insurer, e.data); return; }
    if (!isQuiet(e)) toast(errorText(e), 'bad');
  }
}

function mappingDialog(up, insurer, data) {
  const cols = Array.from({ length: data.columns }, (_, i) => ({ value: String(i), label: `Sloupec ${i + 1}: ${(data.preview[0]?.[i] ?? '').slice(0, 30) || '–'}` }));
  let m;
  const f = form([
    { type: 'info', text: 'Soubor nemá rozpoznatelnou hlavičku. Podle ukázky níže určete, který sloupec co obsahuje. Datum je povinné.' },
    { name: 'headerRow', label: 'První řádek je', type: 'select', options: [{ value: '-1', label: 'už data' }, { value: '0', label: 'hlavička (názvy sloupců)' }], required: true },
    ...Object.entries(ROLE_LABELS).map(([k, label]) => ({ name: k, label, type: 'select', options: cols, required: k === 'date' })),
  ], { headerRow: '-1' }, {
    layout: 'grid', submit: 'Načíst znovu', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const mapping = Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== '').map(([k, x]) => [k, Number(x)]));
      m.close();
      await startImport(up, insurer, mapping);
    },
    extra: h('div.col', h('h3', 'Ukázka souboru'), table(cols.map((c, i) => ({ key: String(i), label: `${i + 1}`, render: r => r[i] ?? '' })), data.preview, { sort: false, caption: 'Prvních pár řádků souboru' })),
  });
  m = modal('Přiřaďte sloupce', f, { size: 'wide' });
}

async function renderImportStart(root, { header }) {
  header.title('Import péče od pojišťovny');
  let insurer = null;
  const ins = form([{ name: 'insurer', label: 'Pojišťovna', type: 'select', options: INSURERS, help: 'Nepovinné, jen pro přehled importů; nikam se neposílá.' }], {}, { onChange: v => { insurer = v.insurer; } });
  mount(root,
    card('Nahrát přehled vykázané péče', { icon: 'upload' },
      h('ol.steps',
        h('li', 'Ve svém účtu u pojišťovny (Moje VZP, klientské portály ostatních pojišťoven) si stáhněte přehled vykázané péče. Pojišťovna ho musí jednou ročně vydat zdarma.'),
        h('li', 'Uložte ho jako CSV (tabulku). Balíček z EZKarty ve formátu FHIR (JSON) také jde; archiv ZIP nejdřív rozbalte.'),
        h('li', 'Nahrajte soubor. Řádky téhož dne a zařízení se sloučí do jedné návštěvy a před uložením je zkontrolujete.')),
      ins,
      fileDrop({ accept: '.csv,.txt,.json,text/csv,text/plain,application/json', multiple: false, comp: 'private', hint: 'CSV nebo JSON, nejvýš 20 MB', camera: false, voice: false, onUploaded: ([up]) => startImport(up, insurer) }),
      notice('PDF přehled nahrajte do Dokumentů. S připojeným AI počítačem se přečte a péči navrhne k potvrzení.', { tone: 'info' }),
      h('p.help', 'Lékař smí péči vykázat až se zpožděním, pojišťovna ji pak zpracuje; poslední měsíce proto v přehledu chybí. Opakovaný import stejného období nic nezdvojí, doplní jen nové výkony a opravy. Celé řádky souboru ani nahraný soubor se neukládají, číslo pojištěnce také ne.')),
    h('div.row', button('Zpět na časovou osu', { icon: 'left', href: href('zdravi', 'osa') })));
}

async function renderImportReview(root, { signal, header, id }) {
  const imp = await api.get(`/zdravi/import/${encodeURIComponent(id)}`, { signal });
  if (signal.aborted) return;
  header.title('Kontrola importu péče');
  if (imp.state !== 'navrh') {
    mount(root, empty(imp.state === 'potvrzeno' ? 'Import je zapsaný' : 'Návrh byl zahozený', imp.created ? `Zapsáno: ${plural(imp.created.events, 'událost', 'události', 'událostí')}, ${plural(imp.created.vaccinations, 'očkování', 'očkování', 'očkování')}, ${plural(imp.created.labs, 'výsledek', 'výsledky', 'výsledků')}${imp.created.cancelled ? `; zrušeno podle opravy: ${plural(imp.created.cancelled, 'návštěva', 'návštěvy', 'návštěv')}` : ''}.` : null, { label: 'Na časovou osu', href: href('zdravi', 'osa') }));
    return;
  }
  const names = items => `${items.slice(0, 4).map(p => p.name ?? p.code).filter(Boolean).join(', ')}${items.length > 4 ? ' …' : ''}`;
  const fresh = g => (g.procedures ?? []).filter(p => (p.state ?? 'novy') === 'novy' && p.count > 0);
  const storno = g => (g.procedures ?? []).filter(p => p.state === 'storno');
  const label = g => (g.kind === 'ockovani' ? `Očkování: ${g.product}` : g.kind === 'nalez' ? `Výsledek: ${g.name}` : g.correction && !fresh(g).length ? `Oprava: ${g.title}` : g.title);
  const help = g => {
    if (g.already) return g.trashed ? 'Dříve zapsané a později smazané (najdete v Nastavení → Koš). Znovu se nezapíše.' : 'Už je zapsané z dřívějšího importu.';
    if (g.kind === 'udalost') {
      const add = fresh(g), fix = storno(g);
      return [
        g.specialty,
        add.length ? `${plural(add.length, 'výkon', 'výkony', 'výkonů')}: ${names(add)}` : null,
        fix.length ? `pojišťovna opravila dříve zapsaný výkon (${names(fix)}): ${fix.every(p => p.count <= 0) && !add.length ? 'návštěva se zruší' : 'výkon se upraví'}` : null,
        g.prevention.length && add.length ? 'zapíše se jako provedená prevence' : null,
      ].filter(Boolean).join(' · ');
    }
    if (g.kind === 'nalez') return [g.value !== null && g.value !== undefined ? `${exactNum(g.value)} ${g.unit ?? ''}` : g.valueText, limitsText(g) ? `meze ${limitsText(g)}` : null].filter(Boolean).join(' · ');
    return [g.disease, g.batch && `šarže ${g.batch}`].filter(Boolean).join(' · ');
  };
  const groups = imp.groups.slice(0, 1000);
  const fields = groups.map(g => ({ name: g.id, label: `${fmt.date(g.date)} · ${label(g)}`, type: 'check', help: help(g), disabled: g.already }));
  const initial = Object.fromEntries(groups.map(g => [g.id, !g.already]));
  const f = form(fields, initial, {
    submit: 'Zapsat vybrané', submitIcon: 'check',
    onSubmit: async v => {
      const chosen = groups.filter(g => v[g.id] && !g.already).map(g => g.id);
      if (!chosen.length) { toast('Nic není vybrané.', 'warn'); return; }
      const r = await api.post(`/zdravi/import/${imp.id}/potvrdit`, { groups: chosen });
      f.markSaved();
      const done = [r.events ? plural(r.events, 'událost', 'události', 'událostí') : null, r.vaccinations ? plural(r.vaccinations, 'očkování', 'očkování', 'očkování') : null, r.labs ? plural(r.labs, 'výsledek', 'výsledky', 'výsledků') : null].filter(Boolean);
      const msg = [done.length ? `Zapsáno: ${done.join(', ')}` : null, r.cancelled ? `zrušeno podle opravy: ${plural(r.cancelled, 'návštěva', 'návštěvy', 'návštěv')}` : null].filter(Boolean).join('; ');
      toast(msg ? `${msg[0].toUpperCase()}${msg.slice(1)}.` : 'Nic nového k zapsání.', 'good');
      go(href('zdravi', 'osa'));
    },
  });
  const sk = imp.skipped ?? {};
  const all = on => { f.set(Object.fromEntries(groups.map(g => [g.id, on && !g.already]))); f.dirty = true; };
  mount(root,
    notice('Návrh z importu. Zkontrolujte, co se má zapsat; nic se neuloží bez potvrzení.', { tone: 'ai', icon: 'upload' }),
    card(`Nalezeno: ${plural(groups.length, 'záznam', 'záznamy', 'záznamů')}`, { icon: 'upload', meta: imp.format === 'fhir' ? 'Balíček FHIR (JSON)' : 'Tabulka CSV' },
      h('p.help', [
        `Řádků v souboru: ${imp.rows}.`,
        sk.zvlastni ? ` Vynecháno ${plural(sk.zvlastni, 'řádek', 'řádky', 'řádků')} kapitace, poplatků nebo léků z lékárny (nejsou to návštěvy).` : '',
        sk.opravy ? ` Opravené nebo zrušené výkony: ${sk.opravy}.` : '',
        sk.duplicity ? ` Už zapsané z dřívějška: ${sk.duplicity}.` : '',
        imp.groups.length > groups.length ? ` Ukazuje se prvních ${groups.length}.` : '',
      ].join('')),
      h('div.row', button('Vybrat vše', { size: 'sm', onclick: () => all(true) }), button('Zrušit výběr', { size: 'sm', onclick: () => all(false) })),
      f,
      h('div.row', button('Zahodit návrh', { kind: 'danger', icon: 'trash', onclick: async () => {
        if (!(await ask('Zahodit návrh importu?', 'Nic z něj se nezapíše. Soubor můžete nahrát znovu.', { ok: 'Zahodit', danger: true }))) return;
        await api.post(`/zdravi/import/${imp.id}/zahodit`);
        f.markSaved();
        go(href('zdravi', 'osa'));
      } }))));
}

/* ───────────── registrace ───────────── */

registerPage({
  id: 'zdravi', label: 'Zdraví', icon: 'zdravi', group: 'zdravi', comp: 'private',
  subs: [
    { id: 'prehled', label: 'Přehled', render: renderPrehled },
    { id: 'osa', label: 'Časová osa', render: renderOsa },
    { id: 'leky', label: 'Léky', render: renderLeky },
    { id: 'vysledky', label: 'Výsledky', render: renderVysledky },
    { id: 'prevence', label: 'Prevence', render: renderPrevence },
    { id: 'denik', label: 'Deník', render: renderDenik },
    { id: 'k-lekari', label: 'K lékaři', render: renderKLekari },
    { id: 'karta', label: 'Nouzová karta', render: renderKarta },
  ],
  badge: async () => (await api.get('/zdravi/pocet', { background: true }))?.n ?? null,
});
