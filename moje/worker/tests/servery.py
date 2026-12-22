"""Falešné servery pro testy: Moje (protokol /worker/* podle finterm-terminal/hooks/moje/lib/jobs.js), Ollama a llama-server."""
import json
import secrets
import select
import socket
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    @property
    def st(self):
        return self.server.state

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def send(self, status, obj=None, raw=None, ctype="application/json; charset=utf-8", headers=None):
        data = raw if raw is not None else (b"" if obj is None else json.dumps(obj, ensure_ascii=False).encode("utf-8"))
        self.send_response(status)
        if status != 204:
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        try:
            if status != 204:
                self.wfile.write(data)
        except OSError:
            pass
        self.close_connection = True

    def drip_answer(self, data, pause):
        """Hlavičky hned, tělo po kapkách: každé čtení stihne svůj limit, celá odpověď ale trvá dlouho."""
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.close_connection = True
        for i in range(len(data)):
            try:
                self.wfile.write(data[i:i + 1])
                self.wfile.flush()
            except OSError:
                self.st.disconnected += 1
                return
            if self.wait(pause):
                self.st.disconnected += 1
                return

    def client_gone(self):
        try:
            ready, _w, _x = select.select([self.connection], [], [], 0)
            return bool(ready) and self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True

    def wait(self, seconds):
        """Čeká a hlídá, jestli klient spojení nezavřel. → True, když odešel."""
        end = time.time() + seconds
        while time.time() < end:
            if self.client_gone():
                return True
            time.sleep(0.05)
        return False


def _start(handler, state):
    server = _Server(("127.0.0.1", 0), handler)
    server.state = state
    threading.Thread(target=server.serve_forever, daemon=True).start()
    state.httpd = server
    state.url = f"http://127.0.0.1:{server.server_address[1]}"
    return state


class _Base:
    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()


# ───────── Moje ─────────

class Moje(_Base):
    def __init__(self):
        self.code = "ABCD-EFGH"
        self.worker_id = uuid.uuid4().hex
        self.token = None
        self.approved = True
        self.jobs = []
        self.leases = {}
        self.cancelled = set()
        self.requests = []
        self.pair_bodies = []
        self.next_bodies = []
        self.beats = []
        self.results = []
        self.done = []
        self.mode = set()
        self.next_raw = []
        self.result_statuses = []
        self.cancel_on_beat = None
        self.revoke_on_beat = False
        self.poll = 0.2
        self.login_hits = 0
        self.html_errors = []  # [(začátek cesty, stav)]: jednorázová chybová stránka HTML z proxy před aplikací
        self.lock = threading.Lock()
        _start(MojeHandler, self)

    def pair_now(self):
        self.token = secrets.token_hex(32)
        return {"server": self.url, "workerId": self.worker_id, "token": self.token}

    def add(self, kind, inp, limits=None, data=None, lease=120, job_id=None):
        with self.lock:
            self.jobs.append({"kind": kind, "input": inp, "limits": limits or {}, "data": data, "lease": lease, "id": job_id})

    def wait_done(self, n=1, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            if len(self.results) >= n:
                return True
            time.sleep(0.05)
        return False


class MojeHandler(_Handler):
    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def route(self, method):
        st = self.st
        body = self.read_body() if method == "POST" else b""
        st.requests.append((method, self.path, dict(self.headers.items()), body))
        if self.path == "/login":
            st.login_hits += 1
            return self.send(200, raw=b"<html>login</html>", ctype="text/html")
        # špatný port (8420 za přihlášením Umbrelu) nebo cizí proxy s přihlášením; port 8421 sám nepřesměruje nikdy
        if "redirect" in st.mode:
            return self.send(302, raw=b"", headers={"Location": st.url + "/login"})
        if self.path == "/healthz":
            return self.send(200, {"ok": True, "app": "finterm-moje"})
        if not self.path.startswith("/worker/"):
            return self.send(404, {"error": "Tato adresa neexistuje.", "code": "NOT_FOUND"})
        if st.html_errors and self.path.startswith(st.html_errors[0][0]):
            _prefix, status = st.html_errors.pop(0)
            return self.send(status, raw=b"<!doctype html><title>Bad Gateway</title><h1>Chyba</h1>", ctype="text/html")
        if "html" in st.mode:
            return self.send(200, raw=b"<!doctype html><title>Umbrel</title>", ctype="text/html; charset=utf-8")
        if "cizi" in st.mode:
            return self.send(404, {"error": "Not found"})
        if "host" in st.mode:
            return self.send(421, {"error": "Otevřete Moji stránku přes Tailscale.", "code": "HOST"})
        try:
            data = json.loads(body) if body else {}
        except ValueError:
            return self.send(400, {"error": "Neplatný JSON.", "code": "JSON"})
        if self.path == "/worker/pair":
            st.pair_bodies.append(data)
            if data.get("code") == st.code:
                st.pair_now()
                return self.send(200, {"workerId": st.worker_id, "token": st.token})
            return self.send(403, {"error": "Párovací kód neplatí. Vytvořte v aplikaci nový.", "code": "BAD_CODE"})
        auth = self.headers.get("Authorization", "")
        if not auth:
            return self.send(401, {"error": "Chybí token.", "code": "TOKEN"})
        if "revoke" in st.mode or not st.token or auth != f"Bearer {st.token}":
            return self.send(401, {"error": "Neplatný token AI počítače.", "code": "UNAUTHORIZED"})
        if not st.approved:
            return self.send(403, {"error": "AI počítač čeká na schválení v aplikaci.", "code": "NOT_APPROVED"})
        if self.path == "/worker/next" and "duplicate" in st.mode:
            st.next_bodies.append(data)
            return self.send(409, {"error": "S tímto tokenem se už ptá jiný AI počítač.", "code": "DUPLICATE"})
        if self.path == "/worker/next":
            return self.next(data)
        if self.path.startswith("/worker/blob/"):
            lease_id = self.path.rsplit("/", 1)[1]
            job = st.leases.get(lease_id)
            if job is None or lease_id in st.cancelled:
                return self.send(409, {"error": "Zápůjčka úlohy už neplatí.", "code": "LEASE_EXPIRED"})
            if job["data"] is None:
                return self.send(404, {"error": "Tato úloha nemá soubor.", "code": "NOT_FOUND"})
            return self.send(200, raw=job["data"], ctype="application/octet-stream")
        if self.path == "/worker/beat":
            st.beats.append(data)
            lease_id = data.get("id")
            if st.revoke_on_beat:
                st.mode.add("revoke")
                return self.send(401, {"error": "Neplatný token AI počítače.", "code": "UNAUTHORIZED"})
            if st.cancel_on_beat is not None and len(st.beats) >= st.cancel_on_beat:
                st.cancelled.add(lease_id)
            if lease_id not in st.leases or lease_id in st.cancelled:
                return self.send(200, {"cancel": True})
            return self.send(200, {"ok": True, "leaseS": st.leases[lease_id]["lease"]})
        if self.path == "/worker/result":
            st.results.append(data)
            if st.result_statuses:
                return self.send(st.result_statuses.pop(0), {"error": "Výsledek se nepodařilo uložit, zopakujte odeslání.", "code": "RETRY"})
            lease_id = data.get("id")
            if lease_id not in st.leases or lease_id in st.cancelled:
                return self.send(409, {"error": "Zápůjčka úlohy už neplatí.", "code": "LEASE_EXPIRED"})
            st.done.append(data)
            del st.leases[lease_id]
            return self.send(200, {"ok": True})
        return self.send(404, {"error": "Tato adresa neexistuje.", "code": "NOT_FOUND"})

    def next(self, data):
        st = self.st
        st.next_bodies.append(data)
        if st.next_raw:
            raw, ctype = st.next_raw.pop(0)
            return self.send(200, raw=raw, ctype=ctype)
        end = time.time() + st.poll
        while time.time() < end:
            with st.lock:
                if st.jobs:
                    job = st.jobs.pop(0)
                    lease_id = job["id"] or uuid.uuid4().hex
                    st.leases[lease_id] = job
                    payload = {"id": lease_id, "kind": job["kind"], "input": job["input"], "limits": job["limits"], "leaseS": job["lease"]}
                    return self.send(200, payload)
            time.sleep(0.02)
        return self.send(204)


# ───────── Ollama ─────────

def ollama_answer(text='{"ok":true}', reason="stop", prompt=12, out=5):
    return {"model": "testmodel:1b", "created_at": "2026-12-21T19:00:00Z", "message": {"role": "assistant", "content": text},
            "done": True, "done_reason": reason, "total_duration": 1_000_000, "prompt_eval_count": prompt, "eval_count": out}


class Ollama(_Base):
    def __init__(self):
        self.models = [{"name": "testmodel:1b", "model": "testmodel:1b", "digest": "a" * 64, "size": 1}]
        self.chats = []
        self.probes = []
        self.reply = lambda body: (200, ollama_answer())
        self.probe_reply = lambda body: (200, ollama_answer("o", "length", 1, 1))
        self.delay = 0.0
        self.drip = 0.0  # > 0: odpověď posílá po jednom bajtu s touto pauzou
        self.disconnected = 0
        _start(OllamaHandler, self)


class OllamaHandler(_Handler):
    def do_GET(self):
        if self.path == "/api/tags":
            return self.send(200, {"models": self.st.models})
        if self.path == "/api/version":
            return self.send(200, {"version": "0.40.25"})
        return self.send(404, {"error": "not found"})

    def do_POST(self):
        st = self.st
        body = json.loads(self.read_body())
        if self.path != "/api/chat":
            return self.send(404, {"error": "not found"})
        probe = body.get("options", {}).get("num_predict") == 1 and body["messages"] == [{"role": "user", "content": "ok"}]
        (st.probes if probe else st.chats).append(body)
        if not probe and st.delay and self.wait(st.delay):
            st.disconnected += 1
            return None
        if not probe and st.drip:
            return self.drip_answer(json.dumps(ollama_answer()).encode("utf-8"), st.drip)
        status, obj = (st.probe_reply if probe else st.reply)(body)
        if isinstance(obj, bytes):
            return self.send(status, raw=obj)
        return self.send(status, obj)


# ───────── llama-server (rozhraní OpenAI) ─────────

def openai_answer(text='{"ok":true}', reason="stop"):
    return {"id": "x", "object": "chat.completion", "model": "model.gguf",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": reason}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 7}}


class LlamaServer(_Base):
    def __init__(self, key=None):
        self.key = key
        self.ids = ["model.gguf"]
        self.chats = []
        self.reply = lambda body: (200, openai_answer())
        _start(LlamaHandler, self)


class LlamaHandler(_Handler):
    def authorized(self):
        return self.st.key is None or self.headers.get("Authorization") == f"Bearer {self.st.key}"

    def do_GET(self):
        if not self.authorized():
            return self.send(401, {"error": {"message": "Invalid API Key", "type": "authentication_error"}})
        if self.path == "/v1/models":
            return self.send(200, {"object": "list", "data": [{"id": i, "object": "model"} for i in self.st.ids]})
        return self.send(404, {"error": {"message": "not found"}})

    def do_POST(self):
        if not self.authorized():
            return self.send(401, {"error": {"message": "Invalid API Key", "type": "authentication_error"}})
        body = json.loads(self.read_body())
        if body.get("max_tokens") != 1:
            self.st.chats.append(body)
            status, obj = self.st.reply(body)
            return self.send(status, obj)
        return self.send(200, openai_answer("o", "length"))
