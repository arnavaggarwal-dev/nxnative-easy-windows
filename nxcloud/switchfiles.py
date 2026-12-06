"""Identify Switch game packages locally (no Xcode, no .NET).

An NSP/NSZ is a PFS0 container. Its `*.cnmt.nca` (the "meta" content) carries the title ID in its
encrypted header; `header_key` from prod.keys decrypts that header. The title ID alone says what the
file is: a base game ends in 000, an update in 800, add-on content (DLC) has bit 12 set.
Where the header cannot be read (no keys, XCI, odd file) the `[0100...]` tag in the file name is used.
Key values are never logged or returned.
"""
from __future__ import annotations

import re
import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

PACKAGE_EXT = {".nsp", ".nsz", ".xci", ".xcz"}
_TID_RE = re.compile(r"\[(0[0-9A-Fa-f]{15})\]")
_VER_RE = re.compile(r"\[v(\d+)\]")


class KeysError(Exception):
    pass


def load_keys(path) -> dict[str, bytes]:
    keys: dict[str, bytes] = {}
    try:
        text = Path(path).read_text(encoding="utf-8", errors="replace")
    except OSError as e:
        raise KeysError(f"Cannot read the keys file: {e.strerror or e}") from None
    for line in text.splitlines():
        if "=" not in line or line.lstrip().startswith(("#", ";")):
            continue
        name, _, val = line.partition("=")
        name, val = name.strip().lower(), val.strip()
        if re.fullmatch(r"[0-9a-fA-F]+", val or "x") and len(val) % 2 == 0:
            keys[name] = bytes.fromhex(val)
    if not keys:
        raise KeysError("That file has no 'name = hexvalue' lines; it does not look like prod.keys.")
    return keys


def check_keys(keys: dict[str, bytes]) -> list[str]:
    """Human-readable problems with a prod.keys (names only, never values)."""
    problems = []
    if len(keys.get("header_key", b"")) != 32:
        problems.append("header_key is missing")
    if not any(k.startswith("master_key_") for k in keys):
        problems.append("no master_key_XX entries")
    if not any(k.startswith("titlekek_") for k in keys):
        problems.append("no titlekek_XX entries")
    return problems


def classify_title_id(tid: int) -> tuple[str, int]:
    """(kind, base game title id) for a title id."""
    low = tid & 0xFFF
    if tid & 0x1000:                       # add-on content: base id is the id with bit 12 cleared, low bits zero
        return "dlc", (tid & ~0xFFF) - 0x1000
    if low == 0x800:
        return "update", tid - 0x800
    if low == 0:
        return "base", tid
    return "unknown", tid & ~0xFFF


@dataclass
class PackageInfo:
    path: Path
    name: str
    size: int
    kind: str = "unknown"                  # base | update | dlc | unknown
    base_id: Optional[str] = None          # 16 hex digits, upper case
    title_ids: list[str] = field(default_factory=list)
    version: Optional[int] = None
    source: str = ""                       # "header" | "filename" | ""
    note: str = ""

    @property
    def nice_kind(self) -> str:
        return {"base": "Base game", "update": "Update", "dlc": "DLC"}.get(self.kind, "Unrecognised")


def _pfs0(f) -> list[tuple[str, int, int]]:
    f.seek(0)
    head = f.read(16)
    if len(head) < 16 or head[:4] != b"PFS0":
        raise ValueError("not a PFS0 container")
    count, strsize = struct.unpack("<II", head[4:12])
    if count > 4096 or strsize > 1 << 20:
        raise ValueError("implausible PFS0 header")
    ents = f.read(count * 0x18)
    strtab = f.read(strsize)
    base = 16 + count * 0x18 + strsize
    out = []
    for i in range(count):
        off, size, noff = struct.unpack_from("<QQI", ents, i * 0x18)
        end = strtab.find(b"\0", noff)
        name = strtab[noff:end if end >= 0 else None].decode("utf-8", "replace")
        out.append((name, base + off, size))
    return out


def _xts_sector(key: bytes, sector: int, data: bytes) -> bytes:
    # Nintendo's XTS: AES-128-XTS with the sector number as a BIG-endian tweak, 0x200-byte sectors.
    c = Cipher(algorithms.AES(key), modes.XTS(sector.to_bytes(16, "big"))).decryptor()
    return c.update(data) + c.finalize()


def nca_meta_title_id(f, offset: int, header_key: bytes) -> Optional[int]:
    """Title id of a meta NCA at `offset`, or None if the header does not decrypt to a meta NCA."""
    f.seek(offset)
    raw = f.read(0x400)
    if len(raw) < 0x400:
        return None
    hdr = _xts_sector(header_key, 0, raw[:0x200]) + _xts_sector(header_key, 1, raw[0x200:0x400])
    if hdr[0x200:0x204] not in (b"NCA3", b"NCA2"):
        return None
    if hdr[0x205] != 1:                    # content type 1 = meta
        return None
    return struct.unpack_from("<Q", hdr, 0x210)[0]


def inspect_package(path, header_key: Optional[bytes]) -> PackageInfo:
    p = Path(path)
    info = PackageInfo(path=p, name=p.name, size=p.stat().st_size)
    m = _VER_RE.search(p.name)
    if m:
        info.version = int(m.group(1))
    tids: list[int] = []
    if header_key and p.suffix.lower() in (".nsp", ".nsz"):
        try:
            with open(p, "rb") as f:
                for name, off, size in _pfs0(f):
                    if name.lower().endswith(".cnmt.nca"):
                        t = nca_meta_title_id(f, off, header_key)
                        if t is not None:
                            tids.append(t)
            if tids:
                info.source = "header"
        except (OSError, ValueError, struct.error):
            tids = []
    if not tids:
        m = _TID_RE.search(p.name)
        if m:
            tids = [int(m.group(1), 16)]
            info.source = "filename"
    if not tids:
        info.note = ("could not read its title ID" + ("" if header_key else " (needs prod.keys)"))
        return info
    kinds = {classify_title_id(t) for t in tids}
    bases = {b for _, b in kinds}
    kind_set = {k for k, _ in kinds}
    info.title_ids = [f"{t:016X}" for t in tids]
    if len(bases) > 1:
        info.kind, info.base_id, info.note = "unknown", None, "contains several different games"
        return info
    info.base_id = f"{next(iter(bases)):016X}"
    info.kind = next(iter(kind_set)) if len(kind_set) == 1 else ("base" if "base" in kind_set else "unknown")
    return info
