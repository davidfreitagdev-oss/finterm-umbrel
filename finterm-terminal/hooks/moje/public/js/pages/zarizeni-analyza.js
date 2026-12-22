// Zařízení: podstránky Spánek, Trendy a Souvislosti (načítá je zarizeni.js). Jen opis a fakta, žádné hodnocení.
import { h, mount } from '../core/dom.js';
import { fmt, addDays, plural } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, notice, kv, empty, table, list, row, badge, barChart, lineChart, heatStrip, seg, form, toast } from '../core/ui.js';
import { go, href, routeExists } from '../core/router.js';

export const NOT_MEDICAL = 'Přehled vašich záznamů, ne lékařské hodnocení.';
export const SRC = { google: 'Google Health', telefon: 'telefon', rucne: 'ruční zápis' };

const today = async signal => (await api.get('/zarizeni/stav', { signal })).today;
const range = (to, n) => ({ od: addDays(to, -(n - 1)), do: to });

function noData(text) {
  return card(null, {}, empty('Zatím bez dat', text,
    routeExists('nastaveni', 'google') ? { label: 'Připojit Google Health', icon: 'link', href: href('nastaveni', 'google') } : { label: 'Otevřít přehled', href: href('zarizeni', 'prehled') }));
}

/** Kvantil seřazených hodnot (stejně jako server). */
function quantile(sorted, q) {
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

// ───────────── spánek ─────────────

export async function renderSpanek(root, { signal }) {
  const day = await today(signal);
  const [days, sleeps] = await Promise.all([
    api.get('/zarizeni/dny', { signal, query: range(day, 120) }),
    api.get('/zarizeni/spanek', { signal, query: range(day, 3) }),
  ]);
  if (signal.aborted) return;
  const nights = days.filter(d => typeof d.sleepMin === 'number');
  if (!nights.length) {
    mount(root, noData('Spánek se načte z náramku přes Google Health, nebo z telefonu přes HC Webhook. Noc patří ke dni probuzení.'));
    return;
  }
  const last = nights.at(-1);
  const main = sleeps.filter(s => s.day === last.day && s.main).at(-1);
  const naps = sleeps.filter(s => s.day === last.day && !s.main);
  const recent = nights.slice(-60).map(n => n.sleepMin).sort((a, b) => a - b);
  // obvyklé rozpětí jen jako text: u spánku se nic nehlídá ani nehodnotí
  const usual = recent.length >= 14 ? `obvykle ${fmt.dur(Math.round(quantile(recent, 0.1)))} až ${fmt.dur(Math.round(quantile(recent, 0.9)))}` : null;
  const stages = [['Hluboký', last.deepMin], ['REM', last.remMin], ['Lehký', last.lightMin], ['Bdělost', last.awakeMin]];
  const last30 = nights.filter(n => n.day >= addDays(day, -29));
  mount(root,
    h('div.grid.g2',
      card(`Noc na ${fmt.day(last.day)}`, { icon: 'moon', meta: last.src?.sleep ? `zdroj: ${SRC[last.src.sleep]}` : null },
        kv([
          ['Usnutí a probuzení', last.sleepStart ? `${fmt.time(last.sleepStart)}–${fmt.time(last.sleepEnd)}` : null],
          ['Spánek', fmt.dur(last.sleepMin)],
          ['V posteli', last.inBedMin ? fmt.dur(last.inBedMin) : null],
          ['Zdřímnutí přes den', naps.length ? naps.map(n => fmt.dur(n.sleepMin ?? Math.round((n.end - n.start) / 60000))).join(', ') : null],
        ]),
        stages.some(([, v]) => typeof v === 'number')
          ? barChart({ items: stages.map(([label, value]) => ({ label, value: value ?? null })), unit: 'min', format: v => fmt.num(v, 0), label: 'Fáze spánku poslední noci', horizontal: true })
          : h('p.help', main?.stages?.length === 0 || !main ? 'Zdroj fáze spánku neposlal.' : null)),
      card('Délka spánku za 30 nocí', { icon: 'moon', meta: usual },
        lineChart({ series: [{ name: 'Spánek', points: last30.map(n => [n.day, Math.round((n.sleepMin / 60) * 10) / 10]) }], unit: 'h', format: v => fmt.num(v, 1), label: 'Délka spánku po nocích' }))),
    card('Spánek za 4 měsíce', { icon: 'kalendar' },
      heatStrip({ days: Object.fromEntries(days.map(d => [d.day, typeof d.sleepMin === 'number' ? Math.round((d.sleepMin / 60) * 10) / 10 : null])), from: addDays(day, -119), to: day, unit: 'h', format: v => fmt.num(v, 1), label: 'Délka spánku po dnech' })),
    card('Noci', { icon: 'note', flush: true },
      table([
        { key: 'day', label: 'Noc na', primary: true, render: n => fmt.date(n.day), value: n => n.day },
        { key: 'sleepStart', label: 'Usnutí', render: n => (n.sleepStart ? fmt.time(n.sleepStart) : null) },
        { key: 'sleepEnd', label: 'Probuzení', render: n => (n.sleepEnd ? fmt.time(n.sleepEnd) : null) },
        { key: 'sleepMin', label: 'Spánek', num: true, render: n => fmt.dur(n.sleepMin) },
        { key: 'deepMin', label: 'Hluboký', num: true, render: n => (n.deepMin === null ? null : fmt.dur(n.deepMin)) },
        { key: 'remMin', label: 'REM', num: true, render: n => (n.remMin === null ? null : fmt.dur(n.remMin)), hideOnCard: true },
        { key: 'awakeMin', label: 'Bdělost', num: true, render: n => (n.awakeMin === null ? null : fmt.dur(n.awakeMin)), hideOnCard: true },
        { key: 'src', label: 'Zdroj', render: n => SRC[n.src?.sleep] ?? null, sort: false, hideOnCard: true },
      ], last30, { sort: { key: 'day', dir: 'desc' }, limit: 14, caption: 'Noci za posledních 30 dní', empty: 'Za posledních 30 dní žádná noc.' })),
    h('p.help', `Noc patří ke dni probuzení. Spánek = lehký, hluboký a REM; bdělost v posteli se nepočítá. ${NOT_MEDICAL}`));
}

// ───────────── trendy ─────────────

const TRENDS = [
  { key: 'rhr', label: 'Klidový tep', unit: 'tepů/min', icon: 'pulse', digits: 0 },
  { key: 'hrv', label: 'Variabilita tepu (HRV)', unit: 'ms', icon: 'pulse', digits: 0 },
  { key: 'resp', label: 'Dechová frekvence', unit: 'dechů/min', icon: 'pulse', digits: 1 },
  { key: 'skinTempDelta', label: 'Teplota kůže v noci (odchylka od základu)', unit: '°C', icon: 'pulse', digits: 1 },
  { key: 'spo2Avg', label: 'Okysličení krve (SpO₂) v noci', unit: '%', icon: 'heart', digits: 1 },
  { key: 'hrAvg', label: 'Průměrný tep za den', unit: 'tepů/min', icon: 'heart', digits: 0 },
  { key: 'weight', label: 'Váha', unit: 'kg', icon: 'pulse', digits: 1 },
];
const PERIODS = [{ id: '30', label: '30 dní' }, { id: '90', label: '90 dní' }, { id: '365', label: 'rok' }];

export async function renderTrendy(root, { signal, params }) {
  const n = PERIODS.some(p => p.id === params.query.get('dni')) ? Number(params.query.get('dni')) : 90;
  const day = await today(signal);
  const [days, normal, settings] = await Promise.all([api.get('/zarizeni/dny', { signal, query: range(day, n) }), api.get('/zarizeni/normal', { signal }), api.get('/nastaveni', { signal })]);
  if (signal.aborted) return;
  const pick = seg(PERIODS, String(n), id => go(href('zarizeni', 'trendy', { dni: id }), { replace: true }), { label: 'Období' });
  if (!days.length) { mount(root, h('div.toolbar', pick), noData('Trendy ukážou klidový tep, HRV, dech, teplotu kůže, kroky a váhu v čase, jakmile přijdou první data.')); return; }
  const normOf = k => normal.metrics.find(m => m.key === k)?.normal ?? null;
  const charts = TRENDS.filter(t => days.some(d => typeof d[t.key] === 'number')).map(t => {
    const nm = normOf(t.key);
    return card(t.label, { icon: t.icon, meta: nm ? 'pás = vaše obvyklé rozpětí za 60 dní' : null },
      lineChart({ series: [{ name: t.label, points: days.map(d => [d.day, d[t.key] ?? null]) }], ref: nm ? { lo: nm.lo, hi: nm.hi, loLabel: 'obvyklé rozpětí', hiLabel: '', label: 'obvyklé rozpětí', outLabel: 'mimo obvyklé rozpětí' } : undefined, unit: t.unit, format: v => fmt.num(v, t.digits), label: t.label }));
  });
  const steps = days.filter(d => d.day !== day);
  if (steps.some(d => typeof d.steps === 'number')) {
    charts.unshift(card('Kroky', { icon: 'walk', meta: 'bez dneška, který ještě běží' }, n <= 31
      ? barChart({ items: steps.map(d => ({ label: fmt.dayShort(d.day), value: d.steps ?? null })), unit: 'kroků', format: v => fmt.num(v, 0), label: 'Kroky po dnech', horizontal: false })
      : lineChart({ series: [{ name: 'Kroky', points: steps.map(d => [d.day, d.steps ?? null]) }], unit: 'kroků', format: v => fmt.num(v, 0), label: 'Kroky po dnech' })));
  }
  const rows = normal.metrics.map(m => ({ ...m, median: m.normal?.median ?? null, range: m.normal ? `${fmt.num(m.normal.lo, 1)}–${fmt.num(m.normal.hi, 1)}` : null, n: m.normal?.n ?? null }));
  mount(root,
    h('div.toolbar', pick),
    normal.deviations.length ? notice(normal.deviations.map(d => d.text).join('. ') + '.', { tone: 'info' }) : null,
    h('div.grid.g2', charts),
    card('Osobní normál', { icon: 'info', meta: `posledních ${normal.days} dní, nejméně 14 dní dat` },
      table([
        { key: 'label', label: 'Údaj', primary: true },
        { key: 'median', label: 'Medián', num: true, render: m => (m.median === null ? null : `${fmt.num(m.median, 1)} ${m.unit}`) },
        { key: 'range', label: 'Obvyklé rozpětí (10.–90. percentil)', render: m => (m.range ? `${m.range} ${m.unit}` : null), sort: false },
        { key: 'n', label: 'Dní s daty', num: true },
      ], rows, { sort: false, caption: 'Osobní normál', empty: 'Normál se spočítá, až bude aspoň 14 dní dat.' }),
      h('p.help', `Upozornění se ukáže, když je hodnota dva dny po sobě mimo obvyklé rozpětí. ${NOT_MEDICAL}`),
      form([{ name: 'alerts', type: 'check', label: 'Posílat při odchylce upozornění do telefonu', help: 'Jen obecná věta bez hodnot a zdravotních údajů, kanálem z Nastavení → Upozornění. V přehledu Dnes se odchylka ukáže vždy.' }],
        { alerts: settings?.zarizeni?.alerts !== false },
        { submit: 'Uložit', onSubmit: async (v, f) => { await api.put('/nastaveni', { zarizeni: { alerts: v.alerts } }); f.markSaved(); toast('Uloženo.', 'good'); } })));
}

// ───────────── souvislosti ─────────────

const num = (v, unit) => `${fmt.num(Math.abs(v), unit === 'kroků' || unit === 'min' ? 0 : 1)} ${unit}`;

export async function renderSouvislosti(root, { signal }) {
  const r = await api.get('/zarizeni/souvislosti', { signal, timeout: 120_000 });
  if (signal.aborted) return;
  const items = r.items.map(i => row({
    icon: i.private ? 'heart' : 'pulse',
    title: `${i.metricLabel}: o ${num(i.diff, i.unit)} ${i.diff > 0 ? 'víc' : 'méně'} ${i.yes}`,
    sub: `Medián ${num(i.medianA, i.unit)} (${plural(i.nA, 'den', 'dny', 'dní')}) proti ${num(i.medianB, i.unit)} ${i.no} (${plural(i.nB, 'den', 'dny', 'dní')}). 95% interval rozdílu ${fmt.num(i.ci[0], 1)} až ${fmt.num(i.ci[1], 1)} ${i.unit}, q = ${fmt.num(i.q, 3)}.`,
    meta: i.private ? badge('ze zdravotních záznamů', 'info') : null,
  }));
  mount(root,
    notice(r.note, { tone: 'info', title: 'Pozor:' }),
    card('Výrazné souvislosti', { icon: 'filter', meta: `${plural(r.tested, 'porovnání', 'porovnání', 'porovnání')}, ${plural(r.days, 'den', 'dny', 'dní')} dat` },
      items.length ? list(items, x => x) : empty('Zatím žádná výrazná souvislost',
        r.tested ? `Porovnal jsem ${plural(r.tested, 'dvojici', 'dvojice', 'dvojic')} údaj × okolnost; žádný rozdíl není dost velký a zároveň dost spolehlivý.`
          : `Na porovnání je potřeba aspoň ${r.minDays} dní v každé skupině, například 10 víkendových a 10 pracovních dní s údajem ze zařízení.`)),
    card('Jak se to počítá', { icon: 'info' },
      h('ul.plain',
        h('li', 'Porovnávají se dny s okolností a bez ní: den v týdnu (víkend), čas usnutí, kroky předchozí den, štítky a příznaky z deníku, období léků, nemoci a cesty.'),
        h('li', 'Rozdíl mediánů, 95% interval bootstrapem se stálým semínkem a permutační test; přes všechna porovnání oprava Benjamini–Hochberg.'),
        h('li', 'Ukáže se jen q < 0,1 a rozdíl, který má v běžném životě smysl (například 20 minut spánku nebo 2 tepy za minutu).'),
        h('li', r.private === 'open' ? 'Deník, léky a nemoci se čtou jen pro tento výpočet a nikam se neukládají.' : 'Deník, léky a nemoci se zapojí, až bude zdravotní část odemčená.')),
      h('p.help', NOT_MEDICAL)));
}
