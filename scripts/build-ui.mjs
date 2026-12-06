import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist-ui", { recursive: true, force: true });
mkdirSync("dist-ui", { recursive: true });
await build({
  entryPoints: ["src/renderer/app.ts"], outfile: "dist-ui/app.js", bundle: true, platform: "browser", format: "iife", target: "chrome105", minify: true, logLevel: "info",
  loader: { ".svg": "text" }, define: { "process.env.NODE_ENV": '"production"' },
});
cpSync("src/renderer/index.html", "dist-ui/index.html");
cpSync("src/renderer/style.css", "dist-ui/style.css");
cpSync("assets/ui", "dist-ui/ui", { recursive: true });
