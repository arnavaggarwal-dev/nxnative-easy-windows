import hashlib
import os
import threading

import pytest

from fake_github import FakeGitHub
from helpers import HEADER_KEY, make_keys, make_nsp
from nxcloud import pipeline
from nxcloud.config import Config, State
from nxcloud.ghapi import Cancelled
from nxcloud.pipeline import BuildError, Ctx, Job

BASE, UPD, DLC1 = 0x0100AAAA00000000, 0x0100AAAA00000800, 0x0100AAAA00001001
OTHER_DLC = 0x0100BBBB00001001


@pytest.fixture(autouse=True)
def small_parts(monkeypatch):
    monkeypatch.setattr(pipeline, "PART_SIZE", 1_000_000)


@pytest.fixture
def env(tmp_path, monkeypatch):
    fake = FakeGitHub()
    monkeypatch.setenv("NXCLOUD_API", fake.url)
    monkeypatch.setenv("NXCLOUD_HOME", str(tmp_path / "cfg"))
    game, dlc, out = tmp_path / "game", tmp_path / "dlc", tmp_path / "out"
    game.mkdir(); dlc.mkdir()
    make_nsp(game / "base.nsp", BASE, filler=2_300_000)
    make_nsp(game / "upd.nsp", UPD, filler=300_000)
    make_nsp(dlc / "dlc1.nsp", DLC1, filler=100_000)
    make_nsp(dlc / "other.nsp", OTHER_DLC, filler=1000)
    keys = make_keys(tmp_path / "prod.keys")
    cfg = Config(token="tok", output_dir=str(out))
    yield fake, cfg, Job(str(keys), str(game), str(dlc), str(out)), tmp_path
    fake.close()


def ctx(**kw):
    return Ctx(log=lambda m: None, poll_seconds=0.05, **kw)


def test_full_build(env):
    fake, cfg, job, tmp = env
    cfg.engine = "pinned"
    path = pipeline.run_build(cfg, job, ctx(), State())
    # setup created repos with the right visibility, the workflow and the secrets
    assert fake.repos["alice/nxnative-build"]["private"] is True
    assert fake.repos["alice/nxnative-runner"]["private"] is False
    wf = fake.repos["alice/nxnative-runner"]["files"][".github/workflows/ipa.yml"].decode()
    assert "GH_REPO: alice/nxnative-build" in wf and "{{BUILD_REPO}}" not in wf
    assert fake.repos["alice/nxnative-runner"]["files"]["handheld.txt"].startswith(b"# baked")
    assert fake.secrets["alice/nxnative-runner"]["PROD_KEYS"] == (tmp / "prod.keys").read_text()
    assert fake.secrets["alice/nxnative-runner"]["STORAGE_TOKEN"] == "tok"
    # the inputs release matches what ipa.yml expects: files.tsv + <id>.part*; the other game's DLC was left out
    rel = next(r for r in fake.releases["alice/nxnative-build"] if r["tag_name"] == "inputs-0100aaaa00000000")
    by = {a["name"]: fake.blobs[a["id"]] for a in rel["assets"]}
    rows = [l.split("\t") for l in by["files.tsv"].decode().splitlines()]
    assert [r[1] for r in rows] == ["base.nsp", "upd.nsp", "dlc1.nsp"]
    for fid, name, size in rows:
        parts = sorted(n for n in by if n.startswith(fid + ".part"))
        joined = b"".join(by[n] for n in parts)
        src = next(p for p in (tmp / "game" / name, tmp / "dlc" / name) if p.exists())
        assert joined == src.read_bytes() and len(joined) == int(size)
    assert len([n for n in by if n.startswith("f0.part")]) == 3
    # dispatch carries game / release / nxnative exactly as ipa.yml names them
    assert fake.dispatches == [{"game": "0100AAAA00000000", "release": "inputs-0100aaaa00000000",
                                "nxnative": pipeline.PINNED_NXNATIVE}]
    # the IPA was downloaded (through a redirect that must not see the token, with one cut-off) and joined
    assert path.name == "Test Game.ipa" and path.read_bytes() == fake.ipa_bytes
    assert not [p for p in path.parent.iterdir() if p.name.startswith(".nxcloud")]
    assert State().get()["phase"] == "done"


def test_second_run_reuses_uploads_and_secrets(env):
    fake, cfg, job, _ = env
    pipeline.run_build(cfg, job, ctx(), State())
    posts = lambda: sum(1 for l in fake.log if "/upload/releases/" in l)
    n = posts()
    fake.secrets["alice/nxnative-runner"]["PROD_KEYS"] = "changed-by-hand"
    out2 = job.output_dir + "2"
    job.output_dir = out2
    pipeline.run_build(cfg, job, ctx(), State())
    assert posts() == n                                    # nothing re-uploaded
    assert fake.secrets["alice/nxnative-runner"]["PROD_KEYS"] == "changed-by-hand"   # unchanged keys not re-sent


def test_legacy_input_release_is_reused(env):
    fake, cfg, job, tmp = env
    fake.repos["alice/nxnative-build"] = {"private": True, "files": {}, "default_branch": "main"}
    inputs = pipeline.scan_inputs(job.keys_path, job.game_path, job.dlc_path)
    assets, rows = {}, ""
    for i, p in enumerate(inputs.packages):               # made by the user's own uploader: different id style
        data = p.path.read_bytes()
        assets[f"file{i}.part00"] = data[:900_000]
        assets[f"file{i}.part01"] = data[900_000:]
        rows += f"file{i}\t{p.name}\t{len(data)}\n"
    assets["files.tsv"] = rows.encode()
    fake.add_release("alice/nxnative-build", "inputs", assets=assets)
    pipeline.run_build(cfg, job, ctx(), State())
    assert fake.dispatches[0]["release"] == "inputs"
    assert not any("/upload/releases/" in l for l in fake.log if "alice/nxnative-build" in l and "POST" in l)


def test_upload_survives_a_dropped_connection(env):
    fake, cfg, job, _ = env
    fake.fail_upload_once.add("f0.part001")
    pipeline.run_build(cfg, job, ctx(), State())
    rel = next(r for r in fake.releases["alice/nxnative-build"] if r["tag_name"].startswith("inputs-"))
    assert all(a["state"] == "uploaded" for a in rel["assets"])
    assert len([a for a in rel["assets"] if a["name"] == "f0.part001"]) == 1


def test_failed_build_reports_step_and_log(env):
    fake, cfg, job, _ = env
    fake.fail_run = True
    with pytest.raises(BuildError) as e:
        pipeline.run_build(cfg, job, ctx(), State())
    assert "Failed step: Build IPA" in str(e.value) and "no profile found" in str(e.value)


def test_game_without_profile_is_refused(env):
    fake, cfg, job, _ = env
    fake.supported.clear()
    with pytest.raises(BuildError, match="no game profile"):
        pipeline.run_build(cfg, job, ctx(), State())
    assert fake.dispatches == []
    job.allow_unprofiled = True
    pipeline.run_build(cfg, job, ctx(), State())
    assert len(fake.dispatches) == 1


def test_never_uploads_game_files_to_public_repo(env):
    fake, cfg, job, _ = env
    fake.repos["alice/nxnative-build"] = {"private": False, "files": {}, "default_branch": "main"}
    with pytest.raises(BuildError, match="PUBLIC"):
        pipeline.run_build(cfg, job, ctx(), State())
    assert not fake.releases.get("alice/nxnative-build")


def test_missing_token_scopes(env):
    fake, cfg, job, _ = env
    fake.scopes = "gist"
    with pytest.raises(BuildError, match="repo.*workflow"):
        pipeline.run_build(cfg, job, ctx(), State())


def test_bad_token(env):
    fake, cfg, job, _ = env
    cfg.token = "wrong"
    with pytest.raises(Exception, match="rejected"):
        pipeline.run_build(cfg, job, ctx(), State())


def test_two_games_in_one_folder_asks_which(env):
    fake, cfg, job, tmp = env
    make_nsp(tmp / "game" / "second.nsp", 0x0100CCCC00000000, filler=10)
    with pytest.raises(pipeline.AmbiguousGame) as e:
        pipeline.scan_inputs(job.keys_path, job.game_path, job.dlc_path)
    assert set(e.value.ids) == {"0100AAAA00000000", "0100CCCC00000000"}
    ok = pipeline.scan_inputs(job.keys_path, job.game_path, job.dlc_path, "0100CCCC00000000")
    assert [p.name for p in ok.packages] == ["second.nsp"]


def test_only_newest_update_is_uploaded(env):
    fake, cfg, job, tmp = env
    make_nsp(tmp / "game" / "Game [0100AAAA00000800][v65536].nsp", UPD, filler=10)
    make_nsp(tmp / "game" / "Game [0100AAAA00000800][v131072].nsp", UPD, filler=10)
    (tmp / "game" / "upd.nsp").unlink()
    got = pipeline.scan_inputs(job.keys_path, job.game_path, "")
    assert [p.version for p in got.packages if p.kind == "update"] == [131072]
    assert any(why == "older update" for _, why in got.skipped)


def test_download_resumes_after_interruption(env):
    fake, cfg, job, tmp = env
    pipeline.run_build(cfg, job, ctx(), State())
    run_id = fake.runs[-1]["id"]
    out = tmp / "resume"
    calls = {"n": 0}
    c = Ctx(log=lambda m: None, poll_seconds=0.05)

    def prog(stage, frac, text):
        calls["n"] += 1
        if calls["n"] == 3:
            c.cancel.set()
    c.progress = prog
    with pytest.raises(Cancelled):
        pipeline.download_ipa(__import__("nxcloud.ghapi", fromlist=["GitHub"]).GitHub("tok"), "alice", "nxnative-build", run_id, str(out), c)
    assert (out / f".nxcloud-{run_id}").exists()
    path = pipeline.download_ipa(__import__("nxcloud.ghapi", fromlist=["GitHub"]).GitHub("tok"), "alice", "nxnative-build", run_id, str(out), ctx())
    assert path.read_bytes() == fake.ipa_bytes


def test_checksum_mismatch_is_rejected(env):
    fake, cfg, job, tmp = env
    pipeline.run_build(cfg, job, ctx(), State())
    rel = next(r for r in fake.releases["alice/nxnative-build"] if r["tag_name"].startswith("ipa-"))
    sha = next(a for a in rel["assets"] if a["name"] == "ipa.sha256")
    fake.blobs[sha["id"]] = b"0" * 64 + b"  ../../evil.ipa\n"
    from nxcloud.ghapi import GitHub
    out = tmp / "bad"
    with pytest.raises(BuildError, match="does not match"):
        pipeline.download_ipa(GitHub("tok"), "alice", "nxnative-build", int(rel["tag_name"][4:]), str(out), ctx())
    assert not list(out.glob("*.ipa")) and not (tmp / "evil.ipa").exists()


def test_list_builds(env):
    fake, cfg, job, _ = env
    pipeline.run_build(cfg, job, ctx(), State())
    from nxcloud.ghapi import GitHub
    b = pipeline.list_builds(GitHub("tok"), "alice", "nxnative-build")
    assert len(b) == 1 and b[0]["title"].startswith("Test Game IPA")


def test_dispatch_waits_for_a_fresh_workflow(env, monkeypatch):
    """GitHub answers 404 for a workflow created seconds ago; the app must wait instead of failing."""
    import nxcloud.ghapi as g
    fake, cfg, job, _ = env
    monkeypatch.setattr(g.time, "sleep", lambda s: None)
    real, state = fake.dispatches, {"n": 0}
    orig = g.GitHub.request

    def flaky(self, method, path, **kw):
        if path.endswith("/dispatches") and state["n"] < 3:
            state["n"] += 1
            raise g.GitHubError(404, "Not Found", path)
        return orig(self, method, path, **kw)
    monkeypatch.setattr(g.GitHub, "request", flaky)
    pipeline.run_build(cfg, job, ctx(), State())
    assert state["n"] == 3 and len(real) == 1
