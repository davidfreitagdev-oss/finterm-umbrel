// Zdraví → K lékaři (list A4 s podklady, funguje bez AI; AI jen navrhne otázky) a Nouzová karta
// (karta do peněženky, list na lednici a obrázek na zamykací obrazovku; QR kód nese jen text karty, žádnou adresu).
import { h, mount } from '../core/dom.js';
import { fmt, plural, dayKey } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, kv, button, iconButton, notice, empty, list, row, table, form, modal, toast, errorText, aiBadge, sheet, printSheets, badge } from '../core/ui.js';
import { qrSvg } from '../core/qr.js';
import { lockScreenImage, saveLockScreenImage } from '../core/wallpaper.js';
import { refresh, href, go, routeExists } from '../core/router.js';
import { TEXT, labValue, limitsText, aiSuggestions, plainDate, footer, trash } from './zdravi-spolecne.js';

/* ───────────── K lékaři ───────────── */

const INCLUDE = [['meds', 'Léky'], ['allergies', 'Alergie'], ['diagnoses', 'Diagnózy'], ['labs', 'Poslední výsledky'], ['diary', 'Příznaky z deníku'], ['timeline', 'Průběh obtíží']];

function prepForm(prep) {
  let m;
  const inc = prep?.include ?? {};
  const f = form([
    { name: 'reason', label: 'Proč jdete k lékaři', type: 'textarea', rows: 3, required: true, maxLength: 2000, full: true, placeholder: 'např. bolesti hlavy poslední tři týdny' },
    { name: 'date', label: 'Datum návštěvy', type: 'date' },
    { name: 'doctor', label: 'Lékař', maxLength: 200 },
    { name: 'specialty', label: 'Odbornost', maxLength: 120, placeholder: 'např. neurologie', help: 'Příznaky z deníku se vezmou od poslední návštěvy stejné odbornosti.' },
    { type: 'section', label: 'Co dát na list' },
    ...INCLUDE.map(([k, label]) => ({ name: `inc_${k}`, label, type: 'check' })),
  ], { ...(prep ?? {}), ...Object.fromEntries(INCLUDE.map(([k]) => [`inc_${k}`, inc[k] ?? true])) }, {
    layout: 'grid', submit: prep ? 'Uložit' : 'Připravit podklad', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const body = { reason: v.reason, date: v.date, doctor: v.doctor, specialty: v.specialty, include: Object.fromEntries(INCLUDE.map(([k]) => [k, !!v[`inc_${k}`]])) };
      const saved = prep ? await api.put(`/zdravi/k-lekari/${prep.id}`, { ...body, rev: prep.rev }) : await api.post('/zdravi/k-lekari', body);
      m.close(saved);
    },
  });
  m = modal(prep ? 'Upravit návštěvu' : 'Návštěva lékaře', f, { size: 'wide' });
  m.closed.then(r => { if (r) go(href('zdravi', 'k-lekari', r.id)); });
}

function visitSheet(d) {
  const { prep, person, summary: s } = d;
  const inc = prep.include ?? {};
  const p = s.profile;
  const sec = (title, ...body) => [h('h4', title), ...body];
  const items = (arr, f, none) => (arr.length ? h('ul', arr.map(x => h('li', f(x)))) : h('p', none));
  const allergies = p.allergies.length ? p.allergies.map(a => [a.name, a.reaction].filter(Boolean).join(' – ')).join(', ') : p.allergiesNone ? 'žádné známé' : 'neuvedeno';
  return sheet({ format: 'a4', title: 'K návštěvě lékaře', meta: [person.name, person.birthDate && `nar. ${plainDate(person.birthDate)}`, person.insurer].filter(Boolean).join(' · ') || null, foot: `${TEXT.results} Připraveno ${plainDate(s.today)}.` },
    h('p', [prep.date && `Návštěva ${plainDate(prep.date)}`, prep.doctor, prep.specialty].filter(Boolean).join(' · ') || null),
    sec('Důvod návštěvy', h('p', prep.reason)),
    inc.meds !== false ? sec('Užívané léky', items(s.meds, m => [m.name, m.dose, m.schedule].filter(Boolean).join(', '), s.medsNone ? 'žádné' : 'neuvedeno')) : null,
    inc.allergies !== false ? sec('Alergie', h('p', allergies)) : null,
    inc.diagnoses !== false ? sec('Trvalé diagnózy', items(p.diagnoses, x => [x.code, x.name].filter(Boolean).join(' '), 'neuvedeno')) : null,
    inc.labs !== false && s.labs.length ? sec('Poslední výsledky (12 měsíců)', items(s.labs.slice(0, 10), l => `${plainDate(l.date)} ${l.name}: ${labValue(l) ?? '–'}${limitsText(l) ? ` (mez ${limitsText(l)})` : ''}${l.outOfRange ? ' – mimo mez' : ''}${l.flag ? ` [${l.flag}]` : ''}`, '')) : null,
    inc.diary !== false && s.diary.entries ? sec(`Příznaky od ${plainDate(s.diary.since)} (${plural(s.diary.entries, 'zápis', 'zápisy', 'zápisů')} v deníku)`,
      items(s.diary.symptoms, x => `${x.name}: ${plural(x.days, 'den', 'dny', 'dní')}${x.maxSeverity === 3 ? ', nejvýš silné' : x.maxSeverity === 2 ? ', nejvýš střední' : ', mírné'}`, 'bez zapsaných příznaků'),
      s.diary.pain.days ? h('p', `Bolest: nejvýš ${s.diary.pain.max}/10, průměr ${fmt.num(s.diary.pain.avg, 1)}/10 (${plural(s.diary.pain.days, 'den', 'dny', 'dní')}).`) : null) : null,
    inc.timeline !== false && prep.timeline?.length ? sec('Průběh obtíží', items(prep.timeline, t => [t.date, t.text].filter(Boolean).join(' – '), '')) : null,
    sec('Otázky', prep.questions?.length ? h('ol', prep.questions.map(q => h('li', q))) : h('p', '…'), h('p.sheet-line', ' '), h('p.sheet-line', ' ')));
}

async function renderPrep(root, { signal, header, id }) {
  const d = await api.get(`/zdravi/k-lekari/${encodeURIComponent(id)}/podklad`, { signal });
  if (signal.aborted) return;
  const prep = d.prep;
  header.title(prep.doctor || prep.specialty ? `K lékaři: ${prep.doctor ?? prep.specialty}` : 'K lékaři');
  header.sub(prep.date ? fmt.day(prep.date) : null);
  const a4 = visitSheet(d);
  header.actions(button('Všechny návštěvy', { icon: 'left', href: href('zdravi', 'k-lekari') }), button('Vytisknout', { kind: 'primary', icon: 'print', onclick: () => printSheets(a4) }));
  const sug = aiSuggestions(prep);
  const fresh = sug.questions.filter(q => !(prep.questions ?? []).some(x => x.toLowerCase() === q.toLowerCase()));
  const take = async (questions, timeline = []) => { await api.post(`/zdravi/k-lekari/${prep.id}/prevzit`, { questions, timeline }); toast('Převzato do podkladu.', 'good'); refresh(); };
  const removeQ = async i => { await api.put(`/zdravi/k-lekari/${prep.id}`, { rev: prep.rev, questions: prep.questions.filter((_, j) => j !== i) }); refresh(); };
  const qInput = form([{ name: 'q', label: 'Nová otázka', maxLength: 500, placeholder: 'Na co se chcete zeptat' }], {}, {
    submit: 'Přidat otázku', submitIcon: 'plus',
    onSubmit: async v => { if (!v.q) return; await api.post(`/zdravi/k-lekari/${prep.id}/prevzit`, { questions: [v.q], timeline: [] }); refresh(); },
  });
  let aiBox;
  if (sug.status === 'ceka' || sug.status === 'bezi') aiBox = notice('AI počítač připravuje návrh otázek. Stránku můžete zavřít, návrh tu počká.', { tone: 'ai' });
  else if (sug.status === 'chyba') aiBox = notice(`Návrh se nepodařil${sug.error ? `: ${sug.error}` : '.'} Otázky můžete napsat sami.`, { tone: 'warn' });
  else if (sug.questions.length || sug.timeline.length) {
    aiBox = h('div.col',
      h('div.row', aiBadge(), sug.model ? h('span.muted', sug.model) : null),
      notice(TEXT.ai, { tone: 'ai' }),
      fresh.length ? list(fresh, q => row({ title: q, end: button('Převzít', { size: 'sm', icon: 'plus', onclick: () => take([q]) }) })) : h('p.help', 'Navržené otázky už máte v podkladu.'),
      sug.timeline.length ? h('div.col', h('h3', 'Navržený průběh obtíží'), list(sug.timeline, t => row({ title: t.text, sub: t.date, end: button('Převzít', { size: 'sm', icon: 'plus', onclick: () => take([], [t]) }) }))) : null,
      fresh.length > 1 ? h('div.row', button('Převzít všechny otázky', { size: 'sm', onclick: () => take(fresh) })) : null);
  }
  const aiAction = d.ai ? button(sug.status ? 'Navrhnout znovu' : 'Navrhnout otázky', { icon: 'cpu', onclick: async () => {
    try { await api.post(`/zdravi/k-lekari/${prep.id}/ai`); toast('Úloha je zařazená pro AI počítač.', 'info'); refresh(); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
  } }) : null;
  mount(root,
    h('div.grid.g2',
      h('div.col',
        card('Otázky na lékaře', { icon: 'note', meta: prep.questions?.length ? plural(prep.questions.length, 'otázka', 'otázky', 'otázek') : null },
          list(prep.questions ?? [], (q, i) => row({ title: q, end: iconButton('trash', `Odebrat otázku: ${q}`, { size: 'sm', onclick: () => removeQ(i) }) }), { empty: 'Zatím žádné otázky. Napište, na co se nechcete zapomenout zeptat.' }),
          qInput),
        card('Návrh od AI', { icon: 'cpu', actions: aiAction ? [aiAction] : null },
          aiBox ?? (d.ai
            ? h('p.help', 'AI počítač navrhne otázky podle vašich léků, diagnóz, posledních výsledků a deníku. Návrh si projdete a převezmete jen to, co chcete.')
            : notice('Po připojení AI počítače vám navrhne otázky podle vašich záznamů. Podklad i bez něj funguje celý.', { tone: 'info', action: routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { size: 'sm', href: '#/nastaveni/ai' }) : null }))),
        card('Návštěva', { icon: 'doctor', actions: [button('Upravit', { size: 'sm', icon: 'edit', onclick: () => prepForm(prep) })] },
          kv([['Důvod', prep.reason], ['Datum', prep.date ? fmt.date(prep.date) : null], ['Lékař', prep.doctor ?? null], ['Odbornost', prep.specialty ?? null]]),
          h('div.row',
            prep.done ? badge('proběhla', 'good') : button('Návštěva proběhla', { size: 'sm', icon: 'check', onclick: async () => { await api.put(`/zdravi/k-lekari/${prep.id}`, { rev: prep.rev, done: true }); refresh(); } }),
            button('Smazat', { size: 'sm', kind: 'danger', icon: 'trash', onclick: async () => { if (await trash(`/zdravi/k-lekari/${prep.id}`, 'přípravu')) go(href('zdravi', 'k-lekari')); } })))),
      card('Náhled listu', { icon: 'print' }, h('div.sheets', a4), h('p.help', 'Tiskne se na jednu stranu A4. Co na listu bude, upravíte tlačítkem Upravit.'))),
    footer());
}

export async function renderKLekari(root, ctx) {
  const { signal, params, header } = ctx;
  if (params.id === 'nova') { prepForm(null); }
  else if (params.id) return renderPrep(root, { signal, header, id: params.id });
  const preps = await api.get('/zdravi/k-lekari', { signal });
  if (signal.aborted) return;
  header.actions(button('Připravit návštěvu', { kind: 'primary', icon: 'plus', onclick: () => prepForm(null) }));
  mount(root,
    card('Návštěvy lékaře', { icon: 'doctor' },
      table([
        { key: 'date', label: 'Datum', render: r => (r.date ? fmt.date(r.date) : null), value: r => r.date },
        { key: 'who', label: 'Lékař', primary: true, render: r => r.doctor ?? r.specialty ?? 'Návštěva', value: r => r.doctor ?? r.specialty },
        { key: 'reason', label: 'Důvod' },
        { key: 'state', label: 'Stav', render: r => (r.done ? badge('proběhla', 'good') : aiSuggestions(r).questions.length ? aiBadge('návrh otázek') : null), sort: false },
      ], preps, {
        sort: { key: 'date', dir: 'desc' }, href: r => href('zdravi', 'k-lekari', r.id), caption: 'Návštěvy lékaře',
        empty: empty('Zatím žádná příprava', 'Vyberte lékaře a důvod. Sestaví se jedna strana A4 s léky, alergiemi, diagnózami, posledními výsledky a příznaky od minula; otázky dopíšete.', { label: 'Připravit návštěvu', icon: 'plus', onclick: () => prepForm(null) }),
      })),
    footer());
}

/* ───────────── Nouzová karta ───────────── */

const CARD_FIELDS = [
  ['name', 'Jméno'], ['birthDate', 'Datum narození'], ['insurer', 'Pojišťovna'], ['allergies', 'Alergie'], ['diagnoses', 'Závažné nemoci'],
  ['meds', 'Užívané léky'], ['implants', 'Implantáty a přístroje'], ['bloodType', 'Krevní skupina'], ['pregnant', 'Těhotenství'],
  ['donor', 'Dárcovství'], ['wishes', 'Dříve vyslovené přání'], ['note', 'Další údaje pro záchranáře'], ['contacts', 'Kontakty pro případ nouze'], ['gp', 'Praktický lékař'],
];
const QR_SOFT = 300;

/** Řádky karty podle výběru: přední strana (zdravotní údaje) a zadní (kontakty). */
export function cardContent(p, meds, sel) {
  const front = [], back = [];
  const on = k => sel[k] !== false;
  if (on('name') && p.name) front.push(`${p.name}${on('birthDate') && p.birthDate ? `, nar. ${plainDate(p.birthDate)}` : ''}`);
  else if (on('birthDate') && p.birthDate) front.push(`Narozen(a) ${plainDate(p.birthDate)}`);
  if (on('allergies')) front.push(`Alergie: ${p.allergies?.length ? p.allergies.map(a => (a.reaction ? `${a.name} (${a.reaction})` : a.name)).join(', ') : p.allergiesNone ? 'žádné známé' : 'neuvedeno'}`);
  if (on('diagnoses') && p.diagnoses?.length) front.push(`Nemoci: ${p.diagnoses.map(x => x.name).join(', ')}`);
  if (on('meds')) front.push(`Léky: ${meds.length ? meds.map(m => [m.name, m.dose].filter(Boolean).join(' ')).join(', ') : p.medsNone ? 'žádné' : 'neuvedeno'}`);
  if (on('implants') && p.implants?.length) front.push(`Implantáty: ${p.implants.map(x => x.name).join(', ')}`);
  if (on('bloodType') && p.bloodType) front.push(`Krevní skupina: ${p.bloodType}${p.bloodTypeSource || p.bloodTypeDate ? ` (${[p.bloodTypeSource, p.bloodTypeDate && plainDate(p.bloodTypeDate)].filter(Boolean).join(', ')})` : ''}`);
  if (on('pregnant') && p.pregnant) front.push('Těhotná');
  if (on('donor') && p.donor) front.push(`Dárcovství: ${p.donor}`);
  if (on('wishes') && p.wishes) front.push(`Přání: ${p.wishes}`);
  if (on('note') && p.emergencyNote) front.push(p.emergencyNote);
  if (on('insurer') && p.insurer) front.push(`Pojišťovna: ${p.insurer}`);
  if (on('contacts')) for (const c of p.contacts ?? []) back.push(`${c.relation ? `${c.relation}: ` : ''}${c.name}${c.phone ? ` ${c.phone}` : ''}`);
  if (on('gp') && (p.gp?.name || p.gp?.phone)) back.push(`Praktický lékař: ${[p.gp.name, p.gp.phone].filter(Boolean).join(' ')}`);
  if (p.reviewedAt) back.push(`Údaje ověřeny ${plainDate(p.reviewedAt)}`);
  return { front, back, qr: ['NOUZOVÁ KARTA', ...front, ...back].join('\n') };
}

function cardSheets(c, withQr) {
  let qr = null, qrError = null;
  if (withQr) { try { qr = qrSvg(c.qr, { level: 'Q', label: 'QR kód s textem karty' }); } catch (e) { qrError = e.message; } }
  const front = sheet({ format: 'card', title: 'NOUZOVÁ KARTA' }, h('div', { class: qr ? 'sheet-grid' : null }, h('div', c.front.length ? c.front.map(l => h('p', l)) : h('p', 'Doplňte údaje v profilu.')), qr));
  const back = sheet({ format: 'card', title: 'V NOUZI KONTAKTUJTE' }, c.back.length ? c.back.map(l => h('p', l)) : h('p', 'Doplňte kontakt pro případ nouze.'), h('p', 'Tísňové volání 155 nebo 112'));
  const a4 = sheet({ format: 'a4', title: 'Nouzové informace', foot: 'Při ohrožení života volejte 155 nebo 112.' },
    h('div', { class: qr ? 'sheet-grid' : null }, h('div', h('h4', 'Zdravotní údaje'), h('ul', c.front.map(l => h('li', l))), h('h4', 'Kontakty'), h('ul', c.back.map(l => h('li', l)))), qr ? qr.cloneNode(true) : null));
  return { front, back, a4, qrError };
}

export async function renderKarta(root, { signal }) {
  const d = await api.get('/zdravi/karta', { signal });
  if (signal.aborted) return;
  const p = d.profile;
  const sel = { ...Object.fromEntries(CARD_FIELDS.map(([k]) => [k, true])), ...(p.card?.fields ?? {}) };
  let withQr = p.card?.qr !== false;
  const preview = h('div.col'), lockBox = h('div.lockimg');
  let previewUrl = null, current = null;
  const draw = () => {
    const c = cardContent(p, d.meds, sel);
    const s = cardSheets(c, withQr);
    current = { c, s };
    const bytes = new TextEncoder().encode(c.qr).length;
    mount(preview, h('div.sheets', s.front, s.back),
      withQr ? h('p.help', `QR kód obsahuje jen text karty (${plural(c.qr.length, 'znak', 'znaky', 'znaků')}), žádnou adresu. Kdo ho naskenuje, přečte ho bez aplikace.`) : null,
      withQr && c.qr.length > QR_SOFT && !s.qrError ? notice(`Text má víc než ${QR_SOFT} znaků; z malého tisku se QR kód může číst hůř. Zkuste vynechat méně důležité údaje.`, { tone: 'warn' }) : null,
      s.qrError ? notice(`${s.qrError} (${bytes} B)`, { tone: 'bad' }) : null);
  };
  const fieldsForm = form([
    ...CARD_FIELDS.map(([k, label]) => ({ name: k, label, type: 'check' })),
    { name: 'qr', label: 'QR kód s textem karty', type: 'check', help: 'Obsah QR kódu není šifrovaný: kdo kartu najde, přečte ho.' },
  ], { ...sel, qr: withQr }, {
    layout: 'grid', submit: 'Uložit výběr',
    onChange: v => { for (const [k] of CARD_FIELDS) sel[k] = !!v[k]; withQr = !!v.qr; draw(); },
    onSubmit: async v => {
      await api.put('/zdravi/profil', { rev: p.rev, card: { fields: Object.fromEntries(CARD_FIELDS.map(([k]) => [k, !!v[k]])), qr: !!v.qr } });
      toast('Výběr je uložený.', 'good');
      refresh();
    },
  });
  draw();
  const lockOpts = () => ({ title: 'NOUZOVÁ KARTA', lines: [...current.c.front, ...current.c.back], qr: withQr ? current.c.qr : null });
  const showLock = async () => {
    try {
      const blob = await lockScreenImage(lockOpts());
      if (previewUrl) api.revoke(previewUrl);
      previewUrl = api.objectUrl(blob);
      mount(lockBox, h('img', { src: previewUrl, alt: 'Náhled obrázku na zamykací obrazovku s nouzovými údaji', width: 1170, height: 2532 }));
    } catch (e) { toast(e instanceof RangeError ? e.message : 'Obrázek se nepodařilo vytvořit.', 'bad'); }
  };
  signal.addEventListener('abort', () => { if (previewUrl) api.revoke(previewUrl); }, { once: true });
  const missing = [!p.name && 'jméno', !p.allergiesNone && !(p.allergies ?? []).length && 'alergie', !(p.contacts ?? []).length && 'kontakt pro případ nouze'].filter(Boolean);

  mount(root,
    notice(TEXT.emergency, { tone: 'warn', title: 'Tísňové volání:', action: h('div.row', button('Volat 155', { href: 'tel:155', icon: 'alert' }), button('Volat 112', { href: 'tel:112' })) }),
    missing.length ? notice(`Na kartě chybí: ${missing.join(', ')}. Prázdné alergie se tisknou jako „neuvedeno“, ne jako „žádné“.`, { tone: 'warn', action: button('Doplnit profil', { size: 'sm', href: href('zdravi', 'prehled', 'profil') }) }) : null,
    h('div.grid.g2',
      card('Karta do peněženky', { icon: 'print', actions: [button('Vytisknout kartu', { kind: 'primary', icon: 'print', onclick: () => printSheets(current.s.front, current.s.back) })] },
        preview, h('p.help', 'Tiskne se na A4 ve skutečné velikosti 85,6 × 54 mm, přední a zadní strana vedle sebe k přeložení.')),
      card('Co bude na kartě', { icon: 'edit' }, fieldsForm)),
    h('div.grid.g2',
      card('Obrázek na zamykací obrazovku', { icon: 'camera', actions: [button('Uložit obrázek', { kind: 'primary', icon: 'download', onclick: async () => { try { await saveLockScreenImage(lockOpts()); } catch (e) { toast(e instanceof RangeError ? e.message : 'Obrázek se nepodařilo vytvořit.', 'bad'); } } })] },
        h('div.row', button('Ukázat náhled', { icon: 'eye', onclick: showLock })), lockBox,
        h('p.help', 'Obrázek si v telefonu nastavte jako tapetu zamykací obrazovky. Horní část zůstává volná pro hodiny.'),
        h('p.help', 'Vyplňte i Zdravotní údaje v iPhonu (aplikace Zdraví) nebo Nouzové informace v Androidu: záchranář je zobrazí i u zamčeného telefonu.')),
      card('List A4 na lednici', { icon: 'print', actions: [button('Vytisknout list', { icon: 'print', onclick: () => printSheets(current.s.a4) })] },
        h('p', 'Stejné údaje větším písmem na jednu stranu A4.'),
        kv([['Údaje naposledy ověřeny', p.reviewedAt ? fmt.date(p.reviewedAt) : null]]),
        h('div.row', button('Údaje jsou aktuální', { icon: 'check', onclick: async () => { await api.put('/zdravi/profil', { rev: p.rev, reviewedAt: dayKey() }); toast('Datum ověření je uložené.', 'good'); refresh(); } })),
        h('p.help', 'Datum ověření se tiskne na kartu. Údaje kontrolujte aspoň jednou za rok a po každé změně léků.'))),
    footer());
}
