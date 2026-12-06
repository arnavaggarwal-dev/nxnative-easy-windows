import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { Api, BuildEvent } from "../shared/api";

const call = (ch: string, ...a: unknown[]) => ipcRenderer.invoke(ch, ...a);
const api: Api = {
  init: () => call("init"), setSettings: (p) => call("setSettings", p), connect: (t) => call("connect", t), cliToken: () => call("cliToken"),
  pickFolder: (t, s) => call("pickFolder", t, s), pickFile: (t, k, s) => call("pickFile", t, k, s), scan: (a) => call("scan", a),
  startBuild: (j) => call("startBuild", j), resumeBuild: () => call("resumeBuild"), stopBuild: (c) => call("stopBuild", c), setupOnly: (k) => call("setupOnly", k),
  cloudBuilds: () => call("cloudBuilds"), downloadBuild: (r) => call("downloadBuild", r), storage: () => call("storage"), deleteStorage: (i) => call("deleteStorage", i),
  engineCommits: () => call("engineCommits"), removeGame: (t) => call("removeGame", t), reveal: (p) => call("reveal", p), openExternal: (u) => call("openExternal", u),
  freeSpace: (d) => call("freeSpace", d),
  pathForFile: (f: File) => webUtils.getPathForFile(f),
  onBuildEvent: (cb: (e: BuildEvent) => void) => { ipcRenderer.on("build:event", (_e, ev) => cb(ev)); },
};
contextBridge.exposeInMainWorld("nx", api);
