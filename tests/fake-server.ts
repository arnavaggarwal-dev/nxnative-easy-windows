// Standalone fake GitHub for the Rust integration tests. Prints {"url","ctl"} then serves until stdin closes.
import http from "node:http";
import { AddressInfo } from "node:net";
import { FakeGitHub } from "./fake-github";

const fake = await FakeGitHub.start();
const ctl = http.createServer(async (q, s) => {
  const chunks: Buffer[] = []; for await (const c of q) chunks.push(c as Buffer);
  const b = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
  let out: unknown = {};
  if (b.cmd === "set") {
    if ("failRun" in b) fake.failRun = b.failRun;
    if (b.failUploadOnce) for (const n of b.failUploadOnce) fake.failUploadOnce.add(n);
    if ("dropDownloadOnce" in b) fake.dropDownloadOnce = b.dropDownloadOnce;
    if (b.supported) fake.supported = new Set(b.supported);
    if ("scopes" in b) fake.scopes = b.scopes;
    if (b.privateRepo) fake.repos.set(`${fake.login}/${b.privateRepo.name}`, { private: b.privateRepo.private, files: new Map() });
  } else if (b.cmd === "state") {
    const repos: Record<string, unknown> = {};
    for (const [k, v] of fake.repos) repos[k] = { private: v.private, files: [...v.files.keys()], workflow: v.files.get(".github/workflows/ipa.yml")?.toString() ?? "" };
    const secrets: Record<string, Record<string, string>> = {};
    for (const [k, v] of fake.secrets) secrets[k] = Object.fromEntries(v);
    const releases: Record<string, unknown> = {};
    for (const [k, v] of fake.releases) releases[k] = v.map((r) => ({ tag: r.tag_name, assets: r.assets.map((a) => ({ name: a.name, size: a.size })) }));
    out = { repos, secrets, releases, dispatches: fake.dispatches, runs: fake.runs.length, ipaSha: (await import("node:crypto")).createHash("sha256").update(fake.ipa).digest("hex"), ipaSize: fake.ipa.length };
  }
  const body = Buffer.from(JSON.stringify(out)); s.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length }); s.end(body);
});
await new Promise<void>((r) => ctl.listen(0, "127.0.0.1", r));
console.log(JSON.stringify({ url: fake.url, ctl: `http://127.0.0.1:${(ctl.address() as AddressInfo).port}` }));
process.stdin.resume(); process.stdin.on("end", () => process.exit(0));
