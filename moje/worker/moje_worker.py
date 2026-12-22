#!/usr/bin/env python3
"""Moje: program pro AI počítač (worker).

Jeden soubor, jen standardní knihovna Pythonu 3.11+, dvě role:
  bez      síťová role: drží token, bere úlohy z Moje (soukromá část aplikace FinTerm) a volá místní jazykový model.
           Cizí soubory (PDF, fotky, zvuk) nikdy neotevírá, jen je předá dál.
  nastroj  role nástrojů: nemá síť ani token a cizí soubory čte. S první rolí mluví přes unixový
           socket: řádek JSON s hlavičkou, bajty souboru, zpět řádky JSON.

Příkazy pro člověka: over, spoj, bez, stav, odpoj. Návod je v CTIMNE.md, protokol v docs/SPEC.md, kap. 8.
"""
import calendar
import configparser
import hashlib
import http.client
import ipaddress
import json
import math
import os
import queue
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

try:
    import fcntl
except ImportError:  # Windows: zámek přes msvcrt (jen pro testy, služba běží na Linuxu)
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None

VERSION = "1.0.0"
DEFAULT_CONFIG = "/etc/moje-worker/worker.conf"
KINDS = ("ocr", "llm", "stt")
TOOL_KINDS = ("ocr", "stt")

EXIT_OK, EXIT_FAIL, EXIT_USAGE, EXIT_REVOKED, EXIT_CONFIG = 0, 1, 2, 3, 4

POLL_S = 25
LEASE_S = 120.0
MAX_RESULT_BYTES = 4 * 1024 * 1024 - 64 * 1024
MAX_PAGE_CHARS = 200_000
MAX_RESULT_PAGES = 1000
MAX_JOB_RESPONSE = 4 * 1024 * 1024
MAX_SMALL_RESPONSE = 256 * 1024
MAX_LLM_RESPONSE = 16 * 1024 * 1024
MAX_TOOL_HEADER = 64 * 1024
MAX_TOOL_LINE = 8 * 1024 * 1024
SAFE_PATH = "/usr/local/bin:/usr/bin:/bin"
TAILNET = ipaddress.ip_network("100.64.0.0/10")
SERVICE_USER = "moje-worker"
# Program, který spouští roli nástrojů v režimu podproces a v režimu naslouchání (testy sem dosadí verzi s atrapami).
TOOL_ENTRY = os.path.abspath(__file__)

RE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
RE_TOKEN = re.compile(r"[0-9a-f]{64}")
RE_PAIR = re.compile(r"[A-HJKMNP-Z2-9]{8}")
RE_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,39}")
RE_LANGS = re.compile(r"[a-z]{3}(?:_[a-z]{1,8})?(?:\+[a-z]{3}(?:_[a-z]{1,8})?){0,7}")
RE_STT_LANG = re.compile(r"auto|[a-z]{2,3}")
RE_KEEP_ALIVE = re.compile(r"-?\d{1,6}[smh]?")
RE_CONTEXT = re.compile(r"context|exceed", re.I)
RE_MISSING = re.compile(r"[a-z_]{1,20}(?::[a-z0-9_]{1,20})?")

# Texty chyb jdou na server a do rozhraní. Nesmí obsahovat nic z obsahu úlohy.
MESSAGES = {
    "ENV_LLM_DOWN": "Jazykový model na AI počítači neodpovídá.",
    "ENV_LLM_HTTP": "Jazykový model na AI počítači hlásí vnitřní chybu.",
    "ENV_LLM_BUSY": "Jazykový model na AI počítači je přetížený.",
    "ENV_LLM_AUTH": "Jazykový model odmítl klíč z nastavení workeru.",
    "ENV_MODEL_MISSING": "Nastavený model na AI počítači chybí.",
    "ENV_MODEL_CHANGED": "Model na AI počítači se změnil. Worker ho do nové kontroly nepoužije.",
    "ENV_MODEL_CLOUD": "Nastavený model běží v cloudu. Worker ho nepoužije.",
    "ENV_TOOLS": "Nástroje pro čtení souborů na AI počítači neodpovídají.",
    "ENV_TOOL_MISSING": "Na AI počítači chybí program pro tento typ souboru.",
    "ENV_OCR_LANG": "Na AI počítači chybí jazyková data pro OCR.",
    "ENV_DISABLED": "AI počítač tento druh úloh teď nezpracovává.",
    "ENV_STOP": "AI počítač se vypíná. Úloha se vrací do fronty.",
    "INPUT": "Zadání úlohy je neplatné.",
    "KIND": "AI počítač tento druh úlohy nezná.",
    "TYPE": "Tento typ souboru AI počítač nepřečte.",
    "PASSWORD": "Dokument je chráněný heslem.",
    "CORRUPT": "Soubor je poškozený nebo nečitelný.",
    "TOO_LARGE": "Soubor nebo výsledek je větší, než AI počítač zpracuje.",
    "TOO_LONG": "Nahrávka je delší, než AI počítač zpracuje.",
    "CONTEXT": "Zadání je delší než kontext modelu.",
    "LLM_REQUEST": "Model zadání odmítl.",
    "LLM_REPLY": "Model vrátil neplatnou odpověď.",
    "LLM_FAILED": "Model při této úloze selhal.",
    "TIMEOUT": "Zpracování nestihlo časový limit.",
    "TOOL_CRASH": "Nástroj pro čtení souboru spadl.",
    "TOOL_LIMIT": "Nástroj překročil limit paměti nebo času.",
    "TOOL_FAILED": "Nástroj soubor nezpracoval.",
    "BLOB": "Soubor k úloze se nepodařilo stáhnout.",
    "REPEATED_ENV": "Úloha opakovaně narazila na chybu prostředí AI počítače.",
    "WORKER": "AI počítač narazil na vnitřní chybu.",
}
# Tyto chyby prostředí neříkají nic o stavu modelu ani nástrojů, schopnost proto nevypínají.
ENV_KEEP_CAPS = {"ENV_STOP", "ENV_DISABLED"}

KIND_LABEL = {"ocr": "čtení dokumentů (OCR)", "llm": "jazykový model", "stt": "přepis řeči"}
PACKAGE_HINT = {
    "tesseract": "tesseract-ocr", "pdfinfo": "poppler-utils", "pdftotext": "poppler-utils", "pdftoppm": "poppler-utils",
    "djpeg": "libjpeg-turbo-progs", "pamflip": "netpbm", "heif_convert": "libheif-examples libheif-plugin-libde265",
    "ffmpeg": "ffmpeg", "prlimit": "util-linux",
}

PROGRAMS = {
    "tesseract": "tesseract", "pdfinfo": "pdfinfo", "pdftotext": "pdftotext", "pdftoppm": "pdftoppm",
    "djpeg": "djpeg", "pamflip": "pamflip", "heif_convert": "heif-convert", "ffmpeg": "ffmpeg",
    "whisper": "whisper-cli", "prlimit": "prlimit",
}

DEFAULTS = {
    "server": {"adresa": "", "nazev": ""},
    "worker": {"stav": "/var/lib/moje-worker", "nastroje": "/run/moje-worker-nastroje.sock", "ocr": "ano", "llm": "ano", "stt": "ne"},
    "llm": {
        "typ": "ollama", "adresa": "http://127.0.0.1:11434", "model": "", "digest": "", "kontext": "8192",
        "max_kontext": "32768", "max_vystup": "4096", "vlakna": "", "keep_alive": "10m", "limit_s": "900",
        "nacteni_s": "300", "klic_soubor": "", "vzdalena_adresa": "ne",
    },
    "ocr": {"jazyky": "ces+eng+deu", "max_stran": "100", "limit_strany_s": "120", "max_mpx": "60", "dpi": "300", "tessdata": "", "pamet_mb": "3072"},
    "stt": {"model": "", "vad_model": "", "jazyk": "cs", "vlakna": "4", "max_s": "7200"},
    "limity": {"max_soubor_mb": "64", "limit_ulohy_s": "3600"},
    "programy": dict(PROGRAMS),
}
NUMBERS = {
    ("llm", "kontext"): (256, 1 << 20), ("llm", "max_kontext"): (256, 1 << 20), ("llm", "max_vystup"): (1, 1 << 20),
    ("llm", "vlakna"): (1, 512), ("llm", "limit_s"): (10, 86400), ("llm", "nacteni_s"): (10, 3600),
    ("ocr", "max_stran"): (1, MAX_RESULT_PAGES), ("ocr", "limit_strany_s"): (1, 3600), ("ocr", "max_mpx"): (1, 1000),
    ("ocr", "dpi"): (72, 600), ("ocr", "pamet_mb"): (256, 65536), ("stt", "vlakna"): (1, 48), ("stt", "max_s"): (1, 86400),
    ("limity", "max_soubor_mb"): (1, 4096), ("limity", "limit_ulohy_s"): (5, 3600),
}
# Horní meze výše musí zůstat pod tvrdými limity jednotky moje-worker-nastroje@.service: RuntimeMaxSec=3700
# (úloha nejvýš 3600 s) a TasksMax=64 (whisper nejvýš 48 vláken). Jinak by systemd převod ukončil dřív než worker.


# ───────────────────────── chyby a log ─────────────────────────

class JobError(Exception):
    """Chyba úlohy pro server. Kódy ENV* jsou chyby prostředí: server pokus nepočítá a frontu na 5 minut pozastaví."""

    def __init__(self, code):
        code = code if isinstance(code, str) and RE_CODE.fullmatch(code) else "TOOL_CRASH"
        super().__init__(code)
        self.code = code
        self.message = MESSAGES.get(code, "AI počítač úlohu nezpracoval.")

    @property
    def env(self):
        return self.code == "ENV" or self.code.startswith("ENV_")


class ConfigError(Exception):
    """Chyba nastavení. Text je pro člověka; worker skončí s kódem 4 a systemd ho znovu nespustí."""


class Revoked(Exception):
    """Server token odmítl (HTTP 401)."""


class NotApproved(Exception):
    """Spárováno, ale v aplikaci ještě neschváleno."""


class Duplicate(Exception):
    """Se stejným tokenem se právě ptá jiná instance workeru (HTTP 409 DUPLICATE)."""


def token_fingerprint(token):
    """Otisk tokenu XXXX-XXXX: stejný ukáže aplikace u stroje čekajícího na schválení (sha256 tokenu, prvních 8 znaků)."""
    h = hashlib.sha256(str(token).lower().encode("ascii")).hexdigest()[:8].upper()
    return f"{h[:4]}-{h[4:]}"


class Refused(Exception):
    def __init__(self, status, code, message):
        super().__init__(status)
        self.status, self.code, self.message = status, code, message


class Transient(Exception):
    def __init__(self, what, retry_after=None):
        super().__init__(what)
        self.what, self.retry_after = what, retry_after


class Cancelled(Exception):
    def __init__(self, reason=None):
        super().__init__(reason)
        self.reason = reason


class ResponseTooLarge(Exception):
    pass


class ConnectFailed(Exception):
    pass


_log_lock = threading.Lock()


def log(text):
    """Do logu patří jen druh úlohy, 8 znaků čísla, kód, počty a doby. Nikdy obsah, token ani hláška nástroje."""
    line = re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", str(text))[:400]
    with _log_lock:
        try:
            sys.stderr.write(f"moje-worker: {line}\n")
            sys.stderr.flush()
        except (OSError, ValueError):
            pass


def short(value):
    return str(value)[:8]


def clean_text(value, limit=200):
    return re.sub(r"[\x00-\x1f\x7f-\x9f  ‪-‮⁦-⁩]", " ", str(value))[:limit].strip()


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def load_json(data):
    """Bajty → hodnota JSON; ValueError, když to JSON v UTF-8 není."""
    try:
        return json.loads(data.decode("utf-8") if isinstance(data, (bytes, bytearray)) else data)
    except (UnicodeDecodeError, RecursionError) as e:
        raise ValueError(type(e).__name__) from None


def dump_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def json_size(value):
    return len(dump_json(value).encode("utf-8"))


# ───────────────────────── nastavení ─────────────────────────

class Config:
    def __init__(self, path):
        self.path = os.path.abspath(path)
        parser = configparser.ConfigParser(interpolation=None, inline_comment_prefixes=("#", ";"), empty_lines_in_values=False)
        try:
            with open(self.path, encoding="utf-8") as f:
                parser.read_file(f)
        except FileNotFoundError:
            raise ConfigError(f"Soubor s nastavením {self.path} neexistuje. Spusťte instalaci (sudo bash instalace.sh) "
                              "nebo zadejte jiný soubor volbou -k.") from None
        except PermissionError:
            raise ConfigError(f"Soubor s nastavením {self.path} nejde přečíst, chybí oprávnění.") from None
        except UnicodeDecodeError:
            raise ConfigError(f"Soubor s nastavením {self.path} není v kódování UTF-8.") from None
        except configparser.MissingSectionHeaderError:
            raise ConfigError(f"Soubor s nastavením {self.path} musí začínat sekcí, například [server].") from None
        except (configparser.DuplicateSectionError, configparser.DuplicateOptionError) as e:
            raise ConfigError(f"V souboru {self.path} je dvakrát uvedená sekce nebo klíč (řádek {getattr(e, 'lineno', '?')}).") from None
        except configparser.Error:
            raise ConfigError(f"Soubor s nastavením {self.path} má chybný tvar. Každý řádek má být „klíč = hodnota“.") from None
        self.data = {section: dict(values) for section, values in DEFAULTS.items()}
        self.warnings = []
        for section in parser.sections():
            if section not in DEFAULTS:
                self.warnings.append(f"Neznámá sekce [{clean_text(section, 40)}] v nastavení se nepoužije.")
                continue
            for key, value in parser.items(section):
                if key not in DEFAULTS[section]:
                    self.warnings.append(f"Neznámý klíč {clean_text(key, 40)} v sekci [{section}] se nepoužije.")
                    continue
                self.data[section][key] = value.strip()

    def get(self, section, key):
        return self.data[section][key]

    def flag(self, section, key):
        value = self.get(section, key).lower()
        if value in ("ano", "a", "yes", "true", "1"):
            return True
        if value in ("ne", "n", "no", "false", "0", ""):
            return False
        raise ConfigError(f"V nastavení [{section}] {key} má být „ano“, nebo „ne“.")

    def number(self, section, key):
        low, high = NUMBERS[(section, key)]
        value = self.get(section, key)
        if value == "" and DEFAULTS[section][key] == "":
            return None
        try:
            n = int(value)
        except ValueError:
            raise ConfigError(f"V nastavení [{section}] {key} má být celé číslo.") from None
        if not low <= n <= high:
            raise ConfigError(f"V nastavení [{section}] {key} má být číslo od {low} do {high}.")
        return n

    def enabled(self, kind):
        return self.flag("worker", kind)

    @property
    def state_dir(self):
        value = self.get("worker", "stav")
        if not value:
            raise ConfigError("V nastavení chybí složka pro stav workeru ([worker] stav).")
        return value

    def server_url(self):
        return check_server_url(self.get("server", "adresa"))

    def validate(self):
        for kind in KINDS:
            self.enabled(kind)
        self.flag("llm", "vzdalena_adresa")
        for section, key in NUMBERS:
            self.number(section, key)
        _ = self.state_dir
        target = self.get("worker", "nastroje")
        if target != "podproces" and not (target.startswith("/") or os.path.isabs(target)):
            raise ConfigError("V nastavení [worker] nastroje má být cesta k socketu (například /run/moje-worker-nastroje.sock).")
        if self.get("llm", "typ") not in ("ollama", "llamacpp", "vllm"):
            raise ConfigError("V nastavení [llm] typ má být ollama, llamacpp, nebo vllm.")
        if not RE_KEEP_ALIVE.fullmatch(self.get("llm", "keep_alive")):
            raise ConfigError("V nastavení [llm] keep_alive má být doba, například 10m.")
        if self.get("llm", "digest") and not normalize_digest(self.get("llm", "digest")):
            raise ConfigError("V nastavení [llm] digest má být otisk ve tvaru sha256:<64 znaků>, nebo nic.")
        if self.get("llm", "digest") and self.get("llm", "typ") != "ollama":
            raise ConfigError("Zámek otisku modelu ([llm] digest) umí worker jen u Ollamy. llama-server ani vLLM otisk modelu "
                              "neposílají, zámek by tiše neplatil. U typu llamacpp a vllm nechte digest prázdný.")
        if not RE_LANGS.fullmatch(self.get("ocr", "jazyky")):
            raise ConfigError("V nastavení [ocr] jazyky má být seznam jazyků Tesseractu, například ces+eng+deu.")
        if not RE_STT_LANG.fullmatch(self.get("stt", "jazyk")):
            raise ConfigError("V nastavení [stt] jazyk má být kód jazyka, například cs, nebo auto.")
        for name in PROGRAMS:
            value = self.get("programy", name)
            if value and not os.path.isabs(value) and not re.fullmatch(r"[A-Za-z0-9._+-]{1,64}", value):
                raise ConfigError(f"V nastavení [programy] {name} má být název programu, nebo celá cesta.")
        return self


def _host_ip(host):
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def is_loopback(host):
    ip = _host_ip(host)
    return host == "localhost" or (ip is not None and ip.is_loopback)


def _split_url(url, what):
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise ConfigError(f"{what} není platná adresa.") from None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ConfigError(f"{what} musí začínat http:// nebo https:// a obsahovat počítač, například http://100.101.102.103:8421.")
    if parts.username or parts.password or parts.query or parts.fragment or parts.path not in ("", "/"):
        raise ConfigError(f"{what} smí obsahovat jen protokol, počítač a port, bez cesty. Například http://100.101.102.103:8421.")
    host = parts.hostname
    return parts.scheme, host, port, (f"{parts.scheme}://[{host}]" if ":" in host else f"{parts.scheme}://{host}") + (f":{port}" if port else "")


def check_server_url(url):
    url = (url or "").strip()
    if not url:
        raise ConfigError("V nastavení chybí adresa Moje (sekce [server], klíč adresa).")
    scheme, host, _port, base = _split_url(url, "Adresa Moje")
    if scheme == "http":
        ip = _host_ip(host)
        if not (is_loopback(host) or host.endswith(".ts.net") or (ip is not None and ip.version == 4 and ip in TAILNET)):
            raise ConfigError("Nešifrované spojení (http://) je povolené jen přes Tailscale: adresa 100.x.y.z nebo jméno končící .ts.net. "
                              "Přes domácí síť by token i obsah úloh šly nešifrovaně. Použijte adresu Umbrelu v Tailscale.")
    return base


def check_llm_url(url, remote_ok):
    _scheme, host, _port, base = _split_url((url or "").strip(), "Adresa jazykového modelu")
    if not remote_ok and not is_loopback(host):
        raise ConfigError("Jazykový model musí běžet na tomto počítači (adresa http://127.0.0.1:…), texty úloh nesmí po síti jinam. "
                          "Výjimku povolí jen [llm] vzdalena_adresa = ano (například pro Docker).")
    return base


def normalize_digest(value):
    value = str(value or "").strip().lower()
    if value.startswith("sha256:"):
        value = value[7:]
    return value if re.fullmatch(r"[0-9a-f]{64}", value) else ""


# ───────────────────────── soubory se stavem ─────────────────────────

def write_private(path, text):
    """Atomický zápis, práva 0600. Spuštěno jako root: soubor dostane vlastníka složky (uživatele služby)."""
    folder = os.path.dirname(path) or "."
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".novy-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            st = os.stat(folder)
            os.chown(tmp, st.st_uid, st.st_gid)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def token_path(cfg):
    return os.path.join(cfg.state_dir, "token.json")


def state_path(cfg):
    return os.path.join(cfg.state_dir, "stav.json")


def load_token(cfg):
    path = token_path(cfg)
    try:
        with open(path, encoding="utf-8") as f:
            raw = f.read(8192)
    except FileNotFoundError:
        return None
    except PermissionError:
        raise ConfigError(f"Soubor {path} nejde přečíst. Spouštějte worker jako uživatel {SERVICE_USER} "
                          f"(sudo -u {SERVICE_USER} …).") from None
    except (OSError, ValueError):  # ValueError: soubor není v UTF-8
        raw = ""
    try:
        data = json.loads(raw)
    except ValueError:
        data = None
    if not (isinstance(data, dict) and isinstance(data.get("server"), str) and isinstance(data.get("workerId"), str)
            and RE_ID.fullmatch(data["workerId"]) and isinstance(data.get("token"), str) and RE_TOKEN.fullmatch(data["token"])):
        raise ConfigError("Soubor s tokenem je poškozený. Spusťte příkaz odpoj a spárujte počítač znovu.")
    return data


def save_token(cfg, data):
    os.makedirs(cfg.state_dir, mode=0o700, exist_ok=True)
    write_private(token_path(cfg), json.dumps(data, ensure_ascii=False, indent=1) + "\n")


def wipe_token(cfg, token=None):
    """Smaže token. S parametrem jen tehdy, když v souboru je pořád ten, který server odmítl."""
    path = token_path(cfg)
    try:
        if token is not None:
            with open(path, encoding="utf-8") as f:
                if json.loads(f.read(8192)).get("token") != token:
                    return False
        os.unlink(path)
        return True
    except (OSError, ValueError, AttributeError):
        return False


# ───────────────────────── HTTP ─────────────────────────

def _shutdown(sock):
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


class Cancel:
    """Zrušení jedné operace. Zavře registrovaná spojení, takže blokující čtení hned skončí."""

    def __init__(self):
        self._event = threading.Event()
        self._lock = threading.Lock()
        self._socks = set()
        self._hooks = []
        self.reason = None

    @property
    def cancelled(self):
        return self._event.is_set()

    def cancel(self, reason):
        with self._lock:
            if self.reason is None:
                self.reason = reason
            self._event.set()
            socks, hooks = list(self._socks), list(self._hooks)
        for sock in socks:
            _shutdown(sock)
        for fn in hooks:
            try:
                fn()
            except Exception:
                pass

    def attach(self, sock):
        with self._lock:
            if not self._event.is_set():
                self._socks.add(sock)
                return
        _shutdown(sock)

    def detach(self, sock):
        with self._lock:
            self._socks.discard(sock)

    def on_cancel(self, fn):
        with self._lock:
            if not self._event.is_set():
                self._hooks.append(fn)
                return
        fn()

    def wait(self, seconds):
        return self._event.wait(seconds)


def http_request(base, method, path, body=None, token=None, timeout=30.0, max_bytes=MAX_SMALL_RESPONSE, cancel=None,
                 headers=None, connect_timeout=10.0, deadline=None):
    """Jeden požadavek bez přesměrování a bez proxy (http.client nedělá ani jedno). → (status, hlavičky, tělo).

    timeout hlídá každé jednotlivé čtení. deadline (čas podle time.monotonic) hlídá celý požadavek, i když druhá
    strana posílá odpověď po kapkách; po něm spojení zavře a vyhodí TimeoutError."""
    parts = urlsplit(base)
    cls = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    conn = cls(parts.hostname, parts.port, timeout=connect_timeout)
    sock = watchdog = None
    expired = threading.Event()
    try:
        try:
            conn.connect()
        except OSError as e:
            raise ConnectFailed(type(e).__name__) from None
        sock = conn.sock
        sock.settimeout(timeout)
        if cancel is not None:
            cancel.attach(sock)
        if deadline is not None:
            def expire(s=sock):
                expired.set()
                _shutdown(s)

            watchdog = threading.Timer(max(0.0, deadline - time.monotonic()), expire)
            watchdog.daemon = True
            watchdog.start()
        h = {"User-Agent": f"moje-worker/{VERSION}", "Accept": "application/json", "Connection": "close"}
        data = None
        if body is not None:
            data = body if isinstance(body, bytes) else dump_json(body).encode("utf-8")
            h["Content-Type"] = "application/json; charset=utf-8"
        if token:
            h["Authorization"] = f"Bearer {token}"
        if headers:
            h.update(headers)
        conn.request(method, path, body=data, headers=h)
        resp = conn.getresponse()
        length = (resp.getheader("Content-Length") or "").strip()
        if length.isdigit() and int(length) > max_bytes:
            raise ResponseTooLarge()
        chunks, total = [], 0
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ResponseTooLarge()
            chunks.append(chunk)
        if expired.is_set():
            raise TimeoutError("deadline")
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, b"".join(chunks)
    except (OSError, http.client.HTTPException, ResponseTooLarge):
        # Zavřené spojení po vypršení termínu se může tvářit jako konec odpovědi nebo jako chyba sítě.
        if expired.is_set():
            raise TimeoutError("deadline") from None
        raise
    finally:
        if watchdog is not None:
            watchdog.cancel()
        if cancel is not None and sock is not None:
            cancel.detach(sock)
        conn.close()


def redirect_message(base):
    return (f"Server na adrese {base} odpověděl přesměrováním (HTTP 3xx), nejspíš na přihlašovací stránku. Adresa míří na špatný "
            "port, nebo je před ní vaše vlastní proxy s přihlášením. Přesměrování jsem z bezpečnostních důvodů nenásledoval "
            "a token jsem jinam neposlal. Opravte adresu v nastavení: Moje má port 8421, na portu 8420 je finanční část FinTermu "
            "za přihlášením do Umbrelu. Na Umbrelu se nic nepovoluje.")


def html_message(base):
    return (f"Na adrese {base} odpověděla webová stránka místo Moje. Adresa míří na špatný port, nebo je před ní vaše vlastní "
            "proxy s přihlášením. Opravte adresu v nastavení: Moje má port 8421, na portu 8420 je finanční část FinTermu.")


HOST_MESSAGE = ("Moje odmítla adresu, přes kterou se worker připojuje (HTTP 421). Použijte adresu Umbrelu "
                "v Tailscale (100.x.y.z nebo jméno končící .ts.net).")


def not_moje_message(base):
    return (f"Na adrese {base} neběží Moje, nebo má příliš starou verzi (cesta /worker/… neexistuje). Zkontrolujte port: "
            "Moje má 8421, finanční část FinTermu 8420. Když port sedí, aktualizujte v Umbrelu aplikaci FinTerm.")


def _error_code(headers, data):
    if "application/json" not in headers.get("content-type", "").lower():
        return ""
    try:
        code = load_json(data).get("code")
    except (ValueError, AttributeError):
        return ""
    return code if isinstance(code, str) and RE_CODE.fullmatch(code) else ""


def _error_message(headers, data):
    if "application/json" not in headers.get("content-type", "").lower():
        return ""
    try:
        message = load_json(data).get("error")
    except (ValueError, AttributeError):
        return ""
    return clean_text(message, 200) if isinstance(message, str) else ""


def _retry_after(headers):
    value = headers.get("retry-after", "").strip()
    return min(900, max(1, int(value))) if value.isdigit() else None


class Server:
    """Protokol /worker/* (SPEC kap. 8.1). Přesměrování se nikdy nenásleduje."""

    def __init__(self, base, token=None):
        self.base, self.token = base, token
        # náhodné číslo instance: server tak pozná druhý proces se stejným tokenem (jiný kontejner nebo počítač)
        self.instance = os.urandom(8).hex()

    def _call(self, method, path, body=None, timeout=30.0, max_bytes=MAX_SMALL_RESPONSE, cancel=None, auth=True):
        try:
            status, headers, data = http_request(self.base, method, path, body, self.token if auth else None, timeout, max_bytes, cancel)
        except (ConnectFailed, OSError, http.client.HTTPException):
            if cancel is not None and cancel.cancelled:
                raise Cancelled(cancel.reason) from None
            raise Transient("SIT") from None
        if 300 <= status < 400:
            raise ConfigError(redirect_message(self.base))
        if status == 421:
            raise ConfigError(HOST_MESSAGE)
        # Webová stránka jako běžná odpověď = jiný port nebo cizí proxy s přihlášením. Chybovou stránku 5xx nebo 429
        # (proxy při restartu aplikace) vyhodnotí volající podle stavu jako přechodnou a zkusí to znovu.
        if "text/html" in headers.get("content-type", "").lower() and (200 <= status < 300 or status in (401, 403, 404)):
            raise ConfigError(html_message(self.base))
        if status == 401 and auth:
            raise Revoked()
        return status, headers, data

    def _json(self, headers, data):
        if "application/json" not in headers.get("content-type", "").lower():
            raise Transient("PROTOKOL")
        try:
            value = load_json(data)
        except ValueError:
            raise Transient("PROTOKOL") from None
        if not isinstance(value, dict):
            raise Transient("PROTOKOL")
        return value

    def probe(self):
        """Odpovídá na adrese Moje? → (stav HTTP, ano/ne). Ptá se bez tokenu a jen na cestu /worker/*, jiné stroji nepatří.
        Moje na požadavek bez tokenu odpoví 401 s kódem TOKEN."""
        try:
            status, headers, data = self._call("POST", "/worker/beat", {}, timeout=10, auth=False)
        except ResponseTooLarge:
            raise Transient("PROTOKOL") from None
        if status >= 500:
            raise Transient(f"HTTP_{status}")
        return status, status == 401 and _error_code(headers, data) == "TOKEN"

    def pair(self, code, name, caps):
        try:
            status, headers, data = self._call("POST", "/worker/pair", {"code": code, "name": name, "version": VERSION, "caps": caps}, auth=False)
        except ResponseTooLarge:
            raise Transient("PROTOKOL") from None
        if status == 200:
            body = self._json(headers, data)
            token, worker_id = body.get("token"), body.get("workerId")
            if not (isinstance(token, str) and RE_TOKEN.fullmatch(token) and isinstance(worker_id, str) and RE_ID.fullmatch(worker_id)):
                raise Transient("PROTOKOL")
            # otisk se počítá z tokenu tady, ne z odpovědi: aplikace ho ukazuje ze stejného tokenu
            return worker_id, token, token_fingerprint(token)
        if status == 404:
            raise ConfigError(not_moje_message(self.base))
        raise Refused(status, _error_code(headers, data), _error_message(headers, data))

    def next(self, caps, models, load, cancel=None):
        try:
            status, headers, data = self._call("POST", "/worker/next", {"caps": caps, "models": models, "load": load, "instance": self.instance},
                                               timeout=POLL_S + 20, max_bytes=MAX_JOB_RESPONSE, cancel=cancel)
        except ResponseTooLarge:
            raise Transient("PROTOKOL") from None
        if status == 204:
            return None
        if status == 200:
            return self._json(headers, data)
        if status == 403 and _error_code(headers, data) == "NOT_APPROVED":
            raise NotApproved()
        if status == 409 and _error_code(headers, data) == "DUPLICATE":
            raise Duplicate()
        if status == 404:
            raise ConfigError(not_moje_message(self.base))
        if status in (429, 503):
            raise Transient(f"HTTP_{status}", _retry_after(headers))
        if status >= 500:
            raise Transient(f"HTTP_{status}")
        raise Transient(f"ODMITNUTO_{status}")

    def blob(self, job_id, max_bytes, cancel=None):
        try:
            status, _headers, data = self._call("GET", f"/worker/blob/{job_id}", timeout=120, max_bytes=max_bytes, cancel=cancel)
        except ResponseTooLarge:
            raise JobError("TOO_LARGE") from None
        except Transient:
            raise JobError("BLOB") from None
        if status == 200:
            return data
        if status == 409:
            raise Cancelled("server")
        raise JobError("BLOB")

    def beat(self, job_id, progress):
        try:
            status, headers, data = self._call("POST", "/worker/beat", {"id": job_id, "progress": progress, "instance": self.instance}, timeout=15)
        except ResponseTooLarge:
            raise Transient("PROTOKOL") from None
        if status == 200:
            return self._json(headers, data)
        if status == 403 and _error_code(headers, data) == "NOT_APPROVED":
            raise NotApproved()
        raise Transient(f"HTTP_{status}")

    def result(self, body):
        try:
            status, headers, data = self._call("POST", "/worker/result", dump_json(body).encode("utf-8"), timeout=120)
        except ResponseTooLarge:
            raise Transient("PROTOKOL") from None
        return status, _error_code(headers, data)


# ───────────────────────── jazykový model ─────────────────────────

def is_cloud_name(name):
    name = str(name).lower()
    return name.endswith("cloud") or ":cloud" in name or "-cloud" in name


def prepare_llm(inp, cfg):
    """Ověří neutrální zadání llm (SPEC 8.1 + nepovinné context, seed, think) a doplní výchozí hodnoty."""
    messages = inp.get("messages")
    if not isinstance(messages, list) or not 1 <= len(messages) <= 500:
        raise JobError("INPUT")
    out = []
    for m in messages:
        if not isinstance(m, dict) or m.get("role") not in ("system", "user", "assistant") or not isinstance(m.get("content"), str):
            raise JobError("INPUT")
        # Obrázky SPEC nezná. Dekódoval by je model mimo izolovanou roli nástrojů, proto se odmítají.
        if "images" in m:
            raise JobError("INPUT")
        out.append({"role": m["role"], "content": m["content"]})
    schema = inp.get("schema")
    if schema is not None and not isinstance(schema, dict) and schema != "json":
        raise JobError("INPUT")
    max_tokens = inp.get("maxTokens", 1024)
    if not _int(max_tokens) or max_tokens < 1:
        raise JobError("INPUT")
    temperature = inp.get("temperature", 0)
    if not _num(temperature) or not 0 <= temperature <= 2:
        raise JobError("INPUT")
    context = inp.get("context")
    if context is None:
        context = cfg.number("llm", "kontext")
    elif not _int(context) or context < 256:
        raise JobError("INPUT")
    seed = inp.get("seed")
    if seed is not None and (not _int(seed) or not -(2 ** 31) <= seed < 2 ** 31):
        raise JobError("INPUT")
    think = inp.get("think", False)
    if not (isinstance(think, bool) or think in ("low", "medium", "high")):
        raise JobError("INPUT")
    return {
        "messages": out, "schema": schema, "max_tokens": min(max_tokens, cfg.number("llm", "max_vystup")),
        "temperature": temperature, "context": min(context, cfg.number("llm", "max_kontext")), "seed": seed, "think": think,
    }


def _count(v):
    return v if _int(v) and v >= 0 else None


def _error_text(data):
    try:
        value = load_json(data)
    except ValueError:
        return data[:500].decode("utf-8", "replace")
    if isinstance(value, dict):
        err = value.get("error")
        if isinstance(err, dict):
            err = err.get("message") or err.get("type")
        if isinstance(err, str):
            return err[:500]
    return ""


class LLM:
    kind = "?"

    def __init__(self, cfg):
        self.cfg = cfg
        self.base = check_llm_url(cfg.get("llm", "adresa"), cfg.flag("llm", "vzdalena_adresa"))
        self.model = cfg.get("llm", "model")
        self.pinned = normalize_digest(cfg.get("llm", "digest")) or None
        self.config_pinned = self.pinned is not None
        self.digest = None
        self.name = self.model or None
        self.load_s = cfg.number("llm", "nacteni_s")
        self.default_ctx = cfg.number("llm", "kontext")
        self.keep_alive = cfg.get("llm", "keep_alive")
        self.threads = cfg.number("llm", "vlakna")
        self.fresh = True
        self.key = None
        key_file = cfg.get("llm", "klic_soubor")
        if key_file:
            try:
                with open(key_file, encoding="ascii") as f:
                    key = f.read(1024).strip()
            except (OSError, UnicodeDecodeError):
                raise ConfigError(f"Soubor s klíčem k modelu {key_file} nejde přečíst.") from None
            if not re.fullmatch(r"[\x21-\x7e]{1,512}", key):
                raise ConfigError(f"Soubor s klíčem k modelu {key_file} má neplatný obsah.")
            self.key = key

    def _request(self, method, path, body, timeout, max_bytes=MAX_SMALL_RESPONSE, cancel=None):
        headers = {"Authorization": f"Bearer {self.key}"} if self.key else None
        try:
            # timeout je celkový limit: model, který odpověď posílá po kouscích, úlohu déle nepodrží
            return http_request(self.base, method, path, body, None, timeout, max_bytes, cancel, headers, connect_timeout=5,
                                deadline=time.monotonic() + timeout)
        except ConnectFailed:
            raise JobError("ENV_LLM_DOWN") from None
        except ResponseTooLarge:
            raise JobError("LLM_REPLY") from None
        except TimeoutError:
            if cancel is not None and cancel.cancelled:
                raise Cancelled(cancel.reason) from None
            raise JobError("TIMEOUT") from None
        except (OSError, http.client.HTTPException):
            if cancel is not None and cancel.cancelled:
                raise Cancelled(cancel.reason) from None
            raise JobError("ENV_LLM_DOWN") from None

    def unpin(self):
        if not self.config_pinned:
            self.pinned = None

    def models_info(self):
        if not self.name:
            return []
        return [{"name": self.name, "digest": f"sha256:{self.digest}"}] if self.digest else [{"name": self.name}]

    def result_model(self):
        return f"{self.name}@sha256:{self.digest[:12]}" if self.digest else self.name

    def _http_error(self, status, data):
        if status == 400:
            return JobError("CONTEXT" if RE_CONTEXT.search(_error_text(data)) else "LLM_REQUEST")
        if status in (401, 403):
            return JobError("ENV_LLM_AUTH")
        if status == 404:
            return JobError("ENV_MODEL_MISSING")
        if status == 503:
            return JobError("ENV_LLM_BUSY")
        if status >= 500 or 300 <= status < 400:
            return self._classify_failure()
        return JobError("LLM_REQUEST")

    def _classify_failure(self):
        """Model vrátil 5xx. Když krátké volání bez dat projde, vadí úloha (počítá se jako pokus), jinak prostředí."""
        try:
            self.probe(60)
        except (JobError, Cancelled):
            return JobError("ENV_LLM_HTTP")
        return JobError("LLM_FAILED")


class Ollama(LLM):
    kind = "ollama"

    def check(self):
        if not self.model:
            raise JobError("ENV_MODEL_MISSING")
        if is_cloud_name(self.model):
            raise JobError("ENV_MODEL_CLOUD")
        status, _h, data = self._request("GET", "/api/tags", None, 15, MAX_LLM_RESPONSE)
        if status != 200:
            raise JobError("ENV_LLM_HTTP")
        try:
            models = load_json(data)["models"]
        except (ValueError, KeyError, TypeError):
            raise JobError("ENV_LLM_HTTP") from None
        want = self.model if ":" in self.model else f"{self.model}:latest"
        entry = next((m for m in models if isinstance(m, dict) and want in (m.get("name"), m.get("model"))), None) if isinstance(models, list) else None
        if entry is None:
            raise JobError("ENV_MODEL_MISSING")
        # Model z cloudu by poslal obsah úlohy mimo počítač; OLLAMA_NO_CLOUD=1 je druhá pojistka.
        if entry.get("remote_host") or entry.get("remote_model") or is_cloud_name(entry.get("name", "")):
            raise JobError("ENV_MODEL_CLOUD")
        digest = normalize_digest(entry.get("digest"))
        if not digest:
            raise JobError("ENV_LLM_HTTP")
        if self.pinned is None:
            if self.digest and digest != self.digest:
                log(f"model má nový otisk sha256:{digest[:12]}")
            self.pinned = digest
        elif digest != self.pinned:
            raise JobError("ENV_MODEL_CHANGED")
        self.digest, self.name = digest, want
        return self.models_info()

    def probe(self, timeout):
        body = {"model": self.name, "messages": [{"role": "user", "content": "ok"}], "stream": False, "keep_alive": self.keep_alive,
                "options": {"num_predict": 1, "num_ctx": self.default_ctx}}
        status, _h, data = self._request("POST", "/api/chat", body, timeout)
        self.fresh = False
        if status == 404:
            raise JobError("ENV_MODEL_MISSING")
        if status != 200:
            raise JobError("ENV_LLM_HTTP")
        try:
            ok = isinstance(load_json(data)["message"], dict)
        except (ValueError, KeyError, TypeError):
            ok = False
        if not ok:
            raise JobError("ENV_LLM_HTTP")

    def run(self, inp, limit_s, cancel):
        job = prepare_llm(inp, self.cfg)
        self.check()
        options = {"num_ctx": job["context"], "num_predict": job["max_tokens"], "temperature": job["temperature"]}
        if job["seed"] is not None:
            options["seed"] = job["seed"]
        if self.threads:
            options["num_thread"] = self.threads
        # Bez truncate/shift = false by Ollama dlouhý vstup tiše zkrátila a odpověď by vypadala v pořádku.
        body = {"model": self.name, "messages": job["messages"], "stream": False, "think": job["think"], "truncate": False,
                "shift": False, "keep_alive": self.keep_alive, "options": options}
        if job["schema"] is not None:
            body["format"] = job["schema"]
        timeout = limit_s + (self.load_s if self.fresh else 0)
        status, _h, data = self._request("POST", "/api/chat", body, timeout, MAX_LLM_RESPONSE, cancel)
        self.fresh = False
        if status != 200:
            raise self._http_error(status, data)
        try:
            answer = load_json(data)
            text = answer["message"]["content"]
            reason = answer.get("done_reason")
            done = answer.get("done")
        except (ValueError, KeyError, TypeError, AttributeError):
            raise JobError("LLM_REPLY") from None
        if not isinstance(text, str) or done is False or reason not in ("stop", "length"):
            raise JobError("LLM_REPLY")
        return {"text": text, "model": self.result_model(), "promptTokens": _count(answer.get("prompt_eval_count")),
                "outTokens": _count(answer.get("eval_count")), "truncated": reason == "length"}


class OpenAICompat(LLM):
    """llama.cpp (llama-server) a vLLM přes /v1/chat/completions."""

    def __init__(self, cfg, kind):
        super().__init__(cfg)
        self.kind = kind

    def check(self):
        status, _h, data = self._request("GET", "/v1/models", None, 15, MAX_SMALL_RESPONSE * 4)
        if status in (401, 403):
            raise JobError("ENV_LLM_AUTH")
        if status == 503:
            raise JobError("ENV_LLM_BUSY")
        if status != 200:
            raise JobError("ENV_LLM_HTTP")
        try:
            ids = [m["id"] for m in load_json(data)["data"] if isinstance(m, dict) and isinstance(m.get("id"), str)]
        except (ValueError, KeyError, TypeError):
            raise JobError("ENV_LLM_HTTP") from None
        if self.model:
            if self.model not in ids:
                raise JobError("ENV_MODEL_MISSING")
            self.name = self.model
        elif ids:
            self.name = ids[0]
        else:
            raise JobError("ENV_MODEL_MISSING")
        return self.models_info()

    def probe(self, timeout):
        body = {"model": self.name, "messages": [{"role": "user", "content": "ok"}], "max_tokens": 1, "stream": False}
        status, _h, data = self._request("POST", "/v1/chat/completions", body, timeout)
        self.fresh = False
        if status in (401, 403):
            raise JobError("ENV_LLM_AUTH")
        if status != 200:
            raise JobError("ENV_LLM_HTTP")
        try:
            ok = isinstance(load_json(data)["choices"], list)
        except (ValueError, KeyError, TypeError):
            ok = False
        if not ok:
            raise JobError("ENV_LLM_HTTP")

    def run(self, inp, limit_s, cancel):
        job = prepare_llm(inp, self.cfg)
        self.check()
        body = {"model": self.name, "messages": job["messages"], "max_tokens": job["max_tokens"],
                "temperature": job["temperature"], "stream": False, "chat_template_kwargs": {"enable_thinking": bool(job["think"])}}
        if job["seed"] is not None:
            body["seed"] = job["seed"]
        if job["schema"] == "json":
            body["response_format"] = {"type": "json_object"}
        elif job["schema"] is not None:
            body["response_format"] = {"type": "json_schema", "json_schema": {"name": "vystup", "schema": job["schema"]}}
        timeout = limit_s + (self.load_s if self.fresh else 0)
        status, _h, data = self._request("POST", "/v1/chat/completions", body, timeout, MAX_LLM_RESPONSE, cancel)
        self.fresh = False
        if status != 200:
            raise self._http_error(status, data)
        try:
            answer = load_json(data)
            choice = answer["choices"][0]
            text = choice["message"]["content"]
            reason = choice.get("finish_reason")
            usage = answer.get("usage") or {}
        except (ValueError, KeyError, TypeError, IndexError, AttributeError):
            raise JobError("LLM_REPLY") from None
        if not isinstance(text, str) or reason not in ("stop", "length") or not isinstance(usage, dict):
            raise JobError("LLM_REPLY")
        return {"text": text, "model": self.result_model(), "promptTokens": _count(usage.get("prompt_tokens")),
                "outTokens": _count(usage.get("completion_tokens")), "truncated": reason == "length"}


def make_llm(cfg):
    kind = cfg.get("llm", "typ")
    if kind == "ollama":
        return Ollama(cfg)
    if kind in ("llamacpp", "vllm"):
        return OpenAICompat(cfg, kind)
    raise ConfigError("V nastavení [llm] typ má být ollama, llamacpp, nebo vllm.")


# ───────────────────────── soubory: rozpoznání, rozměry, kvalita textu ─────────────────────────

HEIF_BRANDS = (b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1")
IMAGE_KINDS = ("jpeg", "png", "gif", "webp", "tiff", "heic", "avif")
AUDIO_KINDS = ("wav", "mp3", "ogg", "flac", "mp4", "amr", "matroska", "aac")
FFMPEG_FORMATS = "mov,mp3,flac,ogg,wav,amr,aac,matroska"


def sniff(b):
    """Typ podle prvních bajtů, nikdy podle přípony nebo údaje mime."""
    b = bytes(b[:1024])
    if b"%PDF-" in b:
        return "pdf"
    if b[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if b[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if b[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if b[:4] == b"RIFF" and b[8:12] == b"WEBP":
        return "webp"
    if b[:4] == b"RIFF" and b[8:12] == b"WAVE":
        return "wav"
    if b[4:8] == b"ftyp":
        brand = b[8:12]
        if brand in HEIF_BRANDS:
            return "heic"
        if brand in (b"avif", b"avis"):
            return "avif"
        return "mp4"
    if b[:4] in (b"II*\0", b"MM\0*"):
        return "tiff"
    if b[:4] == b"OggS":
        return "ogg"
    if b[:4] == b"fLaC":
        return "flac"
    if b[:6] == b"#!AMR\n" or b[:9] == b"#!AMR-WB\n":
        return "amr"
    if b[:4] == b"\x1a\x45\xdf\xa3":
        return "matroska"
    if len(b) > 1 and b[0] == 0xFF and (b[1] & 0xF6) == 0xF0:
        return "aac"
    if b[:3] == b"ID3" or (len(b) > 1 and b[0] == 0xFF and (b[1] & 0xE0) == 0xE0):
        return "mp3"
    return None


def _jpeg_segments(b):
    i = 2
    while i + 4 <= len(b):
        if b[i] != 0xFF:
            return
        marker = b[i + 1]
        if marker == 0xFF:
            i += 1
            continue
        if marker == 0x01 or 0xD0 <= marker <= 0xD8:
            i += 2
            continue
        size = struct.unpack(">H", b[i + 2:i + 4])[0]
        if size < 2:
            return
        yield marker, b[i + 4:i + 2 + size]
        if marker == 0xDA:
            return
        i += 2 + size


def _tiff_size(b):
    endian = "<" if b[:2] == b"II" else ">"
    if len(b) < 8:
        return None
    offset = struct.unpack(endian + "I", b[4:8])[0]
    if offset + 2 > len(b):
        return None
    count = struct.unpack(endian + "H", b[offset:offset + 2])[0]
    width = height = None
    for k in range(min(count, 500)):
        entry = b[offset + 2 + 12 * k:offset + 14 + 12 * k]
        if len(entry) < 12:
            break
        tag, typ = struct.unpack(endian + "HH", entry[:4])
        if typ == 3:
            value = struct.unpack(endian + "H", entry[8:10])[0]
        elif typ == 4:
            value = struct.unpack(endian + "I", entry[8:12])[0]
        else:
            continue
        if tag == 256:
            width = value
        elif tag == 257:
            height = value
    return (width, height) if width and height else None


def image_size(b):
    """(šířka, výška) z hlavičky bez dekódování. None = neznámé, takový soubor se odmítne."""
    kind = sniff(b)
    if kind == "png" and len(b) >= 24 and b[12:16] == b"IHDR":
        return struct.unpack(">II", b[16:24])
    if kind == "gif" and len(b) >= 10:
        return struct.unpack("<HH", b[6:10])
    if kind == "jpeg":
        for marker, seg in _jpeg_segments(b):
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC) and len(seg) >= 5:
                height, width = struct.unpack(">HH", seg[1:5])
                return width, height
        return None
    if kind == "webp" and len(b) >= 30:
        chunk = b[12:16]
        if chunk == b"VP8X":
            return 1 + int.from_bytes(b[24:27], "little"), 1 + int.from_bytes(b[27:30], "little")
        if chunk == b"VP8 " and b[23:26] == b"\x9d\x01\x2a":
            width, height = struct.unpack("<HH", b[26:30])
            return width & 0x3FFF, height & 0x3FFF
        if chunk == b"VP8L" and b[20] == 0x2F:
            bits = int.from_bytes(b[21:25], "little")
            return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
        return None
    if kind == "tiff":
        return _tiff_size(b)
    if kind in ("heic", "avif"):
        # vlastnost ispe: největší obrázek v souboru (ostatní jsou dlaždice a náhled)
        sizes = [struct.unpack(">II", b[m.end() + 4:m.end() + 12]) for m in re.finditer(b"ispe", b[:1 << 20]) if m.end() + 12 <= len(b)]
        return max(sizes, key=lambda s: s[0] * s[1]) if sizes else None
    return None


def exif_orientation(b):
    """1–8 ze segmentu APP1 v JPEG. Chybějící nebo vadný EXIF = 1. Tesseract podle EXIF sám neotáčí."""
    for marker, seg in _jpeg_segments(b):
        if marker != 0xE1 or seg[:6] != b"Exif\0\0":
            continue
        t = seg[6:]
        endian = {b"II": "<", b"MM": ">"}.get(t[:2])
        if not endian or len(t) < 8:
            return 1
        offset = struct.unpack(endian + "I", t[4:8])[0]
        if offset + 2 > len(t):
            return 1
        count = struct.unpack(endian + "H", t[offset:offset + 2])[0]
        for k in range(min(count, 200)):
            entry = t[offset + 2 + 12 * k:offset + 14 + 12 * k]
            if len(entry) < 12:
                return 1
            tag, typ = struct.unpack(endian + "HH", entry[:4])
            if tag == 0x0112 and typ == 3:
                value = struct.unpack(endian + "H", entry[8:10])[0]
                return value if 1 <= value <= 8 else 1
        return 1
    return 1


# EXIF → pamflip (netpbm 11.05 ještě nemá -transverse). -rotate270 = 90° po směru hodin.
PAMFLIP = {2: ["-leftright"], 3: ["-rotate180"], 4: ["-topbottom"], 5: ["-transpose"], 6: ["-rotate270"],
           7: ["-xform=transpose,rotate180"], 8: ["-rotate90"]}
# OSD Tesseractu: „Rotate: N“ = o kolik stupňů po směru hodin stranu otočit.
OSD_FLIP = {90: ["-rotate270"], 180: ["-rotate180"], 270: ["-rotate90"]}


def dpi_for_page(width_pt, height_pt, dpi=300, max_pixels=40_000_000, minimum=50):
    """DPI tak, aby strana měla nejvýš max_pixels. None = absurdně velká strana, nečíst."""
    try:
        area = width_pt / 72 * height_pt / 72
    except TypeError:
        return None
    if not math.isfinite(area) or area <= 0:
        return None
    value = min(dpi, math.floor(math.sqrt(max_pixels / area)))
    return value if value >= minimum else None


VOWELS = set("aeiouyáéíóúůýěäöüàèâêôAEIOUYÁÉÍÓÚŮÝĚÄÖÜrlRL")
FAKE_DIACRITICS = set("øØìÌèÈùÙòÒ¹¾»ïÏåÅ")
RE_WORD = re.compile(r"[^\W\d_]{3,}")


def text_layer_quality(text):
    """→ ('zadna'|'spatna'|'ok', důvody). Špatná vrstva (font bez ToUnicode, posunuté kódy, cp1250) se nahradí OCR."""
    chars = [c for c in text if not c.isspace()]
    alnum = sum(c.isalnum() for c in chars)
    if alnum < 40:
        return "zadna", ["malo-textu"]
    reasons = []
    n = len(chars)
    broken = sum(1 for c in chars if c == "�" or 0xE000 <= ord(c) <= 0xF8FF or ord(c) >= 0xF0000 or ord(c) < 32 or 0x7F <= ord(c) < 0xA0)
    if broken / n > 0.02:
        reasons.append("rozbite-znaky")
    letters = [c for c in chars if c.isalpha()]
    if letters:
        if sum(1 for c in letters if ord(c) > 0x24F) / len(letters) > 0.20:
            reasons.append("jine-pismo")
        if sum(1 for c in chars if c in FAKE_DIACRITICS) / len(letters) > 0.01:
            reasons.append("falesna-diakritika")
    words = RE_WORD.findall(text)
    if len(words) >= 8:
        if sum(1 for w in words if not VOWELS & set(w)) / len(words) > 0.30:
            reasons.append("nesmyslna-slova")
        if sum(1 for w in words if any(a.islower() and c.isupper() for a, c in zip(w, w[1:]))) / len(words) > 0.15:
            reasons.append("velka-pismena-uvnitr")
    parts = text.split()
    if sum(1 for p in parts if len(p) == 1 and p.isalpha()) / len(parts) > 0.45:
        reasons.append("prolozene-pismo")
    if sum(len(p) for p in parts if len(p) > 45) / n > 0.20:
        reasons.append("bez-mezer")
    if alnum / n < 0.55:
        reasons.append("moc-znamenek")
    return ("spatna" if reasons else "ok"), reasons


def parse_tsv(raw):
    """TSV z Tesseractu → {strana: (text, jistota 0–1 nebo None, počet slov)}."""
    pages = {}
    for line in raw.decode("utf-8", "replace").splitlines()[1:]:
        cols = line.split("\t", 11)
        if len(cols) < 12 or cols[0] != "5":
            continue
        try:
            page, block, par, row = (int(c) for c in cols[1:5])
            conf = float(cols[10])
        except ValueError:
            continue
        word = cols[11].strip()
        if not word:
            continue
        p = pages.setdefault(page, {"rows": {}, "confs": []})
        p["rows"].setdefault((block, par, row), []).append(word)
        if conf >= 0:
            p["confs"].append(conf)
    out = {}
    for page, p in pages.items():
        lines, last = [], None
        for (block, par, _row), words in p["rows"].items():
            if last is not None and (block, par) != last:
                lines.append("")
            lines.append(" ".join(words))
            last = (block, par)
        confs = p["confs"]
        out[page] = ("\n".join(lines), round(sum(confs) / len(confs) / 100, 3) if confs else None, sum(len(w) for w in p["rows"].values()))
    return out


def merge_pages(found):
    texts = [found[k][0] for k in sorted(found) if found[k][0]]
    words = sum(found[k][2] for k in found)
    weighted = [(found[k][1], found[k][2]) for k in found if found[k][1] is not None and found[k][2]]
    conf = round(sum(c * w for c, w in weighted) / sum(w for _, w in weighted), 3) if weighted else None
    return "\n\n".join(texts), conf, words


def parse_pdfinfo(text):
    """→ (počet stran, {strana: (šířka, výška) v bodech})."""
    pages, sizes = None, {}
    for line in text.splitlines():
        m = re.match(r"Pages:\s+(\d+)", line)
        if m:
            pages = int(m.group(1))
        m = re.match(r"Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)", line)
        if m:
            try:
                sizes[int(m.group(1))] = (float(m.group(2)), float(m.group(3)))
            except ValueError:
                pass
    return pages, sizes


_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def clean_page_text(text):
    return _CTRL.sub(" ", text.replace("\f", "\n")).strip("\n ")


def utf16_len(text):
    """Délka textu tak, jak ji měří server v JavaScriptu: znak mimo základní rovinu (𝑥, emoji) se počítá dvakrát."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def fit_text(text):
    """Zkrátí text strany na MAX_PAGE_CHARS jednotek UTF-16, aniž by rozdělil dvojici náhradních znaků."""
    if len(text) <= MAX_PAGE_CHARS // 2:
        return text, False
    raw = text.encode("utf-16-le", "surrogatepass")
    if len(raw) <= 2 * MAX_PAGE_CHARS:
        return text, False
    raw = raw[:2 * MAX_PAGE_CHARS]
    if 0xD800 <= int.from_bytes(raw[-2:], "little") <= 0xDBFF:
        raw = raw[:-2]
    return raw.decode("utf-16-le", "surrogatepass"), True


def sample_pdf(text):
    """Nejmenší platné PDF s jednou stranou a textem v Helvetice: zkouška OCR bez cizích dat."""
    stream = f"BT /F1 48 Tf 72 700 Td ({text}) Tj ET".encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    for offset in offsets:
        out += b"%010d 00000 n \n" % offset
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    return bytes(out)


def silence_wav(seconds=1.0, rate=16000):
    n = int(seconds * rate) * 2
    return (b"RIFF" + struct.pack("<I", 36 + n) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
            + b"data" + struct.pack("<I", n) + bytes(n))


# ───────────────────────── role nástrojů (bez sítě) ─────────────────────────

def find_program(cfg, name):
    """Program z [programy] jako seznam pro Popen, nebo None. Hledá se jen v systémových složkách."""
    value = cfg.get("programy", name)
    if not value:
        return None
    if os.path.isabs(value):
        return [value] if os.path.isfile(value) and os.access(value, os.X_OK) else None
    found = shutil.which(value, path=SAFE_PATH if os.name == "posix" else None)
    return [found] if found else None


def child_env(workdir):
    """Nástroje dostanou čisté prostředí: žádné proměnné workeru, žádná proxy."""
    env = {"PATH": SAFE_PATH, "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "HOME": workdir, "TMPDIR": workdir, "OMP_THREAD_LIMIT": "1"}
    if os.name == "nt":
        env["SYSTEMROOT"] = os.environ.get("SYSTEMROOT", "")
    return env


def _kill(proc):
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except OSError:
        pass


def _read_head(path, limit):
    try:
        with open(path, "rb") as f:
            return f.read(limit)
    except OSError:
        return b""


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


LIMIT_SIGNALS = {getattr(signal, n) for n in ("SIGKILL", "SIGXCPU", "SIGXFSZ") if hasattr(signal, n)}


class ToolJob:
    """Jeden převod v roli nástrojů. Vlastní pracovní složka, každý program s limity a vlastní skupinou procesů."""

    def __init__(self, cfg, out, max_s):
        self.cfg = cfg
        self.out = out
        self.deadline = time.monotonic() + max_s
        self.cancelled = threading.Event()
        self.lock = threading.Lock()
        self.proc = None
        self.counter = 0
        self._langs = None
        base = (os.environ.get("RUNTIME_DIRECTORY") or "").split(":")[0]
        self.workdir = tempfile.mkdtemp(prefix="prace-", dir=base if base and os.path.isdir(base) else None)
        self.page_limit = cfg.number("ocr", "limit_strany_s")
        self.mem = cfg.number("ocr", "pamet_mb") * 1024 * 1024
        self.max_pixels = cfg.number("ocr", "max_mpx") * 1_000_000
        self.render_pixels = min(self.max_pixels, 40_000_000)
        self.dpi = cfg.number("ocr", "dpi")
        tessdata = cfg.get("ocr", "tessdata")
        self.tessdata = ["--tessdata-dir", tessdata] if tessdata else []

    # pomůcky

    def path(self, name):
        return os.path.join(self.workdir, name)

    def write(self, name, data):
        path = self.path(name)
        with open(path, "wb") as f:
            f.write(data)
        return path

    def emit(self, message):
        line = dump_json(message).encode("utf-8") + b"\n"
        with self.lock:
            try:
                self.out.write(line)
                self.out.flush()
            except (OSError, ValueError):
                self.cancel()

    def progress(self, value):
        self.emit({"p": round(min(1.0, max(0.0, value)), 3)})

    def cancel(self):
        self.cancelled.set()
        with self.lock:
            proc = self.proc
        if proc is not None:
            _kill(proc)

    def cleanup(self):
        shutil.rmtree(self.workdir, ignore_errors=True)

    def left(self):
        return self.deadline - time.monotonic()

    def _limited(self, limits, wait):
        if not sys.platform.startswith("linux"):
            return []
        prlimit = find_program(self.cfg, "prlimit")
        if not prlimit:
            return []
        options = [f"--fsize={2 << 30}", "--nofile=256", "--core=0"]
        if limits in ("full", "cpu"):
            options.append(f"--cpu={int(wait) + 5}")
        if limits == "full":
            options.append(f"--as={self.mem}")
        return prlimit + options + ["--"]

    def run(self, name, args, limit_s, out_file=None, max_out=4 << 20, limits="full"):
        """Spustí program bez shellu. → (návratový kód, stdout nebo None, začátek stderr). stderr se nikam neposílá."""
        program = find_program(self.cfg, name)
        if not program:
            raise JobError("ENV_TOOL_MISSING")
        if self.cancelled.is_set():
            raise Cancelled()
        left = self.left()
        if left <= 0:
            raise JobError("TIMEOUT")
        wait = max(0.1, min(limit_s, left))
        argv = self._limited(limits, wait) + program + [str(a) for a in args]
        self.counter += 1
        capture = out_file is None
        out_path = out_file or self.path(f".vystup-{self.counter}")
        err_path = self.path(f".chyby-{self.counter}")
        extra = {"start_new_session": True} if os.name == "posix" else {}
        try:
            with open(out_path, "wb") as fo, open(err_path, "wb") as fe:
                proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=fo, stderr=fe, cwd=self.workdir,
                                        env=child_env(self.workdir), close_fds=True, **extra)
        except OSError:
            raise JobError("ENV_TOOL_MISSING") from None
        with self.lock:
            self.proc = proc
        if self.cancelled.is_set():
            _kill(proc)
        try:
            rc = proc.wait(timeout=wait)
        except subprocess.TimeoutExpired:
            _kill(proc)
            proc.wait()
            if self.cancelled.is_set():
                raise Cancelled() from None
            raise JobError("TIMEOUT") from None
        finally:
            with self.lock:
                self.proc = None
        if self.cancelled.is_set():
            raise Cancelled()
        err = _read_head(err_path, 65536)
        _unlink(err_path)
        out = None
        if capture:
            out = _read_head(out_path, max_out)
            _unlink(out_path)
        if rc < 0:
            raise JobError("TOOL_LIMIT" if -rc in LIMIT_SIGNALS else "TOOL_CRASH")
        if os.name == "nt" and rc >= 0xC0000000:
            raise JobError("TOOL_CRASH")
        return rc, out, err

    # OCR

    def installed_langs(self):
        if self._langs is None:
            rc, out, _err = self.run("tesseract", [*self.tessdata, "--list-langs"], 30)
            langs = set()
            if rc == 0:
                for line in out.decode("utf-8", "replace").splitlines()[1:]:
                    name = line.strip()
                    if re.fullmatch(r"[A-Za-z0-9_]{1,32}", name):
                        langs.add(name)
            self._langs = langs
        return self._langs

    def choose_langs(self, requested):
        if requested is None:
            requested = self.cfg.get("ocr", "jazyky")
        if not isinstance(requested, str) or not RE_LANGS.fullmatch(requested):
            raise JobError("INPUT")
        have = self.installed_langs()
        chosen = [lang for lang in dict.fromkeys(requested.split("+")) if lang in have]
        if not chosen:
            raise JobError("ENV_OCR_LANG")
        return "+".join(chosen)

    def tesseract(self, image, dpi, langs):
        args = [image, "stdout", *self.tessdata, "-l", langs, "--oem", "1", "--psm", "3"]
        if dpi:
            args += ["--dpi", str(dpi)]
        rc, out, err = self.run("tesseract", args + ["tsv"], self.page_limit, max_out=16 << 20)
        # Tesseract 5 při chybějícím jazyce může skončit kódem 0 a chybu jen vypsat.
        if b"Failed loading language" in err or b"Error opening data file" in err:
            raise JobError("ENV_OCR_LANG")
        if rc != 0:
            raise JobError("TOOL_FAILED")
        return parse_tsv(out)

    def osd_rotation(self, image, dpi):
        try:
            if "osd" not in self.installed_langs():
                return 0
            rc, out, _err = self.run("tesseract", [image, "stdout", *self.tessdata, "--psm", "0", "--dpi", str(dpi), "-l", "osd"], min(60, self.page_limit))
        except JobError as e:
            if e.env or self.left() <= 0:
                raise
            return 0
        m = re.search(rb"Rotate:\s*(\d+)", out or b"") if rc == 0 else None
        return int(m.group(1)) if m else 0

    def ocr_pnm(self, image, dpi, langs):
        text, conf, words = merge_pages(self.tesseract(image, dpi, langs))
        if words < 15 or (conf is not None and conf < 0.55):
            rotation = self.osd_rotation(image, dpi)
            if rotation in OSD_FLIP and find_program(self.cfg, "pamflip"):
                turned = self.path(f"otoceno-{self.counter}.pgm")
                try:
                    rc, _out, _err = self.run("pamflip", [*OSD_FLIP[rotation], image], 60, out_file=turned)
                    if rc == 0:
                        text2, conf2, words2 = merge_pages(self.tesseract(turned, dpi, langs))
                        if words2 * (conf2 or 0) > words * (conf or 0):
                            text, conf, words = text2, conf2, words2
                finally:
                    _unlink(turned)
        return clean_page_text(text), conf, words

    def ocr(self, data, inp):
        langs = self.choose_langs(inp.get("langs"))
        limit = self.cfg.number("ocr", "max_stran")
        max_pages = inp.get("maxPages", limit)
        if not _int(max_pages) or max_pages < 1:
            raise JobError("INPUT")
        kind = sniff(data)
        if kind == "pdf":
            return self.ocr_pdf(data, langs, min(max_pages, limit))
        if kind in IMAGE_KINDS:
            return self.ocr_image(data, kind, langs)
        raise JobError("TYPE")

    def pdf_text(self, src, n):
        try:
            rc, out, _err = self.run("pdftotext", ["-layout", "-enc", "UTF-8", "-f", n, "-l", n, src, "-"], 30, max_out=4 << 20)
        except JobError as e:
            if e.code in ("TIMEOUT", "TOOL_FAILED") and self.left() > 0:
                return ""
            raise
        return clean_page_text(out.decode("utf-8", "replace")) if rc == 0 else ""

    def pdf_page_ocr(self, src, n, size, langs):
        width, height = size or (595.0, 842.0)
        dpi = dpi_for_page(width, height, self.dpi, self.render_pixels)
        if dpi is None:
            return "", None
        base = self.path(f"strana-{n}")
        pgm = base + ".pgm"
        try:
            rc, _out, _err = self.run("pdftoppm", ["-r", dpi, "-gray", "-f", n, "-l", n, "-singlefile", src, base], self.page_limit)
            if rc != 0 or not os.path.isfile(pgm):
                raise JobError("TOOL_FAILED")
            text, conf, _words = self.ocr_pnm(pgm, dpi, langs)
        finally:
            _unlink(pgm)
        return text, conf

    def ocr_pdf(self, data, langs, max_pages):
        src = self.write("vstup.pdf", data)
        rc, out, err = self.run("pdfinfo", ["-f", 1, "-l", max_pages, src], 60)
        if b"Incorrect password" in err:
            raise JobError("PASSWORD")
        if rc != 0:
            raise JobError("CORRUPT")
        total, sizes = parse_pdfinfo(out.decode("utf-8", "replace"))
        if not total:
            raise JobError("CORRUPT")
        count = min(total, max_pages)
        truncated = total > max_pages
        pages, failed, first_failure = [], 0, None
        for n in range(1, count + 1):
            self.progress((n - 1) / count)
            layer = self.pdf_text(src, n)
            if text_layer_quality(layer)[0] == "ok":
                text, cut = fit_text(layer)
                pages.append({"n": n, "text": text, "source": "text", "conf": None})
                truncated |= cut
                continue
            try:
                text, conf = self.pdf_page_ocr(src, n, sizes.get(n), langs)
            except JobError as e:
                # Jedna nečitelná strana dokument nepotopí; pád nebo limit nástroje ano (může jít o útok).
                if e.env or e.code not in ("TIMEOUT", "TOOL_FAILED") or self.left() <= 0:
                    raise
                failed += 1
                first_failure = first_failure or e.code
                text, conf = "", None
            text, cut = fit_text(text)
            truncated |= cut
            pages.append({"n": n, "text": text, "source": "ocr", "conf": conf})
        if failed and failed == count:
            raise JobError(first_failure)
        self.progress(1.0)
        return {"pages": pages, "truncated": truncated}

    def jpeg_to_pgm(self, src, pixels, orientation):
        pgm = self.path("obrazek.pgm")
        args = ["-grayscale", "-pnm"]
        for scale, factor in (("1/2", 4), ("1/4", 16), ("1/8", 64)):
            if pixels > self.render_pixels and pixels / factor <= self.render_pixels:
                args += ["-scale", scale]
                break
        else:
            if pixels > self.render_pixels:
                args += ["-scale", "1/8"]
        rc, _out, _err = self.run("djpeg", args + [src], 120, out_file=pgm)
        if rc != 0 or not os.path.isfile(pgm) or os.path.getsize(pgm) == 0:
            raise JobError("CORRUPT")
        flip = PAMFLIP.get(orientation)
        if flip:
            turned = self.path("obrazek-otoceny.pgm")
            rc, _out, _err = self.run("pamflip", flip + [pgm], 120, out_file=turned)
            if rc != 0:
                raise JobError("TOOL_FAILED")
            os.replace(turned, pgm)
        return pgm

    def heif_to_jpeg(self, src):
        out = self.path("prevod.jpg")
        rc, _out, _err = self.run("heif_convert", ["-q", "95", src, out], 180)
        found = next((p for p in (out, self.path("prevod-1.jpg"), self.path("prevod-primary.jpg")) if os.path.isfile(p) and os.path.getsize(p) > 0), None)
        if rc != 0 or found is None:
            raise JobError("CORRUPT")
        size = image_size(_read_head(found, 1 << 20))
        if size and size[0] * size[1] > self.max_pixels:
            raise JobError("TOO_LARGE")
        return found

    def ocr_image(self, data, kind, langs):
        size = image_size(data)
        if not size or size[0] <= 0 or size[1] <= 0:
            raise JobError("CORRUPT")
        pixels = size[0] * size[1]
        if pixels > self.max_pixels:
            raise JobError("TOO_LARGE")
        self.progress(0.0)
        if kind == "jpeg":
            pgm = self.jpeg_to_pgm(self.write("vstup.jpg", data), pixels, exif_orientation(data))
        elif kind in ("heic", "avif"):
            # heif-convert obrázek natočí sám a EXIF přepíše na 1, podruhé se proto neotáčí.
            pgm = self.jpeg_to_pgm(self.heif_to_jpeg(self.write(f"vstup.{kind}", data)), pixels, 1)
        else:
            found = self.tesseract(self.write(f"vstup.{kind}", data), None, langs)
            pages, truncated = [], len(found) > MAX_RESULT_PAGES
            for n, key in enumerate(sorted(found)[:MAX_RESULT_PAGES], 1):
                text, cut = fit_text(clean_page_text(found[key][0]))
                truncated |= cut
                pages.append({"n": n, "text": text, "source": "ocr", "conf": found[key][1]})
            self.progress(1.0)
            return {"pages": pages or [{"n": 1, "text": "", "source": "ocr", "conf": None}], "truncated": truncated}
        text, conf, _words = self.ocr_pnm(pgm, 300, langs)
        text, cut = fit_text(text)
        self.progress(1.0)
        return {"pages": [{"n": 1, "text": text, "source": "ocr", "conf": conf}], "truncated": cut}

    # přepis řeči

    def stt(self, data, inp):
        if sniff(data) not in AUDIO_KINDS:
            raise JobError("TYPE")
        lang = inp.get("lang") or self.cfg.get("stt", "jazyk")
        if not isinstance(lang, str) or not RE_STT_LANG.fullmatch(lang):
            raise JobError("INPUT")
        model = self.cfg.get("stt", "model")
        vad = self.cfg.get("stt", "vad_model")
        if not model or not os.path.isfile(model) or (vad and not os.path.isfile(vad)):
            raise JobError("ENV_TOOL_MISSING")
        max_s = self.cfg.number("stt", "max_s")
        src = self.write("vstup.zvuk", data)
        wav = self.path("zvuk.wav")
        # Bez -format_whitelist by playlist nebo skript ffconcat mohl číst jiné soubory.
        rc, _out, _err = self.run("ffmpeg", [
            "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file", "-format_whitelist", FFMPEG_FORMATS,
            "-i", src, "-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1", "-bitexact", "-t", max_s + 1,
            "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], self.left(), limits="cpu")
        _unlink(src)
        if rc != 0 or not os.path.isfile(wav):
            raise JobError("CORRUPT")
        seconds = max(0, os.path.getsize(wav) - 44) / 32000
        if seconds > max_s:
            raise JobError("TOO_LONG")
        self.progress(0.1)
        if seconds < 0.2:
            return {"text": ""}
        base = self.path("prepis")
        args = ["-m", model, "-l", lang, "-t", self.cfg.number("stt", "vlakna"), "-np", "-oj", "-of", base]
        if vad:
            args += ["--vad", "-vm", vad]
        rc, _out, _err = self.run("whisper", args + ["-f", wav], self.left(), limits="io")
        if rc != 0:
            raise JobError("TOOL_FAILED")
        try:
            segments = load_json(_read_head(base + ".json", 64 << 20))["transcription"]
            texts = [s["text"].strip() for s in segments if isinstance(s, dict) and isinstance(s.get("text"), str)]
        except (ValueError, KeyError, TypeError):
            raise JobError("TOOL_FAILED") from None
        self.progress(1.0)
        return {"text": " ".join(t for t in texts if t)}

    # samotest

    def selftest(self, kinds):
        kinds = kinds if isinstance(kinds, list) else []
        out = {}
        if "ocr" in kinds:
            out["ocr"] = self.selftest_ocr()
        if "stt" in kinds:
            out["stt"] = self.selftest_stt()
        return out

    def selftest_ocr(self):
        missing = [name for name in ("tesseract", "pdfinfo", "pdftotext", "pdftoppm") if not find_program(self.cfg, name)]
        optional = [name for name in ("djpeg", "pamflip", "heif_convert", "prlimit") if not find_program(self.cfg, name)]
        if not sys.platform.startswith("linux") and "prlimit" in optional:
            optional.remove("prlimit")
        langs = set()
        if "tesseract" not in missing:
            try:
                langs = self.installed_langs()
            except JobError as e:
                missing.append(f"zkouska:{e.code.lower()}")
            missing += [f"jazyk:{lang}" for lang in self.cfg.get("ocr", "jazyky").split("+") if langs and lang not in langs]
            if not langs and not missing:
                missing.append("jazyk:zadny")
        if not missing:
            missing += self._try_sample_pdf()
        formats = ["pdf", "png", "gif", "webp", "tiff"]
        if "djpeg" not in optional and "pamflip" not in optional:
            formats.append("jpeg")
            if "heif_convert" not in optional:
                formats.append("heic")
        return {"ok": not missing, "missing": missing, "optional": optional, "formats": formats, "langs": sorted(langs)}

    def _try_sample_pdf(self):
        failures = []
        pdf = self.write("zkouska.pdf", sample_pdf("Moje 4711"))
        base = self.path("zkouska")
        try:
            rc, out, _err = self.run("pdftotext", ["-layout", "-enc", "UTF-8", "-f", 1, "-l", 1, pdf, "-"], 30)
            if rc != 0 or b"4711" not in (out or b""):
                failures.append("zkouska:pdftotext")
            rc, _out, _err = self.run("pdftoppm", ["-r", 150, "-gray", "-f", 1, "-l", 1, "-singlefile", pdf, base], 60)
            if rc != 0 or not os.path.isfile(base + ".pgm"):
                failures.append("zkouska:pdftoppm")
            elif "4711" not in merge_pages(self.tesseract(base + ".pgm", 150, self.choose_langs(None)))[0]:
                failures.append("zkouska:tesseract")
        except JobError as e:
            failures.append(f"zkouska:{e.code.lower()}")
        finally:
            _unlink(base + ".pgm")
        return failures

    def selftest_stt(self):
        missing = [name for name in ("ffmpeg", "whisper") if not find_program(self.cfg, name)]
        model, vad = self.cfg.get("stt", "model"), self.cfg.get("stt", "vad_model")
        if not model or not os.path.isfile(model):
            missing.append("model:stt")
        if vad and not os.path.isfile(vad):
            missing.append("model:vad")
        if not missing:
            try:
                self.stt(silence_wav(1.0), {})
            except JobError as e:
                missing.append(f"zkouska:{e.code.lower()}")
        return {"ok": not missing, "missing": missing}


def _read_exact(f, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = f.read(min(1 << 20, n - len(buf)))
        if not chunk:
            break
        buf += chunk
    return bytes(buf)


def _watch_eof(rfile, job):
    """Po přečtení zadání druhá strana už nic neposílá. Konec spojení = zrušení úlohy.

    Čte se přímo z deskriptoru: vlákno blokované v bufferovaném čtení by při ukončení procesu drželo zámek stdin."""
    try:
        fd = rfile.fileno()
    except (AttributeError, OSError, ValueError):
        fd = None
    try:
        if fd is None:
            rfile.read(1)
        else:
            os.read(fd, 1)
    except (OSError, ValueError):
        pass
    job.cancel()


def reply_env_tools(wfile):
    """Chyba nastavení v roli nástrojů je chyba prostředí (nepočítá se jako pokus), ne pád nástroje."""
    log("nástroje: chybné nastavení, spusťte příkaz over")
    try:
        wfile.write(dump_json({"ok": False, "error": {"code": "ENV_TOOLS", "message": MESSAGES["ENV_TOOLS"]}}).encode() + b"\n")
        wfile.flush()
    except (OSError, ValueError):
        pass


def serve_tools(cfg, rfile, wfile):
    """Jeden převod: hlavička JSON + bajty ze vstupu, průběh a výsledek jako řádky JSON na výstup."""
    try:
        line = rfile.readline(MAX_TOOL_HEADER + 1)
        if not line.endswith(b"\n"):
            return EXIT_FAIL
        head = load_json(line)
        if not isinstance(head, dict) or head.get("v") != 1:
            return EXIT_FAIL
        kind, size, inp, max_s = head.get("kind"), head.get("size"), head.get("input"), head.get("maxS")
        if kind not in ("ocr", "stt", "selftest") or not _int(size) or size < 0 or not isinstance(inp, dict) or not _num(max_s):
            return EXIT_FAIL
        limit = cfg.number("limity", "limit_ulohy_s")
        if size > cfg.number("limity", "max_soubor_mb") << 20:
            wfile.write(dump_json({"ok": False, "error": {"code": "TOO_LARGE", "message": MESSAGES["TOO_LARGE"]}}).encode() + b"\n")
            wfile.flush()
            return EXIT_OK
        data = _read_exact(rfile, size)
        if len(data) != size:
            return EXIT_FAIL
        job = ToolJob(cfg, wfile, min(max(1.0, float(max_s)), limit))
    except (OSError, ValueError):
        return EXIT_FAIL
    except ConfigError:
        reply_env_tools(wfile)
        return EXIT_CONFIG
    threading.Thread(target=_watch_eof, args=(rfile, job), daemon=True).start()
    try:
        # Výsledek se zkrátí na limity serveru už tady: řádek pro síťovou roli tak nepřeroste MAX_TOOL_LINE.
        if kind == "ocr":
            result = fit_result("ocr", job.ocr(data, inp))
        elif kind == "stt":
            result = fit_result("stt", job.stt(data, inp))
        else:
            result = job.selftest(inp.get("kinds"))
        data = None
        job.emit({"ok": True, "result": result})
    except JobError as e:
        job.emit({"ok": False, "error": {"code": e.code, "message": e.message}})
    except Cancelled:
        pass
    except ConfigError:
        log("nástroje: chybné nastavení, spusťte příkaz over")
        job.emit({"ok": False, "error": {"code": "ENV_TOOLS", "message": MESSAGES["ENV_TOOLS"]}})
    except Exception as e:  # noqa: BLE001 – vnitřní chyba nesmí vyzradit obsah, jen typ
        log(f"nástroje: vnitřní chyba {type(e).__name__}")
        job.emit({"ok": False, "error": {"code": "TOOL_CRASH", "message": MESSAGES["TOOL_CRASH"]}})
    finally:
        job.cleanup()
    return EXIT_OK


def _reap_children():
    """Sklidí skončené potomky. V kontejneru bez init je naslouchající role proces číslo 1 a dědí i osiřelé programy."""
    while hasattr(os, "WNOHANG"):
        try:
            pid, _status = os.waitpid(-1, os.WNOHANG)
        except OSError:  # ChildProcessError: žádný potomek
            return
        if pid == 0:
            return


def listen_tools(cfg, path):
    """Pro Docker: sám poslouchá na socketu a pro každé spojení spustí nový proces (obdoba Accept=yes v systemd).

    Na SIGTERM a SIGINT skončí do sekundy. Skončené potomky sklízí sám, i když běží jako proces číslo 1."""
    if not hasattr(socket, "AF_UNIX"):
        raise ConfigError("Naslouchání na unixovém socketu funguje jen na Linuxu.")
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old = os.umask(0o177)
    try:
        server.bind(path)
    finally:
        os.umask(old)
    server.listen(4)
    server.settimeout(1.0)
    stop = threading.Event()
    if threading.current_thread() is threading.main_thread():
        for name in ("SIGTERM", "SIGINT"):
            if hasattr(signal, name):
                signal.signal(getattr(signal, name), lambda _s, _f: stop.set())
    log(f"nástroje naslouchají na {path}")
    running = []
    command = [sys.executable, "-I", "-X", "utf8", TOOL_ENTRY, "-k", cfg.path, "nastroj"]
    try:
        while not stop.is_set():
            _reap_children()
            try:
                conn, _addr = server.accept()
            except TimeoutError:
                continue
            conn.setblocking(True)
            running = [p for p in running if p.poll() is None]
            if len(running) >= 2:
                conn.close()
                continue
            try:
                running.append(subprocess.Popen(command, stdin=conn.fileno(), stdout=conn.fileno(), close_fds=True))
            except OSError:
                log("nástroje: nový proces nejde spustit")
            finally:
                conn.close()
    finally:
        server.close()
        try:
            os.unlink(path)
        except OSError:
            pass
        for p in running:
            if p.poll() is None:
                p.terminate()
        log("nástroje: naslouchání skončilo")


# ───────────────────────── síťová role: předání souboru nástrojům ─────────────────────────

class Tools:
    def __init__(self, cfg):
        self.cfg = cfg
        self.target = cfg.get("worker", "nastroje")

    def command(self):
        return [sys.executable, "-I", "-X", "utf8", TOOL_ENTRY, "-k", self.cfg.path, "nastroj"]

    def _connect(self):
        if not hasattr(socket, "AF_UNIX"):
            raise JobError("ENV_TOOLS")
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(10)
        try:
            sock.connect(self.target)
        except OSError:
            sock.close()
            raise JobError("ENV_TOOLS") from None
        sock.settimeout(None)
        return sock

    def _open(self):
        """→ (zápis, čtení, zavření). Zavření kdykoli z jiného vlákna znamená zrušení převodu."""
        lock = threading.Lock()
        closed = []
        if self.target == "podproces":
            try:
                proc = subprocess.Popen(self.command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0, close_fds=True)
            except OSError:
                raise JobError("ENV_TOOLS") from None

            def close():
                with lock:
                    if closed:
                        return
                    closed.append(True)
                try:
                    proc.stdin.close()
                except OSError:
                    pass
                try:
                    proc.wait(5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                try:
                    proc.stdout.close()
                except OSError:
                    pass

            def write(data):
                view = memoryview(data)
                while view:
                    view = view[proc.stdin.write(view):]

            return write, proc.stdout, close
        sock = self._connect()
        reader = sock.makefile("rb")

        def close():
            with lock:
                if closed:
                    return
                closed.append(True)
            _shutdown(sock)
            try:
                reader.close()
            except OSError:
                pass
            sock.close()

        return sock.sendall, reader, close

    def call(self, kind, inp, data, max_s, cancel, progress=None):
        if len(data) > self.cfg.number("limity", "max_soubor_mb") << 20:
            raise JobError("TOO_LARGE")
        head = dump_json({"v": 1, "kind": kind, "size": len(data), "input": inp, "maxS": max_s}).encode("utf-8") + b"\n"
        if len(head) > MAX_TOOL_HEADER:
            raise JobError("INPUT")
        write, reader, close = self._open()
        cancel.on_cancel(close)
        try:
            # Když zápis selže, nástroj mohl soubor odmítnout dřív, než ho celý přečetl: jeho odpověď má přednost.
            write_failed = False
            try:
                write(head)
                write(data)
            except (OSError, ValueError):
                if cancel.cancelled:
                    raise Cancelled(cancel.reason) from None
                write_failed = True
            lines = queue.Queue()

            def read_lines():
                try:
                    while True:
                        line = reader.readline(MAX_TOOL_LINE + 1)
                        if not line:
                            break
                        lines.put(line)
                        if not line.endswith(b"\n"):
                            break
                except (OSError, ValueError):
                    pass
                lines.put(None)

            threading.Thread(target=read_lines, daemon=True).start()
            deadline = time.monotonic() + max_s + 30
            while True:
                if cancel.cancelled:
                    raise Cancelled(cancel.reason)
                left = deadline - time.monotonic()
                if left <= 0:
                    raise JobError("TIMEOUT")
                try:
                    line = lines.get(timeout=min(1.0, left))
                except queue.Empty:
                    continue
                if line is None:
                    if cancel.cancelled:
                        raise Cancelled(cancel.reason)
                    raise JobError("ENV_TOOLS" if write_failed else "TOOL_CRASH")
                try:
                    message = load_json(line) if line.endswith(b"\n") else None
                except ValueError:
                    message = None
                if not isinstance(message, dict):
                    raise JobError("TOOL_CRASH")
                if "p" in message:
                    if progress is not None and _num(message["p"]):
                        progress(min(1.0, max(0.0, float(message["p"]))))
                    continue
                if message.get("ok") is True and isinstance(message.get("result"), dict):
                    return message["result"]
                if message.get("ok") is False:
                    error = message.get("error")
                    raise JobError(error.get("code") if isinstance(error, dict) else None)
                raise JobError("TOOL_CRASH")
        finally:
            close()


def _valid_text(value):
    """Řetězec, který jde poslat jako UTF-8 (JSON od nástrojů může obsahovat osamocený náhradní znak \\ud800)."""
    if not isinstance(value, str):
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def clean_tool_result(kind, raw):
    """Převezme jen pole ze specifikace. Cokoli jiného od nástrojů = pád nástroje."""
    if kind == "ocr":
        pages = raw.get("pages")
        if not isinstance(pages, list) or not isinstance(raw.get("truncated"), bool):
            raise JobError("TOOL_CRASH")
        out = []
        for p in pages:
            if not (isinstance(p, dict) and _int(p.get("n")) and p["n"] >= 1 and _valid_text(p.get("text"))
                    and p.get("source") in ("text", "ocr") and (p.get("conf") is None or _num(p.get("conf")))):
                raise JobError("TOOL_CRASH")
            out.append({"n": p["n"], "text": p["text"], "source": p["source"], "conf": p.get("conf")})
        return {"pages": out, "truncated": raw["truncated"]}
    if not _valid_text(raw.get("text")):
        raise JobError("TOOL_CRASH")
    return {"text": raw["text"]}


def fit_result(kind, result):
    """Limity serveru: výsledek ≤ 4 MiB, text strany ≤ 200 000 znaků, nejvýš 1000 stran."""
    if kind != "ocr":
        if json_size(result) > MAX_RESULT_BYTES:
            raise JobError("TOO_LARGE")
        return result
    truncated = result["truncated"] or len(result["pages"]) > MAX_RESULT_PAGES
    pages = []
    for page in result["pages"][:MAX_RESULT_PAGES]:
        text, cut = fit_text(page["text"])
        truncated |= cut
        pages.append({**page, "text": text})
    budget = MAX_RESULT_BYTES - 64
    kept = []
    for page in pages:
        budget -= json_size(page) + 1
        if budget < 0:
            truncated = True
            break
        kept.append(page)
    return {"pages": kept, "truncated": truncated}


# ───────────────────────── síťová role: smyčka ─────────────────────────

def current_load():
    try:
        return round(os.getloadavg()[0] / (os.cpu_count() or 1), 2)
    except (AttributeError, OSError):
        return None


class Beat(threading.Thread):
    """Prodlužuje zápůjčku (POST /worker/beat). Zrušení na serveru nebo odvolání zastaví práci hned."""

    def __init__(self, server, job_id, lease_s, cancel):
        super().__init__(daemon=True)
        self.server, self.job_id, self.cancel = server, job_id, cancel
        self.lease_s = lease_s
        self.progress = None
        self.failure = None
        self.halt = threading.Event()
        self.last_ok = time.monotonic()

    def set_progress(self, value):
        self.progress = round(value, 3)

    def stop(self):
        self.halt.set()
        self.join(timeout=2)

    def run(self):
        while not self.halt.wait(max(0.5, min(30.0, self.lease_s / 4))):
            try:
                answer = self.server.beat(self.job_id, self.progress)
            except Revoked as e:
                self.failure = e
                self.cancel.cancel("odvolano")
                return
            except ConfigError as e:
                self.failure = e
                self.cancel.cancel("nastaveni")
                return
            except NotApproved:
                self.cancel.cancel("server")
                return
            except (Transient, Cancelled):
                if time.monotonic() - self.last_ok > self.lease_s:
                    self.cancel.cancel("vyprselo")
                    return
                continue
            if answer.get("cancel") is True:
                self.cancel.cancel("server")
                return
            self.last_ok = time.monotonic()
            lease = answer.get("leaseS")
            if _num(lease) and lease > 0:
                self.lease_s = min(max(float(lease), 5.0), 600.0)


CANCEL_TEXT = {"server": "aplikace ji zrušila", "vyprselo": "zápůjčka vypršela", "konec": "worker se vypíná"}


class Worker:
    def __init__(self, cfg, stored):
        self.cfg = cfg
        self.server = Server(stored["server"], stored["token"])
        self.worker_id = stored["workerId"]
        self.enabled = {kind: cfg.enabled(kind) for kind in KINDS}
        self.llm = make_llm(cfg) if self.enabled["llm"] else None
        self.tools = Tools(cfg)
        self.caps = {kind: False for kind in KINDS}
        self.problems = {}
        self.models = []
        self.retest_at = {kind: 0.0 for kind in KINDS}
        self.retest_gap = {kind: 60.0 for kind in KINDS}
        self.stop_event = threading.Event()
        self.active = None
        self.env_seen = {}
        self.max_file = cfg.number("limity", "max_soubor_mb") << 20
        self.max_job_s = cfg.number("limity", "limit_ulohy_s")
        self.llm_s = cfg.number("llm", "limit_s")
        self.not_approved_wait = 30.0
        self.duplicate_wait, self.duplicate_grace = 15.0, 120.0
        self.state = {"verze": VERSION, "pid": os.getpid(), "spusteno": now_iso(), "kontakt": None, "schvaleno": None,
                      "schopnosti": dict(self.caps), "problemy": {}, "model": None, "hotovo": 0, "chyb": 0, "posledni": None}
        self.state_saved = 0.0

    # stav

    def save_state(self, force=False):
        if not force and time.monotonic() - self.state_saved < 10:
            return
        self.state_saved = time.monotonic()
        self.state.update({"schopnosti": dict(self.caps), "problemy": dict(self.problems),
                           "model": self.llm.result_model() if self.llm and self.caps["llm"] else None})
        try:
            write_private(state_path(self.cfg), json.dumps(self.state, ensure_ascii=False, indent=1) + "\n")
        except OSError:
            pass

    def set_cap(self, kind, ok, why=None):
        was = self.caps[kind]
        self.caps[kind] = ok
        if ok:
            self.problems.pop(kind, None)
            self.retest_gap[kind] = 60.0
            if not was:
                log(f"{KIND_LABEL[kind]}: připraveno")
        else:
            self.problems[kind] = why or "?"
            self.retest_at[kind] = time.monotonic() + self.retest_gap[kind]
            self.retest_gap[kind] = min(self.retest_gap[kind] * 2, 600.0)
            log(f"{KIND_LABEL[kind]}: nedostupné ({why or '?'}), nová zkouška za {int(self.retest_at[kind] - time.monotonic())} s")
        self.save_state(force=True)

    # samotest

    def selftest(self, kinds):
        """Schopnost se ohlásí serveru, jen když zkouška bez dat prošla."""
        if "llm" in kinds:
            try:
                self.llm.unpin()
                self.models = self.llm.check()
                self.llm.probe(self.llm.load_s)
                self.set_cap("llm", True)
            except JobError as e:
                self.set_cap("llm", False, e.code)
        tool_kinds = [k for k in kinds if k in TOOL_KINDS]
        if not tool_kinds:
            return
        try:
            report = self.tools.call("selftest", {"kinds": tool_kinds}, b"", 600, Cancel())
        except (JobError, Cancelled) as e:
            for kind in tool_kinds:
                self.set_cap(kind, False, getattr(e, "code", "ENV_TOOLS"))
            return
        for kind in tool_kinds:
            info = report.get(kind)
            ok = isinstance(info, dict) and info.get("ok") is True
            missing = [m for m in info.get("missing", []) if isinstance(m, str) and RE_MISSING.fullmatch(m)] if isinstance(info, dict) else []
            self.set_cap(kind, ok, None if ok else "chybí " + (", ".join(missing[:8]) or "?"))

    def retest_due(self):
        now = time.monotonic()
        due = [k for k in KINDS if self.enabled[k] and not self.caps[k] and now >= self.retest_at[k]]
        if due:
            self.selftest(due)

    # běh

    def stop(self):
        self.stop_event.set()
        active = self.active
        if active is not None:
            active.cancel("konec")

    def loop(self, once=False):
        self.selftest([k for k in KINDS if self.enabled[k]])
        log("worker {} běží; {}".format(VERSION, ", ".join(f"{KIND_LABEL[k]} {'ano' if self.caps[k] else 'ne'}" for k in KINDS)))
        backoff, refused, waiting, duplicate_since = 1.0, 0, False, None
        while not self.stop_event.is_set():
            self.retest_due()
            cancel = Cancel()
            self.active = cancel
            if self.stop_event.is_set():
                break
            started = time.monotonic()
            try:
                job = self.server.next(self.caps, self.models if self.caps["llm"] else [], current_load(), cancel)
            except NotApproved:
                if not waiting:
                    log("čekám na schválení v Moje (Nastavení → AI počítač → Schválit)")
                    waiting = True
                self.state["schvaleno"] = False
                self.save_state()
                self.stop_event.wait(self.not_approved_wait)
                continue
            except Duplicate:
                # po pádu a restartu server ještě chvíli (90 s) pamatuje předchozí instanci: počkat, než ji zapomene
                if duplicate_since is None:
                    duplicate_since = time.monotonic()
                    log("se stejným tokenem se právě ptá jiný worker; čekám, jestli jde jen o předchozí běh")
                elif time.monotonic() - duplicate_since > self.duplicate_grace:
                    raise ConfigError("Se stejným tokenem už běží jiný worker (jiný kontejner nebo počítač). Zastavte ho, "
                                      "nebo tento počítač spárujte znovu příkazem spoj --znovu.") from None
                self.stop_event.wait(self.duplicate_wait)
                continue
            except Transient as e:
                if e.what.startswith("ODMITNUTO_"):
                    refused += 1
                    if refused >= 3:
                        raise ConfigError(f"Moje opakovaně odmítla dotaz workeru ({e.what}). Worker je nejspíš "
                                          "starší než FinTerm; aktualizujte ho podle CTIMNE.md.") from None
                wait = e.retry_after or backoff
                log(f"spojení s aplikací: {e.what}, další pokus za {int(wait)} s")
                self.stop_event.wait(wait)
                backoff = min(backoff * 2, 300.0)
                continue
            except Cancelled:
                break
            finally:
                self.active = None
            backoff, refused, duplicate_since = 1.0, 0, None
            if waiting:
                log("připojení je v aplikaci schválené")
                waiting = False
            self.state.update({"kontakt": now_iso(), "schvaleno": True})
            self.save_state()
            if job is None:
                if time.monotonic() - started < 1:
                    self.stop_event.wait(2)
                continue
            self.process(job)
            if once:
                break
        self.save_state(force=True)

    def limit_for(self, kind, limits):
        default = self.llm_s if kind == "llm" else self.max_job_s
        value = limits.get("maxS")
        if _num(value) and value > 0:
            return float(min(max(value, 5), self.max_job_s))
        return float(min(default, self.max_job_s))

    def env_repeated(self, fingerprint):
        """Chyba prostředí se nepočítá jako pokus. Když se u téže úlohy opakuje, točila by se dokola."""
        now = time.monotonic()
        seen = [t for t in self.env_seen.get(fingerprint, []) if now - t < 3600] + [now]
        self.env_seen[fingerprint] = seen
        if len(self.env_seen) > 500:
            for key in list(self.env_seen)[:100]:
                del self.env_seen[key]
        return len(seen) >= 3

    def process(self, job):
        job_id = job.get("id")
        if not isinstance(job_id, str) or not RE_ID.fullmatch(job_id):
            log("aplikace poslala úlohu s neplatným číslem; ignoruji ji")
            return
        kind = job.get("kind")
        inp, limits = job.get("input"), job.get("limits", {})
        lease_s = float(job["leaseS"]) if _num(job.get("leaseS")) else LEASE_S
        tag = f"úloha {short(job_id)} ({kind if kind in KINDS else '?'})"
        log(f"{tag}: přijata")
        started = time.monotonic()
        cancel = Cancel()
        self.active = cancel
        if self.stop_event.is_set():
            cancel.cancel("konec")
        beat = Beat(self.server, job_id, min(max(lease_s, 5.0), 600.0), cancel)
        beat.start()
        result = error = fingerprint = None
        pages = None
        try:
            if kind not in KINDS:
                raise JobError("KIND")
            if not isinstance(inp, dict) or not isinstance(limits, dict):
                raise JobError("INPUT")
            if not self.enabled[kind] or not self.caps[kind]:
                raise JobError("ENV_DISABLED")
            limit_s = self.limit_for(kind, limits)
            fingerprint = hashlib.sha256(dump_json([kind, inp]).encode("utf-8")).hexdigest()
            if kind == "llm":
                result = self.llm.run(inp, limit_s, cancel)
            else:
                data = self.server.blob(job_id, self.max_file, cancel)
                fingerprint = hashlib.sha256((fingerprint + hashlib.sha256(data).hexdigest()).encode()).hexdigest()
                forward = {k: inp[k] for k in ("mime", "langs", "maxPages", "lang") if k in inp}
                raw = self.tools.call(kind, forward, data, limit_s, cancel, beat.set_progress)
                data = None
                result = clean_tool_result(kind, raw)
            result = fit_result(kind, result)
            pages = len(result["pages"]) if kind == "ocr" else None
        except JobError as e:
            error = e
        except Cancelled as e:
            cancel.cancel(e.reason or "server")
        except (Revoked, ConfigError):
            raise
        except Exception as e:  # noqa: BLE001 – vnitřní chyba nesmí shodit službu ani vyzradit obsah
            log(f"{tag}: vnitřní chyba {type(e).__name__}")
            error = JobError("WORKER")
        finally:
            beat.stop()
            self.active = None
        if beat.failure is not None:
            raise beat.failure
        if cancel.cancelled:
            if cancel.reason != "konec":
                log(f"{tag}: zrušena, {CANCEL_TEXT.get(cancel.reason, cancel.reason)}; výsledek se neposílá")
                return
            error, result = JobError("ENV_STOP"), None
        if error is not None and error.env and error.code not in ENV_KEEP_CAPS and kind in KINDS:
            self.set_cap(kind, False, error.code)
            if fingerprint and self.env_repeated(fingerprint):
                error = JobError("REPEATED_ENV")
        seconds = time.monotonic() - started
        body = {"id": job_id, "ok": error is None, "stats": {"ms": int(seconds * 1000)}}
        if error is None:
            body["result"] = result
        else:
            body["error"] = {"code": error.code, "message": error.message}
        outcome = self.send_result(body)
        detail = f"{pages} stran" if pages is not None else (f"{result.get('outTokens')} tokenů" if kind == "llm" and result else "")
        log(f"{tag}: {'hotovo' if error is None else 'chyba ' + error.code}, {seconds:.1f} s{', ' + detail if detail else ''}; výsledek {outcome}")
        self.state["posledni"] = {"druh": kind if kind in KINDS else None, "kdy": now_iso(), "ok": error is None,
                                  "kod": None if error is None else error.code, "s": round(seconds, 1)}
        self.state["hotovo" if error is None else "chyb"] += 1
        self.save_state(force=True)

    def send_result(self, body):
        for wait in (0, 1, 2, 4, 8):
            if wait:
                time.sleep(wait)
            try:
                status, code = self.server.result(body)
            except (Transient, Cancelled):
                continue
            if status == 200:
                return "přijat"
            if status == 409:
                return "zahozen, zápůjčka už neplatila"
            if status == 429 or status >= 500:
                continue
            return f"odmítnut (HTTP {status}{' ' + code if code else ''})"
        return "se nepodařilo odeslat"


# ───────────────────────── příkazy ─────────────────────────

def pair_command(cfg):
    return f"sudo -u {SERVICE_USER} python3 -I {os.path.abspath(__file__)} -k {cfg.path} spoj"


def default_name():
    try:
        name = re.sub(r"[^A-Za-z0-9 ._-]", "-", socket.gethostname())[:40].strip("-. ")
    except OSError:
        name = ""
    return name or "AI počítač"


def quick_caps(cfg):
    """Schopnosti pro párování: model musí být k dispozici a nástroje musí projít zkouškou."""
    caps = {kind: False for kind in KINDS}
    if cfg.enabled("llm"):
        try:
            make_llm(cfg).check()
            caps["llm"] = True
        except (JobError, ConfigError):
            pass
    kinds = [k for k in TOOL_KINDS if cfg.enabled(k)]
    if kinds:
        try:
            report = Tools(cfg).call("selftest", {"kinds": kinds}, b"", 600, Cancel())
            for kind in kinds:
                caps[kind] = isinstance(report.get(kind), dict) and report[kind].get("ok") is True
        except (JobError, Cancelled):
            pass
    return caps


def cmd_pair(cfg, code=None, again=False, ask=input, out=print):
    cfg.validate()
    server = cfg.server_url()
    try:
        existing = load_token(cfg)
    except ConfigError:
        existing = None if again else "poškozený"
    if existing and not again:
        out("Tento počítač už je spárovaný. Nové spárování: příkaz spoj --znovu. Odpojení: příkaz odpoj.")
        return EXIT_FAIL
    if code is None:
        try:
            code = ask("Párovací kód z Moje (Nastavení → AI počítač → Připojit AI počítač): ")
        except EOFError:
            code = ""
    code = re.sub(r"[\s-]", "", code or "").upper()
    if not RE_PAIR.fullmatch(code):
        out("Kód má tvar ABCD-EFGH: 8 písmen a číslic bez 0, O, 1, I a L. Zkontrolujte ho a zkuste to znovu.")
        return EXIT_FAIL
    out("Zkouším model a nástroje, ať aplikace ví, co tento počítač umí …")
    caps = quick_caps(cfg)
    name = clean_text(cfg.get("server", "nazev"), 60) or default_name()
    try:
        worker_id, token, fingerprint = Server(server).pair(f"{code[:4]}-{code[4:]}", name, caps)
    except Refused as e:
        if e.status == 403:
            out("Kód neplatí: je starší než 10 minut, už byl použitý, nebo obsahuje překlep. V aplikaci vytvořte nový kód a zkuste to znovu.")
        elif e.status == 429:
            out("Příliš mnoho pokusů. Počkejte chvíli a v aplikaci vytvořte nový kód.")
        else:
            out(f"Aplikace párování odmítla (HTTP {e.status}). {e.message}".strip())
        return EXIT_FAIL
    except Transient:
        out(f"Moje na adrese {server} neodpovídá. Zkontrolujte, že na tomto počítači běží Tailscale (tailscale status), "
            "že je Umbrel zapnutý a že pravidlo v Tailscale povoluje port 8421.")
        return EXIT_FAIL
    save_token(cfg, {"server": server, "workerId": worker_id, "token": token, "sparovano": now_iso()})
    out(f"Spárováno ({name}, číslo {short(worker_id)}).")
    out(f"Otisk tohoto počítače: {fingerprint}")
    out(f"1. V Moje v Nastavení → AI počítač porovnejte otisk ({fingerprint}) a klepněte na Schválit. "
        "Ukazuje-li aplikace jiný otisk, klepněte na Odmítnout: čeká tam cizí počítač.")
    if shutil.which("systemctl"):
        out("2. Spusťte službu: sudo systemctl enable --now moje-worker")
    else:
        out("2. Spusťte worker příkazem bez (v Dockeru: docker compose up -d). S tímto tokenem smí běžet jen jeden.")
    return EXIT_OK


def run_lock(cfg):
    """Výhradní zámek ve složce stavu: se stejným tokenem smí běžet jen jeden worker.

    Aplikace bere každé nové /worker/next jako opuštění předchozí zápůjčky. Dva workery by si úlohu navzájem
    brali, dokud by nevyčerpala všechny pokusy. → deskriptor; zámek trvá, dokud ho nezavřete."""
    path = os.path.join(cfg.state_dir, "bezi.lock")
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError:
        raise ConfigError(f"Soubor {path} nejde otevřít. Spouštějte worker jako uživatel {SERVICE_USER} "
                          f"(sudo -u {SERVICE_USER} …).") from None
    try:
        _exclusive(fd)
    except OSError:
        os.close(fd)
        raise ConfigError("Worker s tímto tokenem už na tomto počítači běží, nejspíš jako služba moje-worker "
                          "(sudo systemctl status moje-worker). Dva najednou by si úlohy navzájem brali a ty by selhaly. "
                          "Nechte běžet jen jeden.") from None
    return fd


def _exclusive(fd):
    if fcntl is not None:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    elif msvcrt is not None:
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)


def token_lock_dir():
    """Společné místo pro zámek podle tokenu: MOJE_WORKER_LOCK_DIR, /run/lock, jinak dočasná složka."""
    for d in (os.environ.get("MOJE_WORKER_LOCK_DIR"), "/run/lock", tempfile.gettempdir()):
        if d and os.path.isdir(d) and os.access(d, os.W_OK):
            return d
    return None


def token_lock(token):
    """Druhý zámek podle otisku tokenu (sha256, ne token sám): chytí i kopii token.json v jiné složce stavu
    (třeba služba a ruční spuštění). Když společné místo nejde použít, platí aspoň zámek ve složce stavu.
    Dva kontejnery nebo dva počítače se stejným tokenem tím nepozná; → deskriptor nebo None."""
    d = token_lock_dir()
    if d is None:
        return None
    fingerprint = hashlib.sha256(str(token).encode("utf-8")).hexdigest()[:24]
    try:
        fd = os.open(os.path.join(d, f"moje-worker-{fingerprint}.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    except OSError:
        return None
    try:
        _exclusive(fd)
    except OSError:
        os.close(fd)
        raise ConfigError("Jiný worker se stejným tokenem už na tomto počítači běží, možná s jinou složkou stavu "
                          "(služba moje-worker i ruční spuštění, nebo zkopírovaný token.json). Dva najednou by si úlohy "
                          "navzájem brali a ty by selhaly. Nechte běžet jen jeden.") from None
    return fd


def cmd_run(cfg, once=False):
    stored = lock = tlock = None
    try:
        cfg.validate()
        stored = load_token(cfg)
        if stored is None:
            raise ConfigError(f"Tento počítač ještě není spárovaný s Moje. Spusťte: {pair_command(cfg)}")
        server = cfg.server_url()
        if stored["server"] != server:
            raise ConfigError(f"Token patří k jiné adrese aplikace ({stored['server']}) než ta v nastavení ({server}). Worker ho "
                              "jinam nepošle. Vraťte adresu v nastavení, nebo spusťte odpoj a spárujte počítač znovu.")
        lock = run_lock(cfg)
        tlock = token_lock(stored["token"])
        worker = Worker(cfg, stored)
        if threading.current_thread() is threading.main_thread():
            for name in ("SIGTERM", "SIGINT"):
                if hasattr(signal, name):
                    signal.signal(getattr(signal, name), lambda _s, _f: worker.stop())
        worker.loop(once)
    except Revoked:
        wiped = wipe_token(cfg, stored["token"])
        log("přístup byl v aplikaci odvolán (HTTP 401). " + ("Token jsem smazal. " if wiped else "")
            + "Nové připojení: příkaz spoj s novým kódem z aplikace.")
        return EXIT_REVOKED
    except ConfigError as e:
        log(str(e))
        return EXIT_CONFIG
    finally:
        for fd in (tlock, lock):
            if fd is not None:
                os.close(fd)
    return EXIT_OK


def cmd_unpair(cfg, out=print):
    try:
        stored = load_token(cfg)
    except ConfigError:
        stored = {"workerId": "?"}
    if stored is None:
        out("Tento počítač není spárovaný, není co mazat.")
        return EXIT_OK
    wipe_token(cfg)
    out("Token jsem z tohoto počítače smazal. Worker se k aplikaci už nepřipojí.")
    out("V Moje ještě v Nastavení → AI počítač klepněte na Odvolat, aby token přestal platit i na serveru.")
    out("Službu zastavíte příkazem: sudo systemctl disable --now moje-worker")
    return EXIT_OK


def _ago(iso):
    try:
        seconds = time.time() - calendar.timegm(time.strptime(iso, "%Y-%m-%dT%H:%M:%SZ"))
    except (TypeError, ValueError, OverflowError):
        return "nikdy"
    if seconds < 120:
        return f"před {max(0, int(seconds))} s"
    if seconds < 7200:
        return f"před {int(seconds // 60)} min"
    return f"před {int(seconds // 3600)} h"


def cmd_status(cfg, out=print):
    out(f"Moje worker {VERSION}")
    out(f"Nastavení: {cfg.path}")
    try:
        out(f"Moje: {cfg.server_url()}")
    except ConfigError as e:
        out(f"Moje: chyba v nastavení. {e}")
    try:
        stored = load_token(cfg)
    except ConfigError as e:
        stored = None
        out(f"Spárování: {e}")
    else:
        out(f"Spárování: ano, číslo {short(stored['workerId'])}, od {stored.get('sparovano', '?')}" if stored else "Spárování: ne")
    if shutil.which("systemctl"):
        try:
            state = subprocess.run(["systemctl", "is-active", "moje-worker"], capture_output=True, text=True, timeout=10).stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            state = "?"
        out(f"Služba moje-worker: {'běží' if state == 'active' else state or 'neznámý stav'}")
    try:
        with open(state_path(cfg), encoding="utf-8") as f:
            state = json.load(f)
    except (OSError, ValueError):
        out("Worker zatím neběžel (chybí soubor se stavem).")
        return EXIT_OK
    if not isinstance(state, dict):
        return EXIT_OK
    out(f"Poslední spojení s aplikací: {_ago(state.get('kontakt'))}")
    if state.get("schvaleno") is False:
        out("Čeká na schválení v Moje.")
    caps = state.get("schopnosti") if isinstance(state.get("schopnosti"), dict) else {}
    problems = state.get("problemy") if isinstance(state.get("problemy"), dict) else {}
    for kind in KINDS:
        line = f"{KIND_LABEL[kind]}: {'ano' if caps.get(kind) else 'ne'}"
        if kind in problems:
            line += f" ({clean_text(problems[kind], 120)})"
        if kind == "llm" and caps.get(kind) and state.get("model"):
            line += f", model {clean_text(state['model'], 120)}"
        out(line)
    out(f"Zpracováno: {state.get('hotovo', 0)} úloh, chyb {state.get('chyb', 0)}")
    last = state.get("posledni")
    if isinstance(last, dict):
        what = "hotovo" if last.get("ok") else f"chyba {clean_text(last.get('kod'), 40)}"
        out(f"Poslední úloha: {clean_text(last.get('druh'), 10)}, {what}, {last.get('s')} s, {_ago(last.get('kdy'))}")
    return EXIT_OK


class Report:
    def __init__(self, out=print):
        self.out = out
        self.bad_count = 0
        self.warn_count = 0

    def _line(self, label, text, fix=None):
        self.out(f"{label:<13}{text}")
        if fix:
            self.out(f"{'':<13}Co udělat: {fix}")

    def ok(self, text):
        self._line("[v pořádku]", text)

    def bad(self, text, fix=None):
        self.bad_count += 1
        self._line("[chybí]", text, fix)

    def warn(self, text, fix=None):
        self.warn_count += 1
        self._line("[pozor]", text, fix)

    def info(self, text):
        self._line("", text)

    def finish(self):
        self.out("")
        if self.bad_count:
            self.out(f"Souhrn: {self.bad_count} {'věc je' if self.bad_count == 1 else 'věci je' if self.bad_count < 5 else 'věcí je'} potřeba opravit"
                     + (f", {self.warn_count} upozornění." if self.warn_count else "."))
            return EXIT_FAIL
        self.out("Souhrn: vše potřebné je v pořádku" + (f", {self.warn_count} upozornění." if self.warn_count else "."))
        return EXIT_OK


def llm_problem(code, cfg):
    model = cfg.get("llm", "model")
    address = cfg.get("llm", "adresa")
    texts = {
        "ENV_LLM_DOWN": (f"Jazykový model na adrese {address} neodpovídá.",
                         "Ollama: sudo systemctl status ollama, spuštění sudo systemctl start ollama. Instalace je popsaná v CTIMNE.md."),
        "ENV_MODEL_MISSING": ((f"Model „{model}“ na tomto počítači není." if model else "V nastavení chybí název modelu ([llm] model)."),
                              f"Stáhněte ho: ollama pull {model}" if model else "Doplňte [llm] model podle tabulky v CTIMNE.md."),
        "ENV_MODEL_CLOUD": ("Nastavený model běží v cloudu, data by odcházela mimo tento počítač. Worker ho nepoužije.",
                            "Vyberte místní model podle tabulky v CTIMNE.md."),
        "ENV_MODEL_CHANGED": ("Otisk modelu nesouhlasí s otiskem v nastavení ([llm] digest).",
                              "Pokud jste model aktualizovali záměrně, opravte v nastavení digest, nebo ho smažte."),
        "ENV_LLM_AUTH": ("Jazykový model odmítl klíč.", "Zkontrolujte soubor uvedený v [llm] klic_soubor."),
        "ENV_LLM_BUSY": ("Jazykový model je přetížený nebo se právě načítá.", "Zkuste kontrolu za chvíli znovu."),
        "TIMEOUT": ("Jazykový model nestihl odpovědět.", "Model je na tento počítač možná příliš velký. Zkuste menší podle CTIMNE.md."),
    }
    return texts.get(code, ("Jazykový model hlásí vnitřní chybu.", "Podívejte se do logu: journalctl -u ollama -n 50"))


def describe_missing(item):
    if item.startswith("jazyk:"):
        lang = item.split(":", 1)[1]
        return f"jazyk {lang} pro OCR", f"tesseract-ocr-{lang}" if re.fullmatch(r"[a-z]{3}", lang) else None
    if item in PACKAGE_HINT:
        return f"program {PROGRAMS[item]}", PACKAGE_HINT[item]
    if item == "whisper":
        return "program whisper-cli", None
    if item == "model:stt":
        return "model pro přepis řeči ([stt] model)", None
    if item == "model:vad":
        return "model pro rozpoznání ticha ([stt] vad_model)", None
    if item.startswith("zkouska:"):
        return f"zkušební převod neprošel ({item.split(':', 1)[1]})", None
    return item, None


def _local_addresses():
    found = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            found.add(info[4][0])
    except OSError:
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))  # UDP connect nic neodešle, jen vybere rozhraní
            found.add(s.getsockname()[0])
    except OSError:
        pass
    return sorted(a for a in found if not ipaddress.ip_address(a).is_loopback)


def _exposed(port):
    hits = []
    for address in _local_addresses():
        try:
            with socket.create_connection((address, port), timeout=0.5):
                hits.append(address)
        except OSError:
            pass
    return hits


def cmd_check(path, quick=False, out=print):
    r = Report(out)
    out(f"Kontrola AI počítače (moje-worker {VERSION})")
    out("")
    v = sys.version_info
    if v >= (3, 11):
        r.ok(f"Python {v.major}.{v.minor}.{v.micro}")
    else:
        r.bad(f"Python {v.major}.{v.minor} je starý, worker potřebuje verzi 3.11 nebo novější.", "Ubuntu 24.04 má Python 3.12: sudo apt install python3")
    if sys.platform.startswith("linux"):
        r.ok("Systém Linux")
    else:
        r.warn("Worker je určený pro Linux (Ubuntu 24.04). Jinde poběží jen na zkoušku, bez izolace nástrojů.")
    try:
        cfg = Config(path).validate()
    except ConfigError as e:
        r.bad(str(e))
        return r.finish()
    r.ok(f"Nastavení {cfg.path}")
    for warning in cfg.warnings:
        r.warn(warning)

    server = None
    try:
        server = cfg.server_url()
    except ConfigError as e:
        r.bad(str(e))
    if server:
        if urlsplit(server).port == 8420:
            r.warn("Port 8420 patří finanční části FinTermu. Moje má port 8421.", "Opravte [server] adresa v nastavení.")
        try:
            status, found = Server(server).probe()
        except ConfigError as e:
            r.bad(str(e))
            server = None
        except Transient:
            r.bad(f"Moje na {server} neodpovídá.", "Zkontrolujte, že běží Tailscale (tailscale status), že je Umbrel zapnutý "
                  "a že pravidlo v Tailscale povoluje tomuto počítači port 8421.")
            server = None
        else:
            if found:
                r.ok(f"Moje odpovídá na {server}")
            else:
                r.bad(f"Na adrese {server} odpovídá něco jiného než Moje (HTTP {status}).", "Zkontrolujte port, Moje má 8421.")
                server = None

    try:
        stored = load_token(cfg)
    except ConfigError as e:
        r.bad(str(e))
        stored = None
    else:
        if stored is None:
            r.bad("Počítač není spárovaný s Moje.", f"V Moje otevřete Nastavení → AI počítač → Připojit AI počítač a tady spusťte: {pair_command(cfg)}")
    if stored:
        if os.name == "posix" and os.stat(token_path(cfg)).st_mode & 0o077:
            r.bad("Soubor s tokenem mohou číst i jiní uživatelé.", f"sudo chmod 600 {token_path(cfg)}")
        if server and stored["server"] != server:
            r.bad(f"Token patří k jiné adrese aplikace ({stored['server']}).", "Vraťte adresu v nastavení, nebo spusťte odpoj a spárujte znovu.")
        elif server:
            try:
                Server(server, stored["token"]).beat("kontrola", None)
            except Revoked:
                r.bad("Aplikace token odmítla, přístup byl odvolán.", "Spusťte odpoj a potom spoj s novým kódem z aplikace.")
            except NotApproved:
                r.warn("Spárováno, ale v aplikaci zatím neschváleno.", "V Moje v Nastavení → AI počítač porovnejte otisk s tím, který vypsal příkaz spoj, "
                       "klepněte na Schválit a potvrďte heslem.")
            except ConfigError as e:
                r.bad(str(e))
            except Transient:
                r.warn("Spárování se teď nedá ověřit, aplikace neodpovídá.")
            else:
                r.ok(f"Spárováno a schváleno (číslo {short(stored['workerId'])})")

    if cfg.enabled("llm"):
        try:
            llm = make_llm(cfg)
        except ConfigError as e:
            r.bad(str(e))
            llm = None
        if llm is not None:
            try:
                llm.check()
                r.ok(f"Model {llm.name}" + (f" (otisk sha256:{llm.digest[:12]}…)" if llm.digest else ""))
                if llm.digest and not llm.config_pinned:
                    r.info(f"Otisk můžete v nastavení zamknout: [llm] digest = sha256:{llm.digest}")
                if not quick:
                    r.info("Zkouším model krátkým dotazem bez dat (první načtení může trvat i několik minut) …")
                    llm.probe(llm.load_s)
                    r.ok("Model odpovídá.")
            except JobError as e:
                r.bad(*llm_problem(e.code, cfg))
            if llm.kind == "ollama":
                port = urlsplit(llm.base).port or 11434
                for address in _exposed(port):
                    r.warn(f"Ollama je dostupná i z jiných počítačů (adresa {address}:{port}).",
                           "Nastavte OLLAMA_HOST=127.0.0.1:11434 podle CTIMNE.md (kapitola Ollama) a restartujte Ollamu.")
    else:
        r.info("Jazykový model je v nastavení vypnutý ([worker] llm = ne).")

    kinds = [k for k in TOOL_KINDS if cfg.enabled(k)]
    if kinds:
        try:
            report = Tools(cfg).call("selftest", {"kinds": kinds}, b"", 600, Cancel())
        except (JobError, Cancelled):
            target = cfg.get("worker", "nastroje")
            r.bad(f"Nástroje pro čtení souborů neodpovídají ({target}).",
                  "sudo systemctl enable --now moje-worker-nastroje.socket" if target != "podproces" else "Zkontrolujte instalaci Pythonu.")
        else:
            for kind in kinds:
                info = report.get(kind) if isinstance(report.get(kind), dict) else {"ok": False, "missing": []}
                missing = [m for m in info.get("missing", []) if isinstance(m, str) and RE_MISSING.fullmatch(m)]
                if info.get("ok") is True:
                    formats = [f for f in info.get("formats", []) if isinstance(f, str) and re.fullmatch(r"[a-z]{2,8}", f)]
                    r.ok(f"{KIND_LABEL[kind][0].upper()}{KIND_LABEL[kind][1:]}: připraveno" + (f" (formáty {', '.join(formats)})" if formats else ""))
                else:
                    described = [describe_missing(m) for m in missing] or [("neznámá příčina", None)]
                    packages = sorted({p for _, p in described if p})
                    fix = f"sudo apt install --no-install-recommends {' '.join(packages)}" if packages else "Postup je v CTIMNE.md."
                    if any(m in ("whisper", "model:stt", "model:vad") for m in missing):
                        fix += " Whisper a jeho model: viz CTIMNE.md, kapitola Přepis řeči."
                    r.bad(f"{KIND_LABEL[kind][0].upper()}{KIND_LABEL[kind][1:]}: chybí {', '.join(d for d, _ in described)}.", fix)
                for item in info.get("optional", []) if isinstance(info.get("optional"), list) else []:
                    if isinstance(item, str) and item in PACKAGE_HINT:
                        r.warn(f"Chybí program {PROGRAMS[item]}" + (" (limity paměti a času pro nástroje)." if item == "prlimit" else " (některé formáty fotek)."),
                               f"sudo apt install --no-install-recommends {PACKAGE_HINT[item]}")
    else:
        r.info("Čtení dokumentů ani přepis řeči nejsou v nastavení zapnuté.")
    return r.finish()


HELP = f"""Moje worker {VERSION}: program pro AI počítač.

Použití: python3 -I moje_worker.py [-k SOUBOR] PŘÍKAZ

Příkazy:
  over [--rychle]       zkontroluje počítač a vysvětlí, co chybí (--rychle = bez zkoušky modelu)
  spoj [KÓD] [--znovu]  spáruje počítač s Moje (kód z Moje platí 10 minut)
  bez [--jednou]        zpracovává úlohy (běžně ho spouští služba moje-worker)
  stav                  ukáže spárování, schopnosti a poslední práci
  odpoj                 smaže token z tohoto počítače
  nastroj               role nástrojů bez sítě (spouští ji systemd přes socket)

Volby:
  -k SOUBOR             soubor s nastavením, výchozí {DEFAULT_CONFIG}
  --verze               vypíše verzi

Kódy ukončení: 0 v pořádku, 1 chyba, 2 špatné použití, 3 přístup odvolán, 4 chyba nastavení.
"""


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    args = list(sys.argv[1:] if argv is None else argv)
    config = DEFAULT_CONFIG
    if not args or args[0] in ("-h", "--help", "napoveda"):
        print(HELP)
        return EXIT_OK if args else EXIT_USAGE
    if args[0] == "--verze":
        print(VERSION)
        return EXIT_OK
    if args[0] in ("-k", "--konfigurace"):
        if len(args) < 3:
            print(HELP, file=sys.stderr)
            return EXIT_USAGE
        config, args = args[1], args[2:]
    command, rest = args[0], args[1:]
    allowed = {"over": {"--rychle"}, "spoj": {"--znovu"}, "bez": {"--jednou"}, "stav": set(), "odpoj": set(), "nastroj": {"--poslouchej"}}
    flags = [a for a in rest if a.startswith("-")]
    positional = [a for a in rest if not a.startswith("-")]
    max_positional = {"spoj": 1, "nastroj": 1}.get(command, 0)
    if command not in allowed or any(f not in allowed[command] for f in flags) or len(positional) > max_positional \
            or (command == "nastroj" and bool(positional) != ("--poslouchej" in flags)):
        print(f"Neznámý příkaz nebo volba.\n\n{HELP}", file=sys.stderr)
        return EXIT_USAGE
    try:
        if command == "over":
            return cmd_check(config, quick="--rychle" in flags)
        if command == "nastroj" and not positional:
            try:
                cfg = Config(config)
            except ConfigError:
                # Nastavení upravené za běhu služby: síťová role musí dostat chybu prostředí, ne pád nástroje.
                reply_env_tools(sys.stdout.buffer)
                raise
            return serve_tools(cfg, sys.stdin.buffer, sys.stdout.buffer)
        cfg = Config(config)
        if command == "nastroj":
            listen_tools(cfg, positional[0])
            return EXIT_OK
        if command == "spoj":
            return cmd_pair(cfg, positional[0] if positional else None, again="--znovu" in flags)
        if command == "bez":
            return cmd_run(cfg, once="--jednou" in flags)
        if command == "stav":
            return cmd_status(cfg)
        return cmd_unpair(cfg)
    except ConfigError as e:
        print(f"Chyba nastavení: {e}", file=sys.stderr)
        return EXIT_CONFIG
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
