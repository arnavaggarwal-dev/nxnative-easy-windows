//! Identify Switch game packages locally (no Xcode, no .NET).
//!
//! An NSP/NSZ is a PFS0 container. Its `*.cnmt.nca` (the "meta" content) carries the title ID in its
//! encrypted header; `header_key` from prod.keys decrypts that header (AES-128-XTS, big-endian sector tweak).
//! The title ID alone says what the file is: a base game ends in 000, an update in 800, add-on content (DLC)
//! has bit 12 set. Where the header cannot be read the `[0100...]` tag in the file name is used.
//! Key values are never logged or returned.
use crate::error::{Error, Res};
use aes::cipher::KeyInit;
use aes::Aes128;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use xts_mode::Xts128;

pub const PACKAGE_EXT: [&str; 4] = ["nsp", "nsz", "xci", "xcz"];
pub fn is_package(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).map(|e| PACKAGE_EXT.contains(&e.to_lowercase().as_str())).unwrap_or(false)
}

pub type Keys = HashMap<String, Vec<u8>>;

pub fn load_keys(file: &Path) -> Res<Keys> {
    let text = std::fs::read_to_string(file).or_else(|_| std::fs::read(file).map(|b| String::from_utf8_lossy(&b).into_owned()))
        .map_err(|e| Error::build(format!("Cannot read the keys file: {}", e.kind())))?;
    let mut keys = Keys::new();
    for line in text.lines() {
        let t = line.trim_start();
        if !line.contains('=') || t.starts_with('#') || t.starts_with(';') { continue; }
        let (name, val) = line.split_once('=').unwrap();
        let (name, val) = (name.trim().to_lowercase(), val.trim());
        if !val.is_empty() && val.len() % 2 == 0 { if let Ok(b) = hex::decode(val) { keys.insert(name, b); } }
    }
    if keys.is_empty() { return Err(Error::build("That file has no 'name = hexvalue' lines; it does not look like prod.keys.")); }
    Ok(keys)
}

/// Human-readable problems with a prod.keys (names only, never values).
pub fn check_keys(keys: &Keys) -> Vec<String> {
    let mut p = vec![];
    if keys.get("header_key").map(|k| k.len()).unwrap_or(0) != 32 { p.push("header_key is missing".into()); }
    if !keys.keys().any(|k| k.starts_with("master_key_")) { p.push("no master_key_XX entries".into()); }
    if !keys.keys().any(|k| k.starts_with("titlekek_")) { p.push("no titlekek_XX entries".into()); }
    p
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind { Base, Update, Dlc, Unknown }
impl Kind {
    pub fn id(&self) -> &'static str { match self { Kind::Base => "base", Kind::Update => "update", Kind::Dlc => "dlc", Kind::Unknown => "unknown" } }
    pub fn label(&self) -> &'static str { match self { Kind::Base => "Base game", Kind::Update => "Update", Kind::Dlc => "DLC", Kind::Unknown => "Unrecognised" } }
}

pub fn classify_title_id(tid: u64) -> (Kind, u64) {
    let low = tid & 0xfff;
    if tid & 0x1000 != 0 { return (Kind::Dlc, (tid & !0xfff).wrapping_sub(0x1000)); } // add-on content
    if low == 0x800 { return (Kind::Update, tid - 0x800); }
    if low == 0 { return (Kind::Base, tid); }
    (Kind::Unknown, tid & !0xfff)
}

#[derive(Debug, Clone)]
pub struct PackageInfo {
    pub path: String, pub name: String, pub size: u64, pub kind: Kind,
    pub base_id: Option<String>, pub title_ids: Vec<String>, pub version: Option<u64>,
    pub source: &'static str, pub note: String,
}

struct Entry { name: String, offset: u64, #[allow(dead_code)] size: u64 }

fn read_pfs0(f: &mut std::fs::File) -> std::io::Result<Vec<Entry>> {
    let bad = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, m.to_string());
    let mut head = [0u8; 16];
    f.seek(SeekFrom::Start(0))?; f.read_exact(&mut head)?;
    if &head[0..4] != b"PFS0" { return Err(bad("not a PFS0 container")); }
    let count = u32::from_le_bytes(head[4..8].try_into().unwrap()) as usize;
    let strsize = u32::from_le_bytes(head[8..12].try_into().unwrap()) as usize;
    if count > 4096 || strsize > 1 << 20 { return Err(bad("implausible PFS0 header")); }
    let mut rest = vec![0u8; count * 0x18 + strsize];
    f.read_exact(&mut rest)?;
    let base = (16 + count * 0x18 + strsize) as u64;
    let strtab = &rest[count * 0x18..];
    let mut out = vec![];
    for i in 0..count {
        let e = &rest[i * 0x18..];
        let off = u64::from_le_bytes(e[0..8].try_into().unwrap());
        let size = u64::from_le_bytes(e[8..16].try_into().unwrap());
        let noff = u32::from_le_bytes(e[16..20].try_into().unwrap()) as usize;
        let end = strtab[noff.min(strtab.len())..].iter().position(|&b| b == 0).map(|p| p + noff).unwrap_or(strtab.len());
        out.push(Entry { name: String::from_utf8_lossy(&strtab[noff.min(strtab.len())..end]).into_owned(), offset: base + off, size });
    }
    Ok(out)
}

/// AES-128-XTS on one sector, Nintendo style: the sector number is a BIG-endian 16-byte tweak.
pub fn xts_sector(encrypt: bool, key: &[u8], sector: u64, data: &mut [u8]) {
    let c1 = Aes128::new_from_slice(&key[..16]).unwrap();
    let c2 = Aes128::new_from_slice(&key[16..32]).unwrap();
    let xts = Xts128::<Aes128>::new(c1, c2);
    let mut tweak = [0u8; 16];
    tweak[8..].copy_from_slice(&sector.to_be_bytes());
    if encrypt { xts.encrypt_area(data, 0x200.max(data.len()), 0, |_| tweak) } else { xts.decrypt_area(data, 0x200.max(data.len()), 0, |_| tweak) }
}

/// Title id of a meta NCA at `offset`, or None if its header does not decrypt to a meta NCA.
fn nca_meta_title_id(f: &mut std::fs::File, offset: u64, header_key: &[u8]) -> Option<u64> {
    let mut raw = [0u8; 0x400];
    f.seek(SeekFrom::Start(offset)).ok()?; f.read_exact(&mut raw).ok()?;
    xts_sector(false, header_key, 0, &mut raw[..0x200]);
    xts_sector(false, header_key, 1, &mut raw[0x200..]);
    let magic = &raw[0x200..0x204];
    if magic != b"NCA3" && magic != b"NCA2" { return None; }
    if raw[0x205] != 1 { return None; } // content type 1 = meta
    Some(u64::from_le_bytes(raw[0x210..0x218].try_into().unwrap()))
}

fn hex16(v: u64) -> String { format!("{v:016X}") }

fn tag_between<'a>(name: &'a str, re: &regex::Regex) -> Option<regex::Captures<'a>> { re.captures(name) }

pub fn inspect_package(file: &Path, header_key: Option<&[u8]>) -> Res<PackageInfo> {
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let size = std::fs::metadata(file)?.len();
    let mut info = PackageInfo { path: file.to_string_lossy().into_owned(), name: name.clone(), size, kind: Kind::Unknown, base_id: None, title_ids: vec![], version: None, source: "", note: String::new() };
    let tid_re = regex::Regex::new(r"\[(0[0-9A-Fa-f]{15})\]").unwrap();
    let ver_re = regex::Regex::new(r"\[v(\d+)\]").unwrap();
    if let Some(c) = tag_between(&name, &ver_re) { info.version = c[1].parse().ok(); }
    let mut tids: Vec<u64> = vec![];
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if let (Some(hk), "nsp" | "nsz") = (header_key, ext.as_str()) {
        if let Ok(mut f) = std::fs::File::open(file) {
            if let Ok(entries) = read_pfs0(&mut f) {
                for e in entries.iter().filter(|e| e.name.to_lowercase().ends_with(".cnmt.nca")) {
                    if let Some(t) = nca_meta_title_id(&mut f, e.offset, hk) { tids.push(t); }
                }
            }
        }
        if !tids.is_empty() { info.source = "header"; }
    }
    if tids.is_empty() {
        if let Some(c) = tag_between(&name, &tid_re) { if let Ok(t) = u64::from_str_radix(&c[1], 16) { tids = vec![t]; info.source = "filename"; } }
    }
    if tids.is_empty() {
        info.note = format!("could not read its title ID{}", if header_key.is_some() { "" } else { " (needs prod.keys)" });
        return Ok(info);
    }
    let kinds: Vec<(Kind, u64)> = tids.iter().map(|t| classify_title_id(*t)).collect();
    let mut bases: Vec<u64> = kinds.iter().map(|k| k.1).collect(); bases.sort(); bases.dedup();
    info.title_ids = tids.iter().map(|t| hex16(*t)).collect();
    if bases.len() > 1 { info.note = "contains several different games".into(); return Ok(info); }
    info.base_id = Some(hex16(bases[0]));
    let mut ks: Vec<Kind> = kinds.iter().map(|k| k.0).collect(); ks.dedup();
    info.kind = if ks.iter().all(|k| *k == ks[0]) { ks[0] } else if ks.contains(&Kind::Base) { Kind::Base } else { Kind::Unknown };
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn header_key() -> Vec<u8> { (0u8..32).collect() }

    #[test]
    fn xts_matches_independent_implementation() {
        let mut d: Vec<u8> = (0..0x200).map(|i| ((i * 7 + 3) % 256) as u8).collect();
        let orig = d.clone();
        xts_sector(true, &header_key(), 5, &mut d);
        assert_eq!(hex::encode(&d[..48]), "c25ab09cbee1d8c56df6577b2559ab16d8a8848f6b5eac0162f7fd5c0d53ffa74000b534acf2cc5a43a044cdacd124bf");
        assert_eq!(hex::encode(&d[d.len() - 32..]), "22f1f46f11801bc4084120c02d2616fea94aa362775bee433a7879d457818134");
        xts_sector(false, &header_key(), 5, &mut d);
        assert_eq!(d, orig);
    }

    #[test]
    fn classifies_base_update_dlc() {
        assert_eq!(classify_title_id(0x0100AAAA00000000), (Kind::Base, 0x0100AAAA00000000));
        assert_eq!(classify_title_id(0x0100AAAA00000800), (Kind::Update, 0x0100AAAA00000000));
        assert_eq!(classify_title_id(0x0100AAAA00001001), (Kind::Dlc, 0x0100AAAA00000000));
        assert_eq!(classify_title_id(0x01007EF00011F001), (Kind::Dlc, 0x01007EF00011E000));
    }
}
