import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/renderer", { recursive: true });
const common = { bundle: true, sourcemap: false, logLevel: "info", loader: { ".tmpl": "text", ".txt": "text", ".svg": "text" }, define: { "process.env.NODE_ENV": '"production"' } };
const jobs = [
  { entryPoints: ["src/main/main.ts"], outfile: "dist/main.js", platform: "node", format: "cjs", target: "node22", external: ["electron"] },
  { entryPoints: ["src/main/preload.ts"], outfile: "dist/preload.js", platform: "node", format: "cjs", target: "node22", external: ["electron"] },
  { entryPoints: ["src/renderer/app.ts"], outfile: "dist/renderer/app.js", platform: "browser", format: "iife", target: "chrome130" },
];
for (const j of jobs) await build({ ...common, ...j });
cpSync("src/renderer/index.html", "dist/renderer/index.html");
cpSync("src/renderer/style.css", "dist/renderer/style.css");
cpSync("assets/ui", "dist/renderer/ui", { recursive: true });
cpSync("assets/icon-512.png", "dist/icon.png");
