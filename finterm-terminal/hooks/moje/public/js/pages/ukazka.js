// Ukázka prvků rozhraní s vymyšlenými daty. Zobrazí se jen s ?ukazka=1 v adrese; slouží autorům stránek a testům vzhledu.
import { h, mount } from '../core/dom.js';
import { fmt, addDays, dayKey } from '../core/fmt.js';
import { api, ApiError, ConflictError } from '../core/api.js';
import {
  card, stat, statRow, kv, badge, aiBadge, button, iconButton, menu, notice, empty, list, row, table, form, modal, ask, toast, tabs, seg, chips,
  progress, fileDrop, reader, review, lineChart, barChart, stackedBars, spark, heatStrip, copyButton, sheet, printSheets, searchField, loading,
  collapse, calClass,
} from '../core/ui.js';
import { qrSvg } from '../core/qr.js';
import { lockScreenImage, saveLockScreenImage } from '../core/wallpaper.js';
import { registerPage } from '../core/router.js';
import { sudo } from '../core/lock.js';

const today = dayKey();
const days = n => Array.from({ length: n }, (_, i) => addDays(today, i - n + 1));
// deterministický „náhodný“ průběh, aby snímky byly stále stejné
const wave = (i, base, amp, k = 1) => Math.round((base + amp * Math.sin(i / (3 * k)) + (amp / 3) * Math.cos(i * 1.7)) * 10) / 10;

const LETTER = `Vážená paní Ukázková,

na základě kontroly ze dne 3. 11. posíláme výsledky krevních testů. Hodnota glukózy nalačno 6,1 mmol/l je nad horní mezí (3,9–5,6). Ostatní výsledky jsou v referenčním rozmezí.

Doporučujeme kontrolu za 3 měsíce, tedy v únoru. Objednat se můžete na čísle uvedeném na webu ordinace.

> Dne 2. 11. jste napsala:
> Dobrý den, posílám dotaz k výsledkům.

S pozdravem
MUDr. Jana Ukázková
Poliklinika Vymyšlená`;

const REPLY = 'Dobrý den, děkuji za výsledky. Na kontrolu se objednám na [doplnit datum]. S pozdravem';

// vymyšlené položky kalendáře: den od pondělí tohoto týdne a tón z CAL_TONES (barva jen přes calClass, nikdy objekt style)
const CAL_DEMO = [
  { d: 1, time: '9:00', t: 'Porada', tone: 'accent' }, { d: 3, time: '14:30', t: 'Zubař', tone: 'c5' }, { d: 3, t: 'Splatnost nájmu', tone: 'amber' },
  { d: 3, t: 'Vrátit knihu', tone: 'muted', done: true }, { d: 3, t: 'Návrh z e-mailu', tone: 'ai' }, { d: 8, time: '7:12', t: 'Vlak do Brna', tone: 'c3' },
];
const WD = ['Po', 'Út', 'St', 'Čt', 'Pá', 'So', 'Ne'];

/** Třídy kalendáře z app.css (ROZHRANI kap. 6): dva týdny mřížky měsíce a tři dny pohledu na týden. */
function kalendar() {
  const mon = addDays(today, -((new Date(`${today}T12:00:00`).getDay() + 6) % 7));
  const compact = matchMedia('(max-width: 760px)').matches;
  const itemsOf = i => CAL_DEMO.filter(x => x.d === i);
  const dot = x => h('span.cal-dot', { class: calClass(x.tone) });
  const cells = Array.from({ length: 14 }, (_, i) => {
    const day = addDays(mon, i), its = itemsOf(i);
    const marks = compact
      ? (its.length ? h('span.cal-dots', { 'aria-hidden': 'true' }, its.map(dot)) : null)
      : [...its.slice(0, 2).map(x => h('span.cal-label', { class: x.done && 'is-done', 'aria-hidden': 'true' }, dot(x), ' ', x.time ? `${x.time} ` : '', x.t)),
        its.length > 2 ? h('span.cal-label.is-more', { 'aria-hidden': 'true' }, `+ ${its.length - 2} další`) : null];
    return h('button.cal-cell', { type: 'button', class: i === 13 && 'is-out', 'aria-pressed': String(day === today), 'aria-label': `${fmt.day(day)}, ${its.length ? `${its.length} položky` : 'nic'}` },
      h('span.cal-num', { class: day === today && 'is-today' }, String(Number(day.slice(8)))), marks);
  });
  const week = [1, 2, 3].map(i => {
    const day = addDays(mon, i), its = itemsOf(i), id = `uk-cal-${i}`;
    return h('section.cal-day', { 'aria-labelledby': id }, h('h3.cal-day-h', { id }, fmt.day(day)),
      its.length ? h('div.cal-stack', its.map(x => h('button.cal-item', { type: 'button', class: calClass(x.tone), onclick: () => toast(x.t) },
        h('span.cal-item-w', h('span.cal-dot'), x.time ?? 'celý den'), h('span.cal-item-t', x.t)))) : h('p.cal-none', 'Nic'));
  });
  return [
    h('div.row', h('h2.cal-title', fmt.month(mon)), seg([{ id: 'm', label: 'Měsíc' }, { id: 't', label: 'Týden' }], 'm', () => {}, { label: 'Zobrazení kalendáře', size: 'sm' })),
    h('div.cal-grid', { role: 'group', 'aria-label': 'Ukázka mřížky měsíce' }, WD.map(w => h('div.cal-wd', { 'aria-hidden': 'true' }, w)), cells),
    h('div.cal-week', week),
  ];
}

function prvky() {
  return [
    statRow(
      stat('Klidový tep', 58, 'medián 60 za 60 dní', { unit: 'tepů/min', spark: spark(days(14).map((d, i) => wave(i, 58, 3)), { label: 'Klidový tep za 14 dní' }) }),
      stat('Spánek', fmt.dur(452), 'včera 23:10–7:02'),
      stat('Kroky', null, 'zařízení se dnes neozvalo'),
      stat('Účty k úhradě', fmt.money(2480), '2 do pátku', { tone: 'warn' })),
    h('div.grid.g2',
      card('Tlačítka a štítky', { icon: 'star', actions: [button('Hlavní akce', { kind: 'primary', icon: 'plus' })] },
        h('div.row', button('Obyčejné'), button('Nebezpečné', { kind: 'danger', icon: 'trash' }), button('Tiché', { kind: 'ghost' }), button('Odkaz', { kind: 'link' }), iconButton('edit', 'Upravit'), button('Pracuji', { busy: true })),
        h('div.row', button('Malé', { size: 'sm' }), button('Zakázané', { disabled: true }), menu([{ label: 'Upravit', icon: 'edit', onclick: () => toast('Upravit') }, { label: 'Kopírovat', icon: 'copy', onclick: () => toast('Kopírovat') }, null, { label: 'Smazat', icon: 'trash', danger: true, onclick: () => toast('Smazat') }])),
        h('div.row', badge('neutrální'), badge('informace', 'info'), badge('v pořádku', 'good'), badge('blíží se', 'warn'), badge('po termínu', 'bad'), aiBadge())),
      card('Údaje', { icon: 'user', meta: 'kv()' },
        kv([['Lékař', 'MUDr. Jana Ukázková'], ['Datum návštěvy', fmt.date(addDays(today, -12))], ['Další kontrola', fmt.rel(addDays(today, 70))], ['Pojišťovna', null]]))),
    h('div.grid.g2',
      card('Upozornění', { icon: 'info' },
        notice('Výsledky jsou přehled vašich záznamů, ne lékařské hodnocení.'),
        notice('Účet od dodavatele má jiné číslo účtu než minule. Zkontrolujte ho.', { tone: 'warn', title: 'Pozor:' }),
        notice('Import se zastavil: počáteční zůstatek a pohyby nedávají konečný zůstatek.', { tone: 'bad', action: button('Podrobnosti', { size: 'sm' }) }),
        notice('Záloha je stažená.', { tone: 'good' })),
      card('Seznam', { icon: 'ukoly' },
        list([
          { t: 'Zaplatit zálohu na elektřinu', s: 'splatnost pátek', m: fmt.money(1850) },
          { t: 'Prodloužit občanský průkaz', s: 'platí do 14. 3.', m: 'za 83 dní' },
          { t: 'Odpovědět na dotaz k výsledkům', s: 'Pošta', m: 'včera' },
        ], x => row({ title: x.t, sub: x.s, meta: x.m, href: '#/ukazka/prvky', icon: 'clock' })))),
    h('div.grid.g2',
      card('Přepínače', { icon: 'filter' },
        tabs([{ id: 'a', label: 'K vyřízení', count: 3 }, { id: 'b', label: 'Čeká na odpověď' }, { id: 'c', label: 'Vše' }], 'a', id => toast(`Záložka ${id}`)),
        h('div.row', seg([{ id: 'm', label: 'Měsíc' }, { id: 't', label: 'Týden' }, { id: 's', label: 'Seznam' }], 't', () => {}, { label: 'Zobrazení kalendáře' })),
        chips([{ id: 'p', label: 'Pošta', count: 4 }, { id: 'u', label: 'Účty', count: 2 }, { id: 'z', label: 'Zdraví' }], ['p'], () => {}, { label: 'Zdroj' }),
        searchField({ placeholder: 'Hledat v seznamu' }),
        progress(0.62, { label: 'Ukázka průběhu' }), progress(null, { label: 'Neurčitý průběh' })),
      card('Prázdný stav a načítání', { icon: 'dokumenty' },
        empty('Zatím žádné dokumenty', 'Nahrajte první zprávu od lékaře nebo fakturu. Text se přečte, když je připojený AI počítač; bez něj dokument uložíte a popíšete ručně.', { label: 'Nahrát dokument', icon: 'upload' }),
        loading('Načítám dokumenty…'))),
    h('div.grid.g2',
      card('Sbalitelný blok', { icon: 'info', meta: 'collapse()' },
        collapse('Jak se počítá obvyklé rozpětí', h('p', 'Medián posledních 30 dní a kolem něj rozpětí, do kterého spadá většina vašich hodnot. Je to přehled vašich záznamů, ne lékařská mez.')),
        collapse('Starší záznamy (3)', list(['12. 10. Kontrola', '3. 9. Odběr krve', '20. 6. Očkování'], t => row({ title: t, icon: 'clock' })), { open: true })),
      card('Kalendář', { icon: 'kalendar', meta: 'třídy cal-* a calClass()' }, ...kalendar())),
  ];
}

function formulare() {
  const f = form([
    { type: 'section', label: 'Nový účet k úhradě', help: 'Ukázka: pole „Částka“ vrátí chybu ze serveru, když zadáte víc než 100 000.' },
    { name: 'vendor', label: 'Dodavatel', required: true, placeholder: 'např. Vodárny Ukázkov' },
    { name: 'amount', label: 'Částka', type: 'money', required: true, currencies: ['CZK', 'EUR'] },
    { name: 'due', label: 'Splatnost', type: 'date', required: true },
    { name: 'vs', label: 'Variabilní symbol', inputmode: 'numeric', maxLength: 10, help: 'Jen číslice, nejvýš 10.' },
    { name: 'category', label: 'Kategorie', type: 'select', options: ['Bydlení', 'Energie', 'Pojištění', 'Ostatní'] },
    { name: 'tags', label: 'Štítky', type: 'tags', options: ['domácnost', 'auto', 'zdraví'] },
    { name: 'repeat', label: 'Opakuje se každý měsíc', type: 'check', help: 'Hlídač zdražení pak porovná další platby.' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, full: true, when: v => v.category === 'Ostatní' },
  ], { amount: null, currency: 'CZK', category: 'Energie', tags: ['domácnost'] }, {
    layout: 'grid', submit: 'Uložit účet', cancel: 'Zrušit', onCancel: () => toast('Zrušeno'),
    onSubmit: async v => {
      await new Promise(r => setTimeout(r, 400));
      if (v.amount > 100_000) throw new ApiError('Částka je mimo obvyklé rozpětí tohoto dodavatele', { status: 422, code: 'INVALID', field: 'amount' });
      if (v.vs && !/^\d{1,10}$/.test(v.vs)) throw new ApiError('Variabilní symbol smí obsahovat jen číslice', { status: 422, code: 'INVALID', field: 'vs' });
      toast(`Uloženo: ${v.vendor}, ${fmt.money(v.amount, v.currency)}`, 'good');
    },
  });
  const conflict = form([{ name: 'title', label: 'Název úkolu', required: true }], { title: 'Objednat kontrolu' }, {
    submit: 'Uložit', onSubmit: async () => { throw new ConflictError(); }, onConflict: () => { toast('Načtena aktuální verze', 'info'); },
  });
  return h('div.grid.g2',
    card('Formulář s chybami ze serveru', { icon: 'edit' }, f),
    h('div.col',
      card('Souběžná změna (409)', { icon: 'refresh' }, h('p', 'Uložení vždy narazí na novější verzi záznamu, jako když ho mezitím změníte v telefonu.'), conflict),
      card('Nahrání souborů', { icon: 'upload' }, fileDrop({ multiple: true, accept: 'application/pdf,image/*', hint: 'PDF nebo fotky, nejvýš 40 MB', onFiles: files => toast(`Vybráno: ${files.map(x => x.name).join(', ')}`) }))));
}

function tabulky() {
  const rows = [
    { date: addDays(today, -1), name: 'Lékárna U Ukázky', cat: 'Zdraví', amount: -389.5, note: 'léky' },
    { date: addDays(today, -2), name: 'Supermarket Vymyšlený', cat: 'Potraviny', amount: -1240.3, note: null },
    { date: addDays(today, -3), name: 'Výplata', cat: 'Příjem', amount: 42_000, note: 'mzda' },
    { date: addDays(today, -5), name: 'Vodárny Ukázkov', cat: 'Bydlení', amount: -860, note: 'záloha' },
    { date: addDays(today, -6), name: 'Kavárna Na Rohu', cat: 'Restaurace', amount: -128, note: null },
    { date: addDays(today, -8), name: 'Elektrárny Příklad', cat: 'Energie', amount: -1850, note: 'záloha' },
    { date: addDays(today, -9), name: 'Pojišťovna Ukázka', cat: 'Pojištění', amount: -1120, note: 'auto' },
  ];
  return card('Pohyby', { icon: 'vydaje', meta: 'řazení podle sloupců, na telefonu karty' },
    table([
      { key: 'name', label: 'Protistrana', primary: true },
      { key: 'date', label: 'Datum', render: r => fmt.date(r.date), value: r => r.date },
      { key: 'cat', label: 'Kategorie', render: r => badge(r.cat) },
      { key: 'note', label: 'Poznámka', hideOnCard: true },
      { key: 'amount', label: 'Částka', num: true, render: r => fmt.money(r.amount) },
    ], rows, { sort: { key: 'date', dir: 'desc' }, onRow: r => toast(`Otevřít ${r.name}`), limit: 5, caption: 'Poslední pohyby' }));
}

function grafy() {
  const d60 = days(60);
  const lab = ['2025-02-10', '2025-06-02', '2025-10-20', '2026-03-03', '2026-07-14', '2026-11-03'].map((d, i) => [d, [5.1, 5.4, null, 5.6, 5.9, 6.1][i]]);
  const months = ['čvc', 'srp', 'zář', 'říj', 'lis', 'pro'];
  return [
    h('div.grid.g2',
      card('Glukóza nalačno', { icon: 'lab', meta: 'mmol/l, meze z laboratorní zprávy' },
        lineChart({ series: [{ name: 'Glukóza', points: lab }], ref: { lo: 3.9, hi: 5.6 }, unit: 'mmol/l', label: 'Glukóza nalačno', height: 220 }),
        h('p.help', 'Přehled vašich záznamů, ne lékařské hodnocení.')),
      card('Klidový a průměrný tep', { icon: 'pulse', meta: '60 dní' },
        lineChart({ series: [{ name: 'Klidový tep', points: d60.map((d, i) => [d, i === 20 || i === 21 ? null : wave(i, 59, 3)]) }, { name: 'Průměrný tep', points: d60.map((d, i) => [d, wave(i, 71, 5, 2)]), dash: true }], unit: 'tepů/min', label: 'Klidový a průměrný tep', height: 220 }))),
    h('div.grid.g2',
      card('Výdaje podle kategorií', { icon: 'vydaje', meta: 'listopad' },
        barChart({ items: [{ label: 'Bydlení', value: 14200 }, { label: 'Potraviny', value: 8930 }, { label: 'Doprava', value: 3120 }, { label: 'Restaurace', value: 2480 }, { label: 'Zdraví', value: 1190 }, { label: 'Ostatní', value: null }], unit: 'Kč', format: v => fmt.num(v, 0), label: 'Výdaje podle kategorií' })),
      card('Kroky po dnech', { icon: 'walk', meta: 'posledních 14 dní' },
        barChart({ items: days(14).map((d, i) => ({ label: fmt.dayShort(d), value: i === 6 ? null : Math.round(wave(i, 7800, 2600) / 10) * 10 })), unit: 'kroků', format: v => fmt.num(v, 0), ref: { value: 8000, label: 'cíl' }, label: 'Kroky po dnech', horizontal: false }))),
    h('div.grid.g2',
      card('Výdaje po měsících', { icon: 'prehledy' },
        stackedBars({ labels: months, series: [{ name: 'Bydlení', values: [14200, 14200, 14200, 14600, 14600, 14600] }, { name: 'Potraviny', values: [8100, 9400, 7700, 8800, 8930, 4100] }, { name: 'Doprava', values: [2900, 4100, 3300, 2700, 3120, 1500] }, { name: 'Ostatní', values: [3900, 2100, 5200, 3300, 3670, null] }], unit: 'Kč', format: v => fmt.num(v, 0), label: 'Výdaje po měsících podle kategorií' })),
      card('Spánek', { icon: 'moon', meta: 'hodin za noc, 4 měsíce' },
        heatStrip({ days: Object.fromEntries(days(120).map((d, i) => [d, i % 17 === 5 ? null : Math.round(wave(i, 7, 1.1) * 10) / 10])), unit: 'h', format: v => fmt.num(v, 1), label: 'Délka spánku po dnech' }))),
  ];
}

function cteni() {
  return h('div.grid.g2',
    card('Zpráva od lékaře', { icon: 'dokumenty', meta: 'reader() s hledáním' }, reader(LETTER, { title: 'Výsledky krevních testů', meta: `Poliklinika Vymyšlená · ${fmt.date(addDays(today, -12))}`, find: true, highlight: ['6,1 mmol/l'] })),
    card('Návrh odpovědi', { icon: 'posta', actions: [copyButton(REPLY)] }, reader(REPLY), h('p.help', 'Místo označené jako [doplnit …] je potřeba vyplnit před odesláním.')));
}

function kontrola() {
  return review({
    title: 'Zpráva z laboratoře',
    source: { text: LETTER, title: 'Výsledky krevních testů', meta: 'Poliklinika Vymyšlená · strana 1 z 1' },
    fields: [
      { name: 'date', label: 'Datum vyšetření', type: 'date', value: addDays(today, -48), evidence: '3. 11.' },
      { name: 'doctor', label: 'Lékař', value: 'MUDr. Jana Ukázková' },
      { name: 'facility', label: 'Zařízení', value: 'Poliklinika Vymyšlená' },
      { name: 'followUp', label: 'Další kontrola', type: 'date', value: null, unsure: true, evidence: 'za 3 měsíce' },
    ],
    groups: [
      { name: 'labs', title: 'Glukóza nalačno', optional: true, fields: [{ name: 'value', label: 'Hodnota', type: 'number', unit: 'mmol/l', value: 6.1, evidence: '6,1 mmol/l' }, { name: 'range', label: 'Referenční meze', value: '3,9–5,6', unsure: true, evidence: '3,9–5,6' }] },
    ],
    onSubmit: async v => { toast(`Potvrzeno: ${Object.keys(v).length} údajů zapsáno`, 'good'); },
    onReject: async () => { toast('Návrh zahozen'); },
  });
}

function tisk() {
  const card1 = sheet({ format: 'card', title: 'NOUZOVÁ KARTA' },
    h('div.sheet-grid', h('div', h('p', h('b', 'Jana Ukázková'), ' · nar. 1980'), h('p', 'Krevní skupina: A+'), h('p', 'Alergie: penicilin (otok)'), h('p', 'Léky: žádné trvalé')), qrSvg('NOUZOVÁ KARTA\nJana Ukázková, nar. 1980\nKrevní skupina A+\nAlergie: penicilin (otok)', { level: 'Q', label: 'QR kód s textem karty' })));
  const card2 = sheet({ format: 'card', title: 'KONTAKTY' }, h('p', 'Partner: +420 000 000 000'), h('p', 'Praktický lékař: MUDr. Příklad'), h('p.muted', 'Vymyšlená data pro ukázku.'));
  const a4 = sheet({ format: 'a4', title: 'Na návštěvu lékaře', meta: `Připraveno ${fmt.date(today)}` }, h('h4', 'Důvod návštěvy'), h('p', 'Kontrola glukózy po 3 měsících.'), h('h4', 'Léky'), h('p', 'žádné'), h('h4', 'Otázky'), h('ul', h('li', 'Je potřeba upravit jídelníček?'), h('li', 'Kdy příští odběr?')));
  const lockOpts = { title: 'NOUZOVÁ KARTA', lines: ['Jana Ukázková, nar. 1980', 'Krevní skupina: A+', 'Alergie: penicilin (otok)', 'Kontakt: +420 000 000 000'], qr: 'NOUZOVÁ KARTA\nJana Ukázková, nar. 1980\nKrevní skupina A+\nAlergie: penicilin (otok)' };
  const preview = h('div.lockimg');
  let previewUrl = null;
  const showPreview = async () => {
    const blob = await lockScreenImage(lockOpts);
    if (previewUrl) api.revoke(previewUrl);
    previewUrl = api.objectUrl(blob);
    mount(preview, h('img', { src: previewUrl, alt: 'Náhled obrázku na zamykací obrazovku: nouzová karta s QR kódem', width: 1170, height: 2532 }));
  };
  return h('div.grid.g2',
    card('Karta do peněženky', { icon: 'print', actions: [button('Vytisknout kartu', { kind: 'primary', icon: 'print', onclick: () => printSheets(card1, card2) })] }, h('div.sheets', card1, card2), h('p.help', 'Tiskne se na A4 v reálné velikosti 85,6 × 54 mm, líc a rub vedle sebe k přeložení. QR kód obsahuje jen text karty.')),
    card('List A4', { icon: 'print', actions: [button('Vytisknout', { icon: 'print', onclick: () => printSheets(a4) })] }, a4),
    card('Obrázek na zamykací obrazovku', { icon: 'camera', actions: [button('Uložit obrázek', { kind: 'primary', icon: 'download', onclick: () => saveLockScreenImage(lockOpts) })] },
      h('div.row', button('Ukázat náhled', { onclick: showPreview })), preview,
      h('p.help', 'PNG v rozlišení telefonu; horní třetina zůstává volná pro hodiny. Na telefonu se obrázek otevře a uložíte ho do fotek, odkud ho nastavíte jako tapetu zamykací obrazovky.')));
}

function okna() {
  return h('div.grid.g2',
    card('Dialogy', { icon: 'info' },
      h('div.row',
        button('Okno s formulářem', { onclick: () => { let m; const f = form([{ name: 'title', label: 'Název', required: true }, { name: 'note', label: 'Poznámka', type: 'textarea' }], {}, { submit: 'Přidat', onSubmit: async () => { m.close(); toast('Přidáno', 'good'); }, cancel: 'Zrušit', onCancel: () => m.close() }); m = modal('Nový úkol', f); } }),
        button('Potvrzení', { onclick: async () => toast((await ask('Přesunout do koše?', 'Záznam půjde 30 dní obnovit.', { ok: 'Přesunout', danger: true })) ? 'Přesunuto' : 'Ponecháno') }),
        button('Potvrdit heslem', { icon: 'key', onclick: async () => toast((await sudo()) ? 'Potvrzeno na 5 minut' : 'Nepotvrzeno', 'info') })),
      h('p.help', 'Esc i klik mimo okno se nejdřív zeptají, když je ve formuláři rozepsaný text. Fokus zůstává uvnitř okna.')),
    card('Oznámení', { icon: 'bell' },
      h('div.row',
        button('Informace', { onclick: () => toast('Kalendář se načetl.') }),
        button('Úspěch', { onclick: () => toast('Uloženo.', 'good') }),
        button('Varování', { onclick: () => toast('Google vyžaduje nové připojení.', 'warn') }),
        button('Oznámení s akcí', { onclick: () => toast('Úkol je v koši.', 'info', { action: { label: 'Vrátit', onclick: () => toast('Vráceno', 'good') } }) })),
      copyButton('Text ke zkopírování, i bez HTTPS: žluťoučký kůň')));
}

if (new URLSearchParams(location.search).has('ukazka')) {
  registerPage({
    id: 'ukazka', label: 'Ukázka prvků', icon: 'star', group: 'nastaveni', wide: false,
    subs: [
      { id: 'prvky', label: 'Prvky', render: root => mount(root, prvky()) },
      { id: 'formulare', label: 'Formuláře', render: root => mount(root, formulare()) },
      { id: 'tabulky', label: 'Tabulky', render: root => mount(root, tabulky()) },
      { id: 'grafy', label: 'Grafy', render: root => mount(root, grafy()) },
      { id: 'cteni', label: 'Čtení', render: root => mount(root, cteni()) },
      { id: 'kontrola', label: 'Návrh AI', render: root => mount(root, kontrola()) },
      { id: 'tisk', label: 'Tisk a QR', render: root => mount(root, tisk()) },
      { id: 'okna', label: 'Okna', render: root => mount(root, okna()) },
    ],
  });
}
