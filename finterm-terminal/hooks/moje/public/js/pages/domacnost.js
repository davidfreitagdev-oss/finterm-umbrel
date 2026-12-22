// Domácnost: dlaždice s hodnotami z Home Assistantu (hodnota, jednotka, stáří). Jen čtení, nic se neovládá.
import { h, mount } from '../core/dom.js';
import { fmt } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { button, empty, notice, stat, statRow, toast, errorText } from '../core/ui.js';
import { registerPage, href } from '../core/router.js';

const REFRESH_MS = 60_000;

function tile(t) {
  if (!t.found) return stat(t.name, null, 'v Home Assistantu nenalezeno', { tone: 'warn' });
  if (!t.available) return stat(t.name, t.text ?? 'nedostupné', `změna ${fmt.rel(t.lastChanged)}`, { tone: 'warn' });
  const value = t.value !== null ? t.value : t.time ? fmt.dateTime(t.time) : t.text;
  const age = t.value !== null || t.time ? `aktualizováno ${fmt.rel(t.lastSeen)}` : `změna ${fmt.rel(t.lastChanged)}`;
  return stat(t.name, value ?? null, t.stale ? `stará hodnota, ${age}` : age, { unit: t.value !== null ? t.unit : null, tone: t.stale ? 'warn' : null });
}

registerPage({
  id: 'domacnost', label: 'Domácnost', icon: 'domacnost', group: 'domacnost', comp: 'ops',
  async render(root, { signal, header }) {
    const settings = button('Upravit výběr', { icon: 'edit', href: href('nastaveni', 'domacnost') });
    const draw = d => {
      if (!d.connected) {
        header.actions();
        mount(root,
          empty('Home Assistant není připojený', 'Po připojení tu uvidíte vybrané hodnoty z domácnosti – teplotu, vlhkost, stav dveří, oken nebo baterií – i to, jak jsou čerstvé. Aplikace z Home Assistantu jen čte, nic nezapíná ani nevypíná.',
            { label: 'Připojit Home Assistant', icon: 'link', href: href('nastaveni', 'domacnost') }));
        return;
      }
      if (!d.entities.length) {
        header.actions();
        mount(root, empty('Vyberte, co chcete vidět', 'Adresa a token Home Assistantu jsou uložené. V nastavení uvidíte, jestli spojení funguje, a vyberete čidla a přepínače, jejichž stav se tu má ukazovat.', { label: 'Zkontrolovat připojení a vybrat hodnoty', icon: 'nastaveni', href: href('nastaveni', 'domacnost') }));
        return;
      }
      header.actions(button('Obnovit', { icon: 'refresh', onclick: () => load(true) }), settings);
      mount(root,
        d.error ? notice(d.okAt ? `${d.error.message} Ukazuji poslední známé hodnoty z ${fmt.dateTime(d.okAt)}.` : d.error.message, { tone: 'warn', title: 'Home Assistant neodpovídá.', action: h('div.row', button('Zkusit znovu', { size: 'sm', icon: 'refresh', onclick: () => load(true) }), button('Zkontrolovat připojení', { size: 'sm', kind: 'ghost', href: href('nastaveni', 'domacnost') })) }) : null,
        d.tiles.length ? statRow(d.tiles.map(tile)) : null,
        h('p.help', `Hodnoty se čtou z Home Assistantu, nic se v něm nemění.${d.okAt ? ` Načteno ${fmt.rel(d.okAt)}.` : ''}`));
    };
    let busy = false;
    async function load(force = false) {
      if (busy) return;
      busy = true;
      try {
        const d = await api.get('/domacnost', { signal, background: !force, query: force ? { obnovit: 1 } : undefined });
        if (!signal.aborted) draw(d);
      } catch (e) {
        if (!isQuiet(e) && !signal.aborted && force) toast(errorText(e), 'bad');
      } finally { busy = false; }
    }
    const first = await api.get('/domacnost', { signal });
    if (signal.aborted) return;
    draw(first);
    if (!first.connected || !first.entities.length) return;
    const timer = setInterval(() => load(false), REFRESH_MS);
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  },
});
