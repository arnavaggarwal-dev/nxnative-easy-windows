import { createDecipheriv } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HEADER_KEY, makeKeys, makeNsp, metaNca, pfs0 } from "./helpers";
import { checkKeys, classifyTitleId, inspectPackage, loadKeys, xtsSector } from "../src/core/switchfiles";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "nxe-"));

describe("XTS", () => {
  const data = Buffer.from(Array.from({ length: 0x200 }, (_, i) => (i * 7 + 3) % 256));
  it("matches an independent implementation (Python cryptography, Nintendo big-endian tweak)", () => {
    const ct = xtsSector("enc", HEADER_KEY, 5, data);
    expect(ct.subarray(0, 48).toString("hex")).toBe("c25ab09cbee1d8c56df6577b2559ab16d8a8848f6b5eac0162f7fd5c0d53ffa74000b534acf2cc5a43a044cdacd124bf");
    expect(ct.subarray(-32).toString("hex")).toBe("22f1f46f11801bc4084120c02d2616fea94aa362775bee433a7879d457818134");
  });
  it("matches OpenSSL's aes-128-xts and round-trips", () => {
    const iv = Buffer.alloc(16); iv.writeBigUInt64BE(9n, 8);
    const d = createDecipheriv("aes-128-xts", HEADER_KEY, iv); // plain Node has it; Electron's BoringSSL does not
    const ct = xtsSector("enc", HEADER_KEY, 9, data);
    expect(Buffer.concat([d.update(ct), d.final()])).toEqual(data);
    expect(xtsSector("dec", HEADER_KEY, 9, ct)).toEqual(data);
  });
});

describe("title ids", () => {
  it("classifies base, update, dlc", () => {
    expect(classifyTitleId(0x0100AAAA00000000n)).toEqual(["base", 0x0100AAAA00000000n]);
    expect(classifyTitleId(0x0100AAAA00000800n)).toEqual(["update", 0x0100AAAA00000000n]);
    expect(classifyTitleId(0x0100AAAA00001001n)).toEqual(["dlc", 0x0100AAAA00000000n]);
    expect(classifyTitleId(0x01007EF00011F001n)).toEqual(["dlc", 0x01007EF00011E000n]);
  });
});

describe("keys", () => {
  it("reads prod.keys (LF or CRLF) and reports problems by name only", async () => {
    const d = tmp();
    for (const crlf of [false, true]) {
      const k = await loadKeys(makeKeys(path.join(d, "p.keys"), HEADER_KEY, crlf));
      expect(k.get("header_key")).toEqual(HEADER_KEY);
      expect(checkKeys(k)).toEqual([]);
    }
    writeFileSync(path.join(d, "bad.keys"), "hello world\n");
    await expect(loadKeys(path.join(d, "bad.keys"))).rejects.toThrow(/does not look like prod.keys/);
    expect(checkKeys(new Map([["master_key_00", Buffer.alloc(1)], ["titlekek_00", Buffer.alloc(1)]]))).toEqual(["header_key is missing"]);
  });
});

describe("package detection", () => {
  it.each([[0x0100AAAA00000000n, "base"], [0x0100AAAA00000800n, "update"], [0x0100AAAA00001002n, "dlc"]] as const)("reads %s from the header alone", async (tid, kind) => {
    const f = makeNsp(path.join(tmp(), "game.nsp"), tid, 5000);
    const i = await inspectPackage(f, HEADER_KEY);
    expect([i.kind, i.baseId, i.source]).toEqual([kind, "0100AAAA00000000", "header"]);
  });
  it("falls back to the file name with the wrong key or none", async () => {
    const f = makeNsp(path.join(tmp(), "Game [0100AAAA00000800][v65536].nsp"), 0x0100AAAA00000800n);
    for (const key of [Buffer.alloc(32), null]) {
      const i = await inspectPackage(f, key);
      expect([i.kind, i.baseId, i.source, i.version]).toEqual(["update", "0100AAAA00000000", "filename", 65536]);
    }
    const q = path.join(tmp(), "mystery.nsp"); writeFileSync(q, "not an nsp");
    const i = await inspectPackage(q, HEADER_KEY);
    expect(i.kind).toBe("unknown"); expect(i.note).toMatch(/title ID/);
  });
  it("handles a DLC pack with several metas", async () => {
    const p = path.join(tmp(), "dlcpack.nsp");
    writeFileSync(p, pfs0([["1.cnmt.nca", metaNca(0x0100AAAA00001001n)], ["2.cnmt.nca", metaNca(0x0100AAAA00001002n)]]));
    const i = await inspectPackage(p, HEADER_KEY);
    expect([i.kind, i.baseId, i.titleIds.length]).toEqual(["dlc", "0100AAAA00000000", 2]);
  });
});
