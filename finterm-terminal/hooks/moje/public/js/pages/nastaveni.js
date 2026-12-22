// Nastavení: rám se záložkami. Podstránky přidávají autoři modulů přes registerSettings() ve vlastním souboru.
import { h, mount } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { registerPage, href, parse, moduleState } from '../core/router.js';
import { empty } from '../core/ui.js';

// pořadí podle MODULY.md, kap. 13; neznámá id následují v pořadí registrace
const ORDER = ['zabezpeceni', 'google', 'posta', 'kalendare', 'ai', 'upozorneni', 'domacnost', 'zalohy', 'kos', 'o-aplikaci'];
const sections = new Map();

/**
 * registerSettings({id, label, render(root, ctx), description, icon, module})
 *  id: část adresy #/nastaveni/<id>; obvyklá id: zabezpeceni, google, posta, kalendare, ai, upozorneni, domacnost, zalohy, kos, o-aplikaci
 *  render dostane stejný ctx jako stránka ({sub, params, signal, header}); smí být async
 *  description: jedna věta pro rozcestník na telefonu
 *  module: serverový modul, bez kterého část nemá smysl (např. 'posta'). Když na serveru chybí nebo se nespustil (moduleState),
 *          část se v Nastavení neukáže a na server se neptá. Výchozí null = část jádra, ukáže se vždy.
 */
export function registerSettings(def) {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(def?.id ?? '') || typeof def.render !== 'function' || !def.label) throw new Error('registerSettings: chybí id, label nebo render');
  if (sections.has(def.id)) console.warn(`registerSettings: ${def.id} je zaregistrované dvakrát, platí poslední`);
  sections.set(def.id, { seq: sections.size, module: null, ...def });
}

const rank = s => { const i = ORDER.indexOf(s.id); return i < 0 ? ORDER.length + s.seq : i; };
const available = s => moduleState(s.module) === 'ok';
/** Seřazené části, jejichž serverový modul je zavedený. */
export const settingsSections = () => [...sections.values()].filter(available).sort((a, b) => rank(a) - rank(b));

/** Odkaz na část, jejíž modul chybí nebo se nespustil: vysvětlení místo dotazů na server (jako u stránky v routeru). */
function unavailable(s) {
  const failed = moduleState(s.module) === 'failed';
  return empty(
    failed ? `Část ${s.label} se na serveru nespustila` : `Část ${s.label} na serveru chybí`,
    failed ? 'Ostatní nastavení funguje normálně. Příčinu najdete v protokolu FinTermu na Umbrelu; po opravě FinTerm restartujte.'
      : 'Ostatní nastavení funguje normálně. Tato část se objeví po aktualizaci FinTermu na Umbrelu.',
    { label: 'Zpět na Nastavení', href: href('nastaveni') });
}

registerPage({
  id: 'nastaveni', label: 'Nastavení', icon: 'nastaveni', group: 'nastaveni',
  subs: () => {
    const list = settingsSections().map(s => ({ id: s.id, label: s.label }));
    // část z adresy, jejíž modul chybí nebo se nespustil: platná adresa bez záložky, aby titulek, záložky i oznámení
    // pro čtečku odpovídaly zobrazenému vysvětlení (jinak by router podstránku nahradil první částí)
    const off = sections.get(parse().sub);
    if (off && !available(off)) list.push({ id: off.id, label: off.label, hidden: true });
    return list;
  },
  async render(root, ctx) {
    const list = settingsSections();
    if (!list.length) { mount(root, empty('Nastavení je prázdné', 'Zatím tu nejsou žádné části.')); return; }
    const asked = parse().sub;
    // na telefonu bez zvolené části rozcestník místo dlouhé řady záložek
    if (!asked && matchMedia('(max-width: 760px)').matches) {
      root.closest('.page')?.classList.add('is-index');
      mount(root, h('ul.set-index', list.map(s => h('li', h('a.set-link', { href: href('nastaveni', s.id) }, icon(s.icon ?? 'nastaveni'), h('span.set-m', h('span.set-t', s.label), s.description ? h('span.set-d', s.description) : null), icon('right'))))));
      return;
    }
    // skrytá část (modul chybí): router ji zná jako podstránku bez záložky, obsah je vysvětlení
    const off = sections.get(asked);
    if (off && !available(off)) { root.closest('.page')?.classList.remove('is-index'); mount(root, h('div.page-unavailable', unavailable(off))); return; }
    const s = list.find(x => x.id === ctx.sub) ?? list[0];
    root.closest('.page')?.classList.remove('is-index');
    ctx.header.sub(null);
    // na telefonu nejsou záložky vidět: nadpis nese název části a nad ním je cesta zpět
    const back = h('a.set-back', { href: href('nastaveni') }, icon('left'), 'Nastavení');
    if (matchMedia('(max-width: 760px)').matches) { ctx.header.title(s.label); ctx.header.actions(back); }
    const box = h('div.set-body');
    mount(root, box);
    document.title = `${s.label} – Nastavení – Moje`;
    await s.render(box, ctx);
  },
});
