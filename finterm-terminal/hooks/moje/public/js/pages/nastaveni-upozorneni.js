// Nastavení → Upozornění: kanál (ntfy, Telegram, webhook), tichá doba, podrobnosti, ranní/týdenní/měsíční přehled,
// pohyb portfolia z FinTermu a zkušební upozornění. Tajné údaje přicházejí jen jako {set}, zpět se posílají beze změny jako {set:true}.
import { h, mount } from '../core/dom.js';
import { fmt } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, form, button, notice, toast, errorText, kv } from '../core/ui.js';
import { moduleState } from '../core/router.js';
import { registerSettings } from './nastaveni.js';

const CHANNELS = [{ value: 'none', label: 'Nikam (vypnuto)' }, { value: 'ntfy', label: 'ntfy' }, { value: 'telegram', label: 'Telegram' }, { value: 'webhook', label: 'Webhook' }];
const DAYS = [{ value: '1', label: 'pondělí' }, { value: '2', label: 'úterý' }, { value: '3', label: 'středa' }, { value: '4', label: 'čtvrtek' }, { value: '5', label: 'pátek' }, { value: '6', label: 'sobota' }, { value: '7', label: 'neděle' }];
const FIELD_MAP = {
  'notify.ntfy.url': 'ntfyUrl', 'notify.ntfy.topic': 'ntfyTopic', 'notify.ntfy.token': 'ntfyToken', 'notify.telegram.token': 'tgToken', 'notify.telegram.chatId': 'tgChat',
  'notify.webhook.url': 'webhookUrl', 'notify.quietFrom': 'quietFrom', 'notify.quietTo': 'quietTo', 'brief.time': 'briefTime', 'weekly.time': 'weeklyTime',
};
const BRIEF_STATUS = {
  sent: 'odeslaný', deferred: 'odložený na konec tiché doby', failed: 'nepodařilo se ho odeslat', off: 'nebylo kam ho poslat', duplicate: 'odeslaný',
  locked: 'aplikace byla zamčená', pozde: 'vynechaný – aplikace byla v tu dobu vypnutá nebo zamčená', odesila: 'odesílá se',
};
const FINTERM_ERRORS = {
  KEY: 'FinTerm dotaz odmítl. Restartujte FinTerm v Umbrelu.', NETWORK: 'FinTerm neodpovídá. Běží v Umbrelu?', TIMEOUT: 'FinTerm neodpověděl včas.',
  HTTP: 'FinTerm vrátil chybu.', FORMAT: 'FinTerm odpověděl v neznámém tvaru. Restartujte ho v Umbrelu.',
};

// kódy neúspěšného odeslání (lib/notify.js) slovy; stavový kód serveru se píše zvlášť
const SEND_ERRORS = { TIMEOUT: 'server neodpověděl včas', TLS: 'server nemá platný certifikát', DNS: 'adresu serveru se nepodařilo najít', URL: 'adresa není platná' };
const sendError = x => (x?.status ? (x.status === 401 || x.status === 403 ? `server odmítl přístup (${x.status})` : `server odpověděl chybou ${x.status}`) : SEND_ERRORS[x?.error] ?? 'server neodpovídá');

/** Vybranému kanálu chybí adresa, téma, token nebo chat: upozornění by nikam neodešlo. */
function incomplete(n) {
  if (n.channel === 'ntfy') return !n.ntfy.url || !n.ntfy.topic;
  if (n.channel === 'telegram') return !n.telegram.token?.set || !n.telegram.chatId;
  return n.channel === 'webhook' && !n.webhook.url;
}

const secretValue = (typed, clear, wasSet) => (clear ? '' : typed ? typed : wasSet ? { set: true } : '');
const randomTopic = () => `moje-${[...crypto.getRandomValues(new Uint8Array(12))].map(b => 'abcdefghijkmnopqrstuvwxyz23456789'[b % 33]).join('')}`;

/** Chyby ze serveru („notify.ntfy.url“) k polím tohoto formuláře. */
async function mapped(fn) {
  try { return await fn(); } catch (e) {
    if (e?.field && FIELD_MAP[e.field]) e.field = FIELD_MAP[e.field];
    throw e;
  }
}

async function sendTest(f) {
  if (f.dirty) { toast('Nejdřív změny uložte, zkouška použije uložené nastavení.', 'warn'); return; }
  try {
    const r = await api.post('/upozorneni/zkouska');
    const failed = r.results?.find(x => !x.ok);
    const text = {
      sent: 'Zkušební upozornění odešlo. Mělo by přijít během pár sekund.',
      quiet: 'Teď je tichá doba, zkušební upozornění by přišlo až po jejím konci. Zkuste to mimo tichou dobu.',
      duplicate: 'Zkušební upozornění odešlo před chvílí.',
      off: 'Kanál není nastavený úplně – doplňte adresu nebo token.',
      failed: `Odeslat se nepodařilo: ${sendError(failed)}. Zkontrolujte adresu a token.`,
    }[r.status] ?? 'Upozornění se neodeslalo.';
    toast(text, r.status === 'sent' ? 'good' : r.status === 'failed' ? 'bad' : 'warn', { timeout: 10_000 });
  } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
}

function channelCard(cfg, redraw) {
  const n = cfg.notify;
  const is = c => v => v.channel === c;
  const f = form([
    { name: 'channel', label: 'Kam posílat upozornění', type: 'radio', options: CHANNELS, required: true },
    { name: 'ntfyUrl', label: 'Adresa serveru ntfy', type: 'url', required: true, placeholder: 'https://…', maxLength: 500, when: is('ntfy'), help: 'Celá adresa včetně http:// nebo https://. Veřejný server je ntfy.sh, vlastní server ntfy v domácí síti nebo přes Tailscale je nejsoukromější.' },
    { name: 'ntfyTopic', label: 'Téma', required: true, maxLength: 64, when: is('ntfy'), help: 'Dlouhé náhodné slovo: kdo ho zná, upozornění čte. Stejné téma odebírejte v aplikaci ntfy v telefonu. Jen písmena bez diakritiky, číslice, - a _.' },
    { name: 'ntfyToken', label: 'Přístupový token (nepovinné)', type: 'password', autocomplete: 'new-password', maxLength: 200, when: is('ntfy'), placeholder: n.ntfy.token?.set ? 'uložený – ponechte prázdné' : '', help: 'Jen když váš server ntfy vyžaduje přihlášení. Při změně adresy ho zadejte znovu.' },
    { name: 'ntfyTokenClear', label: 'Odstranit uložený token', type: 'check', when: v => v.channel === 'ntfy' && !!n.ntfy.token?.set },
    { name: 'tgToken', label: 'Token bota', required: !n.telegram.token?.set, type: 'password', autocomplete: 'new-password', maxLength: 100, when: is('telegram'), placeholder: n.telegram.token?.set ? 'uložený – ponechte prázdné' : 've tvaru 123456:ABC…', help: 'Bota založíte v Telegramu u účtu BotFather příkazem /newbot.' },
    { name: 'tgTokenClear', label: 'Odstranit uložený token', type: 'check', when: v => v.channel === 'telegram' && !!n.telegram.token?.set },
    { name: 'tgChat', label: 'ID chatu', required: true, maxLength: 64, when: is('telegram'), help: 'Číslo chatu, kam bot píše (napište botovi a ID zjistíte například u účtu userinfobot).' },
    { name: 'webhookUrl', label: 'Adresa webhooku', required: true, type: 'url', maxLength: 1000, when: is('webhook'), help: 'Aplikace pošle POST s JSON {source, title, message, ts}, například do automatizace v Home Assistantu.' },
    { name: 'details', label: 'Podrobnosti v upozorněních', type: 'check', when: is('ntfy'), help: 'Jen pro vlastní server ntfy (v domácí síti nebo přes Tailscale): k upozornění se přidá název, například termínu. Na cizí server a do Telegramu jde vždy jen obecný text. Zapnutí potvrdíte heslem.' },
    { type: 'section', label: 'Tichá doba', help: 'V tiché době se upozornění odloží a po jejím konci odejdou jako jedno. Prázdné = bez tiché doby.' },
    { name: 'quietFrom', label: 'Od', type: 'time' },
    { name: 'quietTo', label: 'Do', type: 'time' },
  ], {
    channel: n.channel, ntfyUrl: n.ntfy.url, ntfyTopic: n.ntfy.topic || randomTopic(), tgChat: n.telegram.chatId, webhookUrl: n.webhook.url,
    details: n.details, quietFrom: n.quietFrom, quietTo: n.quietTo,
  }, {
    layout: 'grid', submit: 'Uložit', submitIcon: 'check',
    extra: h('div.row', button('Poslat zkušební upozornění', { icon: 'bell', onclick: () => sendTest(f) })),
    onSubmit: v => mapped(async () => {
      const notify = { channel: v.channel, quietFrom: v.quietFrom ?? '', quietTo: v.quietTo ?? '', details: v.channel === 'ntfy' ? !!v.details : false };
      if (v.channel === 'ntfy') notify.ntfy = { url: v.ntfyUrl ?? '', topic: v.ntfyTopic ?? '', token: secretValue(v.ntfyToken, v.ntfyTokenClear, n.ntfy.token?.set) };
      if (v.channel === 'telegram') notify.telegram = { token: secretValue(v.tgToken, v.tgTokenClear, n.telegram.token?.set), chatId: v.tgChat ?? '' };
      if (v.channel === 'webhook') notify.webhook = { url: v.webhookUrl ?? '' };
      const next = await api.put('/nastaveni', { notify });
      f.markSaved();
      toast(next.notify.channel === 'none' ? 'Upozornění jsou vypnutá.' : 'Uloženo. Vyzkoušejte zkušební upozornění.', 'good');
      redraw(next);
    }),
  });
  return card('Kam posílat upozornění', { icon: 'bell' },
    incomplete(n) ? notice('Vybranému kanálu chybí adresa nebo token, upozornění proto zatím nikam neodcházejí.', { tone: 'warn' }) : null,
    h('p.help', 'Upozornění obsahují jen obecný text bez jmen, částek a zdravotních údajů, například „Platnost dokladu: za 7 dní“ nebo „Dnes: 3 úkoly“.'),
    // změnu uloženého cíle nebo kanálu (i vypnutí) server přijme jen po potvrzení heslem (403 SUDO → dotaz v jádře)
    n.channel !== 'none' ? h('p.help', 'Změnu uloženého cíle (adresy, tématu, tokenu, chatu) nebo kanálu, i vypnutí upozornění, potvrdíte heslem.') : null,
    f);
}

function overviewCard(cfg, info, redraw) {
  const hasMonthly = !!cfg.prehledy;
  const f = form([
    { name: 'briefEnabled', label: 'Ranní přehled', type: 'check', help: 'Každé ráno jedno upozornění jen s počty: úkoly, termíny, schůzky, e-maily k vyřízení, účty a pohyb portfolia.' },
    { name: 'briefTime', label: 'Ranní přehled v', type: 'time', required: true, when: v => v.briefEnabled },
    { name: 'weeklyEnabled', label: 'Upozornění na týdenní přehled', type: 'check', help: 'Přehled se na stránce Přehledy uloží vždy; tohle jen pošle upozornění, že je připravený.' },
    { name: 'weeklyDay', label: 'Den', type: 'select', options: DAYS, required: true },
    { name: 'weeklyTime', label: 'Čas', type: 'time', required: true },
    hasMonthly ? { name: 'monthly', label: 'Upozornění na měsíční přehled', type: 'check', help: 'Po importu výpisu za minulý měsíc. Když výpisy nenahráváte, ráno 1. den dalšího měsíce.' } : null,
  ].filter(Boolean), {
    briefEnabled: cfg.brief.enabled, briefTime: cfg.brief.time, weeklyEnabled: cfg.weekly.enabled, weeklyDay: String(cfg.weekly.day), weeklyTime: cfg.weekly.time, monthly: cfg.prehledy?.monthly ?? false,
  }, {
    layout: 'grid', submit: 'Uložit', submitIcon: 'check',
    onSubmit: v => mapped(async () => {
      const patch = { brief: { enabled: !!v.briefEnabled, time: v.briefTime ?? cfg.brief.time }, weekly: { enabled: !!v.weeklyEnabled, day: Number(v.weeklyDay), time: v.weeklyTime } };
      if (hasMonthly) patch.prehledy = { monthly: !!v.monthly };
      const next = await api.put('/nastaveni', patch);
      f.markSaved();
      toast('Uloženo.', 'good');
      redraw(next);
    }),
  });
  const last = info?.brief?.lastDay ? `Poslední ranní přehled ${fmt.date(info.brief.lastDay)}: ${BRIEF_STATUS[info.brief.lastStatus] ?? 'bez záznamu'}.` : null;
  return card('Ranní, týdenní a měsíční přehled', { icon: 'prehledy' },
    cfg.notify.channel === 'none' || incomplete(cfg.notify) ? notice('Upozornění zatím nikam neodcházejí – nejdřív nahoře nastavte, kam je posílat.', { tone: 'info' }) : null,
    f,
    last ? h('p.help', last) : null,
    h('p.help', 'Po restartu Umbrelu se upozornění posílají až po prvním odemčení aplikace.'));
}

/** Jeden přepínač, uloží se hned. FinTerm a Moje se mezi sebou ověří samy, nic se nevyplňuje. */
function fintermCard(cfg, info) {
  const box = h('input', { id: 'finterm-prehled', type: 'checkbox', checked: cfg.prehledy.finterm !== false, 'aria-describedby': 'finterm-prehled-h' });
  box.addEventListener('change', async () => {
    const on = box.checked;
    box.disabled = true;
    try {
      const next = await api.put('/nastaveni', { prehledy: { finterm: on } });
      cfg.prehledy = next.prehledy;
      toast(on ? 'Ranní přehled bude ukazovat i pohyb portfolia.' : 'Pohyb portfolia se v ranním přehledu neukáže.', 'good');
    } catch (e) {
      box.checked = !on;
      if (!isQuiet(e)) toast(errorText(e), 'bad');
    } finally { box.disabled = false; }
  });
  const test = button('Vyzkoušet spojení', {
    icon: 'refresh', onclick: async () => {
      const r = await api.post('/prehledy/finterm/zkouska');
      if (r.status === 'ok') toast(r.dayPct === null ? 'Spojení funguje. FinTerm zatím nezná dnešní pohyb portfolia.' : `Spojení funguje. Portfolio dnes ${r.dayPct > 0 ? '+' : r.dayPct < 0 ? '−' : ''}${fmt.num(Math.abs(r.dayPct), 2)} %.`, 'good');
      else if (r.status === 'off') toast(box.checked ? 'Moje a FinTerm nedostaly od Umbrelu společný klíč. Restartujte FinTerm v Umbrelu.' : 'Pohyb portfolia je vypnutý. Zapněte ho přepínačem a zkuste to znovu.', 'warn');
      else toast(FINTERM_ERRORS[r.error] ?? 'Spojení s FinTermem se nepodařilo.', 'bad', { timeout: 10_000 });
    },
  });
  const err = cfg.prehledy.finterm === false ? null : info?.finterm?.error;
  return card('Pohyb portfolia z FinTermu', { icon: 'vydaje' },
    err ? notice(FINTERM_ERRORS[err] ?? 'Poslední spojení s FinTermem se nepodařilo.', { tone: 'warn', title: info.finterm.at ? `Naposledy ${fmt.rel(info.finterm.at)}:` : undefined }) : null,
    h('div.field.field-check', { dataset: { name: 'finterm' } },
      h('label.chk', { for: box.id }, box, h('span', 'Ukazovat v ranním přehledu denní pohyb portfolia')),
      h('p.help', { id: 'finterm-prehled-h' }, 'FinTerm posílá jen procento za den, nikdy hodnotu portfolia ani jeho složení.')),
    h('div.row', test));
}

registerSettings({
  id: 'upozorneni', label: 'Upozornění', icon: 'bell', description: 'Kam posílat upozornění, tichá doba, ranní a týdenní přehled',
  async render(root, { signal }) {
    // Přehledy (FinTerm, stav odeslání) jen se zavedeným modulem: jinak by se dotaz skončil chybou 404
    const overviews = moduleState('prehledy') === 'ok';
    const [cfg, info] = await Promise.all([api.get('/nastaveni', { signal }), overviews ? api.get('/prehledy', { signal }).catch(e => { if (isQuiet(e)) throw e; return null; }) : null]);
    if (signal.aborted) return;
    const draw = next => {
      mount(root,
        channelCard(next, draw),
        overviewCard(next, info, draw),
        overviews && next.prehledy ? fintermCard(next, info) : null,
        card('Co se kdy posílá', { icon: 'info' }, kv([
          ['Termíny', '30, 7 a 1 den předem (u každého termínu jde změnit)'],
          ['Ranní přehled', next.brief.enabled ? `každý den v ${next.brief.time}` : 'vypnuto'],
          ['Týdenní přehled', next.weekly.enabled ? `${DAYS[next.weekly.day - 1].label} v ${next.weekly.time}` : 'jen na stránce Přehledy'],
          ['Tichá doba', next.notify.quietFrom && next.notify.quietTo ? `${next.notify.quietFrom}–${next.notify.quietTo}` : 'není'],
        ])));
    };
    draw(cfg);
  },
});
