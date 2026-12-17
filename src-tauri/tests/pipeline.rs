//! End-to-end: the real pipeline against a fake GitHub (tests/fake-server.ts, run by node).
use nxnative_easy::error::Error;
use nxnative_easy::github::{self, GitHub};
use nxnative_easy::pipeline::{self as P, Assets, Ctx, Job};
use nxnative_easy::store::{BuildState, Settings};
use nxnative_easy::switchfiles::xts_sector;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const BASE: u64 = 0x0100AAAA00000000;
const UPD: u64 = 0x0100AAAA00000800;
const DLC1: u64 = 0x0100AAAA00001001;
const OTHER_DLC: u64 = 0x0100BBBB00001001;
fn hk() -> Vec<u8> { (0u8..32).collect() }

// ---- builders for synthetic packages ----
fn meta_nca(tid: u64) -> Vec<u8> {
    let mut h = vec![0u8; 0x400];
    h[0x200..0x204].copy_from_slice(b"NCA3"); h[0x205] = 1; h[0x210..0x218].copy_from_slice(&tid.to_le_bytes());
    xts_sector(true, &hk(), 0, &mut h[..0x200]); xts_sector(true, &hk(), 1, &mut h[0x200..]);
    h.extend(std::iter::repeat(7u8).take(0x100));
    h
}
fn pfs0(entries: &[(&str, Vec<u8>)]) -> Vec<u8> {
    let mut strtab = vec![]; let mut offs = vec![];
    for (n, _) in entries { offs.push(strtab.len() as u32); strtab.extend(n.as_bytes()); strtab.push(0); }
    while strtab.len() % 0x20 != 0 { strtab.push(0); }
    let mut out = b"PFS0".to_vec();
    out.extend((entries.len() as u32).to_le_bytes()); out.extend((strtab.len() as u32).to_le_bytes()); out.extend([0u8; 4]);
    let mut pos = 0u64;
    for (i, (_, d)) in entries.iter().enumerate() { out.extend(pos.to_le_bytes()); out.extend((d.len() as u64).to_le_bytes()); out.extend(offs[i].to_le_bytes()); out.extend([0u8; 4]); pos += d.len() as u64; }
    out.extend(strtab);
    for (_, d) in entries { out.extend(d); }
    out
}
fn make_nsp(path: &Path, tid: u64, filler: usize) {
    let junk: Vec<u8> = (0..filler).map(|i| (i.wrapping_mul(2654435761) >> 7) as u8).collect();
    std::fs::write(path, pfs0(&[(&format!("{}.cnmt.nca", "a".repeat(32)), meta_nca(tid)), (&format!("{}.nca", "b".repeat(32)), junk)])).unwrap();
}
fn make_keys(path: &Path, crlf: bool) {
    let nl = if crlf { "\r\n" } else { "\n" };
    std::fs::write(path, format!("header_key = {}{nl}master_key_00 = {}{nl}titlekek_00 = {}{nl}", hex::encode(hk()), "11".repeat(16), "22".repeat(16))).unwrap();
}

// ---- the fake server ----
struct Fake { child: Child, _stdin: ChildStdin, url: String, ctl: String, http: reqwest::Client }
impl Fake {
    fn start() -> Fake {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.scratch/fake-server.mjs");
        assert!(script.exists(), "run `npm run build:fake` first");
        let mut child = Command::new("node").arg(script).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("node is needed for the tests");
        let stdin = child.stdin.take().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let v: Value = serde_json::from_str(&line).unwrap();
        Fake { child, _stdin: stdin, url: v["url"].as_str().unwrap().into(), ctl: v["ctl"].as_str().unwrap().into(), http: reqwest::Client::new() }
    }
    async fn cmd(&self, v: Value) -> Value { self.http.post(&self.ctl).json(&v).send().await.unwrap().json().await.unwrap() }
    async fn state(&self) -> Value { self.cmd(json!({"cmd": "state"})).await }
    async fn set(&self, v: Value) { let mut v = v; v["cmd"] = json!("set"); self.cmd(v).await; }
}
impl Drop for Fake { fn drop(&mut self) { let _ = self.child.kill(); } }

struct Env { fake: Fake, tmp: tempfile::TempDir, cfg: Settings, job: Job, saved: Arc<Mutex<BuildState>>, logs: Arc<Mutex<Vec<String>>>, cancel: Arc<AtomicBool> }
impl Env {
    fn ctx(&self) -> Ctx {
        let logs = self.logs.clone();
        Ctx { log: Arc::new(move |m| logs.lock().unwrap().push(m.into())), progress: Arc::new(|_, _, _| {}), cancelled: self.cancel.clone(), poll_ms: 30, name_for: Arc::new(|_| String::new()) }
    }
    async fn run(&mut self) -> Result<P::Outcome, Error> {
        let assets = Assets { workflow: std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../assets/ipa.yml.tmpl")).unwrap(), handheld: b"DM_OPMODE=0\n".to_vec() };
        let saved = self.saved.clone();
        let save = move |p: BuildState, clear: bool| { let mut s = saved.lock().unwrap(); if clear { *s = p } else { s.merge(&p) } };
        let ctx = self.ctx();
        P::run_build(&mut self.cfg, &self.job, &ctx, &assets, &save).await
    }
    async fn run_cloud(&mut self, title_id: &str) -> Result<P::Outcome, Error> {
        let assets = Assets { workflow: String::new(), handheld: vec![] };
        let saved = self.saved.clone();
        let save = move |p: BuildState, clear: bool| { let mut s = saved.lock().unwrap(); if clear { *s = p } else { s.merge(&p) } };
        let ctx = self.ctx();
        self.cfg.keys_path = self.job.keys_path.clone(); self.cfg.output_dir = self.job.output_dir.clone();
        P::run_cloud_build(&mut self.cfg, title_id, &ctx, &assets, &save).await
    }
}
async fn setup() -> (tokio::sync::MutexGuard<'static, ()>, Env) {
    let guard = SERIAL.lock().await;
    github::FAST.store(true, Ordering::Relaxed);
    P::PART_SIZE.store(1_000_000, Ordering::Relaxed);
    let fake = Fake::start();
    std::env::set_var("NXE_API", &fake.url);
    fake.set(json!({"supported": ["0100AAAA00000000"]})).await;
    let tmp = tempfile::tempdir().unwrap();
    let (game, dlc, out) = (tmp.path().join("game"), tmp.path().join("dlc"), tmp.path().join("out"));
    std::fs::create_dir(&game).unwrap(); std::fs::create_dir(&dlc).unwrap();
    make_nsp(&game.join("base.nsp"), BASE, 2_300_000); make_nsp(&game.join("upd.nsp"), UPD, 300_000);
    make_nsp(&dlc.join("dlc1.nsp"), DLC1, 100_000); make_nsp(&dlc.join("other.nsp"), OTHER_DLC, 1000);
    let keys = tmp.path().join("prod.keys"); make_keys(&keys, false);
    let cfg = Settings { token: "tok".into(), engine: "pinned".into(), ..Default::default() };
    let job = Job { keys_path: keys.to_string_lossy().into(), game_path: game.to_string_lossy().into(), dlc_path: dlc.to_string_lossy().into(), output_dir: out.to_string_lossy().into(), title_id: String::new(), allow_unprofiled: false };
    (guard, Env { fake, tmp, cfg, job, saved: Arc::new(Mutex::new(BuildState::default())), logs: Arc::new(Mutex::new(vec![])), cancel: Arc::new(AtomicBool::new(false)) })
}
fn tag_names(state: &Value, repo: &str) -> Vec<String> { state["releases"][repo].as_array().map(|a| a.iter().map(|r| r["tag"].as_str().unwrap().to_string()).collect()).unwrap_or_default() }
fn assets_of(state: &Value, repo: &str, tag: &str) -> Vec<(String, u64)> {
    state["releases"][repo].as_array().unwrap().iter().find(|r| r["tag"] == tag).unwrap()["assets"].as_array().unwrap().iter().map(|a| (a["name"].as_str().unwrap().to_string(), a["size"].as_u64().unwrap())).collect()
}

#[tokio::test]
async fn full_build_sets_up_uploads_builds_downloads_and_verifies() {
    let (_g, mut e) = setup().await;
    let r = e.run().await.expect("build");
    let st = e.fake.state().await;
    assert_eq!(st["repos"]["alice/nxnative-build"]["private"], true);
    assert_eq!(st["repos"]["alice/nxnative-runner"]["private"], false);
    let wf = st["repos"]["alice/nxnative-runner"]["workflow"].as_str().unwrap();
    assert!(wf.contains("GH_REPO: alice/nxnative-build") && !wf.contains("{{BUILD_REPO}}"));
    assert!(st["repos"]["alice/nxnative-runner"]["files"].as_array().unwrap().iter().any(|f| f == "handheld.txt"));
    assert!(st["secrets"]["alice/nxnative-runner"]["STORAGE_TOKEN"] == "tok");
    assert!(st["secrets"]["alice/nxnative-runner"]["PROD_KEYS"].as_str().unwrap().starts_with("header_key = "));
    // upload layout: f0 base (3 parts of <=1 MB), f1 update, f2 dlc1; other game's dlc skipped; files.tsv last
    let a = assets_of(&st, "alice/nxnative-build", "inputs-0100aaaa00000000");
    let names: Vec<&str> = a.iter().map(|x| x.0.as_str()).collect();
    assert!(names.contains(&"f0.part000") && names.contains(&"f0.part002") && names.contains(&"f1.part000") && names.contains(&"f2.part000") && names.contains(&"files.tsv"), "{names:?}");
    assert_eq!(names.last(), Some(&"files.tsv"));
    assert!(!names.iter().any(|n| n.starts_with("f3")));
    let d = &st["dispatches"][0];
    assert_eq!(d["game"], "0100AAAA00000000"); assert_eq!(d["release"], "inputs-0100aaaa00000000"); assert_eq!(d["nxnative"], P::PINNED_NXNATIVE);
    // the IPA is byte-exact (the fake cuts the first download mid-way, so this also proves Range resume)
    let bytes = std::fs::read(&r.path).unwrap();
    use sha2::{Digest, Sha256};
    assert_eq!(hex::encode(Sha256::digest(&bytes)), st["ipaSha"].as_str().unwrap());
    assert_eq!(PathBuf::from(&r.path).file_name().unwrap(), "Test Game.ipa");
    assert!(!PathBuf::from(&e.job.output_dir).join(format!(".nxcloud-{}", r.run_id)).exists());
    assert_eq!(e.saved.lock().unwrap().phase, "done");
}

#[tokio::test]
async fn a_second_build_reuses_the_upload_and_the_secrets() {
    let (_g, mut e) = setup().await;
    e.run().await.unwrap();
    let before = assets_of(&e.fake.state().await, "alice/nxnative-build", "inputs-0100aaaa00000000").len();
    e.logs.lock().unwrap().clear();
    e.run().await.unwrap();
    let st = e.fake.state().await;
    assert_eq!(assets_of(&st, "alice/nxnative-build", "inputs-0100aaaa00000000").len(), before);
    assert!(e.logs.lock().unwrap().iter().any(|l| l.contains("nothing to upload")));
    assert_eq!(st["dispatches"].as_array().unwrap().len(), 2);
    assert!(!e.logs.lock().unwrap().iter().any(|l| l.contains("Saving PROD_KEYS")));
    assert_eq!(tag_names(&st, "alice/nxnative-build").iter().filter(|t| t.starts_with("ipa-")).count(), 2);
}

#[tokio::test]
async fn rebuild_from_cloud_reuses_the_stored_files_without_local_ones() {
    let (_g, mut e) = setup().await;
    e.run().await.unwrap();
    let before = assets_of(&e.fake.state().await, "alice/nxnative-build", "inputs-0100aaaa00000000").len();
    std::fs::remove_dir_all(&e.job.game_path).unwrap(); std::fs::remove_dir_all(&e.job.dlc_path).unwrap();
    let r = e.run_cloud("0100AAAA00000000").await.expect("cloud build");
    let st = e.fake.state().await;
    assert_eq!(assets_of(&st, "alice/nxnative-build", "inputs-0100aaaa00000000").len(), before);
    assert_eq!(st["dispatches"][1]["release"], "inputs-0100aaaa00000000");
    assert_eq!(st["dispatches"][1]["game"], "0100AAAA00000000");
    use sha2::{Digest, Sha256};
    assert_eq!(hex::encode(Sha256::digest(std::fs::read(&r.path).unwrap())), st["ipaSha"].as_str().unwrap());
    assert_eq!(e.saved.lock().unwrap().phase, "done");
    assert!(matches!(e.run_cloud("0100BBBB00000000").await, Err(Error::Build(m)) if m.contains("No game files")));
}

#[tokio::test]
async fn windows_line_endings_in_prod_keys_are_normalised_before_upload() {
    let (_g, mut e) = setup().await;
    make_keys(Path::new(&e.job.keys_path), true);
    e.run().await.unwrap();
    let k = e.fake.state().await["secrets"]["alice/nxnative-runner"]["PROD_KEYS"].as_str().unwrap().to_string();
    assert!(!k.contains('\r') && k.contains("master_key_00"));
}

#[tokio::test]
async fn an_interrupted_upload_part_is_retried() {
    let (_g, mut e) = setup().await;
    e.fake.set(json!({"failUploadOnce": ["f0.part001"]})).await;
    e.run().await.expect("build after retry");
    assert!(e.logs.lock().unwrap().iter().any(|l| l.contains("f0.part001 interrupted")));
    let a = assets_of(&e.fake.state().await, "alice/nxnative-build", "inputs-0100aaaa00000000");
    assert_eq!(a.iter().find(|x| x.0 == "f0.part001").unwrap().1, 1_000_000);
}

#[tokio::test]
async fn a_failed_cloud_build_names_the_step_and_shows_the_log_tail() {
    let (_g, mut e) = setup().await;
    e.fake.set(json!({"failRun": true})).await;
    let err = e.run().await.unwrap_err().to_string();
    assert!(err.contains("Failed step: Build IPA") && err.contains("exit 1") && err.contains("Full log:"), "{err}");
}

#[tokio::test]
async fn games_without_an_nxnative_profile_are_refused_before_uploading() {
    let (_g, mut e) = setup().await;
    e.fake.set(json!({"supported": []})).await;
    let err = e.run().await.unwrap_err().to_string();
    assert!(err.contains("no game profile"), "{err}");
    assert!(tag_names(&e.fake.state().await, "alice/nxnative-build").is_empty());
    e.job.allow_unprofiled = true;
    e.run().await.expect("experimental build allowed");
}

#[tokio::test]
async fn a_public_storage_repo_is_never_used() {
    let (_g, mut e) = setup().await;
    e.fake.set(json!({"privateRepo": {"name": "nxnative-build", "private": false}})).await;
    let err = e.run().await.unwrap_err().to_string();
    assert!(err.contains("PUBLIC"), "{err}");
}

#[tokio::test]
async fn a_token_without_workflow_scope_is_explained() {
    let (_g, mut e) = setup().await;
    e.fake.set(json!({"scopes": "repo"})).await;
    let err = e.run().await.unwrap_err().to_string();
    assert!(err.contains("'workflow'"), "{err}");
    e.cfg.token = "wrong".into();
    let err = e.run().await.unwrap_err().to_string();
    assert!(err.contains("token was rejected"), "{err}");
}

#[tokio::test]
async fn stopping_cancels_cleanly() {
    let (_g, mut e) = setup().await;
    e.cancel.store(true, Ordering::Relaxed);
    assert!(matches!(e.run().await, Err(Error::Cancelled)));
}

#[tokio::test]
async fn cloud_builds_and_storage_are_listed() {
    let (_g, mut e) = setup().await;
    let r = e.run().await.unwrap();
    let gh = GitHub::new("tok").unwrap();
    let b = P::list_builds(&gh, "alice", "nxnative-build").await.unwrap();
    assert_eq!(b[0].run_id, r.run_id);
    let i = P::list_inputs(&gh, "alice", "nxnative-build").await.unwrap();
    assert_eq!(i[0].tag, "inputs-0100aaaa00000000"); assert!(i[0].bytes > 2_000_000);
}

// ---- scanning needs no server ----
#[test]
fn scan_picks_the_newest_update_and_skips_other_games_dlc() {
    let tmp = tempfile::tempdir().unwrap();
    let (game, dlc) = (tmp.path().join("g"), tmp.path().join("d")); std::fs::create_dir(&game).unwrap(); std::fs::create_dir(&dlc).unwrap();
    make_nsp(&game.join("Game [0100AAAA00000000][v0].nsp"), BASE, 10);
    make_nsp(&game.join("Upd [0100AAAA00000800][v65536].nsp"), UPD, 10);
    make_nsp(&game.join("Upd [0100AAAA00000800][v131072].nsp"), UPD, 11);
    make_nsp(&dlc.join("a.nsp"), DLC1, 10); make_nsp(&dlc.join("b.nsp"), OTHER_DLC, 10);
    let keys = tmp.path().join("prod.keys"); make_keys(&keys, false);
    let s = P::scan_inputs(keys.to_str().unwrap(), game.to_str().unwrap(), dlc.to_str().unwrap(), "", &|_| String::new()).unwrap();
    assert_eq!(s.title_id, "0100AAAA00000000");
    assert_eq!(s.packages.len(), 3);
    assert!(s.skipped.iter().any(|(p, why)| p.name.contains("v65536") && why == "older update"));
    assert!(s.skipped.iter().any(|(p, why)| p.name == "b.nsp" && why == "belongs to another game"));
}

#[test]
fn scan_reads_the_header_even_when_the_file_name_lies_and_asks_when_ambiguous() {
    let tmp = tempfile::tempdir().unwrap();
    let game = tmp.path().join("g"); std::fs::create_dir(&game).unwrap();
    make_nsp(&game.join("[0100FFFF00000000] liar.nsp"), BASE, 10);
    let keys = tmp.path().join("prod.keys"); make_keys(&keys, false);
    let s = P::scan_inputs(keys.to_str().unwrap(), game.to_str().unwrap(), "", "", &|_| String::new()).unwrap();
    assert_eq!(s.title_id, "0100AAAA00000000");
    make_nsp(&game.join("second.nsp"), 0x0100BBBB00000000, 10);
    assert!(matches!(P::scan_inputs(keys.to_str().unwrap(), game.to_str().unwrap(), "", "", &|_| String::new()), Err(Error::Ambiguous(v)) if v.len() == 2));
}

#[test]
fn scan_without_keys_falls_back_to_file_names_with_a_warning() {
    let tmp = tempfile::tempdir().unwrap();
    let game = tmp.path().join("g"); std::fs::create_dir(&game).unwrap();
    make_nsp(&game.join("Game [0100AAAA00000000][v0].nsp"), BASE, 10);
    let s = P::scan_inputs("", game.to_str().unwrap(), "", "", &|_| String::new()).unwrap();
    assert_eq!(s.title_id, "0100AAAA00000000");
    assert!(s.warnings.iter().any(|w| w.contains("No prod.keys yet")));
}

#[tokio::test]
async fn a_download_into_a_fresh_folder_survives_a_cut_connection() {
    let (_g, mut e) = setup().await;
    let r = e.run().await.unwrap();
    // second download of the same release into another folder works (and survives the mid-transfer cut again)
    e.fake.set(json!({"dropDownloadOnce": true})).await;
    let gh = GitHub::new("tok").unwrap();
    let out2 = e.tmp.path().join("out2");
    let p = P::download_ipa(&gh, "alice", "nxnative-build", r.run_id, out2.to_str().unwrap(), &e.ctx()).await.unwrap();
    assert_eq!(std::fs::read(&p).unwrap(), std::fs::read(&r.path).unwrap());
}
