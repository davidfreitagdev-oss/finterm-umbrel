// Nastavení → Pošta: připojené schránky, Gmail přes připojení Google, IMAP s heslem pro aplikace (Seznam a další),
// volby načítání a co aplikace s poštou dělá. Heslo se ze serveru nikdy nevrací, jen {set:true}.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, badge, notice, empty, list, row, modal, ask, toast, menu, form, errorText } from '../core/ui.js';
import { href, refresh, routeExists } from '../core/router.js';
import { refreshBadges } from '../core/shell.js';
import { registerSettings } from './nastaveni.js';

const STATE = { pripojeno: ['Připojeno', 'good'], chyba: ['Chyba', 'warn'], heslo: ['Odmítnuté heslo', 'bad'] };
const fail = e => { if (!isQuiet(e)) toast(errorText(e), 'bad'); };

function editSource(s) {
  let m;
  const folders = (s.folderList ?? []).map(f => ({ value: f.raw, label: f.name }));
  const fields = s.kind === 'imap' ? [
    { name: 'name', label: 'Název', maxLength: 80 },
    { name: 'address', label: 'Vaše adresa', type: 'email', required: true, help: 'Použije se jako odesílatel konceptu.' },
    { name: 'host', label: 'Server IMAP', required: true, help: 'Změnu serveru, portu nebo uživatelského jména potvrdíte heslem.' },
    { name: 'port', label: 'Port', type: 'number', min: 1, max: 65535 },
    { name: 'user', label: 'Uživatelské jméno', help: 'Jen když se liší od adresy.' },
    { name: 'password', label: 'Heslo pro aplikace', type: 'password', autocomplete: 'new-password', help: 'Vyplňte jen při změně hesla nebo serveru.' },
    ...(folders.length ? [
      { name: 'drafts', label: 'Složka Konceptů', type: 'select', options: [{ value: '', label: 'nevybráno (koncepty neukládat)' }, ...folders] },
      { name: 'sent', label: 'Složka odeslané pošty', type: 'select', options: [{ value: '', label: 'nevybráno (odeslanou poštu nenačítat)' }, ...folders], help: 'Volba „nevybráno“ platí, dokud ji nezměníte; složka se už nebude hledat sama.' },
    ] : []),
  ] : [{ name: 'name', label: 'Název', maxLength: 80 }];
  const f = form(fields, { ...s, password: null, drafts: s.folders?.drafts ?? '', sent: s.folders?.sent ?? '' }, {
    submit: 'Uložit', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const body = { name: v.name };
      if (s.kind === 'imap') {
        Object.assign(body, { address: v.address, host: v.host, port: v.port ?? 993, user: v.user });
        if (v.password) body.password = v.password;
        if (folders.length) {
          // jen změněná volba: „nevybráno“ se uloží natrvalo, nenalezená složka (null) se má dál hledat sama
          const changed = Object.fromEntries(['drafts', 'sent'].filter(k => (v[k] || '') !== (s.folders?.[k] ?? '')).map(k => [k, v[k] || null]));
          if (Object.keys(changed).length) body.folders = changed;
        }
      }
      await api.put(`/posta/zdroje/${s.id}`, body);
      m.close();
      toast('Uloženo', 'good');
      refresh();
    },
  });
  m = modal(`Upravit schránku ${s.name}`, f, { size: 'narrow' });
}

function newPassword(s) {
  let m;
  const f = form([{ name: 'password', label: 'Nové heslo pro aplikace', type: 'password', required: true, autocomplete: 'new-password', help: 'Heslo se uloží jen do šifrovaného trezoru a ze serveru se už nikdy nezobrazí.' }], {}, {
    submit: 'Uložit heslo', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => { await api.put(`/posta/zdroje/${s.id}`, { password: v.password }); m.close(); toast('Heslo je uložené, pošta se načítá.', 'good'); refresh(); },
  });
  m = modal(`Heslo pro ${s.name}`, f, { size: 'narrow' });
}

async function syncNow(s) {
  try {
    const r = await api.post(`/posta/zdroje/${s.id}/nacist`, {}, { timeout: 60_000 });
    toast(r.running ? 'Načítání běží na pozadí.' : r.error ? 'Načtení se nepodařilo, podrobnosti jsou u schránky.' : r.skipped === 'heslo' ? 'Nejdřív uložte nové heslo.' : `Načteno, nové zprávy: ${r.count}`, r.error || r.skipped ? 'warn' : 'good');
    refreshBadges();
    refresh();
  } catch (e) { fail(e); }
}

async function remove(s) {
  const ok = await ask('Odpojit schránku?', `Z aplikace se smažou zprávy ze schránky ${s.name}. Pošta na serveru zůstane beze změny. Odpojení potvrdíte heslem.`, { ok: 'Odpojit', danger: true });
  if (!ok) return;
  try {
    const r = await api.del(`/posta/zdroje/${s.id}`);
    toast(`Schránka je odpojená, smazáno ${plural(r.removed, 'místní zpráva', 'místní zprávy', 'místních zpráv')}.`, 'good');
    refreshBadges();
    refresh();
  } catch (e) { fail(e); }
}

async function untrust(s, id) {
  const ok = await ask('Přestat důvěřovat serveru?', `Pošta ze schránky ${s.name} se bude načítat dál. Moje jen přestane věřit tomu, co o odesílatelích tvrdí server ${id}: podle něj už zprávu neoznačí za podvrženou a oznámení z datové schránky, která potvrdil jen on, vás požádá ověřit. Termíny, které už máte založené, zůstanou. Změnu potvrdíte heslem do Moje.`, { ok: 'Přestat důvěřovat' });
  if (!ok) return;
  try { await api.put(`/posta/zdroje/${s.id}`, { untrust: id }); toast('Hotovo, serveru už se nedůvěřuje.', 'good'); refresh(); } catch (e) { fail(e); }
}

/**
 * Ověřovací servery potvrzené ve verzi 1.6.0 jdou jen odebrat, nové se nenabízejí: hlavičku se jménem poskytovatele si může
 * napsat i podvodník. Server Gmailu platí vždy a odebrat nejde.
 */
function trustedRows(s) {
  const gmail = s.kind === 'gmail' || /^imap\.gmail\.com$/i.test(s.host ?? '');
  return (s.trusted ?? []).filter(id => !(gmail && id === 'mx.google.com')).map(id => notice(
    `Dříve jste potvrdili důvěru serveru ${id}. Nic se mu tím neposlalo. Doporučujeme ji vzít zpět: podvodník by se za něj mohl vydávat a jeho zpráva by vypadala jako ověřená. Pošta se bude načítat dál.`,
    { tone: 'warn', action: button('Přestat důvěřovat', { size: 'sm', onclick: () => untrust(s, id) }) }));
}

function sourcesCard(st) {
  if (!st.sources.length) {
    return card('Připojené schránky', { icon: 'posta' }, empty('Zatím žádná schránka', 'Připojte Gmail nebo schránku na Seznamu či jinde. Aplikace poštu jen čte; uvidíte přijaté i odeslané zprávy, varování a kdo čeká na odpověď.', null));
  }
  return card('Připojené schránky', { icon: 'posta' }, list(st.sources, s => {
    const [label, tone] = STATE[s.state] ?? [s.state, 'neutral'];
    const where = s.kind === 'gmail' ? 'Gmail přes Google (jen čtení)' : `IMAP ${s.host}:${s.port}`;
    const items = [{ label: 'Načíst teď', icon: 'refresh', onclick: () => syncNow(s) }];
    if (s.kind === 'imap') items.push({ label: 'Nové heslo', icon: 'key', onclick: () => newPassword(s) });
    items.push({ label: 'Upravit', icon: 'edit', onclick: () => editSource(s) }, null, { label: 'Odpojit', icon: 'trash', danger: true, onclick: () => remove(s) });
    return h('div.col',
      row({ title: h('span', s.name, ' ', badge(label, tone)), sub: `${s.address ?? 'adresa neznámá'} · ${where} · ${s.lastOk ? `načteno ${fmt.rel(s.lastOk)}` : 'zatím nenačteno'}`, icon: 'posta', end: menu(items, { label: `Akce pro ${s.name}` }) }),
      s.error && s.state !== 'pripojeno' ? notice(s.error.message, { tone: s.state === 'heslo' ? 'bad' : 'warn', action: s.state === 'heslo' ? button('Zadat nové heslo', { size: 'sm', onclick: () => newPassword(s) }) : null }) : null,
      ...(s.alerts ?? []).map(a => notice(`Zpráva od serveru: ${a}`, { tone: 'info' })),
      s.kind === 'imap' && s.folders?.drafts === '' ? h('p.help', 'Ukládání konceptů odpovědí je vypnuté. Složku Konceptů vyberete v Upravit.') : null,
      s.kind === 'imap' && !s.folders?.drafts && s.folders?.drafts !== '' ? h('p.help', 'Složku Konceptů se nepodařilo najít; bez ní nejde ukládat koncepty odpovědí. Vyberte ji v Upravit.') : null,
      s.kind === 'imap' && s.folders?.sent === '' ? h('p.help', 'Odeslaná pošta se nenačítá (zvoleno „nevybráno“), takže přehled Čekáte na odpověď z této schránky nic nemá.') : null,
      ...trustedRows(s));
  }, { label: 'Připojené schránky' }));
}

function gmailCard(st) {
  const has = st.sources.some(s => s.kind === 'gmail');
  let body;
  if (has) body = h('p', 'Gmail je připojený. Načítá se přes Google s oprávněním jen ke čtení pošty.');
  else if (!st.features.google) {
    body = [notice('Připojení ke Googlu tu zatím není. Gmail jde připojit i přes IMAP s heslem aplikace (níže); takové heslo ale dává plný přístup ke schránce včetně odesílání a mazání, aplikace ho použije jen ke čtení.', { tone: 'info' })];
  } else if (st.google?.state === 'pripojeno') {
    body = [
      h('p', `Google je připojený${st.google.account ? ` (${st.google.account})` : ''} a má oprávnění číst poštu.`),
      button('Přidat Gmail', { kind: 'primary', icon: 'plus', onclick: async () => {
        try { await api.post('/posta/zdroje', { kind: 'gmail' }); toast('Gmail je připojený, pošta se načítá.', 'good'); refresh(); } catch (e) { fail(e); }
      } }),
    ];
  } else {
    body = [
      h('p', 'Gmail se připojuje přes Google s oprávněním jen ke čtení pošty (gmail.readonly). Oprávnění, které umí odesílat, aplikace nikdy nežádá.'),
      routeExists('nastaveni', 'google') ? button('Připojit Google', { kind: 'primary', href: href('nastaveni', 'google'), icon: 'link' }) : null,
    ];
  }
  return card('Gmail', { icon: 'posta' }, body);
}

function imapCard(st) {
  const f = form([
    { name: 'address', label: 'E-mailová adresa', type: 'email', required: true, autocomplete: 'off', placeholder: 'jan.priklad@seznam.cz' },
    { name: 'password', label: 'Heslo pro aplikace', type: 'password', required: true, autocomplete: 'new-password', help: 'Uloží se jen do šifrovaného trezoru a už se nikdy nezobrazí.' },
    { name: 'host', label: 'Server IMAP', required: true, help: 'Seznam: imap.seznam.cz. Spojení je vždy šifrované (TLS) s ověřením certifikátu.' },
    { name: 'port', label: 'Port', type: 'number', min: 1, max: 65535 },
    { name: 'user', label: 'Uživatelské jméno', help: 'Jen když se liší od adresy.' },
    { name: 'name', label: 'Název schránky', maxLength: 80, placeholder: 'např. Osobní' },
  ], { host: 'imap.seznam.cz', port: 993 }, {
    layout: 'grid', submit: 'Připojit schránku', submitIcon: 'plus',
    onSubmit: async v => {
      await api.post('/posta/zdroje', { kind: 'imap', ...v, port: v.port ?? 993 }, { timeout: 60_000 });
      f.markSaved();
      toast('Schránka je připojená, pošta se načítá.', 'good');
      refreshBadges();
      refresh();
    },
  });
  return card('Seznam a jiné schránky (IMAP)', { icon: 'key' },
    h('p', 'Při připojení se aplikace přihlásí a ověří, že schránku vidí. Nic nemaže, nepřesouvá ani neoznačuje jako přečtené.'),
    f,
    h('p.help', 'Heslo pro aplikace na Seznamu:'),
    h('ol.steps.help',
      h('li', 'Na seznam.cz otevřete Účet → Zabezpečení účtu.'),
      h('li', 'V části Dvoufázové ověření najděte řádek Heslo pro aplikace a zvolte Nastavit.'),
      h('li', 'Vytvořené heslo vložte sem. Musí se lišit od hesla k účtu; bez dvoufázového ověření funguje i běžné heslo.')),
    notice('Outlook.com a Hotmail připojit nejde: Microsoft od září 2024 vyžaduje přihlášení OAuth2, které aplikace zatím neumí. Můžete si v Outlooku nastavit přeposílání do schránky, kterou připojit jde.', { tone: 'info' }));
}

function optionsCard(st) {
  const f = form([
    { name: 'days', label: 'Načítat poštu za posledních', type: 'number', min: 7, max: 90, unit: 'dní', required: true, help: 'Platí pro první načtení schránky. Text zpráv se drží 180 dní, hlavičky 12 měsíců.' },
    { name: 'autoReplies', label: 'Navrhovat odpovědi automaticky', type: 'check', help: st.features.ai ? 'Jen u zpráv, na které je podle AI dobré odpovědět, a nikdy u zpráv s vážným varováním.' : 'Platí, až bude připojený AI počítač.' },
    { name: 'notifyUrgent', label: 'Upozornit na naléhavé e-maily', type: 'check', help: 'Upozornění neobsahuje jméno, předmět ani text.' },
  ], st.settings, {
    submit: 'Uložit', success: 'Uloženo',
    onSubmit: async v => { await api.put('/nastaveni', { mail: v }); f.markSaved(); },
  });
  return card('Načítání a návrhy', { icon: 'nastaveni' }, f);
}

function privacyCard() {
  return card('Co aplikace s poštou dělá', { icon: 'shield' }, h('ul.plain',
    h('li', 'Poštu jen čte. Nikdy nic neodesílá, nemaže, nepřesouvá ani neoznačuje jako přečtené.'),
    h('li', 'Do schránky zapíše jen koncept odpovědi (u IMAP), a to až po kliknutí „Uložit do Konceptů“. U Gmailu ani to ne.'),
    h('li', 'HTML zpráv se nikdy nezobrazuje a obrázky se nestahují; skrytý text se do zadání pro AI nedostane.'),
    h('li', 'Přílohy se stahují jen na vaši žádost; faktury se samy uloží do Dokumentů.'),
    h('li', 'Odpojení schránky smaže jen zprávy uložené v aplikaci, poštu na serveru ne.')));
}

registerSettings({
  module: 'posta',
  id: 'posta', label: 'Pošta', icon: 'posta', description: 'Schránky, heslo pro aplikace a Gmail',
  async render(root, { signal }) {
    const st = await api.get('/posta/stav', { signal });
    if (signal.aborted) return;
    mount(root,
      sourcesCard(st),
      h('div.grid.g2', gmailCard(st), optionsCard(st)),
      imapCard(st),
      privacyCard());
  },
});
