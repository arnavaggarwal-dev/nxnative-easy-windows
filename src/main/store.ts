import { promises as fsp, readFileSync, mkdirSync, writeFileSync, renameSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BuildState, Settings } from "../core/pipeline";
import type { LibGame } from "../shared/api";

export interface FullSettings extends Settings {
  keysPath: string; outputDir: string; language: "en" | "es"; notifications: boolean; selectedGame: string; onboarded: boolean; login: string;
}

export function defaultOutputDir(): string {
  if (process.platform === "win32") {
    const system = (process.env.SystemDrive || "C:").toUpperCase();
    for (const l of "EFGHDIJKL") if (`${l}:` !== system && existsSync(`${l}:\\`)) return `${l}:\\nxnative-builds`;
  }
  return path.join(os.homedir(), "nxnative-builds");
}

export const defaults = (): FullSettings => ({
  token: "", owner: "", runnerRepo: "nxnative-runner", buildRepo: "nxnative-build", engine: "latest", secretFingerprints: {},
  keysPath: "", outputDir: defaultOutputDir(), language: "en", notifications: true, selectedGame: "", onboarded: false, login: "",
});

/** Small JSON file with atomic writes. `crypt` protects the token on disk when the OS offers it. */
export class Store {
  settings: FullSettings = defaults();
  library: Record<string, LibGame> = {};
  build: BuildState | null = null;
  constructor(private dir: string, private crypt?: { enc(s: string): string; dec(s: string): string }) {
    mkdirSync(dir, { recursive: true });
    const s = this.read<Record<string, unknown>>("settings.json");
    if (s) {
      Object.assign(this.settings, s);
      if (typeof s.token === "string" && s.token.startsWith("enc:") && crypt) { try { this.settings.token = crypt.dec(s.token.slice(4)); } catch { this.settings.token = ""; } }
    }
    this.library = this.read("library.json") ?? {};
    this.build = this.read("state.json");
  }
  private read<T>(f: string): T | null { try { return JSON.parse(readFileSync(path.join(this.dir, f), "utf8")); } catch { return null; } }
  private write(f: string, v: unknown) {
    const p = path.join(this.dir, f), tmp = p + ".tmp";
    writeFileSync(tmp, JSON.stringify(v, null, 2), { mode: 0o600 }); renameSync(tmp, p);
  }
  saveSettings() {
    const s: Record<string, unknown> = { ...this.settings };
    if (this.crypt && this.settings.token) { try { s.token = "enc:" + this.crypt.enc(this.settings.token); } catch { /* keep plain */ } }
    this.write("settings.json", s);
  }
  saveLibrary() { this.write("library.json", this.library); }
  saveBuild() { if (this.build) this.write("state.json", this.build); else fsp.rm(path.join(this.dir, "state.json"), { force: true }); }
}
