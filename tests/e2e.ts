// Drives the real Tauri window (WebKitGTK) through tauri-driver against a fake GitHub, screenshotting every screen.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeGitHub } from "./fake-github";
import { makeKeys, makeNsp } from "./helpers";

const out = process.env.SHOTS ?? "shots"; mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(path.join(os.tmpdir(), "nxe-e2e-"));
const game = path.join(tmp, "BotW"); mkdirSync(game);
makeNsp(path.join(game, "The Legend of Zelda Breath of the Wild [01007EF00011E000][v0].nsp"), 0x01007EF00011E000n, 600_000);
const keys = path.join(tmp, "prod.keys"); makeKeys(keys);
const fake = await FakeGitHub.start(); fake.supported.add("01007EF00011E000");
const bin = process.env.NXE_BIN ?? "src-tauri/target/debug/nxnative-easy";
const driver = spawn("tauri-driver", [], { stdio: "inherit", env: { ...process.env, NXE_API: fake.url, NXE_HOME: path.join(tmp, "home"), NXE_ART_DIR: process.env.NXE_ART_DIR ?? "", NXE_POLL_MS: "60", NXE_E2E_PICK: JSON.stringify([game, keys]) } });
const D = "http://127.0.0.1:4444";
const call = async (m: string, p: string, body?: unknown) => {
  const r = await fetch(D + p, { method: m, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = (await r.json()) as { value: any }; if (!r.ok) throw new Error(`${m} ${p}: ${JSON.stringify(j.value)}`); return j.value;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 50; i++) { try { await fetch(D + "/status"); break; } catch { await sleep(200); } }
const sess = (await call("POST", "/session", { capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: path.resolve(bin) } } } })).sessionId as string;
const S = `/session/${sess}`;
const el = async (css: string, timeout = 15000): Promise<string> => {
  const end = Date.now() + timeout;
  for (;;) { try { const e = await call("POST", S + "/element", { using: "css selector", value: css }); return e["element-6066-11e4-a52e-4f735466cecf"]; } catch (e) { if (Date.now() > end) throw new Error(`not found: ${css}`); await sleep(150); } }
};
const click = async (css: string) => { const e = await el(css); await call("POST", `${S}/element/${e}/click`, {}); };
const type = async (css: string, text: string) => { const e = await el(css); await call("POST", `${S}/element/${e}/value`, { text }); };
const shot = async (n: string) => { await sleep(400); writeFileSync(`${out}/${n}.png`, Buffer.from(await call("GET", S + "/screenshot"), "base64")); };
const errors: string[] = [];
try {
  await el(".connect"); await shot("01-connect");
  await type("#tok", "tok"); await click("[data-act=connect]");
  await el(".welcome"); await shot("02-library-empty");
  await click(".tb[data-v=compat]"); await el(".gcard"); await sleep(1500); await shot("03-compat");
  await click("[data-act=addgame]"); await shot("04-step-destination");
  await click("[data-act=next]"); await shot("05-step-files-empty");
  await click("[data-act=pickgame]"); await el(".identity"); await shot("06-step-files-scanned");
  await click("[data-act=next]"); await shot("07-step-keys");
  await click("[data-act=pickkeys]"); await sleep(600); await shot("08-step-keys-chosen");
  await click("[data-act=next]"); await shot("09-step-review");
  await click("[data-act=start]"); await el(".stages"); await sleep(800); await shot("10-building");
  await el(".milestone", 120000); await shot("11-done");
  await click("[data-act=finish]"); await el(".hub-hero"); await shot("12-hub");
  await click("[data-act=hubtab][data-t=builds]"); await sleep(900); await shot("13-hub-builds");
  await click(".tb[data-v=engine]"); await sleep(900); await shot("14-engine");
  await click(".row[data-v=settings]"); await shot("15-settings");
  await click("[data-act=settab][data-t=storage]"); await sleep(900); await shot("16-settings-storage");
  await click("[data-act=remove]").catch(() => {});
  console.log("E2E OK", errors.length ? errors : "");
} catch (e) { console.error("E2E FAILED:", (e as Error).message); try { await shot("zz-failure"); } catch { /* */ } process.exitCode = 1; }
finally { try { await call("DELETE", S); } catch { /* */ } driver.kill(); await fake.close(); }
