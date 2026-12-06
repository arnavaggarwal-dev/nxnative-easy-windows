import pytest

from helpers import HEADER_KEY, make_keys, make_nsp
from nxcloud import switchfiles as sf


def test_classify():
    assert sf.classify_title_id(0x0100AAAA00000000) == ("base", 0x0100AAAA00000000)
    assert sf.classify_title_id(0x0100AAAA00000800) == ("update", 0x0100AAAA00000000)
    assert sf.classify_title_id(0x0100AAAA00001001) == ("dlc", 0x0100AAAA00000000)
    # DLC of games whose id has a high 'a' nibble (…A000 → …B001): bit 12 set, base is one page down
    assert sf.classify_title_id(0x01007EF00011F001) == ("dlc", 0x01007EF00011E000)


def test_keys(tmp_path):
    k = sf.load_keys(make_keys(tmp_path / "prod.keys"))
    assert k["header_key"] == HEADER_KEY and sf.check_keys(k) == []
    (tmp_path / "bad.keys").write_text("hello world\n")
    with pytest.raises(sf.KeysError):
        sf.load_keys(tmp_path / "bad.keys")
    assert "header_key is missing" in sf.check_keys({"master_key_00": b"x", "titlekek_00": b"y"})


@pytest.mark.parametrize("tid,kind", [(0x0100AAAA00000000, "base"), (0x0100AAAA00000800, "update"), (0x0100AAAA00001002, "dlc")])
def test_header_detection(tmp_path, tid, kind):
    p = make_nsp(tmp_path / "game.nsp", tid, filler=5000)        # no id in the file name: header only
    i = sf.inspect_package(p, HEADER_KEY)
    assert (i.kind, i.base_id, i.source) == (kind, "0100AAAA00000000", "header")


def test_filename_fallback_and_wrong_keys(tmp_path):
    p = make_nsp(tmp_path / "Game [0100AAAA00000800][v65536].nsp", 0x0100AAAA00000800)
    i = sf.inspect_package(p, bytes(32))                          # wrong key: header is garbage
    assert (i.kind, i.base_id, i.source, i.version) == ("update", "0100AAAA00000000", "filename", 65536)
    i = sf.inspect_package(p, None)
    assert i.source == "filename"
    q = tmp_path / "mystery.nsp"
    q.write_bytes(b"not an nsp")
    i = sf.inspect_package(q, HEADER_KEY)
    assert i.kind == "unknown" and "title ID" in i.note


def test_dlc_pack_with_several_metas(tmp_path):
    from helpers import meta_nca, pfs0
    p = tmp_path / "dlcpack.nsp"
    p.write_bytes(pfs0([("1.cnmt.nca", meta_nca(0x0100AAAA00001001)), ("2.cnmt.nca", meta_nca(0x0100AAAA00001002))]))
    i = sf.inspect_package(p, HEADER_KEY)
    assert i.kind == "dlc" and i.base_id == "0100AAAA00000000" and len(i.title_ids) == 2
