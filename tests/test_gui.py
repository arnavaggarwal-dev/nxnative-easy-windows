import os
import subprocess
import time

import pytest

tk = pytest.importorskip("tkinter")
from fake_github import FakeGitHub
from helpers import make_keys, make_nsp
from nxcloud import pipeline


def _display_ok():
    try:
        r = tk.Tk(); r.destroy(); return True
    except tk.TclError:
        return False


pytestmark = pytest.mark.skipif(not _display_ok(), reason="needs a display (run under xvfb-run)")


def pump(app, until, timeout=60):
    end = time.time() + timeout
    while time.time() < end and not until():
        app.update()
        time.sleep(0.02)
    app.update()
    assert until(), "timed out"


def test_app_builds_end_to_end(tmp_path, monkeypatch):
    from tkinter import messagebox
    shown = []
    monkeypatch.setattr(messagebox, "showerror", lambda *a, **k: shown.append(("err", a)))
    monkeypatch.setattr(messagebox, "showinfo", lambda *a, **k: shown.append(("info", a)))
    monkeypatch.setattr(messagebox, "askyesno", lambda *a, **k: shown.append(("done", a)) or False)
    monkeypatch.setattr(pipeline, "PART_SIZE", 1_000_000)
    fake = FakeGitHub()
    monkeypatch.setenv("NXCLOUD_API", fake.url)
    monkeypatch.setenv("NXCLOUD_HOME", str(tmp_path / "cfg"))
    game = tmp_path / "game"; game.mkdir()
    make_nsp(game / "g.nsp", 0x0100AAAA00000000, 1_500_000)
    keys = make_keys(tmp_path / "prod.keys")
    from nxcloud.gui import App
    app = App()
    app.ctx = None
    monkeypatch.setattr(pipeline.Ctx, "poll_seconds", 0.05, raising=False)
    app.v_token.set("tok")
    app._connect()
    pump(app, lambda: "alice" in app.v_acct.get())
    assert app.v_acct.get().startswith("✓")
    assert str(app.b_build.cget("state")) == "disabled"               # nothing chosen yet
    app.v_keys.set(str(keys)); app.v_game.set(str(game)); app.v_out.set(str(tmp_path / "out"))
    app.v_engine.set("Same as the workflow's pinned commit")
    pump(app, lambda: app.scan_ok)
    assert "0100AAAA00000000" in app.v_found.get() and "g.nsp" in app.v_found.get()
    assert str(app.b_build.cget("state")) == "normal"
    # speed the poll loop of the worker up
    orig = pipeline.Ctx.__init__
    def quick(self, *a, **k):
        orig(self, *a, **k); self.poll_seconds = 0.05
    monkeypatch.setattr(pipeline.Ctx, "__init__", quick)
    app._start_build()
    pump(app, lambda: not app._busy() and any(k == "done" for k, _ in shown), timeout=120)
    out = tmp_path / "out" / "Test Game.ipa"
    assert out.read_bytes() == fake.ipa_bytes
    assert all(app.stage_w[s][0].cget("text") == "✓" for s in pipeline.STAGES)
    assert [k for k, _ in shown if k == "err"] == []
    if os.environ.get("NXCLOUD_SHOT"):
        app.update(); time.sleep(0.3); app.update()
        subprocess.run(["import", "-window", "root", os.environ["NXCLOUD_SHOT"]], check=False)
    app.destroy()
    fake.close()
