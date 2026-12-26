# Moje – specifikace jádra (závazný kontrakt)

Soukromá osobní aplikace pro **jednoho** uživatele na umbrelOS. Je součástí aplikace FinTerm, ale běží ve vlastním kontejneru: má vlastní port (8421), vlastní heslo a šifrované úložiště a otevírá se z FinTermu (kap. 6, Propustka). Tento dokument popisuje jádro. Moduly (zdraví, pošta, výdaje …) popisuje [MODULY.md](MODULY.md).

Pravidlo: když si kód a tento dokument odporují, je chyba v kódu. Změnu kontraktu dělá jen ten, kdo spravuje specifikaci.

## 0. Zásady

- **Node ≥ 22.13, ES moduly, žádné npm závislosti, žádný build.** Totéž rozhraní v prohlížeči: ES moduly, žádná externí adresa.
- Uživatelské texty česky, vykání, věcně. Identifikátory anglicky. Komentáře jen tam, kde vysvětlují důvod.
- **Osobní data nikdy do logu, chybových hlášek odeslaných mimo relaci, názvů souborů ani notifikací.** Logovat jen kód, počet, prvních 8 znaků ID.
- Chybějící hodnota je `null` a v rozhraní „bez dat“, nikdy 0.
- Žádná funkce sama neodesílá poštu, neplatí, nemaže u cizí služby.
- Aplikace nestanovuje diagnózy.
- Čas: okamžik = ISO UTC `2026-12-21T19:00:00.000Z`; den = `YYYY-MM-DD` v `Europe/Prague`. Peníze: `amount` číslo zaokrouhlené na 2 desetinná místa + `currency` (ISO 4217); sčítat přes haléře (`util.sumMoney`).

## 1. Adresáře

```
finterm-terminal/           jediná aplikace v obchodě: umbrel-app.yml, docker-compose.yml (služby web a moje), hooks/pre-start
  hooks/moje/               ← běžící kód; umbrelOS kopíruje „hooks“ při každé potvrzené aktualizaci
    package.json            {"type":"module","private":true,"version":"…"}
    server.js               start, sestavení ctx, seznam modulů
    lib/                    jádro: util schema vault store http vstup auth jobs notify search backup scheduler audit
    lib/mod/<modul>.js      doménové moduly (MODULY.md)
    public/                 index.html app.css js/core/*.js js/pages/*.js vendor/*.js icon.svg
moje/                       jen vývoj, do Umbrelu se neinstaluje
  docs/{SPEC,MODULY,ROZHRANI,BEZPECNOST,NAVOD}.md
  worker/                   program pro AI počítač (Python 3.11+, jen standardní knihovna)
  test/                     node --test; testy nesmí na síť ani do skutečných dat
```

Server servíruje jen soubory ze seznamu sestaveného při startu z `public/` (po aktualizaci mohou ve složce zůstat staré soubory, proto manifest `public/files.json` a nic mimo něj).

## 2. Model hrozeb

| Hrozba | Obrana |
|---|---|
| Ukradené zařízení, disk nebo záloha | vše šifrované (kap. 4), klíč se odvozuje z hesla |
| Někdo v domácí síti (port 8421 není za přihlášením do Umbrelu) | `/api/*` jen s propustkou vydanou přes FinTerm (kap. 6), vlastní heslo a omezení pokusů, odmítnutí jiných hostitelů než Tailscale |
| Jiná aplikace (kontejner) na Umbrelu založí, odemkne nebo obnoví trezor | propustka: FinTerm vydá lístek jen přes bránu umbrelOS; přímé spojení z téže sítě Dockeru se odmítne (kap. 6, Zdroj); vlastní heslo a omezení pokusů |
| Cizí skript ve FinTermu nebo v jiné aplikaci na stejné IP | jiný původ (port), relace i propustka mimo cookies, kontrola `Origin`, žádné CORS. Skript běžící přímo ve FinTermu si o lístek říct může; data pak dál chrání heslo a kontrola `Origin` |
| Obejití přihlášení Umbrelu na `/worker/*` a `/ingest/*` | přijímá se jen kanonická cesta, dvě oddělené směrovací tabulky |
| Podvržený obsah (e-mail, PDF, fotka) | žádné HTML z cizích dat, přísné CSP, přílohy se stahují, AI nemá žádné nástroje |
| Podvodný e-mail nebo faktura mluví na AI | výstup jen podle schématu, ověření hodnot proti zdrojovému textu, nic se neprovede bez kliknutí |
| Kompromitovaný worker | vidí jen právě zapůjčenou úlohu, nemá přístup k `/api/*`, jde okamžitě odvolat |

**Neřeší:** kdo ovládá běžící Umbrel (root) nebo odemčený prohlížeč, data přečte. Aplikace v síťovém režimu host (např. Tailscale) přichází ze stejné adresy jako brána Umbrelu a rozlišit ji nejde, takže si o lístek může říct FinTermu přímo; stejně tak aplikace, která na síti Dockeru podvrhne adresu brány (ARP). Proti nim zbývá heslo do aplikace, a dokud trezor není založený, nic. Kdo u FinTermu vypne přihlášení do Umbrelu, vypne i ochranu propustkou. Propustku nejde odvolat, platí 30 dní; sama žádná data neotevře. Provoz na portu 8421 je http, šifruje ho jen Tailscale. Vrácení starší verze souborů na disku (rollback) se nepozná. Kdo smí zapisovat do datové složky nebo upraví soubor `.mojezaloha` před obnovou, může do `inbox/` podstrčit nový záznam: zápis do zavřené části se šifruje veřejným klíčem z `vault.json` a odesílatel se neověřuje. Ztráta hesla i záchranného klíče = ztráta dat.

## 3. Dvě části trezoru

| Část | Co v ní je | Kdy je klíč v paměti |
|---|---|---|
| `private` | zdraví, dokumenty, datová schránka, bankovní pohyby, obálka pro blízké | jen dokud žije aspoň jedna přihlášená relace |
| `ops` | pošta, kalendář, úkoly, termíny, zařízení, účty z e-mailů, nastavení, přístupové tokeny | od prvního odemčení po startu do restartu, nebo do „Zamknout úplně“ |

- Volba v nastavení **Přísný režim** (`settings.strict`): klíč `ops` se maže spolu s `private`. Pošta, přehledy a AI pak běží jen při odemčení.
- Po restartu jsou obě části zavřené.
- Zápis do zavřené části je možný (kap. 4.4), čtení ne (`LockedError` → HTTP 423).

## 4. Trezor (`lib/vault.js`)

### 4.1 Klíče
- `MK` = 32 náhodných bajtů. Nikdy se neukládá otevřeně a po odvození klíčů se z paměti přepíše.
- `KEK_pw` = scrypt(heslo NFKC, salt 32 B, N=2^17, r=8, p=1, 32 B, maxmem 256 MiB). Parametry jsou uložené v souboru, aby šly později zvýšit.
- Záchranný klíč: 20 náhodných bajtů, zobrazený jako Crockford Base32 po čtveřicích + 2 kontrolní znaky; vstup toleruje mezery, pomlčky, malá písmena, O→0, I/L→1. `KEK_rec` = HKDF-SHA256(klíč, salt, info `moje/v1/recovery`).
- Klíče částí: `K_<část>_<účel>` = HKDF-SHA256(MK, salt = `vaultId`, info `moje/v1/<ops|private>/<store|sealkey|tag>`); `tag` = klíč štítků (HMAC).
- Každá část má pár X25519. Veřejný klíč je v `vault.json` otevřeně, soukromý zašifrovaný `K_<část>_sealkey`.

### 4.2 `vault.json`
```json
{"v":1,"vaultId":"<32 hex>","createdAt":"…",
 "kdf":{"name":"scrypt","N":131072,"r":8,"p":1,"salt":"b64"},
 "wraps":{"password":{"n":"b64","c":"b64"},"recovery":{"salt":"b64","n":"b64","c":"b64"}},
 "pub":{"ops":"b64 raw 32B","private":"b64"},"sk":{"ops":{"n":"…","c":"…"},"private":{"n":"…","c":"…"}}}
```
Šifra všude AES-256-GCM, nonce 12 náhodných bajtů, tag na konci `c`. AAD: `moje/v1|<vaultId>|<účel>|…`. Zápis atomicky (tmp ve stejné složce, fsync souboru, rename, fsync složky), předchozí verze zůstává jako `vault.json.bak`. Po změně hesla, novém záchranném klíči a obnově záchranným klíčem se `.bak` přepíše novou verzí (při selhání smaže) a odemčení vyřadí `.bak`, který se liší od platného `vault.json`, aby staré tajemství neotevřelo nic. Totéž platí pro `vault.json` v místních snímcích (`rekey`).

### 4.3 Bloby (`blobs/<id>`)
- Obsah: magic `MOJB1\n`, délka hlavičky (u32 BE), JSON hlavička `{comp, epk, n, ck, size, chunk}`, pak bloky po 64 KiB.
- Každý blob má vlastní náhodný klíč `CK`; `ck` = `CK` zapečetěný veřejným klíčem části (kap. 4.4). Blob tedy jde zapsat i do zavřené části.
- Blok `i`: nonce = 4 bajty nul/1 pro poslední + 8 B čítač, AAD = `moje/v1|<vaultId>|blob|<id>|<i>|<last>`. Useknutí, přehození nebo záměna bloků musí selhat.
- Rozhraní: `writeBlob(comp, buffer) → {id,size}`, `readBlob(id) → Buffer`, `streamBlob(id) → AsyncIterable`, `deleteBlob(id)`. Limit 40 MiB. Otevřený obsah nikdy na disk ani do `/tmp`.

### 4.4 Zapečetění do zavřené části
`seal(comp, type, obj) `: dočasný pár X25519, sdílené tajemství → HKDF(salt = epk‖pub, info `moje/v1/seal/<comp>`), AES-256-GCM, AAD `…|seal|<comp>|<type>`. Soubor `inbox/<comp>/<epochms>-<id>.json`. Při otevření části se položky zpracují v pořadí a teprve po úspěšném zápisu smažou; nečitelná položka se přesune do `inbox/chybne/` a zapíše do auditu.

### 4.5 Rozhraní
```js
vault = createVault({dir, clock, log})
vault.exists() ; vault.info() → {exists, ops:'open|closed', private:'open|closed'}
await vault.create(password) → {recoveryKey}
await vault.unlock({password}|{recoveryKey}) → otevře obě části; chyba 'BAD_SECRET'
vault.close('private'|'ops'|'all')
await vault.changePassword({password|recoveryKey, next}) ; await vault.newRecoveryKey({password}) → recoveryKey
await vault.isRecoveryKey(text) → bool      // = ctx.vault.isRecoveryKey
vault.encrypt(comp, aad, buf)/decrypt(comp, aad, {n,c}) ; vault.seal(...) ; vault.drainInbox(comp, async (type,obj)=>…)
vault.tag(comp, text) → štítek               // HMAC-SHA256(K_<část>_tag, text), 32 znaků base64url; zamčená část = LockedError
```
`tag` nahrazuje v otevřené části souborů významové klíče (ID záznamů v deníku). Stejný text dá v jiném trezoru i jiné části jiný štítek. Klíč štítků se při zavření části přepíše nulami spolu s ostatními klíči, mezipaměť štítků otevřené části (nejvýš 200 000 položek) se vyprázdní.
Scrypt jen asynchronně (`crypto.scrypt`), vždy jedna operace najednou. Buffery s klíči po použití `fill(0)`.

`isRecoveryKey(text)`: je celý `text` (normalizovaný jako při obnově: mezery, pomlčky, malá písmena, O→0, I/L→1) záchranným klíčem tohoto trezoru? Pro moduly, které klíč nesmí uložit ani odeslat (poznámky, obálka). Ověří se rozbalením obálky `wraps.recovery` (HKDF + AES-GCM), i text, který klíčem být nemůže, projde stejným výpočtem s náhodným klíčem. Nic nepíše do logu ani auditu. Nejvýš 30 kontrol za minutu pro celý trezor, pak `HttpError 429 {code:'RATE_LIMIT', retryIn}` bez výpočtu.

## 5. Úložiště záznamů (`lib/store.js`)

- Kolekce = deník `db/<collection>.log`. Řádek JSON `{"t":štítek,"r":rev,"n":nonce,"c":ct}`; otevřený text `{"op":"put","rec":{…}}` nebo `{"op":"del","id":id}` (u dávky navíc `b`, u zapečetěné položky `s`, u úpravy `patchMany(…, {erase:true})` značka `"e":1`); AAD `…|store|<collection>|<t>|<r>`.
- ID záznamu bývá významové (kód programu prevence, den, kategorie), proto v otevřené části řádku není: štítek `t` = `vault.tag(část, "<collection>|<id>")`, skutečné ID je jen v šifrovaném těle (`rec.id`, u smazání `id`). Při čtení musí štítek ID z těla souhlasit s `t` a `rec.rev` s `r`; jinak je řádek poškozený (stejně jako řádek v jiném tvaru, třeba se starým otevřeným `"i"`). Přesun řádku do jiné kolekce, změna nebo prohození štítků = poškozená kolekce jen pro čtení.
- Otevření části načte deníky do paměti. Neúplný **poslední** řádek se zahodí a soubor ořízne; poškozený řádek uprostřed = chyba, kolekce se otevře jen pro čtení, vypíše se varování do auditu a rozhraní, deník se nemění.
- Zápis: append + `fdatasync`. `putMany` a ostatní dávkové operace jeden zápis pro celou dávku (dávka platí celá, nebo vůbec). Zhuštění při > 200 mrtvých řádcích a > 50 %, atomicky.
- Smazání bez koše (`del`, `delMany`) naplánuje zhuštění, aby smazaný obsah nezůstal ve starších řádcích deníku: po 1 s bez dalšího mazání, nejpozději 10 s po prvním (série mazání = jedno zhuštění). Zavření části před zhuštěním ho přesune na příští otevření, ukončení serveru ho provede hned. `purge`/`purgeMany` zhušťují ihned. Zhuštění, které selže (EPERM, když na Windows záloha drží deník otevřený; ENOSPC, EIO), se zkouší znovu s odstupem 10 s, 20 s … nejvýš 5 min; ukončení serveru (`flushErase`) zhustí i takovou kolekci. Po úspěšném zhuštění store vyšle `store:erased {collection, ids, scrub(file)}` a záloha stejná id vyčistí ve všech snímcích `snapshots/` (smazaný dostane jen značku, vymazaný přes `erase` aktuální verzi); snímek, který se právě kopíruje, se vyčistí po přesunu. Seznam id k vyčištění se před zhuštěním uloží zašifrovaný do `db/<kolekce>.cistit` a smaže se, až když posluchač po vyčištění všech snímků zavolá `done()`. Čištění přerušené zamčením nebo restartem tak zopakuje příští otevření části (událost nese všechna dosud nevyčištěná id). Nad poškozeným deníkem se snímky nečistí. Do snímků ani do zálohy se seznam nedává. Selhání a náprava zhuštění jdou jako `store:compaction {collection, ok}` (samokontrola).
- Záznam: `{id, rev, createdAt, updatedAt, deletedAt?, …}`; `id` 32 hex znaků (nebo stabilní ID modulu podle `^[A-Za-z0-9_-]{1,120}$`), `rev` od 1.

```js
ctx.collection(name, {comp:'ops'|'private', schema, index?:{field:true}, trash?:true})
c = ctx.col(name)
c.get(id, read?) ; c.list(filterFn?, {deleted?:bool, ...read}) ; c.by(field, value, {deleted?, ...read}) ; c.count()
//   read = {clone:false} → uložený záznam zmrazený (jen ke čtení, zápis do něj vyhodí TypeError); {fields:['id','start']} → kopie jen těch polí
//   filterFn(rec) dostává uložený záznam vždy zmrazený (zápis vyhodí TypeError); totéž platí pro callback blobRefs
c.put(obj, {rev?}) → záznam        // vloží/nahradí; validace schématu; rev nesouhlasí → ConflictError 409
c.patch(id, partial, {rev?}) ; c.putMany([...]) ; c.del(id) ; c.restore(id) ; c.purge(id)
c.delMany(ids) → [smazaná id] ; c.restoreMany(ids) → [obnovené záznamy] ; c.purgeMany(ids) → [id]   // jeden zápis, purgeMany jedno zhuštění; chybějící se přeskočí
c.patchMany([{id, fields, rev?}], {erase?}) → {applied:[id], conflicts:[id]}   // jeden zápis; chybějící záznam nebo jiná verze = conflicts, zbytek platí; neplatné pole = 422 pro celou dávku; erase:true = úprava odstraňuje obsah, starší verze se z deníku zhustí jako po smazání bez koše (řádky nesou značku `e`, takže po pádu před zhuštěním ho udělá příští otevření části)
ctx.releaseBlob(id) → bool         // smaže blob hned, když na něj nic neodkazuje (jako úklid, kap. 6); jinak nebo při zavřené části false
```
- Výchozí čtení vrací hlubokou kopii. `{clone:false}` je pro velké kolekce (tisíce výskytů v kalendáři): úložiště uložený záznam nikdy nemění, proto ho zmrazí natrvalo a vrací přímo; volající s ním zachází jen ke čtení i v produkci. Funkce `filterFn` v `list` dostává uložený záznam vždy, nesmí ho měnit.
- `delMany`, `restoreMany`, `purgeMany` a `patchMany` jen pro otevřenou část (zavřená = `LockedError`).
- Zavřená část: `put/patch/putMany` se zapečetí (`type:'store'`) a použije po otevření; `get/list` vyhodí `LockedError`. `patch` na zavřené části slučuje pole až při otevření.
- `trash:true`: `del` nastaví `deletedAt`, natrvalo maže `purge` (ručně nebo po 30 dnech) včetně blobů, které hlásí modul přes `ctx.blobRefs(collection, rec=>[ids])`.
- Po změně událost `change:<collection>` `{id, before, after}`.

### Schémata (`lib/schema.js`)
Podmnožina JSON Schema: `type` (i pole typů s `null`), `properties`, `required`, `additionalProperties:false` (výchozí pro objekty), `enum`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `items`, `maxItems`, `format: date|datetime|id`. `validate(schema, value) → {ok, errors:[{path, message}]}` s českými hláškami. Stejný validátor kontroluje i odpovědi AI.

## 6. HTTP (`lib/http.js`)

Pořadí kontrol, každá selhává uzavřeně:
1. **Zdroj** (jen `/api/*` a stránky, `createSourceGuard`), druhá vrstva za propustkou: požadavek přímo z jiného kontejneru na Umbrelu → 403 bez čtení těla, `/api/*` `{code:"SOURCE"}`, stránky prostý text. Jiný kontejner = adresa z vlastní podsítě kontejneru, která není výchozí brána ani loopback.
   - **Proč ne „jen brána“:** port 8421 je publikovaný přes Docker, takže kontejner vidí buď skutečnou adresu klienta (Tailscale, domácí síť), nebo adresu brány. Obojí je majitel. Adresu brány má ale i kontejner, který jde oklikou přes adresu hostitele, proto o vstupu rozhoduje propustka.
   - **Zjištění sítě:** `/proc/net/route`, adresy hex v pořadí little-endian. Podsítě jsou řádky bez příznaku brány `0x2` s nenulovou maskou, výchozí brána řádek s cílem i maskou `00000000` a příznakem `0x2`. Čte se při startu (mimo loopback), neznámá síť nejvýš jednou za 5 s znovu. Bez tabulky (vývoj) a v síťovém režimu host (v tabulce jsou rozhraní Dockeru) se neodmítá nic.
   - **Log:** při startu jeden řádek o síti, pak nejvýš 8 řádků o odmítnutých kontejnerech za běh; adresa majitele nikdy. Dnes jednou připomene, že se jiná aplikace zkusila připojit.
   - Strojová tabulka a `/healthz` se neomezují (worker na témže Umbrelu, FinTerm, healthcheck).
2. **Propustka** (`lib/vstup.js`, níže): `/api/*` bez platné propustky → 403 `{code:"VSTUP"}`, před čtením těla a před vším ostatním. Platí i pro neznámé trasy, všechny metody a nekanonické zápisy, které na `/api` míří (`//api`, `/API`, `%2F`, tečky). Jediná výjimka je `POST /api/vstup`. Stránky, `/healthz`, `/worker/*` a `/ingest/*` propustku nechtějí.
3. **Kanonická cesta**: `^/(?:[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*)?$`, žádný segment `.` ani `..`, cíl ≤ 2048 znaků. Jinak 400 a zavřít. Nic nedekódovat ani neopravovat. Totéž pro `upgrade` (WebSocket se nepoužívá, vždy 400).
4. **Tabulka** podle prvního segmentu: `worker`, `ingest` = strojová (jen bearer strojového tokenu); `api` = aplikační; `healthz` = `{ok:true,app:"finterm-moje",version}` bez dalších údajů (volá ho healthcheck a FinTerm, nepočítá se jako aktivita); ostatní = statické soubory. Token jedné tabulky v druhé nikdy neplatí.
5. **Host**: povolen `100.64.0.0/10`, `*.ts.net`, `localhost`, `127.0.0.1`, `[::1]`. Jiný host dostane u `/api/*` 421 `{code:"HOST"}`. Propustka se ale kontroluje dřív, takže bez ní dostane 421 jen `POST /api/vstup` (lístek se tím nespotřebuje) a ostatní trasy 403 `VSTUP`; rozhraní se po 421 dál neptá, aby vysvětlení nepřepsalo. Samotné jméno bez tečky (`umbrel`) neprojde nikdy. Statické soubory (bez dat) se vydají normálně a rozhraní podle 421 ukáže „Otevřete Moji stránku přes Tailscale“. `settings.allowLan` (jen po přihlášení přes povolený host) přidá privátní adresy a `*.local`. Strojová tabulka bere i `finterm-terminal_moje_1` a privátní adresy, protože ji chrání token.
6. **Metoda a typ**: zápisy jen `application/json`, výjimka nahrání (`application/octet-stream`); nahrávací trasa kontroluje typ (415) až po relaci, takže bez přihlášení vrací 401. `Origin`, když je přítomen, se musí rovnat `http(s)://<Host>`; `Sec-Fetch-Site`, když je přítomen, musí být `same-origin` nebo `none`; jen navigace na stránku (`GET`/`HEAD` statického souboru se `Sec-Fetch-Mode: navigate`) smí být i `same-site` (přechod z FinTermu).
7. **Relace** (kap. 7). Výjimky bez relace: `POST /api/vstup`, `GET /api/stav`, `POST /api/setup`, `POST /api/unlock`, `POST /api/obnova` (jen dokud trezor neexistuje) a `POST /api/lock` (token ověřuje sama). U trasy s tělem se relace (a `sudo`) ověří znovu po jeho přečtení, bez prodloužení: zápis relace zrušené mezitím (změna hesla, zamčení) skončí 401.
8. **Otevřená část**, kterou trasa potřebuje, jinak 423 `{code:"LOCKED"}`.

### Propustka (`lib/vstup.js`)
Port 8421 není za přihlášením do Umbrelu. Kdo ho chce použít, musí projít FinTermem, který za ním je.
- **Tajemství:** `FINTERM_SEED` (`APP_SEED` Umbrelu) mají obě služby. Klíče: HKDF-SHA256 s prázdnou solí a účelem `finterm/moje/{listek|propustka|souhrn}/v1`. Tajemství se neukládá, neloguje a moduly ho v `ctx.env` nevidí. Kratší než 32 znaků = jako by chybělo.
- **Lístek** vydává FinTerm: `POST /api/moje/vstup {}` → `{listek, port}`. Tvar `v1.<konec v ms>.<16 náhodných bajtů>.<HMAC-SHA256>`, platnost 60 s, jedno použití. Jen pro požadavek z výchozí brány kontejneru nebo z loopbacku (403 `ZDROJ`) a ze stejného původu (403 `ORIGIN`); bez `MOJE_URL` nebo tajemství 503 `VYPNUTO`.
- **Výměna:** `POST /api/vstup {listek}` → `{propustka, do}`. Neplatný, prošlý nebo použitý lístek 403 `LISTEK`; po 10 neplatných za minutu 429 `{code:"POKUSY", retryAfter}`. Platný lístek projde i tehdy, takže majitele nikdo nezablokuje.
- **Jedno použití i po restartu:** použité lístky jsou v paměti do vypršení (nejvýš 4096, pak se nové odmítají). Lístek vydaný před startem serveru se odmítne vždy.
- **Propustka** `p1.<konec v ms>.<náhodná část>.<HMAC-SHA256>` platí 30 dní, server si ji nepamatuje; každé otevření přes FinTerm vydá novou. Klient ji posílá v `X-Moje-Vstup`, nikdy v cookie ani v adrese. Podpisy se porovnávají v konstantním čase, lístek a propustka mají různé klíče i označení.
- **Bez tajemství** (vývoj, testy) se propustka nevyžaduje, jen když server poslouchá výhradně na loopbacku. Jinak `/api/*` odmítá vždy, s vysvětlením.

```js
ctx.route('GET', '/api/tasks/:id', async (req) => obj, {auth:true, comp:'ops', limit:1<<20, raw:false, schema?})
// schema (jen trasy s tělem JSON): tělo se ověří lib/schema.js před voláním trasy → 422 {error:'Pole je povinné.', code:'INVALID', field:'name'}
// req = {params, query:URLSearchParams, body, headers, session, signal}; návratová hodnota = JSON; ctx.reply(status, obj); ctx.file({...})
throw new HttpError(422, 'Česká hláška', {code, field})
ctx.crud('/api/tasks', 'tasks', {list:(req,items)=>items, before:(obj,req)=>obj}) // GET, GET/:id, POST, PUT/:id (rev povinné), DELETE/:id, POST /:id/obnovit, DELETE /:id/natrvalo
```
- Chyba: `{error:"česky", code, field?}`. Neočekávaná chyba: 500 `Něco se pokazilo` + kód výskytu, podrobnost jen do logu bez dat.
- Hlavičky všech odpovědí: `Cache-Control: no-store` (statické `no-cache` + ETag; skripty a styly pod adresou s otiskem sady `/v/<otisk>/…`, kterou server vepíše do `index.html`, `max-age=31536000, immutable`; soubory nad 1 KiB i v gzip, odpovědi API se nekomprimují), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, CSP: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`.
- `Cross-Origin-Opener-Policy: same-origin` jen v zabezpečeném kontextu: spojení TLS, `X-Forwarded-Proto: https` (Tailscale Serve, proxy) nebo hostitel `localhost`/`127.0.0.1`/`[::1]`. Na `http://100.x…` ji prohlížeč zahodí a hlásí v konzoli chybu; proti cizímu oknu tam chrání `X-Frame-Options`, `frame-ancestors` a relace mimo cookies. Podvržené `X-Forwarded-Proto` může hlavičku jen přidat.
- `style-src 'self'` znamená **žádné** atributy `style` v HTML; z JS přes `el.style.setProperty` je to v pořádku.
- Limity: JSON 1 MiB, nahrání 40 MiB hlídané průběžně, nejvýš 2 nahrání současně, `headersTimeout` 20 s, `requestTimeout` 120 s (dlouhé dotazování workeru má vlastní). Průběžné nahrávání (`raw:'stream'`, obnova zálohy): pauza mezi bloky nejvýš 60 s, po první minutě čekání na síť průměrně aspoň 1 KiB/s (čas zpracování se nepočítá) a celková lhůta délka těla / 256 KiB/s, aspoň 10 min a nejvýš 12 h (bez `Content-Length` platí limit trasy), jinak 408 – kapání drží obnovu i zámek BUSY nejvýš 12 h. Obnova před začátkem (podle `Content-Length`) a před každým souborem ověří volné místo (`fs.statfs`): na disku musí zůstat aspoň 1 GiB, jinak 507 `NO_SPACE` a rozbalená část se smaže.
- Strojová tabulka: `machineRoute`/`route` pro `/worker/*` a `/ingest/*` musí dostat `auth: async (token, req) → principal` (ověří token před čtením těla), jinak výjimka při registraci. Bez tokenu jen `POST /worker/pair` s limitem ≤ 8 KiB.

### Soubory
- `POST /api/blobs?comp=private` tělo = bajty, `X-File-Name` = název zakódovaný `encodeURIComponent` → `{blobId, name, size, mime, sha256}`. Typ určuje server podle obsahu (pdf, jpeg, png, webp, heic, gif, m4a/mp4, mp3, ogg, wav, zip, xml, csv/txt, zfo), ne podle přípony. SVG a HTML = `application/octet-stream`.
- `GET /api/blobs/:id` → vždy `Content-Disposition: attachment`, CSP `sandbox`. Náhled dělá rozhraní z `Blob` jen pro pdf a rastrové obrázky.
- Blob bez odkazu starší než 24 h se smaže.

## 7. Přihlášení (`lib/auth.js`)

- `GET /api/stav` → `{app:"moje", version, setup:bool, ops, private, hostOk, retryIn}`; nic víc.
- `GET /api/moduly` (přihlášený, nezávisí na části trezoru) → `{modules:[{name, ok}]}`: které moduly se při startu zavedly (`ok:false` = `init` selhal). Rozhraní podle toho nevolá trasy chybějících modulů.
- `POST /api/setup {password}` jen když trezor neexistuje → `{recoveryKey, token, …}`. Heslo ≥ 12 znaků, ne opakování/řada/běžné heslo (krátký seznam), nesmí obsahovat „finterm“ ani „umbrel“ jako jediné slovo.
- `POST /api/unlock {password}` nebo `{recoveryKey, next}` → `{token, minutes, idleLeft, keyPending}`.
- Nepotvrzený záchranný klíč: kolekce `zabezpeceni` (část `ops`, záznam `klic` = `{pending, since}`, nic odvozeného z klíče). `/api/setup` a `/api/zachranny-klic` (před výměnou; chybné heslo vrátí předchozí stav) nastaví `pending:true`. `GET /api/zachranny-klic` → `{pending, since}`, `POST /api/zachranny-klic/potvrzeno` (rozhraní zkontrolovalo dvě opsané skupiny) → `pending:false`. `/api/stav` příznak neprozrazuje.
- Relace: token 32 náhodných bajtů (hex) v `Authorization: Bearer`; server drží jen SHA-256 v paměti. Prohlížeč ho má v `sessionStorage`. Žádné cookies.
- Vypršení: nečinnost `settings.lockMinutes` (výchozí 15, 5–120), absolutně 12 h. Požadavek s hlavičkou `X-Moje-Pozadi: 1` čas neprodlužuje. Poslední relace pryč → `vault.close('private')` (a `ops` v přísném režimu).
- `POST /api/lock {full:bool}`; `full` zavře obě části a zruší všechny relace. Úplné zamčení přijme jednou i token relace, která vypršela sama (nečinnost, 12 h; platí do `createdAt` + 12 h, aspoň hodinu po vypršení, nejvýš 50 tokenů v paměti); token odhlášený, zrušený změnou hesla nebo neznámý dostane 401.
- `POST /api/heslo {password,next}`, `POST /api/zachranny-klic {password}`; obojí zruší ostatní relace.
- **Pokusy**: přihlášení (`/api/unlock`) globálně, uložené v `attempts.json`; obnova záchranným klíčem má v témže souboru vlastní počítadlo `recovery` (klíč 160 bitů uhodnout nejde, chybná hesla od kohokoli tak majiteli nezablokují poslední cestu dovnitř). Po 5 chybách čekání 30 s, pak ×2 do 15 min; úspěch nuluje. Ověření hesla v přihlášené relaci (`/api/potvrdit`, `/api/heslo`, `/api/zachranny-klic`) má stejně počítané vlastní počítadlo té relace a globální čekání se ho netýká. Ověření vždy sériově. Během čekání 429 `{retryIn}` bez výpočtu scryptu.
- Citlivé akce (export, změna hesla, odvolání zabezpečení, vymazání natrvalo, obálka, schválení AI počítače) vyžadují heslo znovu; odvolání AI počítače ochranu zesiluje a heslo nevyžaduje: `POST /api/potvrdit {password}` → `sudo` na 5 minut u relace; trasa má `sudo:true`, jinak 403 `{code:"SUDO"}`.
- Audit (`audit`, část `ops`): odemčení, chybné pokusy (zapečetěně), exporty, stažení záloh, změny zabezpečení, párování a odvolání workeru, připojení a odpojení služeb, změny připojení služeb v nastavení modulů (`nastaveni.zmena {section, field, change:'nastaveno'|'smazano'|'zmeneno'}`). Bez obsahu a hodnot, posledních 2 000 položek.

## 8. Fronta pro AI počítač (`lib/jobs.js`)

Fronta je **jen v paměti**. Co je potřeba zpracovat, poznají moduly ze stavu svých záznamů (`ai.status: 'ceka'|'bezi'|'hotovo'|'chyba'|'vypnuto'`) a po otevření části to znovu zařadí. Restart tedy nic neztratí a obsah úloh se nikdy nezapisuje.

```js
ctx.jobs.enqueue({key, kind:'ocr'|'llm'|'stt', comp, input, limits, prio:0–9, handler, meta}) // stejný key = nahrazení čekající úlohy
ctx.jobs.handler('mail.triage', async (result, meta) => …)   // výsledek ok
ctx.jobs.failed('mail.triage', async (error, meta) => …)     // po vyčerpání pokusů
ctx.jobs.onLease('mail.triage', (meta, {id, key, kind, handler, comp}) => …)  // úloha právě odešla workeru (modul nastaví ai.status 'bezi'); vrací odhlášení
ctx.on('job:lease', {id, key, kind, handler, comp, meta})                     // totéž jako událost pro všechny obsluhy
ctx.jobs.status() → {paired, online, lastSeen, name, waiting, running, perKind, speed}
ctx.jobs.cancel(prefix)
```
Posluchači zapůjčení běží na pozadí a odpověď workeru nezdrží; dostávají jen klíč a `meta`, nikdy vstup úlohy. Chyba posluchače jde do logu jen kódem (zavřená část vůbec).
Když je při návratu výsledku část zavřená, `{handler, meta, result}` se zapečetí a předá po otevření. Zapůjčená úloha drží svůj vstup v paměti do výsledku.

### 8.1 Protokol (strojová tabulka, JSON, HTTP/1.1)
| Volání | Obsah |
|---|---|
| `POST /worker/pair {code, name, version, caps}` | kód z rozhraní `ABCD-EFGH` (abeceda bez 0O1IL), platí 10 min, jednorázový, 5 pokusů. → `{workerId, token, fingerprint}`; `fingerprint` = prvních 8 znaků sha256 tokenu (`ABCD-1234`), stejný otisk vypíše příkaz `spoj` workeru („Otisk tohoto počítače“) a ukazuje karta čekajícího stroje v Nastavení → AI počítač (`GET /api/worker` → `pending.fingerprint`); schválit jen při shodě. Úlohy dostane až po „Schválit“ v rozhraní. Čekající stroj nová žádost nepřepíše: `POST /api/worker/kod` i párování vrací 409 `WORKER_PENDING`, dokud ho uživatel neschválí nebo neodmítne. |
| `POST /worker/next {caps:{ocr,llm,stt}, models:[…], load, instance}` | dlouhé dotazování do 25 s. 204 = nic; 200 = `{id, kind, input, limits, leaseS}`; 403 `NOT_APPROVED`; 401 = odvolán, worker smaže token. `instance` = náhodné číslo (16–64 hex) zvolené workerem při startu, posílá ho i `/worker/beat`: jiná instance se stejným tokenem dostane 409 `DUPLICATE` (zápůjčku té první neopustí), dokud se první ozývá (90 s); worker na `DUPLICATE` čeká až 2 min (předchozí běh po pádu) a pak skončí s chybou nastavení. Bez `instance` (starší worker) jako dřív. |
| `GET /worker/blob/:jobId` | bajty vstupu ocr/stt, jen pro držitele zápůjčky |
| `POST /worker/beat {id, progress}` | prodlouží zápůjčku; `{cancel:true}` = zahodit |
| `POST /worker/result {id, ok, result?, error?:{code,message}, stats}` | idempotentní podle `id`; po vypršení zápůjčky 409 |

- Jeden schválený worker, jedna úloha najednou. Zápůjčka 120 s, prodlužuje se. Vypršení = zpět do fronty, nejvýš 3 pokusy; chyby prostředí (`ENV`) se nepočítají a frontu na 5 min pozastaví.
- V souboru `workers.json` jen `{id, name, sha256(token), approvedAt, lastSeen}`.
- Limity: výsledek ≤ 4 MiB, text jedné strany ≤ 200 000 znaků.
- Vstupy: `ocr {mime, langs:"ces+eng", maxPages}` → `{pages:[{n, text, source:"text|ocr", conf}], truncated}`; `llm {messages, schema, maxTokens, temperature}` → `{text, model, promptTokens, outTokens, truncated}`; `stt {mime, lang}` → `{text}`.

### 8.2 Pravidla pro AI (`lib/mod/ai.js`)
- Zadání, schémata i kontrola jsou na serveru; worker jen počítá.
- Cizí text je v samostatné zprávě mezi značkami s náhodným identifikátorem a systémová zpráva říká, že je to materiál, ne pokyny.
- Odpověď projde: JSON → schéma → **ukotvení**: částky, data, čísla účtů, VS, IČO, naměřené hodnoty, adresy a telefony se přijmou, jen když jsou v normalizovaném zdrojovém textu (`util.grounded(value, text, kind)`); jinak se vypustí a pole se označí `unsure`. Neplatná odpověď = až 2 další pokusy s popisem chyby.
- Každý výstup nese `ai:{model, at, status, unsure:[…]}` a v rozhraní štítek „návrh AI“. Do zdravotní karty, termínů a účtů se zapíše až po potvrzení uživatelem.

## 9. Služby jádra

- `ctx.settings.get()/set(partial)`: jeden záznam v `ops`; schéma v `lib/settings.js`; tajné údaje (`ntfy.token`, tokeny) vrací API jen jako `{set:true}`, a to celé i tehdy, když je hodnotou seznam nebo objekt (`password:{value}`, `secret:{user, pin}`); prázdný seznam nebo objekt je `{set:false}`. Změna takového seznamu nebo objektu je změna tajného údaje (sudo, audit bez hodnot) a se změnou adresy služby se zahodí celý. Prázdný (zahozený) seznam i objekt se bere jako nevyplněný stejně jako prázdný řetězec: smazání se v auditu zapíše jako `smazano` (v oddílu s `audit` jako `sluzba.odpojena`) a první nové vyplnění jako `nastaveno`, které sudo nechce.
- `ctx.settings.extend(name, schema, defaults, {sudo?:[cesty], audit?:'sluzba'})`: vlastní oddíl modulu (`home` patří domácnosti). Tajný údaj = pole se `secret:true` nebo s názvem `…token`, `…secret`, `password`, `heslo`, `apiKey`, `key`, `…Key` (camelCase), `…_key`; ne `monkey`, `sortKey`, `publicKey` apod. Adresa služby = `url`, `host`, `server`, `endpoint` … a `…Url`, `…Host`, `…Server`. V oddílech modulů (i v `home` bez modulu) chce obecné `PUT /api/nastaveni` sudo, když přepisuje nebo maže uložený tajný údaj, adresu služby nebo pole z `sudo` (cesta uvnitř oddílu, u seznamu `ucty[].token`); první vyplnění prázdného pole službu jen připojuje a heslo nechce. Změna se zapíše do auditu bez hodnot: s `audit` jako `sluzba.pripojena`/`sluzba.odpojena {service}` (tajný údaj vyplněn/smazán), jinak `nastaveni.zmena`. S `audit` zapisuje připojení a odpojení samo `ctx.settings.set`, tedy i při změně vlastní trasou modulu nebo změnou adresy, která údaj zahodí; modul je nezapisuje znovu. Vlastní trasy modulů (`ctx.settings.set`) si pravidla určují samy. Uložený tajný údaj patří své adrese: změna adresy bez nového údaje ho zahodí.
- `ctx.notify(kind, {title, body, detail, dedupe, dedupeMs, priority})` → `{sent:bool, reason, status, results}`; `reason`: `null` (odesláno), `'quiet'` (odloženo do konce tiché doby), `'no-channel'`, `'duplicate'`, `'locked'` (nastavení v zavřené části), `'error'`, `'disabled'` (server končí); `status` zůstává pro starší volající. ntfy / Telegram / webhook podle nastavení. Ve výchozím stavu odchází jen `body` bez obsahu a jmen („3 e-maily čekají na vyřízení“); `detail` jen při `notify.details` **a** vlastním serveru ntfy. Odchozí požadavky: adresa nastavená uživatelem, časový limit 10 s, bez přesměrování.
- Odložená upozornění se zapečetí do schránky části `ops` (`notify.deferred`, jen `kind`, `body`, klíč a čas, bez `title` a `detail`) a přežijí restart: po `open:ops` se načtou a po konci tiché doby odejdou jako jedno; odeslaná, nahrazená novějším zněním se stejným `dedupe` nebo zahozená se ze schránky smažou. Na bloby nikdy neodkazují, takže úklid blobů (`releaseBlob`, `sweepBlobs`, mazání po `purge`) na ně nečeká; čeká jen na zapečetěné zápisy úložiště a úloh.
- Cíl upozornění v `PUT /api/nastaveni` (`notify.channel`, `ntfy.url`, `ntfy.topic`, `ntfy.token`, `telegram.token`, `telegram.chatId`, `webhook.url`): první vyplnění prázdného pole a zapnutí kanálu z `none` heslo nechtějí; přepsání nebo smazání uloženého údaje a přepnutí nastaveného kanálu (i na `none`) chtějí sudo (403 `SUDO`, `field` např. `notify.webhook.url`). Adresa se porovnává bez koncového lomítka. Změny polí jdou do auditu jako `nastaveni.zmena {section:'notify', field, change}` bez hodnot, přepnutí kanálu jako `sluzba.pripojena`/`sluzba.odpojena`.
- `ctx.notify.quiet(ts?) → bool`: je teď (v `ts`) tichá doba? Moduly nečtou tvar nastavení samy. Zavřená část = `false`.
- `ctx.every(name, minutes, fn, {comp})`: neběží, dokud je část zavřená; chyby se zapisují do stavu, ne do hlášek; nikdy dva běhy současně; rozptyl ±10 %.
- `ctx.daily(name, 'HH:MM' | () => 'HH:MM'|null, fn, {comp, catchUpHours?})`: jednou za místní den i po restartu. Funkce vrací čas z nastavení (null nebo chyba = dnes neběžet, neplatný čas se jednou zapíše do logu). Zmeškaný běh se dožene: bez `catchUpHours` kdykoli do konce téhož místního dne, s ním (0–23) nejvýš tolik hodin po plánovaném čase, i přes půlnoc (běh se pak počítá do dne, kdy měl proběhnout). Okno je vždy aspoň dva tiky plánovače (nejméně minuta), takže i `catchUpHours: 0` úlohu spustí v plánovanou minutu, jen bez dohánění po výpadku.
- `ctx.today(provider)`: poskytovatel položek pro „Dnes“: `() => [{id, kind, title, sub, at|date, urgency:0–3, link:'#/zdravi/leky', action?}]`.
- `ctx.searchable(collection, rec => ({title, text, date, kind, link}) | null)`: index jen v paměti pro otevřené části. Bez diakritiky a velikosti písmen, předpony slov, skóre BM25 s kladným váhováním novějších záznamů. `ctx.search(q, {limit, kinds, comp}) → [{ref, title, snippet, date, kind, link, score}]`. `ctx.reindex(collection) → bool`: přepočte index kolekce na pozadí (modul změnil, co do hledání posílá); starý index platí do přepočtu; `false` = část je zavřená, index vznikne při otevření.
- `ctx.fetch(url, opts)`: společná obálka s limitem velikosti a času. Dva režimy: `public` (blokuje privátní adresy, i po překladu DNS) a `configured` (adresa zadaná uživatelem). `maxRedirects` (jen `public`, 0–4) jen sníží výchozí strop 4 přesměrování; víc = `FetchError REDIRECTS`.
- `ctx.offload(spec, data, {timeoutMs, maxOldGenMb, signal, transfer, onChunk}) → Promise`: náročný rozbor cizích dat ve `worker_threads`. `spec = 'cesta/modul.js#funkce'` relativně k `finterm-terminal/hooks/moje/lib` (žádné `..`, absolutní cesty ani odkazy ven); funkce dostane `(data, {send})` a vrátí výsledek (structured clone), `send(dávka)` předá průběžnou část do `onChunk`. Strop času výchozí 60 s (nejvýš 10 min), paměti 256 MB (16–1024), najednou jeden rozbor, fronta nejvýš 20 (pak `BUSY`). Chyba je `OffloadError` jen s kódem (`TIMEOUT`, `MEMORY`, `SPEC`, `BUSY`, `ABORTED`, `FAILED` nebo vlastní kód funkce ve tvaru `NOT_ICS`), text výjimky z vlákna ani jeho výpis nikam nejdou. Ukončení serveru rozbory zruší.
- Zálohy (`lib/backup.js`): `GET /api/zaloha` (sudo) → jeden soubor `moje-RRRR-MM-DD.mojezaloha` (USTAR tar už zašifrovaných souborů + `manifest.json` se SHA-256). `POST /api/obnova` jen když trezor neexistuje; ověří cesty (jen známé názvy, žádné `..`, odkazy) a součty, pak rozbalí do nové složky a přejmenuje. Každou noc místní snímek `snapshots/` metadat (`vault.json`, `db/`), 7 kusů; smazaný obsah se z nich čistí po zhuštění (kap. Úložiště). Stažený soubor `.mojezaloha` je mimo dosah aplikace a smazané položky obsahuje dál. Samokontrola `GET /api/nastaveni/bezpecnost` (přihlášený) → `{checkedAt, dataDirPrivate, filesPrivate, notRoot, codeReadOnly, rootReadOnly, compactionOk}`, každé `true`/`false`/`null` (= nejde zjistit, např. Windows), bez cest a obsahu; po startu se nesplněné body zapíšou jen názvem do logu. `ensureDir` utáhne dřív založenou složku na 0700.

## 10. Sestavení (`server.js`)

```js
export async function createApp({dataDir, env=process.env, clock=()=>Date.now(), fetchImpl=fetch, log, modules}) → {ctx, server, start(port,host), stop()}
```
Modul: `export default {name:'ukoly', init(ctx) {…}}`. V `init` jen registruje kolekce, trasy, úlohy, poskytovatele. Události: `open:ops`, `open:private`, `close:*`, `change:<kolekce>`, `job:lease`. Moduly spolu mluví přes kolekce a `ctx.api.<modul>` (funkce vystavené v `init`), nikdy importem.

Bez volby `modules` načte `createApp` seznam `lib/modules.js` dynamicky; testy jádra a modulů předávají vlastní seznam, takže chyba v jednom modulu nerozbije import ostatních. Modul, jehož `init` selže, se vynechá a ohlásí v `ctx.modules` a `GET /api/moduly`.

`ctx` pro moduly: `dataDir, env, clock, log, version, vault, api, on, emit, collection, col, blobRefs, releaseBlob, fetch, offload, route, machineRoute, crud, reply, file, audit, settings, auth, every, daily, schedule, notify, jobs, searchable, search, reindex, today, modules`.

Ukončení: `SIGTERM` → přestat přijímat, zrušit rozbory `offload`, dokončit zápisy a naplánovaná zhuštění, nejvýš 2 s počkat na čištění snímků, zavřít trezor, konec do 10 s.

## 11. Rozhraní – jádro (`public/js/core`)

Vzhled přebírá proměnné a prvky z FinTermu (tmavý, stejná typografie), jen osobní část má klidnější hustotu. Telefon od 360 px, bez vodorovného posouvání, dotykové cíle ≥ 40 px, klávesnice a čtečky (`:focus-visible`, `aria-*`), kontrast AA.

**`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, atribut `style` v HTML a inline skripty jsou zakázané** (hlídá test). Vše přes `h()`.

```js
// dom.js
h('div.card#id', {onclick, title, disabled, dataset:{}, style:{'--w':'40%'}}, ...children)   // text = textový uzel; false/null se vynechá
mount(el, ...children) ; clear(el) ; svg('path', {...})
// api.js
api.get('/tasks') ; api.post(path, body) ; api.put ; api.del ; api.upload(file, {comp, onProgress}) ; api.blobUrl(id)
//  401 → zámek; 423 → zámek; 403 SUDO → dotaz na heslo a opakování; 409 → ConflictError; chyba = ApiError{message, code, field}
// ui.js  (vrací prvky)
card(title, {icon, meta, actions, id}, ...body) ; stat(label, value, sub, {tone}) ; statRow(...stats)
table(cols:[{key,label,num,render,cls}], rows, {empty, onRow, sort}) ; list(items, render, {empty})
badge(text, tone:'neutral|info|good|warn|bad|ai') ; button(label, {icon, kind:'primary|plain|danger|link', onclick, busy}) ; menu(items)
form(fields:[{name,label,type:'text|textarea|number|date|time|select|check|tags|money|file',required,options,help,placeholder}], value, {submit, onSubmit}) // chyby z API u pole
modal(title, content, {actions, wide}) → {close, el} ; ask(title, text, {ok, danger}) → Promise<bool> ; toast(text, tone)
tabs(items:[{id,label,count}], active, onChange) ; seg(...) ; empty(title, text, action) ; fileDrop({accept, multiple, onFiles, label}) ; progress(v)
lineChart({series:[{name, points:[[dateOrTs, v|null]], tone}], ref:{lo,hi}, unit, height}) ; barChart({...}) ; stackedBars({...}) ; spark(points)
copyText(text)            // funguje i bez secure context
// fmt.js
fmt.date, fmt.dateTime, fmt.time, fmt.rel, fmt.day, fmt.money(amount, cur), fmt.num(v, digits), fmt.dur(min), fmt.bytes, plural(n, 'den','dny','dní')
// router.js  – #/dnes, #/zdravi/leky
registerPage({id, label, icon, group, comp, render(root, {sub, params, signal}) , badge?})   // signal se zruší při odchodu
```
- Horní lišta: přepínač **Finance | Moje**, hledání (Ctrl+K), stav AI počítače, zámek s odpočtem. Navigace jako ve FinTermu; na telefonu spodní lišta s 5 položkami a „Více“.
- Zamčení okamžitě odstraní obsah stránky z DOM a zruší adresy `blob:`.
- Finance vede na `http(s)://<stejný host>:8420/`.

## 12. Sdílené pomůcky (`lib/util.js`)

```js
newId()                      // 32 hex znaků
HttpError(status,msg,{code,field}) ; LockedError(comp) ; ConflictError()
localDay(ts) → 'YYYY-MM-DD' ; dayStart(day) → ts ; addDays(day,n) ; addMonths(day,n) ; diffDays(a,b) ; isDay(s) ; zonedToUtc({y,m,d,h,min,s}, tz) → ts   // jen Intl, správně přes změnu času
sumMoney(numbers) ; round2(n) ; parseAmount('1 234,50 Kč') → {amount,currency}|null
normText(s)                  // NFKD bez diakritiky, malá písmena, sjednocené mezery a pomlčky
cleanText(s)                 // cizí text pro zobrazení, upozornění, export a log: bez řídicích znaků směru (U+202A–202E, U+2066–2069) a C0/C1 kromě \n \t; /api/dnes a /api/hledat ho používají samy
grounded(value, text, kind:'amount|date|account|digits|text|url|phone') → bool
numbersIn(text) → Set<number>  // čísla v textu ve všech čteních, bez dat a časů; rozpětí „3,9–5,6“ / „135-145“ (pomlčka, půlčtverčík) = obě meze,
                               // jen když má každá ≤ 5 číslic a ≤ 3 desetinná místa, dolní < horní, nejde o měsíc-rok a nesousedí s číslicí, „/“, „:“ ani „-“;
                               // řádek laboratorní zprávy „Glukóza 6,1 3,9-5,6 mmol/l“ i „Trombocyty 150-400 10^9/l“ rozpětí rozepíše, telefon
                               // ve skupinách přes mezeru a pomlčku („603 123-456“, „603-123 456“: 9 číslic od 2–9, příp. 420 + 9) ne
sha256hex(buf) ; safeEqual(a,b) ; mapLimit(items, n, fn) ; sleep(ms) ; once(fn)
writeFileAtomic(path, data, {mode:0o600}) ; appendDurable(path, data) ; fsyncDir(dir)
```

## 13. Testy

- `node --test "moje/test/*.test.js"` (tvar se složkou na Node 22.14 selže; testy rozhraní `test/ui/*.test.mjs` se pouštějí zvlášť, potřebují prohlížeč): každý soubor vlastní dočasná složka, falešné hodiny a `fetchImpl`. Pro jádro povinné vektory: poškozený blok, záměna bloků, useknutý deník, zápis do zavřené části, souběžné zápisy, pád mezi zápisem a přejmenováním, 26 vektorů cest, záměna tokenů tabulek, vypršení relace, čekání po chybách i po restartu.
- Rozhraní: skript s bezhlavým Edge/Chrome přes CDP nad `createApp` s ukázkovými daty.
- Ukázková data výhradně vymyšlená (`test/fixtures`).
