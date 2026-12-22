// Nastavení → Kalendáře: připojení odkazu iCal, kalendáře Google a místního kalendáře, obnovení, úpravy a odpojení.
// Tajná adresa iCal se po uložení už nikdy nezobrazí (server ji vrací jen jako {set:true}); odpojení chce heslo.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, notice, empty, list, row, modal, form, ask, toast, menu, badge, seg, deferred, loading, errorText, calClass } from '../core/ui.js';
import { routeExists } from '../core/router.js';
import { registerSettings } from './nastaveni.js';

const COLORS = [['c1', 'Modrá'], ['c2', 'Oranžová'], ['c3', 'Zelená'], ['c4', 'Žlutá'], ['c5', 'Růžová'], ['c6', 'Fialová']];
const KIND = { google: 'Google Kalendář', ical: 'Odkaz iCal', mistni: 'Místní kalendář' };
const REFRESH_TIMEOUT = 125_000;
// barva kalendáře jen ze sady tříd (calClass), ne libovolná hodnota z dat
const swatch = c => h('span.dot.is-cal', { class: calClass(c), 'aria-hidden': 'true' });

function stateBadge(c) {
  if (c.running) return badge('Načítám…', 'info');
  if (c.kind === 'mistni') return null;
  if (!c.enabled) return badge('Vypnutý', 'neutral');
  if (c.state === 'chyba') return badge('Chyba', 'bad');
  if (c.state === 'ceka') return badge('Čeká na načtení', 'info');
  return badge('Načteno', 'good');
}

function details(c) {
  if (c.kind === 'mistni') return 'Události zapsané přímo v aplikaci';
  return [
    KIND[c.kind],
    c.lastOk ? `načteno ${fmt.rel(c.lastOk)}` : 'zatím nenačteno',
    c.state === 'ok' || c.count ? plural(c.count ?? 0, 'událost', 'události', 'událostí') : null,
  ].filter(Boolean).join(' · ');
}

/** Načte kalendář hned (čeká na rozbor, nejvýš 2 minuty) a řekne výsledek. */
async function refreshNow(c, reload) {
  const r = await api.post(`/kalendar/kalendare/${encodeURIComponent(c.id)}/obnovit`, {}, { timeout: REFRESH_TIMEOUT });
  if (r.running) toast('Načítání ještě běží. Výsledek uvidíte za chvíli.', 'info');
  else if (r.state === 'chyba') toast(`Kalendář „${r.name}“ se nenačetl: ${r.error?.message ?? 'neznámá chyba'}`, 'bad');
  else toast(`Kalendář „${r.name}“ je načtený (${plural(r.count ?? 0, 'událost', 'události', 'událostí')}).`, 'good');
  reload();
}

function editCalendar(c, reload) {
  let m;
  const fields = [
    { name: 'name', label: 'Název', required: true, maxLength: 80 },
    { name: 'color', label: 'Barva', type: 'select', required: true, options: COLORS.map(([value, label]) => ({ value, label })) },
    { name: 'enabled', label: 'Zobrazovat a načítat', type: 'check', help: 'Vypnutý kalendář se nenačítá a jeho události se neukazují.' },
    c.kind === 'ical' ? { name: 'url', label: 'Nová adresa kalendáře', type: 'url', placeholder: 'https://…', help: 'Uloženou adresu aplikace nezobrazuje. Vyplňte jen tehdy, když jste adresu u poskytovatele změnili.' } : null,
  ].filter(Boolean);
  const f = form(fields, { name: c.name, color: c.color, enabled: c.enabled, url: null }, {
    submit: 'Uložit', cancel: 'Zrušit', onCancel: () => m.close(), success: 'Kalendář je uložený.',
    onSubmit: async v => {
      const body = { rev: c.rev, name: v.name, color: v.color, enabled: !!v.enabled };
      if (c.kind === 'ical') body.url = v.url ? v.url : { set: true };
      const saved = await api.put(`/kalendar/kalendare/${encodeURIComponent(c.id)}`, body);
      m.close(true);
      if (c.kind !== 'mistni' && (v.url || (saved.enabled && !c.enabled))) refreshNow(saved, reload).catch(e => { if (!isQuiet(e)) toast(errorText(e), 'bad'); });
      reload();
    },
  });
  m = modal(`Upravit: ${c.name}`, f, { size: 'narrow' });
}

async function disconnect(c, reload) {
  const local = c.kind === 'mistni';
  const ok = await ask(local ? 'Smazat místní kalendář?' : 'Odpojit kalendář?',
    local ? `Natrvalo se smažou i všechny události zapsané v kalendáři „${c.name}“. Vrátit je pak nepůjde.`
      : `Kalendář „${c.name}“ zmizí z aplikace i s načtenými událostmi. U poskytovatele se nic nesmaže${c.kind === 'ical' ? ' a uložená adresa se zapomene' : ''}.`,
    { ok: local ? 'Smazat' : 'Odpojit', danger: true });
  if (!ok) return;
  await api.del(`/kalendar/kalendare/${encodeURIComponent(c.id)}`);
  toast(local ? 'Kalendář je smazaný.' : 'Kalendář je odpojený.', 'good');
  reload();
}

// ───────────── přidání ─────────────

function addIcal(reload) {
  let f;
  f = form([
    { name: 'name', label: 'Název', required: true, maxLength: 80, placeholder: 'např. Rodina' },
    { name: 'url', label: 'Adresa kalendáře (iCal)', type: 'url', required: true, placeholder: 'https://…', full: true, help: 'Adresa začíná https:// nebo webcal:// a obvykle končí .ics.' },
  ], {}, {
    layout: 'grid', submit: 'Připojit a načíst', submitIcon: 'link',
    onSubmit: async v => {
      const c = await api.post('/kalendar/kalendare', { kind: 'ical', name: v.name, url: v.url });
      f.markSaved();
      f.set({});
      reload();
      await refreshNow(c, reload);
    },
  });
  return [
    h('ol.steps',
      h('li', 'Google: otevřete Kalendář Google na počítači → ozubené kolo → Nastavení → vlevo vyberte kalendář → Integrovat kalendář → zkopírujte „Tajná adresa ve formátu iCal“.'),
      h('li', 'Seznam, Outlook a jiné: při sdílení kalendáře zvolte odkaz pro čtení (ICS, iCal nebo webcal) a zkopírujte ho.'),
      h('li', 'Vložte adresu sem. Načítá se každou půlhodinu, velký kalendář může poprvé trvat až dvě minuty.')),
    notice('Kdo tajnou adresu zná, vidí celý kalendář. Aplikace ji uloží šifrovaně, nikde ji neukáže a posílá ji jen poskytovateli kalendáře. Když adresu u poskytovatele zrušíte (v Googlu tlačítkem Resetovat), vložte sem novou.', { tone: 'warn', title: 'Adresa je tajná.' }),
    f,
  ];
}

function addGoogle(reload, signal) {
  return deferred(async s => {
    const g = await api.get('/kalendar/google', { signal: s });
    if (!g.available) return notice('Připojení ke Googlu v této instalaci chybí. Použijte místo toho tajnou adresu iCal.', { tone: 'info' });
    if (!g.connected) {
      return notice(['Napřed v Nastavení → Google připojte kalendář (oprávnění jen ke čtení událostí a seznamu kalendářů). Pak tu vyberete, které kalendáře se mají načítat. ', g.error ?? ''], {
        tone: 'info', title: 'Google zatím není připojený.', action: routeExists('nastaveni', 'google') ? button('Připojit Google', { href: '#/nastaveni/google', icon: 'link' }) : null,
      });
    }
    if (!g.calendars.length) return notice('Účet Google nemá žádný kalendář, který by šel číst.', { tone: 'info' });
    let f;
    f = form([
      { name: 'googleId', label: 'Kalendář Google', type: 'select', required: true, options: g.calendars.map(c => ({ value: c.id, label: c.primary ? `${c.name} (hlavní)` : c.name })) },
      { name: 'name', label: 'Název v aplikaci', maxLength: 80, help: 'Bez vyplnění se použije název z Googlu.' },
    ], { googleId: g.calendars.find(c => c.primary)?.id ?? g.calendars[0].id }, {
      layout: 'grid', submit: 'Připojit a načíst', submitIcon: 'link',
      onSubmit: async v => {
        const name = v.name ?? g.calendars.find(c => c.id === v.googleId)?.name ?? 'Google';
        const c = await api.post('/kalendar/kalendare', { kind: 'google', name: name.slice(0, 80), googleId: v.googleId });
        f.markSaved();
        reload();
        await refreshNow(c, reload);
      },
    });
    return [h('p.help', 'Opakované události rozbalí Google sám; změny se načítají každou půlhodinu, celé okno jednou denně.'), f];
  }, { signal, label: 'Zjišťuji připojení ke Googlu…' });
}

function addLocal(reload) {
  let f;
  f = form([{ name: 'name', label: 'Název', required: true, maxLength: 80, placeholder: 'např. Domácnost' }], {}, {
    submit: 'Vytvořit', submitIcon: 'plus', success: 'Místní kalendář je vytvořený.',
    onSubmit: async v => {
      await api.post('/kalendar/kalendare', { kind: 'mistni', name: v.name });
      f.markSaved();
      f.set({});
      reload();
    },
  });
  return [h('p.help', 'Místní kalendář je jen v aplikaci, nic se nikam neposílá. První se vytvoří sám, když zapíšete událost.'), f];
}

registerSettings({
  module: 'kalendar',
  id: 'kalendare', label: 'Kalendáře', icon: 'kalendar', description: 'Google, odkazy iCal a místní kalendáře',
  async render(root, { signal }) {
    const listBox = h('div');
    const addBox = h('div');
    const extraBox = h('div.col');
    let way = 'ical';

    async function reload() {
      let data, settings;
      try {
        [data, settings] = await Promise.all([api.get('/kalendar/kalendare', { signal }), api.get('/nastaveni', { signal })]);
      } catch (e) {
        if (isQuiet(e) || signal.aborted) return;
        throw e;
      }
      if (signal.aborted) return;
      const items = data.items;
      mount(listBox,
        card('Připojené kalendáře', { icon: 'kalendar', meta: items.length ? plural(items.length, 'kalendář', 'kalendáře', 'kalendářů') : null },
          list(items, c => row({
            title: [swatch(c.color), ' ', c.name, ' ', stateBadge(c)],
            sub: [details(c), c.state === 'chyba' && c.error ? h('span.sub-line.is-bad', c.error.message) : null,
              c.warnings?.length ? h('span.sub-line', `Upozornění při čtení: ${c.warnings.slice(0, 3).join('; ')}`) : null],
            end: menu([
              c.kind !== 'mistni' ? { label: 'Načíst teď', icon: 'refresh', onclick: () => refreshNow(c, reload) } : null,
              { label: 'Upravit', icon: 'edit', onclick: () => editCalendar(c, reload) },
              null,
              { label: c.kind === 'mistni' ? 'Smazat' : 'Odpojit', icon: 'trash', danger: true, onclick: () => disconnect(c, reload) },
            ].filter((x, i, a) => x !== null || (i > 0 && a[i - 1] !== null)), { label: `Akce kalendáře ${c.name}` }),
          }), { empty: empty('Zatím žádný kalendář', 'Připojte níže tajnou adresu iCal nebo kalendář Google. Pak uvidíte schůzky v Kalendáři a ty dnešní a zítřejší i v přehledu Dnes.') })));
      mount(extraBox,
        card('Vaše e-mailové adresy', { icon: 'user' },
          h('p.help', 'Podle nich se v kalendářích iCal poznají pozvánky, které jste odmítli: ukážou se přeškrtnuté a nepočítají se do přehledu Dnes. U kalendáře Google to není potřeba.'),
          form([{ name: 'emails', label: 'Adresy', type: 'tags', placeholder: 'jan@example.com a Enter' }], { emails: settings.kalendar?.emails ?? [] }, {
            submit: 'Uložit adresy', success: 'Adresy jsou uložené. Projeví se při dalším načtení kalendářů.',
            onSubmit: async v => { await api.put('/nastaveni', { kalendar: { emails: v.emails ?? [] } }); },
          })),
        data.tzdata ? h('p.help', `Data časových pásem v aplikaci: ${data.tzdata}.`) : null);
    }

    function drawAdd() {
      const body = way === 'google' ? addGoogle(reload, signal) : way === 'mistni' ? addLocal(reload) : addIcal(reload);
      mount(addBox, card('Přidat kalendář', { icon: 'plus' },
        seg([{ id: 'ical', label: 'Odkaz iCal' }, { id: 'google', label: 'Google' }, { id: 'mistni', label: 'Místní' }], way, id => { way = id; drawAdd(); }, { label: 'Druh kalendáře' }),
        body));
    }

    mount(root, h('div', loading()));
    await reload();
    if (signal.aborted) return;
    drawAdd();
    mount(root, listBox, addBox, extraBox);
  },
});
