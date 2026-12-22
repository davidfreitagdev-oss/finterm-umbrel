"""Čisté funkce workeru: rozpoznání souborů, rozměry, EXIF, kvalita textové vrstvy, adresy, nastavení, limity."""
import json
import os
import re
import struct
import unittest

from pomucky import Case, heic, jpeg, mw, png


class FileTypes(unittest.TestCase):
    def test_sniff_by_content_not_name(self):
        cases = {
            b"%PDF-1.7\n": "pdf", b"\0\0junk%PDF-1.4": "pdf", b"\x89PNG\r\n\x1a\n": "png", b"\xff\xd8\xff\xe0": "jpeg",
            b"GIF89a": "gif", b"RIFF\0\0\0\0WEBPVP8 ": "webp", b"RIFF\0\0\0\0WAVEfmt ": "wav", b"\0\0\0\x18ftypheic": "heic",
            b"\0\0\0\x18ftypavif": "avif", b"\0\0\0\x18ftypM4A ": "mp4", b"II*\0": "tiff", b"MM\0*": "tiff", b"OggS": "ogg",
            b"fLaC": "flac", b"#!AMR\n": "amr", b"\x1a\x45\xdf\xa3": "matroska", b"\xff\xf1\x50": "aac", b"ID3\x04": "mp3",
            b"\xff\xfb\x90": "mp3", b"<html>": None, b"": None, b"MZ\x90\0": None,
        }
        for data, kind in cases.items():
            self.assertEqual(mw.sniff(data), kind, data)

    def test_image_sizes_from_header(self):
        self.assertEqual(mw.image_size(png(30, 20)), (30, 20))
        self.assertEqual(mw.image_size(png(100000, 100000)), (100000, 100000))
        self.assertEqual(mw.image_size(b"GIF89a" + struct.pack("<HH", 640, 480) + b"\0" * 10), (640, 480))
        self.assertEqual(mw.image_size(jpeg(64, 32, 6)), (64, 32))
        vp8x = b"RIFF" + struct.pack("<I", 30) + b"WEBPVP8X" + struct.pack("<I", 10) + b"\0" * 4 + (1919).to_bytes(3, "little") + (1079).to_bytes(3, "little")
        self.assertEqual(mw.image_size(vp8x), (1920, 1080))
        vp8 = b"RIFF" + struct.pack("<I", 30) + b"WEBPVP8 " + struct.pack("<I", 10) + b"\0\0\0\x9d\x01\x2a" + struct.pack("<HH", 800, 600)
        self.assertEqual(mw.image_size(vp8), (800, 600))
        bits = (399 & 0x3FFF) | ((299 & 0x3FFF) << 14)
        vp8l = b"RIFF" + struct.pack("<I", 30) + b"WEBPVP8L" + struct.pack("<I", 10) + b"\x2f" + bits.to_bytes(4, "little") + b"\0" * 5
        self.assertEqual(mw.image_size(vp8l), (400, 300))
        tiff = b"II*\0" + struct.pack("<I", 8) + struct.pack("<H", 2) + struct.pack("<HHIH2x", 256, 3, 1, 1200) + struct.pack("<HHII", 257, 4, 1, 900) + b"\0" * 4
        self.assertEqual(mw.image_size(tiff), (1200, 900))
        self.assertEqual(mw.image_size(heic(4032, 3024)), (4032, 3024))

    def test_unknown_or_broken_sizes_are_none(self):
        for bad in (b"", b"\xff\xd8\xff", b"\xff\xd8\xff\xe1\x00\x02", b"\x89PNG\r\n\x1a\n", b"II*\0\xff\xff\xff\xff", b"RIFF\0\0\0\0WEBPVP8Q",
                    b"\0\0\0\x18ftypheic", b"%PDF-1.4"):
            self.assertIsNone(mw.image_size(bad), bad)

    def test_exif_orientation_all_values_both_endians(self):
        for endian in ("II", "MM"):
            for value in range(1, 9):
                self.assertEqual(mw.exif_orientation(jpeg(10, 10, value, endian)), value)
        self.assertEqual(mw.exif_orientation(jpeg(10, 10)), 1)
        self.assertEqual(mw.exif_orientation(jpeg(10, 10, 9)), 1)
        broken = b"\xff\xd8\xff\xe1\x00\x0eExif\0\0II*\0\xff\xff\xff\xff"
        self.assertEqual(mw.exif_orientation(broken), 1)

    def test_flip_tables(self):
        self.assertEqual(set(mw.PAMFLIP), set(range(2, 9)))
        self.assertEqual(mw.PAMFLIP[6], ["-rotate270"])
        self.assertEqual(mw.OSD_FLIP[90], ["-rotate270"])

    def test_dpi_for_page(self):
        self.assertEqual(mw.dpi_for_page(595.28, 841.89), 300)
        self.assertEqual(mw.dpi_for_page(2384, 3370), 160)
        self.assertIsNone(mw.dpi_for_page(14400, 14400))
        self.assertIsNone(mw.dpi_for_page(0, 100))
        self.assertIsNone(mw.dpi_for_page(float("nan"), 100))


class TextLayer(unittest.TestCase):
    VECTORS = [
        ("ok", "Dobrý den, zasíláme vám fakturu č. 2026-0107 za servisní prohlídku vozidla. Částka 4 840,00 Kč je splatná 14. 2. 2026."),
        ("ok", "Laboratorní výsledky: Hemoglobin 148 g/l (135-175), Leukocyty 6,2 10^9/l (4,0-10,0), Kreatinin 88 umol/l, CRP < 1 mg/l"),
        ("ok", "Sehr geehrte Damen und Herren, anbei erhalten Sie die Rechnung über 128,40 EUR. Mit freundlichen Grüßen"),
        ("ok", "Vlk zmrzl, prst skrz krk. Čtvrť Smrk, smrt, trn, krb, vrh, srst, hrst, plst, blb, vln, chrt, drn."),
        ("zadna", "Strana 1 / 2"),
        ("zadna", ""),
        ("spatna", "Dobrý den, pøíklad špatné diakritiky: pøíloha, dìkujeme, èástka, dùm, kùò, žádost o vyøízení, úèet."),
        ("spatna", "  " * 5 + "Faktura za sluzby v lednu dva tisice dvacet sest, castka je splatna"),
        ("spatna", "F a k t u r a  z a  s l u ž b y  v  l e d n u  2 0 2 6  c e l k e m  4 8 4 0  K č  s p l a t n o s t"),
        ("spatna", ")DNWXUD ]D VOXžE\\ Y OHGQX SĜt]QLYČ GČNXMHPH ]D YþDVQRX SODWEX WČãtPH VH QD GDOãt VSROXSUiFL VSROHþQRVW"),
        ("spatna", "Dobrýdenzasílámevámfakturuzaservisníprohlídkuvozidlakteráprobědlavlednutohotoroku Částkajesplatnádočtrnáctidnůodjejíhodoručenínaúčet"),
    ]

    def test_vectors(self):
        for expected, text in self.VECTORS:
            self.assertEqual(mw.text_layer_quality(text)[0], expected, text[:40])

    def test_parse_tsv_lines_paragraphs_and_confidence(self):
        rows = ["level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
                "1\t1\t0\t0\t0\t0\t0\t0\t10\t10\t-1\t",
                "5\t1\t1\t1\t1\t1\t0\t0\t1\t1\t90\tFaktura",
                "5\t1\t1\t1\t1\t2\t0\t0\t1\t1\t80\tč.",
                "5\t1\t1\t1\t2\t1\t0\t0\t1\t1\t70\t2026",
                "5\t1\t2\t1\t1\t1\t0\t0\t1\t1\t60\tKonec",
                "5\t2\t1\t1\t1\t1\t0\t0\t1\t1\t-1\tDruhá",
                "5\t1\t2\t1\t1\t2\t0\t0\t1\t1\tx\tvadné",
                "5\t1\t2\t1\t1\t3\t0\t0\t1\t1\t50\t   "]
        found = mw.parse_tsv("\n".join(rows).encode())
        self.assertEqual(found[1], ("Faktura č.\n2026\n\nKonec", 0.75, 4))
        self.assertEqual(found[2], ("Druhá", None, 1))
        text, conf, words = mw.merge_pages(found)
        self.assertEqual(words, 5)
        self.assertEqual(conf, 0.75)
        self.assertTrue(text.endswith("Druhá"))

    def test_parse_pdfinfo(self):
        text = "Producer: x\nPages:          3\nPage    1 size: 595.276 x 841.89 pts (A4)\nPage    2 size: 14400 x 14400 pts\nEncrypted: no\n"
        self.assertEqual(mw.parse_pdfinfo(text), (3, {1: (595.276, 841.89), 2: (14400.0, 14400.0)}))
        self.assertEqual(mw.parse_pdfinfo("nic"), (None, {}))

    def test_clean_page_text(self):
        self.assertEqual(mw.clean_page_text("a\x00b\fc\x1bd\n\n"), "a b\nc d")

    def test_sample_pdf_has_valid_xref(self):
        pdf = mw.sample_pdf("Moje 4711")
        self.assertEqual(mw.sniff(pdf), "pdf")
        start = int(re.search(rb"startxref\n(\d+)", pdf).group(1))
        self.assertTrue(pdf[start:].startswith(b"xref\n0 6\n"))
        offsets = [int(m.group(1)) for m in re.finditer(rb"(\d{10}) 00000 n \n", pdf)]
        self.assertEqual(len(offsets), 5)
        for number, offset in enumerate(offsets, 1):
            self.assertTrue(pdf[offset:].startswith(b"%d 0 obj" % number))
        self.assertTrue(pdf.endswith(b"%%EOF\n"))
        length = int(re.search(rb"/Length (\d+)", pdf).group(1))
        stream = pdf.split(b"stream\n", 1)[1].split(b"\nendstream", 1)[0]
        self.assertEqual(len(stream), length)

    def test_silence_wav(self):
        wav = mw.silence_wav(1.0)
        self.assertEqual(mw.sniff(wav), "wav")
        self.assertEqual(len(wav), 44 + 32000)


class Results(unittest.TestCase):
    def test_fit_result_cuts_pages_and_size(self):
        pages = [{"n": i, "text": "ř" * 250_000, "source": "ocr", "conf": None} for i in range(1, 13)]
        fitted = mw.fit_result("ocr", {"pages": pages, "truncated": False})
        self.assertTrue(fitted["truncated"])
        self.assertTrue(all(len(p["text"]) == mw.MAX_PAGE_CHARS for p in fitted["pages"]))
        self.assertLessEqual(mw.json_size(fitted), mw.MAX_RESULT_BYTES)
        self.assertLess(len(fitted["pages"]), 12)
        many = mw.fit_result("ocr", {"pages": [{"n": i, "text": "", "source": "ocr", "conf": None} for i in range(1, 1500)], "truncated": False})
        self.assertEqual(len(many["pages"]), 1000)
        self.assertTrue(many["truncated"])
        with self.assertRaises(mw.JobError) as e:
            mw.fit_result("llm", {"text": "x" * (5 << 20)})
        self.assertEqual(e.exception.code, "TOO_LARGE")

    def test_page_length_is_measured_like_the_server(self):
        """Server (JavaScript) měří délku strany v jednotkách UTF-16: 𝑥 nebo emoji jsou dvě."""
        astral = "𝑥" * 103_500 + "a" * 3
        self.assertEqual(mw.utf16_len(astral), 207_003)
        text, cut = mw.fit_text(astral)
        self.assertTrue(cut)
        self.assertLessEqual(mw.utf16_len(text), mw.MAX_PAGE_CHARS)
        self.assertEqual(text, "𝑥" * 100_000)
        odd = "a" + "😀" * 100_000
        text, cut = mw.fit_text(odd)
        self.assertTrue(cut)
        self.assertEqual(text, "a" + "😀" * 99_999, "dvojice náhradních znaků se nesmí rozdělit")
        text.encode("utf-8")
        self.assertEqual(mw.fit_text("ř" * mw.MAX_PAGE_CHARS), ("ř" * mw.MAX_PAGE_CHARS, False))
        fitted = mw.fit_result("ocr", {"pages": [{"n": 1, "text": astral, "source": "text", "conf": None}], "truncated": False})
        self.assertTrue(fitted["truncated"])
        self.assertLessEqual(mw.utf16_len(fitted["pages"][0]["text"]), mw.MAX_PAGE_CHARS)

    def test_clean_tool_result_rejects_garbage(self):
        good = mw.clean_tool_result("ocr", {"pages": [{"n": 1, "text": "a", "source": "text", "conf": None, "navic": 1}], "truncated": False, "x": 2})
        self.assertEqual(good, {"pages": [{"n": 1, "text": "a", "source": "text", "conf": None}], "truncated": False})
        for bad in ({"pages": "x", "truncated": False}, {"pages": [{"n": 0, "text": "", "source": "ocr"}], "truncated": False},
                    {"pages": [{"n": 1, "text": 3, "source": "ocr"}], "truncated": False}, {"pages": [{"n": 1, "text": "", "source": "vrstva"}], "truncated": False},
                    {"pages": [], "truncated": "ne"}):
            with self.assertRaises(mw.JobError):
                mw.clean_tool_result("ocr", bad)
        with self.assertRaises(mw.JobError):
            mw.clean_tool_result("stt", {"text": None})
        # Osamocený náhradní znak z JSON by později shodil odeslání výsledku v UTF-8.
        with self.assertRaises(mw.JobError):
            mw.clean_tool_result("stt", mw.load_json(b'{"text": "a\\ud800b"}'))
        with self.assertRaises(mw.JobError):
            mw.clean_tool_result("ocr", {"pages": [{"n": 1, "text": "\udc00", "source": "ocr"}], "truncated": False})

    def test_job_error_classes(self):
        self.assertTrue(mw.JobError("ENV_LLM_DOWN").env)
        self.assertFalse(mw.JobError("TIMEOUT").env)
        self.assertEqual(mw.JobError("špatný kód; rm").code, "TOOL_CRASH")
        self.assertEqual(mw.JobError(None).code, "TOOL_CRASH")
        for code, message in mw.MESSAGES.items():
            self.assertRegex(code, r"^[A-Z][A-Z0-9_]{0,39}$")
            self.assertLessEqual(len(message), 300)

    def test_log_strips_control_characters(self):
        import io
        import sys
        buf, old = io.StringIO(), sys.stderr
        sys.stderr = buf
        try:
            mw.log("řádek\x1b[31m\nfalešný řádek")
        finally:
            sys.stderr = old
        self.assertEqual(buf.getvalue().count("\n"), 1)
        self.assertNotIn("\x1b", buf.getvalue())


class Addresses(unittest.TestCase):
    def test_server_url_policy(self):
        self.assertEqual(mw.check_server_url("http://100.101.102.103:8421"), "http://100.101.102.103:8421")
        self.assertEqual(mw.check_server_url("http://100.101.102.103:8421/"), "http://100.101.102.103:8421")
        self.assertEqual(mw.check_server_url("http://umbrel.tail0000.ts.net:8421"), "http://umbrel.tail0000.ts.net:8421")
        self.assertEqual(mw.check_server_url("https://moje.example:443"), "https://moje.example:443")
        self.assertEqual(mw.check_server_url("http://127.0.0.1:8421"), "http://127.0.0.1:8421")
        self.assertEqual(mw.check_server_url("http://[::1]:8421"), "http://[::1]:8421")
        for bad in ("", "http://192.168.1.10:8421", "http://100.128.0.1:8421", "http://umbrel.local:8421", "ftp://100.64.0.1",
                    "http://100.64.0.1:8421/worker", "http://uzivatel:heslo@100.64.0.1:8421", "http://100.64.0.1:8421?x=1",
                    "http://100.64.0.1:99999", "100.64.0.1:8421"):
            with self.assertRaises(mw.ConfigError, msg=bad):
                mw.check_server_url(bad)

    def test_llm_url_must_be_local(self):
        self.assertEqual(mw.check_llm_url("http://127.0.0.1:11434", False), "http://127.0.0.1:11434")
        self.assertEqual(mw.check_llm_url("http://localhost:9931", False), "http://localhost:9931")
        with self.assertRaises(mw.ConfigError):
            mw.check_llm_url("http://192.168.1.20:11434", False)
        self.assertEqual(mw.check_llm_url("http://ollama:11434", True), "http://ollama:11434")

    def test_digest_and_cloud_names(self):
        self.assertEqual(mw.normalize_digest("sha256:" + "A" * 64), "a" * 64)
        self.assertEqual(mw.normalize_digest("abc"), "")
        for name in ("gpt-oss:120b-cloud", "qwen3:cloud", "model-cloud:latest", "x:1b-CLOUD"):
            self.assertTrue(mw.is_cloud_name(name), name)
        self.assertFalse(mw.is_cloud_name("gemma4:26b-a4b-it-q4_K_M"))


class Inputs(Case):
    def test_prepare_llm_defaults_and_optional_fields(self):
        cfg = self.config(llm={"kontext": "8192", "max_kontext": "16384", "max_vystup": "2000"})
        job = mw.prepare_llm({"messages": [{"role": "user", "content": "x"}]}, cfg)
        self.assertEqual((job["context"], job["max_tokens"], job["temperature"], job["seed"], job["think"], job["schema"]), (8192, 1024, 0, None, False, None))
        job = mw.prepare_llm({"messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u", "navic": 1}],
                              "schema": {"type": "object"}, "maxTokens": 5000, "temperature": 0.6, "context": 65536, "seed": 7, "think": True}, cfg)
        self.assertEqual((job["context"], job["max_tokens"], job["seed"], job["think"]), (16384, 2000, 7, True))
        self.assertEqual(job["messages"][1], {"role": "user", "content": "u"})

    def test_prepare_llm_rejects_bad_input(self):
        cfg = self.config()
        user = {"role": "user", "content": "x"}
        for bad in ({}, {"messages": []}, {"messages": "x"}, {"messages": [{"role": "tool", "content": "x"}]}, {"messages": [{"role": "user", "content": 1}]},
                    {"messages": [user], "maxTokens": 0}, {"messages": [user], "maxTokens": True}, {"messages": [user], "temperature": 3},
                    {"messages": [user], "context": 100}, {"messages": [user], "seed": "1"}, {"messages": [user], "think": "ano"},
                    {"messages": [user], "think": 1}, {"messages": [user], "schema": "xml"},
                    {"messages": [{"role": "user", "content": "x", "images": ["https://priklad.invalid/a.png"]}]},
                    {"messages": [{"role": "user", "content": "x", "images": ["iVBORw0KGgo="]}]},
                    {"messages": [{"role": "user", "content": "x", "images": []}]}):
            with self.assertRaises(mw.JobError, msg=json.dumps(bad)[:80]) as e:
                mw.prepare_llm(bad, cfg)
            self.assertEqual(e.exception.code, "INPUT")

    def test_images_are_refused_not_passed_to_the_model(self):
        # SPEC 8.1 obrázky nezná. Ollama by je dekódovala mimo izolovanou roli nástrojů a se sítí.
        cfg = self.config()
        pdf = "JVBERi0xLjcKJeLjz9MK"
        with self.assertRaises(mw.JobError) as e:
            mw.prepare_llm({"messages": [{"role": "user", "content": "x", "images": [pdf]}]}, cfg)
        self.assertEqual(e.exception.code, "INPUT")


class ConfigFile(Case):
    def write(self, text):
        path = os.path.join(self.tmp, "x.conf")
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return path

    def test_errors_are_czech_and_specific(self):
        cases = {
            "adresa = x\n": "musí začínat sekcí",
            "[server]\nadresa = a\nadresa = b\n": "dvakrát",
            "[llm]\nkontext = mnoho\n": "celé číslo",
            "[llm]\nkontext = 10\n": "od 256",
            "[worker]\nocr = možná\n": "„ano“",
            "[llm]\ntyp = chatgpt\n": "ollama, llamacpp, nebo vllm",
            "[ocr]\njazyky = ces;rm\n": "jazyky",
            "[programy]\ntesseract = ../tesseract\n": "[programy] tesseract",
            "[worker]\nnastroje = relativni.sock\n": "cesta k socketu",
            "[llm]\ndigest = sha256:123\n": "digest",
            "[llm]\ntyp = llamacpp\ndigest = sha256:" + "b" * 64 + "\n": "jen u Ollamy",
            "[llm]\ntyp = vllm\ndigest = sha256:" + "b" * 64 + "\n": "jen u Ollamy",
            "[limity]\nlimit_ulohy_s = 7200\n": "od 5 do 3600",
            "[stt]\nvlakna = 64\n": "od 1 do 48",
        }
        for text, needle in cases.items():
            with self.assertRaises(mw.ConfigError, msg=text) as e:
                mw.Config(self.write(text)).validate()
            self.assertIn(needle, str(e.exception))
        with self.assertRaises(mw.ConfigError) as e:
            mw.Config(os.path.join(self.tmp, "neni.conf"))
        self.assertIn("neexistuje", str(e.exception))

    def test_number_limits_fit_inside_the_tool_unit(self):
        """Úloha, kterou nastavení dovolí, nesmí narazit na tvrdé limity jednotky (systemd by ji ukončil jako pád)."""
        unit = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "systemd", "moje-worker-nastroje@.service")
        with open(unit, encoding="utf-8") as f:
            text = f.read()
        runtime = int(re.search(r"^RuntimeMaxSec=(\d+)$", text, re.M).group(1))
        tasks = int(re.search(r"^TasksMax=(\d+)$", text, re.M).group(1))
        self.assertLessEqual(mw.NUMBERS[("limity", "limit_ulohy_s")][1] + 60, runtime)
        self.assertLessEqual(mw.NUMBERS[("stt", "vlakna")][1] + 8, tasks)
        self.assertLessEqual(mw.NUMBERS[("llm", "vlakna")][1], 512)

    def test_unknown_keys_are_warnings_and_comments_work(self):
        cfg = mw.Config(self.write("[server]\nadresa = http://100.64.0.1:8421  # Umbrel\nbarva = modrá\n[jine]\nx = 1\n")).validate()
        self.assertEqual(cfg.server_url(), "http://100.64.0.1:8421")
        self.assertEqual(len(cfg.warnings), 2)


if __name__ == "__main__":
    unittest.main()
