# AI počítač pro Moje

Tento návod je pro technicky zdatného člověka, který nemusí umět programovat. Provede vás instalací programu
**moje-worker** na samostatný počítač s Ubuntu 24.04. Ten pak pro Moje, soukromou část aplikace FinTerm na vašem
Umbrelu, čte dokumenty (OCR), přepisuje hlasové nahrávky a pomocí jazykového modelu navrhuje shrnutí a odpovědi.
Vše běží u vás doma, nic neodchází do cloudu.

Všechny adresy, jména a klíče v tomto návodu jsou smyšlené příklady. Adresa `100.101.102.103` zastupuje adresu
vašeho Umbrelu v Tailscale.

## Obsah

1. [Jak to funguje](#jak-to-funguje)
2. [Co worker vidí a co ne](#co-worker-vidí-a-co-ne)
3. [Proč ne firemní počítač](#proč-ne-firemní-počítač)
4. [Hardware a modely](#hardware-a-modely)
5. [Příprava počítače](#příprava-počítače)
6. [Ollama jen pro tento počítač](#ollama-jen-pro-tento-počítač)
7. [Připojení k Umbrelu přes Tailscale](#připojení-k-umbrelu-přes-tailscale)
8. [Instalace workeru](#instalace-workeru)
9. [Spárování](#spárování)
10. [Zkouška](#zkouška)
11. [Přepis řeči (nepovinné)](#přepis-řeči-nepovinné)
12. [Aktualizace](#aktualizace)
13. [Odebrání](#odebrání)
14. [Docker](#docker)
15. [Řešení potíží](#řešení-potíží)
16. [Přehled nastavení](#přehled-nastavení)

## Jak to funguje

```
Umbrel (FinTerm, část Moje, port 8421)
   ▲  jen přes Tailscale, šifrovaně; worker si úlohy sám vyzvedává
   │
moje-worker            síťová role: drží token, mluví s Umbrelem a s Ollamou, cizí soubory neotevírá
   │  /run/moje-worker-nastroje.sock
moje-worker-nastroje   role nástrojů: nemá síť, sockety ani token, čte PDF, fotky a zvuk (Tesseract, Poppler, ffmpeg, whisper.cpp)

Ollama (127.0.0.1:11434)   jazykový model, dostupný jen z tohoto počítače
```

- Fronta úloh je v části Moje. Worker se stále dokola ptá, jestli je co dělat. Moje dotaz drží nejvýš 25 sekund
  a odpoví hned, jak nějaká úloha přibude. Worker si vezme jednu úlohu, zpracuje ji a vrátí výsledek.
  K workeru se nikdo zvenku nepřipojuje, spojení navazuje vždy on.
- Worker se připojuje rovnou na port 8421, například `http://100.101.102.103:8421`. Tento port není za přihlášením do
  Umbrelu, takže se na Umbrelu nic nepovoluje ani nenastavuje. Worker nepotřebuje ani vstup přes FinTerm: používá jen
  adresy `/worker/*`, které chrání jeho vlastní token.
- Úlohu si worker „půjčí“ na 120 sekund a během práce zápůjčku průběžně prodlužuje. Když worker spadne nebo
  ztratí spojení, úloha se po vypršení vrátí do fronty.
- Zadání (prompt), kontrola výsledku a ověření čísel proti zdroji dělá Moje. Worker jen počítá.
- Obě role jsou v jednom souboru `moje_worker.py` (Python, bez dalších knihoven). Systemd je spouští odděleně:
  síťová role nikdy nečte cizí soubory. Role nástrojů nemá síť a nesmí otevřít žádný socket, ani místní:
  samotné odpojení od sítě nestačí, protože přes místní služby (systemd-resolved, D-Bus) by šly dotazy DNS
  ven. Kdyby záměrně upravené PDF zneužilo chybu v Tesseractu nebo ffmpegu, nedostane se k tokenu ani na
  internet. Tato omezení zajišťuje systemd; na skutečném Ubuntu 24.04 jsme je zatím nevyzkoušeli.
- Síťová role smí po síti jen na tento počítač (127.0.0.1, Ollama) a na adresu Umbrelu. Místní DNS
  (127.0.0.53) dostane jen tehdy, když je adresa Umbrelu v nastavení zadaná jménem; proto doporučujeme IP adresu
  100.x.y.z. Se stejným tokenem smí na počítači běžet jen jeden worker, druhý se odmítne spustit.

## Co worker vidí a co ne

**Vidí:**

- Vždy jen jednu právě zapůjčenou úlohu, a to jen po dobu zpracování: text jednoho e-mailu, jeden dokument, jednu
  nahrávku nebo poznámku, názvy obchodníků z výpisu, otázku ze stránky Zeptat se s nalezenými úryvky, nebo podklad
  pro návštěvu lékaře (léky, diagnózy, výsledky, deník).
- Obsah úlohy prochází pamětí workeru, role nástrojů a Ollamy. Ollama si začátek zadání drží v paměti, dokud
  model neuvolní (výchozí `keep_alive` je 10 minut).

**Nevidí a nemůže:**

- Nemá přístup k ostatním záznamům v Moje (zdraví, banka, pošta), k trezoru, k rozhraní `/api` ani k finanční části
  FinTermu. Token workeru platí jen pro vyzvedávání úloh.
- Nic neodesílá, neplatí, nemaže. Jazykový model nemá žádné nástroje ani síť.
- Nic z obsahu neukládá na disk. Na disku je jen token (`/var/lib/moje-worker/token.json`, práva 0600),
  soubor se stavem bez obsahu a prázdný zámek `bezi.lock`, který hlídá, aby worker běžel jen jednou. Role nástrojů pracuje v `/run` (paměť) a po každém převodu vše smaže.
- Do logu (`journalctl`) se zapisuje jen druh úlohy, prvních 8 znaků čísla úlohy, kód chyby, počty a doby.
  Nikdy text, jména souborů, token ani hlášky nástrojů (ty by mohly citovat obsah).

**Na co pamatovat:** kdo ovládá tento počítač (správce, root), uvidí každou úlohu, která jím projde. Token tomu
nezabrání, jen odvolání. Když počítač ztratíte nebo máte podezření na průnik, klepněte v Moje
v **Nastavení → AI počítač** na **Odvolat**. Token přestane platit okamžitě.

## Proč ne firemní počítač

Přes AI počítač tečou vaše nejcitlivější údaje: zdravotní zprávy, bankovní výpisy, soukromá pošta.
Firemní počítač na to není vhodný:

- Správci firmy a bezpečnostní software (antivir s EDR, ochrana proti úniku dat, proxy s kontrolou šifrovaného
  provozu, zálohy) mohou vidět paměť, soubory i síťový provoz. Vaše data by tak četl i někdo další.
- Firma může počítač kdykoli přeinstalovat, aktualizovat nebo převzít. Zaměstnavatel k němu má práva a data
  na něm může považovat za firemní.
- Připojení do firemního Tailscale by správcům firmy dalo kontrolu nad cestou k vašemu Umbrelu.
- Firemní pravidla obvykle zakazují provozovat soukromé služby.

Použijte vlastní počítač, který máte doma pod kontrolou.

## Hardware a modely

**Ověřeno** znamená změřeno na skutečném počítači v prosinci 2026 (notebook, výpočet jen na procesoru):
platný JSON, počet vymyšlených čísel a čas na jeden doklad. **Neověřeno** znamená doporučení jen podle veřejné
tabulky češtiny [EuroEval](https://euroeval.com/leaderboards/czech) a velikosti modelu; vyzkoušejte ho sami.

| Třída | Příklad | Hlavní model | Velikost | Stav |
|---|---|---|---|---|
| A: jen procesor, 16 GB RAM | starší notebook | `gemma4:e4b-it-q4_K_M` | 6,6 GB | ověřeno: JSON 8 z 8, žádné vymyšlené číslo z 58, asi 28 s na doklad (8 vláken); čeština srozumitelná, ale toporná |
| B: jen procesor, 32 GB RAM | stolní počítač | `gemma4:e4b-it-q4_K_M`; na zkoušku `qwen3.5:9b-q4_K_M` | 6,6 GB / 6 GB | ověřeno; qwen 9b píše dobře česky, ale je pomalá (asi 200 s na doklad) |
| C: jen procesor, 64 GB RAM | výkonný stolní počítač | `gemma4:26b-a4b-it-q4_K_M` | 18 GB | ověřeno: JSON 8 z 8, 1 vymyšlené číslo z 45, nejpřirozenější čeština; asi 110 s na doklad (2 vlákna), v paměti zabere přes 19 GB |
| D: jedna grafická karta 24–32 GB | herní nebo pracovní karta | `qwen3.6:27b-q4_K_M` nebo `gemma4:31b-it-q4_K_M` | 17–20 GB | neověřeno |
| E: dvě karty, celkem 64 GB | 2× Intel Arc Pro B70 | `gemma4:31b-it-q8_0` nebo `qwen3.6:27b-q8_0` | 30–34 GB | neověřeno |

- Ostatní: **čtení dokumentů** (Tesseract) zvládne i slabý počítač; ověřeno asi 3 sekundy na stranu na jednom
  jádru. **Přepis řeči** (whisper.cpp, model `large-v3-turbo-q5_0`, 574 MB) je neověřený: rychlost ani kvalitu
  češtiny jsme neměřili.
- Na disk počítejte s velikostí modelu plus 10 GB.
- Novější model nemusí být lepší. Před ostrým provozem si nechte 20–30 vymyšlených nebo anonymizovaných e-mailů
  zpracovat dvěma až třemi modely a porovnejte češtinu sami.
- Modely `qwen` byly v tabulce EuroEval měřené se zapnutým „přemýšlením“; Moje ho ve výchozím stavu vypíná.
  Jak to ovlivní češtinu, je neověřené.

## Příprava počítače

1. Nainstalujte **Ubuntu 24.04 LTS** (stačí verze Server). Při instalaci zapněte šifrování disku.
2. Aktualizujte systém a zapněte automatické bezpečnostní aktualizace:

   ```
   sudo apt update && sudo apt full-upgrade
   sudo apt install unattended-upgrades
   ```

3. Nastavte, aby počítač neusínal (u notebooku hlavně při zavřeném víku).

## Ollama jen pro tento počítač

Ollama spouští jazykový model. Musí poslouchat jen na adrese `127.0.0.1`, jinak by ji mohl používat kdokoli
z domácí sítě.

1. Stáhněte instalační skript do souboru, přečtěte si ho a teprve potom spusťte. Nikdy nespouštějte
   `curl … | sh`, protože pak nevíte, co jste spustili.

   ```
   curl -fsSLo ollama-install.sh https://ollama.com/install.sh
   less ollama-install.sh
   sh ollama-install.sh
   ```

2. Omezení na tento počítač a vypnutí cloudových modelů. Pokud už je Ollama nainstalovaná, nabídne to
   `instalace.sh` sám. Ručně (ve složce `moje/worker` z kapitoly [Instalace workeru](#instalace-workeru)):

   ```
   sudo install -d /etc/systemd/system/ollama.service.d
   sudo install -m 0644 systemd/ollama-moje.conf /etc/systemd/system/ollama.service.d/moje.conf
   sudo systemctl daemon-reload && sudo systemctl restart ollama
   ```

3. Stáhněte model podle tabulky výše:

   ```
   ollama pull gemma4:e4b-it-q4_K_M
   ```

4. Ověřte, že Ollama poslouchá jen lokálně. Výpis musí obsahovat `127.0.0.1:11434`, nikdy `0.0.0.0` ani `*`:

   ```
   ss -ltn | grep 11434
   ```

Worker navíc sám odmítne model, který běží v cloudu (značka končící `cloud`), a model, jehož otisk (digest)
se od spuštění změnil, dokud ho znovu neověří. Do doplňku Ollamy nikdy nepřidávejte `OLLAMA_DEBUG`
ani `OLLAMA_DEBUG_LOG_REQUESTS`: ukládají obsah dotazů na disk.

## Připojení k Umbrelu přes Tailscale

AI počítač se k Umbrelu připojuje jen přes Tailscale. Spojení je šifrované a Umbrel nemusí být vidět
z internetu ani z domácí sítě.

1. **Instalace Tailscale** z oficiálního repozitáře (stahují se jen klíče a seznam balíčků, nic se nespouští):

   ```
   curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg | sudo tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null
   curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list | sudo tee /etc/apt/sources.list.d/tailscale.list
   sudo apt update && sudo apt install tailscale
   ```

2. **Pravidlo přístupu.** V administraci Tailscale (Access controls) upravte pravidla tak, aby AI počítač směl
   na Umbrel **jen na tcp 8421** a nikam jinam. Na port 8420 (finanční část FinTermu) se dostat nemá. Příklad (adresu Umbrelu nahraďte svou):

   ```json
   {
     "tagOwners": { "tag:moje-worker": ["autogroup:admin"] },
     "hosts": { "umbrel": "100.101.102.103" },
     "grants": [
       { "src": ["autogroup:member"], "dst": ["*"], "ip": ["*"] },
       { "src": ["tag:moje-worker"], "dst": ["umbrel"], "ip": ["tcp:8421"] }
     ],
     "tests": [
       { "src": "tag:moje-worker", "accept": ["umbrel:8421"],
         "deny": ["umbrel:22", "umbrel:80", "umbrel:443", "umbrel:2000", "umbrel:8420"] }
     ]
   }
   ```

   - V Tailscale neexistuje pravidlo „zakázat“, výchozí je zákaz. Pokud máte pravidlo „všichni smí všude“
     (`"src": ["*"]` nebo staré `"action": "accept"` s `*`), **musíte ho nahradit** pravidlem pro
     `autogroup:member` jako výše. Jinak omezení pro AI počítač neplatí.
   - Sekce `tests` se spustí při uložení. Když neprojde, Tailscale pravidla neuloží, takže hned vidíte chybu.
   - Pokud je AI počítač v jiném tailnetu a Umbrel mu jen sdílíte, platí místo toho pravidlo
     `{ "src": ["autogroup:shared"], "dst": ["umbrel"], "ip": ["tcp:8421"] }`.

3. **Klíč pro připojení** vytvořte v administraci (Settings → Keys → Generate auth key): jednorázový,
   se značkou `tag:moje-worker`. Uložte ho do souboru, ať nezůstane v historii příkazů, a připojte počítač:

   ```
   sudo install -m 0600 /dev/null /root/tailscale-klic
   sudo nano /root/tailscale-klic
   sudo tailscale up --auth-key=file:/root/tailscale-klic --advertise-tags=tag:moje-worker --shields-up
   sudo rm /root/tailscale-klic
   ```

   `--shields-up` zakáže všechna příchozí spojení na AI počítač přes Tailscale (worker žádná nepotřebuje).
   Označenému zařízení klíč nevyprší; ztracený počítač proto smažte v administraci Tailscale **a** odvolejte
   v Moje.

4. **Adresa Umbrelu:** na Umbrelu ji ukáže `tailscale ip -4`, případně administrace Tailscale (Machines).

## Instalace workeru

1. Stáhněte repozitář FinTermu (stejný, který máte přidaný v Umbrelu jako obchod) a přejděte v něm do složky
   `moje/worker`:

   ```
   git clone https://github.com/davidfreitagdev-oss/finterm-umbrel
   cd finterm-umbrel/moje/worker
   ```

   Když příkaz `git` chybí, doinstalujte ho: `sudo apt install git`.
2. Spusťte instalaci:

   ```
   sudo bash instalace.sh
   ```

Skript každý krok vysvětlí a před instalací balíčků se zeptá. Opakované spuštění je bezpečné, slouží i jako
aktualizace. Postupně:

1. zkontroluje Python 3.11 nebo novější (Ubuntu 24.04 má 3.12),
2. nabídne balíčky pro OCR (Tesseract s češtinou, angličtinou a němčinou, Poppler, převod fotek z iPhonu)
   a případně ffmpeg pro přepis řeči,
3. založí systémového uživatele `moje-worker` bez přihlášení,
4. nainstaluje program do `/opt/moje-worker` (patří správci, worker ho změnit nemůže),
5. zeptá se na adresu Umbrelu v Tailscale (`100.…`) a model a vytvoří `/etc/moje-worker/worker.conf`,
6. vytvoří složku `/var/lib/moje-worker` pro token (jen pro uživatele `moje-worker`),
7. nainstaluje služby systemd s omezeními: worker smí po síti jen na tento počítač a na adresu Umbrelu,
   nástroje nemají síť ani sockety, každý převod má vlastní dočasného uživatele, limit paměti a času;
   když se od posledního spuštění změnil program nebo jednotka, služba se restartuje,
8. spustí kontrolu `over`.

## Spárování

1. V Moje otevřete **Nastavení → AI počítač** a klepněte na **Připojit AI počítač**. Moje ukáže kód ve tvaru
   `ABCD-EFGH`. Kód platí 10 minut, jen jednou a má 5 pokusů.
2. Na AI počítači spusťte a kód zadejte:

   ```
   sudo -u moje-worker python3 -I /opt/moje-worker/moje_worker.py -k /etc/moje-worker/worker.conf spoj
   ```

   Příkaz na konci vypíše řádek „Otisk tohoto počítače: XXXX-XXXX“.

3. V Moje se objeví karta **Čeká na schválení** s řádkem **Otisk**. **Porovnejte ho** s tím, co vypsal příkaz.
   Je-li stejný, klepněte na **Schválit** a potvrďte heslem do Moje. Teprve pak dostane počítač první úlohu.
   Je-li jiný, čeká tam cizí počítač: klepněte na **Odmítnout** a vytvořte nový kód. Dokud čekající počítač
   neschválíte nebo neodmítnete, další se spárovat nemůže.
4. Spusťte službu:

   ```
   sudo systemctl start moje-worker
   ```

   Worker vedle běžící služby ručně (příkazem `bez`) nespouštějte. S jedním tokenem smí
   běžet jen jeden worker. Druhý na stejném počítači skončí hned s hláškou „Worker s tímto tokenem už na tomto
   počítači běží“. Druhý na jiném počítači nebo v jiném kontejneru Moje odmítne; ten čeká dvě minuty
   a pak skončí s hláškou „Se stejným tokenem už běží jiný worker“.

## Zkouška

```
sudo -u moje-worker python3 -I /opt/moje-worker/moje_worker.py -k /etc/moje-worker/worker.conf over
sudo -u moje-worker python3 -I /opt/moje-worker/moje_worker.py -k /etc/moje-worker/worker.conf stav
journalctl -u moje-worker -u 'moje-worker-nastroje@*' -f
```

- `over` zkontroluje všechno od Pythonu po model a u každé chybějící věci napíše, co udělat. Bez volby
  `--rychle` zkusí model krátkým dotazem bez dat; první načtení velkého modelu může trvat několik minut.
- Schopnosti (OCR, jazykový model, přepis řeči) worker ohlásí, jen když při startu prošla zkouška:
  zkušební PDF s textem „Moje 4711“ musí projít textovou vrstvou i OCR, model musí odpovědět, Whisper musí
  zpracovat sekundu ticha.
- V Moje se v **Nastavení → AI počítač** ukáže stav, čas posledního spojení, modely a fronta. Pak nechte AI zpracovat jeden
  e-mail nebo nahrajte jeden dokument a v logu sledujte řádek `úloha … hotovo`.

## Přepis řeči (nepovinné)

whisper.cpp není v balíčcích Ubuntu a vydání nemá hotový program pro Linux, je potřeba ho sestavit:

```
sudo apt install --no-install-recommends git cmake build-essential ffmpeg
git clone --depth 1 --branch v1.9.6 https://github.com/ggml-org/whisper.cpp
cd whisper.cpp
cmake -B build -DGGML_NATIVE=ON -DBUILD_SHARED_LIBS=OFF
cmake --build build -j --config Release --target whisper-cli
sudo install -m 0755 build/bin/whisper-cli /usr/local/bin/whisper-cli
```

Model stáhněte do souboru (asi 574 MB) a uložte do `/opt/moje-worker/modely`:

```
curl -fLo ggml-large-v3-turbo-q5_0.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
sudo install -m 0644 ggml-large-v3-turbo-q5_0.bin /opt/moje-worker/modely/
```

V `/etc/moje-worker/worker.conf` nastavte `[worker] stt = ano` a `[stt] model = /opt/moje-worker/modely/ggml-large-v3-turbo-q5_0.bin`,
pak `sudo systemctl restart moje-worker`. Whisper na tichu a hudbě vymýšlí text; volitelný model pro rozpoznání
řeči (`[stt] vad_model`, například `ggml-silero-v6.2.0.bin`) tomu brání. Nahrávky delší než 2 hodiny worker
odmítne. Přepis běží na procesoru; přístup ke grafické kartě role nástrojů nemá.

## Aktualizace

- **Worker:** stáhněte novou verzi repozitáře (ve složce `finterm-umbrel` příkazem `git pull`) a ve složce `moje/worker`
  znovu spusťte `sudo bash instalace.sh`. Aktualizace FinTermu v Umbrelu worker neaktualizuje.
  Nastavení a token zůstanou, služba se restartuje s novým programem. Instalace si pamatuje, s jakou verzí
  služba naposledy startovala (`/opt/moje-worker/.spustena-verze`), takže restart nevynechá ani po běhu, který
  skončil chybou.
- **Model:** `ollama pull <model>`. Worker si změny otisku všimne, novou verzi do minuty znovu vyzkouší a pak
  ji použije (u výsledků se objeví nový otisk). Pokud máte otisk zamčený v nastavení (`[llm] digest`), worker
  nový model odmítne, dokud otisk v nastavení neopravíte a službu nerestartujete.
- **Ubuntu:** běžné `sudo apt update && sudo apt upgrade`. Tesseract, ffmpeg a netpbm jsou ve větvi universe
  a bezpečnostní opravy pro ně často nevycházejí; proto je čte jen izolovaná role nástrojů.

## Odebrání

```
sudo bash instalace.sh --odinstalovat
```

Skript zastaví a odebere služby a program a zeptá se, jestli smazat token, nastavení a uživatele. Potom:

1. v Moje klepněte v **Nastavení → AI počítač** na **Odvolat**,
2. v administraci Tailscale počítač smažte (Machines),
3. Ollamu případně odeberte (`sudo systemctl disable --now ollama`) a balíčky, které nic jiného nepotřebuje.

## Docker

Složka `docker/` obsahuje variantu pro Docker: kontejner `worker` (síťová role), `nastroje` bez sítě
(`network_mode: none`) a Ollamu na vnitřní síti bez cesty ven.

**Omezení:** Docker neumí omezit, kam smí kontejner `worker` posílat data. Služba systemd to dělá pravidlem
`IPAddressAllow`: worker se dostane jen na tento počítač a na Umbrel. V Dockeru to hlídá jen pravidlo
v Tailscale a firewall počítače, takže napadený worker by se dostal i do domácí sítě. Kontejnery navíc spravuje
démon Dockeru s právy správce. Doporučená je proto varianta se systemd. Varianta pro Docker je neověřená
(nespouštěli jsme ji). Kontejnery mají `init: true`: malý init sklízí osiřelé procesy po spadlém nástroji
a `docker stop` je ukončí hned.

```
cd finterm-umbrel/moje/worker
cp docker/worker.conf.priklad docker/worker.conf          # doplňte adresu Umbrelu
docker compose -f docker/docker-compose.yml build
docker compose -f docker/docker-compose.yml -f docker/docker-compose.stahovani.yml up -d ollama
docker compose -f docker/docker-compose.yml exec ollama ollama pull gemma4:e4b-it-q4_K_M
docker compose -f docker/docker-compose.yml up -d --force-recreate ollama
docker compose -f docker/docker-compose.yml run --rm worker spoj
docker compose -f docker/docker-compose.yml up -d
docker compose -f docker/docker-compose.yml run --rm worker over
```

Obraz nemá whisper.cpp; přepis řeči v Dockeru vyžaduje vlastní úpravu obrazu.

## Řešení potíží

Chyby úloh mají dvě skupiny. **Chyby prostředí** (kód začíná `ENV`) znamenají potíž tohoto počítače:
úloha se vrátí do fronty bez započtení pokusu a Moje frontu na 5 minut pozastaví. Opakuje-li se tatáž chyba
prostředí u stejné úlohy potřetí během hodiny, worker ji nahlásí jako `REPEATED_ENV` a ta se už počítá.
**Ostatní chyby** se týkají konkrétní úlohy; Moje ji zkusí nejvýš třikrát.

| Hláška nebo kód | Co znamená | Co udělat |
|---|---|---|
| „odpověděl přesměrováním (HTTP 3xx)“ | adresa míří na špatný port, nejspíš na 8420, kde se Umbrel ptá na přihlášení, nebo je před Moje vaše vlastní proxy s přihlášením | V nastavení musí být adresa s portem 8421, například `http://100.101.102.103:8421`. Na Umbrelu nic nepovolujte. Worker přesměrování z bezpečnostních důvodů nikdy nenásleduje. |
| „odpověděla webová stránka“ | na adrese odpovídá něco jiného než Moje | jako výše |
| HTTP 421 | Moje odmítla adresu | Použijte adresu Umbrelu v Tailscale (100.x.y.z nebo `*.ts.net`). |
| „čekám na schválení“ | spárováno, neschváleno | V Moje porovnejte otisk a klepněte na **Schválit**. |
| služba skončila kódem 3 | přístup byl v Moje odvolán, token je smazaný | Znovu `spoj` s novým kódem. |
| služba skončila kódem 4 | chyba nastavení, text je v logu | Opravte nastavení, spusťte `over`, pak `sudo systemctl restart moje-worker`. |
| „Worker s tímto tokenem už … běží“ | worker je spuštěný dvakrát (služba a ručně) | Nechte běžet jen službu. |
| „Se stejným tokenem už běží jiný worker“ | stejný token používá i jiný počítač nebo kontejner | Zastavte ho, nebo tento počítač spárujte znovu: `spoj --znovu`. |
| `ENV_LLM_DOWN`, `ENV_LLM_HTTP`, `ENV_LLM_BUSY` | Ollama neběží nebo hlásí chybu | `sudo systemctl status ollama`, `journalctl -u ollama -n 50` |
| `ENV_MODEL_MISSING` | model není stažený | `ollama pull <model>` |
| `ENV_MODEL_CHANGED` | model se změnil (jiný otisk) | Worker ho do minuty znovu ověří; se zámkem v nastavení opravte `[llm] digest`. |
| `ENV_MODEL_CLOUD` | nastavený model běží v cloudu | Vyberte místní model. |
| `ENV_TOOLS` | role nástrojů neodpovídá | `sudo systemctl status moje-worker-nastroje.socket` |
| `ENV_TOOL_MISSING`, `ENV_OCR_LANG` | chybí program nebo jazyk | `over` vypíše, který balíček doinstalovat. |
| `CONTEXT` | text je delší než kontext modelu | Zvětšete `[llm] kontext` (ten platí pro úlohy, které kontext samy neurčí, a zabere víc paměti). `[llm] max_kontext` je jen strop pro úlohy, které si kontext určí samy. |
| `TIMEOUT` | model nebo nástroj nestihl limit | Menší model, případně vyšší `[llm] limit_s`. |
| `TOOL_CRASH`, `TOOL_LIMIT` | soubor shodil nástroj nebo překročil limit paměti | Nic. Může jít i o záměrně poškozený soubor; po třech pokusech Moje úlohu vzdá. |
| `PASSWORD`, `CORRUPT`, `TYPE` | dokument je zaheslovaný, poškozený nebo nepodporovaný | Otevřete ho v Moje ručně. |

Kódy ukončení programu: 0 v pořádku, 1 chyba, 2 špatné použití, 3 přístup odvolán, 4 chyba nastavení.
Systemd po kódech 3 a 4 službu znovu nespouští, protože by to nepomohlo.

## Přehled nastavení

Soubor `/etc/moje-worker/worker.conf`. Neobsahuje tajné údaje. Po změně `sudo systemctl restart moje-worker`.

| Sekce a klíč | Výchozí | Význam |
|---|---|---|
| `[server] adresa` | – | Adresa Moje na Umbrelu, vždy s portem 8421, např. `http://100.101.102.103:8421`. Nešifrované `http://` je povolené jen pro adresy Tailscale. Po změně adresy spusťte znovu `sudo bash instalace.sh`, aby se upravilo i omezení sítě. |
| `[server] nazev` | jméno počítače | Jméno, pod kterým počítač uvidíte v Moje. |
| `[worker] ocr`, `llm`, `stt` | ano, ano, ne | Které schopnosti nabízet. |
| `[worker] nastroje` | `/run/moje-worker-nastroje.sock` | Socket role nástrojů. `podproces` = bez izolace, jen na zkoušku. |
| `[llm] typ` | `ollama` | `ollama`, `llamacpp` (llama-server) nebo `vllm`. |
| `[llm] adresa` | `http://127.0.0.1:11434` | Jen tento počítač; výjimku povolí `vzdalena_adresa = ano` (Docker). |
| `[llm] model` | – | Název modelu. U llama.cpp může zůstat prázdný. |
| `[llm] digest` | prázdné | Zámek otisku modelu (`sha256:…`). Jen pro Ollamu; llama-server a vLLM otisk neposílají, u nich ho worker odmítne. |
| `[llm] kontext`, `max_kontext`, `max_vystup` | 8192, 32768, 4096 | Výchozí kontext, nejvyšší povolený kontext a nejdelší odpověď v tokenech. |
| `[llm] vlakna` | prázdné | Vlákna pro výpočet na procesoru. |
| `[llm] limit_s`, `nacteni_s` | 900, 300 | Limit jedné úlohy a navíc prvního načtení modelu (s). Platí pro celou odpověď modelu, i když přichází po částech. |
| `[llm] klic_soubor` | prázdné | Klíč pro llama-server nebo vLLM. |
| `[ocr] jazyky` | `ces+eng+deu` | Jazyky Tesseractu; všechny musí být nainstalované. |
| `[ocr] max_stran`, `limit_strany_s`, `max_mpx` | 100, 120, 60 | Nejvýš stran, limit na stranu, největší obrázek v megapixelech. |
| `[stt] model`, `vad_model`, `jazyk`, `vlakna`, `max_s` | –, –, `cs`, 4, 7200 | Whisper; vláken nejvýš 48 (limit procesů role nástrojů je 64). |
| `[limity] max_soubor_mb`, `limit_ulohy_s` | 64, 3600 | Největší soubor a nejdelší úloha; úloha nejvýš 3600 s, systemd převod po 3700 s ukončí. |
| `[programy] …` | názvy programů | Jiné umístění programů (např. `whisper = /usr/local/bin/whisper-cli`). |
