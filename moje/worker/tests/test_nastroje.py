"""Role nástrojů: OCR a přepis řeči s atrapami programů, limity, pády, zrušení a vkládání argumentů."""
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from pomucky import POSIX, RUNNER, SECRET, Case, audio, chmod_works, fake_pdf, heic, jpeg, mw, png, tool_command

GOOD_LAYER = "Dobrý den, zasíláme vám fakturu č. 2026-0107 za servisní prohlídku vozidla. Částka 4 840,00 Kč je splatná 14. 2. 2026."
BAD_LAYER = "Dobrý den, pøíklad špatné diakritiky: pøíloha, dìkujeme, èástka, dùm, kùò, žádost o vyøízení, úèet."
OCR_TEXT = "Faktura číslo 2026-0107 servisní prohlídka vozidla částka 4 840,00 Kč splatnost 14. 2. 2026 děkujeme za platbu"


def alive(pid):
    if not POSIX:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        with open(f"/proc/{pid}/stat", encoding="ascii") as f:
            return f.read().split(") ", 1)[1][0] != "Z"
    except OSError:
        return True


class ToolCase(Case):
    def setUp(self):
        super().setUp()
        self.cfg = self.config(worker={"ocr": "ano", "stt": "ano"}, ocr={"limit_strany_s": "10", "max_mpx": "60"})

    def call(self, kind, inp, data, max_s=30, cancel=None, progress=None):
        return mw.Tools(self.cfg).call(kind, inp, data, max_s, cancel or mw.Cancel(), progress)

    def error(self, kind, inp, data, **kwargs):
        with self.assertRaises(mw.JobError) as e:
            self.call(kind, inp, data, **kwargs)
        return e.exception.code

    def assert_paths_inside_workdir(self):
        for row in self.records():
            for arg in row["args"]:
                if os.path.isabs(arg) and arg != self.model:
                    self.assertTrue(os.path.normcase(arg).startswith(os.path.normcase(row["cwd"])), (row["program"], arg))


class Ocr(ToolCase):
    def test_pdf_text_layer_bad_layer_and_scan(self):
        pdf = fake_pdf(pages=[{"text": GOOD_LAYER}, {"text": BAD_LAYER, "ocr": OCR_TEXT}, {"text": "", "ocr": OCR_TEXT, "conf": 64}])
        progress = []
        result = self.call("ocr", {"mime": "application/pdf", "langs": "ces+eng", "maxPages": 5}, pdf, progress=progress.append)
        pages = result["pages"]
        self.assertEqual([p["source"] for p in pages], ["text", "ocr", "ocr"])
        self.assertEqual(pages[0], {"n": 1, "text": GOOD_LAYER, "source": "text", "conf": None})
        self.assertEqual(pages[1]["text"], OCR_TEXT)
        self.assertEqual((pages[1]["conf"], pages[2]["conf"]), (0.915, 0.64))
        self.assertFalse(result["truncated"])
        self.assertEqual(progress[-1], 1.0)
        tess = [r for r in self.records("tesseract") if "--list-langs" not in r["args"]]
        self.assertEqual(len(tess), 2)
        for row in tess:
            args = row["args"]
            self.assertEqual(args[1:2], ["stdout"])
            self.assertEqual(args[args.index("-l") + 1], "ces+eng")
            self.assertEqual(args[args.index("--dpi") + 1], "300")
            self.assertEqual(args[-1], "tsv")
        ppm = self.records("pdftoppm")[0]["args"]
        self.assertEqual(ppm[:2], ["-r", "300"])
        self.assertIn("-singlefile", ppm)
        self.assert_paths_inside_workdir()

    def test_max_pages_and_absurd_page_size(self):
        pdf = fake_pdf(pages=[{"text": GOOD_LAYER}, {"size": [14400, 14400], "ocr": OCR_TEXT}, {"text": GOOD_LAYER}])
        result = self.call("ocr", {"maxPages": 2}, pdf)
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["pages"]), 2)
        self.assertEqual(result["pages"][1], {"n": 2, "text": "", "source": "ocr", "conf": None})
        self.assertEqual(self.records("pdftoppm"), [], "obří strana se nevykresluje")

    def test_large_page_gets_lower_dpi(self):
        self.call("ocr", {}, fake_pdf(pages=[{"size": [2384, 3370], "ocr": OCR_TEXT}]))
        self.assertEqual(self.records("pdftoppm")[0]["args"][:2], ["-r", "160"])

    def test_password_corrupt_and_type(self):
        self.assertEqual(self.error("ocr", {}, fake_pdf(password=True, pages=[{}])), "PASSWORD")
        self.assertEqual(self.error("ocr", {}, b"%PDF-1.4\nnic"), "CORRUPT")
        self.assertEqual(self.error("ocr", {"mime": "application/pdf"}, b"<html><script>x</script></html>"), "TYPE")
        self.assertEqual(self.error("ocr", {}, png(100000, 100000, ocr="x")), "TOO_LARGE")
        self.assertEqual(self.error("ocr", {}, b"\x89PNG\r\n\x1a\n"), "CORRUPT")

    def test_png_goes_straight_to_tesseract_without_dpi(self):
        result = self.call("ocr", {}, png(1200, 900, ocr=OCR_TEXT))
        self.assertEqual(result["pages"], [{"n": 1, "text": OCR_TEXT, "source": "ocr", "conf": 0.915}])
        args = [r for r in self.records("tesseract") if "--list-langs" not in r["args"]][0]["args"]
        self.assertNotIn("--dpi", args)
        self.assertEqual(self.records("djpeg"), [])

    def test_jpeg_exif_rotation_and_scaling(self):
        result = self.call("ocr", {}, jpeg(8000, 6000, 6, ocr=OCR_TEXT))
        self.assertEqual(result["pages"][0]["text"], OCR_TEXT)
        djpeg = self.records("djpeg")[0]["args"]
        self.assertEqual(djpeg[:4], ["-grayscale", "-pnm", "-scale", "1/2"])
        self.assertEqual(self.records("pamflip")[0]["args"][0], "-rotate270")
        self.assert_paths_inside_workdir()

    def test_jpeg_without_exif_is_not_rotated(self):
        self.call("ocr", {}, jpeg(1000, 800, None, ocr=OCR_TEXT))
        self.assertEqual(self.records("pamflip"), [])
        self.assertEqual(self.records("djpeg")[0]["args"][:2], ["-grayscale", "-pnm"])

    def test_heic_is_converted_and_not_rotated_twice(self):
        result = self.call("ocr", {}, heic(4032, 3024, ocr=OCR_TEXT))
        self.assertEqual(result["pages"][0]["text"], OCR_TEXT)
        self.assertEqual(self.records("heif_convert")[0]["args"][:2], ["-q", "95"])
        self.assertEqual(self.records("pamflip"), [])

    def test_osd_rotation_takes_the_better_result(self):
        result = self.call("ocr", {}, jpeg(1000, 800, None, ocr="xx", rotate=90, ocr_rotated=OCR_TEXT))
        self.assertEqual(result["pages"][0]["text"], OCR_TEXT)
        self.assertEqual(self.records("pamflip")[0]["args"][0], "-rotate270")
        osd = [r for r in self.records("tesseract") if "--psm" in r["args"] and r["args"][r["args"].index("--psm") + 1] == "0"]
        self.assertEqual(len(osd), 1)

    def test_missing_language_and_fallback(self):
        self.set_env(MOJE_TEST_JAZYKY="eng osd")
        self.assertEqual(self.error("ocr", {"langs": "ces"}, png(10, 10, ocr="x")), "ENV_OCR_LANG")
        self.call("ocr", {"langs": "ces+eng"}, png(10, 10, ocr=OCR_TEXT))
        args = [r for r in self.records("tesseract") if "-l" in r["args"]][-1]["args"]
        self.assertEqual(args[args.index("-l") + 1], "eng")

    def test_missing_program_is_environment_error(self):
        self.set_env(MOJE_TEST_CHYBI="heif_convert")
        self.assertEqual(self.error("ocr", {}, heic(100, 100, ocr="x")), "ENV_TOOL_MISSING")

    def test_argument_injection_through_input_is_refused(self):
        for langs in ("eng -c tessedit_write_images=1", "../../etc", "eng;rm", "--help", "eng+" * 10 + "eng", ""):
            self.assertEqual(self.error("ocr", {"langs": langs}, png(10, 10, ocr="x")), "INPUT", langs)
        for pages in (0, -1, "5", 2.5, True):
            self.assertEqual(self.error("ocr", {"maxPages": pages}, png(10, 10, ocr="x")), "INPUT", pages)
        sneaky = {"mime": "--version", "langs": "ces", "maxPages": 1, "name": "../../../etc/passwd; rm -rf ~", "path": "/etc/shadow"}
        result = self.call("ocr", sneaky, png(10, 10, ocr=OCR_TEXT))
        self.assertEqual(result["pages"][0]["text"], OCR_TEXT)
        for row in self.records():
            self.assertFalse(any(a in ("--version", "/etc/shadow") or "passwd" in a or a.startswith("-c") for a in row["args"]), row)
        self.assert_paths_inside_workdir()

    def test_tool_crash_and_failure(self):
        self.assertEqual(self.error("ocr", {}, png(10, 10, crash="tesseract")), "TOOL_CRASH")
        self.assertEqual(self.error("ocr", {}, fake_pdf(pages=[{"ocr": "x", "fail": "tesseract"}])), "TOOL_FAILED")
        mixed = self.call("ocr", {}, fake_pdf(pages=[{"ocr": OCR_TEXT}, {"ocr": "x", "fail": "tesseract"}]))
        self.assertEqual([p["text"] for p in mixed["pages"]], [OCR_TEXT, ""])

    @unittest.skipUnless(POSIX, "signál SIGSEGV jen na Linuxu")
    def test_crash_on_one_page_fails_the_document(self):
        pdf = fake_pdf(pages=[{"ocr": OCR_TEXT}, {"ocr": "x", "crash": "tesseract"}])
        self.assertEqual(self.error("ocr", {}, pdf), "TOOL_CRASH")

    def test_page_timeout_kills_the_program(self):
        self.cfg = self.config(worker={"ocr": "ano"}, ocr={"limit_strany_s": "1"})
        started = time.monotonic()
        self.assertEqual(self.error("ocr", {}, png(10, 10, sleep={"tesseract": 30})), "TIMEOUT")
        self.assertLess(time.monotonic() - started, 15)
        time.sleep(0.3)
        for row in self.records("tesseract"):
            self.assertFalse(alive(row["pid"]))

    def test_job_deadline(self):
        started = time.monotonic()
        self.assertEqual(self.error("ocr", {}, png(10, 10, sleep={"tesseract": 30}), max_s=1), "TIMEOUT")
        self.assertLess(time.monotonic() - started, 15)

    def test_cancel_stops_the_tool(self):
        cancel, sent = mw.Cancel(), []

        def running():
            try:
                return bool(self.records("tesseract"))
            except ValueError:
                return False  # řádek se právě zapisuje

        def when_running():
            # zrušit, až nástroj opravdu běží: na zatíženém počítači se za pevnou dobu nemusí stihnout spustit
            end = time.monotonic() + 60
            while time.monotonic() < end and not running():
                time.sleep(0.05)
            sent.append(time.monotonic())
            cancel.cancel("server")

        threading.Thread(target=when_running, daemon=True).start()
        with self.assertRaises(mw.Cancelled):
            self.call("ocr", {}, png(10, 10, sleep={"tesseract": 90}), cancel=cancel)
        self.assertLess(time.monotonic() - sent[0], 10)
        time.sleep(0.5)
        rows = self.records("tesseract")
        self.assertTrue(rows)
        for row in rows:
            self.assertFalse(alive(row["pid"]), "zrušený nástroj musí skončit")

    def test_whole_tool_role_crash(self):
        self.set_env(MOJE_TEST_PAD="hlavicka")
        self.assertEqual(self.error("ocr", {}, png(10, 10, ocr="x")), "TOOL_CRASH")

    def test_oversize_input_is_refused_before_sending(self):
        self.assertEqual(self.error("ocr", {}, png(10, 10) + b"\0" * (2 << 20)), "TOO_LARGE")
        self.assertEqual(self.records(), [])

    def test_tool_role_answer_wins_over_failed_write(self):
        small = self.config(name="male.conf", worker={"ocr": "ano"})
        self.cfg = self.config(worker={"ocr": "ano"}, limity={"max_soubor_mb": "8"})
        mw.Tools.command = lambda tools: [sys.executable, "-I", "-X", "utf8", RUNNER, "-k", small.path, "nastroj"]
        self.assertEqual(self.error("ocr", {}, png(10, 10) + b"\0" * (6 << 20)), "TOO_LARGE")

    def test_huge_text_layer_is_cut_not_crashed(self):
        # 50 stran po ~190 000 znacích je přes 8 MiB. Celý výsledek v jednom řádku by síťová role vzala jako pád.
        self.cfg = self.config(worker={"ocr": "ano"}, ocr={"max_stran": "60"})
        unit = GOOD_LAYER + " "
        page = {"text": unit, "repeat": 190_000 // len(unit)}
        result = self.call("ocr", {}, fake_pdf(pages=[page] * 50), max_s=300)
        self.assertTrue(result["truncated"])
        self.assertLessEqual(mw.json_size(result), mw.MAX_RESULT_BYTES)
        self.assertGreater(len(result["pages"]), 10)
        self.assertTrue(all(p["source"] == "text" for p in result["pages"]))

    def test_config_broken_while_running_is_environment_error(self):
        # Služba má nastavení načtené, každý převod je ale nový proces, který soubor čte znovu.
        with open(self.cfg.path, "a", encoding="utf-8") as f:
            f.write("\n[ocr]\ndpi = 300\n")
        code = self.error("ocr", {}, png(10, 10, ocr="x"))
        self.assertEqual(code, "ENV_TOOLS")
        self.assertTrue(mw.JobError(code).env, "chyba nastavení se nepočítá jako pokus")
        self.assertEqual(self.records(), [])

    def test_unreachable_socket_is_environment_error(self):
        self.cfg = self.config(worker={"ocr": "ano", "nastroje": "/run/neexistuje/nastroje.sock"})
        self.assertEqual(self.error("ocr", {}, png(10, 10)), "ENV_TOOLS")

    def test_no_content_in_tool_logs(self):
        pdf = fake_pdf(pages=[{"text": SECRET * 3}, {"ocr": SECRET, "stderr": SECRET}], stderr=SECRET)
        result = self.call("ocr", {"name": SECRET}, pdf)
        self.assertIn("Tajná", result["pages"][1]["text"])
        self.error("ocr", {}, png(10, 10, ocr=SECRET, stderr=SECRET, fail="tesseract"))
        self.assert_no_secret()


class Speech(ToolCase):
    def test_transcription_and_ffmpeg_whitelist(self):
        result = self.call("stt", {"mime": "audio/mp4", "lang": "cs"}, audio(duration=3, text="Dobrý den|zavolejte mi zítra"))
        self.assertEqual(result, {"text": "Dobrý den zavolejte mi zítra"})
        ff = self.records("ffmpeg")[0]["args"]
        self.assertEqual(ff[ff.index("-protocol_whitelist") + 1], "file")
        self.assertEqual(ff[ff.index("-format_whitelist") + 1], mw.FFMPEG_FORMATS)
        self.assertLess(ff.index("-format_whitelist"), ff.index("-i"))
        self.assertEqual(ff[ff.index("-t") + 1], "31")
        whisper = self.records("whisper")[0]["args"]
        self.assertEqual(whisper[whisper.index("-l") + 1], "cs")
        self.assertEqual(whisper[whisper.index("-m") + 1], self.model)
        self.assert_paths_inside_workdir()

    def test_limits_and_bad_input(self):
        self.assertEqual(self.error("stt", {}, audio(duration=45, text="x")), "TOO_LONG")
        self.assertEqual(self.error("stt", {"lang": "cs -m /etc/passwd"}, audio(duration=2)), "INPUT")
        self.assertEqual(self.error("stt", {}, fake_pdf(pages=[])), "TYPE")
        self.assertEqual(self.call("stt", {}, audio(duration=0.1)), {"text": ""})
        os.unlink(self.model)
        self.assertEqual(self.error("stt", {}, audio(duration=2)), "ENV_TOOL_MISSING")


class SelfTest(ToolCase):
    def test_everything_present(self):
        report = self.call("selftest", {"kinds": ["ocr", "stt"]}, b"", max_s=120)
        self.assertTrue(report["ocr"]["ok"], report)
        self.assertIn("jpeg", report["ocr"]["formats"])
        self.assertIn("heic", report["ocr"]["formats"])
        self.assertTrue(report["stt"]["ok"], report)
        self.assertTrue(any("zkouska.pdf" in a for r in self.records("pdftotext") for a in r["args"]))

    def test_missing_parts_are_listed(self):
        self.set_env(MOJE_TEST_CHYBI="tesseract heif_convert whisper", MOJE_TEST_JAZYKY="eng")
        report = self.call("selftest", {"kinds": ["ocr", "stt"]}, b"", max_s=120)
        self.assertFalse(report["ocr"]["ok"])
        self.assertIn("tesseract", report["ocr"]["missing"])
        self.assertIn("heif_convert", report["ocr"]["optional"])
        self.assertNotIn("heic", report["ocr"]["formats"])
        self.assertEqual(report["stt"]["missing"], ["whisper"])

    def test_missing_language_fails_ocr(self):
        self.set_env(MOJE_TEST_JAZYKY="eng osd")
        report = self.call("selftest", {"kinds": ["ocr"]}, b"", max_s=120)
        self.assertFalse(report["ocr"]["ok"])
        self.assertEqual(report["ocr"]["missing"], ["jazyk:ces", "jazyk:deu"])


@unittest.skipUnless(POSIX and hasattr(socket, "AF_UNIX"), "unixový socket jen na Linuxu")
class SocketTransport(ToolCase):
    """Stejné zapojení jako systemd s Accept=yes: spojení je pro roli nástrojů stdin i stdout."""

    def tools(self):
        spawned = []

        class Paired(mw.Tools):
            def _connect(tools):
                ours, theirs = socket.socketpair()
                spawned.append(subprocess.Popen(tool_command(tools), stdin=theirs.fileno(), stdout=theirs.fileno(), close_fds=True))
                theirs.close()
                return ours

        cfg = self.config(worker={"ocr": "ano", "nastroje": "/run/moje-worker-nastroje.sock"})
        return Paired(cfg), spawned

    def test_job_and_cancel_over_socket(self):
        tools, spawned = self.tools()
        result = tools.call("ocr", {}, png(10, 10, ocr=OCR_TEXT), 30, mw.Cancel())
        self.assertEqual(result["pages"][0]["text"], OCR_TEXT)
        cancel = mw.Cancel()
        threading.Timer(1.0, cancel.cancel, args=("server",)).start()
        started = time.monotonic()
        with self.assertRaises(mw.Cancelled):
            tools.call("ocr", {}, png(10, 10, sleep={"tesseract": 30}), 30, cancel)
        self.assertEqual(spawned[-1].wait(10), 0, "role nástrojů po zavření spojení skončí")
        self.assertLess(time.monotonic() - started, 10)
        time.sleep(0.3)
        for row in self.records("tesseract"):
            self.assertFalse(alive(row["pid"]))

    def socket_dir(self):
        """Složka, ve které jde vytvořit unixový socket. Sdílený disk Windows ve WSL to neumí a cesta má nejvýš 107 bajtů."""
        for base in (self.tmp, os.environ.get("XDG_RUNTIME_DIR"), "/dev/shm", "/tmp"):
            if not base or not os.path.isdir(base):
                continue
            folder = base if base == self.tmp else tempfile.mkdtemp(prefix="moje-s-", dir=base)
            if folder != self.tmp:
                self.addCleanup(shutil.rmtree, folder, True)
            probe, path = socket.socket(socket.AF_UNIX), os.path.join(folder, "n.sock")
            try:
                probe.bind(path)
            except OSError:
                continue
            finally:
                probe.close()
            os.unlink(path)
            return folder
        self.fail("unixový socket nejde vytvořit v žádné dočasné složce")

    def start_listener(self):
        path = os.path.join(self.socket_dir(), "n.sock")
        cfg = self.config(worker={"ocr": "ano", "nastroje": path})
        server = subprocess.Popen([sys.executable, "-I", "-X", "utf8", RUNNER, "-k", cfg.path, "nastroj", "--poslouchej", path])
        self.addCleanup(lambda: server.poll() is None and server.kill())
        for _ in range(200):
            if os.path.exists(path):
                break
            time.sleep(0.05)
        self.assertTrue(os.path.exists(path), "naslouchající role nástrojů nevytvořila socket")
        return cfg, path, server

    def test_listen_mode_for_docker(self):
        cfg, path, _server = self.start_listener()
        if chmod_works(os.path.dirname(path)):
            self.assertEqual(oct(os.stat(path).st_mode & 0o777), oct(0o600))
        result = mw.Tools(cfg).call("ocr", {}, png(10, 10, ocr=OCR_TEXT), 30, mw.Cancel())
        self.assertEqual(result["pages"][0]["text"], OCR_TEXT)
        self.assertTrue(self.records("tesseract"), "i procesy spuštěné z režimu naslouchání používají atrapy")

    def test_listener_stops_on_sigterm(self):
        # V kontejneru bez init je naslouchající role proces číslo 1: SIGTERM nesmí ignorovat (docker stop by čekal 10 s).
        cfg, path, server = self.start_listener()
        mw.Tools(cfg).call("ocr", {}, png(10, 10, ocr=OCR_TEXT), 30, mw.Cancel())
        started = time.monotonic()
        server.send_signal(signal.SIGTERM)
        self.assertEqual(server.wait(10), 0)
        self.assertLess(time.monotonic() - started, 5)
        self.assertFalse(os.path.exists(path), "socket po skončení zmizí")


class Deployment(unittest.TestCase):
    """Pojistky v jednotkách systemd a v Dockeru, které by jinak hlídal jen člověk."""
    ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

    def read(self, *parts):
        with open(os.path.join(self.ROOT, *parts), encoding="utf-8") as f:
            return f.read()

    @staticmethod
    def values(text, key):
        return " ".join(line.split("=", 1)[1] for line in text.splitlines() if line.startswith(key + "=")).split()

    def test_tool_role_cannot_open_any_socket(self):
        # PrivateNetwork nebrání unixovým socketům: přes systemd-resolved nebo D-Bus by šly dotazy DNS ven.
        unit = self.read("systemd", "moje-worker-nastroje@.service")
        self.assertEqual(self.values(unit, "RestrictAddressFamilies"), ["none"])
        self.assertEqual(self.values(unit, "PrivateNetwork"), ["yes"])
        # celé /run/systemd (journal, userdb, netif/leases, sessions), ne jen resolve
        for path in ("-/run/dbus", "-/run/systemd"):
            self.assertIn(path, self.values(unit, "InaccessiblePaths"))

    def test_network_role_reaches_only_loopback_without_dns_stub(self):
        unit = self.read("systemd", "moje-worker.service")
        self.assertEqual(sorted(self.values(unit, "IPAddressAllow")), ["127.0.0.1/32", "::1/128"])
        self.assertIn("-/run/dbus", self.values(unit, "InaccessiblePaths"))

    def test_docker_containers_reap_orphans(self):
        compose = self.read("docker", "docker-compose.yml")
        common = compose.split("x-spolecne:", 1)[1].split("\nservices:", 1)[0]
        self.assertRegex(common, r"(?m)^  init: true$")

    def test_installer_explains_failed_name_lookup_and_restarts_changed_program(self):
        script = self.read("instalace.sh")
        self.assertRegex(script, r"ips=\$\(getent ahostsv4 [^\n]*\|\| true\)")
        self.assertIsNone(re.search(r"\bZMENA\b", script), "restart nesmí záviset jen na změně v tomto běhu")


if __name__ == "__main__":
    unittest.main()
