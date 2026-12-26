// Obálka pro blízké: co mají vědět, kdyby se vám něco stalo. Zobrazí se a vytiskne jen po potvrzení heslem.
// Hesla a záchranný klíč do ní nepatří; text, který tak vypadá, stránka hned označí a server ho odmítne nebo nechá potvrdit.
import { h, mount } from '../core/dom.js';
import { fmt } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, kv, button, menu, notice, form, ask, toast, sheet, printSheets } from '../core/ui.js';
import { registerPage, refresh } from '../core/router.js';
import { sudo } from '../core/lock.js';
import { secretHints } from './obalka-tajne.js';

const INTRO = 'Co mají vaši blízcí vědět, kdyby se vám něco stalo: kde najdou záchranný klíč, důležité smlouvy, účty a pojištění, co udělat s digitálními účty, vaše přání a koho kontaktovat. Obálku vytisknete a uložíte na místo, o kterém blízcí vědí.';
const NO_SECRETS = 'Hesla, PIN ani záchranný klíč do obálky nepište. Napište, kde jsou uložené (třeba „v trezoru v ložnici“) nebo kdo je zná.';

/** List k tisku: jen vyplněné části, datum tisku, žádná hesla. */
function printable(data, sections, day) {
  const parts = sections.filter(s => data?.sections?.[s.id]?.trim()).map(s => [
    h('h4', s.label),
    data.sections[s.id].split('\n').map(l => (l.trim() ? h('p', l) : null)),
  ]);
  return sheet({ format: 'a4', title: 'Obálka pro blízké', meta: `Vytištěno ${fmt.date(day)}`, foot: 'Hesla ani záchranný klíč v obálce nejsou. Obsah je dobré jednou ročně zkontrolovat.' },
    parts.length ? parts : h('p', 'Obálka zatím nic neobsahuje.'));
}

function statusList(stav) {
  return kv([
    ['Vyplněná', stav.filled ? 'ano' : 'zatím ne'],
    ['Naposledy zkontrolovaná', stav.reviewedAt ? fmt.date(stav.reviewedAt) : null],
    ['Další kontrola', stav.reviewDue ? fmt.withRel(stav.reviewDue, ', ') : null],
    ['Naposledy vytištěná', stav.printedAt ? fmt.date(stav.printedAt) : null],
  ]);
}

function lockedView(root, stav) {
  const open = button('Otevřít obálku', {
    kind: 'primary', icon: 'unlock',
    onclick: async () => { if (await sudo({ reason: 'Obálka obsahuje citlivé údaje. Potvrďte heslem, že jste to vy; potvrzení platí 5 minut.' })) refresh(); },
  });
  mount(root, h('div.grid.g2',
    card('Obálka pro blízké', { icon: 'family', actions: [open] },
      h('p', INTRO),
      notice('Obálka se zobrazí jen po zadání hesla, a to i v odemčené aplikaci.', { icon: 'lock' }),
      statusList(stav)),
    card('Co do obálky nepatří', { icon: 'shield' },
      h('p', NO_SECRETS),
      h('p.help', 'Záchranný klíč k aplikaci patří vytištěný na bezpečné místo; do obálky napište, kde je. Obálka nenahrazuje závěť.'))));
}

function editor(root, data, stav, { header }) {
  const rec = data.data;
  const first = !rec;
  const value = Object.fromEntries(data.sections.map(s => [s.id, rec?.sections?.[s.id] ?? null]));
  if (first) {
    if (data.suggestions.kontakty.length) value.kontakty = data.suggestions.kontakty.join('\n');
    if (data.suggestions.smlouvy.length) value.smlouvy = data.suggestions.smlouvy.join('\n');
  }
  const warnBox = h('div.col', { 'aria-live': 'polite' });
  const showHints = v => {
    // stejná pravidla jako na serveru, jen bez kontroly součtu klíče: varuje i před klíčem rozepsaným přes víc řádků
    const found = data.sections.flatMap(s => secretHints(v[s.id]).map(x => ({ ...x, label: s.label })));
    mount(warnBox, found.map(x => notice(x.kind === 'klic'
      ? `Část „${x.label}“, ${x.line}. řádek: vypadá to jako záchranný klíč. Klíč sem nepište, napište jen, kde je uložený.`
      : `Část „${x.label}“, ${x.line}. řádek: vypadá to jako heslo nebo PIN. Hesla do obálky nepatří.`, { tone: 'warn' })));
  };
  let f;
  const save = async (v, confirm = false) => {
    try {
      await api.put('/obalka', { sections: v, rev: rec?.rev ?? null, confirm });
    } catch (e) {
      if (e.code === 'HESLO' && !confirm) {
        if (await ask('Uložit i text, který vypadá jako heslo?', `${e.message} Pokud to heslo ani PIN není, můžete pokračovat.`, { ok: 'Uložit přesto' })) return save(v, true);
      }
      throw e;
    }
    f.markSaved();
    toast('Obálka je uložená. Za rok vám připomeneme, ať ji zkontrolujete.', 'good');
    refresh();
    return undefined;
  };
  f = form(data.sections.map(s => ({ name: s.id, label: s.label, type: 'textarea', rows: s.id === 'smlouvy' || s.id === 'kontakty' ? 6 : 4, maxLength: 8000, help: s.help, full: true })), value, {
    id: 'obalka-form', submit: 'Uložit obálku', submitIcon: 'check',
    onChange: v => showHints(v),
    onSubmit: v => save(v),
    extra: warnBox,
  });
  showHints(value);

  /** Doplní řádky z návrhu, které v části ještě nejsou. */
  const append = (name, lines) => {
    const ta = f.querySelector(`textarea[name="${name}"]`);
    const have = new Set(ta.value.split('\n').map(l => l.trim()));
    const add = lines.filter(l => !have.has(l.trim()));
    if (!add.length) { toast('Vše už v obálce je.', 'info'); return; }
    ta.value = [ta.value.replace(/\s+$/, ''), ...add].filter(Boolean).join('\n');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    toast(`Doplněno ${add.length} ${add.length === 1 ? 'řádek' : add.length < 5 ? 'řádky' : 'řádků'}.`, 'good');
  };

  const printBtn = button('Vytisknout obálku', {
    icon: 'print',
    onclick: async () => {
      if (f.dirty && !(await ask('Vytisknout uloženou verzi?', 'Rozepsané změny se do tisku nedostanou, dokud je neuložíte.', { ok: 'Vytisknout uloženou' }))) return;
      const r = await api.post('/obalka/tisk');
      printSheets(printable(r.data, r.sections, r.today));
    },
  });
  header.actions(menu([
    { label: 'Obálka je aktuální', icon: 'check', disabled: !rec, onclick: async () => { await api.post('/obalka/zkontrolovano'); toast('Zapsáno. Další kontrola za rok.', 'good'); refresh(); } },
    null,
    { label: 'Smazat obálku', icon: 'trash', danger: true, disabled: !rec, onclick: async () => {
      if (!(await ask('Smazat obálku?', 'Obsah obálky se smaže a nepůjde obnovit. Vytištěné kopie zničte sami.', { ok: 'Smazat', danger: true }))) return;
      await api.del('/obalka');
      toast('Obálka je smazaná.', 'info');
      refresh();
    } },
  ], { label: 'Další akce s obálkou' }));

  const fromProfile = data.suggestions.kontakty.length
    ? button('Doplnit kontakty ze zdravotního profilu', { icon: 'user', onclick: () => append('kontakty', data.suggestions.kontakty) })
    : null;
  const fromDocs = data.suggestions.smlouvy.length
    ? button('Doplnit smlouvy z Dokumentů', { icon: 'dokumenty', onclick: () => append('smlouvy', data.suggestions.smlouvy) })
    : null;
  const helpers = [
    fromProfile, fromDocs,
    !data.moduly.zdravi ? h('p.help', 'S modulem Zdraví se sem dají převzít nouzové kontakty a praktický lékař.') : null,
    data.moduly.zdravi && !data.suggestions.kontakty.length ? h('p.help', 'Ve zdravotním profilu zatím nejsou nouzové kontakty; po doplnění je sem převezmete jedním tlačítkem.') : null,
    !data.moduly.dokumenty ? h('p.help', 'S modulem Dokumenty se sem dá převzít seznam smluv, pojistek a dokladů.') : null,
  ];

  mount(root,
    notice(NO_SECRETS, { tone: 'warn', title: 'Pozor:' }),
    first && (value.kontakty || value.smlouvy) ? notice('Předvyplnili jsme kontakty ze zdravotního profilu a seznam smluv z Dokumentů. Zkontrolujte je, doplňte a uložte.', { tone: 'info' }) : null,
    h('div.grid.g2',
      card('Obsah obálky', { icon: 'family', meta: rec ? `uloženo ${fmt.dateTime(rec.updatedAt)}` : 'zatím neuloženo' }, f),
      h('div.col',
        card('Převzít z aplikace', { icon: 'link' }, h('div.col', helpers)),
        card('Tisk', { icon: 'print', actions: [printBtn] },
          h('p', 'Vytiskne se uložená verze s dnešním datem. Obálku uložte na místo, o kterém blízcí vědí.'),
          rec ? h('div.sheets', printable(rec, data.sections, data.today)) : h('p.muted', 'Nejdřív obálku uložte.')),
        card('Kontrola jednou ročně', { icon: 'clock' },
          statusList({ ...stav, filled: !!rec }),
          data.moduly.terminy ? h('p.help', 'Připomínka kontroly je v Termínech a přijde i upozornění. V Termínech je jen věta „Zkontrolovat obálku pro blízké“, nic z obsahu.')
            : h('p.help', 'Připomínku kontroly ukáže stránka Dnes. S modulem Úkoly přibude i v Termínech s upozorněním do telefonu.')))));
}

registerPage({
  id: 'obalka', label: 'Obálka pro blízké', icon: 'family', group: 'domacnost', comp: 'private',
  async render(root, { signal, header }) {
    const content = api.get('/obalka', { signal, sudo: false });
    content.catch(() => {});
    const stav = await api.get('/obalka/stav', { signal });
    let data;
    try {
      data = await content;
    } catch (e) {
      if (e.code === 'SUDO') { if (!signal.aborted) lockedView(root, stav); return; }
      if (isQuiet(e)) return;
      throw e;
    }
    if (signal.aborted) return;
    editor(root, data, stav, { header });
  },
});
