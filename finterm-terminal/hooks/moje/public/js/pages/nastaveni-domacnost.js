// Nastavení → Domácnost: adresa a dlouhodobý token Home Assistantu (uložení a odpojení s heslem a záznamem v auditu),
// zkouška spojení a výběr hodnot. Adresu a token čte i mění jen /api/domacnost/pripojeni, ne obecné /api/nastaveni.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, form, notice, badge, ask, toast, empty, deferred, searchField, chips } from '../core/ui.js';
import { refresh } from '../core/router.js';
import { registerSettings } from './nastaveni.js';

const DEFAULT_URL = 'http://10.21.0.1:8123';
const MAX = 60;
const SHOW = 150;
const DOMAIN = {
  sensor: 'Čidla s hodnotou', binary_sensor: 'Čidla zapnuto/vypnuto', switch: 'Spínače', light: 'Světla', climate: 'Topení a klima', cover: 'Žaluzie a vrata',
  lock: 'Zámky', person: 'Osoby', device_tracker: 'Polohy zařízení', weather: 'Počasí', sun: 'Slunce', media_player: 'Přehrávače', input_boolean: 'Pomocné přepínače',
  input_number: 'Pomocná čísla', automation: 'Automatizace', update: 'Aktualizace', zone: 'Zóny', fan: 'Ventilátory', vacuum: 'Vysavače', alarm_control_panel: 'Alarm',
};
const valueText = e => (e.value !== null ? `${fmt.num(e.value)}${e.unit ? ` ${e.unit}` : ''}` : e.text ?? '');

function picker(data, current) {
  const known = new Map(data.items.map(e => [e.id, e]));
  let selected = current.map(e => e.id);
  const labels = new Map(current.map(e => [e.id, e.label ?? null]));
  let q = '', domains = [];
  const wrap = h('div.col');
  const listBox = h('div.col');
  const meta = h('p.help', { 'aria-live': 'polite' });
  const counts = {};
  for (const e of data.items) counts[e.domain] = (counts[e.domain] ?? 0) + 1;
  const domainIds = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);

  const toggle = (id, on) => {
    selected = on ? [...selected.filter(x => x !== id), id] : selected.filter(x => x !== id);
    wrap.dataset.unsaved = '1';
    draw();
  };
  function draw() {
    const n = q.trim().toLowerCase();
    const missing = selected.filter(id => !known.has(id)).map(id => ({ id, name: labels.get(id) || id, domain: id.split('.')[0], value: null, text: 'v Home Assistantu nenalezeno' }));
    const match = e => (!domains.length || domains.includes(e.domain)) && (!n || `${e.name} ${e.id}`.toLowerCase().includes(n));
    const all = [...missing, ...data.items].filter(match);
    // vybrané nahoře, ať je vidět, co se zobrazí
    all.sort((a, b) => Number(selected.includes(b.id)) - Number(selected.includes(a.id)));
    const full = selected.length >= MAX;
    mount(listBox,
      all.length ? all.slice(0, SHOW).map(e => {
        const on = selected.includes(e.id);
        return h('label.chk', h('input', { type: 'checkbox', checked: on, disabled: !on && full, onchange: ev => toggle(e.id, ev.target.checked) }),
          h('span', e.name, h('span.muted', ` · ${e.id}${valueText(e) ? ` · ${valueText(e)}` : ''}`)));
      }) : h('p.muted', 'Nic tomu neodpovídá.'),
      all.length > SHOW ? h('p.help', `Zobrazeno ${SHOW} z ${all.length}. Upřesněte hledání.`) : null);
    meta.textContent = `Vybráno ${selected.length} z nejvýš ${MAX}.${full ? ' Víc dlaždic se nevejde; nejdřív některou odeberte.' : ''}`;
  }
  const save = button('Uložit výběr', {
    kind: 'primary', icon: 'check',
    onclick: async () => {
      const r = await api.put('/domacnost/vyber', { entities: selected.map(id => ({ id, label: labels.get(id) ?? null })) });
      delete wrap.dataset.unsaved;
      toast(`Výběr je uložený: ${plural(r.entities.length, 'hodnota', 'hodnoty', 'hodnot')}.`, 'good');
    },
  });
  draw();
  mount(wrap,
    data.error ? notice(`${data.error.message} Seznam je z posledního úspěšného načtení.`, { tone: 'warn' }) : null,
    h('div.toolbar', searchField({ placeholder: 'Hledat podle názvu nebo ID', label: 'Hledat entitu', onInput: t => { q = t; draw(); } }),
      domainIds.length > 1 ? chips(domainIds.slice(0, 12).map(d => ({ id: d, label: DOMAIN[d] ?? d, count: counts[d] })), [], ids => { domains = ids; draw(); }, { label: 'Druh' }) : null),
    meta, listBox, h('div.row', save));
  return wrap;
}

async function render(root, { signal }) {
  // adresa a token jsou mimo obecné nastavení (mění je jen trasa s potvrzením heslem); token se nikdy nevrací
  const home = await api.get('/domacnost/pripojeni', { signal });
  const connected = !!home.connected;
  // „připojeno“ až po úspěšném spojení: uložený token sám o sobě neznamená, že adresa a token fungují
  const state = h('span');
  const showState = ok => mount(state, !connected ? badge('nepřipojeno', 'neutral') : ok === null ? badge('ověřuji spojení', 'neutral') : ok ? badge('připojeno', 'good') : badge('token uložený, spojení se nepodařilo', 'warn'));
  showState(null);
  const loadEntities = async s => {
    try {
      const data = await api.get('/domacnost/entity', { signal: s });
      showState(!data.error);
      return data;
    } catch (e) {
      if (!isQuiet(e)) showState(false);
      throw e;
    }
  };
  const status = h('div.col', { role: 'status' });
  const f = form([
    { name: 'url', label: 'Adresa Home Assistantu', type: 'url', required: true, maxLength: 300, autocomplete: 'off',
      help: `Na Umbrelu běží Home Assistant v síti hostitele a aplikace ho najde na ${DEFAULT_URL}. Jinde zadejte adresu, kterou otevíráte v prohlížeči.` },
    { name: 'token', label: 'Dlouhodobý token', type: 'password', maxLength: 1000, autocomplete: 'off',
      placeholder: connected ? 'Uložený – vyplňte jen při změně' : 'Vložte token z Home Assistantu',
      help: 'Token se uloží šifrovaně a zpět se už nezobrazí. Odchází jen na uloženou adresu; když adresu změníte, zadejte ho znovu.' },
  ], { url: home.url || DEFAULT_URL }, {
    submit: connected ? 'Uložit změny' : 'Připojit', submitIcon: 'link',
    onSubmit: async v => {
      const r = await api.put('/domacnost/pripojeni', { url: v.url, token: v.token || null });
      if (r.tokenDropped) toast('Adresa se změnila, uložený token se proto zahodil. Zadejte ho znovu.', 'warn', { timeout: 10_000 });
      else if (r.connected) {
        const t = await api.post('/domacnost/zkouska', {});
        toast(t.message, t.ok ? 'good' : 'warn', { timeout: 10_000 });
      } else toast('Adresa je uložená. Doplňte ještě token.', 'info');
      refresh();
    },
  });
  const testBtn = button('Vyzkoušet spojení', {
    icon: 'refresh',
    onclick: async () => {
      const v = f.value();
      const saved = !f.dirty;
      const r = await api.post('/domacnost/zkouska', { url: v.url || null, token: v.token || null });
      if (saved) showState(r.ok);
      mount(status, notice(r.message, { tone: r.ok ? 'good' : 'warn' }));
    },
  });
  const off = connected ? button('Odpojit', {
    kind: 'danger', icon: 'x',
    onclick: async () => {
      if (!(await ask('Odpojit Home Assistant?', 'Token se z aplikace smaže a Domácnost přestane ukazovat hodnoty. V Home Assistantu ho pak můžete zrušit v Profilu na záložce Security (Zabezpečení).', { ok: 'Odpojit', danger: true }))) return;
      await api.del('/domacnost/pripojeni');
      toast('Home Assistant je odpojený.', 'info');
      refresh();
    },
  }) : null;

  mount(root, h('div.grid.g2',
    card('Připojení k Home Assistantu', { icon: 'link', meta: state },
      f, h('div.row', testBtn, off), status,
      h('h3', 'Jak získat token'),
      h('ol.steps',
        h('li', 'Otevřete Home Assistant a vlevo dole klikněte na své jméno (Profil).'),
        h('li', 'Nahoře zvolte záložku Security (česky Zabezpečení).'),
        h('li', 'Úplně dole v části Long-lived access tokens (dlouhodobé přístupové tokeny) klikněte na Create token (Vytvořit token), pojmenujte ho třeba „Moje“ a potvrďte OK. České názvy se můžou podle verze Home Assistantu mírně lišit.'),
        h('li', 'Token zkopírujte a vložte sem. Home Assistant ho ukáže jen jednou.')),
      h('ul.plain',
        h('li', 'Aplikace volá jen GET /api/ a GET /api/states: čte stavy, nic nezapíná, nevypíná ani nespouští.'),
        h('li', 'Uložení a odpojení potvrzujete heslem.'))),
    card('Co zobrazit v Domácnosti', { icon: 'domacnost', meta: home.entities.length ? plural(home.entities.length, 'vybraná hodnota', 'vybrané hodnoty', 'vybraných hodnot') : null },
      connected
        ? deferred(async s => picker(await loadEntities(s), home.entities), { signal, label: 'Načítám entity z Home Assistantu…' })
        : empty('Nejdřív připojte Home Assistant', 'Po připojení tu vyberete čidla a přepínače, jejichž hodnoty se ukážou jako dlaždice v Domácnosti.'))));
}

registerSettings({ module: 'domacnost', id: 'domacnost', label: 'Domácnost', icon: 'domacnost', description: 'Home Assistant: adresa, token a co zobrazit', render });
