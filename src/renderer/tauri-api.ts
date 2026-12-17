// The window talks to the Rust side through Tauri commands (src-tauri/src/app.rs) and one event.
import type { Api, BuildEvent } from "../shared/api";

interface TauriGlobal {
  core: { invoke<R>(cmd: string, args?: Record<string, unknown>): Promise<R>; convertFileSrc(path: string, scheme?: string): string };
  event: { listen<T>(name: string, cb: (e: { payload: T }) => void): Promise<() => void> };
  webview: { getCurrentWebview(): { onDragDropEvent(cb: (e: { payload: { type: string; paths?: string[] } }) => void): Promise<() => void> } };
}
const T = (window as unknown as { __TAURI__: TauriGlobal }).__TAURI__;
const inv = <R>(cmd: string, args?: Record<string, unknown>) => T.core.invoke<R>(cmd, args);

export const nx: Api = {
  init: () => inv("init"),
  setSettings: (patch) => inv("set_settings", { patch }),
  connect: (token) => inv("connect", { token }),
  cliToken: () => inv("cli_token"),
  pickFolder: (title, start) => inv("pick_folder", { title, start }),
  pickFile: (title, kind, start) => inv("pick_file", { title, kind, start }),
  scan: (a) => inv("scan", { keysPath: a.keysPath, gamePath: a.gamePath, dlcPath: a.dlcPath, titleId: a.titleId }),
  startBuild: (job) => inv("start_build", { job }),
  rebuildCloud: (titleId) => inv("rebuild_cloud", { titleId }),
  resumeBuild: () => inv("resume_build"),
  stopBuild: (alsoCloud) => inv("stop_build", { alsoCloud }),
  setupOnly: (keysPath) => inv("setup_only", { keysPath }),
  cloudBuilds: () => inv("cloud_builds"),
  downloadBuild: (runId) => inv("download_build", { runId }),
  storage: () => inv("storage"),
  deleteStorage: (id) => inv("delete_storage", { id }),
  engineCommits: () => inv("engine_commits"),
  removeGame: (titleId) => inv("remove_game", { titleId }),
  reveal: (path) => inv("reveal", { path }),
  openExternal: (url) => inv("open_external", { url }),
  freeSpace: (dir) => inv("free_space", { dir }),
  onBuildEvent: (cb: (e: BuildEvent) => void) => { void T.event.listen<BuildEvent>("build-event", (e) => cb(e.payload)); },
  onFileDrop: (cb) => {
    void T.webview.getCurrentWebview().onDragDropEvent((e) => {
      const t = e.payload.type;
      if (t === "enter" || t === "over") cb("over", []);
      else if (t === "drop") cb("drop", e.payload.paths ?? []);
      else cb("leave", []);
    });
  },
};

/** URL of a cover served by the app's own `nxart` scheme (WebView2 maps custom schemes to http://<scheme>.localhost). */
export const artSrc = (file: string) => T.core.convertFileSrc(file, "nxart");
