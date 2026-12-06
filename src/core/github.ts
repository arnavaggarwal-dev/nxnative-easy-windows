// Small GitHub REST client: just what the cloud build needs. No `gh` required.
import { createReadStream, promises as fsp } from "node:fs";
import { Readable } from "node:stream";

export class GitHubError extends Error {
  constructor(public status: number, public detail: string, public url = "") {
    super(status ? `GitHub ${status}: ${detail}` : detail);
  }
}
export class Cancelled extends Error {
  constructor() { super("Stopped"); }
}
/** Something the user can act on; the message is shown as is. */
export class BuildError extends Error {}

export type Json = any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const API_DEFAULT = "https://api.github.com";

export interface Hooks {
  onBytes?: (n: number) => void;
  cancelled?: () => boolean;
}

export class GitHub {
  api: string;
  scopes: Set<string> | null = null;
  /** Test hook: make retries instant. */
  static fast = false;

  constructor(public token: string, api?: string) {
    if (!token) throw new GitHubError(0, "No GitHub token set.");
    this.api = (api || process.env.NXE_API || API_DEFAULT).replace(/\/$/, "");
  }

  private url(p: string) { return p.startsWith("http") ? p : this.api + p; }
  private headers(extra: Record<string, string> = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "nxnative-easy-pc",
      ...extra,
    };
  }
  private wait(ms: number) { return sleep(GitHub.fast ? 1 : ms); }

  async request(method: string, path: string, o: { json?: Json; headers?: Record<string, string>; ok?: number[]; allow404?: boolean; retries?: number } = {}): Promise<Response | null> {
    const ok = o.ok ?? [200, 201, 202, 204];
    const retries = o.retries ?? 4;
    const url = this.url(path);
    let last: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let r: Response;
      try {
        r = await fetch(url, {
          method,
          headers: this.headers({ ...(o.json !== undefined ? { "Content-Type": "application/json" } : {}), ...o.headers }),
          body: o.json !== undefined ? JSON.stringify(o.json) : undefined,
          signal: AbortSignal.timeout(120_000),
        });
      } catch (e) {
        last = e;
        await this.wait(Math.min(2 ** attempt, 20) * 1000);
        continue;
      }
      if (ok.includes(r.status)) return r;
      if (r.status === 404 && o.allow404) { await r.arrayBuffer(); return null; }
      const text = await r.text();
      if ([500, 502, 503, 504].includes(r.status) || ([403, 429].includes(r.status) && /rate limit/i.test(text))) {
        last = new GitHubError(r.status, msgOf(text), url);
        const ra = Number(r.headers.get("retry-after") || 0);
        await this.wait((ra || Math.min(2 ** attempt * 2, 60)) * 1000);
        continue;
      }
      throw new GitHubError(r.status, explain(r.status, text), url);
    }
    if (last instanceof GitHubError) throw last;
    throw new GitHubError(0, `Network problem talking to GitHub: ${(last as Error)?.message ?? last}`, url);
  }

  async json(method: string, path: string, o: Parameters<GitHub["request"]>[2] = {}): Promise<Json> {
    const r = await this.request(method, path, o);
    if (!r) return null;
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  }

  async pages(path: string, key?: string, perPage = 100): Promise<Json[]> {
    const out: Json[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const d = await this.json("GET", `${path}${sep}per_page=${perPage}&page=${page}`);
      const items = key ? d[key] : d;
      out.push(...items);
      if (items.length < perPage) return out;
    }
  }

  // ---- account ----
  async whoami(): Promise<Json> {
    const r = (await this.request("GET", "/user"))!;
    const sc = r.headers.get("x-oauth-scopes");
    this.scopes = sc !== null ? new Set(sc.split(",").map((s) => s.trim()).filter(Boolean)) : null;
    return r.json();
  }
  /** Classic tokens report scopes; fine-grained tokens do not (then nothing is reported missing). */
  missingScopes(): string[] {
    if (!this.scopes) return [];
    return ["repo", "workflow"].filter((s) => !this.scopes!.has(s));
  }

  // ---- repositories and files ----
  repo(owner: string, name: string) { return this.json("GET", `/repos/${owner}/${name}`, { allow404: true }); }
  createRepo(owner: string, login: string, name: string, priv: boolean, description: string) {
    const path = owner.toLowerCase() === login.toLowerCase() ? "/user/repos" : `/orgs/${owner}/repos`;
    return this.json("POST", path, { json: { name, private: priv, description, auto_init: true, has_issues: false, has_wiki: false } });
  }
  async getFile(owner: string, name: string, path: string, ref?: string): Promise<Buffer | null> {
    const d = await this.json("GET", `/repos/${owner}/${name}/contents/${path}${ref ? `?ref=${ref}` : ""}`, { allow404: true });
    if (!d || Array.isArray(d)) return null;
    return Buffer.from(d.content, "base64");
  }
  async putFile(owner: string, name: string, path: string, content: Buffer | string, message: string) {
    const existing = await this.json("GET", `/repos/${owner}/${name}/contents/${path}`, { allow404: true });
    const body: Json = { message, content: Buffer.from(content).toString("base64") };
    if (existing && !Array.isArray(existing)) body.sha = existing.sha;
    for (let attempt = 0; attempt < 6; attempt++) { // a brand-new repo can answer 404/409 for a moment
      try { await this.json("PUT", `/repos/${owner}/${name}/contents/${path}`, { json: body }); return; }
      catch (e) {
        if (!(e instanceof GitHubError) || ![404, 409].includes(e.status) || attempt === 5) throw e;
        await this.wait(2000 + attempt * 2000);
      }
    }
  }
  async pathExists(owner: string, name: string, path: string, ref?: string) {
    return (await this.json("GET", `/repos/${owner}/${name}/contents/${path}${ref ? `?ref=${ref}` : ""}`, { allow404: true })) !== null;
  }
  async latestCommit(owner: string, name: string): Promise<string> {
    return (await this.json("GET", `/repos/${owner}/${name}/commits?per_page=1`))[0].sha;
  }
  async recentCommits(owner: string, name: string, n = 25): Promise<Json[]> {
    return this.json("GET", `/repos/${owner}/${name}/commits?per_page=${n}`);
  }
  async resolveCommit(owner: string, name: string, ref: string): Promise<string> {
    return (await this.json("GET", `/repos/${owner}/${name}/commits/${ref}`)).sha;
  }

  // ---- secrets ----
  async secretExists(owner: string, name: string, secret: string) {
    return (await this.json("GET", `/repos/${owner}/${name}/actions/secrets/${secret}`, { allow404: true })) !== null;
  }
  async setSecret(owner: string, name: string, secret: string, value: string) {
    const sodium = (await import("libsodium-wrappers")).default;
    await sodium.ready;
    const key = await this.json("GET", `/repos/${owner}/${name}/actions/secrets/public-key`);
    const sealed = sodium.crypto_box_seal(sodium.from_string(value), sodium.from_base64(key.key, sodium.base64_variants.ORIGINAL));
    await this.request("PUT", `/repos/${owner}/${name}/actions/secrets/${secret}`, {
      json: { encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL), key_id: key.key_id },
    });
  }

  // ---- releases ----
  releaseByTag(owner: string, name: string, tag: string) { return this.json("GET", `/repos/${owner}/${name}/releases/tags/${tag}`, { allow404: true }); }
  listReleases(owner: string, name: string) { return this.pages(`/repos/${owner}/${name}/releases`); }
  createRelease(owner: string, name: string, tag: string, title: string, body: string) {
    return this.json("POST", `/repos/${owner}/${name}/releases`, { json: { tag_name: tag, name: title, body } });
  }
  deleteRelease(owner: string, name: string, id: number) {
    return this.request("DELETE", `/repos/${owner}/${name}/releases/${id}`, { ok: [204], allow404: true });
  }
  listAssets(owner: string, name: string, releaseId: number) { return this.pages(`/repos/${owner}/${name}/releases/${releaseId}/assets`); }
  deleteAsset(owner: string, name: string, id: number) {
    return this.request("DELETE", `/repos/${owner}/${name}/releases/assets/${id}`, { ok: [204], allow404: true });
  }

  /** Upload bytes [offset, offset+length) of a file (or a Buffer) as a release asset. Not retried here. */
  async uploadAsset(release: Json, assetName: string, src: Buffer | { path: string; offset: number; length: number }, hooks: Hooks = {}, contentType = "application/octet-stream"): Promise<Json> {
    const base = String(release.upload_url).split("{")[0];
    const url = `${base}?name=${encodeURIComponent(assetName)}`;
    let body: BodyInit; let length: number;
    if (Buffer.isBuffer(src)) { body = new Uint8Array(src); length = src.length; }
    else {
      length = src.length;
      const file = createReadStream(src.path, { start: src.offset, end: src.offset + src.length - 1, highWaterMark: 1 << 20 });
      const gen = async function* () {
        for await (const chunk of file) {
          if (hooks.cancelled?.()) { file.destroy(); throw new Cancelled(); }
          hooks.onBytes?.(chunk.length);
          yield chunk;
        }
      };
      body = Readable.toWeb(Readable.from(gen())) as unknown as BodyInit;
    }
    let r: Response;
    try {
      r = await fetch(url, {
        method: "POST",
        headers: this.headers({ "Content-Type": contentType, "Content-Length": String(length) }),
        body,
        // @ts-expect-error undici option for streaming request bodies
        duplex: "half",
      });
    } catch (e) {
      if (e instanceof Cancelled || (e as Error)?.cause instanceof Cancelled) throw new Cancelled();
      throw new GitHubError(0, `Upload connection failed: ${(e as Error).message}`, url);
    }
    const text = await r.text();
    if (r.status !== 200 && r.status !== 201) throw new GitHubError(r.status, explain(r.status, text), url);
    return JSON.parse(text);
  }

  async readAsset(owner: string, name: string, assetId: number): Promise<Buffer> {
    const r = (await this.request("GET", `/repos/${owner}/${name}/releases/assets/${assetId}`, { headers: { Accept: "application/octet-stream" } }))!;
    return Buffer.from(await r.arrayBuffer());
  }

  /** Download to `dest`, resuming a partial file with HTTP Range after any interruption. */
  async downloadAsset(owner: string, name: string, asset: Json, dest: string, hooks: Hooks = {}, attempts = 8): Promise<void> {
    const size = Number(asset.size);
    const url = this.url(`/repos/${owner}/${name}/releases/assets/${asset.id}`);
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let have = await fsp.stat(dest).then((s) => s.size, () => 0);
      if (have > size) { await fsp.rm(dest); have = 0; }
      if (have === size) return;
      const headers = this.headers({ Accept: "application/octet-stream", ...(have ? { Range: `bytes=${have}-` } : {}) });
      try {
        const r = await fetch(url, { headers, redirect: "follow" });
        if (r.status === 416) { await fsp.rm(dest, { force: true }); await r.arrayBuffer(); continue; }
        if (r.status !== 200 && r.status !== 206) throw new GitHubError(r.status, explain(r.status, await r.text()), url);
        if (r.status === 200 && have) have = 0; // server ignored Range
        const fh = await fsp.open(dest, have ? "a" : "w");
        try {
          for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
            if (hooks.cancelled?.()) throw new Cancelled();
            await fh.write(chunk);
            hooks.onBytes?.(chunk.length);
          }
        } finally { await fh.close(); }
        if ((await fsp.stat(dest)).size === size) return;
        last = new GitHubError(0, "Download ended early");
      } catch (e) {
        if (e instanceof Cancelled) throw e;
        if (e instanceof GitHubError && e.status && e.status < 500 && e.status !== 429) throw e;
        last = e;
      }
      await this.wait(Math.min(2 ** attempt, 30) * 1000);
    }
    throw new GitHubError(0, `Download of ${asset.name} kept failing: ${(last as Error)?.message ?? last}`);
  }

  // ---- actions ----
  async dispatch(owner: string, name: string, workflow: string, ref: string, inputs: Record<string, string>) {
    for (let attempt = 0; attempt < 13; attempt++) { // a workflow file added moments ago is not dispatchable at once
      try { await this.request("POST", `/repos/${owner}/${name}/actions/workflows/${workflow}/dispatches`, { json: { ref, inputs }, ok: [204, 200] }); return; }
      catch (e) {
        if (!(e instanceof GitHubError) || e.status !== 404 || attempt === 12) {
          if (e instanceof GitHubError) throw new GitHubError(e.status, `${e.detail} (is ${workflow} on the ${ref} branch of ${owner}/${name}?)`, e.url);
          throw e;
        }
        await this.wait(5000);
      }
    }
  }
  async listRuns(owner: string, name: string, workflow: string, limit = 20): Promise<Json[]> {
    return (await this.json("GET", `/repos/${owner}/${name}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=${limit}`)).workflow_runs;
  }
  run(owner: string, name: string, id: number) { return this.json("GET", `/repos/${owner}/${name}/actions/runs/${id}`); }
  async runJobs(owner: string, name: string, id: number): Promise<Json[]> {
    return (await this.json("GET", `/repos/${owner}/${name}/actions/runs/${id}/jobs?per_page=50`)).jobs;
  }
  cancelRun(owner: string, name: string, id: number) { return this.request("POST", `/repos/${owner}/${name}/actions/runs/${id}/cancel`, { ok: [202, 200, 409] }); }
  async jobLogTail(owner: string, name: string, jobId: number, lines = 40): Promise<string> {
    try {
      const r = await this.request("GET", `/repos/${owner}/${name}/actions/jobs/${jobId}/logs`, { retries: 1 });
      const text = (await r!.text()).replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "");
      return text.split(/\r?\n/).slice(-lines - 1).join("\n").trim();
    } catch { return ""; }
  }
}

function msgOf(text: string): string {
  try { return JSON.parse(text).message ?? text.slice(0, 200); } catch { return text.slice(0, 200); }
}
function explain(status: number, text: string): string {
  const m = msgOf(text);
  if (status === 401) return "The token was rejected (expired or mistyped).";
  if (status === 403 && /resource not accessible/i.test(m)) return `${m}. The token is missing a permission (needs repo + workflow).`;
  if (status === 404) return `Not found or no access (${m}).`;
  return m;
}
