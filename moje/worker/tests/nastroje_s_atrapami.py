"""Role nástrojů s atrapami programů místo skutečných (testy). Spouští se místo „moje_worker.py nastroj“.

Proměnné prostředí: MOJE_TEST_CHYBI (programy, které „nejsou nainstalované“), MOJE_TEST_ZAZNAM a MOJE_TEST_JAZYKY
(předají se atrapám), MOJE_TEST_LOG (sem jde log role nástrojů), MOJE_TEST_PAD=hlavicka (role spadne po přečtení hlavičky).
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.dont_write_bytecode = True

import moje_worker as mw  # noqa: E402

FAKES = os.path.join(HERE, "atrapy.py")
NAMES = {"tesseract", "pdfinfo", "pdftotext", "pdftoppm", "djpeg", "pamflip", "heif_convert", "ffmpeg", "whisper"}
_child_env = mw.child_env


def fake_find(_cfg, name):
    if name not in NAMES or name in os.environ.get("MOJE_TEST_CHYBI", "").split():
        return None
    return [sys.executable, "-I", FAKES, name]


def env(workdir):
    out = _child_env(workdir)
    for key in ("MOJE_TEST_ZAZNAM", "MOJE_TEST_JAZYKY"):
        if key in os.environ:
            out[key] = os.environ[key]
    return out


mw.find_program = fake_find
mw.child_env = env
# Režim naslouchání (Docker) spouští pro každé spojení nový proces: i ten musí používat atrapy.
mw.TOOL_ENTRY = os.path.abspath(__file__)
if os.environ.get("MOJE_TEST_LOG"):
    sys.stderr = open(os.environ["MOJE_TEST_LOG"], "a", encoding="utf-8")
if os.environ.get("MOJE_TEST_PAD") == "hlavicka":
    sys.stdin.buffer.readline()
    os._exit(9)
sys.exit(mw.main(sys.argv[1:]))
