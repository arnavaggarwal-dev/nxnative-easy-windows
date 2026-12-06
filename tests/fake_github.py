"""A just-enough GitHub for end-to-end tests: repos, contents, secrets, releases, workflow runs."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from nacl import encoding, public


class FakeGitHub:
    def __init__(self, token="tok", login="alice", scopes="repo, workflow", supported=("0100AAAA00000000",)):
        self.token, self.login, self.scopes = token, login, scopes
        self.repos: dict[str, dict] = {}              # "owner/name" -> {private, files{path:bytes}}
        self.secrets: dict[str, dict[str, str]] = {}  # repo -> name -> plaintext (decrypted here)
        self.releases: dict[str, list[dict]] = {}     # repo -> releases
        self.blobs: dict[int, bytes] = {}
        self.runs: list[dict] = []
        self.supported = set(supported)
        self.key = public.PrivateKey.generate()
        self.next_id = 1000
        self.fail_run = False
        self.fail_upload_once = set()                 # asset names whose first upload dies mid-way
        self.drop_download_once = True                # cut the first download short to exercise Range resume
        self.ipa_bytes = os.urandom(3_300_000)
        self.ipa_part = 1_000_000
        self.log: list[str] = []
        self.dispatches: list[dict] = []
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}"
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()

    def nid(self):
        self.next_id += 1
        return self.next_id

    # ---- helpers ----
    def add_release(self, repo, tag, name="", assets=None):
        rel = {"id": self.nid(), "tag_name": tag, "name": name or tag, "body": "", "assets": [], "created_at": "2026-01-01T00:00:00Z"}
        self.releases.setdefault(repo, []).append(rel)
        for n, data in (assets or {}).items():
            self.add_asset(rel, n, data)
        return rel

    def add_asset(self, rel, name, data, state="uploaded"):
        a = {"id": self.nid(), "name": name, "size": len(data), "state": state}
        self.blobs[a["id"]] = data
        rel["assets"].append(a)
        return a

    def _complete_run(self, run):
        run["status"], run["conclusion"] = "completed", "failure" if self.fail_run else "success"
        if self.fail_run:
            return
        repo = "alice/nxnative-build"
        parts = [self.ipa_bytes[i:i + self.ipa_part] for i in range(0, len(self.ipa_bytes), self.ipa_part)]
        assets = {"ipa.sha256": f"{hashlib.sha256(self.ipa_bytes).hexdigest()}  Test Game.ipa\n".encode()}
        for i, p in enumerate(parts):
            assets[f"ipa.part{chr(97 + i // 26)}{chr(97 + i % 26)}"] = p
        self.add_release(repo, f"ipa-{run['id']}", f"Test Game IPA (run {run['id']})", assets)

    def _handler(fake):
        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _send(self, code, body=b"", headers=None, ctype="application/json"):
                if not isinstance(body, bytes):
                    body = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body)

            def _auth(self):
                return self.headers.get("Authorization") == f"Bearer {fake.token}"

            def _body(self):
                n = int(self.headers.get("Content-Length") or 0)
                data = b""
                while len(data) < n:
                    chunk = self.rfile.read(min(1 << 20, n - len(data)))
                    if not chunk:
                        break
                    data += chunk
                return data

            def do_GET(self): self.route("GET")
            def do_POST(self): self.route("POST")
            def do_PUT(self): self.route("PUT")
            def do_DELETE(self): self.route("DELETE")

            def route(self, method):
                u = urlparse(self.path)
                path, q = u.path, parse_qs(u.query)
                fake.log.append(f"{method} {path}")
                if path.startswith("/blob/"):           # redirect target: must NOT carry the token
                    if self.headers.get("Authorization"):
                        return self._send(400, {"message": "token leaked to redirect host"})
                    aid = int(path.split("/")[-1])
                    data = fake.blobs[aid]
                    rng = self.headers.get("Range")
                    if rng:
                        start = int(re.match(r"bytes=(\d+)-", rng).group(1))
                        return self._send(206, data[start:], ctype="application/octet-stream")
                    if fake.drop_download_once and len(data) > 500_000:
                        fake.drop_download_once = False
                        self.send_response(200)
                        self.send_header("Content-Type", "application/octet-stream")
                        self.send_header("Content-Length", str(len(data)))
                        self.end_headers()
                        self.wfile.write(data[: len(data) // 3])
                        self.wfile.flush()
                        self.close_connection = True
                        return
                    return self._send(200, data, ctype="application/octet-stream")
                if not self._auth():
                    self._body()
                    return self._send(401, {"message": "Bad credentials"})
                m = None
                if path == "/user":
                    return self._send(200, {"login": fake.login}, {"X-OAuth-Scopes": fake.scopes} if fake.scopes is not None else {})
                if path == "/user/repos" and method == "POST":
                    b = json.loads(self._body())
                    key = f"{fake.login}/{b['name']}"
                    fake.repos[key] = {"private": b["private"], "files": {"README.md": b"#"}, "default_branch": "main"}
                    return self._send(201, {"name": b["name"], "private": b["private"], "default_branch": "main"})
                # upstream engine
                if path == "/repos/seedds/nxnative/commits":
                    return self._send(200, [{"sha": "a" * 40}])
                if m := re.fullmatch(r"/repos/seedds/nxnative/commits/(.+)", path):
                    return self._send(200, {"sha": (m.group(1) * 40)[:40] if len(m.group(1)) < 40 else m.group(1)})
                if m := re.fullmatch(r"/repos/seedds/nxnative/contents/dm/games/(\w+)", path):
                    return self._send(200, [{"name": "game.tsv"}]) if m.group(1) in fake.supported else self._send(404, {"message": "Not Found"})
                # repo-scoped
                m = re.match(r"/repos/([^/]+)/([^/]+)(/.*)?$", path)
                if not m:
                    return self._send(404, {"message": "Not Found"})
                owner, name, rest = m.group(1), m.group(2), m.group(3) or ""
                key = f"{owner}/{name}"
                if key not in fake.repos:
                    self._body()
                    return self._send(404, {"message": "Not Found"})
                repo = fake.repos[key]
                if rest == "":
                    return self._send(200, {"name": name, "private": repo["private"], "default_branch": "main"})
                if m := re.fullmatch(r"/contents/(.+)", rest):
                    p = m.group(1)
                    if method == "GET":
                        if p in repo["files"]:
                            return self._send(200, {"content": base64.b64encode(repo["files"][p]).decode(), "sha": "s" + p})
                        return self._send(404, {"message": "Not Found"})
                    b = json.loads(self._body())
                    repo["files"][p] = base64.b64decode(b["content"])
                    return self._send(201, {"content": {"path": p}})
                if rest == "/actions/secrets/public-key":
                    return self._send(200, {"key_id": "kid1", "key": base64.b64encode(bytes(fake.key.public_key)).decode()})
                if m := re.fullmatch(r"/actions/secrets/(\w+)", rest):
                    s = fake.secrets.setdefault(key, {})
                    if method == "GET":
                        return self._send(200, {"name": m.group(1)}) if m.group(1) in s else self._send(404, {"message": "Not Found"})
                    b = json.loads(self._body())
                    box = public.SealedBox(fake.key)
                    s[m.group(1)] = box.decrypt(base64.b64decode(b["encrypted_value"])).decode()
                    return self._send(201, {})
                # releases
                rels = fake.releases.setdefault(key, [])
                if rest == "/releases" and method == "GET":
                    page, per = int(q.get("page", [1])[0]), int(q.get("per_page", [30])[0])
                    return self._send(200, rels[(page - 1) * per: page * per])
                if rest == "/releases" and method == "POST":
                    b = json.loads(self._body())
                    rel = {"id": fake.nid(), "tag_name": b["tag_name"], "name": b.get("name"), "body": b.get("body", ""), "assets": [],
                           "created_at": "2026-01-02T00:00:00Z"}
                    rels.append(rel)
                    return self._send(201, fake._rel(rel, key))
                if m := re.fullmatch(r"/releases/tags/(.+)", rest):
                    rel = next((r for r in rels if r["tag_name"] == m.group(1)), None)
                    return self._send(200, fake._rel(rel, key)) if rel else self._send(404, {"message": "Not Found"})
                if m := re.fullmatch(r"/releases/(\d+)/assets", rest):
                    rel = next(r for r in rels if r["id"] == int(m.group(1)))
                    page, per = int(q.get("page", [1])[0]), int(q.get("per_page", [30])[0])
                    return self._send(200, rel["assets"][(page - 1) * per: page * per])
                if m := re.fullmatch(r"/releases/assets/(\d+)", rest):
                    aid = int(m.group(1))
                    if method == "DELETE":
                        for r in rels:
                            r["assets"] = [a for a in r["assets"] if a["id"] != aid]
                        return self._send(204)
                    if "octet-stream" in self.headers.get("Accept", ""):
                        return self._send(302, b"", {"Location": f"{fake.url.replace('127.0.0.1', 'localhost')}/blob/{aid}"})
                    return self._send(200, next(a for r in rels for a in r["assets"] if a["id"] == aid))
                if m := re.fullmatch(r"/upload/releases/(\d+)/assets", rest):
                    rel = next(r for r in rels if r["id"] == int(m.group(1)))
                    nm = q["name"][0]
                    declared = int(self.headers.get("Content-Length") or -1)
                    if self.headers.get("Transfer-Encoding") == "chunked" or declared < 0:
                        return self._send(400, {"message": "chunked upload not accepted"})
                    data = self._body()
                    if nm in fake.fail_upload_once:
                        fake.fail_upload_once.discard(nm)
                        fake.add_asset(rel, nm, data[: len(data) // 2], state="starter")
                        self.close_connection = True
                        return self._send(500, {"message": "boom"})
                    if any(a["name"] == nm for a in rel["assets"]):
                        return self._send(422, {"message": "already_exists"})
                    return self._send(201, fake.add_asset(rel, nm, data))
                # actions
                if m := re.fullmatch(r"/actions/workflows/([\w.]+)/dispatches", rest):
                    b = json.loads(self._body())
                    if ".github/workflows/" + m.group(1) not in repo["files"]:
                        return self._send(404, {"message": "workflow not found"})
                    fake.dispatches.append(b["inputs"])
                    fake.runs.append({"id": fake.nid(), "status": "queued", "conclusion": None, "polls": 0,
                                      "html_url": f"https://example.invalid/run", "event": "workflow_dispatch"})
                    return self._send(204)
                if m := re.fullmatch(r"/actions/workflows/([\w.]+)/runs", rest):
                    return self._send(200, {"workflow_runs": [dict(r) for r in reversed(fake.runs)]})
                if m := re.fullmatch(r"/actions/runs/(\d+)", rest):
                    run = next(r for r in fake.runs if r["id"] == int(m.group(1)))
                    run["polls"] += 1
                    if run["polls"] == 2:
                        run["status"] = "in_progress"
                    if run["polls"] >= 4 and run["status"] != "completed":
                        fake._complete_run(run)
                    return self._send(200, dict(run))
                if m := re.fullmatch(r"/actions/runs/(\d+)/jobs", rest):
                    run = next(r for r in fake.runs if r["id"] == int(m.group(1)))
                    steps = [{"name": "Pick Xcode", "status": "completed", "conclusion": "success"},
                             {"name": "Build IPA", "status": "completed" if run["status"] == "completed" else "in_progress",
                              "conclusion": ("failure" if fake.fail_run else "success") if run["status"] == "completed" else None}]
                    return self._send(200, {"jobs": [{"id": 77, "steps": steps}]})
                if m := re.fullmatch(r"/actions/jobs/(\d+)/logs", rest):
                    return self._send(200, b"2026-01-01T00:00:00.0000000Z no profile found\n2026-01-01T00:00:01.0000000Z exit 1\n", ctype="text/plain")
                return self._send(404, {"message": f"unhandled {method} {path}"})
        return H

    def _rel(self, rel, key):
        o = dict(rel)
        o["upload_url"] = f"{self.url}/repos/{key}/upload/releases/{rel['id']}/assets{{?name,label}}"
        return o
