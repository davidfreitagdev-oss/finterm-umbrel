"""Příkazy pro člověka: over, stav, odpoj a zpracování argumentů."""
import io
import os
import sys
import unittest

from pomucky import SECRET, Case, chmod_works, mw, run_command, start_worker
from servery import Moje, Ollama


class Arguments(Case):
    def main(self, *args):
        out, old = io.StringIO(), sys.stdout
        sys.stdout = out
        try:
            rc = mw.main(list(args))
        finally:
            sys.stdout = old
        return rc, out.getvalue() + self.log.getvalue()

    def test_usage(self):
        self.assertEqual(self.main()[0], mw.EXIT_USAGE)
        self.assertEqual(self.main("--help")[0], mw.EXIT_OK)
        self.assertEqual(self.main("--verze"), (mw.EXIT_OK, mw.VERSION + "\n"))
        for bad in (["spust"], ["bez", "--hned"], ["spoj", "A", "B"], ["over", "x"], ["-k"], ["nastroj", "/tmp/x"], ["nastroj", "--poslouchej"]):
            rc, text = self.main(*bad)
            self.assertEqual(rc, mw.EXIT_USAGE, bad)
            self.assertIn("Neznámý příkaz" if bad != ["-k"] else "Použití", text)

    def test_missing_config(self):
        rc, text = self.main("-k", os.path.join(self.tmp, "neni.conf"), "stav")
        self.assertEqual(rc, mw.EXIT_CONFIG)
        self.assertIn("neexistuje", text)
        rc, text = self.main("-k", os.path.join(self.tmp, "neni.conf"), "over")
        self.assertEqual(rc, mw.EXIT_FAIL)
        self.assertIn("[chybí]", text)


class Commands(Case):
    def setUp(self):
        super().setUp()
        self.moje = Moje()
        self.ollama = Ollama()
        self.addCleanup(self.moje.stop)
        self.addCleanup(self.ollama.stop)

    def check(self, cfg, quick=False):
        out = []
        rc = run_command(mw.cmd_check, cfg.path, quick, out=out.append)
        return rc, "\n".join(out)

    def test_over_everything_fine(self):
        cfg = self.config(server=self.moje.url, llm_url=self.ollama.url, worker={"ocr": "ano", "stt": "ano"})
        mw.save_token(cfg, self.moje.pair_now())
        rc, text = self.check(cfg)
        environment = (sys.version_info < (3, 11)) + (os.name == "posix" and not chmod_works(self.tmp))
        self.assertEqual(rc, mw.EXIT_FAIL if environment else mw.EXIT_OK, text)
        self.assertEqual(text.count("[chybí]"), environment, text)
        for needle in ("[v pořádku]  Moje odpovídá", "Spárováno a schváleno", "Model testmodel:1b (otisk sha256:aaaaaaaaaaaa…)",
                       "Model odpovídá.", "Čtení dokumentů (OCR): připraveno (formáty pdf, png, gif, webp, tiff, jpeg, heic)",
                       "Přepis řeči: připraveno"):
            self.assertIn(needle, text)
        self.assertNotIn(self.moje.token, text)
        self.assertEqual(self.moje.results, [], "kontrola nesmí vzít úlohu")
        self.assertNotIn("/worker/next", [r[1] for r in self.moje.requests])
        # strojům patří jen /worker/*, kontrola se jinam neptá
        self.assertEqual([r[1] for r in self.moje.requests if not r[1].startswith("/worker/")], [])

    def test_over_other_app_and_restart(self):
        cfg = self.config(server=self.moje.url, llm_url=self.ollama.url)
        self.moje.mode = {"cizi"}
        _rc, text = self.check(cfg, quick=True)
        self.assertIn("odpovídá něco jiného než Moje (HTTP 404)", text)
        self.moje.mode = set()
        self.moje.html_errors = [("/worker/", 502)]
        _rc, text = self.check(cfg, quick=True)
        self.assertIn("neodpovídá", text)
        self.assertNotIn("něco jiného", text)

    def test_over_explains_what_is_missing(self):
        self.set_env(MOJE_TEST_CHYBI="tesseract whisper", MOJE_TEST_JAZYKY="eng osd")
        self.ollama.models = []
        cfg = self.config(server=self.moje.url, llm_url=self.ollama.url, worker={"ocr": "ano", "stt": "ano"})
        rc, text = self.check(cfg, quick=True)
        self.assertEqual(rc, mw.EXIT_FAIL)
        for needle in ("[chybí]      Počítač není spárovaný", "spoj", "Model „testmodel:1b“ na tomto počítači není", "ollama pull testmodel:1b",
                       "chybí program tesseract", "sudo apt install --no-install-recommends tesseract-ocr",
                       "Přepis řeči: chybí program whisper-cli"):
            self.assertIn(needle, text)
        expected = 4 + (sys.version_info < (3, 11))
        self.assertIn(f"Souhrn: {expected} {'věci' if expected < 5 else 'věcí'} je potřeba opravit", text)

    def test_over_not_approved_redirect_and_revoked(self):
        cfg = self.config(server=self.moje.url, llm_url=self.ollama.url)
        mw.save_token(cfg, self.moje.pair_now())
        self.moje.approved = False
        _rc, text = self.check(cfg, quick=True)
        self.assertIn("[pozor]      Spárováno, ale v aplikaci zatím neschváleno.", text)
        self.moje.mode.add("revoke")
        _rc, text = self.check(cfg, quick=True)
        self.assertIn("přístup byl odvolán", text)
        self.assertIsNotNone(mw.load_token(cfg), "kontrola token nemaže")
        self.moje.mode = {"redirect"}
        _rc, text = self.check(cfg, quick=True)
        self.assertIn("přesměrováním", text)
        self.assertIn("Moje má port 8421", text)
        self.assertEqual(self.moje.login_hits, 0)

    def test_over_lan_address_and_finterm_port(self):
        cfg = self.config(server="http://192.168.1.10:8421")
        rc, text = self.check(cfg, quick=True)
        self.assertEqual(rc, mw.EXIT_FAIL)
        self.assertIn("jen přes Tailscale", text)
        cfg = self.config(server="http://127.0.0.1:8420", worker={"llm": "ne"})
        _rc, text = self.check(cfg, quick=True)
        self.assertIn("Port 8420 patří finanční části FinTermu", text)

    def test_status_and_unpair(self):
        cfg = self.config(server=self.moje.url, llm_url=self.ollama.url)
        stored = self.moje.pair_now()
        mw.save_token(cfg, stored)
        self.moje.add("llm", {"messages": [{"role": "user", "content": SECRET}]})
        _w, thread, _o = start_worker(cfg, stored)
        thread.join(30)
        out = []
        self.assertEqual(mw.cmd_status(cfg, out=out.append), mw.EXIT_OK)
        text = "\n".join(out)
        for needle in (f"Spárování: ano, číslo {stored['workerId'][:8]}", "jazykový model: ano, model testmodel:1b@sha256:aaaaaaaaaaaa",
                       "čtení dokumentů (OCR): ne", "Zpracováno: 1 úloh, chyb 0", "Poslední úloha: llm, hotovo"):
            self.assertIn(needle, text)
        self.assert_no_secret(text)
        self.assertNotIn(stored["token"], text)
        out = []
        self.assertEqual(mw.cmd_unpair(cfg, out=out.append), mw.EXIT_OK)
        self.assertIsNone(mw.load_token(cfg))
        self.assertIn("Odvolat", "\n".join(out))
        out = []
        mw.cmd_unpair(cfg, out=out.append)
        self.assertIn("není spárovaný", out[0])


if __name__ == "__main__":
    unittest.main()
