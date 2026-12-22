// Nastavení → O aplikaci: verze a zásady; s ?ukazka=1 v adrese i odkaz na ukázku prvků pro autory stránek.
import { h, mount } from '../core/dom.js';
import { api, isQuiet } from '../core/api.js';
import { card, kv, button, badge } from '../core/ui.js';
import { fmt } from '../core/fmt.js';
import { registerSettings } from './nastaveni.js';
import { getPage, href } from '../core/router.js';
import { financeUrl } from '../core/shell.js';

// samokontrola provozu (GET /api/nastaveni/bezpecnost): true/false/null, bez cest
const CHECKS = [
  ['dataDirPrivate', 'Datová složka jen pro aplikaci'],
  ['filesPrivate', 'Soubory jen pro aplikaci'],
  ['notRoot', 'Neběží jako root'],
  ['codeReadOnly', 'Kód jen pro čtení'],
  ['rootReadOnly', 'Systém jen pro čtení'],
  ['compactionOk', 'Mazání se dokončuje'],
];

function checkCard(c) {
  if (!c) return null;
  const mark = v => (v === true ? badge('ano', 'good') : v === false ? badge('ne', 'bad') : badge('nejde zjistit', 'neutral'));
  const failed = CHECKS.some(([k]) => c[k] === false);
  return card('Samokontrola', { icon: 'shield', tone: failed ? 'warn' : undefined },
    kv(CHECKS.map(([k, label]) => [label, mark(c[k])])),
    h('p.help', c.checkedAt ? `Zkontrolováno ${fmt.dateTime(c.checkedAt)}. ` : '', '„Nejde zjistit“ je běžné mimo Umbrel (např. při vývoji ve Windows).'),
    failed ? h('p.help', 'Některá kontrola neprošla: aplikace běží dál, ale data jsou chráněná slaběji, než má být. Moje je součást aplikace FinTerm, proto v Umbrelu nejdřív zkuste restartovat a aktualizovat FinTerm. Když to nepomůže, přeinstalujte ho. Odinstalace ale smaže všechna data FinTermu i části Moje: předtím si stáhněte zálohu Moje (Nastavení → Zálohy) i data FinTermu (jeho Nastavení → Data & systém), ověřte, že je máte uložené mimo Umbrel, a po instalaci zvolte v Moje „Obnovit ze zálohy“.') : null);
}

async function render(root, { signal }) {
  const [s, check] = await Promise.all([
    api.get('/stav', { signal, auth: false, background: true }),
    // bez přihlášení nebo při chybě se karta samokontroly jen neukáže
    api.get('/nastaveni/bezpecnost', { signal, background: true }).catch(e => { if (isQuiet(e)) throw e; return null; }),
  ]);
  mount(root, h('div.grid.g2',
    card('Moje', { icon: 'info' },
      kv([['Verze', s.version], ['Soukromá část', s.private === 'open' ? 'otevřená' : 'zavřená'], ['Provozní část', s.ops === 'open' ? 'otevřená' : 'zavřená']]),
      h('p.help', 'Moje je součást aplikace FinTerm a aktualizuje se společně s ní.'),
      h('div.row', button('Finance (FinTerm)', { href: financeUrl(), icon: 'vydaje' }))),
    card('Zásady', { icon: 'shield' },
      h('ul.plain',
        h('li', 'Data jsou na vašem Umbrelu a šifrovaná heslem.'),
        h('li', 'Vstupuje se přes FinTerm; bez hesla k Moje ale data nepřečte ani ten, kdo se do FinTermu dostane.'),
        h('li', 'Aplikace sama nic neodesílá, neplatí ani nemaže u cizích služeb.'),
        h('li', 'Návrhy AI se nikam nezapíšou bez vašeho potvrzení.'),
        h('li', 'Aplikace nestanovuje diagnózy: zobrazuje vaše záznamy, ne lékařské hodnocení.'))),
    checkCard(check),
    // jen pro autory stránek: ukázka se registruje, jen když je v adrese ?ukazka=1
    getPage('ukazka') ? card('Pro vývoj', { icon: 'nastaveni' },
      h('p', 'Přehled všech prvků rozhraní s vymyšlenými daty.'),
      h('div.row', button('Otevřít ukázku prvků', { href: href('ukazka') }))) : null));
}

registerSettings({ id: 'o-aplikaci', label: 'O aplikaci', icon: 'info', description: 'Verze a zásady', render });
