"""Společné pomůcky testů workeru: dočasné nastavení, zachycený log, role nástrojů s atrapami."""
import io
import json
import os
import shutil
import struct
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import moje_worker as mw  # noqa: E402

RUNNER = os.path.join(HERE, "nastroje_s_atrapami.py")
SECRET = "Tajná zpráva pro Boženu Vymyšlenou, účet 1234567890/0000"
POSIX = os.name == "posix"


def tool_command(tools):
    return [sys.executable, "-I", "-X", "utf8", RUNNER, "-k", tools.cfg.path, "nastroj"]


def write_config(path, sections):
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        for name, values in sections.items():
            f.write(f"[{name}]\n")
            for key, value in values.items():
                f.write(f"{key} = {value}\n")
            f.write("\n")


def fake_pdf(**directives):
    return b"%PDF-1.7\n%" + b"\xe2\xe3\xcf\xd3\n#MOJE" + json.dumps(directives, ensure_ascii=False).encode("utf-8") + b"\n%%EOF\n"


def png(width, height, **directives):
    data = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR" + struct.pack(">II", width, height) + b"\x08\0\0\0\0"
    return data + (b"#MOJE" + json.dumps(directives, ensure_ascii=False).encode("utf-8") + b"\n" if directives else b"")


def jpeg(width, height, orientation=None, endian="II", **directives):
    out = b"\xff\xd8"
    if orientation:
        e = "<" if endian == "II" else ">"
        tiff = endian.encode() + struct.pack(e + "HI", 42, 8) + struct.pack(e + "H", 1) + struct.pack(e + "HHI", 0x0112, 3, 1) \
            + struct.pack(e + "H", orientation) + b"\0\0" + struct.pack(e + "I", 0)
        app1 = b"Exif\0\0" + tiff
        out += b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1
    out += b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, height, width, 1) + b"\x01\x11\x00"
    extra = b"#MOJE" + json.dumps(directives, ensure_ascii=False).encode("utf-8") + b"\n" if directives else b""
    return out + b"\xff\xda\x00\x02" + extra + b"\xff\xd9"


def heic(width, height, **directives):
    box = b"\0\0\0\x18ftypheic\0\0\0\0mif1heic"
    ispe = b"\0\0\0\x14ispe\0\0\0\0" + struct.pack(">II", width, height)
    return box + ispe + b"#MOJE" + json.dumps(directives, ensure_ascii=False).encode("utf-8") + b"\n"


def audio(**directives):
    return b"ID3\x04\0\0\0\0\0\0#MOJE" + json.dumps(directives, ensure_ascii=False).encode("utf-8") + b"\n"


def chmod_works(folder):
    """Sdílený disk Windows ve WSL (drvfs bez metadat) práva souborů neukládá."""
    probe = os.path.join(folder, ".prava")
    with open(probe, "w", encoding="ascii"):
        pass
    os.chmod(probe, 0o600)
    works = (os.stat(probe).st_mode & 0o777) == 0o600
    os.unlink(probe)
    return works


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="moje-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        # zámky podle otisku tokenu (token_lock) jen do dočasné složky testu, ne do /run/lock
        old_lock_dir = os.environ.get("MOJE_WORKER_LOCK_DIR")
        os.environ["MOJE_WORKER_LOCK_DIR"] = self.tmp
        self.addCleanup(lambda: os.environ.__setitem__("MOJE_WORKER_LOCK_DIR", old_lock_dir) if old_lock_dir is not None else os.environ.pop("MOJE_WORKER_LOCK_DIR", None))
        self.log = io.StringIO()
        old_stderr = sys.stderr
        sys.stderr = self.log
        self.addCleanup(setattr, sys, "stderr", old_stderr)
        old_command = mw.Tools.command
        mw.Tools.command = tool_command
        self.addCleanup(setattr, mw.Tools, "command", old_command)
        self.record = os.path.join(self.tmp, "zaznam.jsonl")
        self.tool_log = os.path.join(self.tmp, "nastroje.log")
        self.set_env(MOJE_TEST_ZAZNAM=self.record, MOJE_TEST_LOG=self.tool_log)
        self.model = os.path.join(self.tmp, "model.bin")
        with open(self.model, "wb") as f:
            f.write(b"model")

    def set_env(self, **values):
        for key, value in values.items():
            old = os.environ.get(key)
            os.environ[key] = value
            self.addCleanup(lambda k=key, o=old: os.environ.__setitem__(k, o) if o is not None else os.environ.pop(k, None))

    def config(self, server="http://127.0.0.1:9", llm_url="http://127.0.0.1:9", name="worker.conf", **overrides):
        sections = {
            "server": {"adresa": server, "nazev": "Testovací počítač"},
            "worker": {"stav": os.path.join(self.tmp, "stav"), "nastroje": "podproces", "ocr": "ne", "llm": "ano", "stt": "ne"},
            "llm": {"adresa": llm_url, "model": "testmodel:1b", "nacteni_s": "10", "limit_s": "20"},
            "ocr": {"limit_strany_s": "10"},
            "stt": {"model": self.model, "max_s": "30"},
            "limity": {"max_soubor_mb": "1", "limit_ulohy_s": "60"},
        }
        for section, values in overrides.items():
            sections.setdefault(section, {}).update(values)
        path = os.path.join(self.tmp, name)
        write_config(path, sections)
        os.makedirs(os.path.join(self.tmp, "stav"), exist_ok=True)
        return mw.Config(path).validate()

    def records(self, program=None):
        try:
            with open(self.record, encoding="utf-8") as f:
                rows = [json.loads(line) for line in f if line.strip()]
        except OSError:
            return []
        return [r for r in rows if program is None or r["program"] == program]

    def all_logs(self):
        try:
            with open(self.tool_log, encoding="utf-8") as f:
                tools = f.read()
        except OSError:
            tools = ""
        return self.log.getvalue() + tools

    def assert_no_secret(self, *texts):
        for text in (self.all_logs(),) + texts:
            for part in ("Tajná", "Božen", "1234567890"):
                self.assertNotIn(part, text)


def start_worker(cfg, stored, once=True):
    """Spustí Worker.loop ve vlákně. → (worker, vlákno, výsledek)."""
    worker = mw.Worker(cfg, stored)
    worker.not_approved_wait = 0.2
    outcome = {}

    def target():
        try:
            worker.loop(once)
            outcome["ok"] = True
        except BaseException as e:  # noqa: BLE001
            outcome["error"] = e

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    return worker, thread, outcome


def run_command(fn, *args, **kwargs):
    """Příkaz ve vlákně (obsluha signálů se tak nemění). → návratový kód."""
    outcome = {}

    def target():
        try:
            outcome["rc"] = fn(*args, **kwargs)
        except BaseException as e:  # noqa: BLE001
            outcome["error"] = e

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(60)
    if "error" in outcome:
        raise outcome["error"]
    return outcome.get("rc")
