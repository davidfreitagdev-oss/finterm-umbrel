// node -r test/stub.cjs app/server.js – no outbound network: every fetch() is answered from the rules below or refused.
// Only MOJE_URL on 127.0.0.1 (a part Moje started by the test) is really asked. STUB_CNB_FAIL=1 the ČNB yearly files fail;
// STUB_CNB_PREV=2025,2026 answers these years with the file of the year before (what the ČNB sends for a year without any
// fixing yet); STUB_LOG=<file> appends every request as a JSON line. The fictional SPLT has a 10:1 split.
'use strict';
const { appendFileSync } = require('node:fs');

// a synthetic ČNB yearly file: business days only, rate = base of the year + 0,1 Kč per month (so the daily and the uniform
// rate differ in a known way); 2022 repeats the header in the middle of the year (a currency dropped), like the real file
const cnbBase = y => 20 + (y - 2020) * 0.5;
const fmt = v => v.toFixed(3).replace('.', ',');
function cnbYear(y) {
  const now = new Date(), lastDay = y < now.getFullYear() ? new Date(Date.UTC(y, 11, 31)) : new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const head = cols => 'Datum|' + cols.join('|');
  const full = ['1 EUR', '1 GBP', '100 JPY', '1 RUB', '1 USD'], later = ['1 EUR', '1 GBP', '100 JPY', '1 USD'];
  const lines = [head(y === 2022 ? full : later)];
  let switched = y !== 2022;
  for (let t = new Date(Date.UTC(y, 0, 1)); t <= lastDay; t.setUTCDate(t.getUTCDate() + 1)) {
    const w = t.getUTCDay();
    if (w === 0 || w === 6 || (t.getUTCMonth() === 0 && t.getUTCDate() === 1)) continue;
    if (!switched && t.getUTCMonth() >= 2) { lines.push(head(later)); switched = true; }
    const m = t.getUTCMonth() + 1, usd = cnbBase(y) + m * 0.1;
    const d = `${String(t.getUTCDate()).padStart(2, '0')}.${String(m).padStart(2, '0')}.${y}`;
    const vals = [usd + 2, usd + 6, 14 + m * 0.01, ...(switched ? [] : [0.25]), usd];
    lines.push(d + '|' + vals.map(fmt).join('|'));
  }
  return lines.join('\n') + '\n';
}

// a daily chart of the fictional SPLT: 10:1 split on 10. 6. 2024, closes split-adjusted (50 before, 55 after)
function splitChart() {
  const ts = [], c = [];
  for (let t = Date.UTC(2023, 0, 2, 14, 30); t < Date.now(); t += 864e5) { const w = new Date(t).getUTCDay(); if (w === 0 || w === 6) continue; ts.push(t / 1000); c.push(t < Date.UTC(2024, 5, 10) ? 50 : 55); }
  return { chart: { result: [{ meta: { symbol: 'SPLT', currency: 'USD', exchangeTimezoneName: 'America/New_York', regularMarketPrice: 55 }, timestamp: ts,
    events: { splits: { s: { date: Date.UTC(2024, 5, 10, 13, 30) / 1000, numerator: 10, denominator: 1 } } }, indicators: { quote: [{ close: c, open: c, high: c, low: c, volume: c.map(() => 1) }] } }], error: null } };
}

const R = [
  [/kurzy-devizoveho-trhu\/rok\.txt\?rok=(\d{4})$/, u => {
    if (process.env.STUB_CNB_FAIL === '1') return [503, 'nedostupné', 'text/plain'];
    const y = +/rok=(\d{4})$/.exec(u)[1], prev = String(process.env.STUB_CNB_PREV || '').split(',').includes(String(y));
    return [200, cnbYear(prev ? y - 1 : y), 'text/plain; charset=utf-8'];
  }],
  [/\/v8\/finance\/chart\/SPLT\?/, () => [200, JSON.stringify(splitChart()), 'application/json']],
  // STUB_QUOTES='{"SYM":[price, previous close, currency]}': Yahoo's quote endpoint knows only these symbols
  [/\/v7\/finance\/quote\?symbols=([^&]+)/, u => {
    if (!process.env.STUB_QUOTES) return null;
    const known = JSON.parse(process.env.STUB_QUOTES), want = decodeURIComponent(/symbols=([^&]+)/.exec(u)[1]).split(',');
    const result = want.filter(s => known[s]).map(s => { const [p, prev, currency] = known[s]; return { symbol: s, regularMarketPrice: p, regularMarketPreviousClose: prev, regularMarketChange: p - prev, regularMarketChangePercent: (p / prev - 1) * 100, currency, quoteType: 'EQUITY', regularMarketTime: Math.floor(Date.now() / 1000) }; });
    return [200, JSON.stringify({ quoteResponse: { result } }), 'application/json'];
  }],
  [/denni_kurz\.txt/, () => [200, '21.12.2026 #244\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|24,490\nUSA|dolar|1|USD|20,900\n', 'text/plain']],
];
const real = globalThis.fetch;
const moje = /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.MOJE_URL || '') ? process.env.MOJE_URL + '/' : null;
globalThis.fetch = async (u, o = {}) => {
  const url = String((u && u.url) || u);
  if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, JSON.stringify({ url, method: o.method || 'GET' }) + '\n');
  if (moje && url.startsWith(moje)) return real(u, o);
  for (const [re, f] of R) if (re.test(url)) { const a = f(url); if (a) return new Response(a[1], { status: a[0], headers: { 'content-type': a[2] } }); }
  throw new TypeError('fetch failed (stub): ' + new URL(url).host);
};
