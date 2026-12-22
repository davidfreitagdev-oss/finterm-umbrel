// Nastavení → Google: tři samostatná připojení (Google Health, Kalendář, Gmail), průvodce založením projektu
// v osobním režimu a odpojení. Adresy Googlu posílá server (rozhraní nesmí mít cizí adresy napevno).
import { h, mount } from '../core/dom.js';
import { fmt } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, button, badge, notice, kv, modal, form, formApi, toast, errorText, ask, extLink, fileDrop, list } from '../core/ui.js';
import { refresh, routeExists, href } from '../core/router.js';
import { registerSettings } from './nastaveni.js';

const STATES = {
  nepripojeno: ['Nepřipojeno', 'neutral'],
  pripojeno: ['Připojeno', 'good'],
  znovu: ['Je potřeba znovu připojit', 'warn'],
  chyba: ['Chyba připojení', 'bad'],
};
const ICONS = { health: 'heart', calendar: 'kalendar', mail: 'posta' };
const PAGES = { health: ['zarizeni', 'Otevřít Zařízení'], calendar: ['kalendar', 'Otevřít Kalendář'], mail: ['posta', 'Otevřít Poštu'] };

/** Z JSON staženého z konzole Google Cloud (Download JSON) vytáhne ID a tajný klíč klienta. Soubor se nikam neposílá. */
async function readClientFile(file) {
  if (file.size > 64 * 1024) throw new Error('Soubor je příliš velký, nejde o JSON klienta.');
  let j;
  try { j = JSON.parse(await file.text()); } catch { throw new Error('Soubor nejde přečíst jako JSON. Nahrajte soubor stažený tlačítkem Download JSON.'); }
  const c = j?.installed ?? j?.web ?? j;
  if (typeof c?.client_id !== 'string' || typeof c?.client_secret !== 'string') throw new Error('V souboru chybí client_id nebo client_secret.');
  return { clientId: c.client_id.trim(), clientSecret: c.client_secret.trim() };
}

/**
 * Okno připojení: 1) klient, 2) souhlas u Googlu v nové kartě, 3) vložení adresy.
 * {resume:true} = rovnou souhlas a vložení adresy k rozpracovanému pokusu (okno se mezitím zavřelo nebo se stránka znovu načetla).
 */
function connect(s, data, { resume = false } = {}) {
  const other = data.services.find(x => x.clientId && x.service !== s.service);
  // klient, ke kterému má server tajný klíč: z posledního pokusu, z tohoto připojení, nebo z jiného připojení téhož projektu
  let knownId = s.retryClientId ?? s.clientId ?? other?.clientId ?? null, lastId = knownId;
  const box = h('div.col');
  const m = modal(`Připojit: ${s.label}`, box, { size: 'wide' });
  // rozpracovaný pokus nabídne stránka jako „Vložit adresu“ a odmítnuté oprávnění může u Googlu zrušit i jiné připojení
  // téhož projektu: po zavření okna stránku obnovit
  let changed = false;

  const stepClient = () => {
    const f = form([
      { type: 'info', label: 'Údaje klienta najdete v souboru, který jste stáhli tlačítkem Download JSON v konzoli Google Cloud (průvodce je níže na stránce Nastavení → Google).' },
      { name: 'clientId', label: 'ID klienta (Client ID)', required: true, maxLength: 200, autocomplete: 'off', placeholder: '123…-….apps.googleusercontent.com', full: true },
      { name: 'clientSecret', label: 'Tajný klíč klienta (Client secret)', type: 'password', maxLength: 100, autocomplete: 'off', full: true,
        help: knownId ? 'U stejného klienta můžete pole nechat prázdné, použije se uložený klíč.' : 'Zobrazí se jen jednou při vytvoření klienta, je i ve staženém souboru.' },
    ], { clientId: lastId }, {
      submit: 'Pokračovat k souhlasu', submitIcon: 'right', cancel: 'Zrušit', onCancel: () => m.close(),
      extra: fileDrop({
        accept: 'application/json,.json', multiple: false, camera: false, voice: false, label: 'Nahrát soubor JSON klienta', hint: 'Soubor se přečte jen v prohlížeči a nikam se neposílá.',
        onFiles: async ([file]) => {
          try { f.set({ ...f.value(), ...(await readClientFile(file)) }); toast('Údaje klienta jsou vyplněné.', 'good'); } catch (e) { toast(e.message, 'bad'); }
        },
      }),
      onSubmit: async v => {
        const body = { clientId: v.clientId };
        const secret = v.clientSecret?.trim(); // při kopírování se snadno přidá mezera nebo konec řádku
        if (secret) body.clientSecret = secret;
        else if (v.clientId === knownId) body.clientSecret = { set: true };
        const r = await api.post(`/google/${s.service}/zacit`, body);
        f.markSaved();
        changed = true;
        knownId = lastId = v.clientId;
        stepConsent(r);
      },
    });
    mount(box, f);
  };

  // navázaný pokus má tentýž odkaz na souhlas i stejný konec platnosti jako při začátku
  const stepConsent = (r, { resumed = false } = {}) => {
    const f = form([
      { name: 'url', label: 'Adresa z řádku prohlížeče po souhlasu', type: 'textarea', rows: 3, required: true, maxLength: 4000, full: true, placeholder: `${data.redirectUri}?state=…&code=…`, autocomplete: 'off' },
    ], {}, {
      submit: 'Dokončit připojení', submitIcon: 'check', cancel: 'Zrušit', onCancel: () => m.close(),
      onSubmit: async v => {
        let done;
        try { done = await api.post(`/google/${s.service}/dokoncit`, { url: v.url }); } catch (e) {
          // server klíč zahodil (nesouhlasí nebo pokus vypršel): při novém začátku ho nenabízet jako uložený
          if (e?.code === 'CLIENT' || e?.code === 'EXPIRED') knownId = null;
          throw e;
        }
        f.markSaved();
        m.close(true);
        const more = s.service === 'health' && routeExists('zarizeni') ? ' Starší data můžete dotáhnout na stránce Zařízení.' : '';
        toast(done.missing?.length ? `${s.label} je připojený, ale chybí část oprávnění.${more}` : `${s.label} je připojený.${more}`, done.missing?.length ? 'warn' : 'good', { timeout: 10_000 });
        refresh();
      },
    });
    mount(box,
      resumed ? h('p', 'Připojení už je rozpracované. Máte-li adresu po souhlasu zkopírovanou, rovnou ji vložte. Jinak pokračujte od prvního bodu.') : null,
      h('ol.steps',
        h('li', 'Otevřete souhlas Googlu v nové kartě: ', extLink('Otevřít souhlas Googlu', r.url), '.'),
        h('li', 'Vyberte svůj účet, ', h('b', 'zaškrtněte všechna nabídnutá oprávnění'), ' a potvrďte. Aplikace žádá jen oprávnění ke čtení.'),
        h('li', 'Prohlížeč pak ukáže, že stránku nelze otevřít. ', h('b', 'To je v pořádku.'), ` Zkopírujte celou adresu z řádku nahoře (začíná ${data.redirectUri}) a vložte ji sem.`),
        h('li', resumed ? 'Žádost platí do ' : 'Žádost platí 15 minut, do ', fmt.time(r.expiresAt), '.')),
      h('p.help', 'Žádost vypršela nebo se souhlas nepovedl? ', button('Začít připojení znovu', { kind: 'link', onclick: () => { formApi(f).markSaved(); stepClient(); } })),
      notice('Když Google místo souhlasu ukáže chybu (redirect_uri_mismatch, deleted_client, client_user_mismatch), zkontrolujte, že klient je typu Desktop app a že se přihlašujete stejným účtem, kterým jste projekt založili.', { tone: 'info' }),
      f);
  };

  if (resume) { lastId = s.pending.clientId; stepConsent(s.pending, { resumed: true }); } else stepClient();
  return m.closed.then(v => { if (changed && v !== true) refresh(); return v; });
}

async function disconnect(s) {
  const shared = s.sharedWith.length ? ` Odvolání u Googlu zruší oprávnění celého projektu, takže znovu připojit bude potřeba i: ${s.sharedWith.map(x => ({ health: 'Google Health', calendar: 'Kalendář Google', mail: 'Gmail' }[x])).join(', ')}.` : '';
  if (!(await ask(`Odpojit ${s.label}?`, `Přístup se u Googlu odvolá a tajné údaje se smažou. Už stažená data v aplikaci zůstanou.${shared}`, { ok: 'Odpojit', danger: true }))) return;
  try {
    const r = await api.del(`/google/${s.service}`);
    if (r.revoked) toast(`${s.label} je odpojený a přístup u Googlu odvolaný.`, 'good');
    else toast('Odpojeno v aplikaci, ale Google se nepodařilo zastihnout. Přístup odvolejte ručně v účtu Google (Zabezpečení → Aplikace třetích stran).', 'warn', { timeout: 15_000 });
    refresh();
  } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
}

function serviceCard(s, data) {
  const [label, tone] = STATES[s.state] ?? STATES.chyba;
  const on = s.state !== 'nepripojeno';
  const [page, pageLabel] = PAGES[s.service];
  // rozpracovaný pokus: hlavní akcí je dokončit ho, nové připojení by ho zahodilo
  const paste = s.pending ? button('Vložit adresu', { kind: 'primary', icon: 'link', onclick: () => connect(s, data, { resume: true }) }) : null;
  const primary = s.state === 'pripojeno' ? null : button(on ? 'Připojit znovu' : 'Připojit', { kind: paste ? 'ghost' : 'primary', icon: 'link', onclick: () => connect(s, data) });
  const granted = s.scopes.filter(x => x.granted).map(x => x.label);
  return card(s.label, { icon: ICONS[s.service], meta: badge(label, tone), actions: [paste, primary].filter(Boolean), id: `google-${s.service}` },
    h('p', s.purpose),
    !on ? h('p.help', 'Po připojení se data budou načítat sama. Bez připojení stránka funguje dál, jen bez těchto údajů.') : null,
    s.state === 'znovu' ? notice('Přístup vypršel nebo byl u Googlu odvolán (třeba po změně hesla účtu). Uložená data zůstávají; po novém připojení se načítání obnoví.', { tone: 'warn' }) : null,
    s.state === 'chyba' && s.lastError ? notice(s.lastError.message, { tone: 'bad' }) : null,
    s.missing.length && on ? notice(`Chybí oprávnění: ${s.missing.join(', ')}. Připojte znovu a na obrazovce souhlasu zaškrtněte všechna.`, { tone: 'warn' }) : null,
    s.expiresAt ? notice(`${s.expiresNote ?? ''} Přístup platí do ${fmt.dateTime(s.expiresAt)}.`, { tone: 'warn', title: 'Omezená platnost.' }) : null,
    s.pending ? h('p.help', `Rozpracované připojení čeká na souhlas u Googlu a vložení adresy do ${fmt.time(s.pending.expiresAt)}.`) : null,
    on ? kv([
      ['Účet', s.account ?? (s.service === 'health' ? 'účet Google Health' : null)],
      ['Připojeno', s.connectedAt ? fmt.dateTime(s.connectedAt) : null],
      ['Oprávnění', granted.length ? granted.join(', ') : null],
      ['Naposledy funkční', s.lastOkAt ? fmt.rel(s.lastOkAt) : null],
    ]) : null,
    h('div.row',
      s.state === 'pripojeno' ? button('Připojit znovu', { icon: 'refresh', onclick: () => connect(s, data) }) : null,
      on ? button('Odpojit', { kind: 'danger', icon: 'x', onclick: () => disconnect(s) }) : null,
      on && routeExists(page) ? button(pageLabel, { kind: 'ghost', href: href(page), iconRight: 'right' }) : null));
}

function guide(data) {
  const L = data.links;
  return card('Průvodce: projekt Google Cloud v osobním režimu', { icon: 'info', id: 'google-pruvodce' },
    h('p', 'Připojení potřebuje vlastní projekt v Google Cloud. Uděláte ho jednou, trvá asi 10 minut. Názvy tlačítek jsou anglicky přesně tak, jak je konzole ukazuje; když je konzole česky, přepněte ji do angličtiny.'),
    notice('Osobní režim (Personal) se volí jen při založení projektu. Existující projekt do něj převést nejde a volba je nevratná. Začněte proto vždy novým projektem přes odkaz v kroku 1.', { tone: 'warn', title: 'Důležité:' }),
    h('h3', 'Než začnete'),
    h('ul.plain',
      h('li', 'Přihlaste se ', h('b', 'tím samým osobním účtem Google'), ', který používáte s náramkem a aplikací Google Health. V osobním režimu jiný účet nepůjde. Firemní účty Google Workspace Google Health nepodporuje.'),
      h('li', 'Zapněte v účtu dvoufázové ověření, Google Cloud ho u osobních účtů vyžaduje (', extLink('požadavek Googlu', L.mfa), ').'),
      h('li', 'V telefonu musí být aplikace Google Health přihlášená a spárovaná s náramkem.'),
      h('li', 'Pro Gmail a Kalendář platební karta potřeba není.')),
    notice('Doporučujeme dva projekty: „zdraví a kalendář“ a zvlášť „pošta“. Odpojení jednoho připojení u Googlu zruší oprávnění celého projektu a změna hesla účtu ruší přístup k poště; oddělené projekty se tak navzájem neodpojí.', { tone: 'info' }),
    h('h3', 'Krok za krokem (opakujte pro každý projekt)'),
    h('ol.steps',
      h('li', 'Otevřete ', extLink('Google Auth Platform – Personal', L.personal), '.'),
      h('li', h('b', 'Select Project'), ' → ', h('b', 'Create a new project'), '. Název třeba ', h('code', 'moje-zdravi'), ', podruhé ', h('code', 'moje-posta'), '. Nepoužívejte slova Google, Gmail ani Fitbit.'),
      h('li', h('b', 'Name'), ' klienta: ', h('code', 'Moje'), '. ', h('b', 'Application type'), ': ', h('b', 'Desktop app'), '.'),
      h('li', h('b', 'Use this client for an AI-powered agent'), ' nechte nezaškrtnuté, pokud data z projektu nebude číst AI. Později to nejde změnit. U projektu pošta si nejdřív přečtěte upozornění „Pošta a AI počítač“ pod postupem.'),
      h('li', 'Zaškrtněte ', h('b', 'I agree to the Google API Services: User Data Policy'), ' → ', h('b', 'Continue'), '. Vytvoření trvá až minutu.'),
      h('li', 'V okně ', h('b', 'OAuth client created'), ' klepněte na ', h('b', 'Download JSON'), '. Tajný klíč se už znovu nezobrazí. Soubor nikomu neposílejte.'),
      h('li', 'Nahoře zkontrolujte, že je vybraný správný projekt, a zapněte rozhraní: ', h('b', '☰ Menu → APIs & Services → Library'), ', vyhledejte a u každého klepněte na ', h('b', 'Enable'), ':',
        h('ul.plain',
          h('li', 'projekt zdraví a kalendář: ', extLink('Google Health API', L.healthApi), ' a ', extLink('Google Calendar API', L.calendarApi)),
          h('li', 'projekt pošta: ', extLink('Gmail API', L.gmailApi)))),
      h('li', 'Tady u služby klepněte na ', h('b', 'Připojit'), ', nahrajte stažený soubor JSON a klepněte na ', h('b', 'Pokračovat k souhlasu'), '.'),
      h('li', 'Vyberte účet, ', h('b', 'zaškrtněte všechna nabídnutá oprávnění'), ' a potvrďte.'),
      h('li', `Prohlížeč ukáže, že stránku nelze otevřít. To je v pořádku. Zkopírujte celou adresu z řádku nahoře (začíná ${data.redirectUri}) a vložte ji do aplikace.`),
      h('li', 'Soubor JSON smažte ze Stažených souborů.')),
    notice('Když je v aplikaci připojený AI počítač, stránka Pošta mu dává každou novou zprávu k roztřídění a k návrhu odpovědí, takže poštu z Gmailu pak čte AI. Google od 1. 2. 2027 požaduje, aby AI četla data z Gmailu jen přes Google MCP (nebo nástroj gwscli); k Google MCP patří klient se zaškrtnutou volbou Use this client for an AI-powered agent. Aplikace Moje Google MCP nepoužívá, Gmail čte přes Gmail API, takže jí zaškrtnutí nic nepřinese; nechte volbu nezaškrtnutou i u projektu pošta. Chcete-li AI počítač používat, Gmail přes Google nepřipojujte, nebo AI počítač při připojeném Gmailu pozastavte.', { tone: 'warn', title: 'Pošta a AI počítač:' }),
    h('p.help', 'Obrazovku souhlasu, oprávnění ani testovací uživatele v osobním režimu nastavovat nemusíte. Kontrola: ', h('b', 'Google Auth Platform → Audience'), ' má ukazovat typ ', h('b', 'Personal'), '. Kdyby Google hlásil nepovolené oprávnění, doplňte ho v ', h('b', 'Data Access → Add or remove scopes → Update → Save'), '. Více o osobním režimu: ', extLink('nápověda Googlu', L.personalHelp), '.'),
    h('h3', 'Když se objeví datum konce platnosti'),
    h('p', 'Projekt není v osobním režimu (nejspíš je ve stavu Testing, kde přístup platí jen 7 dní). Založte nový projekt přes odkaz v kroku 1 a připojte znovu. Ručně odvolat přístup jde i v účtu Google: ', extLink('Aplikace s přístupem k účtu', L.permissions), '.'));
}

async function render(root, { signal }) {
  const data = await api.get('/google', { signal });
  const any = data.services.some(s => s.state !== 'nepripojeno');
  mount(root,
    notice('Data z Googlu aplikace jen čte. Žádá jen oprávnění ke čtení, nikdy nic, co umí odesílat poštu nebo měnit kalendář, a sama nic neodesílá. Tajné údaje jsou uložené šifrovaně a do prohlížeče se nevracejí.', { tone: 'info', icon: 'shield' }),
    !any ? h('p.help', 'Zatím není připojeno nic. Všechny stránky fungují i bez Googlu; připojení přidá data z náramku, události z kalendáře a poštu z Gmailu.') : null,
    h('div.grid.auto', { style: { '--min': '20rem' } }, data.services.map(s => serviceCard(s, data))),
    guide(data),
    card('Co aplikace s připojením dělá', { icon: 'lock' },
      list([
        'Google Health: každých 30 minut zkontroluje, zda se náramek synchronizoval, a stáhne posledních pár dní; jednou denně týden zpět.',
        'Kalendář a Gmail čtou stránky Kalendář a Pošta, pokud jsou v aplikaci zapnuté.',
        'Přístupový token je jen v paměti serveru; obnovovací token a tajný klíč klienta jsou šifrované v trezoru.',
        'Když Google přístup zruší, aplikace přestane zkoušet a na stránce Dnes ukáže „Znovu připojit Google“.',
      ], t => h('span', t), { divided: false })));
}

registerSettings({ module: 'google', id: 'google', label: 'Google', icon: 'link', description: 'Google Health, Kalendář a Gmail, jen ke čtení', render });
