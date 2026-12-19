//! Tauri shell: commands the window calls, events it listens to, the cover-art protocol.
use crate::error::Error;
use crate::github::GitHub;
use crate::pipeline::{self as P, Assets, Ctx, Job};
use crate::store::{BuildRecord, BuildState, LibGame, Settings, Store};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

const ART_BASE: &str = "https://raw.githubusercontent.com/nalancer08/nxnative-easy/main/";

#[derive(Serialize, Deserialize, Clone)]
struct CatalogGame {
    id: String, name: String, #[serde(default)] versions: Vec<String>, console: String,
    #[serde(default)] artwork: Option<String>, #[serde(default)] caption: String, #[serde(default, skip_serializing_if = "Option::is_none")] validation: Option<String>,
}
#[derive(Deserialize)]
struct CatalogFile { games: Vec<CatalogGame> }

pub struct AppState {
    store: Mutex<Store>,
    running: AtomicBool,
    cancel: Arc<AtomicBool>,
    catalog: Vec<CatalogGame>,
    assets: Assets,
}
type St<'a> = State<'a, Arc<AppState>>;
type CmdRes<T> = Result<T, String>;
fn msg(e: Error) -> String { match e { Error::Cancelled => "Stopped".into(), e => e.to_string() } }

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum BuildEvent { Log { msg: String }, Progress { stage: String, frac: f64, text: String }, Done { path: String, run_id: u64, title_id: String }, Fail { error: String }, Stopped, Listed { title_id: String } }

impl AppState {
    fn name_for(&self, id: &str) -> String { self.catalog.iter().find(|g| g.id.eq_ignore_ascii_case(id)).map(|g| g.name.clone()).unwrap_or_default() }
    fn token(&self) -> String { self.store.lock().unwrap().settings.token.clone() }
    fn gh(&self) -> Result<GitHub, String> { GitHub::new(&self.token()).map_err(msg) }
    fn public_settings(&self) -> Value {
        let s = self.store.lock().unwrap().settings.clone();
        json!({ "hasToken": !s.token.is_empty(), "login": s.login, "owner": s.owner, "runnerRepo": s.runner_repo, "buildRepo": s.build_repo, "keysPath": s.keys_path,
                "outputDir": s.output_dir, "engine": s.engine, "language": s.language, "notifications": s.notifications, "selectedGame": s.selected_game, "onboarded": s.onboarded })
    }
    async fn owner(&self) -> Result<String, String> {
        let o = self.store.lock().unwrap().settings.owner.clone();
        if !o.is_empty() { return Ok(o); }
        Ok(self.gh()?.whoami().await.map_err(msg)?["login"].as_str().unwrap_or("").to_string())
    }
    fn ctx(self: &Arc<Self>, app: &AppHandle) -> Ctx {
        let (a1, a2, me) = (app.clone(), app.clone(), self.clone());
        Ctx {
            log: Arc::new(move |m| { let _ = a1.emit("build-event", BuildEvent::Log { msg: m.into() }); }),
            progress: Arc::new(move |st, frac, text| { let _ = a2.emit("build-event", BuildEvent::Progress { stage: st.into(), frac, text: text.into() }); }),
            cancelled: self.cancel.clone(),
            poll_ms: std::env::var("NXE_POLL_MS").ok().and_then(|v| v.parse().ok()).filter(|v| *v > 0).unwrap_or(30_000),
            name_for: Arc::new(move |id| me.name_for(id)),
        }
    }
}

fn free_bytes(dir: &str) -> Option<u64> {
    let mut p = PathBuf::from(dir);
    while !p.exists() { if !p.pop() { return None; } }
    fs4::available_space(&p).ok()
}
fn now_ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 }

/// Adds the game to My games (or refreshes its name and paths). The caller saves.
fn list_game<'a>(st: &AppState, s: &'a mut Store, title_id: &str, title: &str, paths: &(String, String)) -> &'a mut LibGame {
    let nm = st.name_for(title_id);
    let g = s.library.entry(title_id.to_string()).or_insert_with(|| LibGame { title_id: title_id.to_string(), ..Default::default() });
    g.name = if !nm.is_empty() { nm } else if !title.is_empty() { title.to_string() } else if g.name.is_empty() { title_id.to_string() } else { g.name.clone() };
    if !paths.0.is_empty() { g.game_path = paths.0.clone(); g.dlc_path = paths.1.clone(); }
    g
}

fn record_build(st: &AppState, r: &P::Outcome, paths: &(String, String)) {
    if r.title_id.is_empty() { return; } // an IPA we cannot tie to a game is saved, just not listed
    let size = std::fs::metadata(&r.path).map(|m| m.len()).unwrap_or(0);
    let mut s = st.store.lock().unwrap();
    let g = list_game(st, &mut s, &r.title_id, &r.title, paths);
    g.builds.retain(|b| b.run_id != r.run_id);
    g.builds.insert(0, BuildRecord { run_id: r.run_id, ipa: r.path.clone(), size, at: now_ms(), engine: r.engine.clone(), release: r.release.clone() });
    s.settings.selected_game = r.title_id.clone();
    s.save_library(); s.save_settings();
}

/// Runs one build/download at a time and reports everything through "build-event".
fn run_job<F, Fut>(app: AppHandle, st: Arc<AppState>, paths: (String, String), make: F)
where F: FnOnce(Ctx, Settings, Arc<AppState>) -> Fut + Send + 'static, Fut: std::future::Future<Output = (Settings, Result<P::Outcome, Error>)> + Send + 'static {
    if st.running.swap(true, Ordering::SeqCst) { return; }
    st.cancel.store(false, Ordering::SeqCst);
    tauri::async_runtime::spawn(async move {
        let ctx = st.ctx(&app);
        let cfg = st.store.lock().unwrap().settings.clone();
        let (cfg, res) = make(ctx, cfg, st.clone()).await;
        { // keep what setup learned (owner, secret fingerprints)
            let mut s = st.store.lock().unwrap();
            s.settings.owner = cfg.owner; s.settings.secret_fingerprints = cfg.secret_fingerprints; s.save_settings();
        }
        match res {
            Ok(r) => {
                record_build(&st, &r, &paths);
                let _ = app.emit("build-event", BuildEvent::Done { path: r.path.clone(), run_id: r.run_id, title_id: r.title_id.clone() });
                if st.store.lock().unwrap().settings.notifications {
                    let _ = app.notification().builder().title("nxnative Easy").body(format!("{} is ready", r.title)).show();
                }
            }
            Err(Error::Cancelled) => { let _ = app.emit("build-event", BuildEvent::Stopped); }
            Err(e) => { let _ = app.emit("build-event", BuildEvent::Fail { error: e.to_string() }); }
        }
        st.running.store(false, Ordering::SeqCst);
    });
}

fn saver(st: &Arc<AppState>) -> impl Fn(BuildState, bool) + Send + Sync + 'static {
    let st = st.clone();
    move |p, clear| {
        let mut s = st.store.lock().unwrap();
        if clear || s.build.is_none() { s.build = Some(p); } else { s.build.as_mut().unwrap().merge(&p); }
        s.save_build();
    }
}

// ------------------------------------------------------------ commands ------
#[tauri::command]
async fn init(app: AppHandle, st: St<'_>) -> CmdRes<Value> {
    let (library, build, out) = { let s = st.store.lock().unwrap(); (s.library.values().cloned().collect::<Vec<_>>(), s.build.clone(), s.settings.output_dir.clone()) };
    let state = build.filter(|b| (b.phase == "build" || b.phase == "download") && b.run_id.is_some())
        .map(|b| json!({"phase": b.phase, "title": b.title, "runId": b.run_id, "runUrl": b.run_url, "titleId": b.title_id}));
    Ok(json!({
        "platform": std::env::consts::OS, "version": app.package_info().version.to_string(), "settings": st.public_settings(), "catalog": st.catalog,
        "library": library, "state": state, "home": std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default(), "freeBytes": free_bytes(&out),
    }))
}

#[tauri::command]
async fn set_settings(st: St<'_>, patch: Value) -> CmdRes<Value> {
    {
        let mut s = st.store.lock().unwrap();
        let g = |k: &str| patch.get(k).and_then(|v| v.as_str()).map(String::from);
        if let Some(v) = g("token") { s.settings.token = v; if s.settings.token.is_empty() { s.settings.login.clear(); } }
        if let Some(v) = g("owner") { s.settings.owner = v; }
        if let Some(v) = g("runnerRepo") { s.settings.runner_repo = v; }
        if let Some(v) = g("buildRepo") { s.settings.build_repo = v; }
        if let Some(v) = g("keysPath") { s.settings.keys_path = v; }
        if let Some(v) = g("outputDir") { s.settings.output_dir = v; }
        if let Some(v) = g("engine") { s.settings.engine = v; }
        if let Some(v) = g("language") { s.settings.language = v; }
        if let Some(v) = g("selectedGame") { s.settings.selected_game = v; }
        if let Some(v) = patch.get("notifications").and_then(|v| v.as_bool()) { s.settings.notifications = v; }
        if let Some(v) = patch.get("onboarded").and_then(|v| v.as_bool()) { s.settings.onboarded = v; }
        s.save_settings();
    }
    Ok(st.public_settings())
}

#[tauri::command]
async fn connect(st: St<'_>, token: String) -> CmdRes<Value> {
    let token = token.trim().to_string();
    let r = async { let g = GitHub::new(&token)?; let me = g.whoami().await?; Ok::<_, Error>((me, g.missing_scopes())) }.await;
    match r {
        Ok((me, missing)) => {
            let login = me["login"].as_str().unwrap_or("").to_string();
            { let mut s = st.store.lock().unwrap(); s.settings.token = token; s.settings.login = login.clone(); s.save_settings(); }
            Ok(json!({"ok": true, "login": login, "missing": missing}))
        }
        Err(e) => Ok(json!({"ok": false, "error": e.to_string()})),
    }
}

#[tauri::command]
async fn cli_token() -> String {
    let mut c = tokio::process::Command::new(if cfg!(windows) { "gh.exe" } else { "gh" });
    c.args(["auth", "token"]).stdin(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)] c.creation_flags(0x0800_0000);
    match tokio::time::timeout(std::time::Duration::from_secs(15), c.output()).await {
        Ok(Ok(o)) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => String::new(),
    }
}

/// For the end-to-end test only: NXE_E2E_PICK='["path1","path2"]' answers the file dialogs in order.
fn scripted_pick() -> Option<String> {
    static Q: Mutex<Option<std::collections::VecDeque<String>>> = Mutex::new(None);
    let raw = std::env::var("NXE_E2E_PICK").ok()?;
    let mut q = Q.lock().unwrap();
    let q = q.get_or_insert_with(|| serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default().into());
    Some(q.pop_front().unwrap_or_default())
}

#[tauri::command]
async fn pick_folder(app: AppHandle, title: String, start: Option<String>) -> String {
    if let Some(p) = scripted_pick() { return p; }
    tauri::async_runtime::spawn_blocking(move || {
        let mut d = app.dialog().file().set_title(title);
        if let Some(s) = start.filter(|s| !s.is_empty()) { let p = PathBuf::from(&s); d = d.set_directory(if p.is_dir() { p } else { p.parent().map(|x| x.to_path_buf()).unwrap_or_default() }); }
        d.blocking_pick_folder().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
    }).await.unwrap_or_default()
}

#[tauri::command]
async fn pick_file(app: AppHandle, title: String, kind: String, start: Option<String>) -> String {
    if let Some(p) = scripted_pick() { return p; }
    tauri::async_runtime::spawn_blocking(move || {
        let mut d = app.dialog().file().set_title(title);
        d = if kind == "keys" { d.add_filter("prod.keys", &["keys"]).add_filter("All files", &["*"]) } else { d.add_filter("Switch packages", &["nsp", "nsz", "xci", "xcz"]) };
        if let Some(s) = start.filter(|s| !s.is_empty()) { if let Some(p) = PathBuf::from(&s).parent() { if p.is_dir() { d = d.set_directory(p); } } }
        d.blocking_pick_file().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
    }).await.unwrap_or_default()
}

#[tauri::command]
async fn scan(st: St<'_>, keys_path: String, game_path: String, dlc_path: String, title_id: String) -> CmdRes<Value> {
    let state = st.inner().clone();
    let r = tauri::async_runtime::spawn_blocking(move || P::scan_inputs(&keys_path, &game_path, &dlc_path, &title_id, &|id| state.name_for(id))).await.map_err(|e| e.to_string())?;
    Ok(match r {
        Ok(sc) => json!({"ok": true, "scan": {
            "titleId": sc.title_id, "name": sc.name, "totalBytes": sc.total_bytes, "warnings": sc.warnings, "inCatalog": !st.name_for(&sc.title_id).is_empty(),
            "packages": sc.packages.iter().map(|p| json!({"name": p.name, "size": p.size, "kind": p.kind.id(), "kindLabel": p.kind.label(), "version": p.version, "source": p.source})).collect::<Vec<_>>(),
            "skipped": sc.skipped.iter().map(|(p, why)| json!({"name": p.name, "why": why})).collect::<Vec<_>>(),
        }}),
        Err(Error::Ambiguous(v)) => json!({"ok": false, "error": Error::Ambiguous(v.clone()).to_string(), "ambiguous": v.into_iter().collect::<std::collections::BTreeMap<_, _>>()}),
        Err(e) => json!({"ok": false, "error": e.to_string()}),
    })
}

#[tauri::command]
async fn start_build(app: AppHandle, st: St<'_>, job: Job) -> CmdRes<()> {
    { let mut s = st.store.lock().unwrap(); s.settings.output_dir = job.output_dir.clone(); s.settings.keys_path = job.keys_path.clone(); }
    let paths = (job.game_path.clone(), job.dlc_path.clone());
    let (app2, paths2) = (app.clone(), paths.clone());
    run_job(app, st.inner().clone(), paths, move |ctx, mut cfg, me| async move {
        let inner = saver(&me);
        // the game shows in My games as soon as its files start uploading, not only once the IPA is saved
        let save = move |p: BuildState, clear: bool| {
            if let (true, Some(tid)) = (p.phase == "upload", p.title_id.clone()) {
                let title = p.title.clone().unwrap_or_default();
                let title = title.strip_suffix(&format!(" ({tid})")).unwrap_or(&title).to_string();
                { let mut s = me.store.lock().unwrap(); list_game(&me, &mut s, &tid, &title, &paths2); s.save_library(); }
                let _ = app2.emit("build-event", BuildEvent::Listed { title_id: tid });
            }
            inner(p, clear)
        };
        let a = Assets { workflow: include_str!("../../assets/ipa.yml.tmpl").to_string(), handheld: include_bytes!("../../assets/handheld.txt").to_vec() };
        let r = P::run_build(&mut cfg, &job, &ctx, &a, &save).await;
        (cfg, r)
    });
    Ok(())
}

#[tauri::command]
async fn rebuild_cloud(app: AppHandle, st: St<'_>, title_id: String) -> CmdRes<()> {
    run_job(app, st.inner().clone(), (String::new(), String::new()), move |ctx, mut cfg, me| async move {
        let save = saver(&me);
        let a = Assets { workflow: include_str!("../../assets/ipa.yml.tmpl").to_string(), handheld: include_bytes!("../../assets/handheld.txt").to_vec() };
        let r = P::run_cloud_build(&mut cfg, &title_id, &ctx, &a, &save).await;
        (cfg, r)
    });
    Ok(())
}

#[tauri::command]
async fn resume_build(app: AppHandle, st: St<'_>) -> CmdRes<()> {
    run_job(app, st.inner().clone(), (String::new(), String::new()), move |ctx, cfg, me| async move {
        let save = saver(&me);
        let cur = me.store.lock().unwrap().build.clone();
        let r = match cur { Some(c) => P::resume_build(&cfg, &c, &ctx, &save).await, None => Err(Error::build("There is no build to resume.")) };
        (cfg, r)
    });
    Ok(())
}

#[tauri::command]
async fn stop_build(st: St<'_>, also_cloud: bool) -> CmdRes<()> {
    st.cancel.store(true, Ordering::SeqCst);
    let b = st.store.lock().unwrap().build.clone();
    if let (true, Some(b)) = (also_cloud, b) {
        if let (Some(run), Some(owner), Some(runner)) = (b.run_id, b.owner, b.runner) {
            if st.gh()?.cancel_run(&owner, &runner, run).await.is_ok() { let mut s = st.store.lock().unwrap(); s.build = None; s.save_build(); }
        }
    }
    Ok(())
}

#[tauri::command]
async fn setup_only(app: AppHandle, st: St<'_>, keys_path: String) -> CmdRes<Value> {
    let ctx = { let mut c = st.inner().ctx(&app); c.progress = Arc::new(|_, _, _| {}); c };
    let mut cfg = st.store.lock().unwrap().settings.clone();
    let gh = st.gh()?;
    let a = Assets { workflow: include_str!("../../assets/ipa.yml.tmpl").to_string(), handheld: include_bytes!("../../assets/handheld.txt").to_vec() };
    let r = P::ensure_setup(&gh, &mut cfg, &keys_path, &ctx, &a).await;
    { let mut s = st.store.lock().unwrap(); s.settings.owner = cfg.owner; s.settings.secret_fingerprints = cfg.secret_fingerprints; s.save_settings(); }
    Ok(match r { Ok(_) => json!({"ok": true}), Err(e) => json!({"ok": false, "error": e.to_string()}) })
}

#[tauri::command]
async fn cloud_builds(st: St<'_>) -> CmdRes<Value> {
    let (gh, owner, repo) = (st.gh()?, st.owner().await?, st.store.lock().unwrap().settings.build_repo.clone());
    Ok(serde_json::to_value(P::list_builds(&gh, &owner, &repo).await.map_err(msg)?).unwrap())
}

#[tauri::command]
async fn download_build(app: AppHandle, st: St<'_>, run_id: u64) -> CmdRes<()> {
    let owner = st.owner().await?;
    run_job(app, st.inner().clone(), (String::new(), String::new()), move |ctx, cfg, _| async move {
        let r = async {
            let gh = GitHub::new(&cfg.token)?;
            // the workflow writes "<title id>, nxnative <commit>, ..." as the release notes and "<name> IPA (run N)" as its title
            let rel = gh.release_by_tag(&owner, &cfg.build_repo, &format!("ipa-{run_id}")).await?;
            let notes = rel["body"].as_str().unwrap_or("");
            let title_id = notes.split(',').next().unwrap_or("").trim().to_uppercase();
            let engine = notes.split(',').nth(1).and_then(|x| x.trim().strip_prefix("nxnative ")).unwrap_or("").to_string();
            let title = rel["name"].as_str().unwrap_or("").split(" IPA").next().unwrap_or("").to_string();
            let p = P::download_ipa(&gh, &owner, &cfg.build_repo, run_id, &cfg.output_dir, &ctx).await?;
            Ok(P::Outcome { path: p, run_id, title_id, title, engine, release: String::new() })
        }.await;
        (cfg, r)
    });
    Ok(())
}

#[tauri::command]
async fn storage(st: St<'_>) -> CmdRes<Value> {
    let (gh, owner, repo) = (st.gh()?, st.owner().await?, st.store.lock().unwrap().settings.build_repo.clone());
    Ok(serde_json::to_value(P::list_inputs(&gh, &owner, &repo).await.map_err(msg)?).unwrap())
}
#[tauri::command]
async fn delete_storage(st: St<'_>, id: u64) -> CmdRes<()> {
    let (gh, owner, repo) = (st.gh()?, st.owner().await?, st.store.lock().unwrap().settings.build_repo.clone());
    gh.delete_release(&owner, &repo, id).await.map_err(msg)
}
#[tauri::command]
async fn engine_commits(st: St<'_>) -> CmdRes<Value> {
    let c = st.gh()?.recent_commits(P::UPSTREAM.0, P::UPSTREAM.1, 25).await.map_err(msg)?;
    Ok(Value::Array(c.iter().map(|c| json!({"sha": c["sha"], "message": c["commit"]["message"].as_str().unwrap_or("").lines().next().unwrap_or(""), "date": c["commit"]["author"]["date"].as_str().unwrap_or("")})).collect()))
}
#[tauri::command]
async fn remove_game(st: St<'_>, title_id: String) -> CmdRes<Vec<LibGame>> {
    let mut s = st.store.lock().unwrap(); s.library.remove(&title_id); s.save_library();
    Ok(s.library.values().cloned().collect())
}
#[tauri::command]
async fn reveal(app: AppHandle, path: String) -> CmdRes<()> {
    let p = PathBuf::from(&path);
    if p.exists() { tauri_plugin_opener::reveal_item_in_dir(&p).map_err(|e| e.to_string()) }
    else { let dir = p.parent().map(|d| d.to_path_buf()).unwrap_or_default(); tauri_plugin_opener::OpenerExt::opener(&app).open_path(dir.to_string_lossy(), None::<&str>).map_err(|e| e.to_string()) }
}
#[tauri::command]
async fn open_external(app: AppHandle, url: String) -> CmdRes<()> {
    if !url.starts_with("https://") { return Ok(()); }
    tauri_plugin_opener::OpenerExt::opener(&app).open_url(url, None::<&str>).map_err(|e| e.to_string())
}
#[tauri::command]
async fn free_space(dir: String) -> Option<u64> { free_bytes(&dir) }

// ---------------------------------------------------------- cover art ------
fn mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_lowercase().as_str() { "png" => "image/png", "webp" => "image/webp", "gif" => "image/gif", _ => "image/jpeg" }
}
async fn art_bytes(cache: PathBuf, name: String) -> Option<Vec<u8>> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) || name.contains("..") { return None; }
    if let Ok(dev) = std::env::var("NXE_ART_DIR") { if let Ok(b) = tokio::fs::read(PathBuf::from(dev).join(&name)).await { return Some(b); } }
    let file = cache.join(&name);
    if let Ok(b) = tokio::fs::read(&file).await { return Some(b); }
    let r = reqwest::get(format!("{ART_BASE}docs/images/{name}")).await.ok()?;
    if !r.status().is_success() { return None; }
    let b = r.bytes().await.ok()?.to_vec();
    let _ = tokio::fs::create_dir_all(&cache).await; let _ = tokio::fs::write(&file, &b).await;
    Some(b)
}

pub fn run() {
    let catalog: CatalogFile = serde_json::from_str(include_str!("../../assets/game-catalog.json")).expect("catalog");
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| { if let Some(w) = app.get_webview_window("main") { let _ = w.unminimize(); let _ = w.set_focus(); } }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .register_asynchronous_uri_scheme_protocol("nxart", |ctx, req, responder| {
            let cache = std::env::var("NXE_HOME").map(PathBuf::from).or_else(|_| ctx.app_handle().path().app_data_dir()).unwrap_or_default().join("art");
            let name = urlencoding::decode(req.uri().path().trim_start_matches('/')).map(|c| c.into_owned()).unwrap_or_default();
            tauri::async_runtime::spawn(async move {
                let resp = match art_bytes(cache, name.clone()).await {
                    Some(b) => tauri::http::Response::builder().header("Content-Type", mime(&name)).header("Access-Control-Allow-Origin", "*").body(b).unwrap(),
                    None => tauri::http::Response::builder().status(404).body(Vec::new()).unwrap(),
                };
                responder.respond(resp);
            });
        })
        .setup(move |app| {
            let dir = std::env::var("NXE_HOME").map(PathBuf::from).or_else(|_| app.path().app_data_dir())?;
            let state = Arc::new(AppState { store: Mutex::new(Store::open(&dir)), running: AtomicBool::new(false), cancel: Arc::new(AtomicBool::new(false)), catalog: catalog.games, assets: Assets { workflow: String::new(), handheld: vec![] } });
            let _ = &state.assets;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![init, set_settings, connect, cli_token, pick_folder, pick_file, scan, start_build, rebuild_cloud, resume_build, stop_build, setup_only,
            cloud_builds, download_build, storage, delete_storage, engine_commits, remove_game, reveal, open_external, free_space])
        .run(tauri::generate_context!())
        .expect("error while running nxnative Easy");
}
