use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BuildRecord { pub run_id: u64, pub ipa: String, pub size: u64, pub at: u64, pub engine: String, pub release: String }

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibGame { pub title_id: String, pub name: String, pub game_path: String, pub dlc_path: String, pub builds: Vec<BuildRecord> }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub token: String, pub owner: String, pub runner_repo: String, pub build_repo: String, pub engine: String,
    pub secret_fingerprints: HashMap<String, String>,
    pub keys_path: String, pub output_dir: String, pub language: String, pub notifications: bool,
    pub selected_game: String, pub onboarded: bool, pub login: String,
}
impl Default for Settings {
    fn default() -> Self {
        Settings {
            token: String::new(), owner: String::new(), runner_repo: "nxnative-runner".into(), build_repo: "nxnative-build".into(), engine: "latest".into(),
            secret_fingerprints: HashMap::new(), keys_path: String::new(), output_dir: default_output_dir(), language: "en".into(), notifications: true,
            selected_game: String::new(), onboarded: false, login: String::new(),
        }
    }
}

/// Windows: the first non-system drive, never C: by default. Elsewhere: ~/nxnative-builds.
pub fn default_output_dir() -> String {
    #[cfg(windows)]
    {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()).to_uppercase();
        for l in "EFGHDIJKL".chars() {
            let d = format!("{l}:");
            if d != system && Path::new(&format!("{d}\\")).exists() { return format!("{d}\\nxnative-builds"); }
        }
    }
    let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join("nxnative-builds").to_string_lossy().into_owned()
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct BuildState {
    pub phase: String, pub title_id: Option<String>, pub title: Option<String>, pub output_dir: Option<String>, pub engine: Option<String>,
    pub owner: Option<String>, pub runner: Option<String>, pub build: Option<String>, pub release: Option<String>,
    pub run_id: Option<u64>, pub run_url: Option<String>, pub started: Option<u64>, pub ipa: Option<String>,
}

/// Small JSON files with atomic writes (owner-only permissions where the OS has them).
pub struct Store { dir: PathBuf, pub settings: Settings, pub library: BTreeMap<String, LibGame>, pub build: Option<BuildState> }

impl Store {
    pub fn open(dir: &Path) -> Store {
        let _ = std::fs::create_dir_all(dir);
        let read = |f: &str| std::fs::read_to_string(dir.join(f)).ok();
        Store {
            dir: dir.into(),
            settings: read("settings.json").and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default(),
            library: read("library.json").and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default(),
            build: read("state.json").and_then(|t| serde_json::from_str(&t).ok()),
            }
    }
    fn write(&self, f: &str, text: &str) {
        let p = self.dir.join(f); let tmp = self.dir.join(format!("{f}.tmp"));
        if std::fs::write(&tmp, text).is_err() { return; }
        #[cfg(unix)] { use std::os::unix::fs::PermissionsExt; let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)); }
        let _ = std::fs::rename(tmp, p);
    }
    pub fn save_settings(&self) { self.write("settings.json", &serde_json::to_string_pretty(&self.settings).unwrap()) }
    pub fn save_library(&self) { self.write("library.json", &serde_json::to_string_pretty(&self.library).unwrap()) }
    pub fn save_build(&self) {
        match &self.build { Some(b) => self.write("state.json", &serde_json::to_string_pretty(b).unwrap()), None => { let _ = std::fs::remove_file(self.dir.join("state.json")); } }
    }
}

impl BuildState {
    /// Overlay the fields that are set in `p`.
    pub fn merge(&mut self, p: &BuildState) {
        if !p.phase.is_empty() { self.phase = p.phase.clone(); }
        macro_rules! m { ($($f:ident),*) => { $( if p.$f.is_some() { self.$f = p.$f.clone(); } )* } }
        m!(title_id, title, output_dir, engine, owner, runner, build, release, run_id, run_url, started, ipa);
    }
}
