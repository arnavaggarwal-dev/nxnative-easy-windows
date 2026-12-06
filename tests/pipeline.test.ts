import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, statSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeGitHub } from "./fake-github";
import { makeKeys, makeNsp } from "./helpers";
import { GitHub } from "../src/core/github";
import * as P from "../src/core/pipeline";

const BASE = 0x0100AAAA00000000n, UPD = 0x0100AAAA00000800n, DLC1 = 0x0100AAAA00001001n, OTHER_DLC = 0x0100BBBB00001001n;
const assets = { workflow: readFileSync("assets/ipa.yml.tmpl", "utf8"), handheld: readFileSync("assets/handheld.txt") };

let fake: FakeGitHub, tmp: string, cfg: P.Settings, job: P.Job, saved: P.BuildState;
const save = (s: Partial<P.BuildState>, clear?: boolean) => { saved = clear ? ({ ...s } as P.BuildState) : { ...saved, ...s }; };
const ctx = (over: Partial<P.Ctx> = {}): P.Ctx => ({ log() {}, progress() {}, cancelled: () => false, pollMs: 30, ...over });
const run = (c = ctx()) => P.runBuild(cfg, job, c, assets, save);

beforeEach(async () => {
  GitHub.fast = true; P.tunables.partSize = 1_000_000;
  fake = await FakeGitHub.start();
  process.env.NXE_API = fake.url;
  tmp = mkdtempSync(path.join(os.tmpdir(), "nxe-p-"));
  const game = path.join(tmp, "game"), dlc = path.join(tmp, "dlc"), out = path.join(tmp, "out");
  mkdirSync(game); mkdirSync(dlc);
  makeNsp(path.join(game, "base.nsp"), BASE, 2_300_000); makeNsp(path.join(game, "upd.nsp"), UPD, 300_000);
  makeNsp(path.join(dlc, "dlc1.nsp"), DLC1, 100_000); makeNsp(path.join(dlc, "other.nsp"), OTHER_DLC, 1000);
  const keys = makeKeys(path.join(tmp, "prod.keys"));
  cfg = { token: "tok", owner: "", runnerRepo: "nxnative-runner", buildRepo: "nxnative-build", engine: "pinned", secretFingerprints: {} };
  job = { keysPath: keys, gamePath: game, dlcPath: dlc, outputDir: out, titleId: "", allowUnprofiled: false };
  saved = { phase: "" };
});
afterEach(async () => { await fake.close(); delete process.env.NXE_API; });

describe("full build", () => {
  it("sets up GitHub, uploads in the layout ipa.yml expects, builds, downloads and verifies", async () => {
    const r = await run();
    expect(fake.repos.get("alice/nxnative-build")!.private).toBe(true);
    expect(fake.repos.get("alice/nxnative-runner")!.private).toBe(false);
    const wf = fake.repos.get("alice/nxnative-runner")!.files.get(".github/workflows/ipa.yml")!.toString();
    expect(wf).toContain("GH_REPO: alice/nxnative-build"); expect(wf).not.toContain("{{BUILD_REPO}}");
    expect(fake.repos.get("alice/nxnative-runner")!.files.get("handheld.txt")!.toString()).toMatch(/^# baked/);
    expect(fake.secrets.get("alice/nxnative-runner")!.get("PROD_KEYS")).toBe(readFileSync(path.join(tmp, "prod.keys"), "utf8"));
    expect(fake.secrets.get("alice/nxnative-runner")!.get("STORAGE_TOKEN")).toBe("tok");
    const rel = fake.releases.get("alice/nxnative-build")!.find((x) => x.tag_name === "inputs-0100aaaa00000000")!;
    const by = new Map(rel.assets.map((a) => [a.name, fake.blobs.get(a.id)!]));
    const rows = by.get("files.tsv")!.toString().trim().split("\n").map((l) => l.split("\t"));
    expect(rows.map((x) => x[1])).toEqual(["base.nsp", "upd.nsp", "dlc1.nsp"]); // other game's DLC left out
    for (const [fid, name, size] of rows) {
      const joined = Buffer.concat([...by.keys()].filter((n) => n.startsWith(fid + ".part")).sort().map((n) => by.get(n)!));
      const src = [path.join(tmp, "game", name), path.join(tmp, "dlc", name)].find(existsSync)!;
      expect(joined.equals(readFileSync(src))).toBe(true); expect(joined.length).toBe(Number(size));
    }
    expect([...by.keys()].filter((n) => n.startsWith("f0.part")).length).toBe(3);
    expect(fake.dispatches).toEqual([{ game: "0100AAAA00000000", release: "inputs-0100aaaa00000000", nxnative: P.PINNED_NXNATIVE }]);
    expect(path.basename(r.path)).toBe("Test Game.ipa");
    expect(readFileSync(r.path).equals(fake.ipa)).toBe(true); // came through a cross-host redirect with a cut-off
    expect(readdirSync(path.dirname(r.path)).filter((n) => n.startsWith(".nxcloud"))).toEqual([]);
    expect(saved.phase).toBe("done");
  }, 30_000);

  it("reuses uploads on a second run and does not resend unchanged keys", async () => {
    await run();
    const uploads = () => fake.log.filter((l) => l.includes("/upload/releases/")).length;
    const n = uploads();
    fake.secrets.get("alice/nxnative-runner")!.set("PROD_KEYS", "changed-by-hand");
    job.outputDir += "2";
    await run();
    expect(uploads()).toBe(n);
    expect(fake.secrets.get("alice/nxnative-runner")!.get("PROD_KEYS")).toBe("changed-by-hand");
  }, 30_000);

  it("normalises Windows line endings in prod.keys before storing the secret", async () => {
    makeKeys(job.keysPath, undefined, true);
    await run();
    expect(fake.secrets.get("alice/nxnative-runner")!.get("PROD_KEYS")).not.toContain("\r");
  }, 30_000);

  it("reuses a release made by the user's own uploader (different ids)", async () => {
    fake.repos.set("alice/nxnative-build", { private: true, files: new Map() });
    const inputs = await P.scanInputs(job.keysPath, job.gamePath, job.dlcPath);
    const a: Record<string, Buffer> = {}; let rows = "";
    inputs.packages.forEach((p, i) => { const d = readFileSync(p.path); a[`file${i}.part00`] = d.subarray(0, 900_000); a[`file${i}.part01`] = d.subarray(900_000); rows += `file${i}\t${p.name}\t${d.length}\n`; });
    a["files.tsv"] = Buffer.from(rows);
    fake.addRelease("alice/nxnative-build", "inputs", a);
    await run();
    expect(fake.dispatches[0].release).toBe("inputs");
    expect(fake.log.some((l) => l.includes("upload/releases"))).toBe(false);
  }, 30_000);

  it("survives a dropped upload connection", async () => {
    fake.failUploadOnce.add("f0.part001");
    await run();
    const rel = fake.releases.get("alice/nxnative-build")!.find((x) => x.tag_name.startsWith("inputs-"))!;
    expect(rel.assets.every((x) => x.state === "uploaded")).toBe(true);
    expect(rel.assets.filter((x) => x.name === "f0.part001").length).toBe(1);
  }, 30_000);

  it("waits for a freshly created workflow instead of failing", async () => {
    let n = 0; const orig = GitHub.prototype.request;
    GitHub.prototype.request = async function (this: GitHub, method, p, o) {
      if (p.endsWith("/dispatches") && n < 3) { n++; const { GitHubError } = await import("../src/core/github"); throw new GitHubError(404, "Not Found", p); }
      return orig.call(this, method, p, o);
    };
    try { await run(); } finally { GitHub.prototype.request = orig; }
    expect(n).toBe(3); expect(fake.dispatches.length).toBe(1);
  }, 30_000);
});

describe("refusals and failures", () => {
  it("reports the failed step and the last log lines", async () => {
    fake.failRun = true;
    await expect(run()).rejects.toThrow(/Failed step: Build IPA[\s\S]*no profile found/);
  }, 30_000);
  it("refuses a game nxnative has no profile for (unless allowed)", async () => {
    fake.supported.clear();
    await expect(run()).rejects.toThrow(/no game profile/);
    expect(fake.dispatches).toEqual([]);
    job.allowUnprofiled = true; await run(); expect(fake.dispatches.length).toBe(1);
  }, 30_000);
  it("never uploads game files to a public storage repo", async () => {
    fake.repos.set("alice/nxnative-build", { private: false, files: new Map() });
    await expect(run()).rejects.toThrow(/PUBLIC/);
    expect(fake.releases.get("alice/nxnative-build") ?? []).toEqual([]);
  });
  it("explains missing token scopes and rejected tokens", async () => {
    fake.scopes = "gist"; await expect(run()).rejects.toThrow(/repo.*workflow/);
    fake.scopes = "repo, workflow"; cfg.token = "wrong"; await expect(run()).rejects.toThrow(/rejected/);
  });
  it("asks which game when a folder holds two", async () => {
    makeNsp(path.join(tmp, "game", "second.nsp"), 0x0100CCCC00000000n, 10);
    await expect(P.scanInputs(job.keysPath, job.gamePath, job.dlcPath)).rejects.toBeInstanceOf(P.AmbiguousGame);
    const ok = await P.scanInputs(job.keysPath, job.gamePath, job.dlcPath, "0100CCCC00000000");
    expect(ok.packages.map((p) => p.name)).toEqual(["second.nsp"]);
  });
  it("keeps only the newest update", async () => {
    unlinkSync(path.join(tmp, "game", "upd.nsp"));
    makeNsp(path.join(tmp, "game", "G [0100AAAA00000800][v65536].nsp"), UPD, 10);
    makeNsp(path.join(tmp, "game", "G [0100AAAA00000800][v131072].nsp"), UPD, 10);
    const got = await P.scanInputs(job.keysPath, path.join(tmp, "game"), "");
    expect(got.packages.filter((p) => p.kind === "update").map((p) => p.version)).toContain(131072);
    expect(got.skipped.some((s) => s.why === "older update")).toBe(true);
  });
  it("scans without prod.keys from file names and says so, so the Files step works before Keys", async () => {
    const d = path.join(tmp, "named"); mkdirSync(d);
    makeNsp(path.join(d, "Game [0100AAAA00000000].nsp"), BASE, 10);
    const got = await P.scanInputs("", d, "");
    expect(got.titleId).toBe("0100AAAA00000000");
    expect(got.warnings.join(" ")).toMatch(/No prod.keys/);
  });
});

describe("download", () => {
  it("resumes after being stopped, and rejects a checksum mismatch without path escape", async () => {
    await run();
    const runId = fake.runs.at(-1)!.id; const gh = new GitHub("tok"); const out = path.join(tmp, "resume");
    let calls = 0, stop = false;
    await expect(P.downloadIpa(gh, "alice", "nxnative-build", runId, out, ctx({ progress: () => { if (++calls === 3) stop = true; }, cancelled: () => stop }))).rejects.toThrow("Stopped");
    expect(existsSync(path.join(out, `.nxcloud-${runId}`))).toBe(true);
    const p = await P.downloadIpa(gh, "alice", "nxnative-build", runId, out, ctx());
    expect(readFileSync(p).equals(fake.ipa)).toBe(true);
    const rel = fake.releases.get("alice/nxnative-build")!.find((x) => x.tag_name === `ipa-${runId}`)!;
    fake.blobs.set(rel.assets.find((a) => a.name === "ipa.sha256")!.id, Buffer.from("0".repeat(64) + "  ../../evil.ipa\n"));
    await expect(P.downloadIpa(gh, "alice", "nxnative-build", runId, path.join(tmp, "bad"), ctx())).rejects.toThrow(/does not match/);
    expect(readdirSync(path.join(tmp, "bad")).filter((n) => n.endsWith(".ipa"))).toEqual([]);
    expect(existsSync(path.join(tmp, "..", "evil.ipa"))).toBe(false);
  }, 40_000);
  it("lists finished builds and input releases", async () => {
    await run(); const gh = new GitHub("tok");
    const b = await P.listBuilds(gh, "alice", "nxnative-build");
    expect(b.length).toBe(1); expect(b[0].title).toMatch(/^Test Game IPA/);
    const i = await P.listInputs(gh, "alice", "nxnative-build");
    expect(i[0].tag).toBe("inputs-0100aaaa00000000"); expect(i[0].bytes).toBeGreaterThan(2_000_000);
  }, 30_000);
});
void statSync;
