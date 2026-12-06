"""The whole cloud build as steps: setup -> scan -> upload -> build -> download.

Everything here is UI-agnostic; the GUI and the CLI both drive it through `Ctx`.
"""
from __future__ import annotations

import hashlib
import math
import os
import re
import shutil
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

from . import catalog
from .config import PINNED_NXNATIVE, UPSTREAM, Config, State
from .ghapi import Cancelled, GitHub, GitHubError, SliceReader
from .switchfiles import (PACKAGE_EXT, KeysError, PackageInfo, check_keys, inspect_package, load_keys)

WORKFLOW = "ipa.yml"
PART_SIZE = 1900 * 1024 * 1024          # GitHub allows 2 GiB per release asset; same split the workflow uses
STAGES = ["setup", "scan", "upload", "build", "download"]
STAGE_TITLES = {"setup": "Set up GitHub", "scan": "Read game files", "upload": "Upload to your private storage",
                "build": "Build on a Mac runner", "download": "Download the IPA"}


class BuildError(Exception):
    """A problem the user can act on; the message is shown as is."""


class AmbiguousGame(BuildError):
    def __init__(self, ids: dict[str, str]):
        super().__init__("These files belong to several games: " + ", ".join(
            f"{i} ({n})" if n else i for i, n in ids.items()) + ". Choose one.")
        self.ids = ids


@dataclass
class Ctx:
    log: Callable[[str], None] = print
    progress: Callable[[str, float, str], None] = lambda stage, frac, text: None   # frac -1 = unknown
    cancel: threading.Event = field(default_factory=threading.Event)
    poll_seconds: float = 30.0

    def check(self) -> None:
        if self.cancel.is_set():
            raise Cancelled()

    def cancelled(self) -> bool:
        return self.cancel.is_set()


def fmt_size(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n} B"


def fmt_time(sec: float) -> str:
    sec = int(sec)
    h, m = divmod(sec // 60, 60)
    return f"{h}h {m:02d}m" if h else f"{m}m {sec % 60:02d}s"


class Rate:
    """Bytes/second over a short window, for progress text."""

    def __init__(self):
        self.t0 = time.monotonic()
        self.samples: list[tuple[float, int]] = []

    def add(self, total: int) -> float:
        now = time.monotonic()
        self.samples.append((now, total))
        self.samples = [s for s in self.samples if now - s[0] <= 15]
        a, b = self.samples[0], self.samples[-1]
        return (b[1] - a[1]) / (b[0] - a[0]) if b[0] > a[0] else 0.0


# ---------------------------------------------------------------- setup ------
def ensure_setup(gh: GitHub, cfg: Config, keys_path: str, ctx: Ctx) -> tuple[str, str, str]:
    """Create/check the runner repo, storage repo, workflow and secrets. Returns (owner, runner, build)."""
    from .catalog import data_path
    ctx.progress("setup", -1, "Checking your GitHub account")
    me = gh.whoami()
    login = me["login"]
    miss = gh.missing_scopes()
    if miss:
        raise BuildError("The token lacks the " + " and ".join(f"'{m}'" for m in miss) +
                         " permission. Create a classic token with repo + workflow.")
    owner = cfg.owner or login
    ctx.log(f"Signed in as {login}; repositories live under {owner}")

    # storage repo: private, holds game files
    build = gh.repo(owner, cfg.build_repo)
    if build is None:
        ctx.log(f"Creating private storage repo {owner}/{cfg.build_repo}")
        build = gh.create_repo(owner, login, cfg.build_repo, True, "nxnative build storage (game files, IPAs)")
    if not build.get("private"):
        raise BuildError(f"{owner}/{cfg.build_repo} is PUBLIC. Game files must never be uploaded to a public "
                         "repository. Make it private on GitHub, or choose another storage repo name.")

    # runner repo: public, so macOS minutes are free
    runner = gh.repo(owner, cfg.runner_repo)
    if runner is None:
        ctx.log(f"Creating public runner repo {owner}/{cfg.runner_repo}")
        runner = gh.create_repo(owner, login, cfg.runner_repo, False,
                                "Runs nxnative IPA builds on GitHub's macOS runners")
    elif runner.get("private"):
        ctx.log("Note: the runner repo is private; macOS minutes are billed there (public repos are free).")
    wf_path = f".github/workflows/{WORKFLOW}"
    if gh.get_file(owner, cfg.runner_repo, wf_path) is None:
        ctx.log("Adding the ipa.yml workflow")
        text = data_path("ipa.yml.tmpl").read_text(encoding="utf-8").replace(
            "{{BUILD_REPO}}", f"{owner}/{cfg.build_repo}")
        gh.put_file(owner, cfg.runner_repo, wf_path, text.encode(), "Add nxnative IPA workflow")
    if gh.get_file(owner, cfg.runner_repo, "handheld.txt") is None:
        gh.put_file(owner, cfg.runner_repo, "handheld.txt", data_path("handheld.txt").read_bytes(),
                    "Add handheld-mode environment")

    # secrets (values are never printed)
    fp = cfg.secret_fingerprints
    tok_fp = hashlib.sha256(gh.token.encode()).hexdigest()[:16]
    have_tok = gh.secret_exists(owner, cfg.runner_repo, "STORAGE_TOKEN")
    # An existing STORAGE_TOKEN we did not create is left alone (it may be a narrower token you set up yourself).
    if not have_tok or (fp.get("STORAGE_TOKEN") and fp["STORAGE_TOKEN"] != tok_fp):
        ctx.log("Saving STORAGE_TOKEN so the runner can reach your private storage")
        gh.set_secret(owner, cfg.runner_repo, "STORAGE_TOKEN", gh.token)
        fp["STORAGE_TOKEN"] = tok_fp

    try:
        raw = Path(keys_path).read_bytes()
    except OSError as e:
        raise BuildError(f"Cannot read prod.keys: {e.strerror or e}")
    raw = raw.replace(b"\r\n", b"\n")      # Windows line endings would reach the macOS runner as stray \r
    if len(raw) > 48 * 1024:
        raise BuildError("prod.keys is larger than GitHub's 48 KB secret limit. Use a trimmed prod.keys.")
    keys_fp = hashlib.sha256(raw).hexdigest()[:16]
    if not gh.secret_exists(owner, cfg.runner_repo, "PROD_KEYS") or fp.get("PROD_KEYS") != keys_fp:
        ctx.log("Saving PROD_KEYS as an encrypted secret on the runner repo")
        gh.set_secret(owner, cfg.runner_repo, "PROD_KEYS", raw.decode("utf-8", "replace"))
    fp["PROD_KEYS"] = keys_fp
    cfg.owner = owner
    cfg.save()
    ctx.progress("setup", 1, "GitHub is ready")
    return owner, cfg.runner_repo, cfg.build_repo


# ----------------------------------------------------------------- scan ------
@dataclass
class Inputs:
    title_id: str
    name: str
    packages: list[PackageInfo]
    skipped: list[tuple[PackageInfo, str]]
    warnings: list[str]

    @property
    def total_bytes(self) -> int:
        return sum(p.size for p in self.packages)


def collect_packages(path: str) -> list[Path]:
    if not path:
        return []
    p = Path(path)
    if p.is_file():
        return [p] if p.suffix.lower() in PACKAGE_EXT else []
    if not p.is_dir():
        raise BuildError(f"Not found: {path}")
    out: list[Path] = []
    for root, dirs, files in os.walk(p):
        depth = len(Path(root).relative_to(p).parts)
        if depth >= 2:
            dirs[:] = []
        for fn in sorted(files):
            if Path(fn).suffix.lower() in PACKAGE_EXT and not fn.startswith("."):
                out.append(Path(root) / fn)
    return out


def scan_inputs(keys_path: str, game_path: str, dlc_path: str = "", title_id: str = "") -> Inputs:
    if not keys_path:
        raise BuildError("Choose your prod.keys file.")
    try:
        keys = load_keys(keys_path)
    except KeysError as e:
        raise BuildError(str(e))
    warnings = [f"prod.keys: {p}" for p in check_keys(keys)]
    hk = keys.get("header_key") if len(keys.get("header_key", b"")) == 32 else None

    game_files = collect_packages(game_path)
    dlc_files = [f for f in collect_packages(dlc_path) if f not in game_files]
    if not game_files:
        raise BuildError("No game files (.nsp .nsz .xci .xcz) found in the game location.")
    infos = [(inspect_package(f, hk), "game") for f in game_files] + [(inspect_package(f, hk), "dlc") for f in dlc_files]

    bases = {}
    for i, where in infos:
        if where == "game" and i.base_id:
            bases.setdefault(i.base_id, catalog.name_for(i.base_id))
    want = title_id.upper().strip()
    if want:
        if want not in bases and not any(i.base_id == want for i, _ in infos):
            raise BuildError(f"No file for title ID {want} was found.")
    elif len(bases) > 1:
        raise AmbiguousGame(bases)
    elif not bases:
        unreadable = [i.name for i, w in infos if w == "game" and not i.base_id]
        raise BuildError("Could not identify the game. " + (
            "Is prod.keys the right one? " if hk else "prod.keys has no header_key. ") +
            "Unreadable: " + ", ".join(unreadable[:3]))
    tid = want or next(iter(bases))

    keep: list[PackageInfo] = []
    skipped: list[tuple[PackageInfo, str]] = []
    for i, where in infos:
        if i.base_id == tid:
            keep.append(i)
        elif i.base_id:
            skipped.append((i, "belongs to another game"))
        elif where == "dlc":
            skipped.append((i, i.note or "not recognised"))
        else:
            raise BuildError(f"Could not identify {i.name} ({i.note}). Remove it from the game folder.")
    # only the newest update is needed
    upd = [i for i in keep if i.kind == "update"]
    if len(upd) > 1 and all(i.version is not None for i in upd):
        newest = max(upd, key=lambda i: i.version)
        for i in upd:
            if i is not newest:
                keep.remove(i)
                skipped.append((i, "older update"))
    if not any(i.kind == "base" for i in keep):
        raise BuildError("The base game file is missing (only updates/DLC were found for this title).")
    names = [i.name for i in keep]
    dup = {n for n in names if names.count(n) > 1}
    if dup:
        raise BuildError("Two files share the name " + ", ".join(sorted(dup)) + "; rename one.")
    if not any(i.source == "header" for i in keep) and hk:
        warnings.append("Title ID came from file names (headers were unreadable with this prod.keys).")
    order = {"base": 0, "update": 1, "dlc": 2}
    keep.sort(key=lambda i: (order.get(i.kind, 3), i.name))
    return Inputs(tid, catalog.name_for(tid), keep, skipped, warnings)


def check_engine_profile(gh: GitHub, sha: str, title_id: str) -> bool:
    return gh.path_exists(*UPSTREAM, f"dm/games/{title_id}", ref=sha)


def resolve_engine(gh: GitHub, engine: str) -> str:
    engine = (engine or "latest").strip()
    try:
        if engine == "latest":
            return gh.latest_commit(*UPSTREAM)
        if engine == "pinned":
            return PINNED_NXNATIVE
        return gh.resolve_commit(*UPSTREAM, engine)
    except GitHubError as e:
        raise BuildError(f"Could not look up the nxnative commit '{engine}': {e.message}")


# --------------------------------------------------------------- upload ------
@dataclass
class PlanFile:
    fid: str
    pkg: PackageInfo
    parts: list[tuple[str, int, int]]        # (asset name, offset, length)


def plan_upload(packages: list[PackageInfo]) -> list[PlanFile]:
    plan = []
    for n, p in enumerate(packages):
        fid = f"f{n}"
        count = max(1, math.ceil(p.size / PART_SIZE))
        if count > 999:
            raise BuildError(f"{p.name} is too large to split.")
        parts = [(f"{fid}.part{k:03d}", k * PART_SIZE, min(PART_SIZE, p.size - k * PART_SIZE)) for k in range(count)]
        plan.append(PlanFile(fid, p, parts))
    return plan


def files_tsv(plan: list[PlanFile]) -> bytes:
    return "".join(f"{pf.fid}\t{pf.pkg.name}\t{pf.pkg.size}\n" for pf in plan).encode()


def _parse_tsv(b: bytes) -> list[tuple[str, str, int]]:
    rows = []
    for line in b.decode("utf-8", "replace").splitlines():
        parts = line.split("\t")
        if len(parts) == 3 and parts[2].isdigit():
            rows.append((parts[0], parts[1], int(parts[2])))
    return rows


def find_reusable_release(gh: GitHub, owner: str, repo: str, plan: list[PlanFile], ctx: Ctx) -> Optional[str]:
    """An existing inputs release (e.g. made by upload-inputs.ps1) that already holds exactly these files."""
    want = sorted((pf.pkg.name, pf.pkg.size) for pf in plan)
    for rel in gh.list_releases(owner, repo):
        tag = rel["tag_name"]
        if not tag.startswith("inputs"):
            continue
        assets = gh.list_assets(owner, repo, rel["id"])
        tsv = next((a for a in assets if a["name"] == "files.tsv"), None)
        if not tsv:
            continue
        rows = _parse_tsv(gh.read_asset(owner, repo, tsv["id"]))
        if sorted((n, s) for _, n, s in rows) != want:
            continue
        ok = all(sum(a["size"] for a in assets if a["name"].startswith(fid + ".part") and a.get("state", "uploaded") == "uploaded") == size
                 for fid, _, size in rows)
        if ok:
            return tag
    return None


def upload_inputs(gh: GitHub, owner: str, repo: str, inputs: Inputs, ctx: Ctx) -> str:
    """Make sure a release holds the game files in the layout ipa.yml downloads. Returns the release tag."""
    plan = plan_upload(inputs.packages)
    ctx.progress("upload", -1, "Looking for files already in your storage")
    tag = find_reusable_release(gh, owner, repo, plan, ctx)
    if tag:
        ctx.log(f"Release '{tag}' already holds these files; nothing to upload.")
        ctx.progress("upload", 1, f"Already uploaded ({tag})")
        return tag
    tag = f"inputs-{inputs.title_id.lower()}"
    rel = gh.release_by_tag(owner, repo, tag)
    if rel is None:
        title = f"{inputs.name or inputs.title_id} inputs"
        rel = gh.create_release(owner, repo, tag, title, f"Game files for {inputs.title_id}, uploaded by nxnative Easy Cloud")
    assets = {a["name"]: a for a in gh.list_assets(owner, repo, rel["id"])}
    wanted = {name for pf in plan for name, _, _ in pf.parts}
    for name, a in list(assets.items()):                 # parts of an older file set are dead weight
        if re.fullmatch(r"f\d+\.part\d+", name) and name not in wanted:
            gh.delete_asset(owner, repo, a["id"])
            assets.pop(name)
    todo: list[tuple[PlanFile, str, int, int]] = []
    total = done = 0
    for pf in plan:
        for name, off, ln in pf.parts:
            total += ln
            a = assets.get(name)
            if a and a["size"] == ln and a.get("state", "uploaded") == "uploaded":
                done += ln
            else:
                todo.append((pf, name, off, ln))
    ctx.log(f"Uploading {fmt_size(total - done)} in {len(todo)} part(s) to {owner}/{repo}, release {tag}")
    rate = Rate()
    sent = [done]
    start_done = done

    def bump(n: int) -> None:
        sent[0] += n
        r = rate.add(sent[0])
        left = (total - sent[0]) / r if r > 0 else 0
        ctx.progress("upload", sent[0] / total if total else 1,
                     f"{fmt_size(sent[0])} of {fmt_size(total)}" + (f" · {fmt_size(r)}/s · {fmt_time(left)} left" if r else ""))

    bump(0)
    for pf, name, off, ln in todo:
        before_part = sent[0]
        for attempt in range(1, 5):
            ctx.check()
            stale = {a["name"]: a for a in gh.list_assets(owner, repo, rel["id"])}.get(name)
            if stale:
                gh.delete_asset(owner, repo, stale["id"])
            sent[0] = before_part
            reader = SliceReader(pf.pkg.path, off, ln, bump, ctx.cancelled)
            try:
                gh.upload_asset(rel, name, reader)
                break
            except Cancelled:
                raise
            except (GitHubError, OSError, __import__("requests").RequestException) as e:
                if isinstance(e, GitHubError) and e.status in (401, 403, 404, 422):
                    raise BuildError(f"GitHub refused the upload of {name}: {e.message}")
                if attempt == 4:
                    raise BuildError(f"Uploading {name} failed after 4 tries: {e}. Run it again to resume.")
                ctx.log(f"Upload of {name} interrupted ({e}); retrying…")
                time.sleep(5 * attempt)
            finally:
                reader.close()
    # files.tsv last: its presence means every part is there
    tsv = files_tsv(plan)
    old = {a["name"]: a for a in gh.list_assets(owner, repo, rel["id"])}.get("files.tsv")
    if old:
        gh.delete_asset(owner, repo, old["id"])
    gh.upload_asset(rel, "files.tsv", tsv, "text/tab-separated-values")
    ctx.progress("upload", 1, "Upload complete")
    return tag


# ---------------------------------------------------------------- build ------
def start_build(gh: GitHub, owner: str, runner: str, title_id: str, release: str, engine_sha: str,
                ctx: Ctx) -> dict:
    ctx.progress("build", -1, "Starting the build")
    repo = gh.repo(owner, runner)
    ref = repo["default_branch"]
    before = {r["id"] for r in gh.list_runs(owner, runner, WORKFLOW)}
    gh.dispatch(owner, runner, WORKFLOW, ref, {"game": title_id, "release": release, "nxnative": engine_sha})
    ctx.log(f"Dispatched {WORKFLOW}: game={title_id} release={release} nxnative={engine_sha[:10]}")
    for _ in range(60):
        ctx.check()
        for r in gh.list_runs(owner, runner, WORKFLOW):
            if r["id"] not in before:
                ctx.log(f"Run {r['id']}: {r['html_url']}")
                return r
        time.sleep(max(ctx.poll_seconds / 6, 0.05) if ctx.poll_seconds < 10 else 3)
    raise BuildError("GitHub accepted the request but no run appeared. Check the Actions tab of the runner repo.")


def watch_run(gh: GitHub, owner: str, runner: str, run_id: int, ctx: Ctx, started: Optional[float] = None) -> dict:
    t0 = started or time.time()
    last_step = None
    while True:
        ctx.check()
        run = gh.run(owner, runner, run_id)
        step_name = "Waiting for a macOS runner"
        jobs = []
        if run["status"] != "queued":
            jobs = gh.run_jobs(owner, runner, run_id)
            for j in jobs:
                for s in j.get("steps", []):
                    if s["status"] == "in_progress":
                        step_name = s["name"]
        elapsed = fmt_time(time.time() - t0)
        if run["status"] == "completed":
            if run["conclusion"] == "success":
                ctx.progress("build", 1, f"Build finished in {elapsed}")
                return run
            raise BuildError(_failure_text(gh, owner, runner, run, jobs))
        label = f"{step_name} · {elapsed}"
        if step_name != last_step:
            ctx.log(f"[{elapsed}] {step_name}")
            last_step = step_name
        ctx.progress("build", -1, label)
        _sleep(ctx, ctx.poll_seconds)


def _failure_text(gh: GitHub, owner: str, runner: str, run: dict, jobs: list[dict]) -> str:
    msg = f"The cloud build {run['conclusion']}."
    for j in jobs:
        for s in j.get("steps", []):
            if s.get("conclusion") == "failure":
                msg += f" Failed step: {s['name']}."
                tail = gh.job_log_tail(owner, runner, j["id"])
                if tail:
                    msg += "\n\nLast log lines:\n" + tail
                break
    return msg + f"\n\nFull log: {run['html_url']}"


def _sleep(ctx: Ctx, seconds: float) -> None:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        ctx.check()
        time.sleep(min(0.2, max(end - time.monotonic(), 0)))


# ------------------------------------------------------------- download ------
def _safe_ipa_name(raw: str, fallback: str) -> str:
    name = Path(raw.replace("\\", "/")).name
    name = re.sub(r'[<>:"|?*\x00-\x1f]', "_", name).strip(" .")
    if not name.lower().endswith(".ipa"):
        name = (name or fallback) + ".ipa"
    return name


def download_ipa(gh: GitHub, owner: str, build: str, run_id: int, out_dir: str, ctx: Ctx) -> Path:
    tag = f"ipa-{run_id}"
    ctx.progress("download", -1, f"Looking for release {tag}")
    rel = None
    for _ in range(12):
        rel = gh.release_by_tag(owner, build, tag)
        if rel:
            break
        ctx.check()
        _sleep(ctx, min(ctx.poll_seconds, 10))
    if not rel:
        raise BuildError(f"Release {tag} does not exist in {owner}/{build}.")
    assets = gh.list_assets(owner, build, rel["id"])
    sha_asset = next((a for a in assets if a["name"] == "ipa.sha256"), None)
    parts = sorted((a for a in assets if re.fullmatch(r"ipa\.part\w+", a["name"])), key=lambda a: a["name"])
    if not sha_asset or not parts:
        raise BuildError(f"Release {tag} is incomplete (ipa.sha256 or ipa.part* missing).")
    line = gh.read_asset(owner, build, sha_asset["id"]).decode("utf-8", "replace").strip().splitlines()[0]
    m = re.match(r"([0-9a-fA-F]{64})\s+\*?(.+)$", line)
    if not m:
        raise BuildError("ipa.sha256 is not in the expected format.")
    want_hash = m.group(1).lower()
    name = _safe_ipa_name(m.group(2), f"game-{run_id}")
    total = sum(a["size"] for a in parts)

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    work = out / f".nxcloud-{run_id}"
    work.mkdir(exist_ok=True)
    partial = work / (name + ".partial")
    progress_file = work / "joined.txt"
    joined_parts, joined_bytes = 0, 0
    if progress_file.exists() and partial.exists():
        try:
            joined_parts, joined_bytes = map(int, progress_file.read_text().split())
        except ValueError:
            joined_parts = joined_bytes = 0
        if partial.stat().st_size < joined_bytes or joined_parts > len(parts):
            joined_parts = joined_bytes = 0
    need = total - joined_bytes + PART_SIZE
    free = shutil.disk_usage(out).free
    if free < need:
        raise BuildError(f"Not enough free space in {out}: need about {fmt_size(need)}, have {fmt_size(free)}.")

    sha = hashlib.sha256()
    with open(partial, "ab") as f:
        f.truncate(joined_bytes)
    if joined_bytes:
        ctx.log(f"Resuming: {joined_parts} part(s) already joined")
        with open(partial, "rb") as f:
            left = joined_bytes
            while left:
                chunk = f.read(min(left, 1 << 22))
                sha.update(chunk)
                left -= len(chunk)
    done = [joined_bytes]
    rate = Rate()

    def bump(n: int) -> None:
        done[0] += n
        r = rate.add(done[0])
        ctx.progress("download", done[0] / total,
                     f"{fmt_size(done[0])} of {fmt_size(total)}" + (f" · {fmt_size(r)}/s · {fmt_time((total - done[0]) / r)} left" if r else ""))

    bump(0)
    for idx in range(joined_parts, len(parts)):
        a = parts[idx]
        piece = work / a["name"]
        have = piece.stat().st_size if piece.exists() else 0
        done[0] = joined_bytes + have
        gh.download_asset(owner, build, a, piece, bump, ctx.cancelled)
        with open(partial, "ab") as out_f, open(piece, "rb") as src:
            while True:
                chunk = src.read(1 << 22)
                if not chunk:
                    break
                sha.update(chunk)
                out_f.write(chunk)
        joined_bytes += a["size"]
        joined_parts = idx + 1
        done[0] = joined_bytes
        piece.unlink()
        progress_file.write_text(f"{joined_parts} {joined_bytes}")
    ctx.progress("download", 1, "Verifying checksum")
    if sha.hexdigest() != want_hash:
        shutil.rmtree(work, ignore_errors=True)
        raise BuildError("The downloaded IPA does not match its sha256. It was discarded; run Download again.")
    final = out / name
    if final.exists():
        final = out / f"{final.stem} (run {run_id}){final.suffix}"
    partial.replace(final)
    shutil.rmtree(work, ignore_errors=True)
    ctx.progress("download", 1, f"Saved {final.name} (sha256 verified)")
    ctx.log(f"Saved {final}")
    return final


def list_builds(gh: GitHub, owner: str, build: str) -> list[dict]:
    """Finished IPAs in storage, newest first."""
    out = []
    for r in gh.list_releases(owner, build):
        m = re.fullmatch(r"ipa-(\d+)", r["tag_name"])
        if m:
            out.append({"run_id": int(m.group(1)), "title": r.get("name") or r["tag_name"],
                        "created": r.get("created_at", ""), "note": (r.get("body") or "").strip()})
    out.sort(key=lambda x: x["run_id"], reverse=True)
    return out


# ------------------------------------------------------- orchestration -------
@dataclass
class Job:
    keys_path: str
    game_path: str
    dlc_path: str = ""
    output_dir: str = ""
    title_id: str = ""                   # only to choose between several games in one folder
    allow_unprofiled: bool = False


def run_build(cfg: Config, job: Job, ctx: Ctx, state: Optional[State] = None) -> Path:
    state = state or State()
    gh = GitHub(cfg.token)
    owner, runner, build = ensure_setup(gh, cfg, job.keys_path, ctx)
    ctx.check()

    ctx.progress("scan", -1, "Reading your game files")
    inputs = scan_inputs(job.keys_path, job.game_path, job.dlc_path, job.title_id)
    label = f"{inputs.name or 'Unknown game'} ({inputs.title_id})"
    ctx.log(f"Game: {label}")
    for p in inputs.packages:
        ctx.log(f"  {p.nice_kind:<9} {p.name}  {fmt_size(p.size)}")
    for p, why in inputs.skipped:
        ctx.log(f"  skipped   {p.name}: {why}")
    for w in inputs.warnings:
        ctx.log(f"Warning: {w}")
    engine = resolve_engine(gh, cfg.engine)
    ctx.log(f"nxnative commit {engine[:10]}")
    if not check_engine_profile(gh, engine, inputs.title_id) and not job.allow_unprofiled:
        raise BuildError(f"nxnative has no game profile for {label} at commit {engine[:10]}. Only games with a "
                         "profile (dm/games/<title id>) can build. Pick a newer nxnative commit or allow an "
                         "experimental build.")
    ctx.progress("scan", 1, f"{label}: {len(inputs.packages)} file(s), {fmt_size(inputs.total_bytes)}")
    ctx.check()

    state.clear()
    state.set(phase="upload", title_id=inputs.title_id, title=label, output_dir=job.output_dir, engine=engine,
              owner=owner, runner=runner, build=build)
    release = upload_inputs(gh, owner, build, inputs, ctx)
    state.set(phase="build", release=release)
    ctx.check()

    started = time.time()
    run = start_build(gh, owner, runner, inputs.title_id, release, engine, ctx)
    state.set(phase="build", run_id=run["id"], run_url=run["html_url"], started=started)
    watch_run(gh, owner, runner, run["id"], ctx, started)
    state.set(phase="download")
    path = download_ipa(gh, owner, build, run["id"], job.output_dir, ctx)
    state.set(phase="done", ipa=str(path))
    return path


def resume_build(cfg: Config, ctx: Ctx, state: Optional[State] = None) -> Path:
    state = state or State()
    cur = state.get()
    if cur.get("phase") not in ("build", "download") or not cur.get("run_id"):
        raise BuildError("There is no build to resume.")
    gh = GitHub(cfg.token)
    gh.whoami()
    owner, runner, build = cur["owner"], cur["runner"], cur["build"]
    for s in ("setup", "scan", "upload"):
        ctx.progress(s, 1, "done earlier")
    if cur["phase"] == "build":
        watch_run(gh, owner, runner, cur["run_id"], ctx, cur.get("started"))
        state.set(phase="download")
    path = download_ipa(gh, owner, build, cur["run_id"], cur["output_dir"], ctx)
    state.set(phase="done", ipa=str(path))
    return path
