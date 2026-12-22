"""Síťová role proti falešnému serveru Moje, Ollamě a llama-serveru: párování, úlohy, chyby, zrušení, odvolání."""
import base64
import hashlib
import json
import os
import stat
import threading
import time
import unittest

from pomucky import POSIX, SECRET, Case, chmod_works, fake_pdf, heic, mw, png, run_command, start_worker
from servery import LlamaServer, Moje, Ollama, ollama_answer, openai_answer

SCHEMA = {"type": "object", "properties": {"shrnuti": {"type": "string"}}, "required": ["shrnuti"]}
MESSAGES = [{"role": "system", "content": "Jsi pomocník."}, {"role": "user", "content": SECRET}]


class Protocol(Case):
    def setUp(self):
        super().setUp()
        self.moje = Moje()
        self.ollama = Ollama()
        self.addCleanup(self.moje.stop)
        self.addCleanup(self.ollama.stop)

    def cfg(self, **overrides):
        return self.config(server=self.moje.url, llm_url=self.ollama.url, **overrides)

    def paired(self, **overrides):
        cfg = self.cfg(**overrides)
        stored = self.moje.pair_now()
        mw.save_token(cfg, stored)
        return cfg, stored

    def run_job(self, kind, inp, cfg=None, stored=None, data=None, limits=None, lease=120, wait=30):
        if cfg is None:
            cfg, stored = self.paired()
        self.moje.add(kind, inp, limits=limits, data=data, lease=lease)
        worker, thread, outcome = start_worker(cfg, stored)
        thread.join(wait)
        self.assertFalse(thread.is_alive(), "worker měl úlohu dokončit")
        if "error" in outcome:
            raise outcome["error"]
        return worker

    def last_result(self):
        self.assertTrue(self.moje.results, "výsledek nepřišel")
        return self.moje.results[-1]

    def disconnects(self, server, limit=3.0):
        """Počet spojení, která worker modelu zavřel. Server odchod pozná až při dalším hlídání (po 50 ms) nebo zápisu,
        tedy klidně až po skončení úlohy; proto se chvíli čeká. Worker, který spojení nechá viset, i tak neprojde."""
        deadline = time.monotonic() + limit
        while not server.disconnected and time.monotonic() < deadline:
            time.sleep(0.02)
        return server.disconnected


class Pairing(Protocol):
    def test_pair_saves_private_token_and_reports_caps(self):
        cfg = self.cfg()
        out = []
        rc = run_command(mw.cmd_pair, cfg, "abcd efgh", out=out.append)
        self.assertEqual(rc, mw.EXIT_OK, out)
        body = self.moje.pair_bodies[0]
        self.assertEqual((body["code"], body["name"], body["version"]), ("ABCD-EFGH", "Testovací počítač", mw.VERSION))
        self.assertEqual(body["caps"], {"ocr": False, "llm": True, "stt": False})
        stored = mw.load_token(cfg)
        self.assertEqual((stored["server"], stored["workerId"], stored["token"]), (self.moje.url, self.moje.worker_id, self.moje.token))
        if POSIX and chmod_works(self.tmp):
            self.assertEqual(stat.S_IMODE(os.stat(mw.token_path(cfg)).st_mode), 0o600)
        self.assertIn("Schválit", "\n".join(out))
        self.assertNotIn(self.moje.token, "\n".join(out) + self.all_logs())
        self.assertEqual(run_command(mw.cmd_pair, cfg, "ABCD-EFGH", out=out.append), mw.EXIT_FAIL, "podruhé jen s --znovu")

    def test_wrong_and_malformed_codes(self):
        cfg = self.cfg()
        out = []
        self.assertEqual(run_command(mw.cmd_pair, cfg, "ABCD-EFGJ", out=out.append), mw.EXIT_FAIL)
        self.assertIn("Kód neplatí", out[-1])
        for bad in ("ABCD-EFG0", "ABCD-EFGO", "ABCD-EFG1", "ABCDEFG", "", "ABCD-EFGH-X"):
            self.assertEqual(run_command(mw.cmd_pair, cfg, bad, out=out.append), mw.EXIT_FAIL)
            self.assertIn("8 písmen", out[-1])
        self.assertEqual(len(self.moje.pair_bodies), 1, "špatně zapsaný kód se na server neposílá")
        self.assertIsNone(mw.load_token(cfg))

    def test_redirect_is_explained_and_never_followed(self):
        self.moje.mode.add("redirect")
        cfg = self.cfg()
        with self.assertRaises(mw.ConfigError) as e:
            run_command(mw.cmd_pair, cfg, "ABCD-EFGH", out=lambda _t: None)
        self.assertIn("přesměrováním", str(e.exception))
        self.assertIn("8421", str(e.exception))
        mw.save_token(cfg, self.moje.pair_now())
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_CONFIG)
        self.assertIn("přesměrováním", self.log.getvalue())
        self.assertEqual(self.moje.login_hits, 0, "přesměrování se nesmí následovat")
        self.assertIsNotNone(mw.load_token(cfg), "302 není odvolání, token zůstává")

    def test_login_page_and_wrong_host(self):
        cfg, _stored = self.paired()
        self.moje.mode.add("html")
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_CONFIG)
        self.assertIn("webová stránka", self.log.getvalue())
        self.moje.mode = {"host"}
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_CONFIG)
        self.assertIn("421", self.log.getvalue())

    def test_token_is_bound_to_its_server(self):
        cfg, stored = self.paired()
        stored["server"] = "http://100.101.102.103:8421"
        mw.save_token(cfg, stored)
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_CONFIG)
        self.assertIn("jinam", self.log.getvalue())
        self.assertEqual(self.moje.requests, [])

    def test_not_paired(self):
        self.assertEqual(run_command(mw.cmd_run, self.cfg(), True), mw.EXIT_CONFIG)
        self.assertIn("spoj", self.log.getvalue())


class Messages(Protocol):
    def test_messages_fit_one_app_and_a_port_without_umbrel_login(self):
        # Moje je část FinTermu a port 8421 není za přihlášením do Umbrelu: není co povolovat ani co aktualizovat zvlášť.
        base = "http://100.101.102.103:8420"
        texts = [mw.redirect_message(base), mw.html_message(base), mw.not_moje_message(base), mw.HOST_MESSAGE]
        for text in texts:
            self.assertNotRegex(text, r"[Aa]plikac\w* Moje|výjimk")
        for text in texts[:3]:
            self.assertIn(base, text)
            self.assertIn("8421", text)
        self.assertIn("aplikaci FinTerm", texts[2])


class Revocation(Protocol):
    def test_401_on_next_wipes_token(self):
        cfg, _stored = self.paired()
        self.moje.mode.add("revoke")
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_REVOKED)
        self.assertIsNone(mw.load_token(cfg))
        self.assertIn("odvolán", self.log.getvalue())

    def test_401_during_job_wipes_token_without_result(self):
        cfg, _stored = self.paired()
        self.moje.revoke_on_beat = True
        self.ollama.delay = 10
        self.moje.add("llm", {"messages": MESSAGES}, lease=2)
        started = time.monotonic()
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_REVOKED)
        self.assertLess(time.monotonic() - started, 8)
        self.assertIsNone(mw.load_token(cfg))
        self.assertEqual(self.moje.results, [])

    def test_wipe_only_the_refused_token(self):
        cfg, stored = self.paired()
        self.assertFalse(mw.wipe_token(cfg, "f" * 64))
        self.assertIsNotNone(mw.load_token(cfg))
        self.assertTrue(mw.wipe_token(cfg, stored["token"]))


class Approval(Protocol):
    def test_waits_for_approval_then_works(self):
        cfg, stored = self.paired()
        self.moje.approved = False
        worker, thread, _outcome = start_worker(cfg, stored)
        time.sleep(1.0)
        self.assertIn("čekám na schválení", self.log.getvalue())
        self.moje.approved = True
        self.moje.add("llm", {"messages": MESSAGES})
        thread.join(20)
        self.assertFalse(thread.is_alive())
        self.assertTrue(self.last_result()["ok"])
        self.assertIn("schválené", self.log.getvalue())


class LlmJobs(Protocol):
    def test_llm_job_maps_to_ollama_exactly(self):
        inp = {"messages": MESSAGES, "schema": SCHEMA, "maxTokens": 300, "temperature": 0.2, "context": 4096, "seed": 7, "think": False}
        self.run_job("llm", inp, limits={"maxS": 60})
        chat = self.ollama.chats[0]
        self.assertEqual(chat["messages"], MESSAGES)
        self.assertEqual(chat["format"], SCHEMA)
        self.assertIs(chat["truncate"], False)
        self.assertIs(chat["shift"], False)
        self.assertIs(chat["think"], False)
        self.assertIs(chat["stream"], False)
        self.assertEqual(chat["options"], {"num_ctx": 4096, "num_predict": 300, "temperature": 0.2, "seed": 7})
        self.assertEqual(chat["keep_alive"], "10m")
        result = self.last_result()
        self.assertTrue(result["ok"])
        self.assertEqual(result["result"], {"text": '{"ok":true}', "model": "testmodel:1b@sha256:" + "a" * 12, "promptTokens": 12, "outTokens": 5, "truncated": False})
        self.assertIsInstance(result["stats"]["ms"], int)
        nxt = self.moje.next_bodies[0]
        self.assertEqual(nxt["caps"], {"ocr": False, "llm": True, "stt": False})
        self.assertEqual(nxt["models"], [{"name": "testmodel:1b", "digest": "sha256:" + "a" * 64}])
        self.assertEqual(len(self.ollama.probes), 1, "samotest bez dat při startu")

    def test_defaults_and_thinking(self):
        self.run_job("llm", {"messages": MESSAGES, "think": True})
        chat = self.ollama.chats[0]
        self.assertEqual(chat["options"], {"num_ctx": 8192, "num_predict": 1024, "temperature": 0})
        self.assertIs(chat["think"], True)
        self.assertNotIn("format", chat)

    def test_done_reason(self):
        self.ollama.reply = lambda body: (200, ollama_answer('{"shrnuti": "use', "length"))
        self.run_job("llm", {"messages": MESSAGES})
        self.assertIs(self.last_result()["result"]["truncated"], True)
        for bad in (ollama_answer(reason="load"), {**ollama_answer(), "done_reason": None}, {"message": {"content": 5}, "done": True, "done_reason": "stop"},
                    b'{"message": {"content": "x"', b"<html>", {**ollama_answer(), "done": False}):
            self.ollama.reply = lambda body, b=bad: (200, b)
            self.run_job("llm", {"messages": MESSAGES})
            self.assertEqual(self.last_result()["error"]["code"], "LLM_REPLY", bad)

    def test_context_and_request_errors(self):
        self.ollama.reply = lambda body: (400, {"error": "the prompt is longer than the context length"})
        self.run_job("llm", {"messages": MESSAGES})
        self.assertEqual(self.last_result()["error"]["code"], "CONTEXT")
        self.ollama.reply = lambda body: (400, {"error": "invalid format schema"})
        self.run_job("llm", {"messages": MESSAGES})
        self.assertEqual(self.last_result()["error"]["code"], "LLM_REQUEST")
        self.run_job("llm", {"messages": [{"role": "nikdo", "content": "x"}]})
        self.assertEqual(self.last_result()["error"], {"code": "INPUT", "message": mw.MESSAGES["INPUT"]})

    def test_server_error_classified_by_probe(self):
        self.ollama.reply = lambda body: (500, {"error": "token repeat limit reached"})
        self.run_job("llm", {"messages": MESSAGES})
        self.assertEqual(self.last_result()["error"]["code"], "LLM_FAILED", "model žije, vadí úloha: pokus se počítá")
        self.ollama.probe_reply = lambda body: (500, {"error": "runner crashed"})
        cfg, stored = self.paired()
        self.moje.add("llm", {"messages": MESSAGES})
        worker = mw.Worker(cfg, stored)
        worker.caps["llm"] = True
        worker.llm.check()
        worker.process(self.moje_next_job())
        self.assertEqual(self.last_result()["error"]["code"], "ENV_LLM_HTTP")
        self.assertFalse(worker.caps["llm"], "po chybě prostředí se schopnost neohlašuje")

    def moje_next_job(self):
        status, _h, data = mw.http_request(self.moje.url, "POST", "/worker/next", {"caps": {"llm": True}}, self.moje.token)
        self.assertEqual(status, 200)
        return json.loads(data)

    def test_ollama_down_is_reported_honestly(self):
        dead = self.ollama.url
        self.ollama.stop()
        cfg, stored = self.paired()
        cfg = self.config(server=self.moje.url, llm_url=dead)
        self.moje.add("llm", {"messages": MESSAGES})
        worker, thread, _o = start_worker(cfg, stored)
        thread.join(20)
        self.assertEqual(self.moje.next_bodies[0]["caps"]["llm"], False)
        self.assertEqual(self.moje.next_bodies[0]["models"], [])
        self.assertEqual(self.last_result()["error"]["code"], "ENV_DISABLED")
        self.assertEqual(worker.problems["llm"], "ENV_LLM_DOWN")

    def test_cloud_models_are_refused(self):
        self.ollama.models[0]["remote_host"] = "https://ollama.invalid"
        cfg, stored = self.paired()
        worker = mw.Worker(cfg, stored)
        worker.selftest(["llm"])
        self.assertFalse(worker.caps["llm"])
        self.assertEqual(worker.problems["llm"], "ENV_MODEL_CLOUD")
        self.assertEqual(self.ollama.probes, [], "do cloudového modelu nejde ani zkouška")
        self.ollama.models = [{"name": "gpt-oss:120b-cloud", "model": "gpt-oss:120b-cloud", "digest": "b" * 64}]
        cfg = self.cfg(llm={"model": "gpt-oss:120b-cloud"})
        worker = mw.Worker(cfg, stored)
        worker.selftest(["llm"])
        self.assertEqual(worker.problems["llm"], "ENV_MODEL_CLOUD")

    def test_digest_pin_and_change(self):
        cfg, stored = self.paired(llm={"digest": "sha256:" + "c" * 64})
        worker = mw.Worker(cfg, stored)
        worker.selftest(["llm"])
        self.assertEqual(worker.problems["llm"], "ENV_MODEL_CHANGED")
        cfg, stored = self.paired()
        worker = mw.Worker(cfg, stored)
        worker.selftest(["llm"])
        self.assertTrue(worker.caps["llm"])
        self.ollama.models[0]["digest"] = "d" * 64
        self.moje.add("llm", {"messages": MESSAGES})
        worker.process(self.moje_next_job())
        self.assertEqual(self.last_result()["error"]["code"], "ENV_MODEL_CHANGED")
        self.assertEqual(self.ollama.chats, [], "jiný model se nepoužije")
        worker.selftest(["llm"])
        self.assertTrue(worker.caps["llm"], "bez zámku v nastavení se nový otisk přijme až po nové zkoušce")
        self.assertIn("nový otisk", self.log.getvalue())

    def test_timeout_is_counted(self):
        self.ollama.delay = 8
        started = time.monotonic()
        self.run_job("llm", {"messages": MESSAGES}, limits={"maxS": 1})
        self.assertEqual(self.last_result()["error"]["code"], "TIMEOUT")
        self.assertLess(time.monotonic() - started, 8)

    def test_cancelled_lease_stops_model_and_sends_nothing(self):
        self.ollama.delay = 15
        self.moje.cancel_on_beat = 1
        started = time.monotonic()
        self.run_job("llm", {"messages": MESSAGES}, lease=2)
        self.assertLess(time.monotonic() - started, 6)
        self.assertEqual(self.moje.results, [])
        self.assertEqual(self.disconnects(self.ollama), 1, "spojení s modelem se musí zavřít, aby Ollama přestala počítat")
        self.assertIn("zrušena", self.log.getvalue())

    def test_stop_returns_job_as_environment_error(self):
        self.ollama.delay = 15
        cfg, stored = self.paired()
        self.moje.add("llm", {"messages": MESSAGES})
        worker, thread, _o = start_worker(cfg, stored)
        while not self.ollama.chats:
            time.sleep(0.05)
        worker.stop()
        thread.join(10)
        self.assertFalse(thread.is_alive())
        self.assertEqual(self.last_result()["error"]["code"], "ENV_STOP")

    def test_result_retry_and_expired_lease(self):
        self.moje.result_statuses = [503, 500]
        self.run_job("llm", {"messages": MESSAGES})
        self.assertEqual(len(self.moje.results), 3)
        self.assertEqual(len(self.moje.done), 1)
        self.assertIn("přijat", self.log.getvalue())
        self.moje.result_statuses = [409]
        self.run_job("llm", {"messages": MESSAGES})
        self.assertEqual(len(self.moje.results), 4, "po 409 se výsledek znovu neposílá")
        self.assertIn("zápůjčka už neplatila", self.log.getvalue())


class LlamaCpp(Protocol):
    def test_openai_compatible_mapping(self):
        llama = LlamaServer(key="tajny-klic-123")
        self.addCleanup(llama.stop)
        key = os.path.join(self.tmp, "klic")
        with open(key, "w", encoding="ascii") as f:
            f.write("tajny-klic-123\n")
        cfg = self.config(server=self.moje.url, llm_url=llama.url, llm={"typ": "llamacpp", "model": "", "klic_soubor": key})
        stored = self.moje.pair_now()
        mw.save_token(cfg, stored)
        inp = {"messages": [{"role": "user", "content": "Shrň zprávu."}], "schema": SCHEMA, "maxTokens": 200, "seed": 3}
        self.run_job("llm", inp, cfg=cfg, stored=stored)
        chat = llama.chats[0]
        self.assertEqual(chat["model"], "model.gguf")
        self.assertEqual(chat["max_tokens"], 200)
        self.assertEqual(chat["seed"], 3)
        self.assertEqual(chat["chat_template_kwargs"], {"enable_thinking": False})
        self.assertEqual(chat["response_format"], {"type": "json_schema", "json_schema": {"name": "vystup", "schema": SCHEMA}})
        self.assertEqual(chat["messages"], [{"role": "user", "content": "Shrň zprávu."}])
        result = self.last_result()["result"]
        self.assertEqual((result["model"], result["promptTokens"], result["outTokens"], result["truncated"]), ("model.gguf", 20, 7, False))
        llama.reply = lambda body: (200, openai_answer("{", "length"))
        self.run_job("llm", {"messages": MESSAGES}, cfg=cfg, stored=stored)
        self.assertTrue(self.last_result()["result"]["truncated"])
        llama.reply = lambda body: (400, {"error": {"type": "exceed_context_size_error", "message": "request exceeds the available context size"}})
        self.run_job("llm", {"messages": MESSAGES}, cfg=cfg, stored=stored)
        self.assertEqual(self.last_result()["error"]["code"], "CONTEXT")

    def test_images_never_reach_the_model(self):
        llama = LlamaServer()
        self.addCleanup(llama.stop)
        cfg = self.config(server=self.moje.url, llm_url=llama.url, llm={"typ": "llamacpp", "model": ""})
        stored = self.moje.pair_now()
        mw.save_token(cfg, stored)
        image = base64.b64encode(png(4, 4)).decode()
        self.run_job("llm", {"messages": [{"role": "user", "content": "Co je na obrázku?", "images": [image]}]}, cfg=cfg, stored=stored)
        self.assertEqual(self.last_result()["error"]["code"], "INPUT")
        self.assertEqual(llama.chats, [])

    def test_wrong_key_is_environment_problem(self):
        llama = LlamaServer(key="spravny")
        self.addCleanup(llama.stop)
        cfg = self.config(server=self.moje.url, llm_url=llama.url, llm={"typ": "vllm", "model": "model.gguf"})
        worker = mw.Worker(cfg, self.moje.pair_now())
        worker.selftest(["llm"])
        self.assertEqual(worker.problems["llm"], "ENV_LLM_AUTH")


class SingleInstance(Protocol):
    def test_second_worker_with_the_same_token_refuses_to_run(self):
        # Každé /worker/next ruší předchozí zápůjčku: dva workery by si úlohu brali, až by vyčerpala pokusy.
        cfg, _stored = self.paired()
        held = mw.run_lock(cfg)
        try:
            self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_CONFIG)
            self.assertIn("už na tomto počítači běží", self.log.getvalue())
            self.assertEqual(self.moje.next_bodies, [], "druhý worker se nesmí zeptat na úlohu")
            self.assertIsNotNone(mw.load_token(cfg))
        finally:
            os.close(held)
        self.moje.add("llm", {"messages": MESSAGES})
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_OK)
        self.assertEqual(len(self.moje.done), 1)
        held = mw.run_lock(cfg)
        os.close(held)

    def test_same_token_in_another_state_dir_refuses_to_run(self):
        # zkopírovaný token.json (jiná složka stavu) by zámek ve složce stavu obešel; zámek podle otisku tokenu ne
        self.set_env(MOJE_WORKER_LOCK_DIR=self.tmp)
        cfg, stored = self.paired()
        other = os.path.join(self.tmp, "stav2")
        os.makedirs(other, exist_ok=True)
        cfg2 = self.cfg(name="worker2.conf", worker={"stav": other})
        mw.save_token(cfg2, stored)
        held = mw.token_lock(stored["token"])
        try:
            self.assertEqual(run_command(mw.cmd_run, cfg2, True), mw.EXIT_CONFIG)
            self.assertIn("se stejným tokenem", self.log.getvalue())
            self.assertEqual(self.moje.next_bodies, [], "druhý worker se nesmí zeptat na úlohu")
        finally:
            os.close(held)
        names = [n for n in os.listdir(self.tmp) if n.startswith("moje-worker-")]
        self.assertEqual(len(names), 1)
        self.assertNotIn(stored["token"][:12], names[0], "v názvu je otisk, ne token")
        self.moje.add("llm", {"messages": MESSAGES})
        self.assertEqual(run_command(mw.cmd_run, cfg2, True), mw.EXIT_OK)

    def test_pairing_advice_does_not_start_a_second_worker(self):
        lines = []
        which = mw.shutil.which
        mw.shutil.which = lambda name, *a, **k: "/usr/bin/systemctl" if name == "systemctl" else which(name, *a, **k)
        self.addCleanup(setattr, mw.shutil, "which", which)
        self.assertEqual(run_command(mw.cmd_pair, self.cfg(), "ABCD-EFGH", out=lines.append), mw.EXIT_OK)
        text = "\n".join(lines)
        self.assertIn("systemctl enable --now moje-worker", text)
        self.assertNotIn(" bez", text)


    def test_pair_prints_token_fingerprint_shown_by_app(self):
        # B4-INT-5: otisk = prvních 8 znaků sha256(token) velkými písmeny, stejně jako v aplikaci (lib/jobs.js fingerprint)
        self.assertEqual(mw.token_fingerprint("0f" * 32), "7152-F995")
        lines = []
        self.assertEqual(run_command(mw.cmd_pair, self.cfg(), "ABCD-EFGH", out=lines.append), mw.EXIT_OK)
        text = "\n".join(lines)
        expected = hashlib.sha256(self.moje.token.encode("ascii")).hexdigest()[:8].upper()
        self.assertIn(f"Otisk tohoto počítače: {expected[:4]}-{expected[4:]}", text)
        self.assertIn("porovnejte otisk", text)
        self.assertNotIn(self.moje.token, text)


class DuplicateInstance(Protocol):
    def test_next_and_beat_carry_instance_id(self):
        self.run_job("llm", {"messages": MESSAGES})
        ids = {b.get("instance") for b in self.moje.next_bodies}
        self.assertEqual(len(ids), 1)
        self.assertRegex(ids.pop(), r"^[0-9a-f]{16}$")

    def test_duplicate_ends_with_config_error_after_grace(self):
        cfg, stored = self.paired()
        self.moje.mode.add("duplicate")
        worker, thread, outcome = start_worker(cfg, stored)
        worker.duplicate_wait, worker.duplicate_grace = 0.05, 0.4
        thread.join(20)
        self.assertFalse(thread.is_alive())
        self.assertIsInstance(outcome.get("error"), mw.ConfigError)
        self.assertIn("jiný worker", str(outcome["error"]))
        self.assertGreaterEqual(len(self.moje.next_bodies), 2, "nejdřív čeká, jestli nejde o předchozí běh")

    def test_duplicate_that_clears_within_grace_continues(self):
        cfg, stored = self.paired()
        self.moje.mode.add("duplicate")
        self.moje.add("llm", {"messages": MESSAGES})
        worker, thread, outcome = start_worker(cfg, stored)
        worker.duplicate_wait, worker.duplicate_grace = 0.05, 30.0
        time.sleep(0.5)
        self.moje.mode.discard("duplicate")
        thread.join(20)
        self.assertFalse(thread.is_alive())
        self.assertNotIn("error", outcome)
        self.assertTrue(self.last_result()["ok"])


class ProxyPages(Protocol):
    def test_error_page_from_proxy_is_temporary(self):
        # Proxy Umbrelu při restartu aplikace: 502/503 jako stránka HTML. Worker to zkusí znovu, nevypne se.
        cfg, _stored = self.paired()
        self.moje.html_errors = [("/worker/next", 502), ("/worker/next", 503), ("/worker/result", 502)]
        self.moje.add("llm", {"messages": MESSAGES})
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_OK)
        self.assertEqual(len(self.moje.done), 1, "výsledek se po chybové stránce odeslal znovu")
        self.assertEqual(self.moje.html_errors, [])
        self.assertNotIn("webová stránka", self.log.getvalue())

    def test_error_page_while_pairing_is_not_a_crash(self):
        self.moje.html_errors = [("/worker/pair", 503)]
        lines = []
        self.assertEqual(run_command(mw.cmd_pair, self.cfg(), "ABCD-EFGH", out=lines.append), mw.EXIT_FAIL)
        self.assertIn("503", "\n".join(lines))

    def test_login_page_with_401_is_configuration_not_revocation(self):
        cfg, _stored = self.paired()
        self.moje.html_errors = [("/worker/next", 401)]
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_CONFIG)
        self.assertIn("webová stránka", self.log.getvalue())
        self.assertIsNotNone(mw.load_token(cfg), "stránka HTML s 401 není odvolání od Moje")


class ModelDeadline(Protocol):
    def test_dripping_answer_is_stopped_at_the_job_limit(self):
        # Každý bajt dorazí včas, celá odpověď by ale trvala minuty. Limit úlohy platí pro celou odpověď.
        cfg, stored = self.paired()
        self.ollama.drip = 0.25
        started = time.monotonic()
        self.run_job("llm", {"messages": MESSAGES}, cfg, stored, limits={"maxS": 5}, wait=45)
        self.assertLess(time.monotonic() - started, 25)
        self.assertEqual(self.last_result()["error"]["code"], "TIMEOUT")
        self.assertGreaterEqual(self.disconnects(self.ollama), 1, "worker spojení s modelem zavřel")


class TokenFile(Protocol):
    def test_token_file_that_is_not_utf8_is_explained(self):
        cfg, _stored = self.paired()
        with open(mw.token_path(cfg), "wb") as f:
            f.write(b'{"server": "http://x", "token": "\xff\xfe"}')
        self.assertEqual(run_command(mw.cmd_run, cfg, True), mw.EXIT_CONFIG)
        self.assertIn("poškozený", self.log.getvalue())
        self.assertEqual(self.moje.requests, [])
        lines = []
        self.assertEqual(run_command(mw.cmd_status, cfg, out=lines.append), mw.EXIT_OK)
        self.assertIn("poškozený", "\n".join(lines))


class Robustness(Protocol):
    def test_broken_and_oversized_next_answers(self):
        self.moje.next_raw = [(b'{"id": "abc", "kind": ', "application/json"), (b"[1,2]", "application/json"),
                              (b'{"x": "' + b"a" * (5 << 20) + b'"}', "application/json")]
        started = time.monotonic()
        self.run_job("llm", {"messages": MESSAGES})
        self.assertTrue(self.last_result()["ok"])
        self.assertEqual(self.log.getvalue().count("PROTOKOL"), 3)
        self.assertGreater(time.monotonic() - started, 2.5, "po chybě se čeká čím dál déle")

    def test_job_id_injection_is_ignored(self):
        cfg, stored = self.paired()
        worker = mw.Worker(cfg, stored)
        worker.caps["ocr"] = True
        for bad in ("../../api/zaloha", "a/b", "x" * 65, "", None, 5, "id?x=1", "%2e%2e"):
            worker.process({"id": bad, "kind": "ocr", "input": {}, "leaseS": 120})
        self.assertEqual(self.moje.requests, [], "s neplatným číslem úlohy se na server nic neposílá")

    def test_unknown_kind_and_bad_input(self):
        cfg, stored = self.paired()
        self.moje.add("video", {})
        self.moje.add("llm", "text")
        worker = mw.Worker(cfg, stored)
        worker.caps["llm"] = True
        for _ in range(2):
            status, _h, data = mw.http_request(self.moje.url, "POST", "/worker/next", {}, self.moje.token)
            worker.process(json.loads(data))
        self.assertEqual([r["error"]["code"] for r in self.moje.results], ["KIND", "INPUT"])

    def test_oversized_blob(self):
        cfg, stored = self.paired(worker={"ocr": "ano"})
        self.run_job("ocr", {"mime": "application/pdf"}, cfg=cfg, stored=stored, data=b"%PDF-" + b"0" * (2 << 20))
        self.assertEqual(self.last_result()["error"]["code"], "TOO_LARGE")
        self.assertEqual(self.records("pdfinfo"), [], "příliš velký soubor se nástrojům vůbec nepředá")

    def test_ocr_job_end_to_end_with_progress(self):
        cfg, stored = self.paired(worker={"ocr": "ano"})
        text = "Faktura číslo 2026-0107 servisní prohlídka vozidla částka 4 840,00 Kč splatnost 14. 2. 2026 děkujeme za platbu"
        pdf = fake_pdf(pages=[{"ocr": text, "sleep": {"tesseract": 1.2}}, {"ocr": text, "sleep": {"tesseract": 1.2}}])
        self.run_job("ocr", {"mime": "application/pdf", "langs": "ces+eng", "maxPages": 10}, cfg=cfg, stored=stored, data=pdf, lease=2)
        result = self.last_result()
        self.assertTrue(result["ok"], result)
        self.assertEqual([p["text"] for p in result["result"]["pages"]], [text, text])
        self.assertTrue(any(isinstance(b.get("progress"), float) and b["progress"] > 0 for b in self.moje.beats), self.moje.beats)
        self.assertEqual(self.moje.next_bodies[0]["caps"]["ocr"], True)

    def test_repeated_environment_error_stops_counting_as_free(self):
        cfg, stored = self.paired(worker={"ocr": "ano"})
        self.set_env(MOJE_TEST_CHYBI="heif_convert")
        worker = mw.Worker(cfg, stored)
        data = heic(100, 100, ocr="x")
        codes = []
        for _ in range(3):
            worker.caps["ocr"] = True
            self.moje.add("ocr", {"mime": "image/heic"}, data=data)
            status, _h, raw = mw.http_request(self.moje.url, "POST", "/worker/next", {}, self.moje.token)
            worker.process(json.loads(raw))
            codes.append(self.last_result()["error"]["code"])
        self.assertEqual(codes, ["ENV_TOOL_MISSING", "ENV_TOOL_MISSING", "REPEATED_ENV"])

    def test_no_content_in_logs_or_state(self):
        self.ollama.reply = lambda body: (200, ollama_answer(json.dumps({"shrnuti": SECRET}, ensure_ascii=False)))
        cfg, stored = self.paired(worker={"ocr": "ano"})
        self.moje.add("llm", {"messages": MESSAGES})
        self.moje.add("ocr", {"mime": "application/pdf", "name": SECRET}, data=fake_pdf(pages=[{"ocr": SECRET, "stderr": SECRET}]))
        self.moje.add("ocr", {}, data=png(10, 10, ocr=SECRET, stderr=SECRET, fail="tesseract"))
        self.moje.add("llm", {"messages": MESSAGES, "maxTokens": "x"})
        worker, thread, _o = start_worker(cfg, stored, once=False)
        self.assertTrue(self.moje.wait_done(4, 60))
        worker.stop()
        thread.join(10)
        self.assertIn(SECRET, json.dumps([r.get("result") for r in self.moje.results], ensure_ascii=False))
        with open(mw.state_path(cfg), encoding="utf-8") as f:
            state = f.read()
        self.assert_no_secret(state)
        self.assertNotIn(stored["token"], self.all_logs() + state)
        self.assertNotIn(stored["workerId"], self.all_logs())


if __name__ == "__main__":
    unittest.main()
