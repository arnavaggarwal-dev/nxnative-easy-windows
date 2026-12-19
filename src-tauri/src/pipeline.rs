//! The whole cloud build as steps: setup -> scan -> upload -> build -> download.
//! UI-agnostic: the app drives it through `Ctx`.
use crate::error::{Error, Res};
use crate::github::{sleep_ms, GitHub, Hooks, Src, FAST};
use crate::store::{BuildState, Settings};
use crate::switchfiles::{check_keys, inspect_package, is_package, load_keys, Kind, PackageInfo};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const WORKFLOW: &str = "ipa.yml";
pub const UPSTREAM: (&str, &str) = ("seedds", "nxnative");
/// the runner workflow's default
pub const PINNED_NXNATIVE: &str = "581f9c1dbcee690b24f4e2a376ca51e2f4fa07b1";
pub static PART_SIZE: AtomicU64 = AtomicU64::new(1900 * 1024 * 1024); // GitHub allows 2 GiB per asset; same split the workflow uses

#[derive(Clone)]
pub struct Ctx {
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    /// frac -1 = unknown
    pub progress: Arc<dyn Fn(&str, f64, &str) + Send + Sync>,
    pub cancelled: Arc<AtomicBool>,
    pub poll_ms: u64,
    pub name_for: Arc<dyn Fn(&str) -> String + Send + Sync>,
}
impl Ctx {
    pub fn log(&self, m: &str) { (self.log)(m) }
    pub fn progress(&self, stage: &str, frac: f64, text: &str) { (self.progress)(stage, frac, text) }
    pub fn check(&self) -> Res<()> { if self.cancelled.load(Ordering::Relaxed) { Err(Error::Cancelled) } else { Ok(()) } }
    pub async fn nap(&self, ms: u64) -> Res<()> {
        let end = Instant::now() + std::time::Duration::from_millis(ms);
        while Instant::now() < end { self.check()?; sleep_ms(200.min(end.saturating_duration_since(Instant::now()).as_millis() as u64).max(1)).await; }
        Ok(())
    }
    fn hooks(&self, on_bytes: Option<Arc<dyn Fn(u64) + Send + Sync>>) -> Hooks {
        let c = self.cancelled.clone();
        Hooks { on_bytes, cancelled: Some(Arc::new(move || c.load(Ordering::Relaxed))) }
    }
}

pub fn fmt_size(mut n: f64) -> String {
    let u = ["B", "KB", "MB", "GB", "TB"];
    let mut i = 0;
    while n >= 1024.0 && i < u.len() - 1 { n /= 1024.0; i += 1; }
    if i == 0 { format!("{} B", n.round() as u64) } else { format!("{:.1} {}", n, u[i]) }
}
pub fn fmt_time(sec: f64) -> String {
    let sec = sec.max(0.0).floor() as u64;
    let (h, m) = (sec / 3600, (sec % 3600) / 60);
    if h > 0 { format!("{h}h {m:02}m") } else { format!("{m}m {:02}s", sec % 60) }
}
struct Rate(VecDeque<(f64, f64)>);
impl Rate {
    fn new() -> Self { Rate(VecDeque::new()) }
    fn add(&mut self, total: f64) -> f64 {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64();
        self.0.push_back((now, total));
        while self.0.front().map(|x| now - x.0 > 15.0).unwrap_or(false) { self.0.pop_front(); }
        let (a, b) = (self.0.front().unwrap(), self.0.back().unwrap());
        if b.0 > a.0 { (b.1 - a.1) / (b.0 - a.0) } else { 0.0 }
    }
}
fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64 }
fn s<'a>(v: &'a Value, k: &str) -> &'a str { v[k].as_str().unwrap_or("") }
fn id(v: &Value) -> u64 { v["id"].as_u64().unwrap_or(0) }

pub struct Assets { pub workflow: String, pub handheld: Vec<u8> }
pub struct Setup { pub owner: String, pub runner: String, pub build: String, pub login: String }

// ------------------------------------------------------------ setup ------
pub async fn ensure_setup(gh: &GitHub, cfg: &mut Settings, keys_path: &str, ctx: &Ctx, assets: &Assets) -> Res<Setup> {
    ctx.progress("setup", -1.0, "Checking your GitHub account");
    let me = gh.whoami().await?;
    let login = s(&me, "login").to_string();
    let miss = gh.missing_scopes();
    if !miss.is_empty() {
        return Err(Error::build(format!("The token lacks the {} permission. Create a classic token with repo + workflow.", miss.iter().map(|m| format!("'{m}'")).collect::<Vec<_>>().join(" and "))));
    }
    let owner = if cfg.owner.is_empty() { login.clone() } else { cfg.owner.clone() };
    ctx.log(&format!("Signed in as {login}; repositories live under {owner}"));

    // storage repo: private, holds game files
    let mut build = gh.repo(&owner, &cfg.build_repo).await?;
    if build.is_null() {
        ctx.log(&format!("Creating private storage repo {owner}/{}", cfg.build_repo));
        build = gh.create_repo(&owner, &login, &cfg.build_repo, true, "nxnative build storage (game files, IPAs)").await?;
    }
    if build["private"].as_bool() != Some(true) {
        return Err(Error::build(format!("{owner}/{} is PUBLIC. Game files must never be uploaded to a public repository. Make it private on GitHub, or choose another storage repo name.", cfg.build_repo)));
    }

    // runner repo: public, so macOS minutes are free
    let runner = gh.repo(&owner, &cfg.runner_repo).await?;
    if runner.is_null() {
        ctx.log(&format!("Creating public runner repo {owner}/{}", cfg.runner_repo));
        gh.create_repo(&owner, &login, &cfg.runner_repo, false, "Runs nxnative IPA builds on GitHub's macOS runners").await?;
    } else if runner["private"].as_bool() == Some(true) {
        ctx.log("Note: the runner repo is private; macOS minutes are billed there (public repos are free).");
    }
    let wf_path = format!(".github/workflows/{WORKFLOW}");
    if gh.get_file(&owner, &cfg.runner_repo, &wf_path, None).await?.is_none() {
        ctx.log("Adding the ipa.yml workflow");
        let text = assets.workflow.replace("{{BUILD_REPO}}", &format!("{owner}/{}", cfg.build_repo));
        gh.put_file(&owner, &cfg.runner_repo, &wf_path, text.as_bytes(), "Add nxnative IPA workflow").await?;
    }
    if gh.get_file(&owner, &cfg.runner_repo, "handheld.txt", None).await?.is_none() {
        gh.put_file(&owner, &cfg.runner_repo, "handheld.txt", &assets.handheld, "Add handheld-mode environment").await?;
    }

    // secrets (values are never printed)
    let tok_fp = hex::encode(Sha256::digest(gh.token.as_bytes()))[..16].to_string();
    let have_tok = gh.secret_exists(&owner, &cfg.runner_repo, "STORAGE_TOKEN").await?;
    // An existing STORAGE_TOKEN we did not create is left alone (it may be a narrower token you set up yourself).
    let known = cfg.secret_fingerprints.get("STORAGE_TOKEN").cloned();
    if !have_tok || known.map(|k| k != tok_fp).unwrap_or(false) {
        ctx.log("Saving STORAGE_TOKEN so the runner can reach your private storage");
        gh.set_secret(&owner, &cfg.runner_repo, "STORAGE_TOKEN", &gh.token).await?;
        cfg.secret_fingerprints.insert("STORAGE_TOKEN".into(), tok_fp);
    }
    let raw = std::fs::read(keys_path).map_err(|e| Error::build(format!("Cannot read prod.keys: {}", e.kind())))?;
    let text = String::from_utf8_lossy(&raw).replace("\r\n", "\n"); // Windows line endings would reach the macOS runner as stray \r
    if text.len() > 48 * 1024 { return Err(Error::build("prod.keys is larger than GitHub's 48 KB secret limit. Use a trimmed prod.keys.")); }
    let keys_fp = hex::encode(Sha256::digest(text.as_bytes()))[..16].to_string();
    if !gh.secret_exists(&owner, &cfg.runner_repo, "PROD_KEYS").await? || cfg.secret_fingerprints.get("PROD_KEYS") != Some(&keys_fp) {
        ctx.log("Saving PROD_KEYS as an encrypted secret on the runner repo");
        gh.set_secret(&owner, &cfg.runner_repo, "PROD_KEYS", &text).await?;
    }
    cfg.secret_fingerprints.insert("PROD_KEYS".into(), keys_fp);
    cfg.owner = owner.clone();
    ctx.progress("setup", 1.0, "GitHub is ready");
    Ok(Setup { owner, runner: cfg.runner_repo.clone(), build: cfg.build_repo.clone(), login })
}

// ------------------------------------------------------------- scan ------
pub struct Inputs { pub title_id: String, pub name: String, pub packages: Vec<PackageInfo>, pub skipped: Vec<(PackageInfo, String)>, pub warnings: Vec<String>, pub total_bytes: u64 }

pub fn collect_packages(p: &str) -> Res<Vec<PathBuf>> {
    if p.is_empty() { return Ok(vec![]); }
    let path = Path::new(p);
    let md = std::fs::metadata(path).map_err(|_| Error::build(format!("Not found: {p}")))?;
    if md.is_file() { return Ok(if is_package(path) { vec![path.to_path_buf()] } else { vec![] }); }
    let mut out = vec![];
    fn walk(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut es: Vec<_> = rd.flatten().collect();
        es.sort_by_key(|e| e.file_name());
        for e in es {
            let full = e.path();
            let name = e.file_name().to_string_lossy().into_owned();
            if full.is_dir() { if depth < 1 { walk(&full, depth + 1, out); } }
            else if !name.starts_with('.') && is_package(&full) { out.push(full); }
        }
    }
    walk(path, 0, &mut out);
    Ok(out)
}

pub fn scan_inputs(keys_path: &str, game_path: &str, dlc_path: &str, title_id: &str, name_for: &dyn Fn(&str) -> String) -> Res<Inputs> {
    let mut warnings = vec![];
    let mut header_key: Option<Vec<u8>> = None;
    if !keys_path.is_empty() {
        let keys = load_keys(Path::new(keys_path))?;
        warnings.extend(check_keys(&keys).into_iter().map(|p| format!("prod.keys: {p}")));
        header_key = keys.get("header_key").filter(|k| k.len() == 32).cloned();
    } else { warnings.push("No prod.keys yet: the title was read from file names only.".into()); }

    let game_files = collect_packages(game_path)?;
    let dlc_files: Vec<PathBuf> = collect_packages(dlc_path)?.into_iter().filter(|f| !game_files.contains(f)).collect();
    if game_files.is_empty() { return Err(Error::build("No game files (.nsp .nsz .xci .xcz) found in the game location.")); }
    let mut infos: Vec<(PackageInfo, bool)> = vec![]; // (info, is_game)
    for f in &game_files { infos.push((inspect_package(f, header_key.as_deref())?, true)); }
    for f in &dlc_files { infos.push((inspect_package(f, header_key.as_deref())?, false)); }

    let mut bases: BTreeMap<String, String> = BTreeMap::new();
    for (i, g) in &infos { if *g { if let Some(b) = &i.base_id { bases.entry(b.clone()).or_insert_with(|| name_for(b)); } } }
    let want = title_id.trim().to_uppercase();
    if !want.is_empty() {
        if !bases.contains_key(&want) && !infos.iter().any(|(i, _)| i.base_id.as_deref() == Some(want.as_str())) { return Err(Error::build(format!("No file for title ID {want} was found."))); }
    } else if bases.len() > 1 { return Err(Error::Ambiguous(bases.into_iter().collect())); }
    else if bases.is_empty() {
        let unreadable: Vec<&str> = infos.iter().filter(|(i, g)| *g && i.base_id.is_none()).map(|(i, _)| i.name.as_str()).take(3).collect();
        return Err(Error::build(format!("Could not identify the game. {}Unreadable: {}",
            if header_key.is_some() { "Is prod.keys the right one? " } else { "Choose prod.keys, or put the title ID in the file name like [0100…]. " }, unreadable.join(", "))));
    }
    let tid = if !want.is_empty() { want } else { bases.keys().next().unwrap().clone() };

    let mut keep: Vec<PackageInfo> = vec![]; let mut skipped: Vec<(PackageInfo, String)> = vec![];
    for (i, g) in infos {
        if i.base_id.as_deref() == Some(tid.as_str()) { keep.push(i); }
        else if i.base_id.is_some() { skipped.push((i, "belongs to another game".into())); }
        else if !g { let why = if i.note.is_empty() { "not recognised".to_string() } else { i.note.clone() }; skipped.push((i, why)); }
        else { return Err(Error::build(format!("Could not identify {} ({}). Remove it from the game folder.", i.name, i.note))); }
    }
    // only the newest update is needed
    let upd: Vec<PackageInfo> = keep.iter().filter(|i| i.kind == Kind::Update).cloned().collect();
    if upd.len() > 1 && upd.iter().all(|i| i.version.is_some()) {
        let newest = upd.iter().max_by_key(|i| i.version.unwrap()).unwrap().path.clone();
        for i in upd { if i.path != newest { keep.retain(|k| k.path != i.path); skipped.push((i, "older update".into())); } }
    }
    if !keep.iter().any(|i| i.kind == Kind::Base) { return Err(Error::build("The base game file is missing (only updates/DLC were found for this title).")); }
    let mut seen = HashSet::new(); let mut dup: Vec<String> = vec![];
    for i in &keep { if !seen.insert(i.name.clone()) && !dup.contains(&i.name) { dup.push(i.name.clone()); } }
    if !dup.is_empty() { dup.sort(); return Err(Error::build(format!("Two files share the name {}; rename one.", dup.join(", ")))); }
    if header_key.is_some() && !keep.iter().any(|i| i.source == "header") { warnings.push("Title ID came from file names (headers were unreadable with this prod.keys).".into()); }
    let order = |k: Kind| match k { Kind::Base => 0, Kind::Update => 1, Kind::Dlc => 2, _ => 3 };
    keep.sort_by(|a, b| order(a.kind).cmp(&order(b.kind)).then(a.name.cmp(&b.name)));
    let total = keep.iter().map(|p| p.size).sum();
    Ok(Inputs { name: name_for(&tid), title_id: tid, packages: keep, skipped, warnings, total_bytes: total })
}

pub async fn check_engine_profile(gh: &GitHub, sha: &str, title_id: &str) -> Res<bool> {
    gh.path_exists(UPSTREAM.0, UPSTREAM.1, &format!("dm/games/{title_id}"), Some(sha)).await
}
pub async fn resolve_engine(gh: &GitHub, engine: &str) -> Res<String> {
    let engine = if engine.trim().is_empty() { "latest" } else { engine.trim() };
    let r = match engine {
        "latest" => gh.latest_commit(UPSTREAM.0, UPSTREAM.1).await,
        "pinned" => Ok(PINNED_NXNATIVE.to_string()),
        e => gh.resolve_commit(UPSTREAM.0, UPSTREAM.1, e).await,
    };
    r.map_err(|e| Error::build(format!("Could not look up the nxnative commit '{engine}': {}", match &e { Error::Gh { detail, .. } => detail.clone(), o => o.to_string() })))
}

// ----------------------------------------------------------- upload ------
pub struct PlanFile { pub fid: String, pub pkg: PackageInfo, pub parts: Vec<(String, u64, u64)> } // (name, offset, length)

pub fn plan_upload(packages: &[PackageInfo]) -> Res<Vec<PlanFile>> {
    let part = PART_SIZE.load(Ordering::Relaxed);
    packages.iter().enumerate().map(|(n, p)| {
        let fid = format!("f{n}");
        let count = (p.size.div_ceil(part)).max(1);
        if count > 999 { return Err(Error::build(format!("{} is too large to split.", p.name))); }
        let parts = (0..count).map(|k| (format!("{fid}.part{k:03}"), k * part, part.min(p.size - k * part))).collect();
        Ok(PlanFile { fid, pkg: p.clone(), parts })
    }).collect()
}
fn files_tsv(plan: &[PlanFile]) -> Vec<u8> { plan.iter().map(|pf| format!("{}\t{}\t{}\n", pf.fid, pf.pkg.name, pf.pkg.size)).collect::<String>().into_bytes() }
fn parse_tsv(b: &[u8]) -> Vec<(String, String, u64)> {
    String::from_utf8_lossy(b).lines().filter_map(|l| { let p: Vec<&str> = l.split('\t').collect(); if p.len() == 3 { p[2].parse().ok().map(|n| (p[0].to_string(), p[1].to_string(), n)) } else { None } }).collect()
}
fn uploaded(a: &Value) -> bool { a["state"].as_str().unwrap_or("uploaded") == "uploaded" }

/// An existing inputs release (e.g. made by upload-inputs.ps1) that already holds exactly these files.
async fn find_reusable_release(gh: &GitHub, owner: &str, repo: &str, plan: &[PlanFile]) -> Res<Option<String>> {
    let mut want: Vec<(String, u64)> = plan.iter().map(|pf| (pf.pkg.name.clone(), pf.pkg.size)).collect(); want.sort();
    for rel in gh.list_releases(owner, repo).await? {
        if !s(&rel, "tag_name").starts_with("inputs") { continue; }
        let assets = gh.list_assets(owner, repo, id(&rel)).await?;
        let Some(tsv) = assets.iter().find(|a| s(a, "name") == "files.tsv") else { continue };
        let rows = parse_tsv(&gh.read_asset(owner, repo, id(tsv)).await?);
        let mut have: Vec<(String, u64)> = rows.iter().map(|(_, n, z)| (n.clone(), *z)).collect(); have.sort();
        if have != want { continue; }
        let ok = rows.iter().all(|(fid, _, size)| assets.iter().filter(|a| s(a, "name").starts_with(&format!("{fid}.part")) && uploaded(a)).map(|a| a["size"].as_u64().unwrap_or(0)).sum::<u64>() == *size);
        if ok { return Ok(Some(s(&rel, "tag_name").to_string())); }
    }
    Ok(None)
}

pub async fn upload_inputs(gh: &GitHub, owner: &str, repo: &str, inputs: &Inputs, ctx: &Ctx) -> Res<String> {
    let plan = plan_upload(&inputs.packages)?;
    ctx.progress("upload", -1.0, "Looking for files already in your storage");
    if let Some(reuse) = find_reusable_release(gh, owner, repo, &plan).await? {
        ctx.log(&format!("Release '{reuse}' already holds these files; nothing to upload."));
        ctx.progress("upload", 1.0, &format!("Already uploaded ({reuse})"));
        return Ok(reuse);
    }
    let tag = format!("inputs-{}", inputs.title_id.to_lowercase());
    let mut rel = gh.release_by_tag(owner, repo, &tag).await?;
    if rel.is_null() {
        rel = gh.create_release(owner, repo, &tag, &format!("{} inputs", if inputs.name.is_empty() { &inputs.title_id } else { &inputs.name }), &format!("Game files for {}, uploaded by nxnative Easy", inputs.title_id)).await?;
    }
    let rid = id(&rel);
    let mut assets: HashMap<String, Value> = gh.list_assets(owner, repo, rid).await?.into_iter().map(|a| (s(&a, "name").to_string(), a)).collect();
    let wanted: HashSet<&str> = plan.iter().flat_map(|pf| pf.parts.iter().map(|p| p.0.as_str())).collect();
    let part_re = regex::Regex::new(r"^f\d+\.part\d+$").unwrap();
    let stale: Vec<String> = assets.keys().filter(|n| part_re.is_match(n) && !wanted.contains(n.as_str())).cloned().collect();
    for n in stale { if let Some(a) = assets.remove(&n) { gh.delete_asset(owner, repo, id(&a)).await?; } } // parts of an older file set
    let mut todo = vec![]; let (mut total, mut done) = (0u64, 0u64);
    for pf in &plan { for (name, offset, length) in &pf.parts {
        total += length;
        match assets.get(name) { Some(a) if a["size"].as_u64() == Some(*length) && uploaded(a) => done += length, _ => todo.push((pf, name.clone(), *offset, *length)) }
    } }
    ctx.log(&format!("Uploading {} in {} part(s) to {owner}/{repo}, release {tag}", fmt_size((total - done) as f64), todo.len()));
    let rate = Arc::new(Mutex::new(Rate::new()));
    let sent = Arc::new(AtomicU64::new(done));
    let bump: Arc<dyn Fn(u64) + Send + Sync> = { let (rate, sent, ctx) = (rate.clone(), sent.clone(), ctx.clone()); Arc::new(move |n| {
        let now = sent.fetch_add(n, Ordering::Relaxed) + n;
        let r = rate.lock().unwrap().add(now as f64);
        let eta = if r > 0.0 { format!(" · {}/s · {} left", fmt_size(r), fmt_time((total.saturating_sub(now)) as f64 / r)) } else { String::new() };
        ctx.progress("upload", if total > 0 { now as f64 / total as f64 } else { 1.0 }, &format!("{} of {}{}", fmt_size(now as f64), fmt_size(total as f64), eta));
    }) };
    bump(0);
    for (pf, name, offset, length) in todo {
        let before = sent.load(Ordering::Relaxed);
        for attempt in 1..=4u64 {
            ctx.check()?;
            if let Some(a) = gh.list_assets(owner, repo, rid).await?.into_iter().find(|a| s(a, "name") == name) { gh.delete_asset(owner, repo, id(&a)).await?; }
            sent.store(before, Ordering::Relaxed);
            match gh.upload_asset(&rel, &name, Src::File { path: PathBuf::from(&pf.pkg.path), offset, length }, ctx.hooks(Some(bump.clone())), "application/octet-stream").await {
                Ok(_) => break,
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                Err(Error::Gh { status, detail, .. }) if [401, 403, 404, 422].contains(&status) => return Err(Error::build(format!("GitHub refused the upload of {name}: {detail}"))),
                Err(e) => {
                    if attempt == 4 { return Err(Error::build(format!("Uploading {name} failed after 4 tries: {e}. Run it again to resume."))); }
                    ctx.log(&format!("Upload of {name} interrupted ({e}); retrying…"));
                    ctx.nap(if FAST.load(Ordering::Relaxed) { 1 } else { 5000 * attempt }).await?;
                }
            }
        }
    }
    // files.tsv last: its presence means every part is there
    if let Some(old) = gh.list_assets(owner, repo, rid).await?.into_iter().find(|a| s(a, "name") == "files.tsv") { gh.delete_asset(owner, repo, id(&old)).await?; }
    gh.upload_asset(&rel, "files.tsv", Src::Bytes(files_tsv(&plan)), Hooks::default(), "text/tab-separated-values").await?;
    ctx.progress("upload", 1.0, "Upload complete");
    Ok(tag)
}

// ------------------------------------------------------------ build ------
pub async fn start_build(gh: &GitHub, owner: &str, runner: &str, title_id: &str, release: &str, engine_sha: &str, ctx: &Ctx) -> Res<Value> {
    ctx.progress("build", -1.0, "Starting the build");
    let repo = gh.repo(owner, runner).await?;
    let git_ref = s(&repo, "default_branch").to_string();
    let before: HashSet<u64> = gh.list_runs(owner, runner, WORKFLOW, 20).await?.iter().map(id).collect();
    gh.dispatch(owner, runner, WORKFLOW, &git_ref, json!({"game": title_id, "release": release, "nxnative": engine_sha})).await?;
    ctx.log(&format!("Dispatched {WORKFLOW}: game={title_id} release={release} nxnative={}", &engine_sha[..10.min(engine_sha.len())]));
    for _ in 0..60 {
        ctx.check()?;
        if let Some(r) = gh.list_runs(owner, runner, WORKFLOW, 20).await?.into_iter().find(|x| !before.contains(&id(x))) {
            ctx.log(&format!("Run {}: {}", id(&r), s(&r, "html_url")));
            return Ok(r);
        }
        ctx.nap(if ctx.poll_ms < 10_000 { (ctx.poll_ms / 6).max(50) } else { 3000 }).await?;
    }
    Err(Error::build("GitHub accepted the request but no run appeared. Check the Actions tab of the runner repo."))
}

pub async fn watch_run(gh: &GitHub, owner: &str, runner: &str, run_id: u64, ctx: &Ctx, started: Option<u64>) -> Res<Value> {
    let t0 = started.unwrap_or_else(now_ms);
    let mut last_step = String::new();
    loop {
        ctx.check()?;
        let run = gh.run(owner, runner, run_id).await?;
        let mut step = "Waiting for a macOS runner".to_string();
        let mut jobs: Vec<Value> = vec![];
        if s(&run, "status") != "queued" {
            jobs = gh.run_jobs(owner, runner, run_id).await?;
            for j in &jobs { for st in j["steps"].as_array().into_iter().flatten() { if s(st, "status") == "in_progress" { step = s(st, "name").to_string(); } } }
        }
        let elapsed = fmt_time(now_ms().saturating_sub(t0) as f64 / 1000.0);
        if s(&run, "status") == "completed" {
            if s(&run, "conclusion") == "success" { ctx.progress("build", 1.0, &format!("Build finished in {elapsed}")); return Ok(run); }
            return Err(Error::build(failure_text(gh, owner, runner, &run, &jobs).await));
        }
        if step != last_step { ctx.log(&format!("[{elapsed}] {step}")); last_step = step.clone(); }
        ctx.progress("build", -1.0, &format!("{step} · {elapsed}"));
        ctx.nap(ctx.poll_ms).await?;
    }
}
async fn failure_text(gh: &GitHub, owner: &str, runner: &str, run: &Value, jobs: &[Value]) -> String {
    let mut msg = format!("The cloud build {}.", s(run, "conclusion"));
    'outer: for j in jobs { for st in j["steps"].as_array().into_iter().flatten() {
        if s(st, "conclusion") == "failure" {
            msg += &format!(" Failed step: {}.", s(st, "name"));
            let tail = gh.job_log_tail(owner, runner, id(j), 40).await;
            if !tail.is_empty() { msg += &format!("\n\nLast log lines:\n{tail}"); }
            break 'outer;
        }
    } }
    format!("{msg}\n\nFull log: {}", s(run, "html_url"))
}

// --------------------------------------------------------- download ------
fn safe_ipa_name(raw: &str, fallback: &str) -> String {
    let base = raw.replace('\\', "/"); let base = base.rsplit('/').next().unwrap_or("");
    let cleaned: String = base.chars().map(|c| if "<>:\"|?*".contains(c) || (c as u32) < 32 { '_' } else { c }).collect();
    let mut name = cleaned.trim_matches(|c| c == ' ' || c == '.').to_string();
    if !name.to_lowercase().ends_with(".ipa") { name = format!("{}.ipa", if name.is_empty() { fallback } else { &name }); }
    name
}

pub async fn download_ipa(gh: &GitHub, owner: &str, build: &str, run_id: u64, out_dir: &str, ctx: &Ctx) -> Res<String> {
    let tag = format!("ipa-{run_id}");
    ctx.progress("download", -1.0, &format!("Looking for release {tag}"));
    let mut rel = Value::Null;
    for _ in 0..12 { rel = gh.release_by_tag(owner, build, &tag).await?; if !rel.is_null() { break; } ctx.check()?; ctx.nap(ctx.poll_ms.min(10_000)).await?; }
    if rel.is_null() { return Err(Error::build(format!("Release {tag} does not exist in {owner}/{build}."))); }
    let assets = gh.list_assets(owner, build, id(&rel)).await?;
    let sha_asset = assets.iter().find(|a| s(a, "name") == "ipa.sha256");
    let part_re = regex::Regex::new(r"^ipa\.part\w+$").unwrap();
    let mut parts: Vec<&Value> = assets.iter().filter(|a| part_re.is_match(s(a, "name"))).collect();
    parts.sort_by(|a, b| s(a, "name").cmp(s(b, "name")));
    let (Some(sha_asset), false) = (sha_asset, parts.is_empty()) else { return Err(Error::build(format!("Release {tag} is incomplete (ipa.sha256 or ipa.part* missing)."))) };
    let sha_text = String::from_utf8_lossy(&gh.read_asset(owner, build, id(sha_asset)).await?).into_owned();
    let line = sha_text.trim().lines().next().unwrap_or("");
    let m = regex::Regex::new(r"^([0-9a-fA-F]{64})\s+\*?(.+)$").unwrap().captures(line).ok_or_else(|| Error::build("ipa.sha256 is not in the expected format."))?;
    let want_hash = m[1].to_lowercase();
    let name = safe_ipa_name(&m[2], &format!("game-{run_id}"));
    let total: u64 = parts.iter().map(|a| a["size"].as_u64().unwrap_or(0)).sum();

    let out = PathBuf::from(out_dir);
    tokio::fs::create_dir_all(&out).await?;
    let work = out.join(format!(".nxcloud-{run_id}"));
    tokio::fs::create_dir_all(&work).await?;
    let partial = work.join(format!("{name}.partial"));
    let progress_file = work.join("joined.txt");
    let (mut joined_parts, mut joined_bytes) = (0usize, 0u64);
    if progress_file.exists() && partial.exists() {
        let t = std::fs::read_to_string(&progress_file).unwrap_or_default();
        let n: Vec<u64> = t.split_whitespace().filter_map(|x| x.parse().ok()).collect();
        if n.len() == 2 && std::fs::metadata(&partial)?.len() >= n[1] && n[0] as usize <= parts.len() { joined_parts = n[0] as usize; joined_bytes = n[1]; }
    }
    let need = total - joined_bytes + PART_SIZE.load(Ordering::Relaxed);
    if let Ok(free) = fs4::available_space(&out) {
        if free < need { return Err(Error::build(format!("Not enough free space in {out_dir}: need about {}, have {}.", fmt_size(need as f64), fmt_size(free as f64)))); }
    }

    let mut sha = Sha256::new();
    // write, not append: Windows refuses set_len on an append-only handle (access denied)
    { let f = tokio::fs::OpenOptions::new().create(true).write(true).open(&partial).await?; f.set_len(joined_bytes).await?; }
    if joined_bytes > 0 {
        ctx.log(&format!("Resuming: {joined_parts} part(s) already joined"));
        let mut f = tokio::fs::File::open(&partial).await?.take(joined_bytes);
        let mut buf = vec![0u8; 1 << 20];
        loop { let n = f.read(&mut buf).await?; if n == 0 { break; } sha.update(&buf[..n]); }
    }
    let done = Arc::new(AtomicU64::new(joined_bytes));
    let rate = Arc::new(Mutex::new(Rate::new()));
    let bump: Arc<dyn Fn(u64) + Send + Sync> = { let (rate, done, ctx) = (rate.clone(), done.clone(), ctx.clone()); Arc::new(move |n| {
        let now = done.fetch_add(n, Ordering::Relaxed) + n;
        let r = rate.lock().unwrap().add(now as f64);
        let eta = if r > 0.0 { format!(" · {}/s · {} left", fmt_size(r), fmt_time(total.saturating_sub(now) as f64 / r)) } else { String::new() };
        ctx.progress("download", now as f64 / total.max(1) as f64, &format!("{} of {}{}", fmt_size(now as f64), fmt_size(total as f64), eta));
    }) };
    bump(0);
    for idx in joined_parts..parts.len() {
        let a = parts[idx];
        let piece = work.join(s(a, "name"));
        done.store(joined_bytes + tokio::fs::metadata(&piece).await.map(|m| m.len()).unwrap_or(0), Ordering::Relaxed);
        gh.download_asset(owner, build, a, &piece, &ctx.hooks(Some(bump.clone())), 8).await?;
        let mut out_f = tokio::fs::OpenOptions::new().append(true).open(&partial).await?;
        let mut pf = tokio::fs::File::open(&piece).await?;
        let mut buf = vec![0u8; 1 << 20];
        loop { let n = pf.read(&mut buf).await?; if n == 0 { break; } sha.update(&buf[..n]); out_f.write_all(&buf[..n]).await?; }
        out_f.flush().await?; drop(out_f);
        joined_bytes += a["size"].as_u64().unwrap_or(0); joined_parts = idx + 1; done.store(joined_bytes, Ordering::Relaxed);
        tokio::fs::remove_file(&piece).await?;
        tokio::fs::write(&progress_file, format!("{joined_parts} {joined_bytes}")).await?;
    }
    ctx.progress("download", 1.0, "Verifying checksum");
    if hex::encode(sha.finalize()) != want_hash {
        let _ = tokio::fs::remove_dir_all(&work).await;
        return Err(Error::build("The downloaded IPA does not match its sha256. It was discarded; run Download again."));
    }
    let mut final_p = out.join(&name);
    if final_p.exists() {
        let stem = final_p.file_stem().unwrap().to_string_lossy().into_owned();
        let ext = final_p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
        final_p = out.join(format!("{stem} (run {run_id}){ext}"));
    }
    tokio::fs::rename(&partial, &final_p).await?;
    let _ = tokio::fs::remove_dir_all(&work).await;
    let fname = final_p.file_name().unwrap().to_string_lossy().into_owned();
    ctx.progress("download", 1.0, &format!("Saved {fname} (sha256 verified)"));
    let path = final_p.to_string_lossy().into_owned();
    ctx.log(&format!("Saved {path}"));
    Ok(path)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBuild { pub run_id: u64, pub title: String, pub created: String, pub note: String }
pub async fn list_builds(gh: &GitHub, owner: &str, build: &str) -> Res<Vec<CloudBuild>> {
    let re = regex::Regex::new(r"^ipa-(\d+)$").unwrap();
    let mut out = vec![];
    for r in gh.list_releases(owner, build).await? {
        if let Some(m) = re.captures(s(&r, "tag_name")) {
            let title = if s(&r, "name").is_empty() { s(&r, "tag_name") } else { s(&r, "name") };
            out.push(CloudBuild { run_id: m[1].parse().unwrap_or(0), title: title.into(), created: s(&r, "created_at").into(), note: s(&r, "body").trim().into() });
        }
    }
    out.sort_by(|a, b| b.run_id.cmp(&a.run_id));
    Ok(out)
}

#[derive(serde::Serialize)]
pub struct InputRelease { pub id: u64, pub tag: String, pub title: String, pub bytes: u64, pub files: usize }
/// Releases in storage that hold game files, with sizes, so the app can free space.
pub async fn list_inputs(gh: &GitHub, owner: &str, build: &str) -> Res<Vec<InputRelease>> {
    let mut out = vec![];
    for r in gh.list_releases(owner, build).await? {
        if !s(&r, "tag_name").starts_with("inputs") { continue; }
        let a = gh.list_assets(owner, build, id(&r)).await?;
        let title = if s(&r, "name").is_empty() { s(&r, "tag_name") } else { s(&r, "name") };
        out.push(InputRelease { id: id(&r), tag: s(&r, "tag_name").into(), title: title.into(), bytes: a.iter().map(|x| x["size"].as_u64().unwrap_or(0)).sum(), files: a.len() });
    }
    Ok(out)
}

// ---------------------------------------------------- orchestration ------
#[derive(Clone, serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Job { pub keys_path: String, pub game_path: String, pub dlc_path: String, pub output_dir: String, pub title_id: String, pub allow_unprofiled: bool }
#[derive(Debug)]
pub struct Outcome { pub path: String, pub run_id: u64, pub title_id: String, pub title: String, pub engine: String, pub release: String }
pub type Save<'a> = &'a (dyn Fn(BuildState, bool) + Send + Sync);

fn phase(p: &str) -> BuildState { BuildState { phase: p.into(), ..Default::default() } }

pub async fn run_build(cfg: &mut Settings, job: &Job, ctx: &Ctx, assets: &Assets, save: Save<'_>) -> Res<Outcome> {
    let gh = GitHub::new(&cfg.token)?;
    let su = ensure_setup(&gh, cfg, &job.keys_path, ctx, assets).await?;
    ctx.check()?;
    ctx.progress("scan", -1.0, "Reading your game files");
    let inputs = { let nf = ctx.name_for.clone(); scan_inputs(&job.keys_path, &job.game_path, &job.dlc_path, &job.title_id, &*nf)? };
    let label = format!("{} ({})", if inputs.name.is_empty() { "Unknown game" } else { &inputs.name }, inputs.title_id);
    ctx.log(&format!("Game: {label}"));
    for p in &inputs.packages { ctx.log(&format!("  {:<9} {}  {}", p.kind.id(), p.name, fmt_size(p.size as f64))); }
    for sk in &inputs.skipped { ctx.log(&format!("  skipped   {}: {}", sk.0.name, sk.1)); }
    for w in &inputs.warnings { ctx.log(&format!("Warning: {w}")); }
    let engine = resolve_engine(&gh, &cfg.engine).await?;
    ctx.log(&format!("nxnative commit {}", &engine[..10.min(engine.len())]));
    if !check_engine_profile(&gh, &engine, &inputs.title_id).await? && !job.allow_unprofiled {
        return Err(Error::build(format!("nxnative has no game profile for {label} at commit {}. Only games with a profile (dm/games/<title id>) can build. Pick a newer nxnative commit or allow an experimental build.", &engine[..10.min(engine.len())])));
    }
    ctx.progress("scan", 1.0, &format!("{label}: {} file(s), {}", inputs.packages.len(), fmt_size(inputs.total_bytes as f64)));
    ctx.check()?;

    save(BuildState { phase: "upload".into(), title_id: Some(inputs.title_id.clone()), title: Some(label.clone()), output_dir: Some(job.output_dir.clone()), engine: Some(engine.clone()), owner: Some(su.owner.clone()), runner: Some(su.runner.clone()), build: Some(su.build.clone()), ..Default::default() }, true);
    let release = upload_inputs(&gh, &su.owner, &su.build, &inputs, ctx).await?;
    save(BuildState { release: Some(release.clone()), ..phase("build") }, false);
    ctx.check()?;

    let started = now_ms();
    let run = start_build(&gh, &su.owner, &su.runner, &inputs.title_id, &release, &engine, ctx).await?;
    save(BuildState { run_id: Some(id(&run)), run_url: Some(s(&run, "html_url").into()), started: Some(started), ..phase("build") }, false);
    watch_run(&gh, &su.owner, &su.runner, id(&run), ctx, Some(started)).await?;
    save(phase("download"), false);
    let p = download_ipa(&gh, &su.owner, &su.build, id(&run), &job.output_dir, ctx).await?;
    save(BuildState { ipa: Some(p.clone()), ..phase("done") }, false);
    Ok(Outcome { path: p, run_id: id(&run), title_id: inputs.title_id.clone(), title: if inputs.name.is_empty() { inputs.title_id } else { inputs.name }, engine, release })
}

/// The inputs release in storage that already holds this game's files: the app's own `inputs-<title id>`,
/// or one made by upload-inputs.ps1, whose parts are named after the title ID.
pub async fn find_cloud_inputs(gh: &GitHub, owner: &str, repo: &str, title_id: &str) -> Res<Option<String>> {
    let (tid, own) = (title_id.to_uppercase(), format!("inputs-{}", title_id.to_lowercase()));
    for rel in gh.list_releases(owner, repo).await? {
        let tag = s(&rel, "tag_name");
        if !tag.starts_with("inputs") { continue; }
        let assets = gh.list_assets(owner, repo, id(&rel)).await?;
        if (tag == own && assets.iter().any(|a| s(a, "name") == "files.tsv")) || assets.iter().any(|a| s(a, "name").to_uppercase().starts_with(&tid) && uploaded(a)) {
            return Ok(Some(s(&rel, "tag_name").to_string()));
        }
    }
    Ok(None)
}

/// Rebuild from the game files already in storage: no local files, no upload.
pub async fn run_cloud_build(cfg: &mut Settings, title_id: &str, ctx: &Ctx, assets: &Assets, save: Save<'_>) -> Res<Outcome> {
    let gh = GitHub::new(&cfg.token)?;
    let keys = cfg.keys_path.clone();
    let su = ensure_setup(&gh, cfg, &keys, ctx, assets).await?;
    ctx.check()?;
    ctx.progress("scan", -1.0, "Looking for the game files in your cloud storage");
    let name = (ctx.name_for)(title_id);
    let label = format!("{} ({title_id})", if name.is_empty() { "Unknown game" } else { &name });
    let Some(release) = find_cloud_inputs(&gh, &su.owner, &su.build, title_id).await? else {
        return Err(Error::build(format!("No game files for {label} in {}/{}. Add the game from its files once; later builds can reuse them.", su.owner, su.build)));
    };
    ctx.log(&format!("Game: {label}, files from release {release}"));
    let engine = resolve_engine(&gh, &cfg.engine).await?;
    ctx.log(&format!("nxnative commit {}", &engine[..10.min(engine.len())]));
    if !check_engine_profile(&gh, &engine, title_id).await? {
        return Err(Error::build(format!("nxnative has no game profile for {label} at commit {}.", &engine[..10.min(engine.len())])));
    }
    ctx.progress("scan", 1.0, &format!("{label}: files in {release}"));
    ctx.progress("upload", 1.0, "already in the cloud");
    save(BuildState { phase: "build".into(), title_id: Some(title_id.into()), title: Some(label.clone()), output_dir: Some(cfg.output_dir.clone()), engine: Some(engine.clone()), owner: Some(su.owner.clone()), runner: Some(su.runner.clone()), build: Some(su.build.clone()), release: Some(release.clone()), ..Default::default() }, true);
    ctx.check()?;
    let started = now_ms();
    let run = start_build(&gh, &su.owner, &su.runner, title_id, &release, &engine, ctx).await?;
    save(BuildState { run_id: Some(id(&run)), run_url: Some(s(&run, "html_url").into()), started: Some(started), ..phase("build") }, false);
    watch_run(&gh, &su.owner, &su.runner, id(&run), ctx, Some(started)).await?;
    save(phase("download"), false);
    let p = download_ipa(&gh, &su.owner, &su.build, id(&run), &cfg.output_dir, ctx).await?;
    save(BuildState { ipa: Some(p.clone()), ..phase("done") }, false);
    Ok(Outcome { path: p, run_id: id(&run), title_id: title_id.into(), title: if name.is_empty() { title_id.into() } else { name }, engine, release })
}

pub async fn resume_build(cfg: &Settings, cur: &BuildState, ctx: &Ctx, save: Save<'_>) -> Res<Outcome> {
    let Some(run_id) = cur.run_id.filter(|_| cur.phase == "build" || cur.phase == "download") else { return Err(Error::build("There is no build to resume.")) };
    let gh = GitHub::new(&cfg.token)?;
    gh.whoami().await?;
    for st in ["setup", "scan", "upload"] { ctx.progress(st, 1.0, "done earlier"); }
    let (owner, runner, build) = (cur.owner.clone().unwrap_or_default(), cur.runner.clone().unwrap_or_default(), cur.build.clone().unwrap_or_default());
    if cur.phase == "build" { watch_run(&gh, &owner, &runner, run_id, ctx, cur.started).await?; save(phase("download"), false); }
    let p = download_ipa(&gh, &owner, &build, run_id, cur.output_dir.as_deref().unwrap_or("."), ctx).await?;
    save(BuildState { ipa: Some(p.clone()), ..phase("done") }, false);
    let tid = cur.title_id.clone().unwrap_or_default();
    Ok(Outcome { path: p, run_id, title: cur.title.clone().unwrap_or_else(|| tid.clone()), title_id: tid, engine: cur.engine.clone().unwrap_or_default(), release: cur.release.clone().unwrap_or_default() })
}
