// The whole cloud build as steps: setup -> scan -> upload -> build -> download.
// UI-agnostic: the app drives it through `Ctx`.
import { createHash } from "node:crypto";
import { createReadStream, promises as fsp } from "node:fs";
import path from "node:path";
import { BuildError, Cancelled, GitHub, GitHubError, Json } from "./github";
import { PACKAGE_EXT, PackageInfo, checkKeys, inspectPackage, loadKeys, KeysError, Keys } from "./switchfiles";

export const WORKFLOW = "ipa.yml";
export const UPSTREAM: [string, string] = ["seedds", "nxnative"];
export const PINNED_NXNATIVE = "581f9c1dbcee690b24f4e2a376ca51e2f4fa07b1"; // the runner workflow's default
export const STAGES = ["setup", "scan", "upload", "build", "download"] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_TITLES: Record<Stage, string> = {
  setup: "Set up GitHub", scan: "Read game files", upload: "Upload to your private storage",
  build: "Build on a Mac runner", download: "Download the IPA",
};
export const tunables = { partSize: 1900 * 1024 * 1024 }; // GitHub allows 2 GiB per asset; same split the workflow uses

export { BuildError, Cancelled };
export class AmbiguousGame extends BuildError {
  constructor(public ids: Record<string, string>) {
    super("These files belong to several games: " + Object.entries(ids).map(([i, n]) => (n ? `${i} (${n})` : i)).join(", ") + ". Choose one.");
  }
}

export interface Ctx {
  log(msg: string): void;
  progress(stage: Stage, frac: number, text: string): void; // frac -1 = unknown
  cancelled(): boolean;
  pollMs: number;
  /** names for games, from the catalog */
  nameFor?(titleId: string): string;
}
const check = (ctx: Ctx) => { if (ctx.cancelled()) throw new Cancelled(); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function nap(ctx: Ctx, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) { check(ctx); await sleep(Math.min(200, Math.max(end - Date.now(), 0))); }
}

export function fmtSize(n: number): string {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return i === 0 ? `${Math.round(n)} B` : `${n.toFixed(1)} ${u[i]}`;
}
export function fmtTime(sec: number): string {
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(sec % 60).padStart(2, "0")}s`;
}
class Rate {
  private s: [number, number][] = [];
  add(total: number): number {
    const now = Date.now() / 1000;
    this.s.push([now, total]);
    this.s = this.s.filter((x) => now - x[0] <= 15);
    const a = this.s[0], b = this.s[this.s.length - 1];
    return b[0] > a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
  }
}

export interface Settings {
  token: string; owner: string; runnerRepo: string; buildRepo: string; engine: string;
  secretFingerprints: Record<string, string>;
}

// ------------------------------------------------------------ setup ------
export async function ensureSetup(gh: GitHub, cfg: Settings, keysPath: string, ctx: Ctx, assets: { workflow: string; handheld: Buffer }) {
  ctx.progress("setup", -1, "Checking your GitHub account");
  const me = await gh.whoami();
  const login: string = me.login;
  const miss = gh.missingScopes();
  if (miss.length) throw new BuildError(`The token lacks the ${miss.map((m) => `'${m}'`).join(" and ")} permission. Create a classic token with repo + workflow.`);
  const owner = cfg.owner || login;
  ctx.log(`Signed in as ${login}; repositories live under ${owner}`);

  // storage repo: private, holds game files
  let build = await gh.repo(owner, cfg.buildRepo);
  if (!build) {
    ctx.log(`Creating private storage repo ${owner}/${cfg.buildRepo}`);
    build = await gh.createRepo(owner, login, cfg.buildRepo, true, "nxnative build storage (game files, IPAs)");
  }
  if (!build.private) throw new BuildError(`${owner}/${cfg.buildRepo} is PUBLIC. Game files must never be uploaded to a public repository. Make it private on GitHub, or choose another storage repo name.`);

  // runner repo: public, so macOS minutes are free
  const runner = await gh.repo(owner, cfg.runnerRepo);
  if (!runner) {
    ctx.log(`Creating public runner repo ${owner}/${cfg.runnerRepo}`);
    await gh.createRepo(owner, login, cfg.runnerRepo, false, "Runs nxnative IPA builds on GitHub's macOS runners");
  } else if (runner.private) ctx.log("Note: the runner repo is private; macOS minutes are billed there (public repos are free).");
  const wfPath = `.github/workflows/${WORKFLOW}`;
  if (!(await gh.getFile(owner, cfg.runnerRepo, wfPath))) {
    ctx.log("Adding the ipa.yml workflow");
    await gh.putFile(owner, cfg.runnerRepo, wfPath, assets.workflow.replace("{{BUILD_REPO}}", `${owner}/${cfg.buildRepo}`), "Add nxnative IPA workflow");
  }
  if (!(await gh.getFile(owner, cfg.runnerRepo, "handheld.txt"))) await gh.putFile(owner, cfg.runnerRepo, "handheld.txt", assets.handheld, "Add handheld-mode environment");

  // secrets (values are never printed)
  const fp = cfg.secretFingerprints;
  const tokFp = createHash("sha256").update(gh.token).digest("hex").slice(0, 16);
  const haveTok = await gh.secretExists(owner, cfg.runnerRepo, "STORAGE_TOKEN");
  // An existing STORAGE_TOKEN we did not create is left alone (it may be a narrower token you set up yourself).
  if (!haveTok || (fp.STORAGE_TOKEN && fp.STORAGE_TOKEN !== tokFp)) {
    ctx.log("Saving STORAGE_TOKEN so the runner can reach your private storage");
    await gh.setSecret(owner, cfg.runnerRepo, "STORAGE_TOKEN", gh.token);
    fp.STORAGE_TOKEN = tokFp;
  }
  let raw: Buffer;
  try { raw = await fsp.readFile(keysPath); } catch (e) { throw new BuildError(`Cannot read prod.keys: ${(e as NodeJS.ErrnoException).code ?? e}`); }
  raw = Buffer.from(raw.toString("latin1").replace(/\r\n/g, "\n"), "latin1"); // Windows line endings would reach the macOS runner as stray \r
  if (raw.length > 48 * 1024) throw new BuildError("prod.keys is larger than GitHub's 48 KB secret limit. Use a trimmed prod.keys.");
  const keysFp = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  if (!(await gh.secretExists(owner, cfg.runnerRepo, "PROD_KEYS")) || fp.PROD_KEYS !== keysFp) {
    ctx.log("Saving PROD_KEYS as an encrypted secret on the runner repo");
    await gh.setSecret(owner, cfg.runnerRepo, "PROD_KEYS", raw.toString("utf8"));
  }
  fp.PROD_KEYS = keysFp;
  cfg.owner = owner;
  ctx.progress("setup", 1, "GitHub is ready");
  return { owner, runner: cfg.runnerRepo, build: cfg.buildRepo, login };
}

// ------------------------------------------------------------- scan ------
export interface Inputs {
  titleId: string; name: string; packages: PackageInfo[]; skipped: { pkg: PackageInfo; why: string }[]; warnings: string[]; totalBytes: number;
}

export async function collectPackages(p: string): Promise<string[]> {
  if (!p) return [];
  let st;
  try { st = await fsp.stat(p); } catch { throw new BuildError(`Not found: ${p}`); }
  if (st.isFile()) return PACKAGE_EXT.has(path.extname(p).toLowerCase()) ? [p] : [];
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    for (const e of (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 1) await walk(full, depth + 1); }
      else if (!e.name.startsWith(".") && PACKAGE_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
    }
  };
  await walk(p, 0);
  return out;
}

export async function scanInputs(keysPath: string, gamePath: string, dlcPath = "", titleId = "", nameFor: (id: string) => string = () => ""): Promise<Inputs> {
  const warnings: string[] = [];
  let headerKey: Buffer | null = null;
  if (keysPath) {
    let keys: Keys;
    try { keys = await loadKeys(keysPath); } catch (e) { throw new BuildError((e as KeysError).message); }
    warnings.push(...checkKeys(keys).map((p) => `prod.keys: ${p}`));
    const hk = keys.get("header_key");
    headerKey = hk && hk.length === 32 ? hk : null;
  } else warnings.push("No prod.keys yet: the title was read from file names only.");

  const gameFiles = await collectPackages(gamePath);
  const dlcFiles = (await collectPackages(dlcPath)).filter((f) => !gameFiles.includes(f));
  if (!gameFiles.length) throw new BuildError("No game files (.nsp .nsz .xci .xcz) found in the game location.");
  const infos: { i: PackageInfo; where: "game" | "dlc" }[] = [];
  for (const f of gameFiles) infos.push({ i: await inspectPackage(f, headerKey), where: "game" });
  for (const f of dlcFiles) infos.push({ i: await inspectPackage(f, headerKey), where: "dlc" });

  const bases: Record<string, string> = {};
  for (const { i, where } of infos) if (where === "game" && i.baseId) bases[i.baseId] ??= nameFor(i.baseId);
  const want = titleId.toUpperCase().trim();
  if (want) { if (!(want in bases) && !infos.some(({ i }) => i.baseId === want)) throw new BuildError(`No file for title ID ${want} was found.`); }
  else if (Object.keys(bases).length > 1) throw new AmbiguousGame(bases);
  else if (!Object.keys(bases).length) {
    const unreadable = infos.filter(({ i, where }) => where === "game" && !i.baseId).map(({ i }) => i.name);
    throw new BuildError("Could not identify the game. " + (headerKey ? "Is prod.keys the right one? " : "Choose prod.keys, or put the title ID in the file name like [0100…]. ") + "Unreadable: " + unreadable.slice(0, 3).join(", "));
  }
  const tid = want || Object.keys(bases)[0];

  let keep: PackageInfo[] = [];
  const skipped: Inputs["skipped"] = [];
  for (const { i, where } of infos) {
    if (i.baseId === tid) keep.push(i);
    else if (i.baseId) skipped.push({ pkg: i, why: "belongs to another game" });
    else if (where === "dlc") skipped.push({ pkg: i, why: i.note || "not recognised" });
    else throw new BuildError(`Could not identify ${i.name} (${i.note}). Remove it from the game folder.`);
  }
  // only the newest update is needed
  const upd = keep.filter((i) => i.kind === "update");
  if (upd.length > 1 && upd.every((i) => i.version !== null)) {
    const newest = upd.reduce((a, b) => (b.version! > a.version! ? b : a));
    for (const i of upd) if (i !== newest) { keep = keep.filter((k) => k !== i); skipped.push({ pkg: i, why: "older update" }); }
  }
  if (!keep.some((i) => i.kind === "base")) throw new BuildError("The base game file is missing (only updates/DLC were found for this title).");
  const names = keep.map((i) => i.name);
  const dup = [...new Set(names.filter((n, idx) => names.indexOf(n) !== idx))];
  if (dup.length) throw new BuildError(`Two files share the name ${dup.sort().join(", ")}; rename one.`);
  if (headerKey && !keep.some((i) => i.source === "header")) warnings.push("Title ID came from file names (headers were unreadable with this prod.keys).");
  const order: Record<string, number> = { base: 0, update: 1, dlc: 2 };
  keep.sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3) || a.name.localeCompare(b.name));
  return { titleId: tid, name: nameFor(tid), packages: keep, skipped, warnings, totalBytes: keep.reduce((s, p) => s + p.size, 0) };
}

export const checkEngineProfile = (gh: GitHub, sha: string, titleId: string) => gh.pathExists(...UPSTREAM, `dm/games/${titleId}`, sha);

export async function resolveEngine(gh: GitHub, engine: string): Promise<string> {
  engine = (engine || "latest").trim();
  try {
    if (engine === "latest") return await gh.latestCommit(...UPSTREAM);
    if (engine === "pinned") return PINNED_NXNATIVE;
    return await gh.resolveCommit(...UPSTREAM, engine);
  } catch (e) { throw new BuildError(`Could not look up the nxnative commit '${engine}': ${e instanceof GitHubError ? e.detail : e}`); }
}

// ----------------------------------------------------------- upload ------
interface PlanFile { fid: string; pkg: PackageInfo; parts: { name: string; offset: number; length: number }[] }

export function planUpload(packages: PackageInfo[]): PlanFile[] {
  return packages.map((p, n) => {
    const fid = `f${n}`;
    const count = Math.max(1, Math.ceil(p.size / tunables.partSize));
    if (count > 999) throw new BuildError(`${p.name} is too large to split.`);
    const parts = Array.from({ length: count }, (_, k) => ({ name: `${fid}.part${String(k).padStart(3, "0")}`, offset: k * tunables.partSize, length: Math.min(tunables.partSize, p.size - k * tunables.partSize) }));
    return { fid, pkg: p, parts };
  });
}
const filesTsv = (plan: PlanFile[]) => Buffer.from(plan.map((pf) => `${pf.fid}\t${pf.pkg.name}\t${pf.pkg.size}\n`).join(""));
function parseTsv(b: Buffer): [string, string, number][] {
  const rows: [string, string, number][] = [];
  for (const line of b.toString("utf8").split(/\r?\n/)) { const p = line.split("\t"); if (p.length === 3 && /^\d+$/.test(p[2])) rows.push([p[0], p[1], Number(p[2])]); }
  return rows;
}

/** An existing inputs release (e.g. made by upload-inputs.ps1) that already holds exactly these files. */
async function findReusableRelease(gh: GitHub, owner: string, repo: string, plan: PlanFile[]): Promise<string | null> {
  const key = (n: string, s: number) => `${n}\u0000${s}`;
  const want = plan.map((pf) => key(pf.pkg.name, pf.pkg.size)).sort();
  for (const rel of await gh.listReleases(owner, repo)) {
    if (!String(rel.tag_name).startsWith("inputs")) continue;
    const assets = await gh.listAssets(owner, repo, rel.id);
    const tsv = assets.find((a) => a.name === "files.tsv");
    if (!tsv) continue;
    const rows = parseTsv(await gh.readAsset(owner, repo, tsv.id));
    if (JSON.stringify(rows.map(([, n, s]) => key(n, s)).sort()) !== JSON.stringify(want)) continue;
    const ok = rows.every(([fid, , size]) => assets.filter((a) => a.name.startsWith(fid + ".part") && (a.state ?? "uploaded") === "uploaded").reduce((s, a) => s + a.size, 0) === size);
    if (ok) return rel.tag_name;
  }
  return null;
}

export async function uploadInputs(gh: GitHub, owner: string, repo: string, inputs: Inputs, ctx: Ctx): Promise<string> {
  const plan = planUpload(inputs.packages);
  ctx.progress("upload", -1, "Looking for files already in your storage");
  const reuse = await findReusableRelease(gh, owner, repo, plan);
  if (reuse) { ctx.log(`Release '${reuse}' already holds these files; nothing to upload.`); ctx.progress("upload", 1, `Already uploaded (${reuse})`); return reuse; }
  const tag = `inputs-${inputs.titleId.toLowerCase()}`;
  let rel = await gh.releaseByTag(owner, repo, tag);
  if (!rel) rel = await gh.createRelease(owner, repo, tag, `${inputs.name || inputs.titleId} inputs`, `Game files for ${inputs.titleId}, uploaded by nxnative Easy`);
  const assets = new Map<string, Json>((await gh.listAssets(owner, repo, rel.id)).map((a) => [a.name, a]));
  const wanted = new Set(plan.flatMap((pf) => pf.parts.map((p) => p.name)));
  for (const [name, a] of [...assets]) if (/^f\d+\.part\d+$/.test(name) && !wanted.has(name)) { await gh.deleteAsset(owner, repo, a.id); assets.delete(name); } // parts of an older file set
  const todo: { pf: PlanFile; name: string; offset: number; length: number }[] = [];
  let total = 0, done = 0;
  for (const pf of plan) for (const p of pf.parts) {
    total += p.length;
    const a = assets.get(p.name);
    if (a && a.size === p.length && (a.state ?? "uploaded") === "uploaded") done += p.length; else todo.push({ pf, ...p });
  }
  ctx.log(`Uploading ${fmtSize(total - done)} in ${todo.length} part(s) to ${owner}/${repo}, release ${tag}`);
  const rate = new Rate();
  let sent = done;
  const bump = (n: number) => {
    sent += n;
    const r = rate.add(sent);
    ctx.progress("upload", total ? sent / total : 1, `${fmtSize(sent)} of ${fmtSize(total)}` + (r ? ` · ${fmtSize(r)}/s · ${fmtTime((total - sent) / r)} left` : ""));
  };
  bump(0);
  for (const t of todo) {
    const before = sent;
    for (let attempt = 1; attempt <= 4; attempt++) {
      check(ctx);
      const stale = (await gh.listAssets(owner, repo, rel.id)).find((a) => a.name === t.name);
      if (stale) await gh.deleteAsset(owner, repo, stale.id);
      sent = before;
      try { await gh.uploadAsset(rel, t.name, { path: t.pf.pkg.path, offset: t.offset, length: t.length }, { onBytes: bump, cancelled: () => ctx.cancelled() }); break; }
      catch (e) {
        if (e instanceof Cancelled) throw e;
        if (e instanceof GitHubError && [401, 403, 404, 422].includes(e.status)) throw new BuildError(`GitHub refused the upload of ${t.name}: ${e.detail}`);
        if (attempt === 4) throw new BuildError(`Uploading ${t.name} failed after 4 tries: ${(e as Error).message}. Run it again to resume.`);
        ctx.log(`Upload of ${t.name} interrupted (${(e as Error).message}); retrying…`);
        await nap(ctx, GitHub.fast ? 1 : 5000 * attempt);
      }
    }
  }
  // files.tsv last: its presence means every part is there
  const old = (await gh.listAssets(owner, repo, rel.id)).find((a) => a.name === "files.tsv");
  if (old) await gh.deleteAsset(owner, repo, old.id);
  await gh.uploadAsset(rel, "files.tsv", filesTsv(plan), {}, "text/tab-separated-values");
  ctx.progress("upload", 1, "Upload complete");
  return tag;
}

// ------------------------------------------------------------ build ------
export async function startBuild(gh: GitHub, owner: string, runner: string, titleId: string, release: string, engineSha: string, ctx: Ctx): Promise<Json> {
  ctx.progress("build", -1, "Starting the build");
  const repo = await gh.repo(owner, runner);
  const ref = repo.default_branch;
  const before = new Set((await gh.listRuns(owner, runner, WORKFLOW)).map((r) => r.id));
  await gh.dispatch(owner, runner, WORKFLOW, ref, { game: titleId, release, nxnative: engineSha });
  ctx.log(`Dispatched ${WORKFLOW}: game=${titleId} release=${release} nxnative=${engineSha.slice(0, 10)}`);
  for (let i = 0; i < 60; i++) {
    check(ctx);
    const r = (await gh.listRuns(owner, runner, WORKFLOW)).find((x) => !before.has(x.id));
    if (r) { ctx.log(`Run ${r.id}: ${r.html_url}`); return r; }
    await nap(ctx, ctx.pollMs < 10_000 ? Math.max(ctx.pollMs / 6, 50) : 3000);
  }
  throw new BuildError("GitHub accepted the request but no run appeared. Check the Actions tab of the runner repo.");
}

export async function watchRun(gh: GitHub, owner: string, runner: string, runId: number, ctx: Ctx, started?: number): Promise<Json> {
  const t0 = started ?? Date.now();
  let lastStep = "";
  for (;;) {
    check(ctx);
    const run = await gh.run(owner, runner, runId);
    let step = "Waiting for a macOS runner";
    let jobs: Json[] = [];
    if (run.status !== "queued") {
      jobs = await gh.runJobs(owner, runner, runId);
      for (const j of jobs) for (const s of j.steps ?? []) if (s.status === "in_progress") step = s.name;
    }
    const elapsed = fmtTime((Date.now() - t0) / 1000);
    if (run.status === "completed") {
      if (run.conclusion === "success") { ctx.progress("build", 1, `Build finished in ${elapsed}`); return run; }
      throw new BuildError(await failureText(gh, owner, runner, run, jobs));
    }
    if (step !== lastStep) { ctx.log(`[${elapsed}] ${step}`); lastStep = step; }
    ctx.progress("build", -1, `${step} · ${elapsed}`);
    await nap(ctx, ctx.pollMs);
  }
}
async function failureText(gh: GitHub, owner: string, runner: string, run: Json, jobs: Json[]): Promise<string> {
  let msg = `The cloud build ${run.conclusion}.`;
  outer: for (const j of jobs) for (const s of j.steps ?? []) if (s.conclusion === "failure") {
    msg += ` Failed step: ${s.name}.`;
    const tail = await gh.jobLogTail(owner, runner, j.id);
    if (tail) msg += "\n\nLast log lines:\n" + tail;
    break outer;
  }
  return msg + `\n\nFull log: ${run.html_url}`;
}

// --------------------------------------------------------- download ------
function safeIpaName(raw: string, fallback: string): string {
  let name = path.basename(raw.replace(/\\/g, "/")).replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/^[ .]+|[ .]+$/g, "");
  if (!name.toLowerCase().endsWith(".ipa")) name = (name || fallback) + ".ipa";
  return name;
}
const exists = (p: string) => fsp.stat(p).then(() => true, () => false);

export async function downloadIpa(gh: GitHub, owner: string, build: string, runId: number, outDir: string, ctx: Ctx): Promise<string> {
  const tag = `ipa-${runId}`;
  ctx.progress("download", -1, `Looking for release ${tag}`);
  let rel: Json | null = null;
  for (let i = 0; i < 12; i++) { rel = await gh.releaseByTag(owner, build, tag); if (rel) break; check(ctx); await nap(ctx, Math.min(ctx.pollMs, 10_000)); }
  if (!rel) throw new BuildError(`Release ${tag} does not exist in ${owner}/${build}.`);
  const assets = await gh.listAssets(owner, build, rel.id);
  const shaAsset = assets.find((a) => a.name === "ipa.sha256");
  const parts = assets.filter((a) => /^ipa\.part\w+$/.test(a.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
  if (!shaAsset || !parts.length) throw new BuildError(`Release ${tag} is incomplete (ipa.sha256 or ipa.part* missing).`);
  const line = (await gh.readAsset(owner, build, shaAsset.id)).toString("utf8").trim().split(/\r?\n/)[0];
  const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
  if (!m) throw new BuildError("ipa.sha256 is not in the expected format.");
  const wantHash = m[1].toLowerCase();
  const name = safeIpaName(m[2], `game-${runId}`);
  const total = parts.reduce((s, a) => s + a.size, 0);

  await fsp.mkdir(outDir, { recursive: true });
  const work = path.join(outDir, `.nxcloud-${runId}`);
  await fsp.mkdir(work, { recursive: true });
  const partial = path.join(work, name + ".partial");
  const progressFile = path.join(work, "joined.txt");
  let joinedParts = 0, joinedBytes = 0;
  if ((await exists(progressFile)) && (await exists(partial))) {
    const [a, b] = (await fsp.readFile(progressFile, "utf8")).split(/\s+/).map(Number);
    if (Number.isFinite(a) && Number.isFinite(b) && (await fsp.stat(partial)).size >= b && a <= parts.length) { joinedParts = a; joinedBytes = b; }
  }
  const need = total - joinedBytes + tunables.partSize;
  const st = await fsp.statfs(outDir);
  const free = Number(st.bavail) * Number(st.bsize);
  if (free < need) throw new BuildError(`Not enough free space in ${outDir}: need about ${fmtSize(need)}, have ${fmtSize(free)}.`);

  const sha = createHash("sha256");
  { const fh = await fsp.open(partial, "a"); await fh.truncate(joinedBytes); await fh.close(); }
  if (joinedBytes) {
    ctx.log(`Resuming: ${joinedParts} part(s) already joined`);
    for await (const chunk of createReadStream(partial, { end: joinedBytes - 1 })) sha.update(chunk);
  }
  let done = joinedBytes;
  const rate = new Rate();
  const bump = (n: number) => {
    done += n;
    const r = rate.add(done);
    ctx.progress("download", done / total, `${fmtSize(done)} of ${fmtSize(total)}` + (r ? ` · ${fmtSize(r)}/s · ${fmtTime((total - done) / r)} left` : ""));
  };
  bump(0);
  for (let idx = joinedParts; idx < parts.length; idx++) {
    const a = parts[idx];
    const piece = path.join(work, a.name);
    done = joinedBytes + (await fsp.stat(piece).then((s) => s.size, () => 0));
    await gh.downloadAsset(owner, build, a, piece, { onBytes: bump, cancelled: () => ctx.cancelled() });
    const out = await fsp.open(partial, "a");
    try { for await (const chunk of createReadStream(piece)) { sha.update(chunk); await out.write(chunk); } } finally { await out.close(); }
    joinedBytes += a.size; joinedParts = idx + 1; done = joinedBytes;
    await fsp.rm(piece);
    await fsp.writeFile(progressFile, `${joinedParts} ${joinedBytes}`);
  }
  ctx.progress("download", 1, "Verifying checksum");
  if (sha.digest("hex") !== wantHash) { await fsp.rm(work, { recursive: true, force: true }); throw new BuildError("The downloaded IPA does not match its sha256. It was discarded; run Download again."); }
  let final = path.join(outDir, name);
  if (await exists(final)) { const p = path.parse(final); final = path.join(outDir, `${p.name} (run ${runId})${p.ext}`); }
  await fsp.rename(partial, final);
  await fsp.rm(work, { recursive: true, force: true });
  ctx.progress("download", 1, `Saved ${path.basename(final)} (sha256 verified)`);
  ctx.log(`Saved ${final}`);
  return final;
}

export interface CloudBuild { runId: number; title: string; created: string; note: string }
export async function listBuilds(gh: GitHub, owner: string, build: string): Promise<CloudBuild[]> {
  const out: CloudBuild[] = [];
  for (const r of await gh.listReleases(owner, build)) {
    const m = /^ipa-(\d+)$/.exec(r.tag_name);
    if (m) out.push({ runId: Number(m[1]), title: r.name || r.tag_name, created: r.created_at ?? "", note: (r.body ?? "").trim() });
  }
  return out.sort((a, b) => b.runId - a.runId);
}

/** Releases in storage that hold game files, with sizes, so the app can free space. */
export async function listInputs(gh: GitHub, owner: string, build: string) {
  const out: { id: number; tag: string; title: string; bytes: number; files: number }[] = [];
  for (const r of await gh.listReleases(owner, build)) {
    if (!String(r.tag_name).startsWith("inputs")) continue;
    const a = await gh.listAssets(owner, build, r.id);
    out.push({ id: r.id, tag: r.tag_name, title: r.name || r.tag_name, bytes: a.reduce((s, x) => s + x.size, 0), files: a.length });
  }
  return out;
}

// ---------------------------------------------------- orchestration ------
export interface Job { keysPath: string; gamePath: string; dlcPath: string; outputDir: string; titleId: string; allowUnprofiled: boolean }
export interface BuildState { phase: string; titleId?: string; title?: string; outputDir?: string; engine?: string; owner?: string; runner?: string; build?: string; release?: string; runId?: number; runUrl?: string; started?: number; ipa?: string }
export interface Result { path: string; runId: number; titleId: string; title: string; engine: string; release: string }

export async function runBuild(cfg: Settings, job: Job, ctx: Ctx, assets: Parameters<typeof ensureSetup>[4], save: (s: Partial<BuildState>, clear?: boolean) => void): Promise<Result> {
  const gh = new GitHub(cfg.token);
  const { owner, runner, build } = await ensureSetup(gh, cfg, job.keysPath, ctx, assets);
  check(ctx);
  ctx.progress("scan", -1, "Reading your game files");
  const inputs = await scanInputs(job.keysPath, job.gamePath, job.dlcPath, job.titleId, ctx.nameFor);
  const label = `${inputs.name || "Unknown game"} (${inputs.titleId})`;
  ctx.log(`Game: ${label}`);
  for (const p of inputs.packages) ctx.log(`  ${p.kind.padEnd(9)} ${p.name}  ${fmtSize(p.size)}`);
  for (const s of inputs.skipped) ctx.log(`  skipped   ${s.pkg.name}: ${s.why}`);
  for (const w of inputs.warnings) ctx.log(`Warning: ${w}`);
  const engine = await resolveEngine(gh, cfg.engine);
  ctx.log(`nxnative commit ${engine.slice(0, 10)}`);
  if (!(await checkEngineProfile(gh, engine, inputs.titleId)) && !job.allowUnprofiled)
    throw new BuildError(`nxnative has no game profile for ${label} at commit ${engine.slice(0, 10)}. Only games with a profile (dm/games/<title id>) can build. Pick a newer nxnative commit or allow an experimental build.`);
  ctx.progress("scan", 1, `${label}: ${inputs.packages.length} file(s), ${fmtSize(inputs.totalBytes)}`);
  check(ctx);

  save({ phase: "upload", titleId: inputs.titleId, title: label, outputDir: job.outputDir, engine, owner, runner, build }, true);
  const release = await uploadInputs(gh, owner, build, inputs, ctx);
  save({ phase: "build", release });
  check(ctx);

  const started = Date.now();
  const run = await startBuild(gh, owner, runner, inputs.titleId, release, engine, ctx);
  save({ phase: "build", runId: run.id, runUrl: run.html_url, started });
  await watchRun(gh, owner, runner, run.id, ctx, started);
  save({ phase: "download" });
  const p = await downloadIpa(gh, owner, build, run.id, job.outputDir, ctx);
  save({ phase: "done", ipa: p });
  return { path: p, runId: run.id, titleId: inputs.titleId, title: inputs.name || inputs.titleId, engine, release };
}

export async function resumeBuild(cfg: Settings, cur: BuildState, ctx: Ctx, save: (s: Partial<BuildState>) => void): Promise<Result> {
  if (!["build", "download"].includes(cur.phase) || !cur.runId) throw new BuildError("There is no build to resume.");
  const gh = new GitHub(cfg.token);
  await gh.whoami();
  for (const s of ["setup", "scan", "upload"] as Stage[]) ctx.progress(s, 1, "done earlier");
  if (cur.phase === "build") { await watchRun(gh, cur.owner!, cur.runner!, cur.runId, ctx, cur.started); save({ phase: "download" }); }
  const p = await downloadIpa(gh, cur.owner!, cur.build!, cur.runId, cur.outputDir!, ctx);
  save({ phase: "done", ipa: p });
  const tid = cur.titleId ?? "";
  return { path: p, runId: cur.runId, titleId: tid, title: cur.title ?? tid, engine: cur.engine ?? "", release: cur.release ?? "" };
}
