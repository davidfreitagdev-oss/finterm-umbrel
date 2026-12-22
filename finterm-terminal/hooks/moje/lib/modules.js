// Statický seznam modulů v pořadí spouštění. Nový modul: import z ./mod/<modul>.js a položka v poli.
import cesty from './mod/cesty.js';
import domacnost from './mod/domacnost.js';
import google from './mod/google.js';
import posta from './mod/posta.js';
import zarizeni from './mod/zarizeni.js';
import zdravi from './mod/zdravi.js';
import ai from './mod/ai.js';
import dokumenty from './mod/dokumenty.js';
import datovka from './mod/datovka.js';
import obalka from './mod/obalka.js';
import majetek from './mod/majetek.js';
import zeptat from './mod/zeptat.js';
import kalendar from './mod/kalendar.js';
import ukoly from './mod/ukoly.js';
import poznamky from './mod/poznamky.js';
import prehledy from './mod/prehledy.js';
import vydaje from './mod/vydaje.js';
import ucty from './mod/ucty.js';

export default [
  cesty,
  domacnost,
  google,
  posta,
  zarizeni,
  zdravi,
  ai,
  dokumenty,
  datovka,
  obalka,
  majetek,
  zeptat,
  kalendar,
  ukoly,
  poznamky,
  prehledy,
  vydaje,
  ucty,
];
