# Moje – bezpečnost

Moje je soukromá část aplikace FinTerm. Tady se dočtete, co chrání, jak to dělá a co neumí. První čtyři části jsou psané běžnou řečí,
technické podrobnosti jsou v části 5.

## Obsah

1. [Ve zkratce](#1-ve-zkratce)
2. [Co byste měli udělat vy](#2-co-byste-měli-udělat-vy)
3. [Co je vidět bez hesla](#3-co-je-vidět-bez-hesla)
4. [Před čím Moje nechrání](#4-před-čím-moje-nechrání)
5. [Jak je to udělané](#5-jak-je-to-udělané)
6. [Co odchází z Umbrelu ven](#6-co-odchází-z-umbrelu-ven)
7. [Zbytková rizika a rozhodnutí](#7-zbytková-rizika-a-rozhodnutí)

---

## 1. Ve zkratce

- **Data jsou na disku zašifrovaná** a otevře je jen vaše heslo nebo záchranný klíč. Kdo ukradne disk nebo zálohu, bez nich obsah nepřečte.
- **Heslo ani záchranný klíč se nikam neukládají** v čitelné podobě a nikdo vám je neobnoví.
- **Ke vstupu vedou dva zámky:** vstup přes FinTerm a vlastní heslo do Moje. Hlavní je heslo.
- **Moje se otevírá přes Tailscale.** Z domácí sítě je ve výchozím nastavení zavřená a na internet ji nevystavujte.
- **Moje neodesílá e-maily, neplatí a nic nemaže u cizích služeb.** Z připojených účtů čte. Jediná výjimka je koncept
  odpovědi, který po vašem kliknutí uloží do složky Konceptů ve schránce IMAP.
- **Nechrání před tím, kdo ovládá běžící Umbrel** nebo vaši odemčenou obrazovku.

### Dva zámky

| Zámek | Jak funguje | Co chrání |
|---|---|---|
| **1. Vstup přes FinTerm** | FinTerm je za přihlášením do Umbrelu. Když v něm přepnete na **Moje**, dostane váš prohlížeč propustku na 30 dní. Bez ní Moje neodpoví na žádný dotaz na data a nedovolí ani založit nebo zkoušet heslo. | aby se k zadávání hesla nedostal kdokoli v síti |
| **2. Heslo do Moje** | Otevírá šifrovaný trezor. Propustka ho nenahrazuje. | samotná data, i když první zámek selže |

Propustka je něco jako vstupenka do budovy: pustí vás ke dveřím, ale trezor za nimi neotevře.

### Proč je Moje na jiném portu

Moje běží na portu 8421, finanční část na portu 8420. Je to schválně. Finanční stránky načítají grafy od TradingView, tedy cizí program,
který Umbrel ani FinTerm nemá pod kontrolou. Prohlížeč stránky na různých portech odděluje, takže se cizí program z finanční části
k obsahu Moje ani k jejímu heslu nedostane. Každá část navíc běží ve vlastním kontejneru a vidí jen svou složku s daty.

Má to i druhou stranu, o které je dobré vědět:

- **Port 8421 není za přihlášením do Umbrelu.** Umbrel ho umí postavit jen před jeden port aplikace, a to je 8420. Na portu 8421 ho nahrazuje propustka.
- **Port 8421 jede přes obyčejné `http`**, i když si pro FinTerm zapnete v Umbrelu HTTPS. Přes Tailscale je spojení přesto šifrované.
  V domácí síti mimo Tailscale šifrované není.

### Dvě části trezoru

| Část | Co v ní je | Kdy je otevřená |
|---|---|---|
| **Soukromá** | zdraví, dokumenty, datová schránka, pohyby na účtech, poznámky, majetek, obálka pro blízké, dotazy ze Zeptat se | jen dokud jste přihlášení |
| **Provozní** | pošta, kalendář, úkoly, termíny, cesty, data z náramku, ruční měření, účty k úhradě, měsíční součty výdajů, nastavení, přístupy k připojeným službám, záznam přístupů | od prvního odemčení do restartu nebo do **Zamknout úplně** |

Provozní část zůstává otevřená proto, aby Moje mohla načítat poštu a posílat připomínky, i když se zrovna nedíváte.
Nechcete-li to, zapněte **Nastavení → Zabezpečení → Přísný režim**. Zavře ji při každém zamčení.

## 2. Co byste měli udělat vy

1. **Silné heslo**, které nepoužíváte nikde jinde. Nejlépe několik nesouvisejících slov, uložené ve správci hesel.
   Na něm stojí ochrana ukradeného disku i záloh.
2. **Záchranný klíč mimo Umbrel**, vytištěný na bezpečném místě. Do obálky pro blízké napište jen, kde leží.
3. **Přihlášení do Umbrelu nechte u FinTermu zapnuté.** umbrelOS ho dovoluje v nastavení aplikace vypnout (volba „Require Umbrel login“). Kdo ho vypne, vypne i první zámek Moje:
   propustku pak dostane každý, kdo se k FinTermu dostane po síti. Zbude jen heslo.
4. **Heslo založte hned po aktualizaci.** Do té doby Moje nechrání nic než první zámek.
5. **Dvoufázové ověření** zapněte v Umbrelu i v účtu, kterým se přihlašujete do Tailscale. Kdo ovládne účet Tailscale, dostane se
   k přihlašovací stránce Umbrelu i na port 8421.
6. **Otevírejte FinTerm i Moje přes Tailscale.** Porty 8420 a 8421 nikdy nezpřístupňujte z internetu, ani přesměrováním na routeru.
7. **Přístup z domácí sítě** zapínejte, jen když ho opravdu potřebujete. Hesla pak může zkoušet i zařízení v domácí síti, které projde prvním zámkem,
   a spojení tam jde odposlechnout i s heslem.
8. **Cizí nebo půjčený počítač** pro Moje nepoužívejte. Když už musíte, otevřete anonymní okno a po skončení ho zavřete. Propustka jinak v prohlížeči zůstane.
   Před prodejem telefonu nebo počítače smažte data prohlížeče.
9. **Zálohy stahujte mimo Umbrel** a staré soubory `.mojezaloha` mažte. Zůstává v nich i to, co jste v Moje už smazali.
10. **Neodinstalujte FinTerm bez zálohy.** Smažou se i všechna osobní data z Moje.
11. **U AI počítače porovnejte otisk**, než klepnete na **Schválit**. Použijte vlastní počítač, ne firemní, se šifrovaným diskem.
    Když ho ztratíte, hned zvolte **Odvolat**.
12. **Zamykejte telefon i počítač.** Odemčená obrazovka s otevřenou částí Moje ukáže všechno.
13. **Instalujte na Umbrel jen aplikace, kterým věříte.** Všechny běží na stejném stroji jako vaše data.
14. **Sdílení FinTermu si rozmyslete.** S kým aplikaci v Umbrelu sdílíte, ten projde prvním zámkem. Heslo do Moje mu neříkejte.
15. Občas se podívejte na **Nastavení → Zabezpečení → Záznam přístupů** a na kartu **Samokontrola** v **Nastavení → O aplikaci**.

**Pokud máte podezření, že někdo zná vaše heslo:** změňte ho, vytvořte nový záchranný klíč (obojí v **Nastavení → Zabezpečení**)
a smažte starší stažené zálohy. Ty totiž jdou dál otevřít starým heslem; platí to i pro starší zálohy celého Umbrelu.

## 3. Co je vidět bez hesla

### Přes síť

Kdo dosáhne na port 8421, ale nemá propustku, zjistí jen to, že na Umbrelu běží Moje a v jaké verzi. Místo dat uvidí
obrazovku „Otevřete Moje přes FinTerm“. Kód stránky je veřejný.

Kdo propustku má, uvidí navíc přihlašovací obrazovku. Ta prozradí, zda už je trezor založený, zda jsou jeho části otevřené
a jestli se zrovna čeká po chybných heslech.

### Na disku a v zálohách

Kdo se dostane k souborům na disku, ve stažené záloze nebo v záloze Umbrelu, obsah záznamů bez hesla nepřečte.
Některé vedlejší údaje ale čitelné zůstávají:

| Co je vidět | Co z toho jde poznat |
|---|---|
| názvy souborů s kolekcemi, například `mails.log` nebo `documents.log` | které stránky používáte |
| počet řádků, jejich délka a čísla verzí | zhruba kolik záznamů máte, jak jsou velké a kolikrát se měnily |
| velikost nahraných souborů a do které ze dvou částí patří | kolik jich je a jak jsou velké, ne co obsahují ani jak se jmenují |
| čas v názvu souborů čekajících na zpracování a technický druh zápisu | kdy do zavřené části něco přibylo |
| názvy denních úloh a den, kdy naposledy běžely (`scheduler.json`) | které funkce Moje používá a kdy naposledy běžela |
| jméno AI počítače a kdy byl schválen a naposledy připojen (`workers.json`) | jak se počítač jmenuje a kdy pracoval |
| počítadlo chybných pokusů (`attempts.json`) | že někdo zkoušel heslo |
| datum založení trezoru (`vault.json`) | jak dlouho Moje používáte |
| časy změn souborů | kdy jste s Moje pracovali |

**Čitelná nejsou** označení záznamů, texty, jména, částky, data uvnitř záznamů ani názvy nahraných souborů. Token AI počítače je na disku jen jako otisk,
ze kterého ho nejde získat zpět.

Tohle všechno platí pro část Moje. **Data finanční části (portfolio, deník, nastavení) na disku šifrovaná nejsou**, PIN portfolia chrání jen přístup přes FinTerm.

## 4. Před čím Moje nechrání

- **Kdo ovládá běžící Umbrel** (správce, root, napadený systém), dostane se k datům, dokud je Moje otevřená. Může také podstrčit
  upravenou verzi, která si počká na vaše heslo.
- **Kdo má vaši odemčenou obrazovku** nebo napadený prohlížeč či telefon, vidí totéž co vy.
- **Kdo odposlouchává domácí síť**, když se tam připojujete mimo Tailscale.
- **Ztráta hesla i záchranného klíče** znamená ztrátu dat. Žádná zadní vrátka neexistují.
- **Odinstalování FinTermu** smaže data obou částí. Vrátí je jen zálohy uložené jinde.
- **Zkopírovaný nebo vytištěný obsah.** Co zkopírujete do schránky, vytisknete nebo stáhnete, je mimo ochranu Moje.
- **Správce AI počítače** může číst úlohy, které jím procházejí.
- **Zásah do souborů na disku nebo v záloze.** Kdo smí zapisovat do datové složky nebo upraví soubor zálohy, může vrátit starší verzi dat
  nebo podstrčit nový záznam. Existující záznamy tak nepřečte ani nepřepíše po částech, ale Moje zásah nemusí poznat.
  Obnovujte proto jen zálohy, které jste celou dobu měli u sebe.
- **Porucha disku.** Místní snímky leží na stejném disku. Pomůže jen záloha uložená jinde.

## 5. Jak je to udělané

### Vstup přes FinTerm

- **Lístek.** Když ve FinTermu přepnete na Moje, vydá vám jednorázový lístek. Platí minutu a jen pro požadavek, který do FinTermu přišel přes bránu
  Umbrelu a z jeho vlastní stránky. Prohlížeč ho předá v adrese za znakem `#`, takže se na server neposílá jako součást adresy, a Moje ho z adresy i z historie karty hned odstraní.
- **Propustka.** Moje lístek ověří a vymění za propustku. Platí 30 dní a každý další přechod z FinTermu vydá novou. Prohlížeč ji má uloženou jen pro adresu
  Moje (`localStorage`, položka `moje.vstup`) a posílá ji v hlavičce `X-Moje-Vstup`. V cookie není, protože cookies by z téže adresy dostávaly i ostatní aplikace na Umbrelu.
- **Bez propustky** odmítne Moje každý dotaz na data (`/api/*`) dřív, než přečte jeho obsah. Jediná výjimka je výměna lístku. Po 10 neplatných lístcích
  za minutu začne další neplatné odmítat s výzvou k čekání; vás platný lístek pustí i tehdy.
- **Klíče** pro lístek, propustku a pohyb portfolia si obě části odvozují samy z tajemství, které Umbrel přiděluje aplikaci (`APP_SEED`, HKDF-SHA256). Neukládají ho ani nezapisují do logu.
  Když ho Moje nedostane, data nevydá nikomu.
- **Co o sobě obě části vědí.** FinTerm zjišťuje, zda Moje běží a v jaké verzi. Moje si od FinTermu bere jen denní změnu portfolia v procentech, čas výpočtu a zkratku měny.
  Hodnotu ani pozice nedostane. Vypnout to jde v **Nastavení → Upozornění**.

### Šifrování

- Při založení trezoru vznikne náhodný hlavní klíč (256 bitů). Na disku je jen zabalený dvakrát: heslem a záchranným klíčem.
- Klíč z hesla se počítá funkcí scrypt (N = 2^17, r = 8, p = 1, náhodná sůl). Zkoušení hesel je proto pomalé a náročné na paměť i pro toho, kdo má ukradený disk.
- Záchranný klíč má 160 náhodných bitů a uhodnout nejde. Klíč z něj se odvozuje přes HKDF-SHA256.
- Každá část trezoru má vlastní klíče. Záznamy i soubory šifruje AES-256-GCM, který zároveň pozná poškození nebo úpravu.
  Soubory se šifrují po blocích 64 KiB, každý soubor vlastním klíčem.
- Zápis do zavřené části (například faktura z pošty, když jste odhlášení) se zašifruje veřejným klíčem části (X25519). Přečíst ho jde až po odemčení.
- Místo označení záznamu je v souboru štítek spočítaný tajným klíčem (HMAC-SHA256), takže z něj nejde poznat, o jaký záznam jde.
- Klíče jsou jen v paměti serveru a při zamčení se přepíší.

### Přihlášení heslem

- Heslo musí mít aspoň 12 znaků. Moje odmítne opakování, řady z klávesnice a běžná slova.
- Po 5 chybných pokusech se čeká 30 sekund, pak vždy dvojnásobek až do 15 minut. Počítadlo přežije restart.
  Záchranný klíč má vlastní, takže vás cizí pokusy s heslem o tuto cestu nepřipraví.
- Přihlášení je v prohlížeči uložené jen pro danou kartu. Cookies se nepoužívají, server zná jen otisk tokenu.
  Končí po nečinnosti (výchozí 15 minut) a nejpozději po 12 hodinách.
- Citlivé kroky chtějí heslo znovu a potvrzení platí 5 minut: například stažení zálohy, otevření obálky, připojení schránky IMAP nebo Googlu,
  schválení AI počítače, změna cíle upozornění nebo povolení domácí sítě.
- Změna hesla a nový záchranný klíč odhlásí všechna ostatní okna. Propustky tím nekončí.
- Záznam přístupů drží posledních 2 000 událostí. Je v něm, co se stalo a kdy, nikdy obsah. Samotný vstup přes FinTerm v něm není, jen odemykání heslem a změny.

### Síť

- **Povolené adresy.** Rozhraní vydá data jen na adresách Tailscale (`100.64.0.0/10`, `*.ts.net`) a na samotném Umbrelu (`localhost`).
  Adresy domácí sítě přibudou, až když je povolíte. Jde o kontrolu adresy, kterou uvádí prohlížeč, ne o firewall: port 8421 je v domácí síti dosažitelný
  a kdo si adresu upraví, narazí až na propustku.
- **Jiné kontejnery.** Aplikace na stejném Umbrelu by se mohla k Moje připojit přímo. Moje proto odmítá stránky i data každému, kdo přichází z její vnitřní sítě a není
  to brána Umbrelu, a na stránce **Dnes** vás na takový pokus upozorní. Je to doplněk propustky: aplikaci, která jde oklikou přes adresu Umbrelu, takto poznat nejde, a propustku
  proto potřebuje i ona.
- **Bez propustky a bez hesla** jsou dostupné jen dvě cesty: `/worker/*` pro AI počítač a `/ingest/*` pro telefon. Obě chrání vlastní token,
  který jinam nepustí. Bez tokenu jde jen odeslat párovací kód. Ten vznikne až po vašem kliknutí, platí 10 minut, jednou a má 5 pokusů.
- **Cizí weby.** Moje odmítá požadavky z jiných stránek a nejde vložit do rámu. Finanční část běží na jiném portu, takže její stránky k přihlášení ani k datům Moje nemají přístup.

### Cizí obsah

- E-maily se zobrazují jako prostý text. Žádné cizí HTML, skripty ani obrázky ze vzdálených serverů.
- Prohlížeč smí v části Moje spouštět jen její vlastní skripty (Content-Security-Policy bez výjimek pro vložený kód).
- Přílohy se stahují jako soubory. Typ se určuje podle obsahu, ne podle přípony.
- Adresy z cizích dat nesmí mířit do vaší domácí sítě.
- AI dostává cizí text jako materiál, nemá žádné nástroje a její odpověď se kontroluje proti zdroji. Do Zdraví, Výdajů ani Termínů se nic nezapíše, dokud to nepotvrdíte.

### Provoz na Umbrelu

- Moje a finanční část běží každá ve svém kontejneru. Žádný z nich neběží jako root, nemá zvláštní oprávnění a kód i systém má připojené jen ke čtení. Zapisovat smí jen do své datové složky
  a na složku druhé části nevidí.
- Když jedna část spadne, druhá běží dál.
- Datová složka Moje je přístupná jen účtu aplikace. Stav ukazuje **Samokontrola**.
- Logy neobsahují obsah záznamů, hesla, lístky, propustky ani adresy služeb. Jsou v nich kódy chyb a vnitřní síťové adresy.

### Mazání

- Co smažete natrvalo, zmizí ze souborů obvykle do 10 sekund a potom i z místních snímků. Když zápis selže, Moje ho opakuje.
- Položky v koši se natrvalo smažou po 30 dnech, nebo dřív, když je vymažete sami.
- Stažené zálohy a zálohy Umbrelu jsou mimo dosah Moje. Pokud v Umbrelu zálohování používáte, drží i měsíční kopie, takže smazaný
  záznam tam může zašifrovaný zůstat až rok.

## 6. Co odchází z Umbrelu ven

Kromě kurzů měn se nic z toho neděje samo, vždy to nejdřív nastavíte vy.

| Kam | Co |
|---|---|
| váš poštovní server, Google, adresa kalendáře iCal | dotazy na vaše data, jen čtení; po kliknutí koncept odpovědi do schránky IMAP |
| ntfy, Telegram nebo webhook | obecný text bez jmen, částek a zdravotních údajů. Provozovatel služby uvidí, kdy vám něco přišlo. V ranním přehledu je i denní pohyb portfolia v procentech, pokud jste ho nevypnuli. Názvy se přidají, jen když je zapnete pro vlastní server ntfy. |
| Home Assistant | dotazy na stavy, nic neovládá |
| AI počítač | jedna právě zpracovávaná úloha: e-mail, dokument, nahrávka, poznámka, názvy obchodníků, otázka s nalezenými úryvky, nebo podklad pro návštěvu lékaře |
| Česká národní banka | stažení veřejného kurzovního lístku pro dny, kdy máte platbu v cizí měně; nic dalšího o vás |

Tabulka platí pro část Moje. Finanční část stahuje ceny, zprávy a grafy z veřejných zdrojů na internetu; o obsahu Moje při tom neví.

## 7. Zbytková rizika a rozhodnutí

Víme o nich a tady je důvod, proč zůstávají. Ve většině z nich zbývá jako ochrana heslo do Moje. **Dokud ho nezaložíte, nezbývá nic**, proto to neodkládejte.

### Vstup a propustka

- **Vypnuté přihlášení do Umbrelu u FinTermu** vypne i první zámek. Moje to nepozná a neupozorní vás.
- **Propustku nejde odvolat.** Platí 30 dní, přežije restart i změnu hesla a funguje i na jiném zařízení, kdyby ji někdo zkopíroval. Sama ale žádná data neotevře.
  Ve svém zařízení ji odstraníte smazáním dat prohlížeče pro adresu Moje.
- **Provoz je `http`.** Mimo Tailscale jde odposlechnout lístek, propustka, heslo i obsah. Platí to také pro samotné přepnutí z FinTermu otevřeného na `umbrel.local`.
- **Cizí program ve finanční části** (graf TradingView) nebo chyba ve FinTermu by mohly o lístek požádat za vás. Na data Moje tím nedosáhnou, ale někdo další, kdo se dostane
  na port 8421, by s lístkem mohl získat propustku.
- **Lístek je na okamžik v adrese prohlížeče.** Rozšíření prohlížeče nebo synchronizace historie ho mohou zachytit. Platí minutu a jen jednou.
- **Jednorázovost lístku se opírá o hodiny Umbrelu.** Když se hodiny vrátí zpět, může se první nový lístek odmítnout (pomůže přepnout znovu), nebo výjimečně projít už použitý.
- **Prohlížeč může propustku sám smazat**, například když Moje delší dobu neotevřete. Nic se neztratí, jen vstoupíte znovu přes FinTerm.
- **Bez platné propustky nejde Moje na dálku zamknout.** Když vyprší při práci, **Zamknout úplně** zavře jen vaše okno a obrazovka řekne, že server zůstal odemčený.
  Vstupte znovu přes FinTerm a zamkněte. Soukromá část se jinak zavře sama po nečinnosti, provozní až při úplném zamčení nebo restartu.

### Umbrel a jiné aplikace

- **Aplikace v síťovém režimu host** (například Tailscale nebo Home Assistant) přicházejí ze stejné adresy jako brána Umbrelu a rozlišit je nejde.
  Stejně tak aplikace, která by na vnitřní síti podvrhla adresu brány (ARP). Taková aplikace si o lístek může říct FinTermu bez přihlášení.
- **Rozpoznání jiných aplikací není úplné.** Moje nepozná aplikaci, která jde oklikou přes adresu Umbrelu nebo přes IPv6. O jejím vstupu pak rozhoduje propustka.
- **Kdo má na Umbrelu práva správce** nebo přístup k Dockeru, přečte tajemství aplikace a propustku si vyrobí. Data, která jsou zrovna zamčená, dál chrání heslo.
- **Obě části běží pod stejným uživatelským účtem systému** (1000) a ve stejné vnitřní síti. Odděluje je to, že každý kontejner má připojenou jen svou složku.
  Program spuštěný pod tímto účtem přímo na Umbrelu se dostane k souborům obou; v části Moje najde šifrovaná data, ve finanční části čitelná.
- **Obsazený port 8421.** Když ho používá jiný program, Moje se nespustí a Umbrel může hlásit chybu celého FinTermu. Jiný port nastavit nejde.
- **Složku pro data připravuje FinTerm při startu.** Kdyby se to nepovedlo, Moje se nespustí, finanční část běží dál. Napraví to další restart FinTermu.
- **Jiné aplikace na Umbrelu** a zařízení, která dosáhnou na port 8421, mohou zjistit, že Moje běží, a její verzi. FinTerm to potřebuje pro přepínač.
- **Zdržování.** Kdo projde prvním zámkem, může chybnými hesly vyvolat čekání až 15 minut. Dokud není založený trezor, může pomalým nahráváním
  zablokovat obnovu ze zálohy až na 12 hodin; pomůže restart. Kdo by získal i token vaší nedávno vypršelé relace, může Moje jednou zamknout.
  K datům se tak nedostane nikdo.
- **Aktualizace.** Instalací věříte autorovi obchodu a oficiálnímu obrazu Node.js, který se stahuje podle značky `node:22-alpine`, ne podle pevného otisku.
  Kód části Moje se mění jen aktualizací, kterou sami spustíte. U finanční části se při restartu použije i oprava, kterou autor vydal pod stejným číslem verze.
- **Odinstalování FinTermu** smaže i osobní data. Pro obě části je to jedna aplikace, takže je Umbrel maže najednou.

### Uložená data

- **Čitelné vedlejší údaje** z [části 3](#3-co-je-vidět-bez-hesla). Skrývat velikosti a počty by znamenalo výrazně zvětšit soubory.
- **Vrácení starší verze souborů a podstrčený záznam** se nepoznají. Do zavřené části se zapisuje veřejným klíčem, který leží na disku otevřeně,
  takže zápis neprokazuje, kdo ho udělal. Útočník by ale musel umět zapisovat do datové složky nebo upravit vaši zálohu.
- **Mezi smazáním a vyčištěním** je krátké okno, obvykle 1 až 10 sekund, při potížích s diskem minuty. Zavřená část se dočistí po dalším odemčení.
- **Obnova ze zálohy** nechává na disku volný 1 GiB. Kdyby místo zároveň zaplňovala jiná aplikace, nemusí to stačit.

### Přihlášení a připojené služby

- **Chybná hesla zadaná v už odemčené části Moje** nespustí varování před cizími pokusy, protože je zadává ten, kdo už je uvnitř. V Záznamu přístupů jsou vedená zvlášť
  a po 5 chybách se čeká i tady.
- **Provozní část je otevřená i po odhlášení**, takže v paměti Umbrelu zůstává pošta, kalendář a přístupy ke službám. Zavře ji
  **Zamknout úplně**, restart nebo Přísný režim.
- **Heslo pro aplikace (IMAP)** dává u poskytovatele plný přístup ke schránce, i když ho Moje používá jen ke čtení a ke konceptům. U Gmailu je proto lepší
  připojení přes Google, které je jen ke čtení.
- **Rozpracované připojení Googlu.** Tajný klíč klienta zůstává v paměti serveru, dokud připojení nedokončíte, nezrušíte nebo úplně nezamknete, a použít jde nejvýš 15 minut od posledního začátku.
  Kdo by získal vaši přihlášenou relaci, může připojení začít znovu, samotný klíč ale neuvidí a k dokončení potřebuje heslo.
- **Gmail a AI počítač.** Google od 1. 2. 2027 požaduje, aby AI četla data z Gmailu jen přes jeho vlastní nástroj. Moje ho nepoužívá. Kombinaci
  proto nedoporučujeme, rozhodnutí je na vás.
- **Pomalý nebo zlomyslný poštovní server** může načítání pošty zdržet o minuty.
- **Velké nebo schválně poškozené soubory** (výpisy, tabulky, e-maily) mají pevné stropy. Zpracování může Moje na chvíli zpomalit.

### AI počítač

- **Otisk má 8 znaků** a pomůže, jen když ho opravdu porovnáte. Bez porovnání poznáte cizí počítač jen podle jména.
- **Párovací kód** vytvoříte bez nového zadání hesla, schválení už ho chce.
- **Dvě kopie se stejným tokenem** Moje pozná a jedna z nich do několika minut skončí. Krátce se ale mohou střídat.
- **Omezení služeb na AI počítači** (role nástrojů bez sítě a podobně) zajišťuje systemd. Na skutečném Ubuntu 24.04 zatím vyzkoušená nejsou.

### Prohlížeč

- Token přihlášení je v paměti karty prohlížeče, propustka v jeho úložišti. Rozšíření prohlížeče s přístupem ke stránkám je mohou přečíst, proto si je pečlivě vybírejte.
- Adresy v historii prohlížeče ukazují, kterou stránku Moje jste otevřeli (například Zdraví) a u výdajů i zvolený měsíc, účet a kategorii.
  Texty, jména, částky ani hledané výrazy v nich nejsou.

---

Postupy krok za krokem jsou v [NAVOD.md](NAVOD.md), AI počítač popisuje [CTIMNE.md](../worker/CTIMNE.md).
