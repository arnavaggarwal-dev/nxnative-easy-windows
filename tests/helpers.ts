import { createCipheriv, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { xtsSector } from "../src/core/switchfiles";

export const HEADER_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));

export function metaNca(titleId: bigint, key = HEADER_KEY, contentType = 1): Buffer {
  const h = Buffer.alloc(0x400);
  h.write("NCA3", 0x200, "latin1");
  h[0x205] = contentType;
  h.writeBigUInt64LE(titleId, 0x210);
  return Buffer.concat([xtsSector("enc", key, 0, h.subarray(0, 0x200)), xtsSector("enc", key, 1, h.subarray(0x200)), randomBytes(0x100)]);
}

export function pfs0(entries: [string, Buffer][]): Buffer {
  let strtab = Buffer.alloc(0);
  const offs: number[] = [];
  for (const [n] of entries) { offs.push(strtab.length); strtab = Buffer.concat([strtab, Buffer.from(n + "\0")]); }
  while (strtab.length % 0x20) strtab = Buffer.concat([strtab, Buffer.alloc(1)]);
  const hdr = Buffer.alloc(16); hdr.write("PFS0", 0, "latin1"); hdr.writeUInt32LE(entries.length, 4); hdr.writeUInt32LE(strtab.length, 8);
  let pos = 0; const table = Buffer.alloc(entries.length * 0x18);
  entries.forEach(([, d], i) => { table.writeBigUInt64LE(BigInt(pos), i * 0x18); table.writeBigUInt64LE(BigInt(d.length), i * 0x18 + 8); table.writeUInt32LE(offs[i], i * 0x18 + 16); pos += d.length; });
  return Buffer.concat([hdr, table, strtab, ...entries.map(([, d]) => d)]);
}

export function makeNsp(path: string, titleId: bigint, filler = 0, key = HEADER_KEY): string {
  writeFileSync(path, pfs0([["a".repeat(32) + ".cnmt.nca", metaNca(titleId, key)], ["b".repeat(32) + ".nca", randomBytes(filler)]]));
  return path;
}

export function makeKeys(path: string, headerKey = HEADER_KEY, crlf = false): string {
  const nl = crlf ? "\r\n" : "\n";
  writeFileSync(path, `header_key = ${headerKey.toString("hex")}${nl}master_key_00 = ${"11".repeat(16)}${nl}titlekek_00 = ${"22".repeat(16)}${nl}`);
  return path;
}
void createCipheriv;
