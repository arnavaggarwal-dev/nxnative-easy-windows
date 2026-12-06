"""Games nxnative has a profile for (names from nxnative Easy's catalog, MIT)."""
from __future__ import annotations

import json
import sys
from functools import lru_cache
from pathlib import Path


def data_path(name: str) -> Path:
    base = Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
    for cand in (base / "nxcloud" / "data" / name, base / "data" / name, Path(__file__).parent / "data" / name):
        if cand.exists():
            return cand
    raise FileNotFoundError(name)


@lru_cache(maxsize=1)
def games() -> dict[str, dict]:
    d = json.loads(data_path("game-catalog.json").read_text(encoding="utf-8"))
    return {g["id"].upper(): g for g in d["games"]}


def name_for(title_id: str) -> str:
    g = games().get(title_id.upper())
    return g["name"] if g else ""


def in_catalog(title_id: str) -> bool:
    return title_id.upper() in games()
