// Nastavení → AI počítač: spárování (kód, schválení heslem, odvolání), stav a fronta, modely, poslední chyby a návod.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, badge, kv, notice, list, row, table, toast, ask, copyButton, statRow, stat, errorText } from '../core/ui.js';
import { aiState, onWorker } from '../core/shell.js';
import { registerSettings } from './nastaveni.js';

const PAIR_COMMAND = 'sudo -u moje-worker python3 -I /opt/moje-worker/moje_worker.py -k /etc/moje-worker/worker.conf spoj';
const KINDS = [['ocr', 'Čtení dokumentů'], ['llm', 'Jazykový model'], ['stt', 'Přepis řeči']];
const TONE = { good: 'good', warn: 'warn', info: 'info', muted: 'neutral' };
const POLL_MS = 3000;

const caps = c => (c ? KINDS.filter(([k]) => c[k]).map(([, l]) => l).join(', ') || 'nic' : null);
const secs = s => (s === null || s === undefined ? null : s < 90 ? `${fmt.num(s, 0)} s` : fmt.dur(Math.round(s / 60)));

function benefits() {
  return h('ul.plain',
    h('li', 'Dokumenty: přečte text z PDF a fotek a navrhne údaje (druh, datum, částky, výsledky) ke kontrole.'),
    h('li', 'Pošta: roztřídí přijaté zprávy a navrhne až tři odpovědi. Nic sám neodešle.'),
    h('li', 'Poznámky: přepíše hlasovou poznámku a navrhne, zda jde o úkol, termín nebo zápis do deníku.'),
    h('li', 'Zeptat se: odpoví vlastními slovy s odkazy na vaše záznamy.'));
}

function guide() {
  return card('Jak AI počítač připravit', { icon: 'info' },
    h('ol.steps',
      h('li', 'Použijte vlastní počítač s Ubuntu 24.04, ne firemní. Nainstalujte na něj Ollamu a jazykový model.'),
      h('li', 'Připojte ho do Tailscale tak, aby směl na Umbrel jen na port 8421.'),
      h('li', 'Stáhněte na něj repozitář FinTermu, který máte v Umbrelu přidaný jako obchod, a ve složce moje/worker spusťte ', h('span.mono', 'sudo bash instalace.sh'), '.'),
      h('li', 'Tady klepněte na „Připojit AI počítač“ a kód zadejte na AI počítači příkazem:', h('p.mono', PAIR_COMMAND), copyButton(PAIR_COMMAND, { label: 'Kopírovat příkaz', size: 'sm' })),
      h('li', 'V aplikaci porovnejte otisk s tím, který vypsal příkaz spoj, klepněte na „Schválit“ a potvrďte heslem. Pak na AI počítači spusťte ', h('span.mono', 'sudo systemctl start moje-worker'), '.')),
    h('p.help', 'Podrobný návod (hardware, výběr modelu, pravidla Tailscale, aktualizace a řešení potíží) je v souboru moje/worker/CTIMNE.md ve stejném repozitáři.'),
    h('p.help', 'AI počítač vidí vždy jen právě zpracovávanou úlohu a nemá přístup k ostatním datům. Když ho ztratíte nebo máte podezření na průnik, klepněte na „Odvolat“.'));
}

async function render(root, { signal }) {
  let w = null, st = null, code = null, last = '';
  let poll = null, tick = null;

  const load = async () => {
    const [worker, stav] = await Promise.all([
      api.get('/worker', { signal, background: true }),
      api.get('/ai/stav', { signal, background: true }).catch(e => { if (isQuiet(e)) throw e; return null; }),
    ]);
    w = worker;
    st = stav;
    if (code && (!w.pairing || w.pending || w.paired)) code = null;
  };

  async function act(fn, done) {
    try {
      await fn();
      if (done) toast(done, 'good');
    } catch (e) {
      if (!isQuiet(e)) toast(errorText(e), 'bad');
    }
    await refresh(true);
  }

  function statusCard() {
    const s = aiState(w);
    const pause = w.paired ? button(w.paused ? 'Spustit frontu' : 'Pozastavit frontu', { icon: w.paused ? 'check' : 'clock', onclick: () => act(() => api.post('/worker/pozastavit', { paused: !w.paused }), w.paused ? 'Fronta znovu běží.' : 'Fronta je pozastavená.') }) : null;
    const revoke = w.paired ? button('Odvolat', {
      kind: 'danger', icon: 'x',
      onclick: async () => {
        if (!(await ask('Odvolat AI počítač?', 'Jeho token okamžitě přestane platit a rozdělaná úloha se vrátí do fronty. Znovu ho připojíte novým kódem.', { ok: 'Odvolat', danger: true }))) return;
        await act(() => api.post('/worker/odvolat', { workerId: w.workerId }), 'AI počítač je odvolaný.');
      },
    }) : null;
    const current = w.current ? `${KINDS.find(([k]) => k === w.current.kind)?.[1] ?? w.current.kind}, od ${fmt.time(w.current.since)}${w.current.progress !== null && w.current.progress !== undefined ? `, ${fmt.pct(w.current.progress)}` : ''}` : null;
    return card('Stav', { icon: 'cpu', actions: [pause, revoke].filter(Boolean) },
      h('p.row', badge(s.short.replace(/^AI: /, ''), TONE[s.tone] ?? 'neutral'), h('span', s.text)),
      h('p.help', s.detail),
      w.problem ? notice(w.problem.message ?? 'Fronta na chvíli stojí.', { tone: 'warn', title: 'AI počítač hlásí potíž.' }) : null,
      w.paired ? kv([
        ['Název', w.name],
        ['Verze programu', w.version],
        ['Naposledy se ozval', w.lastSeen ? fmt.rel(w.lastSeen) : null],
        ['Schváleno', w.approvedAt ? fmt.dateTime(w.approvedAt) : null],
        ['Umí', caps(w.caps)],
        ['Modely', w.models?.length ? w.models.join(', ') : null],
        ['Právě zpracovává', current],
      ]) : [h('p', 'AI počítač není připojený. Aplikace funguje celá i bez něj; po připojení přibude:'), benefits()]);
  }

  function pairCard() {
    if (w.paired && !w.pending) return null;
    if (w.pending) {
      return card('Čeká na schválení', { icon: 'key', tone: 'warn' },
        h('p', 'Spárovat se chce ', h('strong', w.pending.name ?? 'AI počítač'), w.pending.version ? ` (verze ${w.pending.version})` : '', '. Schvalte ho, jen když jste ho právě připojovali vy.'),
        // otisk tokenu (B4-INT-5): jen tak se rozliší cizí stroj se stejným jménem
        w.pending.fingerprint ? h('p', 'Otisk: ', h('strong.mono.pair-code.otisk', w.pending.fingerprint)) : null,
        w.pending.fingerprint ? h('p.help', 'Příkaz spoj na AI počítači vypsal „Otisk tohoto počítače“. Schvalte jen při stejném otisku. Jiný otisk znamená cizí počítač: klepněte na Odmítnout.') : null,
        w.paired ? notice('Schválený může být jen jeden AI počítač. Nejdřív odvolejte ten současný.', { tone: 'warn' }) : null,
        h('div.row',
          button('Schválit', { kind: 'primary', icon: 'check', disabled: w.paired, onclick: () => act(() => api.post('/worker/schvalit', { workerId: w.pending.workerId }), 'AI počítač je schválený. Spusťte na něm službu moje-worker.') }),
          button('Odmítnout', { kind: 'ghost', icon: 'x', onclick: () => act(() => api.post('/worker/odvolat', { workerId: w.pending.workerId }), 'Žádost o spárování je odmítnutá.') })),
        h('p.help', 'Schválení potvrdíte heslem: od té chvíle bude AI počítač dostávat úlohy s obsahem vašich dokumentů a zpráv.'));
    }
    if (code) {
      const c = code;
      const left = h('span');
      const update = () => {
        const s = Math.max(0, Math.round((Date.parse(c.expiresAt) - Date.now()) / 1000));
        left.textContent = s > 0 ? `Kód platí ještě ${fmt.clock(s)}.` : 'Kód vypršel, vytvořte nový.';
      };
      update();
      tick = setInterval(update, 1000);
      return card('Připojit AI počítač', { icon: 'key' },
        h('p', 'Kód pro spárování:'),
        h('p.mono.pair-code', h('strong', c.code)),
        h('p.help', { 'aria-live': 'polite' }, left, ' Platí jen jednou a má 5 pokusů.'),
        h('div.row', copyButton(c.code, { label: 'Kopírovat kód', size: 'sm' }), button('Nový kód', { size: 'sm', icon: 'refresh', onclick: () => newCode() })),
        h('p', 'Na AI počítači spusťte a kód zadejte na dotaz:'),
        h('p.mono', PAIR_COMMAND),
        copyButton(PAIR_COMMAND, { label: 'Kopírovat příkaz', size: 'sm' }),
        h('p.help', 'Až se AI počítač ozve, objeví se tu tlačítko Schválit.'));
    }
    return card('Připojit AI počítač', { icon: 'key', actions: [button('Připojit AI počítač', { kind: 'primary', icon: 'plus', onclick: () => newCode() })] },
      h('p', 'Aplikace vytvoří jednorázový kód. Zadáte ho na AI počítači a tady spárování potvrdíte.'));
  }

  async function newCode() {
    try {
      code = await api.post('/worker/kod', {}, { signal });
      startPoll();
    } catch (e) {
      if (!isQuiet(e)) toast(errorText(e), 'bad');
    }
    await refresh(true);
    document.querySelector('.pair-code')?.closest('.card')?.querySelector('button')?.focus();
  }

  function queueCard() {
    if (!w.paired && !(st?.tasks ?? []).some(t => t.done || t.failed || t.waiting)) return null;
    const per = w.perKind ?? {};
    const stats = KINDS.map(([k, label]) => {
      const p = per[k] ?? {};
      return stat(label, p.waiting ?? 0, `${p.running ? 'právě běží · ' : ''}hotovo ${p.done ?? 0}${p.failed ? `, chyby ${p.failed}` : ''}${p.avgS ? `, průměr ${secs(p.avgS)}` : ''}`, { unit: 'čeká' });
    });
    const rows = (st?.tasks ?? []).filter(t => t.waiting || t.done || t.failed || t.invalid);
    return card('Fronta', { icon: 'clock', meta: w.waiting ? plural(w.waiting, 'úloha čeká', 'úlohy čekají', 'úloh čeká') : 'nic nečeká' },
      statRow(...stats),
      rows.length ? table([
        { key: 'label', label: 'Úloha', primary: true },
        { key: 'waiting', label: 'Čeká', num: true },
        { key: 'done', label: 'Hotovo', num: true },
        { key: 'failed', label: 'Chyby', num: true },
        { key: 'invalid', label: 'Neplatné odpovědi', num: true },
        { key: 'avgS', label: 'Průměrná doba', num: true, render: r => secs(r.avgS) },
      ], rows, { sort: false, caption: 'Úlohy podle druhu' }) : h('p.help', 'Od spuštění aplikace zatím žádné úlohy.'),
      w.speed?.llm || w.speed?.ocr ? h('p.help', [w.speed.llm ? `Model píše asi ${fmt.num(w.speed.llm, 0)} tokenů za sekundu.` : null, w.speed.ocr ? `OCR čte asi ${fmt.num(w.speed.ocr, 0)} stran za minutu.` : null].filter(Boolean).join(' ')) : null,
      h('p.help', 'Počty platí od posledního spuštění aplikace. Obsah úloh se nikam neukládá.'));
  }

  function errorsCard() {
    const errs = st?.errors ?? [];
    if (!errs.length) return null;
    return card('Poslední chyby', { icon: 'alert', meta: 'bez obsahu úloh' },
      list(errs.slice(0, 10), e => row({ title: e.label, sub: e.text, meta: fmt.rel(e.at), icon: 'alert' })));
  }

  function draw() {
    clearInterval(tick);
    mount(root,
      h('div.grid.g2', h('div.col', statusCard(), pairCard()), h('div.col', queueCard(), errorsCard(), guide())));
  }

  const sig = () => JSON.stringify([w?.paired, w?.pending?.workerId, w?.paused, w?.online, w?.problem, w?.waiting, w?.running, w?.current?.kind, w?.models, code?.code, st?.tasks?.map(t => [t.waiting, t.done, t.failed]), st?.errors?.length]);

  async function refresh(force = false) {
    try { await load(); } catch (e) { if (isQuiet(e)) return; throw e; }
    if (signal.aborted) return;
    const now = sig();
    if (!force && now === last) return;
    last = now;
    const focused = document.activeElement && root.contains(document.activeElement) ? document.activeElement.textContent : null;
    draw();
    if (focused) [...root.querySelectorAll('button')].find(b => b.textContent === focused)?.focus();
    if (!code) stopPoll();
  }

  function startPoll() {
    stopPoll();
    poll = setInterval(() => { refresh().catch(() => {}); }, POLL_MS);
  }
  function stopPoll() { clearInterval(poll); poll = null; }

  await load();
  if (signal.aborted) return;
  last = sig();
  draw();
  if (w.pairing && !w.paired) startPoll();
  const off = onWorker(() => { refresh().catch(() => {}); });
  signal.addEventListener('abort', () => { off(); stopPoll(); clearInterval(tick); }, { once: true });
}

registerSettings({ module: 'ai', id: 'ai', label: 'AI počítač', icon: 'cpu', description: 'Spárování, fronta a modely', render });
