// Nastavení → Zabezpečení: zamykání, přísný režim, přístup z domácí sítě, heslo, záchranný klíč, zamčení a záznam přístupů.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, form, button, modal, toast, table, chips, notice, kv, stat, statRow, deferred, uid } from '../core/ui.js';
import { registerSettings } from './nastaveni.js';
import * as lock from '../core/lock.js';

const MINUTES = [5, 10, 15, 20, 30, 60, 120];
const FIELD_NAMES = { lockMinutes: 'Doba do zamčení', strict: 'Přísný režim', allowLan: 'Přístup z domácí sítě', details: 'Podrobnosti v upozorněních' };
// změny připojení se zapisují bez hodnot: {section, field, change}
const SECTION_NAMES = { posta: 'Pošta', notify: 'Upozornění', home: 'Domácnost', finterm: 'FinTerm' };
const LINK_NAMES = { trusted: 'důvěra serveru, který ověřuje odesílatele', server: 'server', user: 'uživatelské jméno', channel: 'kam se posílají' };
const CHANGES = { nastaveno: 'nastaveno', smazano: 'zrušeno', zmeneno: 'změněno' };
const SERVICE_NAMES = { ntfy: 'ntfy', telegram: 'Telegram', webhook: 'webhook', health: 'Google Health', calendar: 'Google Kalendář', mail: 'Gmail' };
const FAILED = { unlock: 'trezor.chybny-pokus', confirm: 'trezor.chybne-potvrzeni' };
const isFailed = k => k === FAILED.unlock || k === FAILED.confirm;
const FILTERS = [
  { id: 'odemceni', label: 'Odemčení a zamčení', test: k => k === 'trezor.odemcen' || k === 'trezor.zamcen' },
  { id: 'chyby', label: 'Chybné pokusy', test: isFailed },
  { id: 'zabezpeceni', label: 'Zabezpečení', test: k => /^(heslo|klic|nastaveni|worker)\./.test(k) },
  { id: 'data', label: 'Zálohy a data', test: k => /^(zaloha|data|sluzba)\./.test(k) },
];

/** Podrobnosti záznamu přístupů bez obsahu: jen druh změny a hodnota. */
export function auditDetail(r) {
  const i = r.info ?? {};
  if (isFailed(r.kind) && i.count) return `${i.count}. chybný pokus v řadě`;
  if (i.change) return `${[SECTION_NAMES[i.section], LINK_NAMES[i.field] ?? i.field].filter(Boolean).join(', ')}: ${CHANGES[i.change] ?? i.change}`;
  if (i.field) {
    const v = typeof i.value === 'boolean' ? (i.value ? 'zapnuto' : 'vypnuto') : i.field === 'lockMinutes' ? plural(i.value, 'minuta', 'minuty', 'minut') : String(i.value ?? '');
    return `${FIELD_NAMES[i.field] ?? i.field}: ${v}`;
  }
  if (i.service) return SERVICE_NAMES[i.service] ?? i.service;
  if (i.files) return plural(i.files, 'soubor', 'soubory', 'souborů');
  if (i.collection) return `kolekce ${i.collection}`;
  return '';
}

const waitText = s => `Příliš mnoho chybných pokusů. Další pokus bude možný od ${fmt.time(Date.now() + s * 1000)}.`;

/** Ruční formulář v okně se počítá jako rozepsaný, jakmile je některé pole vyplněné (Esc a klik mimo se pak zeptají). */
function trackDirty(f, inputs) {
  const update = () => { f.dirty = inputs.some(i => i.value); };
  for (const i of inputs) i.addEventListener('input', update);
  return () => { f.dirty = false; };
}

const viaTailscale = () => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(location.hostname) || location.hostname.endsWith('.ts.net');

function changePassword() {
  const id = uid('cur');
  const current = h('input.in', { id, type: 'password', autocomplete: 'current-password', autofocus: true, 'aria-describedby': `${id}-e` });
  const curErr = h('p.field-err', { id: `${id}-e`, hidden: true });
  const pw = lock.newPasswordFields({ autofocus: false });
  const top = h('p.field-err', { hidden: true, role: 'alert' });
  const submit = button('Změnit heslo', { kind: 'primary', type: 'submit' });
  let m;
  const f = h('form.form', {
    onsubmit: async e => {
      e.preventDefault();
      curErr.hidden = top.hidden = true;
      if (!current.value) { curErr.textContent = 'Zadejte současné heslo.'; curErr.hidden = false; current.focus(); return; }
      if (!pw.check()) return;
      submit.setBusy(true);
      try {
        await api.post('/heslo', { password: current.value, next: pw.value() }, { sudo: false });
        saved();
        m.close();
        toast('Heslo je změněné. Ostatní přihlášená okna a zařízení byla odhlášena.', 'good', { timeout: 10_000 });
      } catch (err) {
        if (err.field === 'password' || err.code === 'BAD_SECRET') { curErr.textContent = err.retryIn ? waitText(err.retryIn) : 'Současné heslo nesouhlasí.'; curErr.hidden = false; current.focus(); }
        else if (err.field === 'next') pw.setError(err.message);
        else if (err.code !== 'LOCKED') { top.textContent = err.message ?? 'Heslo se nepodařilo změnit.'; top.hidden = false; }
      } finally { if (submit.isConnected) submit.setBusy(false); }
    },
  },
  h('div.field', h('label.field-l', { for: id }, 'Současné heslo'), current, curErr),
  pw.el, top,
  h('p.help', 'Záchranný klíč zůstane stejný. Ostatní přihlášená okna se odhlásí.'),
  h('div.form-actions', submit, button('Zrušit', { onclick: () => { saved(); m.close(); } })));
  const saved = trackDirty(f, [current, pw.input, pw.again]);
  current.addEventListener('input', () => { curErr.hidden = true; current.removeAttribute('aria-invalid'); });
  m = modal('Změnit heslo', f, { size: 'narrow' });
}

function newRecoveryKey() {
  const id = uid('rk');
  const input = h('input.in', { id, type: 'password', autocomplete: 'current-password', autofocus: true, 'aria-describedby': `${id}-e` });
  const err = h('p.field-err', { id: `${id}-e`, hidden: true, role: 'alert' });
  const submit = button('Vytvořit nový klíč', { kind: 'primary', type: 'submit' });
  let m, saved;
  const f = h('form.form', {
    onsubmit: async e => {
      e.preventDefault();
      if (!input.value) { err.textContent = 'Zadejte heslo.'; err.hidden = false; return; }
      submit.setBusy(true);
      try {
        const r = await api.post('/zachranny-klic', { password: input.value }, { sudo: false });
        saved();
        m.close();
        // starý klíč už neplatí: příznak „nepotvrzeno“ drží showRecoveryKey, dokud uživatel neopíše dvě skupiny
        lock.showRecoveryKey(r.recoveryKey, { onDone: () => toast('Nový záchranný klíč platí. Starý přestal platit – vytištěný list skartujte.', 'good', { timeout: 10_000 }) });
      } catch (e2) {
        err.textContent = e2.retryIn ? waitText(e2.retryIn) : e2.code === 'BAD_SECRET' ? 'Heslo nesouhlasí.' : e2.message;
        err.hidden = e2.code === 'LOCKED';
        input.select();
      } finally { if (submit.isConnected) submit.setBusy(false); }
    },
  },
  h('p.modal-x', 'Vytvoří se nový záchranný klíč a ten dosavadní okamžitě přestane platit. Ostatní přihlášená okna se odhlásí.'),
  h('div.field', h('label.field-l', { for: id }, 'Heslo'), input, err),
  h('div.form-actions', submit, button('Zrušit', { onclick: () => { saved(); m.close(); } })));
  saved = trackDirty(f, [input]);
  input.addEventListener('input', () => { err.hidden = true; });
  m = modal('Nový záchranný klíč', f, { size: 'narrow' });
}

function auditCard(signal) {
  return deferred(async () => {
    const rows = await api.get('/audit', { query: { limit: 500 }, signal });
    const weekAgo = Date.now() - 7 * 86_400_000;
    const week = kind => rows.filter(r => r.kind === kind && Date.parse(r.at) > weekAgo).length;
    // cizí pokus o vstup poznáte jen podle odemykání; překlep při potvrzení heslem dělá ten, kdo už je uvnitř
    const fails = week(FAILED.unlock), mistyped = week(FAILED.confirm);
    const unlocks = week('trezor.odemcen');
    const lastUnlock = rows.find(r => r.kind === 'trezor.odemcen');
    const t = table([
      { key: 'at', label: 'Kdy', render: r => fmt.dateTime(r.at), value: r => r.at, primary: true },
      { key: 'label', label: 'Událost' },
      { key: 'detail', label: 'Podrobnosti', render: r => auditDetail(r) || h('span.muted', '–'), sort: false },
    ], rows, { sort: { key: 'at', dir: 'desc' }, limit: 50, empty: 'Zatím se nic nezaznamenalo.', caption: 'Záznam přístupů', rowClass: r => (r.kind === FAILED.unlock ? 'is-warn' : null) });
    const filter = chips(FILTERS, [], ids => t.update(ids.length ? rows.filter(r => FILTERS.some(f => ids.includes(f.id) && f.test(r.kind))) : rows), { label: 'Druh události' });
    return [
      statRow(
        stat('Odemčení za 7 dní', unlocks, lastUnlock ? `naposledy ${fmt.rel(lastUnlock.at)}` : null),
        stat('Chybné pokusy o odemčení za 7 dní', fails, [fails ? 'zkontrolujte, zda jste to byli vy' : 'žádné', mistyped ? `v odemčené aplikaci ${plural(mistyped, 'chybné potvrzení', 'chybná potvrzení', 'chybných potvrzení')}` : null].filter(Boolean).join('; '), { tone: fails ? 'warn' : null })),
      fails >= 5 ? notice('V posledních dnech bylo hodně chybných pokusů o odemčení. Pokud jste to nebyli vy, změňte heslo a zvažte vypnutí přístupu z domácí sítě.', { tone: 'warn' }) : null,
      h('div.toolbar', filter),
      t,
    ];
  }, { signal, label: 'Načítám záznam přístupů…' });
}

async function render(root, { signal }) {
  const log = auditCard(signal);
  const s = await api.get('/nastaveni', { signal });
  const lockForm = form([
    { name: 'lockMinutes', label: 'Zamknout po nečinnosti', type: 'select', required: true, options: MINUTES.map(m => ({ value: String(m), label: plural(m, 'minuta', 'minuty', 'minut') })), help: 'Po této době bez práce se stránka zamkne a obsah zmizí z obrazovky.' },
    { name: 'strict', label: 'Přísný režim', type: 'check', help: 'Při zamčení se zavře i provozní část: pošta, kalendář a připomínky se nenačítají a AI nepracuje, dokud aplikaci neodemknete. Bezpečnější, ale méně pohodlné.' },
    { name: 'allowLan', label: 'Povolit přístup z domácí sítě', type: 'check', help: 'Aplikace půjde otevřít i přes adresu z domácí sítě (192.168.…, umbrel.local; ne přes samotné jméno „umbrel“), nejen přes Tailscale. Hesla pak může zkoušet kdokoli v domácí síti.' },
  ], { lockMinutes: String(s.lockMinutes), strict: s.strict, allowLan: s.allowLan }, {
    submit: 'Uložit', success: 'Nastavení zabezpečení je uložené.',
    onSubmit: async v => {
      const next = await api.put('/nastaveni', { lockMinutes: Number(v.lockMinutes), strict: v.strict, allowLan: v.allowLan });
      lock.setLockMinutes(next.lockMinutes);
    },
    extra: h('p.help', 'Změnu, která ochranu zeslabuje (delší doba, vypnutí přísného režimu, přístup z domácí sítě), potvrdíte heslem.'),
  });

  mount(root,
    lock.keyPending() ? h('div.key-pending', notice(lock.KEY_PENDING_TEXT, { tone: 'warn', action: button('Vytvořit nový klíč', { size: 'sm', onclick: newRecoveryKey }) })) : null,
    h('div.grid.g2',
      card('Zamykání', { icon: 'clock' }, lockForm),
      h('div.col',
        card('Heslo', { icon: 'key', actions: [button('Změnit heslo', { kind: 'primary', onclick: changePassword })] },
          h('p', 'Heslo šifruje všechna data. Nikde se neukládá; když ho zapomenete, pomůže jen záchranný klíč.')),
        card('Záchranný klíč', { icon: 'shield', actions: [button('Vytvořit nový klíč', { onclick: newRecoveryKey })] },
          h('p', 'Klíč nahradí zapomenuté heslo. Vytvořte nový, když ten současný někdo mohl vidět nebo jste ho ztratili; starý tím přestane platit.')),
        card('Zamknout', { icon: 'lock' },
          kv([
            ['Zamknout', 'Zamkne toto okno. Pošta a připomínky běží dál (mimo přísný režim).'],
            ['Zamknout úplně', 'Odhlásí všechna okna a zařízení a zavře obě části trezoru. Do dalšího odemčení nic neběží.'],
          ]),
          h('div.row', button('Zamknout', { icon: 'lock', onclick: () => lock.lockNow({ confirm: true }) }), button('Zamknout úplně', { icon: 'shield', onclick: () => lock.lockNow({ full: true, confirm: true }) }))),
        card('Přístup přes Tailscale', { icon: 'link' },
          h('p', viaTailscale() ? 'Teď jste připojení přes Tailscale, šifrované spojení mezi vašimi zařízeními.' : location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? 'Teď jste připojení přímo na Umbrelu (localhost).' : 'Teď jste připojení přes domácí síť, ne přes Tailscale.'),
          h('p.help', 'Adresa přes Tailscale začíná číslem 100. nebo končí na .ts.net. Mimo domov aplikaci otevírejte jen takto; spojení je šifrované i na adrese http://.')))),
    card('Záznam přístupů', { icon: 'clock', meta: 'bez obsahu, jen co a kdy' }, log));
}

registerSettings({ id: 'zabezpeceni', label: 'Zabezpečení', icon: 'shield', description: 'Heslo, záchranný klíč, zamykání a záznam přístupů', render });
