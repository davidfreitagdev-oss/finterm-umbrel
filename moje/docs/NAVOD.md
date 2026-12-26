# Moje – návod

Moje je soukromá část aplikace FinTerm na vašem Umbrelu: kalendář, úkoly, pošta, zdraví, dokumenty, výdaje, majetek a cesty.
Samostatně se neinstaluje, přijde s aktualizací FinTermu. Návod vás provede od prvního otevření po zálohy.
Programovat neumíte? Nevadí, stačí postupovat shora dolů.

Názvy tlačítek a stránek jsou psané **tučně** a přesně tak, jak je uvidíte. Adresa `100.101.102.103` je smyšlená;
dosaďte místo ní adresu svého Umbrelu v Tailscale.

Povinné jsou jen části 1 a 2. Ostatní si zapněte, až je budete chtít.

## Obsah

1. [Aktualizace a první otevření](#1-aktualizace-a-první-otevření)
2. [Heslo a záchranný klíč](#2-heslo-a-záchranný-klíč)
3. [Zamykání a každodenní používání](#3-zamykání-a-každodenní-používání)
4. [Propojení s FinTermem](#4-propojení-s-fintermem)
5. [Pošta](#5-pošta)
6. [Google: kalendář, Gmail a data z náramku](#6-google-kalendář-gmail-a-data-z-náramku)
7. [Upozornění do telefonu](#7-upozornění-do-telefonu)
8. [AI počítač (nepovinné)](#8-ai-počítač-nepovinné)
9. [Výpisy z banky, lékařské zprávy, datová schránka, obálka](#9-výpisy-z-banky-lékařské-zprávy-datová-schránka-obálka)
10. [Zálohy a obnova](#10-zálohy-a-obnova)
11. [Aktualizace a odinstalace](#11-aktualizace-a-odinstalace)
12. [Když něco nefunguje](#12-když-něco-nefunguje)

---

## 1. Aktualizace a první otevření

**Co potřebujete:** Umbrel s umbrelOS 2 a na něm aplikace FinTerm a Tailscale. Tailscale mějte také v telefonu nebo
počítači, ze kterého budete Moje otevírat. Všechna zařízení musí být přihlášená do stejného účtu Tailscale.

### Aktualizace FinTermu

1. V Umbrelu otevřete **App Store** a u FinTermu spusťte aktualizaci (**Update**).
2. Počkejte, až doběhne. Nic dalšího se neinstaluje. Portfolio, alerty a nastavení FinTermu zůstanou, jak jsou.

Část Moje je ve FinTermu od verze 1.6.0. Číslo verze najdete ve FinTermu: ozubené kolo vpravo nahoře (**Nastavení**) →
záložka **Data & systém** → řádek **Verze**.

> **FinTerm ještě nemáte?** V **App Store** klepněte vpravo nahoře na **⋯** → **Community App Stores**, vložte adresu
> `https://github.com/davidfreitagdev-oss/finterm-umbrel`, klepněte na **Add**, otevřete obchod **FinTerm** a u aplikace
> **FinTerm** zvolte **Install**. FinTerm vyžaduje aplikaci Bitcoin Node.

### První otevření

FinTerm tentokrát otevřete **přes Tailscale**, ne přes `umbrel.local`:

1. Zapněte Tailscale v telefonu nebo počítači.
2. Zjistěte adresu svého Umbrelu: v aplikaci Tailscale klepněte na svůj Umbrel. Adresa začíná číslem `100.`,
   případně má jméno končící na `.ts.net`.
3. Do prohlížeče napište adresu s portem 8420, například:

   ```
   http://100.101.102.103:8420
   ```

4. Když se Umbrel zeptá na své heslo, přihlaste se. To je první ze dvou zámků.
5. V horní liště FinTermu je přepínač **Finance | Moje**. Klepněte na **Moje**. Otevře se stejná adresa s portem 8421.
6. Zvolte si heslo do Moje a uložte záchranný klíč. Postup je v [části 2](#2-heslo-a-záchranný-klíč). To je druhý zámek.

Je-li **Moje** v přepínači zašedlé, část Moje se ještě spouští. Po aktualizaci to může trvat několik minut.

Adresa začíná `http://` a prohlížeč u ní může psát „Nezabezpečeno“. Spojení přes Tailscale je přesto šifrované,
šifruje ho Tailscale.

### Záložka na Moje

Až uvidíte stránku **Dnes**, uložte si do záložek adresu:

```
http://100.101.102.103:8421
```

Prohlížeč si vstup pamatuje 30 dní od chvíle, kdy jste do Moje naposledy přešli z FinTermu. Celou tu dobu záložka otevře Moje rovnou.
Potom se ukáže obrazovka **„Otevřete Moje přes FinTerm“**. Klepněte na **Otevřít přes FinTerm** a za okamžik jste zpátky.
Když se mezitím ozve Umbrel, přihlaste se a ve FinTermu klepněte na **Moje**.

Stejnou obrazovku uvidíte v novém telefonu, v jiném prohlížeči, na jiné adrese nebo po vymazání dat prohlížeče.

### Domácí síť a umbrel.local

FinTerm na adrese `umbrel.local:8420` funguje jako dřív. Část Moje je ale z domácí sítě ve výchozím nastavení **zavřená**, aby
v ní nikdo nezkoušel hesla. Po přepnutí uvidíte **„Otevřete Moji stránku přes Tailscale“**. Není to chyba: otevřete FinTerm
na adrese z Tailscale a přepněte znovu.

Chcete-li Moje otevírat i z domácí sítě:

1. Otevřete Moje přes Tailscale a odemkněte ji.
2. Otevřete **Nastavení → Zabezpečení**, kartu **Zamykání**.
3. Zaškrtněte **Povolit přístup z domácí sítě**, klepněte na **Uložit** a potvrďte heslem.
4. Otevřete FinTerm na `umbrel.local:8420` nebo `192.168.…:8420` a přepněte na **Moje**.

Samotné jméno bez tečky (`http://umbrel:8420`) pro Moje nefunguje ani pak, a to ani přes Tailscale. Použijte celou adresu.

> **Pozor:** mimo Tailscale spojení šifrované není. Kdo umí v domácí síti odposlouchávat, může zachytit vaše heslo i to, co si čtete.
> Pokud to jde, zůstaňte u Tailscale i doma.

### Nechcete Moje používat?

Nemusíte dělat nic, FinTerm funguje i bez ní. Dokud si v Moje nezaložíte heslo, žádná osobní data v ní nejsou.

## 2. Heslo a záchranný klíč

Na úvodní obrazovce **„Vítejte v části Moje“** zvolte **Založit nový trezor**.
(**Obnovit ze zálohy** použijte jen při stěhování nebo po přeinstalování, viz [část 10](#10-zálohy-a-obnova).)

1. **Heslo.** Musí mít aspoň 12 znaků. Nejlepší je několik nesouvisejících slov; **Navrhnout heslo** vám jedno vymyslí.
   Uložte si ho do správce hesel. Nemá to být heslo k Umbrelu ani PIN portfolia z FinTermu. Pak klepněte na **Pokračovat**.
2. **Záchranný klíč.** Moje ukáže klíč o 34 znacích. **Ukáže ho jen jednou.** Použijte **Vytisknout**,
   nebo ho opište, a papír uložte mimo Umbrel, třeba k rodnému listu. Pak klepněte na **Mám ho uložený**.
3. **Kontrola.** Moje se zeptá na dvě skupiny znaků z klíče. Opište je a klepněte na **Potvrdit**.

> **Důležité:** heslo se nikde neukládá a nikdo vám ho neobnoví. Ztratíte-li heslo i záchranný klíč, jsou data ztracená
> a nepomůže ani záloha.

Dokud kontrolu nedokončíte, Moje vás na stránce **Dnes** upozorňuje. Když jste klíč neuložili, vytvořte nový:
**Nastavení → Zabezpečení → Vytvořit nový klíč**. Starý klíč tím přestane platit.

## 3. Zamykání a každodenní používání

- **Po nečinnosti se Moje zamkne**, výchozí doba je 15 minut. Změníte ji v **Nastavení → Zabezpečení**
  polem **Zamknout po nečinnosti** (5 až 120 minut). Nejpozději po 12 hodinách se odhlásí vždy.
- **Zamknout** zamkne jen okno, ve kterém jste. Pošta, kalendář a připomínky na pozadí běží dál.
- **Zamknout úplně** odhlásí všechna okna a zařízení. Do dalšího odemčení neběží nic.
- **Přísný režim** (**Nastavení → Zabezpečení**) zavře při každém zamčení i poštu, kalendář a připomínky.
  Je bezpečnější, ale upozornění chodí jen při odemčené části Moje.
- **Po restartu Umbrelu nebo FinTermu** je všechno zavřené. Pošta, připomínky a AI se rozběhnou, až Moje poprvé odemknete.
- Citlivé kroky (stažení zálohy, připojení schránky, otevření obálky a podobně) chtějí heslo znovu. Potvrzení pak platí 5 minut.

### Když vstup vyprší uprostřed práce

Po 30 dnech se může stát, že se objeví okno **„Obnovte vstup přes FinTerm“**. Nic se neztratilo, rozepsaný text zůstává pod oknem.

1. Klepněte na **Otevřít FinTerm v nové kartě** a počkejte, až se v ní objeví Moje. Heslo tam zadávat nemusíte.
2. Vraťte se do původní karty. Obnovený vstup převezme sama; kdyby ne, klepněte na **Zkusit znovu**.

**Zamknout úplně** bez platného vstupu zamkne jen vaše okno, server zůstane odemčený. Obrazovka to napíše: klepněte na
**Otevřít přes FinTerm**, odemkněte Moje a zvolte **Zamknout úplně** znovu. Jinak pomůže restart FinTermu.

## 4. Propojení s FinTermem

Obě části se propojí samy. Žádný klíč se nikam nevkládá a nic se nenastavuje.

### Přepínání mezi částmi

- **Z FinTermu do Moje:** v horní liště klepněte na **Moje**. Zašedlé **Moje** znamená, že tato část právě neběží; FinTerm funguje dál.
- **Z Moje do FinTermu:** nahoře klepněte na **Finance**. Na telefonu to jde i přes **Více → Finance (FinTerm)**.

Přepnutí na Moje vám zároveň obnoví vstup na dalších 30 dní.

### Pohyb portfolia v ranním přehledu

Ranní přehled může ukázat, o kolik **procent** se za den pohnulo vaše portfolio. Hodnotu portfolia ani jednotlivé pozice
FinTerm neposílá. Funguje to i tehdy, když máte ve FinTermu portfolio zamčené PINem.

Zapnuté je to od začátku, stačí si zapnout samotný ranní přehled (ve výchozím stavu je vypnutý):

1. V Moje otevřete **Nastavení → Upozornění** a nastavte, kam upozornění posílat ([část 7](#7-upozornění-do-telefonu)).
2. V kartě **Ranní, týdenní a měsíční přehled** zaškrtněte **Ranní přehled** a klepněte na **Uložit**.
3. V kartě **Pohyb portfolia z FinTermu** klepněte na **Vyzkoušet spojení**.

**Nechcete procento portfolia posílat?** V téže kartě vypněte **Ukazovat v ranním přehledu denní pohyb portfolia**. Uloží se to hned.

## 5. Pošta

Nastavuje se v **Nastavení → Pošta**. Schránek může být víc.

### Seznam a jiné schránky (IMAP)

Použijte **heslo pro aplikace**, ne běžné heslo k e-mailu. U Seznamu ho vytvoříte takto:

1. Na seznam.cz otevřete **Účet → Zabezpečení účtu**.
2. V části **Dvoufázové ověření** najděte řádek **Heslo pro aplikace** a zvolte **Nastavit**.

Pak v Moje v kartě **Seznam a jiné schránky (IMAP)**:

1. Vyplňte **E-mailová adresa** a **Heslo pro aplikace**.
2. **Server IMAP** je předvyplněný pro Seznam (`imap.seznam.cz`, port 993). U jiného poskytovatele zadejte jeho server.
3. Klepněte na **Připojit schránku** a potvrďte heslem do Moje. Moje se hned zkusí přihlásit a řekne, zda to vyšlo.

Outlook.com a Hotmail zatím připojit nejde. Pomůže přeposílání do schránky, kterou připojit jde.

### Gmail

Gmail připojíte přes Google, který části Moje dovolí jen číst. Nejdřív udělejte [část 6](#6-google-kalendář-gmail-a-data-z-náramku),
potom v **Nastavení → Pošta** klepněte na **Přidat Gmail**.

Gmail jde připojit i přes IMAP s heslem pro aplikace. Takové heslo ale dává ke schránce plný přístup, proto je cesta přes Google lepší.

### Co Moje s poštou dělá a co ne

- **Čte** přijatou a odeslanou poštu, ukáže, co je **K vyřízení** a kdo **Čeká na odpověď**, a varuje před podezřelými zprávami.
- **Nikdy nic neodesílá**, nemaže, nepřesouvá ani neoznačuje jako přečtené.
- Jediné, co umí zapsat, je koncept odpovědi. Uloží ho do složky Konceptů, až když klepnete na **Uložit do Konceptů**,
  a jen u schránek přes IMAP. U Gmailu text zkopírujete tlačítkem **Kopírovat**. Odesíláte vždy vy ve svém poštovním programu.
- Obrázky ze zpráv nestahuje a formátování (HTML) nezobrazuje.
- Text zpráv drží 180 dní, hlavičky 12 měsíců.

Návrhy odpovědí píše jen [AI počítač](#8-ai-počítač-nepovinné). Bez něj funguje všechno ostatní.

### Když jste ve verzi 1.6.0 klepli na Důvěřovat

Verze 1.6.0 se u schránky ptala, jestli důvěřujete serveru, který ověřuje odesílatele. Potvrzením se nikam nic neposlalo:
ani heslo, ani jiné údaje. Moje si jen u vás v Umbrelu zapsala jméno toho serveru. Novější verze se už neptá.

Vezmete to zpět v **Nastavení → Pošta** tlačítkem **Přestat důvěřovat**. Hesla měnit nemusíte a pošta se načítá dál. Moje jen
přestane věřit tomu, co o odesílatelích tvrdí ten server: podle něj už zprávu neoznačí za podvrženou a oznámení z datové
schránky, která potvrdil jen on, vás požádá ověřit. Termíny, které už máte založené, zůstanou.

Když tam tlačítko nevidíte, nemusíte řešit nic.

## 6. Google: kalendář, Gmail a data z náramku

> **Chcete jen kalendář?** Nemusíte dělat nic z této části. V **Nastavení → Kalendáře** zvolte **Odkaz iCal**, tajnou adresu svého
> kalendáře vložte do pole **Adresa kalendáře (iCal)** a klepněte na **Připojit a načíst**. V Kalendáři Google ji najdete takto:
> ozubené kolo → **Nastavení** → vyberte kalendář → **Integrovat kalendář** → **Tajná adresa ve formátu iCal**.

Pro Gmail a pro data z náramku nebo hodinek (Fitbit a další zařízení, která posílají data do aplikace Google Health)
potřebujete vlastní projekt v Google Cloud. Uděláte ho jednou a trvá to asi 10 minut. Data pak tečou jen mezi Googlem
a vaším Umbrelem.

Stejný postup s odkazy, na které stačí klepnout, máte v Moje: **Nastavení → Google**,
karta **Průvodce: projekt Google Cloud v osobním režimu**.

### Než začnete

- Přihlaste se **tím osobním účtem Google**, který používáte s náramkem a aplikací Google Health.
  Jiný účet v osobním režimu nepůjde. Firemní účty Google Workspace Google Health nepodporuje.
- Mějte v účtu Google zapnuté dvoufázové ověření. Google Cloud ho vyžaduje.
- V telefonu mějte aplikaci Google Health přihlášenou a spárovanou s náramkem.
- Platební kartu nepotřebujete.
- Konzoli Google Cloud si přepněte do angličtiny, ať názvy souhlasí.

Doporučujeme **dva projekty**: jeden pro zdraví a kalendář, druhý pro poštu. Odpojení jedné služby totiž u Googlu zruší
oprávnění celého projektu a změna hesla k účtu ruší přístup k poště.

### Projekt v Google Cloud (pro každý projekt znovu)

1. Otevřete [Google Auth Platform – Personal](https://console.cloud.google.com/auth/overview/personal).
   **Osobní režim jde zvolit jen teď, při založení projektu.** Starší projekt do něj převést nejde.
2. **Select Project → Create a new project.** Název třeba `moje-zdravi`, podruhé `moje-posta`.
   V názvu nepoužívejte slova Google, Gmail ani Fitbit.
3. **Name:** `Moje`. **Application type:** **Desktop app** (jiný typ nebude fungovat).
4. **Use this client for an AI-powered agent** nechte nezaškrtnuté.
5. Zaškrtněte **I agree to the Google API Services: User Data Policy** → **Continue**.
6. V okně **OAuth client created** klepněte na **Download JSON**. Podruhé už klíč nestáhnete.
7. Zapněte rozhraní: **☰ Menu → APIs & Services → Library**, vyhledejte a u každého klepněte na **Enable**:
   - projekt pro zdraví a kalendář: **Google Health API** a **Google Calendar API**,
   - projekt pro poštu: **Gmail API**.

### Připojení v části Moje

V **Nastavení → Google** jsou tři karty: **Google Health**, **Kalendář Google** a **Gmail**. Každou připojíte zvlášť:

1. Klepněte na **Připojit** a nahrajte stažený soubor JSON.
2. Klepněte na **Pokračovat k souhlasu** a pak na odkaz **Otevřít souhlas Googlu**.
3. Vyberte svůj účet, **zaškrtněte všechna nabídnutá oprávnění** a potvrďte. Všechna jsou jen ke čtení.
4. Prohlížeč ukáže, že stránku nelze otevřít. **To je v pořádku.** Zkopírujte celou adresu z řádku nahoře.
   Začíná přesně takto:

   ```
   http://127.0.0.1:8421/
   ```

5. Vložte ji do pole **Adresa z řádku prohlížeče po souhlasu**, klepněte na **Dokončit připojení** a potvrďte heslem.
   Máte na to 15 minut.
6. Stažený soubor JSON smažte.

Adresu `http://127.0.0.1:8421/` do konzole Googlu nikam nezapisujete, u typu Desktop app to není potřeba.

**Potom ještě:**

- **Kalendář:** v **Nastavení → Kalendáře** zvolte **Google**, vyberte kalendář a klepněte na **Připojit a načíst**.
- **Gmail:** v **Nastavení → Pošta** klepněte na **Přidat Gmail**.
- **Náramek:** data chodí sama, Moje je kontroluje každých 30 minut. Starší historii (90 dní až 2 roky) dotáhnete na stránce **Zařízení**.

### Omezení, o kterých je dobré vědět

- **Datum konce platnosti.** Když karta služby ukáže „Omezená platnost“, projekt není v osobním režimu a Google přístup po 7 dnech
  ukončí. Založte nový projekt od kroku 1.
- **Změna hesla k účtu Google** zruší přístup k poště. Karta pak nabídne **Připojit znovu**.
- **Gmail a AI počítač.** Máte-li připojený AI počítač, čte i zprávy z Gmailu. Google od 1. 2. 2027 požaduje, aby AI četla
  data z Gmailu jen přes jeho vlastní nástroj, který Moje nepoužívá. Chcete-li používat AI počítač, Gmail přes Google
  nepřipojujte, nebo frontu AI počítače pozastavte.
- **Bez Google Health** jde data z telefonu s Androidem posílat i aplikací HC Webhook. Postup je na stránce **Zařízení**,
  v části **Telefon (záloha)**. Některé údaje, například SpO₂ z náramku, touto cestou nepřijdou.

## 7. Upozornění do telefonu

1. Otevřete **Nastavení → Upozornění**, kartu **Kam posílat upozornění**.
2. Vyberte ntfy, Telegram nebo webhook a vyplňte údaje podle nápovědy u polí.
3. Klepněte na **Uložit** a potom na **Poslat zkušební upozornění**.

V upozornění je jen obecný text, například „Platnost dokladu: za 7 dní“. Jména, částky ani zdravotní údaje v něm nejsou.
Podrobnější text jde zapnout jen pro vlastní server ntfy. Od 22:00 do 7:00 platí tichá doba, kterou si můžete změnit.

## 8. AI počítač (nepovinné)

**Moje funguje i bez AI počítače.** Bez něj jen nebude:

- čtení textu z PDF a fotek a předvyplnění údajů z dokumentů (vyplníte je ručně),
- čtení výpisů v PDF (soubory CSV, GPC, XML a XLSX čte Moje sama),
- třídění pošty, shrnutí a návrhy odpovědí,
- přepis hlasových poznámek a odpovědi vlastními slovy na stránce **Zeptat se** (hledání tam funguje).

### Co potřebujete

- **Vlastní počítač, ne firemní**, s Ubuntu 24.04 a aspoň 16 GB paměti. Musí běžet, když má AI pracovat.
- Na něm program Ollama s jazykovým modelem a Tailscale, který ho pustí na Umbrel jen na port 8421. Přes FinTerm ani přes přihlášení do Umbrelu AI počítač nechodí.
- Trochu zkušeností s příkazovým řádkem. Podrobný postup je v [návodu k AI počítači](../worker/CTIMNE.md).

### Instalace a spárování

1. Na AI počítači stáhněte repozitář FinTermu, přejděte v něm do složky `moje/worker` a spusťte:

   ```
   sudo bash instalace.sh
   ```

   Skript každý krok vysvětlí a na instalaci balíčků se zeptá.
2. V Moje otevřete **Nastavení → AI počítač** a klepněte na **Připojit AI počítač**. Ukáže se kód ve tvaru `ABCD-EFGH`.
   Platí 10 minut a jen jednou.
3. Na AI počítači spusťte příkaz a zadejte kód:

   ```
   sudo -u moje-worker python3 -I /opt/moje-worker/moje_worker.py -k /etc/moje-worker/worker.conf spoj
   ```

4. Příkaz vypíše **„Otisk tohoto počítače: XXXX-XXXX“**. V Moje se mezitím objeví karta **Čeká na schválení** s řádkem **Otisk**.
   **Porovnejte je:**
   - stejný otisk → klepněte na **Schválit** a potvrďte heslem,
   - jiný otisk → klepněte na **Odmítnout**, hlásí se cizí počítač.
5. Na AI počítači spusťte službu:

   ```
   sudo systemctl start moje-worker
   ```

### Co na něm běží a jaká data dostane

- Běží na něm program `moje-worker`, jazykový model v Ollamě a nástroje na čtení textu z obrázků. Nic neposílá do cloudu.
- Dostává vždy **jednu úlohu**: text jednoho e-mailu, jeden dokument, jednu nahrávku nebo poznámku, názvy obchodníků z výpisu,
  vaši otázku s několika nalezenými úryvky nebo podklad pro návštěvu lékaře (léky, diagnózy, výsledky, deník).
  Obsah si na disk neukládá.
- K ostatním záznamům, heslu ani zálohám se nedostane.
- Kdo je na AI počítači správcem, může obsah procházejících úloh vidět. Proto vlastní počítač, ne firemní.
- Návrhy AI jsou jen návrhy. Do Zdraví, Výdajů ani Termínů se bez vašeho potvrzení nezapíšou.

V **Nastavení → AI počítač** můžete práci kdykoli zastavit (**Pozastavit frontu**) nebo počítač odpojit (**Odvolat**).
Když ho ztratíte nebo prodáte, odvolejte ho hned.

## 9. Výpisy z banky, lékařské zprávy, datová schránka, obálka

### Výpisy z banky

1. V internetovém bankovnictví stáhněte výpis nebo historii pohybů. Nejlepší je CSV, GPC (ABO) nebo XML;
   co nabízí vaše banka, ukáže karta **Jak stáhnout výpis**.
2. Otevřete **Výdaje → Import** a soubor nahrajte v kartě **Nahrát výpis**.
3. Zkontrolujte náhled a klepněte na **Uložit pohyby**.

Nahrát stejný výpis dvakrát nevadí, pohyby se nezdvojí. Nepovedený import vrátíte v kartě **Historie importů** tlačítkem **Vrátit**.
Výpis v PDF přečte jen AI počítač. Moje se do banky nikdy nepřihlašuje a nic neplatí.

### Lékařské zprávy

1. Na stránce **Zdraví** klepněte na **Nahrát zprávu od lékaře** a vyberte PDF nebo fotku. Zpráva se uloží do **Dokumentů**.
2. S AI počítačem počkejte na návrh v **Dokumenty → K potvrzení**. Bez něj dokument otevřete a zvolte **Zkontrolovat ručně**.
3. Porovnejte údaje s originálem a klepněte na **Potvrdit a uložit**. Teprve pak se objeví ve **Zdraví**.

Přehled péče od zdravotní pojišťovny (CSV) nahrajete v **Zdraví → Časová osa → Import péče**.
Moje ukazuje vaše záznamy, diagnózy nestanovuje a lékaře nenahrazuje.

### Datová schránka

Moje se do datové schránky **nepřihlašuje** a nikdy od vás nechce přihlašovací údaje. Přihlášením se totiž čekající
zprávy doručí a začnou běžet lhůty, a o tom máte rozhodovat vy.

1. Na portálu datovka.gov.cz otevřete zprávu a zvolte **Detail zprávy → STÁHNOUT ZPRÁVU (ZFO)**.
2. V Moje otevřete stránku **Datová schránka**, klepněte na **Nahrát ZFO** a soubor vyberte. Může jich být víc najednou.
3. Má-li zpráva lhůtu, vyberte v kartě **Lhůta** druh dokumentu podle poučení. Moje spočítá konec, sama ho neodhaduje.

Zprávy ze schránky po 90 dnech mizí, ukládejte si je proto průběžně. Víc na záložce **Jak na to**.

### Obálka pro blízké

Místo pro informace, které by vaši blízcí potřebovali, kdyby se vám něco stalo.

1. Otevřete **Obálka pro blízké → Otevřít obálku** a zadejte heslo. Obálka ho chce, i když je Moje odemčená.
2. Vyplňte, co se hodí, a klepněte na **Uložit obálku**. Kontakty a smlouvy jdou převzít z ostatních stránek.
3. Klepněte na **Vytisknout obálku** a výtisk uložte na místo, o kterém blízcí vědí.

Hesla, PINy ani záchranný klíč do obálky nepište, napište jen, kde jsou uložené. Jednou za rok vám Moje připomene kontrolu.

## 10. Zálohy a obnova

Obě části FinTermu se zálohují zvlášť. Kdo má data v obou, potřebuje **dva soubory**:

| | Záloha části Moje | Záloha části Finance |
|---|---|---|
| Kde | v Moje **Nastavení → Zálohy → Stáhnout zálohu** | ve FinTermu **Nastavení → Data & systém → Exportovat všechna data (JSON)** |
| Co obsahuje | všechny záznamy, nahrané soubory, nastavení a připojení pošty, Googlu a dalších služeb | portfolio, watchlist, alerty, deník a nastavení |
| Co neobsahuje | nic z části Finance, spárování AI počítače, místní snímky a vstup zapamatovaný v prohlížečích | nic z části Moje, PIN portfolia, token Ghostfolia, tokeny Telegramu a ntfy, heslo k Bitcoin uzlu |
| Je šifrovaná? | ano, heslem do Moje | **ne**, uložte ji na bezpečné místo |

### Pravidelná záloha

1. V Moje otevřete **Nastavení → Zálohy**, klepněte na **Stáhnout zálohu** a potvrďte heslem.
2. Stáhne se soubor `moje-RRRR-MM-DD.mojezaloha`. Když prohlížeč napíše, že stahování není zabezpečené, zvolte **Zachovat**.
   Soubor uložte **mimo Umbrel**, třeba na externí disk.
3. Opakujte aspoň jednou měsíčně a před každou aktualizací. Staré soubory, které už nepotřebujete, smažte.
4. Používáte-li část Finance, stáhněte si i její export. Máte-li ve FinTermu PIN, nejdřív se na něj zeptá.

Zálohu Moje otevře jen heslo nebo záchranný klíč, které platily, když jste ji stáhli.

Moje si navíc každou noc ukládá na Umbrel místní snímek záznamů (bez nahraných souborů) a drží jich sedm. Nejde ho obnovit
tlačítkem a při poruše disku zmizí s ostatními daty. Staženou zálohu nenahradí.

### Přestěhování na nový Umbrel

1. **Na starém Umbrelu** stáhněte čerstvou zálohu části Moje i export části Finance. Pak v Moje zvolte **Zamknout úplně**.
   FinTerm zatím neodinstalujte.
2. **Na nový Umbrel** nainstalujte Tailscale a FinTerm podle [části 1](#1-aktualizace-a-první-otevření).
3. Otevřete FinTerm na **nové** adrese z Tailscale. Data části Finance vrátíte v **Nastavení → Data & systém** tlačítkem
   **Importovat zálohu (JSON)**. Potom znovu zadejte tokeny a hesla, které export neobsahuje. PIN si nastavíte při prvním otevření stránky **Portfolio**.
4. Přepněte na **Moje** a zvolte **Obnovit ze zálohy** → **Vybrat soubor se zálohou**. Nový trezor nezakládejte:
   obnovit jde jen do prázdné části Moje.
5. Přihlaste se heslem, které platilo v době zálohy.
6. Zkontrolujte, že je všechno na místě, a stáhněte si novou zálohu.
7. Upravte, co závisí na adrese:
   - záložky v telefonu a počítači,
   - AI počítač: v souboru `/etc/moje-worker/worker.conf` změňte adresu, znovu spusťte `sudo bash instalace.sh`,
     počítač spárujte (příkaz z [části 8](#8-ai-počítač-nepovinné) zakončete `spoj --znovu`) a nakonec zadejte
     `sudo systemctl restart moje-worker`,
   - telefon, který posílá data přes HC Webhook: změňte v něm adresu.
8. Teprve potom odinstalujte FinTerm ze starého Umbrelu.

Pohyb portfolia v ranním přehledu se na novém Umbrelu propojí sám.

### Zapomenuté heslo

1. Na obrazovce **Odemknout** klepněte na **Zapomněli jste heslo?**
2. Zadejte záchranný klíč (na velikosti písmen, mezerách a pomlčkách nezáleží) a zvolte nové heslo.
3. Klepněte na **Nastavit nové heslo**. Data zůstanou, jak byla.
4. Klíč platí dál. Pokud ho při tom mohl někdo vidět, vytvořte v **Nastavení → Zabezpečení** nový.

## 11. Aktualizace a odinstalace

Moje se aktualizuje společně s FinTermem, jedním klepnutím:

1. Stáhněte si zálohu ([část 10](#10-zálohy-a-obnova)).
2. V Umbrelu otevřete **App Store** a u FinTermu spusťte aktualizaci (**Update**).
3. Po aktualizaci otevřete Moje a odemkněte ji. Do té doby neběží pošta ani připomínky.

Data obou částí při aktualizaci zůstávají. Číslo verze uvidíte v Moje v **Nastavení → O aplikaci**.

AI počítač se aktualizuje zvlášť: stáhněte na něj novou verzi repozitáře a ve složce `moje/worker` znovu spusťte `sudo bash instalace.sh`.

> **Pozor na odinstalaci.** Když v Umbrelu odinstalujete FinTerm, Umbrel smaže data **obou** částí: portfolio i všechna osobní data z Moje.
> Vzít to zpátky nejde. Nikdy to nedělejte bez čerstvých záloh, které máte uložené mimo Umbrel.

Jen část Moje odinstalovat nejde. Když ji nechcete používat, prostě ji neotevírejte.

## 12. Když něco nefunguje

### Vstup do Moje

| Co vidíte | Co udělat |
|---|---|
| **„Otevřete Moje přes FinTerm“** | Klepněte na **Otevřít přes FinTerm**. Jednou za 30 dní a na každém novém zařízení je to v pořádku. |
| „Otevřete Moje přes FinTerm“ se vrací po každém obnovení stránky | Prohlížeč si vstup nepamatuje: má zakázané ukládání dat, nebo je maže při zavření (anonymní okno). Použijte běžné okno, nebo pokaždé vstupte přes FinTerm. |
| **„Otevřete Moji stránku přes Tailscale“** | Jste na adrese z domácí sítě (`umbrel.local`, `192.168.…`) nebo na samotném jménu bez tečky (`umbrel`). Otevřete FinTerm na adrese `100.…` nebo `*.ts.net`, viz [část 1](#domácí-síť-a-umbrellocal). |
| **„Před Moje je další přihlášení“** | Umbrel ho na portu 8421 nemá, takže před Moje stojí jiná služba, například vaše vlastní proxy. Přihlaste se v ní, nebo otevřete FinTerm přímo na adrese Umbrelu z Tailscale s portem 8420 a přepněte na **Moje**. |
| „Server zůstal odemčený“ po **Zamknout úplně** | Vstup přes FinTerm vypršel, viz [část 3](#když-vstup-vyprší-uprostřed-práce). |
| „Odkaz z FinTermu už neplatí“ | Vstup z FinTermu platí minutu a jen jednou. Klepněte na **Otevřít přes FinTerm** znovu. |
| „Příliš mnoho pokusů o vstup“ | Počkejte uvedenou dobu a otevřete Moje znovu z FinTermu. |
| „Moje nedostala od Umbrelu tajný klíč“ | Restartujte FinTerm v Umbrelu. |

### Přepínač ve FinTermu

| Co vidíte | Co udělat |
|---|---|
| **Moje** je zašedlé, po klepnutí **„Část Moje teď neběží.“** | Po aktualizaci nebo restartu počkejte pár minut. Když to nepřejde, restartujte FinTerm v Umbrelu; data zůstanou. Nepomůže-li to, viz [níže](#moje-je-pořád-zašedlé). |
| Přepínač v liště není | FinTerm má starší verzi než 1.6.0, nebo máte v prohlížeči starou stránku. Obnovte ji a zkontrolujte verzi ([část 1](#aktualizace-fintermu)). |
| **„Moje se nepodařilo otevřít.“** a „vypršelo přihlášení do Umbrelu“ | Obnovte stránku FinTermu, přihlaste se do Umbrelu a přepněte znovu. |
| **„Moje se nepodařilo otevřít.“** a jiný důvod | Udělejte, co hláška radí, obvykle stačí restartovat FinTerm v Umbrelu. Když se vrací věta „Část Moje se otevírá jen z FinTermu otevřeného přes Umbrel“, viz [níže](#kam-nahlásit-problém). |

### V části Moje

| Co vidíte | Co udělat |
|---|---|
| Stránka se vůbec nenačte | Zkontrolujte, že je Tailscale zapnutý v telefonu i na Umbrelu. Pak otevřete FinTerm na portu 8420 a podívejte se, zda **Moje** není zašedlé. |
| „Aplikace neodpovídá“ | Moje se restartuje nebo neběží. Stránka to zkouší sama každých 10 sekund. Když to nepřejde, restartujte FinTerm v Umbrelu. |
| „Příliš mnoho chybných pokusů“ | Počkejte uvedenou dobu (30 sekund až 15 minut). Záchranný klíč má vlastní počítadlo, takže jde použít i mezitím. |
| Nechodí pošta nebo upozornění | Po restartu musíte Moje jednou odemknout. Pak zkontrolujte **Nastavení → Pošta** a **Nastavení → Upozornění**. |
| V ranním přehledu chybí portfolio | **Nastavení → Upozornění**, karta **Pohyb portfolia z FinTermu**, tlačítko **Vyzkoušet spojení**. Hláška řekne, co je špatně. |
| Google: **Připojit znovu** | Přístup vypršel nebo jste změnili heslo k účtu. Připojte službu znovu, stažená data zůstala. |
| AI počítač nepracuje | **Nastavení → AI počítač** ukáže stav a poslední chyby. Dál pomůže část [Řešení potíží](../worker/CTIMNE.md#řešení-potíží). |
| Na stránce **Dnes**: „Jiná aplikace na Umbrelu se zkusila připojit přímo k Moje.“ | Moje ji odmítla, data zůstala v bezpečí. Bývá to program, který hlídá běh ostatních aplikací. Neznáte-li příčinu, zamyslete se, co jste na Umbrel naposledy nainstalovali. |

### Moje je pořád zašedlé

Moje běží ve FinTermu odděleně, takže může stát, i když část Finance funguje. Nejčastější příčiny:

- **Port 8421 používá jiný program na Umbrelu.** Umbrel pak může hlásit i to, že se FinTerm nepodařilo spustit. Zastavte program, který port používá, a FinTerm restartujte.
- **Moje nemůže ukládat data.** Restartujte FinTerm. Při každém startu si složku pro data znovu připraví.

Když nepomůže ani jedno, důvod bývá v [logu](#kde-jsou-logy) části Moje.

### Samokontrola

V **Nastavení → O aplikaci** je karta **Samokontrola**. Hlídá mimo jiné, že k datům nemá přístup nikdo jiný a že se smazané věci opravdu mažou.
Všude má být **ano**. Když uvidíte **ne**, Moje běží dál, ale data jsou chráněná slaběji:

1. Restartujte FinTerm v Umbrelu a zkontrolujte, zda pro něj není aktualizace.
2. Když to nepomůže, stáhněte **zálohu části Moje i export části Finance** ([část 10](#10-zálohy-a-obnova)) a ověřte, že je máte mimo Umbrel.
3. Teprve pak FinTerm odinstalujte, nainstalujte znovu a data obou částí vraťte. Odinstalace je z Umbrelu smaže.

### Kde jsou logy

Logy najdete v Umbrelu u aplikace FinTerm. Kdo má k Umbrelu přístup přes příkazový řádek, může každou část vypsat zvlášť:

```
sudo docker logs --tail 100 finterm-terminal_moje_1
sudo docker logs --tail 100 finterm-terminal_web_1
```

První příkaz ukáže část Moje, druhý část Finance. Potíže se vstupem poznáte v logu Moje podle slova `vstup:`, odmítnuté aplikace podle slova `zdroj:`.

Obsah vašich záznamů, hesla ani klíče se do logu nezapisují. Jsou v něm ale vnitřní síťové adresy, takže ho před zveřejněním projděte.
Přihlášení, chybné pokusy a změny zabezpečení najdete přímo v Moje: **Nastavení → Zabezpečení → Záznam přístupů**.

### Kam nahlásit problém

Když rady výše nepomohou, [popište problém na GitHubu](https://github.com/davidfreitagdev-oss/finterm-umbrel/issues). Uveďte verzi FinTermu,
verzi umbrelOS a přesné znění hlášky. Popis tam uvidí každý, proto do něj nepište osobní údaje.

---

Co přesně Moje chrání a co ne, popisuje [BEZPECNOST.md](BEZPECNOST.md).
