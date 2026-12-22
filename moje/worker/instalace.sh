#!/usr/bin/env bash
# Instalace workeru pro Moje (soukromá část aplikace FinTerm) na Ubuntu 24.04.
#
#   sudo bash instalace.sh                  nainstaluje nebo aktualizuje (opakované spuštění je bezpečné)
#   sudo bash instalace.sh --odinstalovat   odebere službu a program, na nastavení a token se zeptá
#
# Skript stahuje jen balíčky Ubuntu přes apt, a to až po vašem souhlasu. Nic z internetu nespouští.
# shellcheck disable=SC1111  # české uvozovky „“ v textech jsou záměrné
set -euo pipefail
umask 022

ZDROJ=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
PROGRAM_DIR=/opt/moje-worker
KONF_DIR=/etc/moje-worker
KONF=$KONF_DIR/worker.conf
STAV_DIR=/var/lib/moje-worker
UZIVATEL=moje-worker
UNIT_DIR=/etc/systemd/system
JEDNOTKY=(moje-worker.service moje-worker-nastroje.socket "moje-worker-nastroje@.service")
DOPLNEK_DIR=$UNIT_DIR/moje-worker.service.d
DOPLNEK=$DOPLNEK_DIR/adresa.conf
OLLAMA_DOPLNEK=$UNIT_DIR/ollama.service.d/moje.conf
# Otisk programu, jednotky a doplňku, se kterými služba naposledy startovala (rozhoduje o restartu).
SPUSTENO=$PROGRAM_DIR/.spustena-verze
BALICKY_OCR=(tesseract-ocr tesseract-ocr-ces tesseract-ocr-eng tesseract-ocr-deu tesseract-ocr-osd poppler-utils
  libjpeg-turbo-progs netpbm libheif-examples libheif-plugin-libde265)
BALICKY_STT=(ffmpeg)
PROGRAM=(python3 -I -X utf8 "$PROGRAM_DIR/moje_worker.py" -k "$KONF")

krok() { printf '\n== %s ==\n' "$*"; }
info() { printf '   %s\n' "$*"; }
chyba() { printf '\nChyba: %s\n' "$*" >&2; exit 1; }

terminal() { { : </dev/tty; } 2>/dev/null; }

# zeptej "otázka" a|n → návratový kód 0 = ano. Bez terminálu platí odpověď „ne“.
zeptej() {
  local odpoved vychozi=${2:-n} napoveda='[a/N]'
  [[ $vychozi == a ]] && napoveda='[A/n]'
  if ! terminal; then
    info "$1 → ne (skript neběží v terminálu)"
    return 1
  fi
  read -r -p "   $1 $napoveda " odpoved </dev/tty || return 1
  odpoved=${odpoved:-$vychozi}
  [[ $odpoved == [aAyY]* ]]
}

# zadej "otázka" "výchozí" → vypíše odpověď
zadej() {
  local odpoved=""
  if terminal; then
    read -r -p "   $1 [$2] " odpoved </dev/tty || true
  fi
  printf '%s' "${odpoved:-$2}"
}

pouziti() {
  sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

kontroly() {
  [[ $EUID -eq 0 ]] || chyba "Spusťte skript jako správce: sudo bash $0${1:+ $1}"
  [[ -d /run/systemd/system ]] || chyba "Tento počítač neběží se systemd. Použijte variantu pro Docker (složka docker/, viz CTIMNE.md)."
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    if [[ ${ID:-} != ubuntu || ${VERSION_ID:-} != 24.04 ]]; then
      info "Skript je vyzkoušený pro Ubuntu 24.04, tento systém je ${PRETTY_NAME:-neznámý}."
      zeptej "Pokračovat přesto?" n || exit 1
    fi
  fi
}

chybejici_balicky() {
  local b
  for b in "$@"; do
    dpkg-query -W -f='${Status}' "$b" 2>/dev/null | grep -q 'install ok installed' || printf '%s\n' "$b"
  done
}

hodnota_z_konfigurace() {  # hodnota_z_konfigurace sekce klíč
  awk -v sekce="[$1]" -v klic="$2" '
    /^[ \t]*\[/ { v = ($0 ~ "^[ \t]*" "\\" sekce) }
    v && $0 ~ "^[ \t]*" klic "[ \t]*=" {
      sub(/^[^=]*=[ \t]*/, ""); sub(/[ \t]+[#;].*$/, ""); sub(/[ \t]+$/, ""); print; exit
    }' "$KONF"
}

je_tailnet_ip() {
  local a b c d
  [[ $1 =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  a=${BASH_REMATCH[1]} b=${BASH_REMATCH[2]} c=${BASH_REMATCH[3]} d=${BASH_REMATCH[4]}
  ((a == 100 && b >= 64 && b <= 127 && c <= 255 && d <= 255))
}

instaluj_soubor() {  # instaluj_soubor zdroj cíl práva
  if [[ -f $2 ]] && cmp -s "$1" "$2"; then
    info "beze změny: $2"
  else
    install -m "$3" -o root -g root "$1" "$2"
    info "nainstalováno: $2"
  fi
}

# Otisk všeho, co síťová role načítá při startu. Liší se od uloženého → služba běží se starou verzí.
otisk_sluzby() {
  { cat "$PROGRAM_DIR/moje_worker.py" "$UNIT_DIR/moje-worker.service" "$DOPLNEK" 2>/dev/null || true; } | sha256sum | cut -d' ' -f1
}

zapis_konfiguraci() {
  local ip=$1 port=$2 model=$3 ocr=$4 stt=$5
  install -d -m 0755 -o root -g root "$KONF_DIR"
  cat >"$KONF.novy" <<EOF
# Nastavení workeru pro Moje, soukromou část aplikace FinTerm. Soubor neobsahuje tajné údaje: token je v $STAV_DIR.
# Po změně: sudo systemctl restart moje-worker
# Kontrola: sudo -u $UZIVATEL ${PROGRAM[*]} over

[server]
# Adresa Moje na Umbrelu přes Tailscale. Port je 8421.
adresa = http://$ip:$port
# Jméno, pod kterým se počítač ukáže v Moje (prázdné = jméno počítače).
nazev =

[worker]
stav = $STAV_DIR
nastroje = /run/moje-worker-nastroje.sock
ocr = $ocr
llm = ano
stt = $stt

[llm]
# ollama, llamacpp, nebo vllm. Model musí běžet na tomto počítači (127.0.0.1).
typ = ollama
adresa = http://127.0.0.1:11434
model = $model
# Otisk modelu (sha256:…). Prázdné = worker si ho zapamatuje při startu a změnu ohlásí.
digest =
# Kontext a nejdelší odpověď v tokenech
kontext = 8192
max_kontext = 32768
max_vystup = 4096
# Počet vláken pro výpočet na CPU (prázdné = výchozí hodnota Ollamy)
vlakna =
keep_alive = 10m
# Časový limit jedné úlohy a prvního načtení modelu v sekundách
limit_s = 900
nacteni_s = 300
# Jen pro llama.cpp a vLLM: soubor s klíčem (čitelný pro skupinu $UZIVATEL)
klic_soubor =

[ocr]
jazyky = ces+eng+deu
max_stran = 100
limit_strany_s = 120
max_mpx = 60

[stt]
# Model whisper.cpp, například $PROGRAM_DIR/modely/ggml-large-v3-turbo-q5_0.bin
model =
vad_model =
jazyk = cs
vlakna = 4
max_s = 7200

[limity]
max_soubor_mb = 64
limit_ulohy_s = 3600

[programy]
# whisper.cpp není v balíčcích Ubuntu; po sestavení sem patří celá cesta k programu whisper-cli.
whisper = /usr/local/bin/whisper-cli
EOF
  chmod 0644 "$KONF.novy"
  mv -f "$KONF.novy" "$KONF"
}

doplnek_adresy() {
  local adresa host ips dns
  adresa=$(hodnota_z_konfigurace server adresa)
  [[ -n $adresa ]] || chyba "V $KONF chybí [server] adresa."
  host=${adresa#*://}
  host=${host%%/*}
  host=${host%:*}
  if je_tailnet_ip "$host"; then
    ips=$host
    # Adresa je číslo: překlad jmen síťová role nepotřebuje, cestu k DNS jí proto úplně zavřeme.
    dns="InaccessiblePaths=-/run/systemd/resolve"
  else
    # getent při nepřeloženém jménu končí kódem 2; bez „|| true“ by skript skončil dřív, než chybu vysvětlí.
    ips=$(getent ahostsv4 "$host" | awk '{print $1}' | sort -u | tr '\n' ' ' || true)
    ips=${ips% }
    [[ -n $ips ]] || chyba "Jméno $host nejde přeložit na adresu. Je Tailscale připojený (tailscale status)?"
    info "Jméno $host má adresu $ips. Když se změní, spusťte instalaci znovu."
    info "Kvůli jménu smí worker i na místní DNS (127.0.0.53). Bezpečnější je zadat v nastavení IP adresu 100.x.y.z."
    ips="$ips 127.0.0.53"
    [[ $host == *.ts.net ]] && ips="$ips 100.100.100.100"
    dns="# Adresa je jméno: DNS zůstává povolené."
  fi
  install -d -m 0755 "$DOPLNEK_DIR"
  printf '# Vytvořil instalace.sh podle [server] adresa v %s. Po změně adresy spusťte instalaci znovu.\n[Service]\nIPAddressAllow=%s\n%s\n' \
    "$KONF" "$ips" "$dns" >"$DOPLNEK.novy"
  if [[ -f $DOPLNEK ]] && cmp -s "$DOPLNEK.novy" "$DOPLNEK"; then
    rm -f "$DOPLNEK.novy"
    info "beze změny: $DOPLNEK (povoleno: $ips)"
  else
    chmod 0644 "$DOPLNEK.novy"
    mv -f "$DOPLNEK.novy" "$DOPLNEK"
    info "worker smí po síti jen na tento počítač a na $ips"
  fi
}

instaluj() {
  local chci_ocr=ano chci_stt=ne balicky=() chybi=() ip port model otisk
  kontroly
  for f in moje_worker.py CTIMNE.md "${JEDNOTKY[@]/#/systemd/}" systemd/ollama-moje.conf; do
    [[ -f $ZDROJ/$f ]] || chyba "Chybí soubor $ZDROJ/$f. Spouštějte skript ze složky worker."
  done

  krok "1/8 Python"
  python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null \
    || chyba "Worker potřebuje Python 3.11 nebo novější (Ubuntu 24.04 má 3.12): sudo apt install python3"
  info "$(python3 --version) je v pořádku. Worker nepotřebuje žádné další balíčky Pythonu."

  krok "2/8 Programy pro čtení dokumentů a přepis řeči"
  info "Čtení dokumentů (OCR) potřebuje Tesseract s češtinou, Poppler a převod fotek z telefonu."
  info "Přepis řeči potřebuje ffmpeg a whisper.cpp; whisper.cpp se sestavuje ručně (CTIMNE.md, kapitola Přepis řeči)."
  if [[ -f $KONF ]]; then
    [[ $(hodnota_z_konfigurace worker ocr) == ano ]] || chci_ocr=ne
    [[ $(hodnota_z_konfigurace worker stt) == ano ]] && chci_stt=ano
    info "Podle nastavení: OCR $chci_ocr, přepis řeči $chci_stt."
  else
    zeptej "Bude tento počítač číst dokumenty a fotky (OCR)?" a || chci_ocr=ne
    zeptej "Bude přepisovat hlasové nahrávky?" n && chci_stt=ano
  fi
  [[ $chci_ocr == ano ]] && balicky+=("${BALICKY_OCR[@]}")
  [[ $chci_stt == ano ]] && balicky+=("${BALICKY_STT[@]}")
  if ((${#balicky[@]})); then
    mapfile -t chybi < <(chybejici_balicky "${balicky[@]}")
  fi
  if ((${#chybi[@]} == 0)); then
    info "Všechny potřebné balíčky jsou nainstalované."
  else
    info "Chybí balíčky: ${chybi[*]}"
    info "Pozor: tesseract, ffmpeg a netpbm jsou v Ubuntu ve větvi universe bez bezpečnostních oprav. Proto je čte jen izolovaná role bez sítě."
    if zeptej "Nainstalovat je teď přes apt (sudo apt install --no-install-recommends …)?" a; then
      apt-get update
      apt-get install -y --no-install-recommends "${chybi[@]}"
    else
      info "Přeskočeno. Později: sudo apt install --no-install-recommends ${chybi[*]}"
    fi
  fi

  krok "3/8 Systémový uživatel $UZIVATEL"
  if getent passwd "$UZIVATEL" >/dev/null; then
    info "Uživatel $UZIVATEL už existuje."
  else
    useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$UZIVATEL"
    info "Založen uživatel $UZIVATEL bez domovské složky a bez přihlášení. Pod ním běží síťová role."
  fi
  info "Role nástrojů dostává při každém převodu dočasného uživatele od systemd (DynamicUser)."

  krok "4/8 Program do $PROGRAM_DIR"
  install -d -m 0755 -o root -g root "$PROGRAM_DIR" "$PROGRAM_DIR/modely"
  instaluj_soubor "$ZDROJ/moje_worker.py" "$PROGRAM_DIR/moje_worker.py" 0644
  instaluj_soubor "$ZDROJ/CTIMNE.md" "$PROGRAM_DIR/CTIMNE.md" 0644
  info "Program patří správci a uživatel $UZIVATEL ho nemůže změnit."

  krok "5/8 Nastavení $KONF"
  if [[ -f $KONF ]]; then
    info "Nastavení už existuje, ponechávám ho beze změny."
  else
    info "Adresu Umbrelu v Tailscale zjistíte na Umbrelu příkazem „tailscale ip -4“ nebo v administraci Tailscale."
    while :; do
      ip=$(zadej "IP adresa Umbrelu v Tailscale (100.x.y.z):" "")
      je_tailnet_ip "$ip" && break
      terminal || chyba "Bez terminálu nejde adresu zadat. Vytvořte $KONF ručně podle CTIMNE.md."
      info "To není adresa z Tailscale (100.64.0.0 až 100.127.255.255). Zkuste to znovu."
    done
    port=$(zadej "Port Moje:" "8421")
    [[ $port =~ ^[0-9]{1,5}$ ]] || chyba "Port musí být číslo."
    model=$(zadej "Model v Ollamě (tabulka v CTIMNE.md):" "gemma4:e4b-it-q4_K_M")
    [[ $model =~ ^[A-Za-z0-9._:/-]+$ ]] || chyba "Neplatný název modelu."
    zapis_konfiguraci "$ip" "$port" "$model" "$chci_ocr" "$chci_stt"
    info "Uloženo. Soubor nemá tajné údaje, smí ho číst i role nástrojů."
  fi

  krok "6/8 Složka pro token a stav $STAV_DIR"
  install -d -m 0700 -o "$UZIVATEL" -g "$UZIVATEL" "$STAV_DIR"
  find "$STAV_DIR" -maxdepth 1 -type f -exec chown "$UZIVATEL:$UZIVATEL" {} + -exec chmod 0600 {} +
  info "Složku a token smí číst jen uživatel $UZIVATEL (práva 0700 a 0600)."

  krok "7/8 Služby systemd"
  for f in "${JEDNOTKY[@]}"; do
    instaluj_soubor "$ZDROJ/systemd/$f" "$UNIT_DIR/$f" 0644
  done
  doplnek_adresy
  systemctl daemon-reload
  systemctl enable --now moje-worker-nastroje.socket >/dev/null
  systemctl enable moje-worker.service >/dev/null
  info "Socket pro nástroje běží, služba moje-worker se spouští se systémem."
  if [[ -f $STAV_DIR/token.json ]]; then
    # Porovnává se s verzí z posledního restartu, ne jen se změnami v tomto běhu: když předchozí běh
    # skončil chybou po nakopírování programu, služba se restartuje teď.
    otisk=$(otisk_sluzby)
    if [[ $otisk != "$(cat "$SPUSTENO" 2>/dev/null || true)" ]] || ! systemctl is-active --quiet moje-worker.service; then
      systemctl restart moje-worker.service
      printf '%s\n' "$otisk" >"$SPUSTENO"
      info "Počítač je spárovaný, služba moje-worker běží s aktuální verzí."
    else
      info "Nic se nezměnilo, služba moje-worker běží dál."
    fi
  else
    info "Služba moje-worker se spustí až po spárování (krok níže)."
  fi
  if systemctl cat ollama.service >/dev/null 2>&1; then
    if [[ -f $OLLAMA_DOPLNEK ]] && cmp -s "$ZDROJ/systemd/ollama-moje.conf" "$OLLAMA_DOPLNEK"; then
      info "Ollama už má doplněk $OLLAMA_DOPLNEK (jen 127.0.0.1, bez cloudu)."
    else
      info "Doplněk pro Ollamu ji omezí na tento počítač (127.0.0.1) a vypne cloudové modely."
      if zeptej "Nainstalovat ho a Ollamu restartovat?" a; then
        install -d -m 0755 "$(dirname "$OLLAMA_DOPLNEK")"
        install -m 0644 "$ZDROJ/systemd/ollama-moje.conf" "$OLLAMA_DOPLNEK"
        systemctl daemon-reload
        systemctl restart ollama.service
        info "Hotovo."
      fi
    fi
  else
    info "Ollama tu zatím není. Postup instalace je v CTIMNE.md, kapitola Ollama."
  fi

  krok "8/8 Kontrola"
  runuser -u "$UZIVATEL" -- "${PROGRAM[@]}" over --rychle || true

  krok "Co dál"
  if [[ ! -f $STAV_DIR/token.json ]]; then
    info "1. V Moje otevřete Nastavení → AI počítač → Připojit AI počítač. Ukáže kód, platí 10 minut."
    info "2. Tady spusťte:  sudo -u $UZIVATEL ${PROGRAM[*]} spoj"
    info "3. V Moje porovnejte otisk s tím, který vypsal příkaz spoj. Je-li stejný, klepněte na Schválit a potvrďte heslem."
    info "4. Spusťte službu:  sudo systemctl start moje-worker"
  fi
  info "Stav:   sudo -u $UZIVATEL ${PROGRAM[*]} stav"
  info "Log:    journalctl -u moje-worker -u 'moje-worker-nastroje@*' -f"
}

odinstaluj() {
  local token_smazan=ne
  kontroly --odinstalovat
  krok "1/5 Zastavení služeb"
  systemctl disable --now moje-worker.service moje-worker-nastroje.socket >/dev/null 2>&1 || true
  info "Služby moje-worker a moje-worker-nastroje jsou zastavené a vypnuté."

  krok "2/5 Jednotky systemd"
  for f in "${JEDNOTKY[@]}"; do
    rm -f "$UNIT_DIR/$f"
  done
  rm -rf "$DOPLNEK_DIR"
  if [[ -f $OLLAMA_DOPLNEK ]] && zeptej "Odebrat i doplněk Ollamy ($OLLAMA_DOPLNEK)? Ollama pak bude mít výchozí nastavení." n; then
    rm -f "$OLLAMA_DOPLNEK"
    info "Doplněk Ollamy odebrán; Ollamu restartujte, až se vám to hodí: sudo systemctl restart ollama"
  fi
  systemctl daemon-reload
  systemctl reset-failed 'moje-worker*' >/dev/null 2>&1 || true
  info "Jednotky odebrány."

  krok "3/5 Program"
  rm -rf "$PROGRAM_DIR"
  info "Složka $PROGRAM_DIR odebrána (i se staženými modely Whisperu, pokud tam byly)."

  krok "4/5 Token a nastavení"
  if [[ -d $STAV_DIR ]] && zeptej "Smazat token a stav ($STAV_DIR)?" a; then
    rm -rf "$STAV_DIR"
    token_smazan=ano
    info "Token smazán."
  elif [[ -d $STAV_DIR ]]; then
    info "Token zůstal v $STAV_DIR."
  fi
  if [[ -d $KONF_DIR ]] && zeptej "Smazat nastavení ($KONF_DIR)?" n; then
    rm -rf "$KONF_DIR"
    info "Nastavení smazáno."
  fi

  krok "5/5 Uživatel $UZIVATEL"
  if getent passwd "$UZIVATEL" >/dev/null; then
    if [[ $token_smazan == ano || ! -d $STAV_DIR ]] && zeptej "Smazat systémového uživatele $UZIVATEL?" a; then
      userdel "$UZIVATEL"
      info "Uživatel smazán."
    else
      info "Uživatel $UZIVATEL zůstal."
    fi
  fi

  krok "Hotovo"
  info "V Moje ještě v Nastavení → AI počítač klepněte na Odvolat, aby token přestal platit i na Umbrelu."
  info "Balíčky Ubuntu skript neodebírá. Pokud je nic jiného nepotřebuje:"
  info "  sudo apt remove ${BALICKY_OCR[*]} ${BALICKY_STT[*]}"
  info "Počítač odeberte i z Tailscale (administrace → Machines), pokud ho už nepotřebujete."
}

case ${1:-} in
  "") instaluj ;;
  --odinstalovat) odinstaluj ;;
  -h | --help | --pomoc) pouziti ;;
  *)
    pouziti
    exit 2
    ;;
esac
