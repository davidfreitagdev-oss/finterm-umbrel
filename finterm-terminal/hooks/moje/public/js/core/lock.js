// Zámek: první nastavení, odemčení, obnova hesla a zálohy, odpočet do zamčení, potvrzení heslem a samotné zamčení.
import { h, mount, uid } from './dom.js';
import { fmt, plural } from './fmt.js';
import { icon, logo } from './icons.js';
import { api, token, currentToken, configure, endSession, isQuiet, probe, REAUTH_TEXT } from './api.js';
import { passHeaders, savePass, onPass, takeTicket, keepTicket, onTicket, rememberPath, fintermUrl } from './vstup.js';
import { button, toast, modal, ask, notice, progress, copyButton, sheet, printSheets, clearPrint, closeAllModals, hasUnsaved, announce, clearLive, errorText } from './ui.js';

const MINUTE = 60_000;
const ABSOLUTE_MS = 12 * 60 * MINUTE;
const WARN_S = 60;
// pevný konec přihlášení (12 hodin) činnost neposune, proto se varuje dřív, ať je čas rozepsané uložit
const LIMIT_WARN_S = 5 * 60;
const SESSION_KEY = 'moje.session';
const PENDING_KEY = 'moje.keyPending';

// ───────────── síla hesla ─────────────
// Stejná pravidla jako server (lib/auth.js); server rozhoduje, tady jde jen o okamžitou zpětnou vazbu.

const COMMON = ['password', 'passw', 'pass', 'heslo', 'mojeheslo', 'tajneheslo', 'tajne', 'admin', 'administrator', 'root', 'user', 'uzivatel', 'login', 'welcome',
  'letmein', 'iloveyou', 'miluju', 'milujute', 'qwerty', 'qwertz', 'monkey', 'dragon', 'football', 'baseball', 'fotbal', 'hokej', 'sunshine', 'princess', 'princezna',
  'master', 'shadow', 'superman', 'batman', 'ahoj', 'nevim', 'sparta', 'slavia', 'praha', 'brno', 'ostrava', 'cesko', 'ceskarepublika', 'moje', 'zdravi', 'server',
  'nas', 'home', 'domov', 'finterm', 'umbrel', 'abc', 'abcd', 'test', 'demo', 'changeme', 'default', 'secret'];
const ROWS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'qwertzuiop', 'asdfghjkl', 'yxcvbnm', 'zxcvbnm', '+ěščřžýáíé'];
const RUNS = [...ROWS, ...ROWS.map(r => [...r].reverse().join(''))];
const norm = s => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

function outsideRuns(s) {
  let left = 0;
  for (let i = 0; i < s.length;) {
    let n = 0;
    for (const r of RUNS) {
      let k = Math.min(r.length, s.length - i);
      while (k >= 3 && !r.includes(s.slice(i, i + k))) k--;
      if (k >= 3) n = Math.max(n, k);
    }
    if (n) i += n; else { left++; i++; }
  }
  return left;
}
function commonWords(s) {
  const best = [0, ...Array(s.length).fill(Infinity)];
  for (let i = 1; i <= s.length; i++) for (const w of COMMON) if (i >= w.length && best[i - w.length] + 1 < best[i] && s.startsWith(w, i - w.length)) best[i] = best[i - w.length] + 1;
  return best[s.length];
}

/** Důvod, proč server heslo odmítne, nebo null. */
export function passwordProblem(password) {
  const s = String(password ?? '').normalize('NFKC');
  const chars = [...s];
  if (chars.length < 12) return 'Heslo musí mít aspoň 12 znaků.';
  if (chars.length > 256) return 'Heslo může mít nejvýš 256 znaků.';
  const low = s.toLowerCase();
  if (new Set(low).size < 5) return 'Heslo se skládá jen z několika opakovaných znaků.';
  for (let p = 1; p <= 6; p++) if ([...low].every((c, i) => c === low[i % p])) return 'Heslo je jen opakování stejného kousku.';
  if (outsideRuns(low) < 4) return 'Heslo je jen řada znaků z klávesnice nebo abecedy.';
  const words = norm(s).replace(/[^a-z]/g, '');
  if (words && commonWords(words) <= 2) return 'Heslo se skládá jen z běžného slova. Zvolte delší větu nebo několik nesouvisejících slov.';
  return null;
}

// 256 slov bez diakritiky: pět náhodných dá 40 bitů, číslo 0–99 dalších 6,6.
const WORDS = ('auto balon barva bota brana bratr bunda cesta cibule citron cukr datel deska dort drak duha fazole film forma fotka guma hala hlava hora hrad hrnek husa jablko '
  + 'jahoda jazyk jedle jezero kabel kachna kakao kamen kanoe kapr karta kasna kladivo kniha kocka kolo koruna kostel koza krab kraj kreda kruh kufr lampa lavice les lev lilie list '
  + 'louka lucerna mapa med meloun metla moucha mrak mrkev noha obraz ocel okno opice orel ostrov oves ovoce palma papir park pavouk pero pes plast plot pohar pole postel potok '
  + 'prase pstruh pumpa radio raketa rohlik ryba sad sanky seno skala slon sova stan strom sukne tabule talir tanec telefon traktor trava tygr ucho ulice vagon valec vana vata '
  + 'vedro velryba vesta vidle vino voda vlak vlna vlk vrana vrba zahrada zajic zamek zebra zima zlato zub zvon bobr budova buben cerpadlo dalnice deka divadlo dukat '
  + 'garaz gong hadr harfa hodiny houba houpacka hvezda chata chleba chodba jaro jelen jehla jogurt kabina kaktus kamna kanal kapsa kaple kino klavir klika klubko koberec '
  + 'kohout kokos kompas komin konev kopec kotva koule krabice kresba krtek kuchar kytara labut lahev liska loutka lopata lustr mandle maska mince mlha most motyl myska nuzky '
  + 'okurka olej omacka orech oslik ovce paleta pastelka pekarna perla pila plachta planeta plaz polstar porcelan prsten puding pyramida rajce rebrik robot rodina ruka '
  + 'salam sardinka semafor sklenice skrinka slama slepice smetana sneh socha spona stopa stroj struna svetlo talent tenis tisk trubka tunel vejce vesnice '
  + 'vidlicka vitamin vlajka vodopad volant vrtule zebrik zeli zelva zidle zirafa zrnko zvonek').split(' ');

/** Návrh hesla z pěti náhodných slov a čísla (crypto.getRandomValues funguje i bez HTTPS). */
export function suggestPassword() {
  const r = new Uint32Array(6);
  crypto.getRandomValues(r);
  const words = [...r.slice(0, 5)].map(x => WORDS[x % WORDS.length]);
  return `${words.join(' ')} ${r[5] % 100}`;
}

// Jedno slovo ze slovníku českých tvarů má řádově 2^20 možností, ať je jakkoli dlouhé; delší slovo není náhodnější.
const WORD_BITS = 20;
const GUESSES_PER_S = 10_000;
const TIMES = [
  [3600, 'za méně než hodinu'],
  [86_400 * 30, 'za dny až týdny'],
  [86_400 * 365 * 2, 'za měsíce'],
  [86_400 * 365 * 200, 'za roky'],
  [86_400 * 365 * 1e5, 'za staletí'],
];

/**
 * Poctivý odhad: slovo se počítá jako slovo ze slovníku, ne jako náhodná písmena; útočník zkouší řádově 10 000 hesel za sekundu
 * (scrypt s 128 MiB paměti zpomaluje i výkonné grafické karty). Heslo z jednoho slova je nejvýš „Slabé“.
 * → {bits, level 0–4, label, time ('za staletí'│null = v dohledné době ne), sentence (celá věta o odhadu), hint│null, problem│null}
 */
export function strength(password) {
  const problem = passwordProblem(password);
  const s = String(password ?? '');
  if (!s) return { bits: 0, level: 0, label: '', time: null, sentence: '', hint: null, problem: null };
  let bits = 0, words = 0, wordBits = 0;
  const gen = norm(s).split(' ');
  if (gen.length === 6 && gen.slice(0, 5).every(w => WORDS.includes(w)) && /^\d{1,2}$/.test(gen[5])) {
    bits = 5 * Math.log2(WORDS.length) + Math.log2(100);
    words = 5;
    wordBits = 5 * Math.log2(WORDS.length);
  } else {
    for (const t of norm(s).match(/\p{L}+|\d+|[^\p{L}\d\s]+/gu) ?? []) {
      if (/^\p{L}+$/u.test(t)) {
        const b = COMMON.includes(t) ? 4 : Math.min(t.length * 4.7, WORD_BITS);
        words++;
        wordBits += b;
        bits += b;
      } else if (/^\d+$/.test(t)) bits += /^(19|20)\d\d$/.test(t) ? 6 : Math.min(t.length * 3.32, 4 + t.length * 2.5);
      else bits += [...t].length * 4.5;
    }
    // velká písmena uvnitř slov přidají málo, velké písmeno na začátku slova nic
    bits += Math.min(4, (s.match(/(?<=\p{L})\p{Lu}/gu) ?? []).length);
  }
  const single = words === 1 && bits - wordBits < WORD_BITS;
  let level = problem ? 0 : bits < 35 ? 1 : bits < 45 ? 2 : bits < 56 ? 3 : 4;
  if (single) level = Math.min(level, 1);
  const seconds = 2 ** Math.max(0, bits - 1) / GUESSES_PER_S;
  const time = TIMES.find(([limit]) => seconds < limit)?.[1] ?? null;
  const sentence = `Útočník, který by získal kopii dat, by ho zkoušením ${time ? `uhodl ${time}` : 'v dohledné době neuhodl'}.`;
  const hint = single && !problem ? 'Jedno slovo se hádá snadno, i když je dlouhé. Přidejte další nesouvisející slova.' : null;
  return { bits: Math.round(bits), level, label: ['Nejde použít', 'Slabé', 'Použitelné', 'Silné', 'Velmi silné'][level], time, sentence, hint, problem };
}

/** Pole pro nové heslo s ukazatelem síly a návrhem. → {el, value(), focus(), setError(text), input, again} */
export function newPasswordFields({ label = 'Nové heslo', autofocus = true } = {}) {
  const id = uid('pw');
  const input = h('input.in', { id, type: 'password', autocomplete: 'new-password', spellcheck: 'false', autocapitalize: 'off', required: true, 'aria-describedby': `${id}-s ${id}-e`, autofocus });
  const again = h('input.in', { id: `${id}-2`, type: 'password', autocomplete: 'new-password', spellcheck: 'false', autocapitalize: 'off', required: true, 'aria-describedby': `${id}-e2` });
  const meter = h('div.pw-meter', { 'aria-hidden': 'true' }, [0, 1, 2, 3].map(() => h('i')));
  const verdict = h('p.pw-v', { id: `${id}-s`, 'aria-live': 'polite' });
  const err = h('p.field-err', { id: `${id}-e`, hidden: true });
  const err2 = h('p.field-err', { id: `${id}-e2`, hidden: true });
  const toggle = button('Zobrazit', { kind: 'link', size: 'sm', icon: 'eye', onclick: () => {
    const show = input.type === 'password';
    input.type = again.type = show ? 'text' : 'password';
    toggle.querySelector('.btn-l').textContent = show ? 'Skrýt' : 'Zobrazit';
  } });
  const suggest = button('Navrhnout heslo', { kind: 'link', size: 'sm', icon: 'refresh', onclick: () => {
    const p = suggestPassword();
    input.value = again.value = p;
    input.type = again.type = 'text';
    toggle.querySelector('.btn-l').textContent = 'Skrýt';
    update();
    // heslo samo do živé oblasti nikdy: zůstalo by v DOM i po zamčení
    announce('Heslo je navržené a zobrazené v poli.');
  } });
  let t;
  function update() {
    const r = strength(input.value);
    meter.dataset.level = String(input.value ? r.level : -1);
    if (!input.value) mount(verdict, h('span.muted', 'Doporučujeme několik nesouvisejících slov, třeba z „Navrhnout heslo“. Delší je lepší než složitější.'));
    else if (r.problem) mount(verdict, h('strong', r.label), ` – ${r.problem}`);
    else if (r.hint) mount(verdict, h('strong', r.label), ` – ${r.hint} ${r.sentence}`);
    else mount(verdict, h('strong', r.label), ` – odhadem ${r.bits} bitů. ${r.sentence}`);
    err.hidden = true;
    input.removeAttribute('aria-invalid');
  }
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(update, 120); });
  again.addEventListener('input', () => { err2.hidden = true; again.removeAttribute('aria-invalid'); });
  const el = h('div.pw',
    h('div.field', h('div.field-lr', h('label.field-l', { for: id }, label), h('span.pw-tools', suggest, toggle)), input, meter, verdict, err),
    h('div.field', h('label.field-l', { for: `${id}-2` }, 'Heslo znovu'), again, err2),
    h('p.help', 'Odhad nezná vaše zvyky: heslo, které používáte jinde, nebo známý citát je slabé, i když vypadá dlouze.'));
  update();
  return {
    el, input, again,
    value: () => input.value,
    /** Ověří pravidla a shodu; vrátí true, nebo ukáže chybu. */
    check() {
      const problem = passwordProblem(input.value);
      const show = (box, inp, text) => { box.textContent = text; box.hidden = false; inp.setAttribute('aria-invalid', 'true'); inp.focus(); };
      if (problem) { show(err, input, problem); return false; }
      if (input.value !== again.value) { show(err2, again, 'Hesla se neshodují.'); return false; }
      return true;
    },
    setError(text, which = 'first') { const [box, inp] = which === 'again' ? [err2, again] : [err, input]; box.textContent = text; box.hidden = !text; inp.setAttribute('aria-invalid', 'true'); inp.focus(); },
  };
}

// ───────────── relace a odpočet ─────────────

const state = { minutes: 15, deadline: 0, createdAt: 0, open: false, warned: null, lastInput: Date.now() };
const ticks = new Set();
let tickTimer = null, onUnlockedCb = () => {}, onLockedCb = () => {}, screenRoot = null, pinging = false;
// záchranný klíč je právě na obrazovce (zavření karty se zeptá, zamčení příznak vynuluje)
let keyShown = false;
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('moje') : null;

function saveSession() {
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ createdAt: state.createdAt, minutes: state.minutes })); } catch { /* bez úložiště */ }
}
function loadSession() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null'); } catch { return null; }
}

/** Zbývající sekundy do zamčení (pro horní lištu). */
export const secondsLeft = () => (state.open ? Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000)) : 0);
export const lockMinutes = () => state.minutes;
/** Odběr odpočtu: fn({left, warn}) každou sekundu. */
export function onTick(fn) { ticks.add(fn); return () => ticks.delete(fn); }
/** Uživatel se od daného okamžiku něčeho dotkl (klávesnice, myš, posun)? */
export const activeSince = t => state.lastInput > t;

/** Konec určuje strop 12 hodin od odemčení, ne nečinnost: další činnost ho neposune. */
const atLimit = () => state.deadline >= state.createdAt + ABSOLUTE_MS;

function bump() {
  if (!state.open) return;
  state.deadline = Math.min(Date.now() + state.minutes * MINUTE, state.createdAt + ABSOLUTE_MS);
  // varování před nečinností činností končí, varování před stropem platí dál
  if (state.warned === 'idle') { state.warned = null; warnToast?.close(); }
}

/** Nastavení doby zamčení změněné v Nastavení. */
export function setLockMinutes(n) {
  state.minutes = n;
  saveSession();
  bump();
}

let warnToast = null;
function tick() {
  if (!state.open) return;
  const left = secondsLeft(), limit = atLimit();
  const warn = left <= (limit ? LIMIT_WARN_S : WARN_S);
  for (const fn of ticks) fn({ left, warn });
  // obrazovky bez dotazování na server (záchranný klíč při založení) prodlouží relaci samy, když s nimi uživatel pracuje
  if (!limit && left <= WARN_S + 30 && left > 0 && !pinging && activeSince(Date.now() - MINUTE)) {
    pinging = true;
    keepAlive().finally(() => { pinging = false; });
  }
  const kind = limit ? 'limit' : 'idle';
  if (warn && left > 0 && state.warned !== kind) {
    warnToast?.close();
    state.warned = kind;
    // system: varování se ukáže i na obrazovce se záchranným klíčem, kde je aplikace ještě skrytá
    warnToast = limit
      ? toast(`Přihlášení trvá nejvýš 12 hodin a skončí v ${fmt.time(state.deadline)}. Uložte si rozepsané, potom se znovu odemkněte.`, 'warn', { system: true, timeout: left * 1000 })
      : toast('Za minutu se stránka kvůli nečinnosti zamkne. Rozepsaný text by se ztratil.', 'warn', { system: true, timeout: WARN_S * 1000, action: { label: 'Pokračovat v práci', onclick: () => keepAlive() } });
  }
  if (left <= 0) lockNow({ reason: kind });
}

/** Prodlouží relaci na serveru i v odpočtu. */
export async function keepAlive() {
  try { await api.get('/worker'); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad', { system: true }); }
}

function startSession({ token: t, minutes, idleLeft }) {
  token.set(t);
  const now = Date.now();
  state.minutes = minutes ?? 15;
  state.createdAt = now;
  state.deadline = now + (idleLeft ?? state.minutes * 60) * 1000;
  state.open = true;
  state.warned = null;
  saveSession();
  clearInterval(tickTimer);
  tickTimer = setInterval(tick, 1000);
}

function resumeSession() {
  const s = loadSession();
  state.minutes = s?.minutes ?? 15;
  state.createdAt = s?.createdAt ?? Date.now();
  state.open = true;
  state.warned = null;
  bump();
  clearInterval(tickTimer);
  tickTimer = setInterval(tick, 1000);
}

for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'input']) addEventListener(type, () => { state.lastInput = Date.now(); }, { passive: true, capture: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

// ───────────── zamčení ─────────────

const REASONS = {
  idle: () => `Stránka se zamkla po ${plural(state.minutes, 'minutě', 'minutách', 'minutách')} nečinnosti.`,
  limit: () => 'Přihlášení trvá nejvýš 12 hodin a právě skončilo. Pokračujte novým odemčením.',
  expired: () => 'Přihlášení skončilo – vypršelo, nebo bylo ukončeno v jiném okně či po změně hesla.',
  locked: () => 'Data jsou zamčená. Odemkněte je heslem.',
  manual: () => 'Zamčeno. Obsah stránky byl odstraněn.',
  full: () => 'Vše je zamčené: soukromá i provozní část. Pošta, připomínky a AI neběží, dokud Moje znovu neodemknete.',
};
const UNSAVED_LOST = 'Rozepsaný text se neuložil.';
/** Proč je stránka zamčená; když se zamčením ztratil rozepsaný formulář, řekne i to. */
const lockedText = (text, lost) => (lost ? `${text} ${UNSAVED_LOST}` : text);
const FULL_PENDING = 'Toto okno je zamčené. Zamykám i server…';
const FULL_FAILED = 'Toto okno je zamčené, ale server se nepodařilo zamknout úplně: obě části trezoru můžou být dál otevřené a ostatní okna přihlášená. Zkontrolujte připojení, odemkněte a zvolte „Zamknout úplně“ znovu.';
const FULL_NO_PASS = 'Toto okno je zamčené, ale server zůstal odemčený: vstup přes FinTerm na tomto zařízení vypršel a bez něj server zamknout nejde. Otevřete Moje přes FinTerm, odemkněte a zvolte „Zamknout úplně“ znovu.';

/** Okamžitě odstraní obsah, zruší požadavky a adresy blob:, smaže token. → true, když se tím ztratil rozepsaný text. */
function wipe(reason) {
  const html = document.documentElement;
  const lost = hasUnsaved();
  html.classList.add('is-locked');
  state.open = false;
  keyShown = false;
  clearInterval(tickTimer);
  warnToast?.close();
  closeAllModals();
  clearPrint();
  endSession();
  token.clear();
  try { sessionStorage.removeItem(SESSION_KEY); } catch { /* nic */ }
  document.getElementById('toasts')?.replaceChildren();
  // živá oblast pro čtečky smí obsahovat jen to, co je vidět; po zamčení nic
  clearLive();
  document.getElementById('app').replaceChildren();
  document.title = 'Moje – zamčeno';
  // filtry a dotazy z adresy (#/stranka?…) nemají zůstat na zamčené obrazovce ani v historii karty
  const hash = location.hash, cut = hash.indexOf('?');
  if (cut >= 0) { try { history.replaceState(null, '', hash.slice(0, cut)); } catch { /* nic */ } }
  onLockedCb(reason);
  return lost;
}

/** Zamkne server: {full} obě části a všechna okna, jinak jen tuto relaci. → 'ok' (potvrzeno), 'vstup' (chybí platná propustka), nebo null. */
async function lockServer(t, full) {
  if (!t) return null;
  try {
    const res = await fetch('/api/lock', { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', ...passHeaders() }, body: JSON.stringify({ full }), keepalive: true, credentials: 'omit', cache: 'no-store', redirect: 'manual' });
    if (res.ok) return 'ok';
    return res.status === 403 && (await res.json()).code === 'VSTUP' ? 'vstup' : null;
  } catch { return null; }
}

/**
 * Zamkne stránku. {full:true} zavře na serveru obě části a ukončí všechna přihlášení (i v jiných oknech).
 * {confirm:true} se nejdřív zeptá, je-li rozepsaný formulář.
 */
export async function lockNow({ full = false, reason = full ? 'full' : 'manual', confirm = false } = {}) {
  if (!state.open && !full) return;
  if (confirm && hasUnsaved(document.getElementById('app'))) {
    if (!(await ask('Zamknout a zahodit rozepsané?', 'Ve formuláři jsou neuložené změny. Zamčením se ztratí.', { ok: 'Zamknout', cancel: 'Zpět' }))) return;
  }
  // stejná cesta k tokenu jako u ostatních požadavků (i když prohlížeč nedovolí sessionStorage)
  const t = currentToken();
  const lost = wipe(reason);
  const view = showUnlock({ message: lockedText(full ? FULL_PENDING : REASONS[reason]?.() ?? REASONS.manual(), lost) });
  if (full) channel?.postMessage({ type: 'lock-full' });
  const done = await lockServer(t, full);
  if (!full) return;
  if (done === 'ok') view.setMessage(lockedText(REASONS.full(), lost));
  else if (done === 'vstup') view.setMessage(lockedText(FULL_NO_PASS, lost), 'warn', button('Otevřít přes FinTerm', { size: 'sm', iconRight: 'right', href: fintermUrl('#moje') }));
  else view.setMessage(lockedText(FULL_FAILED, lost), 'warn');
}

channel?.addEventListener('message', e => {
  if (e.data?.type === 'lock-full' && state.open) showUnlock({ message: lockedText(REASONS.full(), wipe('full')) });
});

// ───────────── čekání po chybných pokusech ─────────────

/**
 * Odpočet čekání. Čtečka dostane jednu neměnnou větu na začátku („…možný od 22:41“) a jednu na konci; tikající zbytek je jen vidět.
 * → {el, start(sekundy), stop(), running()}; onEnd() se zavolá po doběhnutí.
 */
function waitNotice({ cls = 'lock-wait', intro = 'Po několika chybných pokusech je nutné počkat.', onEnd } = {}) {
  const text = h('span');
  const clock = h('span', { 'aria-hidden': 'true' });
  const box = h(`p.${cls}`, { hidden: true }, text, clock);
  const live = h('span.sr', { role: 'status' });
  let timer = null;
  const stop = () => { clearInterval(timer); timer = null; };
  return {
    el: h('div.wait', box, live),
    running: () => timer !== null,
    stop() { stop(); box.hidden = true; live.textContent = ''; },
    start(seconds) {
      stop();
      const until = Date.now() + seconds * 1000;
      const sentence = `${intro} Další pokus bude možný od ${fmt.time(until)}`;
      text.textContent = sentence;
      live.textContent = `${sentence}.`;
      box.hidden = false;
      const draw = () => { clock.textContent = ` (zbývá ${fmt.clock((until - Date.now()) / 1000)}).`; };
      draw();
      timer = setInterval(() => {
        if (Date.now() < until) { draw(); return; }
        stop();
        text.textContent = 'Můžete to zkusit znovu.';
        clock.textContent = '';
        live.textContent = 'Můžete to zkusit znovu.';
        onEnd?.();
      }, 1000);
    },
  };
}

// ───────────── potvrzení heslem ─────────────

/** Zeptá se znovu na heslo (citlivá akce). → Promise<boolean>; potvrzení platí na serveru 5 minut. */
export function sudo({ reason } = {}) {
  return new Promise(resolve => {
    const id = uid('sudo');
    const input = h('input.in', { id, type: 'password', autocomplete: 'current-password', autofocus: true, required: true, 'aria-describedby': `${id}-e` });
    const err = h('p.field-err', { id: `${id}-e`, hidden: true, role: 'alert' });
    let m, ok = false;
    const submit = button('Potvrdit', { kind: 'primary', type: 'submit' });
    const wait = waitNotice({ cls: 'field-wait', intro: 'Příliš mnoho chybných pokusů.', onEnd: () => { submit.disabled = false; input.focus(); } });
    const f = h('form.form', {
      onsubmit: async e => {
        e.preventDefault();
        if (wait.running()) return;
        if (!input.value) { err.textContent = 'Zadejte heslo.'; err.hidden = false; input.focus(); return; }
        err.hidden = true;
        submit.setBusy(true);
        try {
          await api.post('/potvrdit', { password: input.value }, { sudo: false });
          ok = true;
          f.dirty = false;
          m.close(true);
        } catch (e2) {
          if (isQuiet(e2)) { f.dirty = false; m.close(false); return; }
          if (e2.retryIn) wait.start(e2.retryIn);
          else { err.textContent = e2.code === 'BAD_SECRET' ? 'Heslo nesouhlasí.' : errorText(e2); err.hidden = false; }
          input.select();
        } finally {
          if (submit.isConnected) { submit.setBusy(false); submit.disabled = wait.running(); }
        }
      },
    },
    h('p.modal-x', reason ?? 'Tato akce je citlivá, proto potvrďte, že jste to vy. Potvrzení platí 5 minut.'),
    h('div.field', h('label.field-l', { for: id }, 'Heslo'), input, err, wait.el),
    h('div.form-actions', submit, button('Zrušit', { onclick: () => { f.dirty = false; m.close(false); } })));
    input.addEventListener('input', () => { f.dirty = !!input.value; err.hidden = true; });
    m = modal('Potvrďte heslem', f, { size: 'narrow', onClose: () => { wait.stop(); resolve(ok); } });
  });
}

// ───────────── obrazovky ─────────────

function screen(title, ...body) {
  const root = document.getElementById('app');
  const heading = h('h1.lock-t', { tabIndex: -1 }, title);
  screenRoot = h('main.lock', { id: 'main' }, h('div.lock-box',
    h('div.lock-brand', logo(), h('span', 'Moje')),
    h('section.lock-card', { 'aria-labelledby': 'lock-title' }, heading, body),
    h('p.lock-foot', icon('shield'), 'Data jsou šifrovaná na vašem Umbrelu. Klíč se odvozuje z hesla, které nikde není uložené.')));
  heading.id = 'lock-title';
  document.documentElement.classList.add('is-locked');
  mount(root, screenRoot);
  const own = screenRoot;
  requestAnimationFrame(() => { if (own.isConnected) (own.querySelector('[autofocus]') ?? heading).focus({ preventScroll: true }); });
  return screenRoot;
}

function passwordInput({ id, autocomplete = 'current-password', autofocus = true }) {
  const input = h('input.in', { id, type: 'password', autocomplete, spellcheck: 'false', autocapitalize: 'off', required: true, autofocus, 'aria-describedby': `${id}-e ${id}-c` });
  const caps = h('p.help.caps', { id: `${id}-c`, hidden: true }, 'Máte zapnutý Caps Lock.');
  input.addEventListener('keyup', e => { caps.hidden = !e.getModifierState?.('CapsLock'); });
  const toggle = h('button.pw-eye', { type: 'button', 'aria-label': 'Zobrazit heslo', 'aria-pressed': 'false', onclick: () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(show));
    toggle.setAttribute('aria-label', show ? 'Skrýt heslo' : 'Zobrazit heslo');
    mount(toggle, icon(show ? 'eye-off' : 'eye'));
  } }, icon('eye'));
  return { input, wrap: h('div.pw-wrap', input, toggle), caps };
}

/** Odemčení heslem; při čekání po chybách odpočet. → {setMessage(text, tone, action)} pro dodatečnou změnu hlášky nahoře. */
export function showUnlock({ message, retryIn = 0 } = {}) {
  const id = uid('unlock');
  const { input, wrap, caps } = passwordInput({ id });
  const err = h('p.field-err', { id: `${id}-e`, hidden: true, role: 'alert' });
  const submit = button('Odemknout', { kind: 'primary', type: 'submit', icon: 'unlock' });
  const wait = waitNotice({ onEnd: () => { submit.disabled = false; input.focus(); } });
  const msgBox = h('div.lock-msg');
  const setMessage = (text, tone = 'info', action) => mount(msgBox, text ? notice(text, { tone, action, icon: tone === 'info' ? 'lock' : undefined }) : null);
  const f = h('form.form.lock-form', {
    onsubmit: async e => {
      e.preventDefault();
      if (submit.disabled || wait.running()) return;
      if (!input.value) { err.textContent = 'Zadejte heslo.'; err.hidden = false; input.focus(); return; }
      err.hidden = true;
      submit.setBusy(true);
      submit.querySelector('.btn-l').textContent = 'Odemykám…';
      try {
        const r = await api.post('/unlock', { password: input.value }, { auth: false });
        wait.stop();
        input.value = '';
        enter(r);
      } catch (e2) {
        input.select();
        if (e2.code === 'BAD_SECRET') { err.textContent = 'Heslo nesouhlasí. Zkontrolujte velká a malá písmena a rozložení klávesnice.'; err.hidden = false; input.setAttribute('aria-invalid', 'true'); }
        else if (e2.code === 'NO_VAULT') { start(); return; }
        else if (e2.code === 'REAUTH') { showReauth(); return; }
        else if (!e2.retryIn && !isQuiet(e2)) { err.textContent = errorText(e2); err.hidden = false; }
        if (e2.retryIn) { err.hidden = true; input.removeAttribute('aria-invalid'); wait.start(e2.retryIn); }
      } finally {
        // tlačítko zůstane zakázané, jen dokud opravdu běží odpočet
        if (submit.isConnected) { submit.setBusy(false); submit.querySelector('.btn-l').textContent = 'Odemknout'; submit.disabled = wait.running(); }
      }
    },
  },
  h('input', { type: 'text', name: 'username', autocomplete: 'username', value: 'moje', hidden: true, 'aria-hidden': 'true', tabIndex: -1, readOnly: true }),
  msgBox,
  h('div.field', h('label.field-l', { for: id }, 'Heslo'), wrap, caps, err),
  wait.el,
  h('div.form-actions', submit),
  h('p.lock-alt', h('a', { href: '#', onclick: e => { e.preventDefault(); wait.stop(); showRecovery(); } }, 'Zapomněli jste heslo?')));
  input.addEventListener('input', () => { err.hidden = true; input.removeAttribute('aria-invalid'); });
  setMessage(message);
  screen('Odemknout', f);
  if (retryIn > 0) { wait.start(retryIn); submit.disabled = true; }
  return { setMessage };
}

/** Nové heslo pomocí záchranného klíče. */
export function showRecovery() {
  const id = uid('rec');
  const key = h('input.in.mono.key-in', { id, type: 'text', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'characters', autofocus: true, placeholder: 'XXXX-XXXX-XXXX-…', 'aria-describedby': `${id}-h ${id}-e` });
  const keyErr = h('p.field-err', { id: `${id}-e`, hidden: true, role: 'alert' });
  const pw = newPasswordFields({ autofocus: false });
  const top = h('p.field-err', { hidden: true, role: 'alert' });
  const submit = button('Nastavit nové heslo', { kind: 'primary', type: 'submit' });
  const f = h('form.form.lock-form', {
    onsubmit: async e => {
      e.preventDefault();
      keyErr.hidden = top.hidden = true;
      const k = key.value.trim();
      if (k.replace(/[\s-]/g, '').length !== 34) { keyErr.textContent = 'Záchranný klíč má 34 znaků (9 skupin). Opište ho celý.'; keyErr.hidden = false; key.focus(); return; }
      if (!pw.check()) return;
      submit.setBusy(true);
      try {
        const r = await api.post('/unlock', { recoveryKey: k, next: pw.value() }, { auth: false });
        enter(r, { after: () => toast('Heslo je změněné. Záchranný klíč platí dál; protože jste ho právě použili, zvažte vytvoření nového v Nastavení → Zabezpečení.', 'good', { timeout: 15_000 }) });
      } catch (e2) {
        if (e2.field === 'next') pw.setError(e2.message);
        else if (e2.code === 'REAUTH') { showReauth(); return; }
        else if (e2.code === 'BAD_SECRET' || e2.field === 'recoveryKey') { keyErr.textContent = e2.retryIn ? `Příliš mnoho chybných pokusů. Další pokus bude možný od ${fmt.time(Date.now() + e2.retryIn * 1000)}.` : 'Záchranný klíč nesouhlasí. Zkontrolujte ho znak po znaku; záměny O/0 a I/1 nevadí.'; keyErr.hidden = false; key.focus(); }
        else if (!isQuiet(e2)) { top.textContent = errorText(e2); top.hidden = false; }
      } finally { if (submit.isConnected) submit.setBusy(false); }
    },
  },
  h('p', 'Záchranný klíč jste dostali při založení trezoru (často je vytištěný). Po jeho zadání si nastavíte nové heslo; data zůstanou zachovaná.'),
  h('div.field', h('label.field-l', { for: id }, 'Záchranný klíč'), key, h('p.help', { id: `${id}-h` }, 'Mezery, pomlčky a malá písmena nevadí.'), keyErr),
  pw.el, top,
  h('div.form-actions', submit, button('Zpět', { onclick: () => showUnlock() })));
  key.addEventListener('input', () => { keyErr.hidden = true; });
  screen('Obnovit přístup', f);
}

/** Vysvětlení pro adresu mimo Tailscale (server odpověděl 421). */
export function showHost() {
  wipe('host');
  screen('Otevřete Moji stránku přes Tailscale',
    h('p', 'Na této adrese se Moje z bezpečnostních důvodů neotevírá. Soukromá data jsou dostupná jen přes Tailscale, vaši soukromou síť zařízení.'),
    h('ol.steps', h('li', 'V telefonu nebo počítači zapněte aplikaci Tailscale.'), h('li', 'Otevřete FinTerm na adrese Umbrelu z Tailscale (začíná číslem 100. nebo končí na .ts.net) a nahoře přepněte na Moje.'), h('li', 'Když chcete přístup i přímo z domácí sítě, povolíte ho po přihlášení v Nastavení → Zabezpečení. Platí pak pro umbrel.local a číselné adresy.')),
    h('p.help', 'Samotné jméno bez tečky, například „umbrel“, nefunguje nikdy. Použijte celou adresu.'),
    h('p.help', 'Proč: kdokoli v domácí síti nebo jiná aplikace na Umbrelu by jinak mohl zkoušet hesla.'),
    h('div.form-actions', button('Zkusit znovu', { icon: 'refresh', onclick: () => start() })));
}

/** Odpověď je přesměrování: před Moje stojí cizí proxy s vlastním přihlášením (brána Umbrelu port 8421 neobsluhuje). */
export function showReauth() {
  if (state.open) wipe('reauth');
  screen('Před Moje je další přihlášení',
    h('p', 'Místo odpovědi přišlo přesměrování, nejspíš na přihlašovací stránku. Umbrel ani Moje to na této adrese nedělají, takže před nimi stojí jiná služba, například vaše vlastní proxy. Data jsou v pořádku.'),
    h('ol.steps', h('li', 'Obnovte stránku a přihlaste se, pokud se přihlášení ukáže.'), h('li', 'Když to nepomůže, otevřete FinTerm přímo na adrese Umbrelu z Tailscale s portem 8420 a přepněte na Moje.')),
    h('div.form-actions', button('Obnovit stránku', { kind: 'primary', icon: 'refresh', onclick: () => location.reload() })));
}

// ───────────── vstup přes FinTerm ─────────────

const DENIED = {
  LISTEK: 'Odkaz z FinTermu už neplatí: dá se použít jen jednou a do minuty. Otevřete Moje znovu.',
  POKUSY: e => `Příliš mnoho pokusů o vstup. Zkuste to znovu za ${plural(Math.max(1, Math.ceil((e.retryIn ?? 60) / 60)), 'minutu', 'minuty', 'minut')}.`,
};
let ticketError = null, entry = null, entryClosed = false;

/** Bez platné propustky: jediná cesta dál je FinTerm. Přechod je vždy na uživateli, samo přesměrování by mohlo běhat dokola. */
export function showEntry({ text } = {}) {
  const title = 'Otevřete Moje přes FinTerm';
  rememberPath();
  // server posílá jinou větu než nadpis, jen když vstup brání něco jiného (chybí mu klíč aplikace)
  const err = ticketError, why = DENIED[err?.code] ?? (text && text !== `${title}.` ? text : null);
  ticketError = null;
  const own = screen(title,
    why ? notice(typeof why === 'function' ? why(err) : why, { tone: 'warn' }) : null,
    h('p', 'Moje je soukromá část FinTermu a vstupuje se do ní odtud: FinTerm ověří, že jste přihlášení do Umbrelu, a pustí vás dál. Nikdo jiný v síti ji tak neotevře.'),
    h('div.form-actions', button('Otevřít přes FinTerm', { kind: 'primary', iconRight: 'right', href: fintermUrl('#moje') })),
    h('p.help', 'Toto zařízení si vstup pamatuje 30 dní od posledního otevření přes FinTerm. Data zůstávají zamčená vaším heslem.'));
  own.classList.add('is-entry');
}

/** Rozepsaný text na obrazovkách zámku (nové heslo, opsaný záchranný klíč), který by nová obrazovka zahodila. */
const typedOnScreen = () => !!screenRoot?.isConnected && !!screenRoot.querySelector('.pw') && [...screenRoot.querySelectorAll('input')].some(i => i.value);

/** Propustka přestala platit uprostřed práce: stránka zůstane i s rozepsaným textem, nahoře je návod. */
function entryDialog() {
  if (entry) return;
  const status = h('p.help', { role: 'status' });
  const link = button('Otevřít FinTerm v nové kartě', { kind: 'primary', icon: 'external', href: fintermUrl('#moje') });
  link.target = '_blank';
  link.rel = 'noopener';
  async function check() {
    mount(status, 'Zkouším…');
    try { await api.get('/stav', { auth: false, background: true, timeout: 10_000 }); } catch (e) {
      mount(status, e.code === 'VSTUP' ? 'Vstup zatím obnovený není. Otevřete FinTerm v nové kartě a pak se vraťte sem.' : errorText(e));
      return;
    }
    if (!entry) return;
    entry.close();
    toast('Vstup je obnovený, můžete pokračovat.', 'good', { system: true });
    // stránka, která se mezitím nenačetla, se načte znovu; rozepsaný formulář zůstane být
    const app = document.getElementById('app');
    if (state.open && app.querySelector('.errbox') && !hasUnsaved(app)) window.dispatchEvent(new Event('moje:refresh'));
  }
  entry = modal('Obnovte vstup přes FinTerm', [
    h('p.modal-x', 'Vstup do části Moje na tomto zařízení vypršel. Nic se neztratilo: rozepsaný text zůstává na stránce pod tímto oknem.'),
    h('ol.steps', h('li', 'Otevřete FinTerm v nové kartě a počkejte, až se v ní objeví Moje. Heslo tam zadávat nemusíte.'), h('li', 'Vraťte se do této karty. Obnovený vstup převezme sama.')),
    status,
  ], { size: 'narrow', system: true, persist: true, actions: [button('Zkusit znovu', { icon: 'refresh', onclick: check }), link], onClose: () => { entry = null; } });
  entry.check = check;
}

/** Server odmítl volání bez platné propustky. Požadavky na pozadí zavřené okno znovu neotevírají. */
function onNoPass({ background, text }) {
  if (!state.open && !typedOnScreen()) { showEntry({ text }); return; }
  if (background && entryClosed) return;
  entryDialog();
  entryClosed = true;
}

/** Vymění lístek z adresy za propustku. Bez odpovědi serveru i na odmítnuté adrese lístek zůstane pro další pokus. → false = adresa odmítnutá */
async function redeem() {
  const listek = takeTicket();
  if (!listek) return true;
  ticketError = null;
  try {
    const r = await api.post('/vstup', { listek }, { auth: false, background: true, timeout: 10_000 });
    if (typeof r?.propustka === 'string') savePass(r.propustka);
  } catch (e) {
    if (['OFFLINE', 'TIMEOUT', 'HOST'].includes(e.code)) keepTicket(listek); else ticketError = e;
    return e.code !== 'HOST';
  }
  return true;
}

function passRenewed() {
  entryClosed = false;
  if (entry) entry.check();
  else if (screenRoot?.isConnected && screenRoot.classList.contains('is-entry')) start();
}
onPass(passRenewed);
onTicket(async () => {
  await redeem();
  if (ticketError && !state.open && screenRoot?.classList.contains('is-entry')) showEntry();
});
// návrat tlačítkem Zpět vrátí stránku z paměti prohlížeče, kam se událost storage nedoručí
addEventListener('pageshow', e => { if (e.persisted) passRenewed(); });
// kartu na pozadí prohlížeč brzdí nebo uspí a ověření v ní může vypršet; po návratu k oknu se proto zkusí znovu
document.addEventListener('visibilitychange', () => { if (!document.hidden) entry?.check(); });

let reauthNote = null;
/** Za běhu aplikace: oznámení s tlačítkem pro obnovení stránky, nejvýš jedno. */
function reauthToast() {
  if (reauthNote?.el?.isConnected) return;
  reauthNote = toast(REAUTH_TEXT, 'warn', { timeout: 120_000, action: { label: 'Obnovit stránku', onclick: () => location.reload() } });
}

let offlineTimer = null;
function showOffline() {
  clearInterval(offlineTimer);
  const own = screen('Aplikace neodpovídá',
    h('p', 'Se serverem Moje se nepodařilo spojit. Zkontrolujte, že je telefon nebo počítač připojený přes Tailscale a že FinTerm na Umbrelu běží.'),
    h('p.help', 'Další pokus proběhne sám každých 10 sekund.'),
    h('div.form-actions', button('Zkusit znovu', { kind: 'primary', icon: 'refresh', onclick: () => start() })));
  // jediný časovač: nová obrazovka (i po „Zkusit znovu“) ten starý zruší
  offlineTimer = setInterval(() => {
    if (screenRoot !== own || !own.isConnected) { clearInterval(offlineTimer); offlineTimer = null; return; }
    start({ quiet: true });
  }, 10_000);
}

// ───────────── první spuštění ─────────────

function stepper(n) {
  return h('ol.stepper', { 'aria-label': 'Postup' }, ['Heslo', 'Záchranný klíč', 'Kontrola'].map((t, i) => h('li', { class: [i + 1 === n && 'is-cur', i + 1 < n && 'is-done'], 'aria-current': i + 1 === n ? 'step' : null }, h('span', String(i + 1)), h('b', t))));
}

function showWelcome() {
  screen('Vítejte v části Moje',
    h('p', 'Soukromý přehled pro zdraví, poštu, úkoly, doklady a výdaje. Vše běží na vašem Umbrelu a je šifrované heslem, které si teď zvolíte.'),
    h('div.choice',
      button('Založit nový trezor', { kind: 'primary', icon: 'plus', onclick: () => showSetupPassword() }),
      button('Obnovit ze zálohy', { icon: 'upload', onclick: () => showRestore() })),
    h('p.help', 'Obnovu ze zálohy zvolte, když přecházíte z jiného Umbrelu nebo po přeinstalování FinTermu.'));
}

function showSetupPassword() {
  const pw = newPasswordFields();
  const top = h('p.field-err', { hidden: true, role: 'alert' });
  const submit = button('Pokračovat', { kind: 'primary', type: 'submit', iconRight: 'right' });
  const f = h('form.form.lock-form', {
    onsubmit: async e => {
      e.preventDefault();
      top.hidden = true;
      if (!pw.check()) return;
      submit.setBusy(true);
      try {
        const r = await api.post('/setup', { password: pw.value() }, { auth: false });
        startSession(r);
        showRecoveryKey(r.recoveryKey, { onDone: () => enter(null, { after: () => toast('Hotovo. Moje je připravené.', 'good') }), setup: true });
      } catch (e2) {
        if (e2.field === 'password') pw.setError(e2.message);
        else if (e2.code === 'VAULT_EXISTS') start();
        else if (e2.code === 'REAUTH') showReauth();
        else if (!isQuiet(e2)) { top.textContent = errorText(e2); top.hidden = false; }
      } finally { if (submit.isConnected) submit.setBusy(false); }
    },
  },
  stepper(1),
  h('p', 'Heslo šifruje všechna data v části Moje. Nikde se neukládá a nikdo – ani správce Umbrelu – ho nedokáže obnovit. Proto v dalším kroku dostanete záchranný klíč.'),
  pw.el, top,
  h('div.form-actions', submit, button('Zpět', { onclick: () => showWelcome() })));
  screen('Zvolte heslo', f);
}

const groupsOf = key => key.split('-');
const normKey = s => s.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

/** Tiskový list se záchranným klíčem: očíslované skupiny jako na obrazovce (kontrola se ptá na „2. a 8. skupinu“) a celý klíč na jednom řádku. */
function keySheet(key) {
  return sheet({ format: 'a4', title: 'Záchranný klíč – Moje', meta: `Vytvořeno ${fmt.date(Date.now())}` },
    h('ol.sheet-keygrid', groupsOf(key).map((g, i) => h('li', h('small', `${i + 1}.`), g))),
    h('p.sheet-keyline', 'Celý klíč: ', h('span', key)),
    h('p', 'Tento klíč nahradí zapomenuté heslo. Kdo ho má, může si nastavit nové heslo a přečíst všechna data v části Moje.'),
    h('ul', h('li', 'Uložte ho tam, kde máte doklady nebo jiné cennosti, ne do telefonu ani do e-mailu.'), h('li', 'Když vytvoříte nový klíč, tento přestane platit – list pak skartujte.'), h('li', 'Při zadávání nevadí mezery, pomlčky ani malá písmena.')),
    h('p.sheet-line', 'Kde je uložen:'), h('p.sheet-line', 'Kdo o něm ví:'));
}

// Záchranný klíč je na obrazovce: zavření nebo obnovení karty se nejdřív zeptá.
addEventListener('beforeunload', e => { if (keyShown) { e.preventDefault(); e.returnValue = ''; } });

/**
 * Zobrazí záchranný klíč jen jednou (tisk, kopie) a nechá opsat dvě skupiny. Používá první nastavení i Nastavení → Zabezpečení.
 * V režimu setup je to obrazovka, jinak okno, které přežije přechod na jinou stránku. Dokud uživatel skupiny neopíše,
 * platí příznak keyPending() (Dnes a Zabezpečení upozorní); onDone() se zavolá po správném opsání.
 */
export function showRecoveryKey(key, { onDone, setup = false } = {}) {
  const groups = groupsOf(key);
  const r = new Uint32Array(2);
  crypto.getRandomValues(r);
  const full = groups.slice(0, 8).map((_, i) => i);
  const a = full.splice(r[0] % full.length, 1)[0], b = full[r[1] % full.length];
  const pick = [a, b].sort((x, y) => x - y);
  let m = null;
  try { sessionStorage.setItem(PENDING_KEY, '1'); } catch { /* bez úložiště: upozornění po obnovení stránky nebude */ }
  keyShown = true;

  function showKey() {
    const keyBox = h('div.keybox', { role: 'group', 'aria-label': `Záchranný klíč: ${groups.join(' ')}` }, groups.map((g, i) => h('span.keyg', { 'aria-hidden': 'true' }, h('small', String(i + 1)), g)));
    const body = [
      setup ? stepper(2) : null,
      h('p', h('strong', 'Záchranný klíč je jediná cesta k datům, když zapomenete heslo.'), ' Kdo ho má, může si nastavit nové heslo a data přečíst. Ukážeme ho jen teď.'),
      setup ? null : notice('Dosavadní záchranný klíč už neplatí. Tento si uložte, než okno zavřete.', { tone: 'warn' }),
      keyBox,
      h('div.row.key-actions',
        button('Vytisknout', { icon: 'print', onclick: () => printSheets(keySheet(key)) }),
        copyButton(key, { label: 'Kopírovat' })),
      h('p.help', 'Nejlepší je klíč vytisknout nebo opsat na papír a uložit k dokladům. Když ho zkopírujete, schránku pak přepište jiným textem – vidí do ní i jiné aplikace.'),
      h('div.form-actions', button('Mám ho uložený', { kind: 'primary', iconRight: 'right', onclick: () => showCheck() })),
    ].filter(Boolean);
    if (setup) screen('Uložte si záchranný klíč', body);
    else if (m) { m.body.replaceChildren(...body); m.el.querySelector('h2').textContent = 'Uložte si záchranný klíč'; }
    else m = modal('Uložte si záchranný klíč', body, { dismiss: false, persist: true });
  }

  function showCheck() {
    const inputs = pick.map(i => h('input.in.mono.key-part', { id: uid('kp'), maxLength: 4, autocomplete: 'off', spellcheck: 'false', autocapitalize: 'characters', inputmode: 'text', 'aria-describedby': 'kc-e' }));
    const err = h('p.field-err#kc-e', { hidden: true, role: 'alert' });
    const f = h('form.form', {
      onsubmit: e => {
        e.preventDefault();
        const ok = pick.every((gi, k) => normKey(inputs[k].value) === normKey(groups[gi]));
        if (!ok) { err.textContent = 'Neodpovídá. Podívejte se znovu na uložený klíč.'; err.hidden = false; inputs[0].focus(); return; }
        keyShown = false;
        clearKeyPending();
        if (!setup) m.close();
        onDone?.();
      },
    },
    setup ? stepper(3) : null,
    h('p', `Pro kontrolu opište z klíče ${pick[0] + 1}. a ${pick[1] + 1}. skupinu (každá má 4 znaky).`),
    h('div.key-check', pick.map((gi, k) => h('div.field', h('label.field-l', { for: inputs[k].id }, `${gi + 1}. skupina`), inputs[k]))),
    err,
    h('div.form-actions', button('Potvrdit', { kind: 'primary', type: 'submit' }), button('Zobrazit klíč znovu', { onclick: () => showKey() })));
    inputs[0].autofocus = true;
    for (const [k, inp] of inputs.entries()) inp.addEventListener('input', () => { err.hidden = true; if (normKey(inp.value).length === 4 && inputs[k + 1]) inputs[k + 1].focus(); });
    if (setup) screen('Kontrola klíče', f);
    else { m.body.replaceChildren(f); m.el.querySelector('h2').textContent = 'Kontrola klíče'; requestAnimationFrame(() => inputs[0].focus()); }
  }
  showKey();
}

/** Obnova ze zálohy do prázdné aplikace. */
function showRestore() {
  const bar = progress(0, { label: 'Nahrávání zálohy' });
  bar.hidden = true;
  const out = h('div', { role: 'status' });
  const pick = h('input.sr', { type: 'file', accept: '.mojezaloha,application/octet-stream', tabIndex: -1, 'aria-hidden': 'true' });
  const choose = button('Vybrat soubor se zálohou', { kind: 'primary', icon: 'upload', onclick: () => pick.click() });
  pick.addEventListener('change', () => {
    const file = pick.files[0];
    pick.value = '';
    if (!file) return;
    choose.disabled = true;
    bar.hidden = false;
    mount(out, h('p', `Nahrávám ${file.name} (${fmt.bytes(file.size)})…`));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/obnova');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    for (const [k, v] of Object.entries(passHeaders())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = e => { if (e.lengthComputable) bar.set(e.loaded / e.total); };
    xhr.upload.onload = () => { bar.set(null); mount(out, h('p', 'Ověřuji kontrolní součty a rozbaluji…')); };
    xhr.onerror = async () => {
      if (await probe() === 'vstup') { showEntry(); return; }
      choose.disabled = false;
      bar.hidden = true; mount(out, notice('Spojení se přerušilo. Zkuste to znovu.', { tone: 'bad' }));
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* níže */ }
      bar.hidden = true;
      choose.disabled = false;
      if (xhr.responseURL && !new URL(xhr.responseURL).pathname.startsWith('/api/')) { showReauth(); return; }
      if (xhr.status === 200) { showUnlock({ message: `Záloha je obnovená (${plural(data?.files ?? 0, 'soubor', 'soubory', 'souborů')}). Odemkněte ji heslem, které platilo v době zálohy, nebo záchranným klíčem.` }); return; }
      if (data?.code === 'VAULT_EXISTS') { start(); return; }
      if (data?.code === 'VSTUP') { showEntry(); return; }
      mount(out, notice(data?.error ?? 'Zálohu se nepodařilo obnovit.', { tone: 'bad' }));
    };
    xhr.send(file);
  });
  screen('Obnovit ze zálohy',
    h('p', 'Vyberte soubor s příponou .mojezaloha, který jste si stáhli v Nastavení → Zálohy. Obsah je šifrovaný; po obnově se přihlásíte heslem, které platilo v době zálohy.'),
    notice('Obnovit jde, jen dokud v části Moje není založený trezor.', { tone: 'info' }),
    h('div.form-actions', choose, button('Zpět', { onclick: () => showWelcome() })), pick, bar, out);
}

// ───────────── vstup ─────────────

function enter(resp, { after } = {}) {
  if (resp) startSession(resp);
  // odemčení heslem vrací stav klíče rovnou, takže ho zná už první vykreslení; jinak se zjistí na pozadí
  const known = typeof resp?.keyPending === 'boolean';
  if (known) setServerPending(resp.keyPending);
  document.documentElement.classList.remove('is-locked');
  screenRoot = null;
  onUnlockedCb();
  after?.();
  if (!known) syncKeyPending();
}

// Nepotvrzený záchranný klíč zná i server (GET /api/zachranny-klic), takže upozornění vidí každá karta a každé zařízení.
// sessionStorage je jen mezipaměť této karty. Potvrzení v této kartě (keyGen) má přednost před starší odpovědí serveru.
let keyGen = 0, serverPending = false, confirming = Promise.resolve();
function setServerPending(pending) {
  serverPending = pending;
  try {
    if (pending) sessionStorage.setItem(PENDING_KEY, '1');
    else if (!keyShown) sessionStorage.removeItem(PENDING_KEY);
  } catch { /* bez úložiště platí jen serverPending */ }
  if (!pending && !keyShown) for (const n of document.querySelectorAll('.key-pending')) n.remove();
}
/** Stav ze serveru na pozadí (obnovení stránky s platným tokenem); upozornění se ukáže při dalším vykreslení Dnes či Zabezpečení. */
async function syncKeyPending() {
  await confirming;
  const gen = keyGen;
  let r;
  try { r = await api.get('/zachranny-klic', { background: true, timeout: 10_000 }); } catch { return; }
  if (gen === keyGen && state.open && typeof r?.pending === 'boolean') setServerPending(r.pending);
}

/** Upozornění na nepotvrzený záchranný klíč pro Dnes a Nastavení → Zabezpečení. */
export const KEY_PENDING_TEXT = 'Záchranný klíč jste po vytvoření nepotvrdili opsáním dvou skupin. Pokud ho nemáte bezpečně uložený (vytištěný nebo opsaný), vytvořte nový – dosavadní klíč tím přestane platit.';
/** Je záchranný klíč v této kartě ještě nepotvrzený (stránka se obnovila nebo zamkla, když byl klíč na obrazovce)? */
export const keyPending = () => { try { return sessionStorage.getItem(PENDING_KEY) === '1' || serverPending; } catch { return serverPending; } };
/** Klíč je potvrzený: smaže příznak (i na serveru) a upozornění, která na něj stránky už ukazují (třeba Dnes pod oknem s klíčem). */
export function clearKeyPending() {
  keyGen++;
  serverPending = false;
  try { sessionStorage.removeItem(PENDING_KEY); } catch { /* nic */ }
  for (const n of document.querySelectorAll('.key-pending')) n.remove();
  // nepovede-li se, server příznak drží dál a upozornění se ukáže při příštím přihlášení (bezpečnější směr)
  confirming = api.post('/zachranny-klic/potvrzeno', {}, { background: true }).catch(() => {});
}

let starting = null;
/**
 * Úvodní rozhodnutí podle GET /api/stav: první spuštění, odemčení, nebo rovnou aplikace (platný token v této kartě).
 * Vrací true, když se server ozval. Souběžná volání (opakování na obrazovce bez spojení) sdílejí jeden dotaz.
 */
export function start({ quiet = false } = {}) {
  starting ??= decide({ quiet }).finally(() => { starting = null; });
  return starting;
}

async function decide({ quiet }) {
  let s;
  // vysvětlení cizí adresy už ukázalo napojení v init(); dotaz bez propustky by ho přepsal obrazovkou „Otevřete Moje přes FinTerm“
  if (!(await redeem())) return true;
  try {
    s = await api.get('/stav', { auth: false, background: true, timeout: 10_000 });
  } catch (e) {
    // obrazovku s vysvětlením už ukázalo napojení v init()
    if (e.code === 'HOST' || e.code === 'VSTUP') return true;
    if (e.code === 'REAUTH') { showReauth(); return true; }
    if (!quiet || !screenRoot?.isConnected) showOffline();
    return false;
  }
  ticketError = null;
  if (!s.setup) { showWelcome(); return true; }
  if (currentToken()) {
    try {
      // obnovení stránky je činnost uživatele: prodlouží relaci, takže odpočet souhlasí se serverem
      await api.get('/worker');
      resumeSession();
      enter(null);
      return true;
    } catch (e) {
      if (e.code === 'REAUTH') { showReauth(); return true; }
      if (e.code === 'VSTUP') return true;
      if (!isQuiet(e) && e.code !== 'LOCKED') { showOffline(); return false; }
      token.clear();
    }
  }
  showUnlock({ retryIn: s.retryIn });
  return true;
}

/** Napojení na kostru aplikace: onUnlocked() vykreslí aplikaci, onLocked(reason) ji uklidí. */
export function init({ onUnlocked, onLocked }) {
  onUnlockedCb = onUnlocked;
  onLockedCb = onLocked;
  configure({
    locked: reason => {
      if (!state.open) return;
      const lost = wipe(reason);
      showUnlock({ message: lockedText(REASONS[reason]?.() ?? REASONS.expired(), lost) });
    },
    sudo: () => sudo(),
    host: () => showHost(),
    activity: () => bump(),
    reauth: () => { if (state.open) reauthToast(); },
    vstup: onNoPass,
  });
}
