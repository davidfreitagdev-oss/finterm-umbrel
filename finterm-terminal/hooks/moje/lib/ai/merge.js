// Sloučení výsledků doc.read z několika úseků jednoho dokumentu. Bez dalšího volání modelu: jednotlivé údaje se
// berou z prvního úseku, který je má, seznamy se spojí bez opakování. Nejisté cesty se přečíslují.
import { normText } from '../util.js';

const ARRAYS = [
  ['deadlines', d => `${d.date}|${normText(d.text)}`, 10],
  ['health.diagnoses', d => `${normText(d.code)}|${normText(d.name)}`, 40],
  ['health.meds', m => `${normText(m.name)}|${normText(m.dose)}`, 60],
  ['health.labs', l => `${normText(l.name)}|${l.value}|${normText(l.valueText)}|${normText(l.unit)}`, 200],
  ['health.recommendations', r => normText(r), 30],
];
const INVOICE = ['vendor', 'ico', 'amount', 'currency', 'issued', 'due', 'vs', 'account'];
const HEALTH = ['visitDate', 'doctor', 'facility', 'specialty'];

const get = (obj, path) => path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
const present = v => v !== null && v !== undefined && v !== '';

/** parts: [{data, unsure:[cesta]}] v pořadí úseků → {data, unsure} */
export function mergeDocParts(parts) {
  if (parts.length === 1) return { data: parts[0].data, unsure: [...new Set(parts[0].unsure)] };
  const unsure = new Set();
  const pick = path => {
    for (const p of parts) {
      const v = get(p.data, path);
      if (present(v)) {
        if (p.unsure.includes(path)) unsure.add(path);
        return v;
      }
    }
    if (parts.some(p => p.unsure.includes(path))) unsure.add(path);
    return null;
  };

  const kinds = parts.map(p => p.data.kind).filter(k => k && k !== 'jine');
  const kind = kinds.sort((a, b) => kinds.filter(x => x === b).length - kinds.filter(x => x === a).length)[0] ?? parts[0].data.kind ?? 'jine';

  let summary = '';
  for (const p of parts) {
    const s = String(p.data.summary ?? '').trim();
    if (!s || summary.length + s.length + 1 > 600) continue;
    summary = summary ? `${summary} ${s}` : s;
    if (p.unsure.includes('summary')) unsure.add('summary');
  }

  const data = {
    kind,
    title: pick('title') ?? '',
    date: pick('date'),
    issuer: pick('issuer'),
    summary,
    health: null,
    invoice: null,
    validTo: pick('validTo'),
    deadlines: [],
  };
  if (parts.some(p => p.data.invoice)) data.invoice = Object.fromEntries(INVOICE.map(f => [f, pick(`invoice.${f}`)]));
  if (parts.some(p => p.data.health)) {
    data.health = { ...Object.fromEntries(HEALTH.map(f => [f, pick(`health.${f}`)])), diagnoses: [], meds: [], labs: [], recommendations: [], followUp: null };
    const fu = parts.find(p => p.data.health?.followUp && (present(p.data.health.followUp.date) || present(p.data.health.followUp.text)));
    if (fu) {
      data.health.followUp = fu.data.health.followUp;
      for (const u of fu.unsure) if (u.startsWith('health.followUp')) unsure.add(u);
    }
  }

  if (parts.some(p => p.data.statement)) {
    // konečný zůstatek stojí na konci výpisu, ostatní údaje na začátku; pohyby se nespojují (dvě stejné platby jsou dvě)
    const last = path => {
      for (const p of [...parts].reverse()) {
        const v = get(p.data, path);
        if (present(v)) { if (p.unsure.includes(path)) unsure.add(path); return v; }
      }
      return null;
    };
    data.statement = { account: pick('statement.account'), currency: pick('statement.currency'), opening: pick('statement.opening'), closing: last('statement.closing'), from: pick('statement.from'), to: last('statement.to'), txns: [] };
    for (const p of parts) {
      (p.data.statement?.txns ?? []).forEach((t, i) => {
        const j = data.statement.txns.length;
        if (j >= 3000) return;
        data.statement.txns.push(t);
        const prefix = `statement.txns[${i}]`;
        for (const u of p.unsure) if (u === prefix || u.startsWith(`${prefix}.`)) unsure.add(`statement.txns[${j}]${u.slice(prefix.length)}`);
      });
    }
  }

  for (const [path, keyOf, max] of ARRAYS) {
    const target = get(data, path);
    if (!Array.isArray(target)) continue;
    const seen = new Set();
    for (const p of parts) {
      const items = get(p.data, path);
      if (!Array.isArray(items)) continue;
      items.forEach((item, i) => {
        const k = keyOf(item);
        if (seen.has(k) || target.length >= max) return;
        seen.add(k);
        const j = target.length;
        target.push(item);
        const prefix = `${path}[${i}]`;
        for (const u of p.unsure) if (u === prefix || u.startsWith(`${prefix}.`)) unsure.add(`${path}[${j}]${u.slice(prefix.length)}`);
      });
    }
  }
  return { data, unsure: [...unsure] };
}
