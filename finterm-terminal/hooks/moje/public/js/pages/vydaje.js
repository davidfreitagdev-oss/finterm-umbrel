// Stránka Výdaje: Měsíc, Pohyby, Účty k úhradě, Předplatná a zálohy, Import. Pohyby jsou v soukromé části trezoru,
// účty k úhradě v části ops. Bez AI počítače funguje vše kromě čtení PDF výpisů a návrhů kategorií.
// Bez čísla v navigaci: účty k úhradě a návrhy ukazuje Dnes (badge by bez modulu účtů skončil chybou 404).
import { registerPage } from '../core/router.js';
import { renderMesic } from './vydaje-mesic.js';
import { renderPohyby } from './vydaje-pohyby.js';
import { renderUcty } from './vydaje-ucty.js';
import { renderPredplatne } from './vydaje-predplatne.js';
import { renderImport } from './vydaje-import.js';

registerPage({
  id: 'vydaje', label: 'Výdaje', icon: 'vydaje', group: 'domacnost', comp: 'private',
  subs: [
    { id: 'mesic', label: 'Měsíc', render: renderMesic },
    { id: 'pohyby', label: 'Pohyby', render: renderPohyby },
    { id: 'ucty', label: 'Účty k úhradě', render: renderUcty },
    { id: 'predplatne', label: 'Předplatná a zálohy', render: renderPredplatne },
    { id: 'import', label: 'Import', render: renderImport },
  ],
});
