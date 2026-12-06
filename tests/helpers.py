import os
import struct
from pathlib import Path

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

HEADER_KEY = bytes(range(32))


def _enc(key, sector, data):
    e = Cipher(algorithms.AES(key), modes.XTS(sector.to_bytes(16, "big"))).encryptor()
    return e.update(data) + e.finalize()


def meta_nca(title_id: int, key=HEADER_KEY, content_type=1) -> bytes:
    h = bytearray(0x400)
    h[0x200:0x204] = b"NCA3"
    h[0x205] = content_type
    struct.pack_into("<Q", h, 0x210, title_id)
    return _enc(key, 0, bytes(h[:0x200])) + _enc(key, 1, bytes(h[0x200:])) + os.urandom(0x100)


def pfs0(entries: list[tuple[str, bytes]]) -> bytes:
    strtab = b""
    offs = []
    for n, _ in entries:
        offs.append(len(strtab))
        strtab += n.encode() + b"\0"
    while len(strtab) % 0x20:
        strtab += b"\0"
    hdr = b"PFS0" + struct.pack("<III", len(entries), len(strtab), 0)
    pos = 0
    table = b""
    for (n, d), so in zip(entries, offs):
        table += struct.pack("<QQII", pos, len(d), so, 0)
        pos += len(d)
    return hdr + table + strtab + b"".join(d for _, d in entries)


def make_nsp(path: Path, title_id: int, filler: int = 0, key=HEADER_KEY) -> Path:
    path.write_bytes(pfs0([("a" * 32 + ".cnmt.nca", meta_nca(title_id, key)),
                           ("b" * 32 + ".nca", os.urandom(filler))]))
    return path


def make_keys(path: Path, header_key=HEADER_KEY) -> Path:
    path.write_text(f"header_key = {header_key.hex()}\nmaster_key_00 = {'11' * 16}\ntitlekek_00 = {'22' * 16}\n")
    return path
