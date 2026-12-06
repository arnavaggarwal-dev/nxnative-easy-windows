"""Small GitHub REST client: just what the cloud build needs, no `gh` required."""
from __future__ import annotations

import base64
import os
import re
import time
from pathlib import Path
from typing import Callable, Iterator, Optional

import requests

API = os.environ.get("NXCLOUD_API", "https://api.github.com").rstrip("/")
UA = "nxnative-easy-cloud"


class GitHubError(Exception):
    def __init__(self, status: int, message: str, url: str = ""):
        super().__init__(f"GitHub {status}: {message}" if status else message)
        self.status = status
        self.message = message
        self.url = url


class Cancelled(Exception):
    """The user stopped the operation."""


class SliceReader:
    """File-like view of bytes [offset, offset+length) of a file, with progress and cancel hooks.

    requests sends it with a Content-Length (no chunked encoding) because it has __len__ and tell().
    """

    def __init__(self, path, offset: int, length: int,
                 on_bytes: Optional[Callable[[int], None]] = None,
                 cancelled: Optional[Callable[[], bool]] = None):
        self._f = open(path, "rb")
        self._f.seek(offset)
        self._offset = offset
        self.length = length
        self._pos = 0
        self._on_bytes = on_bytes
        self._cancelled = cancelled

    def __len__(self) -> int:
        return self.length

    def __iter__(self) -> Iterator[bytes]:
        while True:
            b = self.read(1 << 20)
            if not b:
                return
            yield b

    def tell(self) -> int:
        return self._pos

    def seek(self, pos: int, whence: int = 0) -> int:
        if whence != 0:
            raise OSError("only absolute seeks")
        self._pos = pos
        self._f.seek(self._offset + pos)
        return pos

    def read(self, n: int = -1) -> bytes:
        if self._cancelled and self._cancelled():
            raise Cancelled()
        left = self.length - self._pos
        if left <= 0:
            return b""
        if n is None or n < 0 or n > left:
            n = left
        n = min(n, 1 << 20)
        b = self._f.read(n)
        self._pos += len(b)
        if self._on_bytes and b:
            self._on_bytes(len(b))
        return b

    def close(self) -> None:
        self._f.close()


class GitHub:
    def __init__(self, token: str, api: Optional[str] = None):
        if not token:
            raise GitHubError(0, "No GitHub token set.")
        self.token = token
        self.api = (api or os.environ.get("NXCLOUD_API") or API).rstrip("/")
        self.s = requests.Session()
        self.s.headers.update({
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": UA,
        })
        self.scopes: Optional[set[str]] = None

    # ---- plumbing ---------------------------------------------------------
    def _url(self, path: str) -> str:
        return path if path.startswith("http") else self.api + path

    def request(self, method: str, path: str, *, ok=(200, 201, 202, 204), retries: int = 4,
                allow_404: bool = False, **kw) -> Optional[requests.Response]:
        url = self._url(path)
        kw.setdefault("timeout", (30, 120))
        last: Exception | None = None
        for attempt in range(retries + 1):
            try:
                r = self.s.request(method, url, **kw)
            except (requests.ConnectionError, requests.Timeout) as e:
                last = e
                time.sleep(min(2 ** attempt, 20))
                continue
            if r.status_code in ok:
                return r
            if r.status_code == 404 and allow_404:
                return None
            if r.status_code in (500, 502, 503, 504) or (
                    r.status_code in (403, 429) and "rate limit" in r.text.lower()):
                last = GitHubError(r.status_code, _msg(r), url)
                wait = int(r.headers.get("Retry-After", "0") or 0) or min(2 ** attempt * 2, 60)
                time.sleep(wait)
                continue
            raise GitHubError(r.status_code, _explain(r), url)
        if isinstance(last, GitHubError):
            raise last
        raise GitHubError(0, f"Network problem talking to GitHub: {last}", url)

    def json(self, method: str, path: str, **kw):
        r = self.request(method, path, **kw)
        return None if r is None or not r.content else r.json()

    def pages(self, path: str, key: Optional[str] = None, per_page: int = 100) -> list:
        out: list = []
        page = 1
        sep = "&" if "?" in path else "?"
        while True:
            data = self.json("GET", f"{path}{sep}per_page={per_page}&page={page}")
            items = data[key] if key else data
            out.extend(items)
            if len(items) < per_page:
                return out
            page += 1

    # ---- account ----------------------------------------------------------
    def whoami(self) -> dict:
        r = self.request("GET", "/user")
        sc = r.headers.get("X-OAuth-Scopes")
        self.scopes = {x.strip() for x in sc.split(",") if x.strip()} if sc is not None else None
        return r.json()

    def missing_scopes(self) -> list[str]:
        """Classic tokens report scopes; fine-grained tokens do not (returns [] then)."""
        if self.scopes is None:
            return []
        return [s for s in ("repo", "workflow") if s not in self.scopes]

    # ---- repositories and files ------------------------------------------
    def repo(self, owner: str, name: str) -> Optional[dict]:
        return self.json("GET", f"/repos/{owner}/{name}", allow_404=True)

    def create_repo(self, owner: str, login: str, name: str, private: bool, description: str) -> dict:
        path = "/user/repos" if owner.lower() == login.lower() else f"/orgs/{owner}/repos"
        return self.json("POST", path, json={"name": name, "private": private, "description": description,
                                            "auto_init": True, "has_issues": False, "has_wiki": False})

    def get_file(self, owner: str, name: str, path: str, ref: Optional[str] = None) -> Optional[tuple[bytes, str]]:
        q = f"?ref={ref}" if ref else ""
        d = self.json("GET", f"/repos/{owner}/{name}/contents/{path}{q}", allow_404=True)
        if d is None or isinstance(d, list):
            return None
        return base64.b64decode(d["content"]), d["sha"]

    def put_file(self, owner: str, name: str, path: str, content: bytes, message: str,
                 sha: Optional[str] = None) -> None:
        body = {"message": message, "content": base64.b64encode(content).decode()}
        if sha:
            body["sha"] = sha
        for attempt in range(6):                  # a brand-new repo can answer 404/409 for a moment
            try:
                self.json("PUT", f"/repos/{owner}/{name}/contents/{path}", json=body)
                return
            except GitHubError as e:
                if e.status not in (404, 409) or attempt == 5:
                    raise
                time.sleep(2 + attempt * 2)

    def path_exists(self, owner: str, name: str, path: str, ref: Optional[str] = None) -> bool:
        q = f"?ref={ref}" if ref else ""
        return self.json("GET", f"/repos/{owner}/{name}/contents/{path}{q}", allow_404=True) is not None

    def latest_commit(self, owner: str, name: str) -> str:
        d = self.json("GET", f"/repos/{owner}/{name}/commits?per_page=1")
        return d[0]["sha"]

    def resolve_commit(self, owner: str, name: str, ref: str) -> str:
        return self.json("GET", f"/repos/{owner}/{name}/commits/{ref}")["sha"]

    # ---- secrets ----------------------------------------------------------
    def secret_exists(self, owner: str, name: str, secret: str) -> bool:
        return self.json("GET", f"/repos/{owner}/{name}/actions/secrets/{secret}", allow_404=True) is not None

    def set_secret(self, owner: str, name: str, secret: str, value: str) -> None:
        from nacl import encoding, public
        key = self.json("GET", f"/repos/{owner}/{name}/actions/secrets/public-key")
        box = public.SealedBox(public.PublicKey(key["key"].encode(), encoding.Base64Encoder()))
        enc = base64.b64encode(box.encrypt(value.encode())).decode()
        self.request("PUT", f"/repos/{owner}/{name}/actions/secrets/{secret}",
                     json={"encrypted_value": enc, "key_id": key["key_id"]})

    # ---- releases ---------------------------------------------------------
    def release_by_tag(self, owner: str, name: str, tag: str) -> Optional[dict]:
        return self.json("GET", f"/repos/{owner}/{name}/releases/tags/{tag}", allow_404=True)

    def list_releases(self, owner: str, name: str) -> list[dict]:
        return self.pages(f"/repos/{owner}/{name}/releases")

    def create_release(self, owner: str, name: str, tag: str, title: str, body: str) -> dict:
        return self.json("POST", f"/repos/{owner}/{name}/releases",
                         json={"tag_name": tag, "name": title, "body": body})

    def list_assets(self, owner: str, name: str, release_id: int) -> list[dict]:
        return self.pages(f"/repos/{owner}/{name}/releases/{release_id}/assets")

    def delete_asset(self, owner: str, name: str, asset_id: int) -> None:
        self.request("DELETE", f"/repos/{owner}/{name}/releases/assets/{asset_id}", ok=(204,), allow_404=True)

    def upload_asset(self, release: dict, asset_name: str, src, content_type: str = "application/octet-stream") -> dict:
        """`src` is bytes or a SliceReader. Not retried here: the caller owns the retry policy."""
        base = release["upload_url"].split("{")[0]
        r = self.s.post(base, params={"name": asset_name}, data=src,
                        headers={"Content-Type": content_type}, timeout=(30, 900))
        if r.status_code not in (200, 201):
            raise GitHubError(r.status_code, _explain(r), base)
        return r.json()

    def read_asset(self, owner: str, name: str, asset_id: int) -> bytes:
        r = self.request("GET", f"/repos/{owner}/{name}/releases/assets/{asset_id}",
                         headers={"Accept": "application/octet-stream"}, timeout=(30, 300))
        return r.content

    def download_asset(self, owner: str, name: str, asset: dict, dest: Path,
                       on_bytes: Optional[Callable[[int], None]] = None,
                       cancelled: Optional[Callable[[], bool]] = None, attempts: int = 8) -> None:
        """Download to `dest`, resuming a partial file with HTTP Range after any interruption."""
        size = int(asset["size"])
        dest = Path(dest)
        url = f"/repos/{owner}/{name}/releases/assets/{asset['id']}"
        last: Exception | None = None
        for attempt in range(attempts):
            have = dest.stat().st_size if dest.exists() else 0
            if have > size:
                dest.unlink()
                have = 0
            if have == size:
                return
            headers = {"Accept": "application/octet-stream"}
            if have:
                headers["Range"] = f"bytes={have}-"
            try:
                with self.s.get(self._url(url), headers=headers, stream=True, timeout=(30, 60)) as r:
                    if r.status_code == 416:
                        dest.unlink(missing_ok=True)
                        continue
                    if r.status_code not in (200, 206):
                        raise GitHubError(r.status_code, _explain(r), url)
                    if r.status_code == 200 and have:      # server ignored Range: start over
                        have = 0
                    with open(dest, "ab" if have else "wb") as f:
                        for chunk in r.iter_content(1 << 20):
                            if cancelled and cancelled():
                                raise Cancelled()
                            f.write(chunk)
                            if on_bytes:
                                on_bytes(len(chunk))
                if dest.stat().st_size == size:
                    return
                last = GitHubError(0, "Download ended early")
            except Cancelled:
                raise
            except GitHubError as e:
                if e.status and e.status < 500 and e.status != 429:
                    raise
                last = e
            except (requests.RequestException, OSError) as e:
                last = e
            time.sleep(min(2 ** attempt, 30))
        raise GitHubError(0, f"Download of {asset['name']} kept failing: {last}")

    # ---- actions ----------------------------------------------------------
    def dispatch(self, owner: str, name: str, workflow: str, ref: str, inputs: dict) -> None:
        for attempt in range(13):                 # a workflow file added moments ago is not dispatchable at once
            try:
                self.request("POST", f"/repos/{owner}/{name}/actions/workflows/{workflow}/dispatches",
                             json={"ref": ref, "inputs": inputs}, ok=(204, 200))
                return
            except GitHubError as e:
                if e.status != 404 or attempt == 12:
                    raise GitHubError(e.status, f"{e.message} (is {workflow} on the {ref} branch of {owner}/{name}?)", e.url)
                time.sleep(5)

    def list_runs(self, owner: str, name: str, workflow: str, limit: int = 20) -> list[dict]:
        d = self.json("GET", f"/repos/{owner}/{name}/actions/workflows/{workflow}/runs"
                             f"?event=workflow_dispatch&per_page={limit}")
        return d["workflow_runs"]

    def run(self, owner: str, name: str, run_id: int) -> dict:
        return self.json("GET", f"/repos/{owner}/{name}/actions/runs/{run_id}")

    def run_jobs(self, owner: str, name: str, run_id: int) -> list[dict]:
        return self.json("GET", f"/repos/{owner}/{name}/actions/runs/{run_id}/jobs?per_page=50")["jobs"]

    def cancel_run(self, owner: str, name: str, run_id: int) -> None:
        self.request("POST", f"/repos/{owner}/{name}/actions/runs/{run_id}/cancel", ok=(202, 200, 409))

    def job_log_tail(self, owner: str, name: str, job_id: int, lines: int = 40) -> str:
        try:
            r = self.request("GET", f"/repos/{owner}/{name}/actions/jobs/{job_id}/logs", timeout=(30, 120),
                             retries=1)
        except GitHubError:
            return ""
        text = re.sub(r"^\d{4}-\d\d-\d\dT[\d:.]+Z ", "", r.text, flags=re.M)
        return "\n".join(text.splitlines()[-lines:])


def _msg(r: requests.Response) -> str:
    try:
        return r.json().get("message", r.text[:200])
    except ValueError:
        return r.text[:200]


def _explain(r: requests.Response) -> str:
    m = _msg(r)
    if r.status_code == 401:
        return "The token was rejected (expired or mistyped)."
    if r.status_code == 403 and "resource not accessible" in m.lower():
        return f"{m}. The token is missing a permission (needs repo + workflow)."
    if r.status_code == 404:
        return f"Not found or no access ({m})."
    return m
