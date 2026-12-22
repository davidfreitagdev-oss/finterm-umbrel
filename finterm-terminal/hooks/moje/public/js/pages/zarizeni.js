// Zařízení: Přehled, Spánek, Trendy, Souvislosti, Měření. Data z náramku (Google Health), záložně z telefonu
// (HC Webhook) a ruční měření. Bez připojených služeb stránka vysvětlí, co připojením přibude.
import { h, mount } from '../core/dom.js';
import { fmt, addDays, diffDays, plural } from '../core/fmt.js';
import { api, isQuiet, ApiError } from '../core/api.js';
import {
  card, stat, statRow, button, badge, notice, kv, empty, modal, form, toast, errorText, ask, table, list, row,
  barChart, lineChart, spark, seg, progress, copyButton, iconButton,
} from '../core/ui.js';
import { qrSvg } from '../core/qr.js';
import { registerPage, refresh, routeExists, href } from '../core/router.js';
import { renderSpanek, renderTrendy, renderSouvislosti, NOT_MEDICAL, SRC } from './zarizeni-analyza.js';

const GOOGLE_ERRORS = {
  TEMP: 'Google byl dočasně nedostupný, zkusí se to znovu.',
  REAUTH: 'Přístup ke Googlu vypršel. Připojte ho znovu v Nastavení → Google.',
  ACCOUNT_NOT_LINKED: 'Účet Google není propojený s aplikací Google Health. Přihlaste se do ní v telefonu.',
  CLIENT: 'Google odmítl klienta. Zkontrolujte připojení v Nastavení → Google.',
  AUTH: 'Google odmítl přístup. Připojte ho znovu v Nastavení → Google.',
};
// dotahování historie se samo nenaváže: přechodnou chybu už několikrát zkoušelo znovu
const HISTORY_ERRORS = { ...GOOGLE_ERRORS, TEMP: 'Google byl opakovaně nedostupný nebo přetížený. Klepněte znovu na Dotáhnout historii, naváže se, kde skončilo.' };
const HISTORY_CHOICES = [{ id: '90', label: '90 dní' }, { id: '365', label: 'rok' }, { id: '730', label: '2 roky' }];
const isDayText = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const HC_TYPES = 'STEPS,DISTANCE,TOTAL_CALORIES,ACTIVE_CALORIES,HEART_RATE,HEART_RATE_VARIABILITY,RESTING_HEART_RATE,SLEEP,RESPIRATORY_RATE,SKIN_TEMPERATURE,EXERCISE,WEIGHT,BODY_FAT,BLOOD_PRESSURE,BODY_TEMPERATURE,OXYGEN_SATURATION';
const STEP_HELP = 'Kroky z Google Health API bývají o 0,3 až 15 % nižší než v aplikaci Google Health. Rozhraní nepočítá kroky, které náramek nezaznamenal na zápěstí, a sčítá krátké záznamy místo celodenního počítadla aplikace. Google o rozdílu ví a pracuje na sjednocení. Údaj z telefonu (Health Connect) se může lišit opět jinak. Aplikace Moje hodnoty ze zdrojů nikdy nesčítá: pro každý den bere jeden zdroj v pořadí ruční zápis, Google, telefon.';

const pollEvery = (signal, ms, fn) => {
  let t = null;
  const loop = async () => { if (signal.aborted) return; try { if ((await fn()) === false) return; } catch (e) { if (isQuiet(e)) return; } if (!signal.aborted) t = setTimeout(loop, ms); };
  t = setTimeout(loop, ms);
  signal.addEventListener('abort', () => clearTimeout(t), { once: true });
};

// ───────────── telefon ─────────────

function phoneSteps(origin) {
  return h('ol.steps',
    h('li', h('b', 'Propojte Google Health s Health Connect: '), 'v aplikaci Google Health vlevo nahoře ', h('b', 'Připojení → Partnerské aplikace'), ', v části Přidat připojení ', h('b', 'Synchronizujte své oblíbené zdravotní aplikace → Nastavit → Přijmout'), ', vyberte data a povolte vše včetně zápisu a přístupu na pozadí.'),
    h('li', h('b', 'Zapněte v telefonu Tailscale'), ', nechte ho běžet trvale a vyjměte ho z úspory baterie. Bez něj telefon na Umbrel nedosáhne.'),
    h('li', h('b', 'Nainstalujte HC Webhook'), ' z Google Play (vývojář mcnaveen, balíček com.hcwebhook.app; pozor na placenou aplikaci podobného jména). Potřebuje Android 12 nebo novější.'),
    h('li', 'Na úvodní obrazovce ', h('b', 'What to sync'), ' zapněte Steps, Distance, Total Calories, Heart Rate, Heart Rate Variability, Resting Heart Rate, Sleep, Respiratory Rate, Skin Temperature, Exercise, Weight, Body Fat, Blood Pressure, Body Temperature a Oxygen Saturation. Klepněte na ', h('b', 'Allow access'), ' a v Health Connect povolte vše, i přístup na pozadí a ke starším datům. ', h('b', 'Resolution'), ' nechte výchozí.'),
    h('li', 'Tady klepněte na ', h('b', 'Vytvořit přístup pro telefon'), '. Ve verzi 1.9.40 a novější stačí naskenovat QR kód. Jinak v HC Webhook ', h('b', 'Webhooks → Add webhook'), ', vložte adresu ', h('code', `${origin}/ingest/hc`), ', otevřete přidaný webhook a v části ', h('b', 'Headers'), ' přidejte Key ', h('code', 'Authorization'), ' a Value ', h('code', 'Bearer token'), '. ', h('b', 'Nejdřív Add Header, teprve pak Save'), ' (jinak se hlavička ztratí). Delivery format nechte ', h('b', 'JSON (HTTP POST)'), '.'),
    h('li', 'Klepněte na ', h('b', 'Test Webhook'), '. Tady se musí ukázat „Test z telefonu dorazil“. Když telefon hlásí úspěch, ale tady nic není, zkontrolujte adresu a dál nic nezapínejte, data by se ztratila.'),
    h('li', h('b', 'When to sync → Interval'), ', zadejte 15 minut a ', h('b', 'Save'), '. Při hlášce Battery Optimization Active klepněte na ', h('b', 'Fix Now'), '.'),
    h('li', 'Klepněte na ', h('b', 'Sync now'), '. Přijdou poslední dva dny; starší přes ', h('b', 'Time range → Past 30 Days'), '.'));
}

function phoneStatus(p) {
  const counts = Object.entries(p.lastCounts ?? {}).map(([k, n]) => `${k} ${n}`).join(', ');
  return kv([
    ['Stav', p.configured ? `nastaveno ${fmt.rel(p.createdAt)}` : 'zatím nenastaveno'],
    ['Naposledy přijato', p.lastReceivedAt ? `${fmt.rel(p.lastReceivedAt)} (${fmt.dateTime(p.lastReceivedAt)})` : null],
    ['Test z telefonu', p.lastTestAt ? `dorazil ${fmt.rel(p.lastTestAt)}` : 'zatím nedorazil'],
    ['Poslední dávka', counts ? `${counts}${p.lastSkipped ? `; přeskočeno ${p.lastSkipped}` : ''}` : null],
  ]);
}

function tokenModal(token, path, since) {
  const url = `${location.origin}${path}`;
  const link = `hcwebhook://add?v=1&name=Moje&url=${encodeURIComponent(url)}&secret=${encodeURIComponent(token)}&types=${HC_TYPES}`;
  const waiting = h('p', { role: 'status' }, 'Čekám na test z telefonu (tlačítko Test Webhook)…');
  const ac = new AbortController();
  const m = modal('Přístup pro telefon', h('div.col',
    notice('Token se ukazuje jen teď. Když ho ztratíte, vytvořte nový; starý tím přestane platit.', { tone: 'warn', title: 'Jen jednou:' }),
    h('div.grid.auto', { style: { '--min': '13rem' } },
      h('div', qrSvg(link, { level: 'M', label: 'QR kód pro přidání webhooku v aplikaci HC Webhook' }), h('p.help', 'Naskenujte v HC Webhook 1.9.40 a novějším.')),
      h('div.col',
        kv([['Adresa', h('span.mono', url)], ['Hlavička', h('span.mono', 'Authorization')], ['Hodnota', h('span.mono', `Bearer ${token}`)]]),
        h('div.row', copyButton(url, { label: 'Kopírovat adresu' }), copyButton(`Bearer ${token}`, { label: 'Kopírovat hodnotu hlavičky' })))),
    waiting), { size: 'wide', persist: true, onClose: () => ac.abort() });
  pollEvery(ac.signal, 3000, async () => {
    const p = await api.get('/zarizeni/telefon', { background: true, signal: ac.signal });
    if (p.lastTestAt && p.lastTestAt !== since) { mount(waiting, notice('Test z telefonu dorazil. Spojení funguje.', { tone: 'good' })); return false; }
    return true;
  });
  return m;
}

async function phoneSetup() {
  const box = h('div.col');
  const m = modal('Odesílání z telefonu', box, { size: 'wide' });
  const show = async () => {
    const p = await api.get('/zarizeni/telefon');
    const create = async () => {
      const r = await api.post('/zarizeni/telefon');
      m.close();
      tokenModal(r.token, r.path, p.lastTestAt);
    };
    mount(box,
      h('p', 'Záložní cesta, když Google Health API nejde použít: aplikace HC Webhook v telefonu s Androidem posílá data z Health Connect přímo sem. SpO₂ a aktivní kalorie z Fitbit Air touto cestou nepřijdou, ty umí jen Google Health API.'),
      phoneStatus(p),
      notice('Adresa musí mít port 8421. Na portu 8420 odpoví telefonu přihlášení do Umbrelu: telefon pak hlásí úspěch, ale data se ztratí. Proto vždy počkejte na „Test z telefonu dorazil“. Adresu chrání jen token, v Umbrelu se nic nepovoluje.', { tone: 'warn' }),
      phoneSteps(location.origin),
      h('div.row',
        button(p.configured ? 'Vytvořit nový token' : 'Vytvořit přístup pro telefon', { kind: p.configured ? 'plain' : 'primary', icon: 'key', onclick: create }),
        p.configured ? button('Odpojit telefon', {
          kind: 'danger', icon: 'x',
          onclick: async () => {
            if (!(await ask('Odpojit telefon?', 'Token přestane platit a telefon už nic nepošle. Přijatá data zůstanou.', { ok: 'Odpojit', danger: true }))) return;
            await api.del('/zarizeni/telefon');
            toast('Telefon je odpojený.', 'good');
            await show();
          },
        }) : null));
  };
  try { await show(); } catch (e) { if (!isQuiet(e)) mount(box, notice(errorText(e), { tone: 'bad' })); }
  await m.closed;
  refresh();
}

// ───────────── přehled ─────────────

function googleBlock(st, signal) {
  const g = st.google;
  if (!g.module) return null;
  if (g.state === 'nepripojeno') {
    return h('div.col',
      h('p', 'Připojením přibude spánek s fázemi, kroky, tep, HRV, SpO₂, dech a teplota kůže z náramku, automaticky každých 30 minut.'),
      routeExists('nastaveni', 'google') ? h('div.row', button('Připojit Google Health', { icon: 'link', href: href('nastaveni', 'google') })) : null);
  }
  const dev = g.devices?.[0];
  const block = h('div.col');
  const draw = s => {
    const hst = s.history;
    const running = hst?.running;
    const done = hst?.status === 'hotovo';
    // po dokončení zbývají jen delší období, než je už stažené
    const covered = done && isDayText(hst.from) ? diffDays(hst.from, s.today) : 0;
    const choices = HISTORY_CHOICES.filter(c => Number(c.id) > covered);
    const days = choices.length ? seg(choices, done ? choices[0].id : '365', () => {}, { label: 'Kolik dní dotáhnout', size: 'sm' }) : null;
    const waiting = running && hst.error?.code === 'TEMP' && hst.error.retryAt ? ` Google je teď přetížený, další pokus v ${fmt.time(hst.error.retryAt)}.` : '';
    const histText = !hst ? 'Starší data z náramku zatím nejsou stažená.'
      : running ? `Dotahuji historii: ${hst.done} z ${hst.total} dávek.${waiting}`
        : done ? `Historie od ${fmt.date(hst.from)} je stažená (${fmt.rel(hst.finishedAt)}).`
          : hst.status === 'chyba' ? `Dotahování skončilo chybou: ${HISTORY_ERRORS[hst.error?.code] ?? 'zkuste to znovu později.'}`
            : 'Dotahování bylo přerušeno; další spuštění naváže, kde skončilo.';
    mount(block,
      kv([
        ['Stav', s.google.state === 'pripojeno' ? badge('připojeno', 'good') : badge(s.google.state === 'znovu' ? 'je potřeba znovu připojit' : 'chyba', 'warn')],
        ['Náramek', dev ? `${dev.version ?? 'zařízení'}${dev.battery !== null ? `, baterie ${dev.battery} %` : ''}` : null],
        ['Synchronizace náramku', s.google.lastSyncTime ? fmt.rel(s.google.lastSyncTime) : null],
        ['Naposledy staženo', s.google.lastOkAt ? fmt.rel(s.google.lastOkAt) : null],
      ]),
      s.google.error ? notice(GOOGLE_ERRORS[s.google.error.code] ?? 'Poslední stažení se nepovedlo.', { tone: 'warn' }) : null,
      s.google.state === 'pripojeno' ? h('div.col',
        h('p.help', histText),
        running ? progress(hst.total ? hst.done / hst.total : null, { label: 'Dotahování historie' }) : null,
        running
          ? h('div.row', button('Zastavit', { icon: 'x', onclick: async () => { await api.del('/zarizeni/historie'); refresh(); } }))
          : days ? h('div.row', days, button(done ? 'Dotáhnout delší historii' : 'Dotáhnout historii', { icon: 'download', onclick: async () => { await api.post('/zarizeni/historie', { days: Number(days.value) }); refresh(); } })) : null) : null);
    return running;
  };
  if (draw(st)) {
    pollEvery(signal, 3000, async () => {
      const s = await api.get('/zarizeni/stav', { background: true, signal });
      const still = draw(s);
      if (!still) refresh();
      return still;
    });
  }
  return block;
}

function sourcesCard(st, signal) {
  const t = st.telefon;
  return card('Zdroje dat', { icon: 'link' },
    h('h3', 'Google Health (náramek)'),
    googleBlock(st, signal) ?? h('p.help', 'Připojení ke Googlu v této instalaci není.'),
    h('h3', 'Telefon (záloha)'),
    h('p', t.configured
      ? `HC Webhook je nastavený. ${t.lastReceivedAt ? `Naposledy přijato ${fmt.rel(t.lastReceivedAt)}.` : 'Data zatím nepřišla.'}${t.lastTestAt ? ` Test dorazil ${fmt.rel(t.lastTestAt)}.` : ''}`
      : 'Když Google Health API nejde použít, může data posílat telefon s Androidem přes aplikaci HC Webhook.'),
    h('div.row', button(t.configured ? 'Spravovat telefon' : 'Nastavit telefon', { icon: 'link', onclick: phoneSetup })),
    h('h3', 'Ruční měření'),
    h('p', st.measures ? `Zapsáno ${plural(st.measures, 'měření', 'měření', 'měření')}. Ruční zápis má přednost před náramkem.` : 'Váhu, krevní tlak, glukózu a teplotu můžete zapsat ručně.'),
    h('div.row', button('Zapsat měření', { icon: 'plus', href: href('zarizeni', 'mereni') })));
}

/** Cvičení za 14 dní (z hledání ?cviceni=den: 14 dní končících tím dnem). Stejné cvičení z Googlu i z telefonu jen jednou. */
function workoutsCard(items, from, to, today) {
  const shown = items.filter(w => w.src !== 'telefon' || !items.some(g => g.src === 'google' && g.start < w.end && w.start < g.end));
  const minutes = w => w.minutes ?? (Number.isFinite(w.end - w.start) ? (w.end - w.start) / 60_000 : null);
  const subOf = w => [
    `${fmt.dayShort(w.day)} ${fmt.time(w.start)}–${fmt.time(w.end)}`,
    w.title && w.label !== w.title ? w.label : null,
    typeof w.distanceM === 'number' ? `${fmt.num(w.distanceM / 1000, 1)} km` : null,
    typeof w.hrAvg === 'number' ? `průměrný tep ${fmt.num(w.hrAvg, 0)}` : null,
    SRC[w.src] ? `zdroj: ${SRC[w.src]}` : null,
  ].filter(Boolean).join(', ');
  return card('Cvičení', { icon: 'walk', id: 'zarizeni-cviceni', meta: to === today ? 'posledních 14 dní' : `${fmt.date(from)} – ${fmt.date(to)}` },
    list([...shown].reverse(), w => row({ title: w.title || w.label || 'Cvičení', sub: subOf(w), meta: fmt.dur(minutes(w)), icon: 'walk' }), {
      label: 'Cvičení',
      empty: 'Za tyto dny tu žádné cvičení není. Zapíše se samo, když ho zaznamená náramek (Google Health) nebo telefon; na náramku stačí spustit záznam cvičení.',
    }));
}

const lastWith = (days, key) => { for (let i = days.length - 1; i >= 0; i--) if (days[i][key] !== null && days[i][key] !== undefined) return days[i]; return null; };
const sparkOf = (days, key, label) => (days.filter(d => typeof d[key] === 'number').length > 1 ? spark(days.map(d => d[key] ?? null), { label }) : null);
const srcText = (d, g) => (d?.src?.[g] ? `zdroj: ${SRC[d.src[g]]}` : null);

async function renderPrehled(root, { signal, header, params }) {
  const st = await api.get('/zarizeni/stav', { signal });
  const today = st.today;
  // odkaz z hledání: #/zarizeni/prehled?cviceni=RRRR-MM-DD
  const asked = params?.query?.get('cviceni');
  const wTo = isDayText(asked) && asked <= today ? asked : today;
  const wFrom = addDays(wTo, -13);
  const [days, normal, workouts] = await Promise.all([
    api.get('/zarizeni/dny', { signal, query: { od: addDays(today, -13), do: today } }),
    api.get('/zarizeni/normal', { signal }),
    api.get('/zarizeni/cviceni', { signal, query: { od: wFrom, do: wTo } }),
  ]);
  if (signal.aborted) return;
  const connected = st.google.state === 'pripojeno';
  if (connected) header.actions(button('Synchronizovat', { icon: 'refresh', onclick: async () => { const r = await api.post('/zarizeni/synchronizovat'); toast(r.error ? (GOOGLE_ERRORS[r.error] ?? 'Stažení se nepovedlo.') : 'Data z Googlu jsou aktuální.', r.error ? 'warn' : 'good'); refresh(); } }));

  if (!st.days && !st.telefon.configured && st.google.state === 'nepripojeno') {
    mount(root,
      card(null, {}, empty('Zatím žádná data ze zařízení',
        'Připojte Google Health a stránka bude každých 30 minut sama stahovat spánek, kroky, tep, HRV a další údaje z náramku. Bez náramku můžete zapisovat váhu, tlak, glukózu a teplotu ručně, nebo nastavit odesílání z telefonu.',
        st.google.module && routeExists('nastaveni', 'google') ? { label: 'Připojit Google Health', icon: 'link', href: href('nastaveni', 'google') } : { label: 'Zapsat měření', icon: 'plus', href: href('zarizeni', 'mereni') })),
      sourcesCard(st, signal),
      card('Proč se kroky liší od aplikace Google', { icon: 'info' }, h('p', STEP_HELP)));
    return;
  }

  const t = days.find(d => d.day === today) ?? null;
  const sleep = lastWith(days, 'sleepMin');
  const rhr = lastWith(days, 'rhr');
  const hrv = lastWith(days, 'hrv');
  const weight = lastWith(days, 'weight');
  const norm = k => normal.metrics.find(m => m.key === k)?.normal;
  const usual = (k, digits = 0) => { const n = norm(k); return n ? `obvykle ${fmt.num(n.lo, digits)}–${fmt.num(n.hi, digits)}` : null; };
  mount(root,
    normal.deviations.length ? card('Upozornění', { icon: 'info' },
      normal.deviations.map(d => notice(`${d.text}: ${fmt.num(d.values[0], d.digits)} a ${fmt.num(d.values[1], d.digits)} ${d.unit}, obvykle ${fmt.num(d.normal.lo, d.digits)}–${fmt.num(d.normal.hi, d.digits)} ${d.unit}.`, { tone: 'info' })),
      h('p.help', NOT_MEDICAL)) : null,
    statRow(
      stat('Kroky dnes', t?.steps ?? null, t?.steps !== null && t?.steps !== undefined ? srcText(t, 'steps') : 'dnes zatím bez dat', { unit: 'kroků', spark: sparkOf(days.filter(d => d.day !== today), 'steps', 'Kroky za 14 dní') }),
      stat('Spánek', sleep ? fmt.dur(sleep.sleepMin) : null, sleep ? `${sleep.sleepStart ? `${fmt.time(sleep.sleepStart)}–${fmt.time(sleep.sleepEnd)}, ` : ''}${fmt.rel(sleep.day)}` : 'bez dat'),
      stat('Klidový tep', rhr?.rhr ?? null, rhr ? [usual('rhr'), fmt.rel(rhr.day)].filter(Boolean).join(', ') : 'bez dat', { unit: 'tepů/min', spark: sparkOf(days, 'rhr', 'Klidový tep za 14 dní') }),
      stat('HRV', hrv?.hrv ?? null, hrv ? [usual('hrv'), fmt.rel(hrv.day)].filter(Boolean).join(', ') : 'bez dat', { unit: 'ms', spark: sparkOf(days, 'hrv', 'HRV za 14 dní') }),
      stat('Váha', weight?.weight ?? null, weight ? `${fmt.rel(weight.day)}, ${srcText(weight, 'weight')}` : 'bez dat', { unit: 'kg' })),
    h('div.grid.g2',
      card('Kroky za 14 dní', { icon: 'walk', meta: 'dnešek ještě běží' },
        barChart({ items: days.map(d => ({ label: fmt.dayShort(d.day), value: d.steps ?? null })), unit: 'kroků', format: v => fmt.num(v, 0), label: 'Kroky po dnech', horizontal: false }),
        h('p.help', 'Den bez dat znamená, že náramek nebyl nošený nebo se ještě nesynchronizoval; není to nula.')),
      sourcesCard(st, signal)),
    workoutsCard(workouts, wFrom, wTo, today),
    card('Proč se kroky liší od aplikace Google', { icon: 'info' }, h('p', STEP_HELP)));
  if (isDayText(asked)) root.querySelector('#zarizeni-cviceni')?.scrollIntoView({ block: 'start' });
}

// ───────────── měření ─────────────

const KINDS = {
  vaha: { label: 'Váha', unit: 'kg', digits: 1 },
  tlak: { label: 'Krevní tlak', unit: 'mmHg', digits: 0 },
  cukr: { label: 'Glukóza', unit: 'mmol/l', digits: 1 },
  teplota: { label: 'Teplota', unit: '°C', digits: 1 },
};
const CONTEXT = { nalacno: 'nalačno', 'po-jidle': 'po jídle', jine: 'jindy' };
const valueText = m => (m.kind === 'tlak'
  ? `${fmt.num(m.value, 0)}/${fmt.num(m.value2, 0)} mmHg${m.pulse ? `, tep ${fmt.num(m.pulse, 0)}` : ''}`
  : `${fmt.num(m.value, KINDS[m.kind].digits)} ${KINDS[m.kind].unit}${m.context ? ` (${CONTEXT[m.context]})` : ''}`);
const pad = n => String(n).padStart(2, '0');

function measureForm() {
  const now = new Date();
  const fieldOf = { vaha: 'vaha', tlak: 'sys', cukr: 'cukr', teplota: 'teplota' };
  const f = form([
    { name: 'kind', label: 'Co měříte', type: 'select', required: true, options: Object.entries(KINDS).map(([value, k]) => ({ value, label: k.label })) },
    { name: 'date', label: 'Datum', type: 'date', required: true },
    { name: 'time', label: 'Čas', type: 'time', required: true },
    { name: 'vaha', label: 'Váha', type: 'number', unit: 'kg', min: 1, max: 500, required: true, inputmode: 'decimal', when: v => v.kind === 'vaha' },
    { name: 'sys', label: 'Horní tlak (systolický)', type: 'number', unit: 'mmHg', min: 40, max: 300, required: true, inputmode: 'numeric', when: v => v.kind === 'tlak' },
    { name: 'dia', label: 'Dolní tlak (diastolický)', type: 'number', unit: 'mmHg', min: 20, max: 200, required: true, inputmode: 'numeric', when: v => v.kind === 'tlak' },
    { name: 'pulse', label: 'Tep', type: 'number', unit: 'tepů/min', min: 20, max: 250, inputmode: 'numeric', when: v => v.kind === 'tlak' },
    { name: 'cukr', label: 'Glukóza', type: 'number', unit: 'mmol/l', min: 0.5, max: 50, required: true, inputmode: 'decimal', when: v => v.kind === 'cukr' },
    { name: 'context', label: 'Kdy', type: 'select', options: Object.entries(CONTEXT).map(([value, label]) => ({ value, label })), when: v => v.kind === 'cukr' },
    { name: 'teplota', label: 'Teplota', type: 'number', unit: '°C', min: 25, max: 45, required: true, inputmode: 'decimal', when: v => v.kind === 'teplota' },
    { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, maxLength: 300, full: true },
  ], { kind: 'vaha', date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, time: `${pad(now.getHours())}:${pad(now.getMinutes())}`, context: 'nalacno' }, {
    layout: 'grid', submit: 'Uložit měření', submitIcon: 'check', success: 'Měření je uložené.',
    onSubmit: async v => {
      const at = new Date(`${v.date}T${v.time}`);
      const body = { kind: v.kind, at: at.toISOString(), note: v.note };
      if (v.kind === 'vaha') body.value = v.vaha;
      if (v.kind === 'tlak') Object.assign(body, { value: v.sys, value2: v.dia, pulse: v.pulse });
      if (v.kind === 'cukr') Object.assign(body, { value: v.cukr, context: v.context });
      if (v.kind === 'teplota') body.value = v.teplota;
      try {
        await api.post('/zarizeni/mereni', body);
      } catch (e) {
        // chyba hodnoty patří k poli podle druhu měření
        if (e instanceof ApiError && ['value', 'value2', 'at'].includes(e.field)) throw new ApiError(e.message, { status: e.status, code: e.code, field: e.field === 'value' ? fieldOf[v.kind] : e.field === 'value2' ? 'dia' : 'date' });
        throw e;
      }
      f.markSaved();
      refresh();
    },
  });
  return f;
}

async function renderMereni(root, { signal }) {
  const items = await api.get('/zarizeni/mereni', { signal });
  if (signal.aborted) return;
  const byKind = k => items.filter(m => m.kind === k).sort((a, b) => (a.at < b.at ? -1 : 1));
  const remove = async m => {
    await api.del(`/zarizeni/mereni/${m.id}`);
    toast('Měření je v koši.', 'info', { action: { label: 'Vrátit', onclick: async () => { await api.post(`/zarizeni/mereni/${m.id}/obnovit`); refresh(); } } });
    refresh();
  };
  const charts = [];
  const w = byKind('vaha');
  if (w.length > 1) charts.push(card('Váha', { icon: 'pulse' }, lineChart({ series: [{ name: 'Váha', points: w.map(m => [m.at, m.value]) }], unit: 'kg', label: 'Váha z ručních měření' })));
  const bp = byKind('tlak');
  if (bp.length > 1) charts.push(card('Krevní tlak', { icon: 'heart' }, lineChart({ series: [{ name: 'Horní', points: bp.map(m => [m.at, m.value]) }, { name: 'Dolní', points: bp.map(m => [m.at, m.value2]) }], unit: 'mmHg', label: 'Krevní tlak z ručních měření' })));
  const gl = byKind('cukr');
  if (gl.length > 1) charts.push(card('Glukóza', { icon: 'lab' }, lineChart({ series: [{ name: 'Glukóza', points: gl.map(m => [m.at, m.value]) }], unit: 'mmol/l', label: 'Glukóza z ručních měření' })));
  const tp = byKind('teplota');
  if (tp.length > 1) charts.push(card('Teplota', { icon: 'pulse' }, lineChart({ series: [{ name: 'Teplota', points: tp.map(m => [m.at, m.value]) }], unit: '°C', label: 'Teplota z ručních měření' })));
  mount(root,
    h('div.grid.g2',
      card('Zapsat měření', { icon: 'plus' }, measureForm(), h('p.help', 'Ruční zápis má pro daný den přednost před údajem z náramku nebo telefonu.')),
      card('Zapsaná měření', { icon: 'note', meta: items.length ? plural(items.length, 'záznam', 'záznamy', 'záznamů') : null },
        table([
          { key: 'at', label: 'Kdy', primary: true, render: m => fmt.dateTime(m.at), value: m => m.at },
          { key: 'kind', label: 'Druh', render: m => KINDS[m.kind].label },
          { key: 'value', label: 'Hodnota', render: valueText, sort: false },
          { key: 'note', label: 'Poznámka', hideOnCard: true, sort: false },
          { key: 'del', label: 'Smazat', sort: false, render: m => iconButton('trash', `Smazat měření ${fmt.dateTime(m.at)}`, { onclick: () => remove(m) }) },
        ], items, { sort: { key: 'at', dir: 'desc' }, limit: 20, caption: 'Ruční měření', empty: empty('Zatím žádné měření', 'Zapište první měření formulářem: váhu, krevní tlak, glukózu nebo teplotu.') }))),
    charts.length ? h('div.grid.g2', charts) : null,
    notice(NOT_MEDICAL, { tone: 'info' }));
}

registerPage({
  id: 'zarizeni', label: 'Zařízení', icon: 'zarizeni', group: 'zdravi', comp: 'ops',
  subs: [
    { id: 'prehled', label: 'Přehled', render: renderPrehled },
    { id: 'spanek', label: 'Spánek', render: renderSpanek },
    { id: 'trendy', label: 'Trendy', render: renderTrendy },
    { id: 'souvislosti', label: 'Souvislosti', render: renderSouvislosti },
    { id: 'mereni', label: 'Měření', render: renderMereni },
  ],
});
