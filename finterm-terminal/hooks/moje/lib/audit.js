// Deník důležitých událostí: kdy se co stalo, nikdy s obsahem. Část `ops`; do zavřené se zapečetí.
import { newId } from './util.js';

const COLLECTION = 'audit';
export const AUDIT_LIMIT = 2000;
const SLACK = 50; // promazává se po dávkách, ne při každém zápisu

export const AUDIT_LABELS = Object.freeze({
  'trezor.zalozen': 'Založení trezoru',
  'trezor.odemcen': 'Odemčení',
  'trezor.zamcen': 'Úplné zamčení',
  // zvlášť: první může být cizí pokus o vstup, druhé udělal někdo v už odemčené aplikaci
  'trezor.chybny-pokus': 'Chybný pokus o odemčení',
  'trezor.chybne-potvrzeni': 'Chybné heslo při potvrzení v odemčené aplikaci',
  'heslo.zmeneno': 'Změna hesla',
  'heslo.obnoveno': 'Nové heslo pomocí záchranného klíče',
  'klic.novy': 'Nový záchranný klíč',
  'nastaveni.zabezpeceni': 'Změna zabezpečení',
  'nastaveni.zmena': 'Změna připojení služby',
  'sluzba.pripojena': 'Připojení služby',
  'sluzba.odpojena': 'Odpojení služby',
  'zaloha.stazena': 'Stažení zálohy',
  'worker.kod': 'Kód pro spárování AI počítače',
  'worker.sparovan': 'Spárování AI počítače',
  'worker.schvalen': 'Schválení AI počítače',
  'worker.odvolan': 'Odvolání AI počítače',
  'zaloha.obnovena': 'Obnova ze zálohy',
  'data.varovani': 'Problém s uloženými daty',
});

const VALUE = { type: ['string', 'number', 'boolean', 'null'], maxLength: 80 };

function cleanInfo(info) {
  const out = {};
  for (const [k, v] of Object.entries(info ?? {}).slice(0, 10)) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(k)) continue;
    if (v === null || typeof v === 'boolean' || Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string') out[k] = v.replace(/[\p{C}\s]+/gu, ' ').slice(0, 80);
  }
  return out;
}

/** ctx.audit(kind, info) – nikdy nevyhodí chybu; výpadek deníku nesmí zastavit odemčení ani jinou akci. */
export function createAudit(ctx) {
  ctx.collection(COLLECTION, {
    comp: 'ops',
    schema: {
      type: 'object',
      properties: { at: { type: 'string', format: 'datetime' }, kind: { type: 'string', pattern: '^[a-z][a-z0-9.-]{1,59}$' }, info: { type: 'object', additionalProperties: VALUE } },
      required: ['at', 'kind'],
    },
  });

  const isOpen = () => ctx.vault.info().ops === 'open';

  async function trim() {
    const col = ctx.col(COLLECTION);
    if (col.count() <= AUDIT_LIMIT + SLACK) return;
    for (const r of newest().slice(AUDIT_LIMIT)) await col.del(r.id);
  }

  // při stejném čase rozhoduje pořadí zápisu
  const newest = () => ctx.col(COLLECTION).list().reverse().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  async function audit(kind, info) {
    try {
      if (!(await ctx.vault.exists())) return;
      await ctx.col(COLLECTION).put({ id: newId(), at: new Date(ctx.clock()).toISOString(), kind, info: cleanInfo(info) });
      if (isOpen()) await trim();
    } catch (e) {
      ctx.log(`audit: ${e?.code ?? e?.name ?? 'ERR'}`);
    }
  }

  audit.list = (limit = AUDIT_LIMIT) => newest().slice(0, Math.min(limit, AUDIT_LIMIT)).map(({ id, at, kind, info }) => ({ id, at, kind, label: AUDIT_LABELS[kind] ?? kind, info: info ?? {} }));

  ctx.route('GET', '/api/audit', async req => {
    const n = Number(req.query.get('limit') ?? AUDIT_LIMIT);
    return audit.list(Number.isInteger(n) && n > 0 ? n : AUDIT_LIMIT);
  }, { comp: 'ops' });

  return audit;
}
