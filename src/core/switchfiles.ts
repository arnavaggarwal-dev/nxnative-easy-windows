// Identify Switch game packages locally (no Xcode, no .NET).
//
// An NSP/NSZ is a PFS0 container. Its `*.cnmt.nca` (the "meta" content) carries the title ID in its
// encrypted header; `header_key` from prod.keys decrypts that header. The title ID alone says what the
// file is: a base game ends in 000, an update in 800, add-on content (DLC) has bit 12 set.
// Where the header cannot be read (no keys, XCI, odd file) the `[0100...]` tag in the file name is used.
// Key values are never logged or returned.
import { createDecipheriv, createCipheriv } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";

export const PACKAGE_EXT = new Set([".nsp", ".nsz", ".xci", ".xcz"]);
const TID_RE = /\[(0[0-9A-Fa-f]{15})\]/;
const VER_RE = /\[v(\d+)\]/;

export class KeysError extends Error {}
export type Keys = Map<string, Buffer>;

export async function loadKeys(file: string): Promise<Keys> {
  let text: string;
  try { text = await fsp.readFile(file, "utf8"); }
  catch (e) { throw new KeysError(`Cannot read the keys file: ${(e as NodeJS.ErrnoException).code ?? e}`); }
  const keys: Keys = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("=") || /^\s*[#;]/.test(line)) continue;
    const i = line.indexOf("=");
    const name = line.slice(0, i).trim().toLowerCase();
    const val = line.slice(i + 1).trim();
    if (/^[0-9a-fA-F]+$/.test(val) && val.length % 2 === 0) keys.set(name, Buffer.from(val, "hex"));
  }
  if (!keys.size) throw new KeysError("That file has no 'name = hexvalue' lines; it does not look like prod.keys.");
  return keys;
}

/** Human-readable problems with a prod.keys (names only, never values). */
export function checkKeys(keys: Keys): string[] {
  const p: string[] = [];
  if ((keys.get("header_key")?.length ?? 0) !== 32) p.push("header_key is missing");
  if (![...keys.keys()].some((k) => k.startsWith("master_key_"))) p.push("no master_key_XX entries");
  if (![...keys.keys()].some((k) => k.startsWith("titlekek_"))) p.push("no titlekek_XX entries");
  return p;
}

export type Kind = "base" | "update" | "dlc" | "unknown";

export function classifyTitleId(tid: bigint): [Kind, bigint] {
  const low = tid & 0xfffn;
  if (tid & 0x1000n) return ["dlc", (tid & ~0xfffn) - 0x1000n]; // add-on content
  if (low === 0x800n) return ["update", tid - 0x800n];
  if (low === 0n) return ["base", tid];
  return ["unknown", tid & ~0xfffn];
}

export interface PackageInfo {
  path: string;
  name: string;
  size: number;
  kind: Kind;
  baseId: string | null;   // 16 hex digits, upper case
  titleIds: string[];
  version: number | null;
  source: "header" | "filename" | "";
  note: string;
}
export const KIND_LABEL: Record<Kind, string> = { base: "Base game", update: "Update", dlc: "DLC", unknown: "Unrecognised" };

interface Pfs0Entry { name: string; offset: number; size: number }

async function readPfs0(fh: fsp.FileHandle): Promise<Pfs0Entry[]> {
  const head = Buffer.alloc(16);
  if ((await fh.read(head, 0, 16, 0)).bytesRead < 16 || head.toString("latin1", 0, 4) !== "PFS0") throw new Error("not a PFS0 container");
  const count = head.readUInt32LE(4), strsize = head.readUInt32LE(8);
  if (count > 4096 || strsize > 1 << 20) throw new Error("implausible PFS0 header");
  const rest = Buffer.alloc(count * 0x18 + strsize);
  await fh.read(rest, 0, rest.length, 16);
  const base = 16 + count * 0x18 + strsize;
  const strtab = rest.subarray(count * 0x18);
  const out: Pfs0Entry[] = [];
  for (let i = 0; i < count; i++) {
    const off = Number(rest.readBigUInt64LE(i * 0x18)), size = Number(rest.readBigUInt64LE(i * 0x18 + 8)), noff = rest.readUInt32LE(i * 0x18 + 16);
    let end = strtab.indexOf(0, noff); if (end < 0) end = strtab.length;
    out.push({ name: strtab.toString("utf8", noff, end), offset: base + off, size });
  }
  return out;
}

function ecb(mode: "enc" | "dec", key: Buffer, data: Buffer): Buffer {
  const c = (mode === "enc" ? createCipheriv : createDecipheriv)("aes-128-ecb", key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

/** AES-128-XTS on one sector, Nintendo style: the sector number is a BIG-endian 16-byte tweak.
 *  Implemented on AES-ECB because Electron's BoringSSL has no XTS mode. */
export function xtsSector(mode: "enc" | "dec", key: Buffer, sector: number, data: Buffer): Buffer {
  if (key.length !== 32 || data.length % 16) throw new Error("bad XTS input");
  const tweak = Buffer.alloc(16); tweak.writeBigUInt64BE(BigInt(sector), 8);
  let t = ecb("enc", key.subarray(16), tweak);
  const n = data.length / 16;
  const ts = Buffer.alloc(data.length);
  for (let j = 0; j < n; j++) {
    t.copy(ts, j * 16);
    const next = Buffer.alloc(16);
    let carry = 0;
    for (let i = 0; i < 16; i++) { next[i] = ((t[i] << 1) | carry) & 0xff; carry = t[i] >> 7; }
    if (carry) next[0] ^= 0x87;
    t = next;
  }
  const x = (a: Buffer, b: Buffer) => { const o = Buffer.alloc(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] ^ b[i]; return o; };
  return x(ecb(mode, key.subarray(0, 16), x(data, ts)), ts);
}

/** Title id of a meta NCA at `offset`, or null if its header does not decrypt to a meta NCA. */
async function ncaMetaTitleId(fh: fsp.FileHandle, offset: number, headerKey: Buffer): Promise<bigint | null> {
  const raw = Buffer.alloc(0x400);
  if ((await fh.read(raw, 0, 0x400, offset)).bytesRead < 0x400) return null;
  const hdr = Buffer.concat([xtsSector("dec", headerKey, 0, raw.subarray(0, 0x200)), xtsSector("dec", headerKey, 1, raw.subarray(0x200))]);
  const magic = hdr.toString("latin1", 0x200, 0x204);
  if (magic !== "NCA3" && magic !== "NCA2") return null;
  if (hdr[0x205] !== 1) return null; // content type 1 = meta
  return hdr.readBigUInt64LE(0x210);
}

const hex16 = (v: bigint) => v.toString(16).toUpperCase().padStart(16, "0");

export async function inspectPackage(file: string, headerKey: Buffer | null): Promise<PackageInfo> {
  const name = path.basename(file);
  const info: PackageInfo = { path: file, name, size: (await fsp.stat(file)).size, kind: "unknown", baseId: null, titleIds: [], version: null, source: "", note: "" };
  const vm = VER_RE.exec(name);
  if (vm) info.version = Number(vm[1]);
  let tids: bigint[] = [];
  const ext = path.extname(name).toLowerCase();
  if (headerKey && (ext === ".nsp" || ext === ".nsz")) {
    try {
      const fh = await fsp.open(file, "r");
      try {
        for (const e of await readPfs0(fh)) {
          if (e.name.toLowerCase().endsWith(".cnmt.nca")) {
            const t = await ncaMetaTitleId(fh, e.offset, headerKey);
            if (t !== null) tids.push(t);
          }
        }
      } finally { await fh.close(); }
      if (tids.length) info.source = "header";
    } catch { tids = []; }
  }
  if (!tids.length) {
    const m = TID_RE.exec(name);
    if (m) { tids = [BigInt("0x" + m[1])]; info.source = "filename"; }
  }
  if (!tids.length) { info.note = "could not read its title ID" + (headerKey ? "" : " (needs prod.keys)"); return info; }
  const kinds = tids.map(classifyTitleId);
  const bases = new Set(kinds.map(([, b]) => b));
  const kindSet = new Set(kinds.map(([k]) => k));
  info.titleIds = tids.map(hex16);
  if (bases.size > 1) { info.note = "contains several different games"; return info; }
  info.baseId = hex16([...bases][0]);
  info.kind = kindSet.size === 1 ? [...kindSet][0] : kindSet.has("base") ? "base" : "unknown";
  return info;
}
