// Nastavení → Zálohy: stažení šifrované zálohy, kdy naposledy, a jak obnovit.
import { h, mount } from '../core/dom.js';
import { fmt } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, progress, notice, toast, errorText } from '../core/ui.js';
import { registerSettings } from './nastaveni.js';

async function render(root, { signal }) {
  const audit = await api.get('/audit', { query: { limit: 2000 }, signal });
  const last = audit.find(r => r.kind === 'zaloha.stazena');
  const old = !last || Date.now() - Date.parse(last.at) > 30 * 86_400_000;
  const bar = progress(null, { label: 'Stahování zálohy' });
  const status = h('p.muted', { role: 'status' });
  const after = h('div');
  const wrap = h('div.dl-progress', { hidden: true }, bar, status, after);
  let ac = null;
  const cancel = button('Zrušit', { onclick: () => ac?.abort() });
  cancel.hidden = true;
  const start = button('Stáhnout zálohu', {
    kind: 'primary', icon: 'download',
    onclick: async () => {
      ac = new AbortController();
      signal.addEventListener('abort', () => ac.abort(), { once: true });
      wrap.hidden = false;
      cancel.hidden = false;
      bar.set(null);
      after.replaceChildren();
      status.textContent = 'Připravuji zálohu…';
      try {
        const r = await api.download('/zaloha', { signal: ac.signal, onProgress: (p, got) => { bar.set(p); status.textContent = `Staženo ${fmt.bytes(got)}`; } });
        status.textContent = `Předáno prohlížeči: ${r.name} (${fmt.bytes(r.size)}).`;
        // jestli prohlížeč soubor opravdu uložil, stránka nezjistí: předala mu ho a dál rozhoduje on
        mount(after, notice('Zkontrolujte, že je soubor ve Stažených. Když prohlížeč napíše, že stahování není zabezpečené, zvolte Zachovat (Keep); soubor je šifrovaný. Potom ho uložte mimo Umbrel, třeba na externí disk.', { tone: 'info' }));
        toast(`Záloha je připravená (${fmt.bytes(r.size)}). Zkontrolujte, že ji prohlížeč uložil do Stažených.`, 'good', { timeout: 10_000 });
        mount(lastLine, `Naposledy staženo ${fmt.rel(Date.now())}.`);
      } catch (e) {
        if (isQuiet(e)) { status.textContent = 'Stahování bylo zrušeno.'; return; }
        status.textContent = errorText(e);
      } finally { cancel.hidden = true; bar.set(1); }
    },
  });
  const lastLine = h('p', last ? `Naposledy staženo ${fmt.rel(last.at)} (${fmt.dateTime(last.at)}).` : 'Zálohu jste zatím nestáhli.');
  mount(root,
    h('div.grid.g2',
      card('Šifrovaná záloha', { icon: 'download', actions: [start] },
        lastLine,
        old ? notice('Doporučujeme stáhnout zálohu aspoň jednou měsíčně a uložit ji mimo Umbrel.', { tone: 'warn' }) : null,
        h('ul.plain',
          h('li', 'Záloha je jeden soubor .mojezaloha se všemi daty – šifrovanými stejně jako na disku.'),
          h('li', 'Otevřít ji jde jen heslem nebo záchranným klíčem platným v době zálohy.'),
          h('li', 'Stažení potvrdíte heslem a zapíše se do záznamu přístupů.'),
          h('li', 'Stažený soubor je mimo dosah aplikace: co později smažete, v něm zůstane. Staré zálohy, které už nepotřebujete, smažte sami.')),
        wrap, h('div.row', cancel)),
      h('div.col',
        card('Místní snímky', { icon: 'clock' },
          h('p', 'Každou noc ve 3:20 se na Umbrelu uloží snímek klíčů a záznamů; drží se posledních 7.'),
          h('p', 'Co smažete, aplikace vyčistí i ze snímků.'),
          h('p.help', 'Snímky chrání před chybou v aplikaci, ne před poruchou disku nebo ztrátou Umbrelu. Na to je stažená záloha.')),
        card('Obnova ze zálohy', { icon: 'upload' },
          h('p', 'Zálohu jde obnovit jen do nové instalace, ve které ještě není založený trezor: na úvodní obrazovce zvolte „Obnovit ze zálohy“.'),
          h('p.help', 'Tím se chrání stávající data – obnova je nikdy nepřepíše.')))));
}

registerSettings({ id: 'zalohy', label: 'Zálohy', icon: 'download', description: 'Stažení šifrované zálohy a obnova', render });
