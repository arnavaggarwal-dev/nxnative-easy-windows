//! Small GitHub REST client: just what the cloud build needs. No `gh` required.
use crate::error::{Error, Res};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

pub const API_DEFAULT: &str = "https://api.github.com";
/// Test hook: make retries instant.
pub static FAST: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Default)]
pub struct Hooks {
    pub on_bytes: Option<Arc<dyn Fn(u64) + Send + Sync>>,
    pub cancelled: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}
impl Hooks {
    fn bytes(&self, n: u64) { if let Some(f) = &self.on_bytes { f(n) } }
    fn is_cancelled(&self) -> bool { self.cancelled.as_ref().map(|f| f()).unwrap_or(false) }
}

pub struct Opts { pub json: Option<Value>, pub headers: Vec<(&'static str, String)>, pub ok: Vec<u16>, pub allow404: bool, pub retries: u32 }
impl Default for Opts { fn default() -> Self { Opts { json: None, headers: vec![], ok: vec![200, 201, 202, 204], allow404: false, retries: 4 } } }
impl Opts {
    pub fn json(v: Value) -> Self { Opts { json: Some(v), ..Default::default() } }
    pub fn a404() -> Self { Opts { allow404: true, ..Default::default() } }
    pub fn ok(ok: &[u16]) -> Self { Opts { ok: ok.to_vec(), ..Default::default() } }
}

pub enum Src { Bytes(Vec<u8>), File { path: PathBuf, offset: u64, length: u64 } }

pub struct GitHub {
    pub token: String,
    api: String,
    client: reqwest::Client,
    scopes: Mutex<Option<HashSet<String>>>,
}

pub async fn sleep_ms(ms: u64) { tokio::time::sleep(Duration::from_millis(ms)).await }

fn msg_of(text: &str) -> String {
    serde_json::from_str::<Value>(text).ok().and_then(|v| v["message"].as_str().map(String::from)).unwrap_or_else(|| text.chars().take(200).collect())
}
fn explain(status: u16, text: &str) -> String {
    let m = msg_of(text);
    if status == 401 { return "The token was rejected (expired or mistyped).".into(); }
    if status == 403 && m.to_lowercase().contains("resource not accessible") { return format!("{m}. The token is missing a permission (needs repo + workflow)."); }
    if status == 404 { return format!("Not found or no access ({m})."); }
    m
}

impl GitHub {
    pub fn new(token: &str) -> Res<Self> {
        if token.is_empty() { return Err(Error::net("No GitHub token set.")); }
        let api = std::env::var("NXE_API").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| API_DEFAULT.into());
        let client = reqwest::Client::builder().user_agent("nxnative-easy-pc").connect_timeout(Duration::from_secs(30)).build()?;
        Ok(GitHub { token: token.into(), api: api.trim_end_matches('/').into(), client, scopes: Mutex::new(None) })
    }
    fn url(&self, p: &str) -> String { if p.starts_with("http") { p.into() } else { format!("{}{}", self.api, p) } }
    fn req(&self, method: &str, url: &str) -> reqwest::RequestBuilder { self.req_as(method, url, "application/vnd.github+json") }
    /// One Accept header only: reqwest appends duplicates, and GitHub answers JSON when both are sent.
    fn req_as(&self, method: &str, url: &str, accept: &str) -> reqwest::RequestBuilder {
        self.client.request(method.parse().unwrap(), url)
            .bearer_auth(&self.token)
            .header("Accept", accept)
            .header("X-GitHub-Api-Version", "2022-11-28")
    }
    async fn wait(&self, ms: u64) { sleep_ms(if FAST.load(Ordering::Relaxed) { 1 } else { ms }).await }

    pub async fn request(&self, method: &str, path: &str, o: Opts) -> Res<Option<reqwest::Response>> {
        let url = self.url(path);
        let mut last: Option<Error> = None;
        for attempt in 0..=o.retries {
            let accept = o.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("accept")).map_or("application/vnd.github+json", |(_, v)| v.as_str());
            let mut rb = self.req_as(method, &url, accept).timeout(Duration::from_secs(120));
            if let Some(j) = &o.json { rb = rb.json(j); }
            for (k, v) in o.headers.iter().filter(|(k, _)| !k.eq_ignore_ascii_case("accept")) { rb = rb.header(*k, v); }
            let r = match rb.send().await {
                Ok(r) => r,
                Err(e) => { last = Some(Error::net(format!("Network problem talking to GitHub: {e}"))); self.wait((1u64 << attempt.min(4)).min(20) * 1000).await; continue; }
            };
            let st = r.status().as_u16();
            if o.ok.contains(&st) { return Ok(Some(r)); }
            if st == 404 && o.allow404 { let _ = r.bytes().await; return Ok(None); }
            let ra = r.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
            let text = r.text().await.unwrap_or_default();
            let rate = (st == 403 || st == 429) && text.to_lowercase().contains("rate limit");
            if matches!(st, 500 | 502 | 503 | 504) || rate {
                last = Some(Error::gh(st, msg_of(&text), &url));
                self.wait(if ra > 0 { ra } else { ((1u64 << (attempt + 1).min(6)) ).min(60) } * 1000).await;
                continue;
            }
            return Err(Error::gh(st, explain(st, &text), url));
        }
        Err(last.unwrap_or_else(|| Error::net("Network problem talking to GitHub")))
    }
    pub async fn json(&self, method: &str, path: &str, o: Opts) -> Res<Value> {
        match self.request(method, path, o).await? {
            None => Ok(Value::Null),
            Some(r) => { let t = r.text().await?; Ok(if t.is_empty() { Value::Null } else { serde_json::from_str(&t)? }) }
        }
    }
    pub async fn get(&self, path: &str) -> Res<Value> { self.json("GET", path, Opts::default()).await }
    pub async fn get404(&self, path: &str) -> Res<Value> { self.json("GET", path, Opts::a404()).await }

    pub async fn pages(&self, path: &str, key: Option<&str>) -> Res<Vec<Value>> {
        let mut out = vec![];
        let sep = if path.contains('?') { "&" } else { "?" };
        for page in 1.. {
            let d = self.get(&format!("{path}{sep}per_page=100&page={page}")).await?;
            let items = match key { Some(k) => d[k].clone(), None => d };
            let arr = items.as_array().cloned().unwrap_or_default();
            let n = arr.len();
            out.extend(arr);
            if n < 100 { break; }
        }
        Ok(out)
    }

    // ---- account ----
    pub async fn whoami(&self) -> Res<Value> {
        let r = self.request("GET", "/user", Opts::default()).await?.unwrap();
        let sc = r.headers().get("x-oauth-scopes").and_then(|v| v.to_str().ok()).map(|s| s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect::<HashSet<_>>());
        *self.scopes.lock().unwrap() = sc;
        Ok(r.json().await?)
    }
    /// Classic tokens report scopes; fine-grained tokens do not (then nothing is reported missing).
    pub fn missing_scopes(&self) -> Vec<String> {
        match &*self.scopes.lock().unwrap() {
            None => vec![],
            Some(s) => ["repo", "workflow"].iter().filter(|x| !s.contains(**x)).map(|x| x.to_string()).collect(),
        }
    }

    // ---- repositories and files ----
    pub async fn repo(&self, owner: &str, name: &str) -> Res<Value> { self.get404(&format!("/repos/{owner}/{name}")).await }
    pub async fn create_repo(&self, owner: &str, login: &str, name: &str, private: bool, description: &str) -> Res<Value> {
        let path = if owner.eq_ignore_ascii_case(login) { "/user/repos".to_string() } else { format!("/orgs/{owner}/repos") };
        self.json("POST", &path, Opts::json(json!({"name": name, "private": private, "description": description, "auto_init": true, "has_issues": false, "has_wiki": false}))).await
    }
    pub async fn get_file(&self, owner: &str, name: &str, path: &str, git_ref: Option<&str>) -> Res<Option<Vec<u8>>> {
        let q = git_ref.map(|r| format!("?ref={r}")).unwrap_or_default();
        let d = self.get404(&format!("/repos/{owner}/{name}/contents/{path}{q}")).await?;
        if d.is_null() || d.is_array() { return Ok(None); }
        let c: String = d["content"].as_str().unwrap_or("").chars().filter(|c| !c.is_whitespace()).collect();
        Ok(Some(B64.decode(c).map_err(|e| Error::net(format!("Bad file content from GitHub: {e}")))?))
    }
    pub async fn put_file(&self, owner: &str, name: &str, path: &str, content: &[u8], message: &str) -> Res<()> {
        let url = format!("/repos/{owner}/{name}/contents/{path}");
        let existing = self.get404(&url).await?;
        let mut body = json!({"message": message, "content": B64.encode(content)});
        if existing.is_object() { body["sha"] = existing["sha"].clone(); }
        for attempt in 0..6u64 { // a brand-new repo can answer 404/409 for a moment
            match self.json("PUT", &url, Opts::json(body.clone())).await {
                Ok(_) => return Ok(()),
                Err(Error::Gh { status, .. }) if (status == 404 || status == 409) && attempt < 5 => self.wait(2000 + attempt * 2000).await,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
    pub async fn path_exists(&self, owner: &str, name: &str, path: &str, git_ref: Option<&str>) -> Res<bool> {
        let q = git_ref.map(|r| format!("?ref={r}")).unwrap_or_default();
        Ok(!self.get404(&format!("/repos/{owner}/{name}/contents/{path}{q}")).await?.is_null())
    }
    pub async fn latest_commit(&self, owner: &str, name: &str) -> Res<String> {
        Ok(self.get(&format!("/repos/{owner}/{name}/commits?per_page=1")).await?[0]["sha"].as_str().unwrap_or("").into())
    }
    pub async fn recent_commits(&self, owner: &str, name: &str, n: u32) -> Res<Vec<Value>> {
        Ok(self.get(&format!("/repos/{owner}/{name}/commits?per_page={n}")).await?.as_array().cloned().unwrap_or_default())
    }
    pub async fn resolve_commit(&self, owner: &str, name: &str, r: &str) -> Res<String> {
        Ok(self.get(&format!("/repos/{owner}/{name}/commits/{r}")).await?["sha"].as_str().unwrap_or("").into())
    }

    // ---- secrets ----
    pub async fn secret_exists(&self, owner: &str, name: &str, secret: &str) -> Res<bool> {
        Ok(!self.get404(&format!("/repos/{owner}/{name}/actions/secrets/{secret}")).await?.is_null())
    }
    pub async fn set_secret(&self, owner: &str, name: &str, secret: &str, value: &str) -> Res<()> {
        let key = self.get(&format!("/repos/{owner}/{name}/actions/secrets/public-key")).await?;
        let raw = B64.decode(key["key"].as_str().unwrap_or("")).map_err(|_| Error::net("GitHub sent a malformed public key."))?;
        let arr: [u8; 32] = raw.try_into().map_err(|_| Error::net("GitHub sent a malformed public key."))?;
        let pk = crypto_box::PublicKey::from(arr);
        let sealed = pk.seal(&mut crypto_box::aead::OsRng, value.as_bytes()).map_err(|_| Error::net("Could not encrypt the secret."))?;
        self.request("PUT", &format!("/repos/{owner}/{name}/actions/secrets/{secret}"),
            Opts::json(json!({"encrypted_value": B64.encode(sealed), "key_id": key["key_id"]}))).await?;
        Ok(())
    }

    // ---- releases ----
    pub async fn release_by_tag(&self, owner: &str, name: &str, tag: &str) -> Res<Value> { self.get404(&format!("/repos/{owner}/{name}/releases/tags/{tag}")).await }
    pub async fn list_releases(&self, owner: &str, name: &str) -> Res<Vec<Value>> { self.pages(&format!("/repos/{owner}/{name}/releases"), None).await }
    pub async fn create_release(&self, owner: &str, name: &str, tag: &str, title: &str, body: &str) -> Res<Value> {
        self.json("POST", &format!("/repos/{owner}/{name}/releases"), Opts::json(json!({"tag_name": tag, "name": title, "body": body}))).await
    }
    pub async fn delete_release(&self, owner: &str, name: &str, id: u64) -> Res<()> {
        self.request("DELETE", &format!("/repos/{owner}/{name}/releases/{id}"), Opts { ok: vec![204], allow404: true, ..Default::default() }).await?; Ok(())
    }
    pub async fn list_assets(&self, owner: &str, name: &str, release_id: u64) -> Res<Vec<Value>> { self.pages(&format!("/repos/{owner}/{name}/releases/{release_id}/assets"), None).await }
    pub async fn delete_asset(&self, owner: &str, name: &str, id: u64) -> Res<()> {
        self.request("DELETE", &format!("/repos/{owner}/{name}/releases/assets/{id}"), Opts { ok: vec![204], allow404: true, ..Default::default() }).await?; Ok(())
    }

    /// Upload bytes as a release asset. Not retried here.
    pub async fn upload_asset(&self, release: &Value, asset_name: &str, src: Src, hooks: Hooks, content_type: &str) -> Res<Value> {
        let base = release["upload_url"].as_str().unwrap_or("").split('{').next().unwrap_or("").to_string();
        let url = format!("{base}?name={}", urlencoding::encode(asset_name));
        let (body, length) = match src {
            Src::Bytes(b) => { let n = b.len() as u64; (reqwest::Body::from(b), n) }
            Src::File { path, offset, length } => {
                let mut f = tokio::fs::File::open(&path).await?;
                f.seek(std::io::SeekFrom::Start(offset)).await?;
                let stream = tokio_util::io::ReaderStream::with_capacity(f.take(length), 1 << 20).map(move |c| match c {
                    Ok(b) => { if hooks.is_cancelled() { Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled")) } else { hooks.bytes(b.len() as u64); Ok(b) } }
                    Err(e) => Err(e),
                });
                (reqwest::Body::wrap_stream(stream), length)
            }
        };
        let r = self.req("POST", &url).header("Content-Type", content_type).header("Content-Length", length).body(body).send().await;
        let r = match r {
            Ok(r) => r,
            Err(e) => {
                let s = format!("{e:?}");
                if s.contains("cancelled") { return Err(Error::Cancelled); }
                return Err(Error::gh(0, format!("Upload connection failed: {e}"), url));
            }
        };
        let st = r.status().as_u16();
        let text = r.text().await.unwrap_or_default();
        if st != 200 && st != 201 { return Err(Error::gh(st, explain(st, &text), url)); }
        Ok(serde_json::from_str(&text)?)
    }

    pub async fn read_asset(&self, owner: &str, name: &str, asset_id: u64) -> Res<Vec<u8>> {
        let o = Opts { headers: vec![("Accept", "application/octet-stream".into())], ..Default::default() };
        let r = self.request("GET", &format!("/repos/{owner}/{name}/releases/assets/{asset_id}"), o).await?.unwrap();
        Ok(r.bytes().await?.to_vec())
    }

    /// Download to `dest`, resuming a partial file with HTTP Range after any interruption.
    pub async fn download_asset(&self, owner: &str, name: &str, asset: &Value, dest: &Path, hooks: &Hooks, attempts: u32) -> Res<()> {
        let size = asset["size"].as_u64().unwrap_or(0);
        let url = self.url(&format!("/repos/{owner}/{name}/releases/assets/{}", asset["id"]));
        let mut last = String::new();
        for attempt in 0..attempts {
            let mut have = tokio::fs::metadata(dest).await.map(|m| m.len()).unwrap_or(0);
            if have > size { let _ = tokio::fs::remove_file(dest).await; have = 0; }
            if have == size && size > 0 || (size == 0 && dest.exists()) { return Ok(()); }
            let mut rb = self.req_as("GET", &url, "application/octet-stream");
            if have > 0 { rb = rb.header("Range", format!("bytes={have}-")); }
            let res: Res<bool> = async {
                let r = rb.send().await.map_err(|e| Error::net(format!("{e}")))?;
                let st = r.status().as_u16();
                if st == 416 { let _ = tokio::fs::remove_file(dest).await; return Ok(false); }
                if st != 200 && st != 206 { let t = r.text().await.unwrap_or_default(); return Err(Error::gh(st, explain(st, &t), url.clone())); }
                let append = have > 0 && st == 206; // server ignored Range otherwise
                let mut f = tokio::fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(dest).await?;
                let mut s = r.bytes_stream();
                while let Some(chunk) = s.next().await {
                    if hooks.is_cancelled() { return Err(Error::Cancelled); }
                    let b = chunk.map_err(|e| Error::net(format!("{e}")))?;
                    f.write_all(&b).await?;
                    hooks.bytes(b.len() as u64);
                }
                f.flush().await?;
                Ok(true)
            }.await;
            match res {
                Ok(true) => { if tokio::fs::metadata(dest).await.map(|m| m.len()).unwrap_or(0) == size { return Ok(()); } last = "Download ended early".into(); }
                Ok(false) => continue,
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                Err(Error::Gh { status, detail, url }) if status != 0 && status < 500 && status != 429 => return Err(Error::Gh { status, detail, url }),
                Err(e) => last = e.to_string(),
            }
            self.wait((1u64 << attempt.min(5)).min(30) * 1000).await;
        }
        Err(Error::net(format!("Download of {} kept failing: {last}", asset["name"].as_str().unwrap_or("file"))))
    }

    // ---- actions ----
    pub async fn dispatch(&self, owner: &str, name: &str, workflow: &str, git_ref: &str, inputs: Value) -> Res<()> {
        for attempt in 0..13 { // a workflow file added moments ago is not dispatchable at once
            let r = self.request("POST", &format!("/repos/{owner}/{name}/actions/workflows/{workflow}/dispatches"),
                Opts { json: Some(json!({"ref": git_ref, "inputs": inputs})), ok: vec![204, 200], ..Default::default() }).await;
            match r {
                Ok(_) => return Ok(()),
                Err(Error::Gh { status: 404, .. }) if attempt < 12 => self.wait(5000).await,
                Err(Error::Gh { status, detail, url }) => return Err(Error::gh(status, format!("{detail} (is {workflow} on the {git_ref} branch of {owner}/{name}?)"), url)),
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
    pub async fn list_runs(&self, owner: &str, name: &str, workflow: &str, limit: u32) -> Res<Vec<Value>> {
        Ok(self.get(&format!("/repos/{owner}/{name}/actions/workflows/{workflow}/runs?event=workflow_dispatch&per_page={limit}")).await?["workflow_runs"].as_array().cloned().unwrap_or_default())
    }
    pub async fn run(&self, owner: &str, name: &str, id: u64) -> Res<Value> { self.get(&format!("/repos/{owner}/{name}/actions/runs/{id}")).await }
    pub async fn run_jobs(&self, owner: &str, name: &str, id: u64) -> Res<Vec<Value>> {
        Ok(self.get(&format!("/repos/{owner}/{name}/actions/runs/{id}/jobs?per_page=50")).await?["jobs"].as_array().cloned().unwrap_or_default())
    }
    pub async fn cancel_run(&self, owner: &str, name: &str, id: u64) -> Res<()> {
        self.request("POST", &format!("/repos/{owner}/{name}/actions/runs/{id}/cancel"), Opts::ok(&[202, 200, 409])).await?; Ok(())
    }
    pub async fn job_log_tail(&self, owner: &str, name: &str, job_id: u64, lines: usize) -> String {
        let r = self.request("GET", &format!("/repos/{owner}/{name}/actions/jobs/{job_id}/logs"), Opts { retries: 1, ..Default::default() }).await;
        let Ok(Some(r)) = r else { return String::new() };
        let text = r.text().await.unwrap_or_default();
        let re = regex::Regex::new(r"(?m)^\d{4}-\d\d-\d\dT[\d:.]+Z ").unwrap();
        let text = re.replace_all(&text, "");
        let all: Vec<&str> = text.lines().collect();
        all[all.len().saturating_sub(lines + 1)..].join("\n").trim().to_string()
    }
}

