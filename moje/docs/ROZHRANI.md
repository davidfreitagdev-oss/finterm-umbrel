# Moje – rozhraní pro autory stránek

Doplňuje [SPEC.md](SPEC.md) kap. 11 a [MODULY.md](MODULY.md) kap. 13. Popisuje vše, co exportuje `finterm-terminal/hooks/moje/public/js/core/*` a `js/pages/{nastaveni,dnes}.js`. Kdo podle tohoto textu staví stránku, nemusí číst kód jádra.

Živou ukázku všech prvků s vymyšlenými daty otevřete na `…:8421/?ukazka=1#/ukazka` (po odemčení). Bez `?ukazka=1` v adrese se ukázka ani odkaz na ni v Nastavení → O aplikaci neukazují.

## 1. Pravidla

- Prohlížečové ES moduly, žádné npm, žádný build, žádná cizí adresa, žádný cizí kód.
- **Zakázané:** `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, atribut `style` (i `el.style.x = …` a `cssText`), vložené skripty. Vše přes `h()`; proměnné CSS přes `h(…, {style: {'--w': '40%'}})`, který volá `style.setProperty`. Hlídá `test/ui-pravidla.test.js`. Jak dát stránce vlastní vzhled, říká kap. 1.1.
- Síť jen přes `api` (`fetch` a `XMLHttpRequest` smí jen `api.js` a `lock.js`). Adresy `blob:` jen přes `api.blobUrl` / `api.objectUrl` – zamčení je uvolní. Nic do `localStorage`, `indexedDB` ani cookies; jedinou výjimkou je propustka v `js/core/vstup.js` (kap. 5.1). Hlídá `test/ui-pravidla.test.js`.
- Texty česky, vykání, věcně. Chybějící hodnota je `null` a v rozhraní „bez dat“, nikdy 0.
- Cizí text (předmět e-mailu, název přílohy) vkládejte jen přes `h()`: ten z textu i z atributů odstraní řídicí znaky směru psaní (U+202A–202E, U+2066–2069), takže název „fdp.exe“ se znakem U+202E na začátku se nezobrazí jako „exe.pdf“. Při přímém `el.textContent = …` použijte `plainText()` z `dom.js`.
- Do `announce()` ani jiné živé oblasti nikdy nepište tajné údaje (heslo, klíč): text zůstává v DOM. Zamčení živou oblast vyprázdní.
- Dotykové cíle ≥ 40 px na telefonu i na dotykovém tabletu (`(pointer: coarse)`): prvky jádra to splňují samy. Vlastní klikací prvek dostane v CSS `min-height: var(--hit)` (a u ikony i `min-width`); proměnná je mimo dotyková zařízení `auto`.
- Barva nese význam: modrá = ovládání a výběr, zelená/jantarová/červená = stav (vždy i s textem), fialová = návrh AI. Na kartě nejvýš jedna hlavní akce (`kind:'primary'`).
- Aplikace běží i na `http://` (Tailscale) bez zabezpečeného kontextu: není `crypto.subtle`, `navigator.clipboard`, `mediaDevices`, service worker. `crypto.getRandomValues` funguje; kopírování řeší `copyText`, fotoaparát `fileDrop` (pole `capture`).
- CSP: `connect-src 'self'` (žádný `fetch` na `blob:`), `img-src 'self' blob: data:`, `media-src blob:`, `frame-src` ani `object-src` nejsou povolené, takže PDF zatím nejde zobrazit uvnitř stránky: nabídněte stažení (`api.download('/blobs/<id>')`), náhled dělejte jen u obrázků (`api.blobUrl` do `<img>`).

### 1.1 Vlastní vzhled stránky (schválený způsob)

1. Nejdřív prvky jádra (kap. 6: `card()`, `row()`, `list()`, `kv()`, `statRow()`, `collapse()` …) a pomocné třídy (`grid g2│g3│auto`, `col`, `row`, `toolbar`, `muted`, třídy kalendáře `cal-*`).
2. Když nestačí: **třídy v `app.css`** ve vlastní sekci stránky s předponou podle stránky (`.kal-…`, `.vyd-…`). Sekci píše správce jádra rozhraní na požádání (autor stránky pošle, co potřebuje: rozvržení, stavy, chování na 360 px). Třídy dostanou dotykové cíle (`min-height: var(--hit)`), pravidla pro telefon patří do bloku `@media (max-width: 760px)`.
3. **Proměnná CSS přes `style`** jen pro hodnotu, která vychází z dat a v CSS ji předem znát nejde: šířka pruhu v procentech, výška sloupce, pozice. `h('span.bar', {style: {'--w': `${pct}%`}})` + v CSS `.bar { width: var(--w) }`. Barva z dat jen z omezené sady tříd (např. `calClass()`), nikdy libovolná hodnota.
4. **Nepoužívat** objekt `style` s běžnými vlastnostmi (`display`, `grid-template-columns`, `color`, `border`…), ani když to `style.setProperty` technicky dovolí: rozvržení pak nejde upravit pro telefon, tisk, vysoký kontrast ani omezený pohyb. Hlídá to `h()` za běhu (jiný klíč než `--…` vyhodí `TypeError`) a `test/ui-pravidla.test.js` v `js/pages` i `js/core`: hodnota `style` musí být přímo literál objektu s klíči `'--…'`, takže neprojde proměnná (`style: S.grid`), volání (`style: cellStyle()`), rozbalení (`{...S.cell}`) ani zkrácený zápis `{ style }`; Kalendář už používá třídy `cal-*` z kap. 6. Ukázku tříd kalendáře a `collapse()` má `#/ukazka/prvky`.

## 2. Nová stránka krok za krokem

1. Soubor `finterm-terminal/hooks/moje/public/js/pages/<id>.js`, který při načtení zavolá `registerPage()`.
2. Řádek `import './<id>.js';` do `js/pages/index.js` (pořadí řádků = pořadí ve skupině navigace).
3. `node moje/tools/files-json.mjs` (server vydá jen soubory ze seznamu `public/files.json`).
4. `node --test moje/test/ui-pravidla.test.js moje/test/files-json.test.js`.

```js
// js/pages/ukoly.js
import { h, mount } from '../core/dom.js';
import { fmt } from '../core/fmt.js';
import { api } from '../core/api.js';
import { card, table, button, empty, modal, form, toast } from '../core/ui.js';
import { registerPage, href, refresh } from '../core/router.js';

registerPage({
  id: 'ukoly', label: 'Úkoly', icon: 'ukoly', group: 'den', comp: 'ops',
  subs: [{ id: 'ukoly', label: 'Úkoly' }, { id: 'terminy', label: 'Termíny' }, { id: 'poznamky', label: 'Poznámky' }],
  badge: async () => (await api.get('/ukoly/pocet', { background: true })).open,
  async render(root, { sub, params, signal, header }) {
    const items = await api.get('/tasks', { signal });
    const edit = task => { /* modal() s form(), po uložení refresh() – viz kap. 6 */ };
    header.actions(button('Nový úkol', { kind: 'primary', icon: 'plus', onclick: () => edit() }));
    mount(root, card('Otevřené', {}, table(
      [{ key: 'title', label: 'Úkol', primary: true }, { key: 'due', label: 'Termín', render: r => fmt.date(r.due), value: r => r.due }],
      items, { href: r => href('ukoly', sub, r.id), empty: empty('Žádné úkoly', 'Přidejte první úkol.', { label: 'Nový úkol', onclick: () => edit() }) })));
  },
});
```

## 3. Stránka a směrování – `js/core/router.js`

Adresa: `#/<stránka>/<podstránka>/<id>/<další>?dotaz`. Prázdná adresa vede na `#/dnes`.

### `registerPage(def)`
| Pole | Typ | Význam |
|---|---|---|
| `id` | `/^[a-z][a-z0-9-]{0,40}$/` | první úsek adresy, jedinečný |
| `label` | text | název v navigaci a nadpis stránky |
| `title` | text, volitelné | jiný nadpis než `label` |
| `icon` | jméno z `icons.js` | ikona v navigaci |
| `group` | `'prehled'│'den'│'zdravi'│'domacnost'│'nastaveni'` | skupina boční navigace (výchozí `prehled`) |
| `comp` | `'ops'│'private'` | jen informace, kterou část trezoru stránka čte |
| `render(root, ctx)` | funkce, smí být `async` | vykreslí obsah do `root` (pod nadpisem a záložkami) |
| `subs` | `[{id, label, count?, render?, hidden?}]` nebo funkce vracející takové pole | podtržené záložky pod nadpisem; bez podstránky v adrese platí první viditelná; `render` u podstránky má přednost před `render` stránky; `hidden:true` = platná adresa bez záložky (titulek okna a oznámení pro čtečku nesou její název, žádná záložka není aktivní; např. část Nastavení, jejíž modul chybí) |
| `badge` | `() => číslo│null│Promise` | číslo v navigaci; volá se po odemčení a každou minutu – uvnitř používejte `api.get(…, {background:true})` |
| `hidden` | bool | stránka bez položky v navigaci (jen přes odkaz) |
| `wide` | bool | obsah bez omezení šířky (široké tabulky) |
| `module` | text│`null` | jméno serverového modulu, bez kterého stránka nemá data; výchozí = `id` stránky (stránky `dnes`, `nastaveni`, `ukazka` mají `null`). Stránka bez serverového modulu (jen z jádra) uvede `module: null`. |

`ctx` předaný do `render`:
- `sub` – id podstránky (vždy vyplněné, je-li `subs`),
- `params` – `{id: 3. úsek│null, rest: [úseky od 3.], query: URLSearchParams}`,
- `signal` – `AbortSignal`, zruší se při odchodu ze stránky i při zamčení; předávejte ho do `api` a časovačů,
- `header` – `{title(text), sub(text│null), actions(...prvky)}` mění nadpis, podtitul a akce v hlavičce (`title` mění jen viditelný nadpis `h1`; titulek karty `document.title` skládá router jen z popisku stránky a podstránky, protože ho prohlížeč ukládá do trvalé a synchronizované historie – data záznamů, předměty ani dotazy do něj nepatří; ze stejného důvodu nepatří hledaný text ani jiná data do adresy `#/…?…`, viz Zeptat se: `#/zeptat/hledat?h=<klíč do paměti stránky>`),
- `page` – registrovaná definice.

Serverové moduly: po odemčení si kostra jednou načte `GET /api/moduly` → `{modules: [{name, ok}]}` a směrování i čísla v navigaci na seznam počkají (nejvýš 5 s). Když modul stránky na serveru **chybí** nebo se **nespustil** (`ok: false`), `badge` se nevolá, `render` se nespustí (žádný dotaz na server, žádná 404 v konzoli) a místo obsahu je srozumitelný stav „Část Pošta na serveru chybí / se na serveru nespustila“ s odkazem na Dnes (`.page-unavailable`). Starší server bez trasy (404) nebo chyba = seznam neznámý, vše se bere jako zavedené. Když odpověď trvá déle než 150 ms, ukáže se zatím nadpis stránky z adresy a „Načítám…“ (`section.page[aria-busy=true]`), ne prázdná plocha.

Chování: dokud `render` neskončí, ukáže se po 150 ms „Načítám…“. Vyhozená chyba se ukáže jako hláška s „Zkusit znovu“ (chyby zrušení a zamčení se neukazují). Po přechodu dostane fokus nadpis a čtečka oznámí název. Je-li na stránce rozepsaný formulář (`form()` s `dirty`) nebo `review()` s rozhodnutím, přechod se nejdřív zeptá. Přechod zavře otevřená okna kromě oken s `persist:true`.

Časovače a odběry vázané na stránku rušte signálem, i když `render` skončí až po odchodu (po `await` zkontrolujte `signal.aborted`, než něco založíte):
```js
await load();
if (signal.aborted) return;
const t = setInterval(load, 60_000);
signal.addEventListener('abort', () => clearInterval(t), { once: true });
const off = onWorker(draw); signal.addEventListener('abort', off, { once: true });
```

```js
registerPage({ id: 'majetek', label: 'Majetek', icon: 'majetek', group: 'domacnost', render: async (root, { signal }) => mount(root, card('Věci', {}, '…')) });
```

### Další funkce
| Funkce | Popis | Příklad |
|---|---|---|
| `registerQuick({id, label, icon, run()│href, order, module})` | rychlá akce v kartě „Rychle zapsat“ na Dnes; ukáže se jen s funkčním cílem (modul `module` musí být zavedený a stránka z `href` také); akce s `run()` volá server sama, proto u ní uveďte `module` (Úkoly: `ukoly`, Poznámka: `poznamky`) | `registerQuick({id:'denik', label:'Zapsat do deníku', icon:'note', href:'#/zdravi/denik/novy'})` |
| `href(...části, dotaz?)` | sestaví adresu, části zakóduje; poslední argument smí být objekt s dotazem | `href('zdravi', 'leky', id, {od: '2026-01-01'})` → `'#/zdravi/leky/<id>?od=2026-01-01'` |
| `go(cesta, {replace})` | přejde na adresu (`'#/ukoly'` i `'ukoly/terminy'`); stejná adresa = `refresh()` | `go(href('dokumenty', 'vse', doc.id))` |
| `refresh()` | znovu vykreslí aktuální stránku (stejné jako událost `moje:refresh` na `window`) | po uložení: `refresh()` |
| `parse(hash?)` | rozloží adresu → `{id, sub, rest, query}` (sub je tak, jak je v adrese) | `parse().query.get('q')` |
| `currentRoute()` | `{id, sub, rest, query, page}│null` | `currentRoute()?.id === 'posta'` |
| `getPage(id)` | registrovaná stránka nebo `undefined` (zjistí, zda modul existuje) | `if (getPage('posta')) …` |
| `routeExists(id, sub?)` | existuje stránka a případně její podstránka? Pro odkazy na části jiných modulů | `routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', {href: '#/nastaveni/ai'}) : null` |
| `pageAvailable(id│stránka)` | je stránka zaregistrovaná **a** její serverový modul zavedený? Pro odkazy, které nemají smysl, když modul chybí | `pageAvailable('posta') ? pageLink('posta') : null` |
| `moduleState(jméno)` | `'ok'` (zavedený, seznam neznámý, nebo `null`), `'missing'`, `'failed'` | `moduleState('ai') === 'ok'` |
| `setModules(seznam│slib)`, `modulesLoaded()` | jen pro kostru: seznam z `/api/moduly` a slib, kdy je známý | – |
| `allPages()`, `quickActions()` | seřazené seznamy | – |
| `onChange(fn)` | `fn({type:'pages'│'route', route})`; vrací funkci pro odhlášení | jen pro jádro |
| `pageLink(id, text?)` | odkaz s ikonou na registrovanou stránku | `pageLink('nastaveni', 'Otevřít nastavení')` |
| `GROUPS` | `[{id, label}]` skupin navigace | – |
| `start(el)`, `stop()` | spuštění a zastavení (volá kostra po odemčení a zamčení) | jen pro jádro |

## 4. Nastavení – `js/pages/nastaveni.js`

### `registerSettings({id, label, render(root, ctx), description, icon, module})`
Přidá část do Nastavení (`#/nastaveni/<id>`). `module` = serverový modul, bez kterého část nemá smysl (`posta`, `kalendar`, `google`, `ai`, `domacnost`); když chybí nebo se nespustil (`moduleState()`), část se v záložkách ani v rozcestníku neukáže a na server se neptá, přímý odkaz ukáže vysvětlení s cestou zpět. Výchozí `null` = část jádra (ukáže se vždy). Část jádra, která sahá i na modul (Upozornění → Přehledy), se před dotazem zeptá `moduleState('prehledy')`. Na počítači je to záložka, na telefonu položka rozcestníku s `description` a nadpis s cestou zpět. Pořadí: `zabezpeceni, google, posta, kalendare, ai, upozorneni, domacnost, zalohy, o-aplikaci`, neznámá id za nimi. `ctx` je stejný jako u stránky. Stejné id podruhé = platí poslední (s varováním v konzoli). Hotové části: `zabezpeceni`, `zalohy`, `o-aplikaci`.

**Nastavení → Koš** (`nastaveni-kos.js`) ukazuje smazané záznamy modulů, které vlastní koš nemají (seznam `SOURCES`: cesta kolekce s `GET ?smazane=1`, `POST /:id/obnovit` a `DELETE /:id/natrvalo`). Nová kolekce s košem sem patří, nebo má vlastní koš jako Dokumenty, Datová schránka a Majetek; dotaz před smazáním vždy řekne, kde záznam najdete.

```js
// js/pages/nastaveni-ai.js (+ řádek do index.js)
import { registerSettings } from './nastaveni.js';
registerSettings({ id: 'ai', module: 'ai', label: 'AI počítač', icon: 'cpu', description: 'Spárování, fronta a modely', async render(root, { signal }) { /* … */ } });
```
`settingsSections()` vrátí seřazené části se zavedeným modulem.

Nastavení čtěte `api.get('/nastaveni')`, ukládejte `api.put('/nastaveni', {oddil: {…}})` (jen měněný oddíl). Tajné údaje přijdou jako `{set:true│false}`; když je posíláte zpět beze změny, pošlete stejný objekt `{set:true}`. Změna, která zeslabuje ochranu, vrátí 403 SUDO – `api` se sám zeptá na heslo a uložení zopakuje.

## 5. Spojení se serverem – `js/core/api.js`

Cesta se píše bez `/api`: `api.get('/tasks')` volá `/api/tasks`.

| Funkce | Vrací | Poznámka |
|---|---|---|
| `api.get(cesta, opts)` | `Promise<JSON│null>` | |
| `api.post(cesta, tělo = {}, opts)` | | tělo jako JSON |
| `api.put(cesta, tělo, opts)`, `api.patch(…)` | | u `ctx.crud` patří do těla `rev` |
| `api.del(cesta, opts)` | | |
| `api.upload(file, {comp:'private'│'ops', onProgress(p, poslano, celkem), signal, name, path:'/blobs'})` | `{blobId, name, size, mime, sha256}` (u vlastní `path` odpověď té trasy) | 40 MB; prázdný a větší soubor odmítne hned. `path` = jiná trasa modulu, která přijímá syrový soubor (`POST`, tělo `application/octet-stream`, název v hlavičce `X-File-Name`, `?comp=` v adrese), např. `api.upload(file, {comp:'private', path:'/vydaje/import'})`; průběh, zamčení, 403 SUDO i přesměrování z brány Umbrelu se chovají stejně |
| `api.blobUrl(blobId, {signal})` | `Promise<'blob:…'>` | pro `<img>`, `<audio>`; při zamčení se adresa zruší |
| `api.download(cesta, {name, signal, onProgress(p│null, staženo, celkem│null), query})` | `{size, name}` | stáhne odpověď a nabídne uložení (zálohy, exporty); název ze serveru, pokud ho nezadáte |
| `api.fetchBlob(cesta, {signal, onProgress, query})` | `{blob, name}` | obsah souboru bez uložení (např. text CSV) |
| `api.objectUrl(blob)`, `api.revoke(url)`, `api.save(blob, name)` | | jediná povolená cesta k `URL.createObjectURL` |

`opts`: `{signal, query: {klíč: hodnota│pole}, background: true` (požadavek neprodlužuje automatické zamčení – pro obnovování na pozadí, čísla v navigaci), `timeout: ms` (výchozí 30 000, 0 = bez limitu), `sudo: false` (403 SUDO se nebude ptát), `auth: false` (bez tokenu)`}`.

Chování podle odpovědi:
- 401 nebo 423 → stránka se zamkne, slib skončí chybou s `code:'LOCKED'`.
- 403 `{code:'SUDO'}` → okno „Potvrďte heslem“ a jedno zopakování; zrušení = chyba `code:'CANCELLED'`.
- 409 → `ConflictError`.
- 421 → vysvětlení „Otevřete Moji stránku přes Tailscale“ (`showHost()`); statické soubory server na cizí adrese vydá, takže se obrazovka načte se styly. Bez propustky přijde 421 jen na výměnu lístku (`/vstup`): `start()` pak skončí, lístek si nechá pro „Zkusit znovu“ a na `/stav` se neptá, protože 403 `VSTUP` by vysvětlení přepsalo.
- 403 `{code:'VSTUP'}` → chybí propustka nebo vypršela (kap. 5.1). Stránka nic neřeší: jádro ukáže návod a slib skončí chybou s `code:'VSTUP'`. Když mezitím propustku obnovila jiná karta, požadavek se s novou jednou zopakuje.
- 403 `{code:'SOURCE'}` → server odmítl zdroj požadavku; běžný uživatel ho nevidí.
- Cesta s úsekem `.` nebo `..` (i `%2e`) → `TypeError` ještě před odesláním: prohlížeč by cestu znormalizoval a token by odešel na jinou trasu. Id z adresy proto vždy přes `encodeURIComponent`.
- přesměrování (přihlašovací stránka cizí proxy před Moje; samotné Moje za bránou Umbrelu neběží) → `code:'REAUTH'` se zprávou „Před Moje je další přihlášení (například vlastní proxy)…“ a jedno oznámení s tlačítkem „Obnovit stránku“; při startu vlastní obrazovka. Nikdy se nehlásí jako výpadek spojení.
- jiná chyba → `ApiError {message (česky ze serveru), status, code, field, retryIn, data}`; bez spojení `code:'OFFLINE'`, vypršení `code:'TIMEOUT'`.
- `isQuiet(e)` = zrušení, zamčení nebo odmítnuté potvrzení – takové chyby uživateli neukazujte.
- Jen pro jádro: `probe()` (zjistí, proč požadavek nedošel: `'redirect'`, `'vstup'` nebo `null`), `currentToken()` (token ze `sessionStorage`, a když ho prohlížeč zakáže, z paměti stránky – jediná správná cesta k tokenu), `configure(hooks)`, `endSession()`, `REAUTH_TEXT`, `TOKEN_KEY` (klíč v `sessionStorage`; používají ho testy přes `login()`).

```js
try { await api.put(`/tasks/${t.id}`, { ...v, rev: t.rev }); toast('Uloženo', 'good'); }
catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
```

### 5.1 Vstup přes FinTerm – `js/core/vstup.js` (jen pro jádro)

Moje se otevírá z FinTermu. Přepínač **Moje** si ve FinTermu vyžádá lístek (`POST /api/moje/vstup`, platí minutu a jen jednou) a přejde na `http://<host>:<port>/#vstup=<lístek>`. Moje ho vymění za propustku (`POST /api/vstup` → `{propustka, do}`), která na tomto zařízení platí 30 dní a posílá se v hlavičce `X-Moje-Vstup` u každého volání `/api/*`. Heslo trezoru propustka nenahrazuje.

- `vstup.js` se načítá v `index.html` jako první skript: lístek odstraní z adresy i z historie karty (`history.replaceState`) dřív, než se spustí cokoli dalšího. Cestu `#/stranka`, ze které uživatel do FinTermu odešel, si karta pamatuje v `sessionStorage` (bez části za `?`) a po návratu ji obnoví.
- Propustka je v `localStorage` pod `PASS_KEY` (`moje.vstup`); když ho prohlížeč zakáže, jen v paměti stránky do jejího obnovení. Novou propustku z jiné karty převezme událost `storage`.
- `passHeaders()` – hlavička pro `fetch` i `XMLHttpRequest`. Nese ji každé volání v `api.js` i `lock.js` (včetně nahrávání, obnovy zálohy a zamčení s `keepalive`); nové volání mimo `api` ji musí poslat také, hlídá to `test/ui-pravidla.test.js`.
- `fintermUrl(hash)` – `http://<stejný host>:8420/<hash>`, vždy `http`, IPv6 v hranatých závorkách.
- Bez propustky se místo odemčení ukáže obrazovka „Otevřete Moje přes FinTerm“ s jedním tlačítkem. Nic se nepřesměruje samo.
- Když propustka vyprší uprostřed práce, stránka zůstane na místě a přes ni se ukáže okno „Obnovte vstup přes FinTerm“ s odkazem do nové karty a „Zkusit znovu“. Rozepsaný text se neztratí. Okno zmizí samo, jakmile vstup obnoví jiná karta (událost `storage`), a zkusí to znovu při každém návratu do karty: kartu na pozadí prohlížeč brzdí nebo uspí. Zavřené okno znovu otevře až další požadavek, který nejde na pozadí.
- Lístek ani propustku nikdy nevypisujte do konzole, oznámení ani textu chyby.

## 6. Prvky – `js/core/ui.js`

Vše se importuje z `../core/ui.js` (grafy a `review` také; `h, svg, mount, clear, icon, uid` jsou tu znovu vystavené). Každá funkce vrací prvek DOM; text z dat se vkládá jen jako text.

### Tlačítka a štítky
- **`button(label, {kind, icon, iconRight, size, onclick, busy, disabled, title, href, type, id, dataset})`** – `kind`: `'primary'│'plain'` (výchozí)`│'danger'`(jen nevratné akce)`│'ghost'│'link'`; `size:'sm'`; s `href` je to odkaz. Když `onclick` vrátí slib, tlačítko je do konce „pracuji“ a chyba se ukáže jako oznámení. Prvek má `.setBusy(bool)`.
  `button('Uložit', {kind:'primary', icon:'check', onclick: async () => api.post('/tasks', v)})`
- **`iconButton(ikona, popis, opts)`** – jen ikona; `popis` je pro čtečky a bublinu. `iconButton('edit', 'Upravit lék', {onclick})`
- **`badge(text, tone)`** – `tone`: `neutral│info│good│warn│bad│ai`. `badge('Mimo mez', 'warn')`
- **`aiBadge(text = 'návrh AI')`** – u všeho, co navrhla AI a uživatel nepotvrdil.
- **`menu(položky, {label, icon:'more', text, kind:'ghost', align:'end'│'start'})`** – tlačítko s nabídkou; položka `{label, icon, onclick, href, danger, disabled}`, `null` = oddělovač. Šipky, Esc, Tab.
  `menu([{label:'Upravit', icon:'edit', onclick: edit}, null, {label:'Smazat', icon:'trash', danger:true, onclick: del}])`
- **`copyButton(text│() => text, {label:'Kopírovat', done:'Zkopírováno', kind, size})`** – když prohlížeč kopírování nedovolí, ukáže text označený k ručnímu zkopírování.
- **`extLink(text, url)`** – odkaz na cizí web do nové karty (`noopener noreferrer`). Odkaz z cizích dat (e-mail, dokument) vykreslete jen takto, nikdy jako HTML; `h()` adresy `javascript:` a podobné sám zneškodní. Dlouhá adresa bez mezer se zalomí kdekoli (i v `row()` s `end` na 360 px).

### Rozvržení a obsah
- **`card(titulek, {icon, meta, actions:[prvky], id, tone, footer, headingLevel:2, flush}, ...obsah)`** – karta; `meta` = šedý text u nadpisu; `flush` = obsah bez okraje (tabulka přes celou šířku); `titulek` smí být `null`.
  `card('Léky', {icon:'pill', meta:'3 aktivní', actions:[button('Přidat lék', {kind:'primary', icon:'plus', onclick: add})]}, table(…))`
- **`stat(popisek, hodnota, podtext, {tone, unit, spark})`** – číslo; `hodnota` číslo (formátuje se), text, nebo `null` → „bez dat“. **`statRow(...stats)`** – mřížka (na telefonu po dvou).
  `statRow(stat('Klidový tep', 58, 'medián 60', {unit:'tepů/min', spark: spark(body)}), stat('Kroky', null, 'zařízení se neozvalo'))`
- **`kv(dvojice│objekt, {cols:2})`** – seznam údajů; `null` → „bez dat“. `kv([['Lékař', d.doctor], ['Datum', fmt.date(d.date)]])`
- **`notice(text, {tone:'info'│'good'│'warn'│'bad'│'ai', title, action, icon})`** – upozornění v obsahu (`bad` má `role=alert`). `notice('Přehled vašich záznamů, ne lékařské hodnocení.')`
- **`empty(titulek, text, akce)`** – prázdný stav; `akce` = prvek nebo `{label, onclick│href, icon}` (vykreslí hlavní tlačítko). Vždy řekněte, co tu bude a jaký je první krok.
- **`list(položky, (it, i) => prvek, {empty, divided:true, label})`** – `<ul>`; prázdný seznam ukáže `empty` (text nebo prvek).
- **`row({title, sub, meta, end, href, onclick, icon, tone})`** – řádek seznamu (nadpis, podtitul, údaj vpravo); s `href`/`onclick` je celý klikací; `end` = prvek vpravo mimo odkaz (tlačítko). Nadpis a podtitul se zalomí i uprostřed dlouhého slova, `end` zůstane vždy vidět.
  `list(bills, b => row({title: b.vendor, sub: `splatnost ${fmt.rel(b.due)}`, meta: fmt.money(b.amount, b.currency), href: href('vydaje', 'ucty', b.id), icon: 'receipt'}))`
- **`loading(text)`**, **`errorBox(chyba, {retry, title})`**, **`progress(0–1│null, {label})`** (vrací prvek s `.set(v)`; `null` = neurčitý).
- **`deferred(async signal => obsah, {signal, label})`** – místo, které se samo načte a nahradí výsledkem, při chybě ukáže „Zkusit znovu“. Pro samostatně načítané karty.
  `card('Poslední nálezy', {}, deferred(async s => list(await api.get('/zdravi/nalezy', {signal: s}), …), {signal}))`
- **`searchField({placeholder, onInput(text), delay:150, label})`** – pole pro filtrování na stránce.
- **`sr(text)`** – text jen pro čtečky. **`announce(text)`** – zdvořilé oznámení čtečce (nikdy tajné údaje). `clearLive()` – jen pro jádro (zamčení).
- **`errorText(e)`** – text chyby pro uživatele (`ApiError` → zpráva serveru, jinak obecná věta).
- **`collapse(popisek, obsah, {open, onToggle(otevřeno), id})`** – sbalitelný blok (`<details class="collapse">`): shrnutí s šipkou, dotykový cíl aspoň 40 px (`--hit`), obsah v `.collapse-b`. Pro „Podrobnosti“, „Jak to funguje“, starší záznamy. Stejně vypadá i „Zobrazit data jako tabulku“ u grafů. Vlastní `<details>` nepište; kdyby přece, každé `summary` má na dotykovém zařízení `min-height: var(--hit)`.
  `collapse('Jak se počítá obvyklé rozpětí', h('p', 'Medián posledních 30 dní ± …'))`

Pomocné třídy CSS: `grid g2│g3│auto` (`auto` s proměnnou `--min`), `col`, `row` (vodorovně se zalomením), `toolbar` (řada filtrů nad tabulkou), `muted`, `mono`, `help` (šedá nápověda), `ul.plain` (odrážky), `ol.steps` (číslovaný postup), `sheets` (náhledy papíru vedle sebe), `sub-line` (další řádek podtitulu pod sebou, `.is-bad` červeně), `doc-img` (náhled obrázku dokumentu přes celou šířku), `dot is-cal` + `calClass(tón)` (barevná tečka kalendáře). Dlouhé slovo bez mezer (adresa, číslo smlouvy) v `row()`, odkazu `extLink()` a nadpisu zalomí CSS jádra (`overflow-wrap: anywhere`): prvky `<wbr>` ani vlastní dělení textu nepište. Odstupy mezi kartami na stránce dělá jádro.

### Kalendář – třídy v `app.css`
Mřížka měsíce, týden a barvy bez objektu `style` (kap. 1.1):
| Třída | Prvek |
|---|---|
| `cal-title` | nadpis období v liště (`h2`, zabere zbytek řádku) |
| `cal-grid` | mřížka měsíce: 7 sloupců na každé šířce, mezera 3 px; prvních 7 dětí `div.cal-wd` (Po…Ne, `aria-hidden`) |
| `cal-cell` | den (`button`): sloupec, rámeček, výška 6,2 rem (na telefonu 44 px); `.is-out` = den mimo měsíc; vybraný `aria-pressed="true"` (nebo `.is-sel`) = rámeček `--accent2` |
| `cal-num` (`.is-today`) | číslo dne; dnešek modré kolečko |
| `cal-label` (`.is-done`, `.is-more`) | jednořádkový štítek položky s výpustkou; hotové přeškrtnuté; „+ 2 další“ šedě |
| `cal-dots` + `cal-dot` | tečky položek (na telefonu místo štítků); `cal-dot` i samostatně před časem |
| `cal-week` | týden: 7 sloupců na počítači, do 760 px dny pod sebou |
| `cal-day`, `cal-day-h`, `cal-stack` | den týdne (`section`), jeho nadpis (`h3`) a sloupec položek |
| `cal-item`, `cal-item-w`, `cal-item-t` | položka týdne (`a`/`button`, dotykový cíl `--hit`) s barevným pruhem vlevo; řádek s časem; název |
| `cal-none` | „Nic“ v prázdném dni |

**Barva** kalendáře nebo vrstvy jen ze sady `CAL_TONES` = `c1…c6` (kategorie grafů), `amber, accent, good, bad, ai, muted`: `calClass(tón)` z `ui.js` vrátí třídu `cal-<tón>` (neznámá hodnota, třeba z dat serveru, dá `cal-c1`). Třída nastaví `--cal`; `cal-dot` i pruh `cal-item` ho použijí. Třídu dejte položce nebo tečce, ne celé mřížce.
```js
const tone = { terminy: 'amber', ukoly: 'accent', platby: 'c4', cesty: 'c3', zdravi: 'c5' }[it.layer] ?? it.color;
h('button.cal-item', { class: calClass(tone), onclick }, h('span.cal-item-w', h('span.cal-dot'), '14:00–15:00'), h('span.cal-item-t', it.title));
h('button.cal-cell', { class: out && 'is-out', 'aria-pressed': String(sel) }, h('span.cal-num', { class: today && 'is-today' }, '21'), h('span.cal-label', h('span.cal-dot', { class: calClass(tone) }), ' 9:00 Porada'));
```

### Přepínače
- **`tabs([{id, label, count, href}], aktivní, id => …, {label})`** – podtržené záložky = navigace. S `href` jsou to odkazy, jinak `role=tab` se šipkami. `.set(id)`. Podstránky dělejte přes `subs` u stránky, ne ručně.
- **`seg([{id, label, icon, title}], hodnota, id => …, {label, size:'sm'})`** – volba zobrazení (měsíc/týden/seznam), `role=radiogroup`, šipky. `.set(id)`, `.value`.
- **`chips([{id, label, count}], vybrané, ids => …, {multiple:true, label})`** – filtry; `.set(ids)`, `.value`.

### Formuláře – `form(pole, hodnota, opts)`
```js
const f = form([
  { type: 'section', label: 'Lék', help: 'Opište z krabičky nebo receptu.' },
  { name: 'name', label: 'Název', required: true, maxLength: 120 },
  { name: 'dose', label: 'Síla', placeholder: 'např. 500 mg' },
  { name: 'since', label: 'Užívám od', type: 'date' },
  { name: 'count', label: 'Kusů v balení', type: 'number', min: 0, unit: 'ks' },
  { name: 'price', label: 'Cena', type: 'money', currency: 'currency', currencies: ['CZK', 'EUR'] },
  { name: 'form', label: 'Forma', type: 'select', options: [{ value: 'tableta', label: 'Tableta' }, 'kapky'] },
  { name: 'tags', label: 'Štítky', type: 'tags', options: ['ráno', 'večer'] },
  { name: 'note', label: 'Poznámka', type: 'textarea', rows: 3, full: true, when: v => v.form === 'kapky' },
  { name: 'stock', label: 'Hlídat zásobu', type: 'check', help: '7 dní předem se objeví v Dnes.' },
], med ?? {}, {
  layout: 'grid', submit: 'Uložit lék', cancel: 'Zrušit', onCancel: () => m.close(), success: 'Lék je uložený.',
  onSubmit: async v => { await api.put(`/meds/${med.id}`, { ...v, rev: med.rev }); m.close(); refresh(); },
});
```
- Typy: `text` (výchozí), `textarea`, `number`, `money`, `date`, `time`, `select`, `radio`, `check`, `tags`, `file`, `password`, `email`, `url`, `tel`, `search`; `section` (nadpis skupiny) a `info` (text).
- Pole: `name, label, required, help, placeholder, options, suggest, min, max, maxLength, rows, autocomplete, inputmode, pattern, unit, full` (celá šířka v `grid`), `disabled, empty` (co vrátit místo `null`), `when(hodnoty) → bool` (podmíněné pole; skryté se neodesílá), u `money` `currency` (jméno pole s měnou, výchozí `currency`) a `currencies`, u `file` `accept, multiple, comp` (soubor se nahraje hned).
- **Návrhy** u textového pole (`text`, `search`, `email`, `url`, `tel`, `number`): `suggest: ['Praha', {value:'Brno', label:'Brno (Morava)'}]` → `<datalist>`; uživatel smí napsat i cokoli jiného. U `tags` dělají totéž `options`.
- **Dynamické volby:** `options` (u `select` a `tags`) i `suggest` smí být funkce `hodnoty => pole`; přepočítají se při každé změně formuláře a vybraná hodnota zůstane, pokud v nových volbách je (jinak `null`). Volby ze serveru doplňte `setOptions('ucet', seznam)` (viz níže).
  `{ name: 'acc', label: 'Odkud', type: 'select', options: v => accounts.filter(a => a.kind === v.kind).map(a => ({ value: a.id, label: a.name })) }`
- Hodnoty: prázdné pole → `null`; text oříznutý; `number` z českého zápisu („1 234,5“) → číslo; `money` → `{[name]: číslo zaokrouhlené na haléře, [currency]: 'CZK'}`; `date` → `'RRRR-MM-DD'`; `check` → `true/false`; `tags` → pole textů; `file` → `{blobId, name, size, mime, sha256}` (s `multiple` pole); `select`/`radio` → text.
- Kontrola v prohlížeči: povinná pole, číslo, `min`/`max`, datum. Pak `onSubmit(hodnota, form)`.
- Chyba ze serveru: `ApiError` s `field` se ukáže u pole (`'notify.ntfy.url'` najde i pole `url`, `'labs[0].value'` pole `labs`); jinak nahoře. `ConflictError` (409) ukáže nahoře „Záznam se mezitím změnil…“ s tlačítkem „Načíst aktuální verzi“ (volá `opts.onConflict()`, jinak `refresh()`), rozepsané hodnoty zůstanou.
- `opts`: `submit, submitIcon, onSubmit(hodnoty, form, api), cancel, onCancel, onChange(hodnoty, form, api), layout:'stack'│'grid', danger, success, onConflict, extra (prvek pod poli), id`.
- Vrácený `<form>`: `.value()`, `.set(hodnota)`, `.setErrors({pole: text})`, `.dirty` (rozepsáno, i zápis), `.markSaved()`, `.submit()`, `.setOptions(jméno, volby)`.
- **Pole pojmenované jako metoda** (`value`, `set`, `dirty`, `markSaved`, `setErrors`, `submit`, `setOptions`): prohlížeč pod tím jménem vrací pole formuláře, proto tato metoda na prvku chybí (formulář nespadne). Celé API je vždy v **`formApi(form)`** a jako třetí argument `onSubmit`/`onChange`: `{el, value(), set(), setErrors(), markSaved(), submit(), setOptions(), dirty}`. Jména `append, prepend, addEventListener, removeEventListener, requestSubmit, querySelector, querySelectorAll, closest, contains, isConnected, classList, dataset, elements` by zakryla to, co potřebuje jádro: `form()` je odmítne hned chybou „pole „append“ by zakrylo vlastnost prvku <form>…“.
  ```js
  const f = form([{ name: 'value', label: 'Hodnota', type: 'number' }], {}, { onSubmit: async (v, el, api) => { await save(v); api.markSaved(); } });
  formApi(f).set({ value: 5.1 });
  ```
- `tags`: rozepsaný štítek se zapíše Enterem, čárkou, opuštěním pole nebo odesláním formuláře (jako rozepsaný se počítá do `dirty` a `onChange`).
- Souhrn chyb nad formulářem: „Jedno pole potřebuje opravit.“, „3 pole potřebují opravit.“, „5 polí potřebuje opravit.“
- Rozepsaný formulář chrání jádro: Esc a klik mimo okno, přechod na jinou stránku, ruční zamčení a zavření karty se nejdřív zeptají. `hasUnsaved(root)` a `confirmDiscard(root)` totéž nabízejí pro vlastní případy, `forgetUnsaved(root)` rozepsané zapomene (po vlastním „Zahodit“). Ručně složený `h('form.form', …)` (bez `form()`) se počítá jako rozepsaný, když mu nastavíte vlastnost `dirty` (např. při události `input`: `f.dirty = !!input.value`), nebo prvku dáte `data-unsaved`.

### Okna a oznámení
- **`modal(titulek, obsah, {actions:[tlačítka], size:'narrow'│'wide', onClose(výsledek), dismiss:true, label, persist:false})`** → `{el, body, close(výsledek), closed: Promise, setActions(...)}`. Fokus dostane hned po otevření pole s `autofocus`, jinak první pole (na dotykovém zařízení samo okno, aby nevyskočila klávesnice); v dalším snímku se to zopakuje pro obsah doplněný po vytvoření okna, ale pole, kam uživatel mezitím klikl a píše, se už nepřebírá. Fokus zůstává v okně a po zavření se vrátí; Esc a klik mimo okno se u rozepsaného formuláře zeptají; `dismiss:false` = jen tlačítky. `persist:true` = okno přežije přechod na jinou stránku (i gesto Zpět na telefonu) – jen pro obsah, který jde ukázat jedinkrát (záchranný klíč); zamčení ho zavře vždy. Na telefonu panel zespodu. Okna jdou vrstvit.
  ```js
  let m; const f = form(pole, {}, { submit: 'Přidat', onSubmit: async v => { await api.post('/tasks', v); m.close(true); }, cancel: 'Zrušit', onCancel: () => m.close() });
  m = modal('Nový úkol', f, { size: 'narrow' });
  if (await m.closed) refresh();
  ```
- **`ask(titulek, text, {ok, cancel, danger})`** → `Promise<boolean>`. U `danger` má fokus „Zrušit“. `if (await ask('Přesunout do koše?', 'Půjde 30 dní obnovit v Nastavení → Koš.', {ok:'Přesunout'})) …` (text říká, kde záznam najdete)
- **`toast(text, tone, {action:{label, onclick}, timeout})`** → `{close(), el}` – jen prostý text; `bad` zůstane 12 s a má `role=alert`, ostatní `role=status` v oblasti `#toasts` („Oznámení“). Na počítači a tabletu vpravo dole (nepřekryje akce v hlavičce stránky; otevřená nabídka je nad ním), na telefonu nad spodní lištou, při otevřené nabídce pod horní lištou a při otevřeném okně nahoře. Okno pro oznámení nechává volný pruh (`--toast-zone`, roste s výškou zobrazených oznámení, nejvýš 40 % výšky okna prohlížeče), takže nepřekryjí zavírací tlačítko ani tlačítka okna. Při otevřeném okně jsou vidět jen dvě nejnovější oznámení, aby se okno nezmenšilo k nepoužitelnosti. Klik na clonu do 800 ms po změně pruhu do místa, kde okno před posunem bylo, okno nezavře (mířil na tlačítko, které se posunulo); klik jinam na clonu zavírá jako vždy. Dokud oznámení svítí, má `#main` dole odsazení `--toast-zone`, takže poslední kartu i její akce jde posunout nad oznámení. S akcí „Vrátit“ pro smazání do koše: `toast('Úkol je v koši.', 'info', {action:{label:'Vrátit', onclick: () => api.post(`/tasks/${id}/obnovit`)}})`.
- `closeAllModals({keepPersistent})` – jen pro jádro (zamčení zavře vše, přechod nechá okna s `persist`).

### Tabulka – `table(sloupce, řádky, opts)`
```js
table([
  { key: 'merchant', label: 'Obchodník', primary: true },
  { key: 'date', label: 'Datum', render: r => fmt.date(r.date), value: r => r.date },
  { key: 'category', label: 'Kategorie', render: r => badge(r.category) },
  { key: 'note', label: 'Poznámka', hideOnCard: true, sort: false },
  { key: 'amount', label: 'Částka', num: true, render: r => fmt.money(r.amount, r.currency) },
], txns, { sort: { key: 'date', dir: 'desc' }, href: r => href('vydaje', 'pohyby', r.id), limit: 100, empty: 'Žádné pohyby v tomto měsíci.', caption: 'Pohyby' });
```
- Sloupec: `key, label, num` (vpravo, neproporcionální písmo), `render(řádek) → prvek│text`, `value(řádek)` (hodnota pro řazení; jinak `řádek[key]`), `sort:false, cls, primary` (nadpis karty na telefonu; výchozí první sloupec), `hideOnCard, digits`.
- `opts`: `sort: {key, dir}│false, onRow(řádek), href(řádek)` (řádek je odkaz; klávesnicí přes první buňku), `limit` (po kolika ukazovat, s tlačítkem „Zobrazit další 3“ / „Zobrazit dalších 5“; po stisku dostane fokus první nově zobrazený řádek), `empty` (text nebo prvek), `caption` (pro čtečky), `rowClass(řádek)` (`'is-warn'` zvýrazní).
- Prázdná hodnota = „–“ (čtečka čte „bez dat“). Řazení: čísla, texty česky, prázdné vždy na konci.
- Úzký prostor (telefon i úzký sloupec, kontejner pod 34 rem): řádky jako karty „popisek: hodnota“, řazení výběrem.
- `.update(řádky)` vymění data bez nového prvku.

### Dlouhý text – `reader(text, {title, meta, highlight:[text│RegExp], find, pages:[{n, text}], label, headingLevel:3})`
Čtení zpráv a e-mailů: řádek do 68 znaků, výška řádku 1,7, odstavce podle prázdných řádků, řádky s `>` jako odsazená citace, `[doplnit …]` zvýrazněné červeně. `find:true` přidá hledání (Enter = další výskyt). `pages` = text po stranách (OCR). `headingLevel` = úroveň nadpisu `title` v osnově stránky (výchozí 3 = pod nadpisem karty; nadpisy stran o úroveň níž). Vrácený prvek má `.highlight(text)` – zvýrazní a posune na první výskyt (vrací `false`, když nenajde). Nikdy nevykresluje HTML.
`reader(mail.text, { title: mail.subject, meta: `${mail.from.name} · ${fmt.dateTime(mail.at)}`, find: true })`

### Návrh AI vedle originálu – `review(opts)`
```js
review({
  title: 'Zpráva z laboratoře',
  source: { text: docText, title: doc.title, meta: fmt.date(doc.date) },   // nebo text, nebo hotový prvek (náhled obrázku)
  fields: [
    { name: 'visitDate', label: 'Datum vyšetření', type: 'date', value: d.visitDate, evidence: '3. 11.' },
    { name: 'doctor', label: 'Lékař', value: d.doctor, unsure: d.ai.unsure.includes('doctor') },
  ],
  groups: d.labs.map(l => ({ name: 'labs', title: l.name, optional: true, fields: [
    { name: 'value', label: 'Hodnota', type: 'number', unit: l.unit, value: l.value, unsure: l.unsure },
    { name: 'refText', label: 'Referenční meze', value: l.refText },
  ] })),
  onSubmit: async (value, { states }) => { await api.post(`/dokumenty/${doc.id}/potvrdit`, { data: value }); go('#/zdravi/vysledky'); },
  onReject: async () => { await api.post(`/dokumenty/${doc.id}/zahodit`); },
});
```
- Každé pole jde **přijmout**, **upravit** (formulář s typem pole) nebo **vynechat**; „Najít v originálu“ zvýrazní `evidence` (jinak hodnotu) v textu zdroje (tlačítko má pro čtečky název „Najít v originálu: <pole>“). Souhrn: „Zkontrolováno 2 z 5 polí.“ (u jednoho pole „z 1 pole“).
- `unsure:true` = žlutý pruh a štítek „nejisté“; tlačítko uložení je neaktivní, dokud všechna nejistá pole nejsou rozhodnutá. Ostatní pole jsou předem přijatá.
- Skupina s `name` se vrací jako položka pole `value[name]`; `optional` přidá „Zapsat“ (nezaškrtnutá skupina ve výsledku chybí). Skupina bez `name` se sloučí do hlavní úrovně.
- `value`: přijaté a upravené hodnoty, vynechané `null`. `states`: `{pole: 'ok'│'edit'│'skip'│'open'}` (u skupin poslední výskyt jména).
- `opts`: `title, source, sourceLabel:'Originál', submit:'Potvrdit a uložit', onSubmit, onReject, rejectLabel:'Zahodit návrh', proposal, notices`.
- `notices: [prvek]` – upozornění pod úvodní větou, nad kontrolou (`.rv-notices`), např. varování serveru `notice(w.text, {tone:'warn'})` (Cesty: `warnings` z `GET /api/cesty-polozky/:id/zdroj`). Zdroj návrhu u Cest bere stránka z téže odpovědi (`proposal.source`: `ai`│`parser`│`rucne`; u změny rezervace rozhoduje zdroj změny).
- Chyba z `onSubmit` se ukáže jako oznámení: text uživatel uvidí jen u `ApiError` (`new ApiError(text, {status:422, code:'INVALID', field})`); obyčejná `Error` skončí obecnou hláškou „Něco se pokazilo“.
- **Ruční kontrola bez návrhu** (AI počítač offline, vypnutý nebo dokument nepřečetl): `proposal: {source:'rucne', label:'ruční kontrola', intro}` a pole s prázdnou hodnotou; uživatel je vyplní přes Upravit. Dokumenty → K potvrzení (`#/dokumenty/potvrdit/<id>`) ji nabídnou u každého nepotvrzeného dokumentu bez `ai.data` („Zkontrolovat ručně“ v detailu dokumentu); u zdravotní zprávy jsou navíc oddíl Zpráva a tři prázdné nepovinné řádky Výsledek a Lék. Důvod (`čeká na AI počítač – můžete zkontrolovat ručně` / AI dokument nepřečetl / AI není připojený) je v `notices`. Potvrzení jde stejnou cestou `POST /api/dokumenty/:id/potvrdit`; pozdější návrh AI už potvrzený dokument nezmění. Zdravotní zpráva bez jediného vyplněného údaje oddílu Zpráva (server ji do Zdraví nezapíše a přestane čekat na kontrolu) se před potvrzením zeptá („Potvrdit bez údajů zprávy?“, Vyplnit údaje / Potvrdit bez údajů) a oznámení po potvrzení řekne, že se do Zdraví nic nezapsalo.
- **Návrh, který nepřipravila AI** (rozpoznání potvrzení rezervace, import výpisu): `proposal: {source:'parser', label:'z potvrzení rezervace', intro:'Údaje jsme vyčetli z potvrzení…'}` – místo fialového štítku „návrh AI“ neutrální štítek `label` (výchozí „návrh“) a úvodní věta `intro` bez zmínky o AI (výchozí „Údaje se načetly automaticky…“). Bez `proposal` (nebo `source:'ai'`) platí štítek AI; `intro` jde změnit i u AI. Kořen má `data-proposal` se zdrojem.
  `review({ proposal: { source: 'parser', label: 'z e-mailu' }, title: 'Let do Lisabonu', source: { text: mail.text }, fields, onSubmit })`
- Široký prostor: dva sloupce, originál přilepený vpravo. Úzký (pod 56 rem): přepínač „Návrh / Originál“.
- `source` smí být hotový prvek; aby fungovalo „Najít v originálu“, dejte mu metodu `highlight(text)` (např. předejte ji z `reader()` uvnitř). Na stránce (ne v okně) je spodní lišta přilepená dole; dokud svítí oznámení, drží se nad jejich pruhem (`--toast-zone`), takže oznámení tlačítka nezakryje.

### Soubory – `fileDrop({accept, multiple:true, label, hint, camera:'auto'│true│false, voice:'auto'│true│false, onFiles(files), comp, onUploaded(výsledky), signal})`
Přetažení a výběr; na telefonu navíc „Vyfotit“ (když `accept` obsahuje obrázky) a „Nahrát hlas“ (když obsahuje zvuk) – pole s `capture`, funguje bez HTTPS, protože nahrávání v prohlížeči by HTTPS vyžadovalo. `true` tlačítko vynutí i na počítači, `false` skryje. Bez `comp` předá `File[]` do `onFiles`. S `comp` soubory rovnou nahraje (průběh a chyba u každého souboru) a zavolá `onUploaded([{blobId, name, size, mime, sha256}])`. `.reset()` vymaže seznam.
`fileDrop({ accept: 'application/pdf,image/*', comp: 'private', hint: 'PDF nebo fotky, nejvýš 40 MB', onUploaded: list => api.post('/dokumenty', { files: list }) })`
Hlasová poznámka: `fileDrop({ accept: 'audio/*', multiple: false, comp: 'private', onUploaded: ([a]) => api.post('/poznamky', { audio: a.blobId }) })`.

### Kopírování – `copyText(text)` → `Promise<boolean>`
Funguje i na `http://`. Volejte přímo v obsluze kliknutí a text mějte načtený předem. Při `false` ukažte text k ručnímu zkopírování (to dělá `copyButton`).

### Tisk
- **`sheet({format:'a4'│'card', title, meta, foot, headingLevel:3}, ...obsah)`** – list papíru; na obrazovce náhled (bílý papír), při tisku stránka A4. `card` = 85,6 × 54 mm do peněženky. Nadpis listu je `h3.sheet-t` (pod nadpisem karty); nadpisy uvnitř listu dávejte o úroveň níž (`h4`).
- **`printSheets(...listy)`** – vloží kopie do `#print-root` a otevře tisk; karty se tisknou vedle sebe (líc a rub) s čarou pro vystřižení. Obsah se po tisku z dokumentu odstraní (při zamčení hned).
```js
const front = sheet({ format: 'card', title: 'NOUZOVÁ KARTA' }, h('div.sheet-grid', h('div', h('p', 'Krevní skupina: A+')), qrSvg(text, { level: 'Q', label: 'QR kód s textem karty' })));
mount(root, h('div.sheets', front), button('Vytisknout kartu', { kind: 'primary', icon: 'print', onclick: () => printSheets(front, back) }));
```
Třídy uvnitř listu: `sheet-grid` (text a QR vedle sebe), `sheet-key` (velké neproporcionální písmo v rámečku), `sheet-keygrid` (`<ol>` očíslovaných políček po třech, jako záchranný klíč), `sheet-keyline` (dlouhý kód na jednom řádku), `sheet-line` (řádek k ručnímu vyplnění), `muted`.
- Ctrl+P na stránce bez `printSheets` vytiskne jen větu „Tato stránka se netiskne…“: obsah aplikace se na papír nikdy nedostane omylem.

## 7. Grafy (z `ui.js`)

Všechny jsou SVG, šířku si berou z rodiče (mění se s ním), mají popis pro čtečky (počty správně skloněné: „3 položky“, „5 částí“, „2 dny“), bublinu na myš/dotyk, ovládání šipkami (Home/End, Esc) a „Zobrazit data jako tabulku“. Na ploše užší než 480 px je bublina řádkem pod grafem. Barvy řad: `tone` = `c1`…`c6` (pevné pořadí, ověřené pro barvoslepost; bez zadání podle pořadí řady), `muted`, nebo stavové `good│warn│bad` (jen když řada stav opravdu znamená). Hodnota `null` = mezera, nikdy nula. Pod 2 řady bez legendy, od 2 s legendou.

| Funkce | Parametry | Příklad |
|---|---|---|
| `lineChart(o)` | `series:[{name, points:[[den│ISO│ms, číslo│null]], tone, dash}]`, `ref:{lo, hi, loLabel, hiLabel, label, outLabel}` (referenční pásmo; body mimo něj mají prázdný kroužek a v bublině i hlášení pro čtečku `outLabel`, výchozí „mimo referenční mez“; `label` = název pásma v popisu grafu, výchozí „referenční meze“), `unit, height:220, title, label` (pro čtečky), `format(v)`, `zero, yMin, yMax` | `lineChart({series:[{name:'Glukóza', points: labs.map(l => [l.date, l.value])}], ref:{lo:3.9, hi:5.6}, unit:'mmol/l', label:'Glukóza nalačno'})`; osobní normál: `ref:{lo, hi, loLabel:'obvyklé rozpětí', hiLabel:'', label:'obvyklé rozpětí', outLabel:'mimo obvyklé rozpětí'}` |
| `barChart(o)` | `items:[{label, value│null, tone, note}]`, `unit, format, height, title, label, horizontal` (bez zadání vodorovně při dlouhých popiscích nebo >16 položkách), `ref:{value, label}` (čára cíle) | `barChart({items: cats.map(c => ({label: c.name, value: c.sum})), unit:'Kč', format: v => fmt.num(v, 0)})` |
| `stackedBars(o)` | `labels:[…]`, `series:[{name, values:[číslo│null], tone}]`, `unit, format, height:240, title, label`; v bublině i tabulce součet | `stackedBars({labels: months, series: cats.map(c => ({name: c.name, values: c.byMonth})), unit:'Kč'})` |
| `spark(body, {tone:'muted', label, width:96, height:28})` | `body` = čísla nebo `[x, y]`; malý trend s popisem | `stat('Váha', 82.4, null, {unit:'kg', spark: spark(w, {label:'Váha za 30 dní'})})` |
| `heatStrip(o)` | `days: {'RRRR-MM-DD': číslo│null}` nebo `[{date, value}]`, `from, to` (dny), `min, max` (rozsah stupnice; výchozí nejmenší a největší hodnota dat, takže i úzké pásmo jako spánek 6–8 h využije všech 5 odstínů), `unit, format, title, label`; týdny ve sloupcích, dny po–ne v řádcích, den bez dat jen obrys, legenda ukazuje hodnoty krajních odstínů | `heatStrip({days: sleepByDay, unit:'h', format: v => fmt.num(v, 1), label:'Délka spánku'})` |

`niceTicks(min, max, n)` exportuje `charts.js` pro vlastní grafy.

## 8. DOM – `js/core/dom.js`

- **`h(selektor, vlastnosti?, ...děti)`** – `'div.card#id'`; vlastnosti: `on<událost>: funkce`, `class` (text nebo pole), `dataset:{}`, `style:{'--w':'40%'}` (jen proměnné CSS přes `setProperty`, jiný klíč vyhodí `TypeError`, kap. 1.1), `ref: el => …`, logické atributy (`disabled, hidden, required, checked …` jako vlastnost), `aria-*` (i `false` se zapíše). `href/src` projdou `safeUrl` (`javascript:` a `data:` mimo obrázky se změní na `#`). Děti: text = textový uzel, `null/false/true/undefined` se vynechá, pole se rozbalí. `<button>` má výchozí `type=button`. `innerHTML` a podobné vyhodí chybu.
  `h('p.help', 'Uloženo ', h('b', fmt.time(at)))`
- **`svg(tag, vlastnosti?, ...děti)`** – totéž v prostoru SVG. `svg('path', {d:'M0 0H10'})`
- **`mount(el, ...děti)`** – nahradí obsah; **`clear(el)`** – vyprázdní. **`uid(prefix)`** – jedinečné id pro `label for`/`aria`. **`focusable(root)`** – viditelné prvky, které jdou zaměřit. **`safeUrl(url)`** – bezpečná adresa z cizích dat (relativní `?dotaz`, `./`, `#/…` projdou). **`plainText(v)`** – text bez řídicích znaků směru psaní (`h()` ho používá pro všechny textové uzly a atributy).

## 9. Formátování – `js/core/fmt.js`

Vše česky v čase `Europe/Prague`; `null`, `undefined`, `''` a `NaN` → `'bez dat'` (konstanta `NONE`). Mezi číslem a jednotkou je nedělitelná mezera, záporná čísla mají znak minus (−).

| Funkce | Příklad |
|---|---|
| `fmt.date(v)` | `'2026-12-21'` → `21. 12. 2026` (den bez času se nikdy neposune o den) |
| `fmt.dayShort(v)` | `21. 12.` (jiný rok i s rokem) |
| `fmt.dateTime(v)`, `fmt.time(v)` | `21. 12. 2026 20:05`, `20:05` |
| `fmt.day(v)` | `pondělí 21. prosince` (jiný rok i s rokem) |
| `fmt.month('2026-12')` | `prosinec 2026` |
| `fmt.rel(v, now?)` | den: `dnes`, `zítra`, `včera`, `za 3 dny`, `před 2 dny`, nad 60 dní datum; okamžik: `právě teď`, `před 40 min`, `za 2 h`, pak po dnech |
| `fmt.withRel(v, sep=' · ', now?)` | `24. 12. 2026 · za 3 dny`; u vzdálených dnů jen `24. 6. 2027` (datum se nezdvojí); `withRel(d, ', ')` do věty. Místo vlastních kopií „datum · fmt.rel(datum)“ |
| `fmt.money(částka, měna='CZK', {digits:2, sign})` | `1 234,50 Kč`, `−12,00 €`; `sign:true` → `+12,00 Kč` |
| `fmt.num(v, místa?)` | `1 234,57`; bez zadání nejvýš 2 desetinná (od 100 jedno) |
| `fmt.pct(0.123, místa=0)` | `12 %` |
| `fmt.dur(minuty)` | `7 h 32 min` |
| `fmt.bytes(n)` | `1,5 kB`, `42 MB` |
| `fmt.clock(sekundy)` | `4:05` (odpočty) |
| `plural(n, '1', '2–4', '5+', zlomek?)` | `plural(3, 'den', 'dny', 'dní')` → `3 dny`; `plural(1.5, 'den', 'dny', 'dní', 'dne')` → `1,5 dne` |
| `parseNum(text)` | `'1 234,50 Kč'` → `1234.5`; nerozpoznané → `null` |
| `dayKey(v?)` | den v Praze `'RRRR-MM-DD'` (bez argumentu dnes) |
| `diffDays(a, b)`, `addDays(den, n)` | `diffDays('2026-12-21', '2026-12-24')` → `3` |

## 10. Ikony – `js/core/icons.js`

`icon(jméno, {label, size})` – SVG 24×24 v barvě textu; bez `label` je pro čtečky skrytá. `size` = CSS délka (`'1.5rem'`). `logo()` = znak aplikace.
Stránky: `dnes zeptat posta kalendar ukoly zdravi zarizeni vydaje dokumenty majetek cesty domacnost prehledy nastaveni`. Činnosti a věci: `plus edit trash check x search lock unlock key shield print copy download upload camera external refresh filter sort more menu up down left right eye eye-off info alert clock bell cpu user link tag pill syringe lab doctor moon walk pulse note mic receipt car box heart star family`. Neznámé jméno = tečka (žádná chyba).

## 11. QR kód – `js/core/qr.js`

- **`qrSvg(text, {level:'M'│'Q', label:'QR kód', minVersion})`** → SVG (tmavé moduly na bílé s tichou zónou, i v tmavém rozhraní). Text v UTF-8, bajtový režim, verze 1–20: nejvýš 666 bajtů při M, 482 při Q; delší → `RangeError` s českou hláškou.
  `qrSvg('NOUZOVÁ KARTA\nKrevní skupina A+', { level: 'Q', label: 'QR kód s textem karty' })`
- **`qrMatrix(text, {level, minVersion, mask})`** → `{version, level, mask, size, modules: Uint8Array[]}` (1 = tmavý modul), např. pro obrázek na zamykací obrazovku přes `<canvas>`.
- `capacity(verze, úroveň)` – kolik bajtů se vejde.
- Obrázek na zamykací obrazovku telefonu – `js/core/wallpaper.js`:
  - **`lockScreenImage({title, lines:[text], qr: text│null, level:'Q', width:1170, height:2532, top:0.3, theme:'dark'│'light'})`** → `Promise<Blob>` (PNG). Horní část (`top` = podíl výšky) zůstává volná pro hodiny telefonu; QR je černý na bílém s tichou zónou. Text, který se nevejde (nebo QR pod 3 px na modul), vyhodí `RangeError` s českou hláškou.
  - **`saveLockScreenImage(opts, název = 'nouzova-karta.png')`** – vytvoří obrázek a nabídne ho k uložení (`api.save`). Náhled: `api.objectUrl(await lockScreenImage(o))` do `<img>`.
  - `drawLockScreen(canvas, opts)` → `{qr:{x, y, cell, size}│null}` – kreslení do vlastního `<canvas>` (testy, vlastní náhled).
  ```js
  button('Uložit na zamykací obrazovku', { icon: 'download', onclick: () => saveLockScreenImage({ title: 'NOUZOVÁ KARTA', lines: ['Krevní skupina: A+', 'Alergie: penicilin'], qr: text }) })
  ``` Ostatní exporty (`layout, eccWords, dataWords, interleave, formatBits, versionBits, skeleton, dataPath, MASKS`) jsou pro testy (`test/ui/qr.test.mjs`: vektory z normy, zpětné čtení všech 40 kombinací).

## 12. Kostra, zámek a Dnes

### `js/core/shell.js`
- `boot()` – start aplikace (volá `js/app.js`).
- `refreshBadges()` – obnoví čísla v navigaci po změně, která je ovlivní.
- `workerStatus()` – poslední `GET /api/worker` (`{paired, online, lastSeen, name, waiting, running, perKind, paused, problem, …}` nebo `null`); `onWorker(fn)` → funkce pro odhlášení – odběr změn (každých 30 s); odhlaste ho signálem stránky (zamčení odběry ruší samo); `aiState(w)` → `{tone, text, short, detail}` – jednotný popis stavu AI počítače (`text` „AI počítač není připojený“, `short` do lišty „AI: nepřipojený / pozastavený / problém / offline / pracuje / úlohy stojí / připravený“). Úlohy druhu, který připojený počítač neumí (`caps` má `false`), se nepočítají jako práce: `aiState` řekne, co chybí, a poradí vyplnit údaje ručně.
- `aiCan('ocr'│'llm'│'stt')` – umí to připojený AI počítač (dokud to není známé, `true`); `aiMissing(...druhy)` – věta, co chybí a co s tím; `workerReady()` – počká na první zjištěný stav (stránka otevřená hned po odemčení), potom znovu zkontrolujte `signal.aborted`.
- `openSearch(text?)` – hledání (Ctrl+K nebo `/`): stránky a podstránky podle názvu + `GET /api/hledat?q=&limit=20`; výsledek musí mít `link` začínající `#/`. Shody se zvýrazní (`mark.hl`) v názvu (`titleMarks`) i v úryvku (`snippet: {text, marks:[[od, do]]}`; neseřazené značky se seřadí, neplatné a překrývající se vynechají). Úryvek je nejvýš na dva řádky a zalomí i dlouhou adresu; čtečka dostane celý text. Pole je `combobox` s `aria-activedescendant`, výsledky `listbox`/`option`.
- `snippetNode(úryvek)`, `markedText(text, značky)` – stejné zvýraznění pro vlastní seznam výsledků (jen textové uzly a `<mark>`).
- `financeUrl()` – `http://<stejný host>:8420/` (`fintermUrl()` z `vstup.js`).

Horní lišta: přepínač **Finance | Moje**, hledání, stav AI počítače (na telefonu tečka a „AI“), zámek s odpočtem (kliknutí zamkne, šipka nabídne „Zamknout úplně“). Navigace: na počítači boční se skupinami, 761–1279 px úzký pruh ikon, do 760 px spodní lišta (Dnes, Pošta, Úkoly, Zdraví – kterékoli existují, doplněné dalšími – a „Více“ s ostatními stránkami, Financemi, hledáním a „Zamknout úplně“).

### `js/core/lock.js`
- `sudo({reason})` → `Promise<boolean>` – zeptá se znovu na heslo (`POST /api/potvrdit`, platí 5 minut). Obvykle ho nevoláte: `api` to udělá sám při 403 SUDO. Vlastní použití např. před zobrazením obálky pro blízké: `if (!(await sudo({reason: 'Obálka obsahuje citlivé údaje.'}))) return;`
- `lockNow({full, reason, confirm})` – zamkne (`full` = obě části a všechna okna; `confirm` = zeptat se kvůli rozepsanému formuláři). U `full` obrazovka napíše „Vše je zamčené“ až po potvrzení serverem; když se server nepodaří zamknout, řekne to.
- `keepAlive()` – ručně prodlouží relaci. Běžně není potřeba: dotek, kliknutí, posun kolečkem i psaní se počítají jako činnost a jádro relaci prodlužuje samo.
- `secondsLeft()`, `lockMinutes()`, `setLockMinutes(n)`, `onTick(fn({left, warn}))`, `activeSince(ts)` – odpočet; zamčení po nečinnosti `settings.lockMinutes`, minutu předem varování s „Pokračovat v práci“. Přihlášení trvá nejvýš 12 hodin a činnost ho neprodlouží: 5 minut předem to oznámení řekne i s časem konce a zamčená obrazovka uvede tento důvod, ne nečinnost.
- `newPasswordFields({label, autofocus})` → `{el, input, again, value(), check(), setError(text, 'first'│'again')}` – pole pro nové heslo s poctivým odhadem síly a návrhem hesla (návrh se čtečce oznámí jen větou „Heslo je navržené a zobrazené v poli.“). `strength(heslo)` → `{bits, level 0–4, label, time ('za staletí'│null = v dohledné době ne), sentence (celá věta „Útočník, který by získal kopii dat, by ho zkoušením …“), hint│null, problem│null}`; slovo se počítá jako slovo ze slovníku (nejvýš 20 bitů, ať je jakkoli dlouhé), heslo z jediného slova je nejvýš „Slabé“ s radou přidat další slova. `passwordProblem(heslo)` (stejná pravidla jako server), `suggestPassword()` (5 slov + číslo, 46 bitů).
- `showRecoveryKey(klíč, {onDone, setup})` – klíč jen jednou, tisk (očíslované skupiny), kopie, kontrola dvou skupin. Mimo první nastavení je to okno s `persist`, které přežije přechod jinam; dokud je klíč na obrazovce, zavření karty se zeptá. Od zobrazení do správného opsání platí `keyPending()` a Dnes i Zabezpečení ukazují upozornění `KEY_PENDING_TEXT` (v obalu `.key-pending`); `clearKeyPending()` příznak smaže, upozornění odstraní a pošle `POST /api/zachranny-klic/potvrzeno`. Příznak drží i server (`GET /api/zachranny-klic` → `{pending, since}`, odemčení heslem vrací `keyPending`), takže upozornění ukáže každá karta i jiné zařízení, dokud klíč nikdo nepotvrdí nebo nevytvoří nový; `sessionStorage` je jen mezipaměť karty. Zamčení odstraní z adresy část za `?` (filtry, klíče hledání).
- Obrazovky `showUnlock({message, retryIn})` → `{setMessage(text, tone, action)}`, `showRecovery()`, `showHost()`, `showEntry({text})` (vstup přes FinTerm, kap. 5.1), `showReauth()` (přihlašovací stránka cizí proxy), `start()`, `init({onUnlocked, onLocked})` – jen pro jádro. Bez spojení se ukáže „Aplikace neodpovídá“ a pokus se sám opakuje každých 10 s (vždy jen jeden časovač, souběžné pokusy sdílejí jeden dotaz).
- Čekání po chybných pokusech (odemčení i „Potvrďte heslem“): tlačítko je zakázané, jen dokud odpočet běží; čtečka dostane jednou větu „Další pokus bude možný od 22:41.“ a po uplynutí „Můžete to zkusit znovu.“, tikající zbytek je jen vidět.

Zamčení (ruční, po nečinnosti, 401/423, „Zamknout úplně“ v jiném okně): okamžitě odstraní obsah stránky, okna, oznámení, živou oblast pro čtečky a tiskový list z DOM, zruší běžící požadavky, odběry stavu AI a adresy `blob:`, smaže token. Když se tím ztratil rozepsaný formulář, zamčená obrazovka dodá „Rozepsaný text se neuložil.“ (obsah se nikam neukládá). Po odemčení se vrátí na stejnou adresu.

### Dnes – položky z `GET /api/dnes`
Server (`ctx.today`) vrací `{day, tomorrow, items, failed, locked}`; položka `{id, kind, title, sub, at│date, urgency 0–3, link:'#/…', action?}`. Stránka je seskupí: 3 = „Vyžaduje pozornost“, 2 = „Dnes“, 1 = „Brzy“, 0 = „Pro přehled“; z jednoho zdroje (`kind`) ukáže nejvýš 3 a zbytek schová pod „Pošta: další 2 položky“ / „Pošta: dalších 5 položek“ (po rozbalení dostane fokus první odkrytá položka). Odkaz na neexistující stránku se nevykreslí jako odkaz. Čtečka u položky přečte celý viditelný obsah (`title`, `sub`, čas) a zdroj, proto do `sub` patří vše podstatné (dodavatel a částka, „Objednejte recept“). Po akci dostane fokus další položka (jinak nadpis skupiny).
- `kind` určuje ikonu a název zdroje: `schuzka, udalost, termin, ukol, posta, mail, ucet, platba, lek, zdravi, zarizeni, navrh, dokument, cesta, majetek, varovani, pripojeni, datovka, prehled` (Přehledy), `domacnost` (Domácnost) (jiné = obecná ikona, zdroj „Ostatní“).
- Karta „Rychle zapsat“ ukáže jen rychlé akce s funkčním cílem (kap. 3, `registerQuick`).
- `action` (volitelné): `{label, method:'POST'│'PUT'│'PATCH'│'DELETE', path:'/tasks/<id>/hotovo', body?, done?:'Úkol je hotový', confirm?:'text otázky', icon?}` – zavolá `api` a obnoví přehled; nebo `{label, href:'#/…'}` – přejde. `path` je bez `/api`.
- `greeting(datum)` z `dnes.js` – „Dobré ráno / Dobrý den / Dobré odpoledne / Dobrý večer“.

### Zdraví – zprávy od lékaře (i bez AI počítače)
- Přehled a Časová osa mají v hlavičce „Nahrát zprávu od lékaře“ (jen s modulem a stránkou Dokumenty): soubor se uloží přes `POST /api/dokumenty {files, kind:'zdravotni'}`. S AI počítačem ho AI přečte a navrhne údaje; bez něj se rovnou otevře ruční kontrola (`#/dokumenty/potvrdit/<id>`, kap. 6 `review`, `source:'rucne'`).
- Nepotvrzené zprávy (`reports` z `GET /api/zdravi/prehled` a `/api/zdravi/osa`: `{id, title, date, ai, proposal}`) jsou v „Vyžaduje pozornost“ a nad časovou osou se stavem „čeká na AI počítač – můžete zkontrolovat ručně“ / „AI navrhla údaje“ a tlačítkem ke kontrole. Na časovou osu se zpráva dostane až potvrzením (`zdravi.applyReport`). Prázdné stavy nahrání zmíní.
- Formulář události: „Připojit dokument z Dokumentů“ (výběr, zdravotní napřed) a „Nebo nahrát nový dokument“ (pole `file`, uloží se jako zdravotní zpráva s `read:false`, AI ho nečte, aby nevznikla druhá událost). Po uložení události se každý připojí přes `POST /api/zdravi/udalosti/:id/dokumenty {docId}` (`docIds` u události a zpětný odkaz `dokumenty.link`; server seznam zapisuje s verzí, souběžná připojení se neztratí). Připojený dokument už ke kontrole nečeká. Když selže pozdější krok (nahrání, připojení), okno zůstane otevřené a opakované odeslání naváže: upraví už uloženou událost s její aktuální verzí, stejný soubor znovu nenahrává a připojí jen chybějící. Formulář se na dokumenty ptá jen s modulem i stránkou Dokumenty (`pageAvailable('dokumenty')`), bez modulu pole pro dokumenty chybí a žádný dotaz (404) nevznikne.

## 13. Testy a snímky

- `node --test moje/test/ui-pravidla.test.js` – statická pravidla (zakázané API, cizí adresy, importy, UTF-8/LF, kontrast AA, CSS pro telefon a tisk).
- `node --test moje/test/ui/qr.test.mjs` – QR kód.
- `node --test moje/test/ui/core.test.mjs moje/test/ui/odolnost.test.mjs` – bezhlavý Edge/Chrome nad `createApp` (`BROWSER_BIN` jinou cestu; bez prohlížeče se přeskočí). `core` projde první nastavení, Dnes, formuláře, potvrzení heslem, nový záchranný klíč, rozvržení a dotykové cíle (360–1440 px, tablet s `pointer: coarse`), texty, zámek a čekání; `odolnost` dává před server prostředníka a zkouší výpadek spojení, přesměrování cizí proxy, 421 a prohlížeč bez `sessionStorage`. Testovací stránka `test/ui/test-stranka.js` a modul `testModule()` v `test/ui/app.mjs` se přidávají jen do dočasné kopie `public/`.
- `node --test moje/test/ui/jadro-prvky.test.mjs moje/test/ui/jadro-rozvrzeni.test.mjs moje/test/ui/jadro-moduly.test.mjs` – nové prvky jádra: formulář s poli pojmenovanými jako metody, štítky, návrhy a dynamické volby, `review` s `proposal`, `fmt.withRel`, osobní normál v grafu, `collapse`, `calClass`; rozvržení na 360 a 1440 px (řádek s dlouhou adresou, třídy kalendáře, oznámení mimo hlavičku a okno, úryvky hledání); serverové moduly (`/api/moduly`, chybějící a nespuštěný modul, starší server), zdroje Dnes.
- `node --test moje/test/ui/vstup.test.mjs` – vstup přes FinTerm: obrazovka bez propustky, výměna lístku, použitý lístek, vypršení uprostřed práce, druhá karta, hlavička u všech volání, prohlížeč bez `localStorage` a skutečná ochrana serveru.
- **Propustka v testech:** server spuštěný bez `FINTERM_SEED` ji na loopbacku nevyžaduje, takže testy běží bez ní. `startApp({propustka: true})` (nebo `MOJE_UI_PROPUSTKA=1` pro celou sadu) zapne ochranu s ukázkovým `SEED`; přímá volání API z testu i stránky z `page()` pak propustku dostanou samy. `page({pass: false})` = karta bez propustky, `page({like: p})` = další karta stejného prohlížeče (sdílí `localStorage`), `makeTicket(ms)` a `makePass(ms)` = platný lístek a propustka (záporné `ms` = prošlé).
- `test/ui/lib.mjs`: `startBrowser()` (vlastní dočasný profil, jen adresa `moje.tail0000.ts.net`, žádná síť) → `page()` s `goto, size(w, h), ev(js), click(selektor), clickText(text, rozsah), fill, type, key, wait, waitText, gone, text, count, shot, fake(mapa)`; `fake({'/api/moduly': {status, json}})` podvrhne odpovědi API přímo ve stránce od příštího načtení (bez sítě, takže ani 404 nejde do konzole; `window.__fakeHits`). Chyby sítě v `page.logs` končí cestou požadavku v hranatých závorkách. `startProxy(port)` → `{url, rules, log, stop()}` (pravidla `{match(req), action(req, res, forward)}`); `SMALL_TARGETS` – výraz pro stránku, který vrátí ovládací prvky menší než 40 × 40 px. `click`/`clickText` kliknou jen na bod, kde je prvek opravdu nahoře (`elementFromPoint`; jinak čekají a chyba řekne, co ho zakrývá), stisk a uvolnění jdou hned po sobě. `gone` při vypršení vypíše otevřená okna a oznámení. Oznámení není potřeba mazat kvůli tlačítkům v hlavičce ani v okně (oknu jádro nechá volný pruh); mažte je jen, když test čte text `#toasts`. Na prvek zakrytý oznámením `click` nečeká: po `TOAST_COVER_MS` (700 ms) selže se jménem oznámení, protože oznámení zmizí až za 5–12 s a uživatel by akci také neviděl – překrytí se opravuje v rozhraní, ne čekáním v testu.
- `test/ui/app.mjs`: `startApp({today, modules, pages, addPages, …createApp})` → `{url, port, state, app, logs, stop()}`. Testovací modul se jmenuje `test` (stejně jako testovací stránka). `pages: ['kalendar', 'nastaveni-kalendare']` = izolovaná kopie `public/` jen se stránkami jádra (`CORE_PAGES`: dnes, nastaveni, nastaveni-zabezpeceni, nastaveni-zalohy, nastaveni-o-aplikaci), těmito stránkami a testovací stránkou – rozpracované stránky jiných modulů test neovlivní; `addPages: {'nahrada-dokumenty.js': 'zdroják'}` přidá vlastní stránky jen pro test. `login(app, page, {hash:'#/dnes', password, ready:'#nav'})` založí trezor přes API (založený odemkne), token vloží do `sessionStorage` pod `TOKEN_KEY` a načte aplikaci na `hash`; vrací token pro přímá volání API.
  ```js
  const a = await startApp({ modules: [kalendar], pages: ['kalendar', 'nastaveni-kalendare'] });
  const p = await (await startBrowser()).page();
  const token = await login(a, p, { hash: '#/kalendar' });
  ```
- Testy stránek si nesestavují vlastní kopii `public/` ani přihlášení: `startApp({pages, addPages})` a `login(a, page, {hash})` (výjimka: test potřebuje výsledek `/api/setup`, např. záchranný klíč).
- Regresní test proti starší verzi rozhraní: `MOJE_UI_PUBLIC=<kopie>/finterm-terminal/hooks/moje/public node --test test/ui/<soubor>.test.mjs` (kopie `public/` pro `startApp` se pak vezme odtud).
- `node moje/test/ui/snimky.mjs <složka> [1440,768,375]` – snímky všech obrazovek jádra a ukázky prvků, včetně tištěného klíče, nového klíče s upozorněním na Dnes, „Aplikace neodpovídá“, přihlášení cizí proxy a vstupu přes FinTerm.
