// Kurzy ČNB (devizový trh, denní kurz) pro účty v cizí měně, kde výpis kurz neuvádí.
// Soubor: první řádek „18.12.2026 #245“, druhý hlavička, pak „země|měna|množství|kód|kurz“; kurz se dělí množstvím.
import { isoDate } from './text.js';

export const CNB_URL = 'https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt';

export function cnbUrl(day) {
  const [y, m, d] = day.split('-');
  return `${CNB_URL}?date=${d}.${m}.${y}`;
}

/** Text souboru → {date, rates: Map kód → Kč za 1 jednotku}, nebo null, když tvar nesedí. */
export function parseCnb(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const date = isoDate(/^(\d{1,2}\.\d{1,2}\.\d{4})\b/.exec(lines[0] ?? '')?.[1]);
  if (!date) return null;
  const rates = new Map();
  for (const line of lines.slice(2)) {
    const p = line.split('|');
    if (p.length !== 5 || !/^[A-Z]{3}$/.test(p[3])) continue;
    const amount = Number(p[2]), rate = Number(p[4].replace(/\s/g, '').replace(',', '.'));
    if (amount > 0 && rate > 0) rates.set(p[3], rate / amount);
  }
  return rates.size ? { date, rates } : null;
}

/**
 * Kurzy s mezipamětí v paměti (kurzy jsou veřejné; den dotazu se nikam nezapisuje). `fetch` = ctx.fetch v režimu public.
 * getRate(day, code) → {rate, date} | null (síť nedostupná, měna neznámá).
 */
export function createRates(fetchFn, { max = 400 } = {}) {
  const cache = new Map(), pending = new Map();
  async function day(d) {
    if (cache.has(d)) return cache.get(d);
    if (pending.has(d)) return pending.get(d);
    const p = (async () => {
      const res = await fetchFn(cnbUrl(d), { mode: 'public', timeout: 10_000, maxBytes: 200_000 });
      if (!res.ok) return null;
      const parsed = parseCnb(new TextDecoder('utf-8').decode(await res.buffer()));
      if (parsed) {
        if (cache.size >= max) cache.delete(cache.keys().next().value);
        cache.set(d, parsed);
      }
      return parsed;
    })().finally(() => pending.delete(d));
    pending.set(d, p);
    return p;
  }
  return {
    async getRate(d, code) {
      if (code === 'CZK') return { rate: 1, date: d };
      const r = await day(d);
      const rate = r?.rates.get(code);
      return rate ? { rate, date: r.date } : null;
    },
    clear: () => cache.clear(),
  };
}
