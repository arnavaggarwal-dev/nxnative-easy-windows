"""Settings and resume state, stored per user."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path

APP = "nxnative Easy Cloud"
# workflow default in the runner repo; used when the user pins the engine
PINNED_NXNATIVE = "581f9c1dbcee690b24f4e2a376ca51e2f4fa07b1"
UPSTREAM = ("seedds", "nxnative")


def config_dir() -> Path:
    if os.environ.get("NXCLOUD_HOME"):
        d = Path(os.environ["NXCLOUD_HOME"])
    elif sys.platform == "win32":
        d = Path(os.environ.get("APPDATA", Path.home())) / APP
    elif sys.platform == "darwin":
        d = Path.home() / "Library" / "Application Support" / APP
    else:
        d = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "nxnative-easy-cloud"
    d.mkdir(parents=True, exist_ok=True)
    return d


def default_output_dir() -> str:
    """Windows: prefer a non-system drive (IPAs are 10+ GB); elsewhere ~/nxnative-builds."""
    if sys.platform == "win32":
        system = os.environ.get("SystemDrive", "C:").upper()
        for letter in "EFGHDIJKL":
            root = f"{letter}:\\"
            if f"{letter}:" != system and os.path.isdir(root):
                return os.path.join(root, "nxnative-builds")
    return str(Path.home() / "nxnative-builds")


@dataclass
class Config:
    token: str = ""
    owner: str = ""                    # account that owns both repos (empty = the token's user)
    runner_repo: str = "nxnative-runner"
    build_repo: str = "nxnative-build"
    keys_path: str = ""
    game_path: str = ""
    dlc_path: str = ""
    output_dir: str = field(default_factory=default_output_dir)
    engine: str = "latest"             # latest | pinned | <40-hex commit>
    secret_fingerprints: dict = field(default_factory=dict)   # what we last stored, to avoid needless re-sets
    release_overrides: dict = field(default_factory=dict)     # title id -> existing input release tag

    def save(self) -> None:
        p = config_dir() / "config.json"
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(asdict(self), indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)       # holds the token
        except OSError:
            pass
        tmp.replace(p)

    @classmethod
    def load(cls) -> "Config":
        p = config_dir() / "config.json"
        c = cls()
        if p.exists():
            try:
                d = json.loads(p.read_text(encoding="utf-8"))
                names = {f.name for f in fields(cls)}
                for k, v in d.items():
                    if k in names:
                        setattr(c, k, v)
            except (OSError, ValueError):
                pass
        return c


def gh_cli_token() -> str:
    """The token of an existing `gh auth login`, if the GitHub CLI is installed."""
    exe = shutil.which("gh")
    if not exe:
        return ""
    try:
        r = subprocess.run([exe, "auth", "token"], capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


class State:
    """Remembers the build in flight so a closed app can resume watching/downloading it."""

    def __init__(self):
        self.path = config_dir() / "state.json"
        try:
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.data = {}

    def get(self) -> dict:
        return self.data.get("current", {})

    def set(self, **kw) -> None:
        cur = self.data.setdefault("current", {})
        cur.update(kw)
        self._write()

    def clear(self) -> None:
        self.data.pop("current", None)
        self._write()

    def _write(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, indent=2), encoding="utf-8")
        tmp.replace(self.path)
