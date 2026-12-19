// Types shared by the main process and the window.
export interface CatalogGame { id: string; name: string; versions: string[]; console: "switch1" | "switch2"; artwork: string | null; caption: string; validation?: string }
export interface BuildRecord { runId: number; ipa: string; size: number; at: number; engine: string; release: string }
export interface LibGame { titleId: string; name: string; gamePath: string; dlcPath: string; builds: BuildRecord[] }
export interface PublicSettings {
  hasToken: boolean; login: string; owner: string; runnerRepo: string; buildRepo: string; keysPath: string; outputDir: string;
  engine: string; language: "en" | "es"; notifications: boolean; selectedGame: string; onboarded: boolean;
}
export interface PackageView { name: string; size: number; kind: string; kindLabel: string; version: number | null; source: string }
export interface ScanView {
  titleId: string; name: string; packages: PackageView[]; skipped: { name: string; why: string }[]; warnings: string[]; totalBytes: number; inCatalog: boolean;
}
export type ScanResult = { ok: true; scan: ScanView } | { ok: false; error: string; ambiguous?: Record<string, string> };
export interface JobIn { keysPath: string; gamePath: string; dlcPath: string; outputDir: string; titleId: string; allowUnprofiled: boolean }
export type BuildEvent =
  | { type: "log"; msg: string }
  | { type: "progress"; stage: string; frac: number; text: string }
  | { type: "done"; path: string; runId: number; titleId: string }
  | { type: "fail"; error: string }
  | { type: "stopped" }
  | { type: "listed"; titleId: string };
export interface InitData {
  platform: string; version: string; settings: PublicSettings; catalog: CatalogGame[]; library: LibGame[];
  state: { phase: string; title?: string; runId?: number; runUrl?: string; titleId?: string } | null;
  home: string; freeBytes: number | null;
}
export interface Api {
  init(): Promise<InitData>;
  setSettings(p: Partial<PublicSettings> & { token?: string }): Promise<PublicSettings>;
  connect(token: string): Promise<{ ok: boolean; login?: string; missing?: string[]; error?: string }>;
  cliToken(): Promise<string>;
  pickFolder(title: string, start?: string): Promise<string>;
  pickFile(title: string, kind: "keys" | "package", start?: string): Promise<string>;
  scan(a: { keysPath: string; gamePath: string; dlcPath: string; titleId: string }): Promise<ScanResult>;
  startBuild(job: JobIn): Promise<void>;
  rebuildCloud(titleId: string): Promise<void>;
  resumeBuild(): Promise<void>;
  stopBuild(alsoCloud: boolean): Promise<void>;
  setupOnly(keysPath: string): Promise<{ ok: boolean; error?: string }>;
  cloudBuilds(): Promise<{ runId: number; title: string; created: string; note: string }[]>;
  downloadBuild(runId: number): Promise<void>;
  storage(): Promise<{ id: number; tag: string; title: string; bytes: number; files: number }[]>;
  deleteStorage(id: number): Promise<void>;
  engineCommits(): Promise<{ sha: string; message: string; date: string }[]>;
  removeGame(titleId: string): Promise<LibGame[]>;
  reveal(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  freeSpace(dir: string): Promise<number | null>;
  onBuildEvent(cb: (e: BuildEvent) => void): void;
  /** Files dragged onto the window. phase: over (hovering), leave, drop (with paths). */
  onFileDrop(cb: (phase: "over" | "leave" | "drop", paths: string[]) => void): void;
}
