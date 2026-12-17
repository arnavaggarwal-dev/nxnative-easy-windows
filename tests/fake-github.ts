// A just-enough GitHub for end-to-end tests: repos, contents, secrets, releases, workflow runs.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import sodium from "libsodium-wrappers";

interface Asset { id: number; name: string; size: number; state: string }
interface Release { id: number; tag_name: string; name: string; body: string; assets: Asset[]; created_at: string }
interface Run { id: number; status: string; conclusion: string | null; polls: number; html_url: string; event: string }

export class FakeGitHub {
  token = "tok"; login = "alice"; scopes: string | null = "repo, workflow";
  repos = new Map<string, { private: boolean; files: Map<string, Buffer> }>();
  secrets = new Map<string, Map<string, string>>();
  releases = new Map<string, Release[]>();
  blobs = new Map<number, Buffer>();
  runs: Run[] = [];
  supported = new Set(["0100AAAA00000000"]);
  nextId = 1000; failRun = false; failUploadOnce = new Set<string>(); dropDownloadOnce = true;
  ipa = randomBytes(3_300_000); ipaPart = 1_000_000;
  log: string[] = []; dispatches: Record<string, string>[] = [];
  private kp!: { publicKey: Uint8Array; privateKey: Uint8Array };
  srv!: http.Server; url = "";

  static async start(): Promise<FakeGitHub> {
    await sodium.ready;
    const f = new FakeGitHub();
    f.kp = sodium.crypto_box_keypair();
    f.srv = http.createServer((q, s) => { f.handle(q, s).catch((e) => { s.writeHead(500); s.end(String(e)); }); });
    await new Promise<void>((r) => f.srv.listen(0, "127.0.0.1", r));
    f.url = `http://127.0.0.1:${(f.srv.address() as AddressInfo).port}`;
    return f;
  }
  close() { this.srv.closeAllConnections(); return new Promise<void>((r) => this.srv.close(() => r())); }
  nid() { return ++this.nextId; }
  addRelease(repo: string, tag: string, assets: Record<string, Buffer> = {}, name = tag) {
    const rel: Release = { id: this.nid(), tag_name: tag, name, body: "", assets: [], created_at: "2026-01-01T00:00:00Z" };
    if (!this.releases.has(repo)) this.releases.set(repo, []);
    this.releases.get(repo)!.push(rel);
    for (const [n, d] of Object.entries(assets)) this.addAsset(rel, n, d);
    return rel;
  }
  addAsset(rel: Release, name: string, data: Buffer, state = "uploaded") {
    const a = { id: this.nid(), name, size: data.length, state };
    this.blobs.set(a.id, data); rel.assets.push(a); return a;
  }
  private complete(run: Run) {
    run.status = "completed"; run.conclusion = this.failRun ? "failure" : "success";
    if (this.failRun) return;
    const assets: Record<string, Buffer> = { "ipa.sha256": Buffer.from(`${createHash("sha256").update(this.ipa).digest("hex")}  Test Game.ipa\n`) };
    for (let i = 0, p = 0; p < this.ipa.length; i++, p += this.ipaPart) assets[`ipa.part${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`] = this.ipa.subarray(p, p + this.ipaPart);
    this.addRelease("alice/nxnative-build", `ipa-${run.id}`, assets, `Test Game IPA (run ${run.id})`);
  }
  private rel(r: Release, key: string) { return { ...r, upload_url: `${this.url}/repos/${key}/upload/releases/${r.id}/assets{?name,label}` }; }

  private async handle(q: http.IncomingMessage, s: http.ServerResponse) {
    const u = new URL(q.url!, this.url); const p = u.pathname; const method = q.method!;
    this.log.push(`${method} ${p}`);
    const send = (code: number, body: unknown = "", headers: Record<string, string> = {}, ctype = "application/json") => {
      const b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      s.writeHead(code, { "Content-Type": ctype, "Content-Length": b.length, ...headers }); s.end(b);
    };
    const readBody = async () => { const c: Buffer[] = []; for await (const x of q) c.push(x as Buffer); return Buffer.concat(c); };
    let m: RegExpExecArray | null;
    if ((m = /^\/blob\/(\d+)$/.exec(p))) { // redirect target: must NOT carry the token
      if (q.headers.authorization) return send(400, { message: "token leaked to redirect host" });
      const data = this.blobs.get(Number(m[1]))!;
      const rng = q.headers.range;
      if (rng) return send(206, data.subarray(Number(/bytes=(\d+)-/.exec(rng)![1])), {}, "application/octet-stream");
      if (this.dropDownloadOnce && data.length > 500_000) {
        this.dropDownloadOnce = false;
        s.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
        s.write(data.subarray(0, Math.floor(data.length / 3)));
        setTimeout(() => s.destroy(), 20); return;
      }
      return send(200, data, {}, "application/octet-stream");
    }
    if (q.headers.authorization !== `Bearer ${this.token}`) { await readBody(); return send(401, { message: "Bad credentials" }); }
    if (p === "/user" && method === "GET") return send(200, { login: this.login }, this.scopes !== null ? { "X-OAuth-Scopes": this.scopes } : {});
    if (p === "/user/repos" && method === "POST") {
      const b = JSON.parse((await readBody()).toString());
      this.repos.set(`${this.login}/${b.name}`, { private: b.private, files: new Map([["README.md", Buffer.from("#")]]) });
      return send(201, { name: b.name, private: b.private, default_branch: "main" });
    }
    if (p === "/repos/seedds/nxnative/commits") return send(200, [{ sha: "a".repeat(40), commit: { message: "x", author: { date: "2026-01-01" } } }]);
    if ((m = /^\/repos\/seedds\/nxnative\/commits\/(.+)$/.exec(p))) return send(200, { sha: m[1].length < 40 ? (m[1].repeat(40)).slice(0, 40) : m[1] });
    if ((m = /^\/repos\/seedds\/nxnative\/contents\/dm\/games\/(\w+)$/.exec(p))) return this.supported.has(m[1]) ? send(200, [{ name: "game.tsv" }]) : send(404, { message: "Not Found" });
    const rm = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
    if (!rm) return send(404, { message: "Not Found" });
    const key = `${rm[1]}/${rm[2]}`; const rest = rm[3] ?? "";
    const repo = this.repos.get(key);
    if (!repo) { await readBody(); return send(404, { message: "Not Found" }); }
    if (rest === "") return send(200, { name: rm[2], private: repo.private, default_branch: "main" });
    if ((m = /^\/contents\/(.+)$/.exec(rest))) {
      if (method === "GET") { const f = repo.files.get(m[1]); return f ? send(200, { content: f.toString("base64"), sha: "s" + m[1] }) : send(404, { message: "Not Found" }); }
      const b = JSON.parse((await readBody()).toString()); repo.files.set(m[1], Buffer.from(b.content, "base64")); return send(201, { content: { path: m[1] } });
    }
    if (rest === "/actions/secrets/public-key") return send(200, { key_id: "kid1", key: sodium.to_base64(this.kp.publicKey, sodium.base64_variants.ORIGINAL) });
    if ((m = /^\/actions\/secrets\/(\w+)$/.exec(rest))) {
      if (!this.secrets.has(key)) this.secrets.set(key, new Map());
      const sec = this.secrets.get(key)!;
      if (method === "GET") return sec.has(m[1]) ? send(200, { name: m[1] }) : send(404, { message: "Not Found" });
      const b = JSON.parse((await readBody()).toString());
      sec.set(m[1], Buffer.from(sodium.crypto_box_seal_open(sodium.from_base64(b.encrypted_value, sodium.base64_variants.ORIGINAL), this.kp.publicKey, this.kp.privateKey)).toString());
      return send(201, {});
    }
    if (!this.releases.has(key)) this.releases.set(key, []);
    const rels = this.releases.get(key)!;
    const page = Number(u.searchParams.get("page") ?? 1), per = Number(u.searchParams.get("per_page") ?? 30);
    if (rest === "/releases" && method === "GET") return send(200, rels.slice((page - 1) * per, page * per).map((r) => this.rel(r, key)));
    if (rest === "/releases" && method === "POST") {
      const b = JSON.parse((await readBody()).toString());
      const r: Release = { id: this.nid(), tag_name: b.tag_name, name: b.name, body: b.body ?? "", assets: [], created_at: "2026-01-02T00:00:00Z" };
      rels.push(r); return send(201, this.rel(r, key));
    }
    if ((m = /^\/releases\/tags\/(.+)$/.exec(rest))) { const r = rels.find((x) => x.tag_name === m![1]); return r ? send(200, this.rel(r, key)) : send(404, { message: "Not Found" }); }
    if ((m = /^\/releases\/(\d+)$/.exec(rest)) && method === "DELETE") { this.releases.set(key, rels.filter((r) => r.id !== Number(m![1]))); return send(204); }
    if ((m = /^\/releases\/(\d+)\/assets$/.exec(rest))) { const r = rels.find((x) => x.id === Number(m![1]))!; return send(200, r.assets.slice((page - 1) * per, page * per)); }
    if ((m = /^\/releases\/assets\/(\d+)$/.exec(rest))) {
      const aid = Number(m[1]);
      if (method === "DELETE") { for (const r of rels) r.assets = r.assets.filter((a) => a.id !== aid); return send(204); }
      // like GitHub: a JSON Accept alongside octet-stream gets metadata, not the file
      const acc = q.headers.accept ?? ""; if (acc.includes("octet-stream") && !acc.includes("json")) return send(302, "", { Location: `${this.url.replace("127.0.0.1", "localhost")}/blob/${aid}` });
      return send(200, rels.flatMap((r) => r.assets).find((a) => a.id === aid));
    }
    if ((m = /^\/upload\/releases\/(\d+)\/assets$/.exec(rest))) {
      const r = rels.find((x) => x.id === Number(m![1]))!; const nm = u.searchParams.get("name")!;
      if (!q.headers["content-length"] || q.headers["transfer-encoding"] === "chunked") { await readBody(); return send(400, { message: "chunked upload not accepted" }); }
      const data = await readBody();
      if (this.failUploadOnce.delete(nm)) { this.addAsset(r, nm, data.subarray(0, data.length >> 1), "starter"); return send(500, { message: "boom" }); }
      if (r.assets.some((a) => a.name === nm)) return send(422, { message: "already_exists" });
      return send(201, this.addAsset(r, nm, data));
    }
    if ((m = /^\/actions\/workflows\/([\w.]+)\/dispatches$/.exec(rest))) {
      const b = JSON.parse((await readBody()).toString());
      if (!repo.files.has(".github/workflows/" + m[1])) return send(404, { message: "workflow not found" });
      this.dispatches.push(b.inputs);
      this.runs.push({ id: this.nid(), status: "queued", conclusion: null, polls: 0, html_url: "https://example.invalid/run", event: "workflow_dispatch" });
      return send(204);
    }
    if (/^\/actions\/workflows\/[\w.]+\/runs$/.test(rest)) return send(200, { workflow_runs: [...this.runs].reverse() });
    if ((m = /^\/actions\/runs\/(\d+)$/.exec(rest))) {
      const run = this.runs.find((r) => r.id === Number(m![1]))!; run.polls++;
      if (run.polls === 2) run.status = "in_progress";
      if (run.polls >= 4 && run.status !== "completed") this.complete(run);
      return send(200, run);
    }
    if ((m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest))) {
      const run = this.runs.find((r) => r.id === Number(m![1]))!; const done = run.status === "completed";
      return send(200, { jobs: [{ id: 77, steps: [{ name: "Pick Xcode", status: "completed", conclusion: "success" }, { name: "Build IPA", status: done ? "completed" : "in_progress", conclusion: done ? (this.failRun ? "failure" : "success") : null }] }] });
    }
    if (/^\/actions\/jobs\/\d+\/logs$/.test(rest)) return send(200, "2026-01-01T00:00:00.0000000Z no profile found\n2026-01-01T00:00:01.0000000Z exit 1\n", {}, "text/plain");
    return send(404, { message: `unhandled ${method} ${p}` });
  }
}
