import { BrowserWindow, Menu, Notification, app, dialog, ipcMain, net, protocol, safeStorage, shell } from "electron";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import workflowText from "../../assets/ipa.yml.tmpl";
import handheldText from "../../assets/handheld.txt";
import catalogJson from "../../assets/game-catalog.json";
import { GitHub, GitHubError } from "../core/github";
import * as P from "../core/pipeline";
import type { BuildEvent, CatalogGame, InitData, JobIn, LibGame, PublicSettings, ScanResult } from "../shared/api";
import { Store } from "./store";

const ART_BASE = "https://raw.githubusercontent.com/nalancer08/nxnative-easy/main/";
const catalog = (catalogJson as { games: CatalogGame[] }).games;
const nameFor = (id: string) => catalog.find((g) => g.id === id.toUpperCase())?.name ?? "";
const assets = { workflow: workflowText as string, handheld: Buffer.from(handheldText as string) };

protocol.registerSchemesAsPrivileged([{ scheme: "nxart", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

let win: BrowserWindow | null = null;
let store: Store;
let stopFlag = false;
let curPaths = { gamePath: "", dlcPath: "" };
let running = false;

const send = (e: BuildEvent) => win?.webContents.send("build:event", e);
const gh = () => new GitHub(store.settings.token);
const pub = (): PublicSettings => {
  const s = store.settings;
  return { hasToken: !!s.token, login: s.login, owner: s.owner, runnerRepo: s.runnerRepo, buildRepo: s.buildRepo, keysPath: s.keysPath, outputDir: s.outputDir, engine: s.engine, language: s.language, notifications: s.notifications, selectedGame: s.selectedGame, onboarded: s.onboarded };
};
const fail = (e: unknown) => (e instanceof P.BuildError || e instanceof GitHubError ? e.message : `Unexpected error: ${(e as Error)?.message ?? e}`);

async function freeBytes(dir: string): Promise<number | null> {
  let p = dir;
  while (p && !existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
  try { const s = await fsp.statfs(p); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

function makeCtx(): P.Ctx {
  return {
    log: (msg) => send({ type: "log", msg }),
    progress: (stage, frac, text) => send({ type: "progress", stage, frac, text }),
    cancelled: () => stopFlag,
    pollMs: Number(process.env.NXE_POLL_MS) || 30_000,
    nameFor,
  };
}

function recordBuild(r: P.Result) {
  const g: LibGame = store.library[r.titleId] ?? { titleId: r.titleId, name: r.title, gamePath: "", dlcPath: "", builds: [] };
  g.name = nameFor(r.titleId) || r.title;
  if (curPaths.gamePath) { g.gamePath = curPaths.gamePath; g.dlcPath = curPaths.dlcPath; }
  fsp.stat(r.path).then((st) => {
    g.builds = [{ runId: r.runId, ipa: r.path, size: st.size, at: Date.now(), engine: r.engine, release: r.release }, ...g.builds.filter((b) => b.runId !== r.runId)];
    store.library[r.titleId] = g; store.settings.selectedGame = r.titleId;
    store.saveLibrary(); store.saveSettings();
  });
}

async function runJob(fn: () => Promise<P.Result>) {
  if (running) return;
  running = true; stopFlag = false;
  try {
    const r = await fn();
    store.saveSettings();
    recordBuild(r);
    send({ type: "done", path: r.path, runId: r.runId, titleId: r.titleId });
    if (store.settings.notifications && Notification.isSupported()) new Notification({ title: "nxnative Easy", body: `${r.title} is ready` }).show();
  } catch (e) {
    store.saveSettings();
    if (e instanceof P.Cancelled) send({ type: "stopped" }); else send({ type: "fail", error: fail(e) });
  } finally { running = false; }
}
const saveState: Parameters<typeof P.runBuild>[4] = (s, clear) => {
  store.build = clear ? ({ ...s } as P.BuildState) : { ...(store.build ?? { phase: "" }), ...s };
  store.saveBuild();
};

function ipc() {
  const h = (ch: string, fn: (...a: any[]) => unknown) => ipcMain.handle(ch, (_e, ...a) => fn(...a));
  h("init", async (): Promise<InitData> => ({
    platform: process.platform, version: app.getVersion(), settings: pub(), catalog, library: Object.values(store.library),
    state: store.build && ["build", "download"].includes(store.build.phase) && store.build.runId ? { phase: store.build.phase, title: store.build.title, runId: store.build.runId, runUrl: store.build.runUrl, titleId: store.build.titleId } : null,
    home: os.homedir(), freeBytes: await freeBytes(store.settings.outputDir),
  }));
  h("setSettings", (p: Record<string, unknown>) => {
    const s = store.settings as unknown as Record<string, unknown>;
    for (const k of ["token", "owner", "runnerRepo", "buildRepo", "keysPath", "outputDir", "engine", "language", "notifications", "selectedGame", "onboarded"]) if (k in p) s[k] = p[k];
    store.saveSettings(); return pub();
  });
  h("connect", async (token: string) => {
    try {
      const g = new GitHub(token.trim());
      const me = await g.whoami();
      store.settings.token = token.trim(); store.settings.login = me.login; store.saveSettings();
      return { ok: true, login: me.login as string, missing: g.missingScopes() };
    } catch (e) { return { ok: false, error: fail(e) }; }
  });
  h("cliToken", () => new Promise<string>((res) => {
    execFile(process.platform === "win32" ? "gh.exe" : "gh", ["auth", "token"], { timeout: 15_000 }, (err, out) => res(err ? "" : String(out).trim()));
  }));
  h("pickFolder", async (title: string, start?: string) => {
    const r = await dialog.showOpenDialog(win!, { title, defaultPath: start || undefined, properties: ["openDirectory", "createDirectory"] });
    return r.canceled ? "" : r.filePaths[0];
  });
  h("pickFile", async (title: string, kind: "keys" | "package", start?: string) => {
    const filters = kind === "keys" ? [{ name: "prod.keys", extensions: ["keys"] }, { name: "All files", extensions: ["*"] }] : [{ name: "Switch packages", extensions: ["nsp", "nsz", "xci", "xcz"] }];
    const r = await dialog.showOpenDialog(win!, { title, defaultPath: start || undefined, properties: ["openFile"], filters });
    return r.canceled ? "" : r.filePaths[0];
  });
  h("scan", async (a: { keysPath: string; gamePath: string; dlcPath: string; titleId: string }): Promise<ScanResult> => {
    try {
      const s = await P.scanInputs(a.keysPath, a.gamePath, a.dlcPath, a.titleId, nameFor);
      return { ok: true, scan: {
        titleId: s.titleId, name: s.name, totalBytes: s.totalBytes, warnings: s.warnings, inCatalog: !!nameFor(s.titleId),
        packages: s.packages.map((p) => ({ name: p.name, size: p.size, kind: p.kind, kindLabel: ({ base: "Base game", update: "Update", dlc: "DLC", unknown: "Unrecognised" } as Record<string, string>)[p.kind], version: p.version, source: p.source })),
        skipped: s.skipped.map((x) => ({ name: x.pkg.name, why: x.why })),
      } };
    } catch (e) { return { ok: false, error: fail(e), ambiguous: e instanceof P.AmbiguousGame ? e.ids : undefined }; }
  });
  h("startBuild", (job: JobIn) => {
    curPaths = { gamePath: job.gamePath, dlcPath: job.dlcPath };
    store.settings.outputDir = job.outputDir; store.settings.keysPath = job.keysPath;
    void runJob(() => P.runBuild(store.settings, job, makeCtx(), assets, saveState));
  });
  h("resumeBuild", () => { void runJob(() => P.resumeBuild(store.settings, store.build!, makeCtx(), (s) => saveState(s))); });
  h("stopBuild", async (alsoCloud: boolean) => {
    stopFlag = true;
    const b = store.build;
    if (alsoCloud && b?.runId && b.owner && b.runner) { try { await gh().cancelRun(b.owner, b.runner, b.runId); store.build = null; store.saveBuild(); } catch { /* best effort */ } }
  });
  h("setupOnly", async (keysPath: string) => {
    try { await P.ensureSetup(gh(), store.settings, keysPath, { ...makeCtx(), progress() {} }, assets); store.saveSettings(); return { ok: true }; }
    catch (e) { return { ok: false, error: fail(e) }; }
  });
  const owner = async () => store.settings.owner || (await gh().whoami()).login;
  h("cloudBuilds", async () => P.listBuilds(gh(), await owner(), store.settings.buildRepo));
  h("downloadBuild", (runId: number) => {
    void runJob(async () => {
      const o = await owner();
      const p = await P.downloadIpa(gh(), o, store.settings.buildRepo, runId, store.settings.outputDir, makeCtx());
      return { path: p, runId, titleId: store.build?.titleId ?? "", title: "", engine: "", release: "" };
    });
  });
  h("storage", async () => P.listInputs(gh(), await owner(), store.settings.buildRepo));
  h("deleteStorage", async (id: number) => { await gh().deleteRelease(await owner(), store.settings.buildRepo, id); });
  h("engineCommits", async () => (await gh().recentCommits(...P.UPSTREAM, 25)).map((c: any) => ({ sha: c.sha, message: String(c.commit.message).split("\n")[0], date: c.commit.author?.date ?? "" })));
  h("removeGame", (id: string) => { delete store.library[id]; store.saveLibrary(); return Object.values(store.library); });
  h("reveal", (p: string) => { existsSync(p) ? shell.showItemInFolder(p) : void shell.openPath(path.dirname(p)); });
  h("openExternal", (url: string) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); });
  h("freeSpace", (d: string) => freeBytes(d));
}

function artProtocol() {
  const cache = path.join(app.getPath("userData"), "art");
  protocol.handle("nxart", async (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname.replace(/^\/+/, "") || new URL(req.url).hostname + new URL(req.url).pathname);
    const clean = rel.replace(/^docs\/images\//, "");
    if (!/^[\w.\-]+$/.test(clean)) return new Response("bad", { status: 400 });
    const dev = process.env.NXE_ART_DIR;
    if (dev && existsSync(path.join(dev, clean))) return net.fetch(pathToFileURL(path.join(dev, clean)).toString());
    const file = path.join(cache, createHash("sha1").update(clean).digest("hex") + path.extname(clean));
    if (existsSync(file)) return net.fetch(pathToFileURL(file).toString());
    try {
      const r = await net.fetch(`${ART_BASE}docs/images/${clean}`);
      if (!r.ok) return new Response("", { status: 404 });
      const buf = Buffer.from(await r.arrayBuffer());
      await fsp.mkdir(cache, { recursive: true }); await fsp.writeFile(file, buf);
      return new Response(buf, { headers: { "Content-Type": r.headers.get("content-type") ?? "image/jpeg" } });
    } catch { return new Response("", { status: 504 }); }
  });
}

function createWindow() {
  const isWin = process.platform === "win32";
  win = new BrowserWindow({
    width: 1220, height: 820, minWidth: 940, minHeight: 640, show: false, backgroundColor: "#111319", title: "nxnative Easy",
    icon: path.join(__dirname, "icon.png"),
    titleBarStyle: "hidden", titleBarOverlay: { color: "#0c0e13", symbolColor: "#f0f2fa", height: 52 },
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  void isWin;
  win.once("ready-to-show", () => win?.show());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  void win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.on("closed", () => { win = null; });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  if (process.env.NXE_HOME) app.setPath("userData", process.env.NXE_HOME);
  app.whenReady().then(() => {
    app.setAppUserModelId("app.nxnative.easy.pc");
    Menu.setApplicationMenu(null);
    const crypt = safeStorage.isEncryptionAvailable() ? { enc: (s: string) => safeStorage.encryptString(s).toString("base64"), dec: (s: string) => safeStorage.decryptString(Buffer.from(s, "base64")) } : undefined;
    store = new Store(app.getPath("userData"), crypt);
    ipc(); artProtocol(); createWindow();
  });
  app.on("window-all-closed", () => app.quit());
}
