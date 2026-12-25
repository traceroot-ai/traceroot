import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manifestDigest, sha256Hex, type ManifestItem } from "../manifest.js";
import { packTar, packTarParts, TarFormatError, TarTooLargeError, type PackEntry } from "../tar.js";
import {
  readVerified,
  statInSandbox,
  TransferError,
  uploadTreeVerified,
  writeVerified,
} from "../verified-transfer.js";
import { parseTar } from "./fixture-repo.js";
import { LocalTestExecutor } from "./local-executor.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-transfer-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const binary = Buffer.from([0, 1, 2, 0, 0xff, 0xfe, 0x00, 0x7f, 0x80]);
const multibyteAtBoundary = Buffer.from("x".repeat(65_535) + "€" + "y".repeat(10), "utf8");

const tree: PackEntry[] = [
  { path: "src", type: "directory" },
  { path: "src/index.js", type: "file", data: Buffer.from("console.log(1)\n") },
  { path: "bin/run", type: "file", data: Buffer.from("#!/bin/sh\n"), executable: true },
  { path: "data/nul.bin", type: "file", data: binary },
  { path: "data/boundary.txt", type: "file", data: multibyteAtBoundary },
  { path: "data/large.bin", type: "file", data: Buffer.alloc(200 * 1024, 0xab) },
  { path: "data/" + "ñ".repeat(80) + "/日本語.txt", type: "file", data: Buffer.from("名前") },
  { path: "links/environ", type: "symlink", linkpath: "/proc/self/environ" },
  { path: "links/up", type: "symlink", linkpath: "../src/index.js" },
];

function manifestOf(entries: PackEntry[]): ManifestItem[] {
  return entries
    .filter((e) => e.type !== "directory")
    .map((e) =>
      e.type === "file"
        ? {
            path: e.path,
            kind: "file",
            executable: e.executable === true,
            digestOrTarget: sha256Hex(e.data!),
          }
        : { path: e.path, kind: "symlink", executable: false, digestOrTarget: e.linkpath! },
    );
}

describe("tar writer and reader", () => {
  it("round-trips paths, bytes, modes and link targets exactly", () => {
    const parsed = parseTar(packTar(tree), { maxEntries: 100 });
    expect(parsed.entries.map((e) => [e.path, e.type])).toEqual(tree.map((e) => [e.path, e.type]));
    const byPath = new Map(parsed.entries.map((e) => [e.path, e]));
    for (const entry of tree) {
      const read = byPath.get(entry.path)!;
      if (entry.type === "file") {
        expect(read.data!.equals(entry.data!)).toBe(true);
        expect(read.mode & 0o100).toBe(entry.executable ? 0o100 : 0);
      }
      if (entry.type === "symlink") expect(read.linkpath).toBe(entry.linkpath);
    }
  });

  it("gives each file memory of its own, so holding one keeps nothing else", () => {
    for (const { data } of parseTar(packTar(tree), { maxEntries: 100 }).entries) {
      if (data?.length) expect(data.buffer.byteLength).toBe(data.length);
    }
  });

  it("packs the same tree to the same bytes", () => {
    expect(packTar(tree).equals(packTar(tree))).toBe(true);
  });

  it("is read the same way by the system tar", () => {
    const archive = join(root, "t.tar");
    writeFileSync(archive, packTar(tree));
    const out = join(root, "out");
    execFileSync("mkdir", ["-p", out]);
    execFileSync("tar", ["-xf", archive, "-C", out]);
    expect(readFileSync(join(out, "data/nul.bin")).equals(binary)).toBe(true);
    expect(readFileSync(join(out, "data/boundary.txt")).equals(multibyteAtBoundary)).toBe(true);
    expect(readFileSync(join(out, "data/" + "ñ".repeat(80) + "/日本語.txt"), "utf8")).toBe("名前");
  });

  it("reads hard links from a system-made pax archive", () => {
    const src = join(root, "src");
    execFileSync("mkdir", ["-p", join(src, "a")]);
    writeFileSync(join(src, "a", "f.txt"), "hi");
    execFileSync("ln", [join(src, "a", "f.txt"), join(src, "a", "hard.txt")]);
    const archive = join(root, "sys.tar");
    execFileSync("tar", ["--format=pax", "-cf", archive, "-C", src, "a"]);
    const parsed = parseTar(readFileSync(archive), { maxEntries: 100 });
    const types = Object.fromEntries(
      parsed.entries.map((e) => [e.path.replace(/\/$/, ""), e.type]),
    );
    // Whichever name the system tar stores first is the file, the other a hard link.
    expect([types["a/f.txt"], types["a/hard.txt"]].sort()).toEqual(["file", "hardlink"]);
  });

  it("rejects a corrupted header, a truncated entry and too many entries", () => {
    const good = packTar(tree);
    const badSum = Buffer.from(good);
    badSum[10] ^= 0x01;
    expect(() => parseTar(badSum, { maxEntries: 100 })).toThrow(TarFormatError);
    expect(() => parseTar(good.subarray(0, 2048), { maxEntries: 100 })).toThrow(
      /runs past the end/,
    );
    expect(() => parseTar(good, { maxEntries: 3 })).toThrow(/more than 3 entries/);
    // Cut between two entries, the rest of the tree is missing but every entry is whole.
    expect(() => parseTar(good.subarray(0, good.length - 1024))).toThrow(/cut short/);
  });

  /** One raw ustar header block with a correct checksum, as other tar writers produce. */
  function rawHeader(fields: { name: string; typeflag: string; size: number; linkname?: string }) {
    const block = Buffer.alloc(512);
    block.write(fields.name, 0, 100, "latin1");
    block.write("0000644\0", 100, "latin1");
    block.write(`${fields.size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
    block.write(fields.typeflag, 156, "latin1");
    block.write(fields.linkname ?? "", 157, 100, "latin1");
    block.write("ustar\u000000", 257, "latin1");
    return withChecksum(block);
  }

  function withChecksum(block: Buffer): Buffer {
    block.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    return block;
  }

  function padded(data: Buffer): Buffer {
    return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  }

  it("reads GNU long names and long link names", () => {
    const longPath = `pkg/${"d".repeat(150)}/file.txt`;
    const longTarget = `../${"t".repeat(140)}/target.txt`;
    const archive = Buffer.concat([
      rawHeader({ name: "././@LongLink", typeflag: "L", size: longPath.length + 1 }),
      padded(Buffer.from(`${longPath}\0`)),
      rawHeader({ name: longPath.slice(0, 99), typeflag: "0", size: 2 }),
      padded(Buffer.from("hi")),
      rawHeader({ name: "././@LongLink", typeflag: "L", size: 9 }),
      padded(Buffer.from("pkg/link\0")),
      rawHeader({ name: "././@LongLink", typeflag: "K", size: longTarget.length + 1 }),
      padded(Buffer.from(`${longTarget}\0`)),
      rawHeader({ name: "pkg/lin", typeflag: "2", size: 0, linkname: longTarget.slice(0, 99) }),
      Buffer.alloc(1024),
    ]);
    const { entries } = parseTar(archive, { maxEntries: 10 });
    expect(entries.map((e) => [e.path, e.type])).toEqual([
      [longPath, "file"],
      ["pkg/link", "symlink"],
    ]);
    expect(entries[0].data?.toString()).toBe("hi");
    expect(entries[1].linkpath).toBe(longTarget);
  });

  it("does not read a GNU header's timestamps as part of the path", () => {
    const header = rawHeader({ name: "pkg/file.txt", typeflag: "0", size: 0 });
    header.write("ustar  \0", 257, "latin1");
    header.write("14712345670\0", 345, "latin1");
    const archive = Buffer.concat([withChecksum(header), Buffer.alloc(1024)]);
    expect(parseTar(archive).entries.map((e) => e.path)).toEqual(["pkg/file.txt"]);
  });

  it("refuses a base-256 size instead of guessing it", () => {
    const header = rawHeader({ name: "big.bin", typeflag: "0", size: 0 });
    header.fill(0, 124, 136);
    header[124] = 0x80;
    header[135] = 0x01;
    const archive = Buffer.concat([withChecksum(header), Buffer.alloc(1024)]);
    expect(() => parseTar(archive, { maxEntries: 10 })).toThrow(/Unsupported base-256 size/);
  });

  it.each([1, 7, 511, 512, 513, 65_536])(
    "reads an archive that arrives %i bytes at a time",
    (n) => {
      const archive = packTar(tree, { comment: "c0ffee" });
      expect(parseTar(archive, {}, n)).toEqual(parseTar(archive));
      expect(parseTar(archive, {}, n).globalHeaders).toEqual({ comment: "c0ffee" });
    },
  );

  it("refuses an archive over the size limit, and an entry that claims more, before holding it", () => {
    const archive = packTar(tree);
    expect(parseTar(archive, { maxBytes: archive.length }).entries).toHaveLength(tree.length);
    expect(() => parseTar(archive, { maxBytes: archive.length - 1 }, 4096)).toThrow(
      TarTooLargeError,
    );
    // Zeroes after the end of the archive count too.
    const trailing = Buffer.concat([archive, Buffer.alloc(8192)]);
    expect(() => parseTar(trailing, { maxBytes: archive.length }, 4096)).toThrow(TarTooLargeError);
    const claims = rawHeader({ name: "big", typeflag: "0", size: 0o77777777777 });
    expect(() => parseTar(claims, { maxBytes: 1 << 20 })).toThrow(TarTooLargeError);
  });

  it("packs a tree into parts under the size asked for, in order, with large files on their own", () => {
    const parts = [...packTarParts(tree, 64 * 1024)].map((part) => parseTar(part).entries);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flat().map((e) => [e.path, e.data])).toEqual(
      parseTar(packTar(tree)).entries.map((e) => [e.path, e.data]),
    );
    expect(parts.find((part) => part.some((e) => e.path === "data/large.bin"))).toHaveLength(1);
    expect([...packTarParts(tree, 1 << 30)]).toEqual([packTar(tree)]);
  });
});

describe("verified transfer", () => {
  it("writes and reads NUL, binary, boundary and >128 KiB content byte for byte", async () => {
    const executor = new LocalTestExecutor();
    for (const [name, data] of [
      ["nul.bin", binary],
      ["boundary.txt", multibyteAtBoundary],
      ["large.bin", Buffer.alloc(200 * 1024, 0x5a)],
      ["empty", Buffer.alloc(0)],
    ] as const) {
      const path = join(root, "nested", name);
      const stat = await writeVerified(executor, path, data);
      expect(stat).toEqual({ size: data.length, sha256: sha256Hex(data) });
      expect((await readVerified(executor, path, 1 << 20)).equals(data)).toBe(true);
    }
  });

  it("refuses an oversized file before reading it", async () => {
    const executor = new LocalTestExecutor();
    const path = join(root, "big");
    writeFileSync(path, Buffer.alloc(2048));
    await expect(readVerified(executor, path, 1024)).rejects.toMatchObject({ reason: "too_large" });
  });

  it("refuses bytes that do not match the in-sandbox digest", async () => {
    const executor = new LocalTestExecutor();
    const path = join(root, "f");
    writeFileSync(path, "payload");
    executor.corruptReads = true;
    await expect(readVerified(executor, path, 1024)).rejects.toMatchObject({ reason: "mismatch" });
  });

  it("treats a symlink or a missing path as missing, never following it", async () => {
    const executor = new LocalTestExecutor();
    const link = join(root, "link");
    execFileSync("ln", ["-s", "/etc/hosts", link]);
    expect(await statInSandbox(executor, link)).toBeNull();
    await expect(readVerified(executor, link, 1 << 20)).rejects.toMatchObject({
      reason: "missing",
    });
    await expect(readVerified(executor, join(root, "none"), 10)).rejects.toBeInstanceOf(
      TransferError,
    );
  });

  it("fails a write the sandbox refuses", async () => {
    const executor = new LocalTestExecutor();
    const blocker = join(root, "file");
    writeFileSync(blocker, "x");
    // A path under a regular file cannot be created.
    await expect(
      writeVerified(executor, join(blocker, "child"), Buffer.from("x")),
    ).rejects.toBeInstanceOf(TransferError);
  });

  it("detects a write that arrived different", async () => {
    const executor = new LocalTestExecutor();
    executor.writeBytes = async (path, data) => {
      writeFileSync(path, data.subarray(0, data.length - 1));
    };
    await expect(
      writeVerified(executor, join(root, "short"), Buffer.from("abcdef")),
    ).rejects.toMatchObject({
      reason: "mismatch",
    });
  });

  // macOS's bsdtar rewrites non-ASCII names to NFD on extraction, so this
  // host-side test uses ASCII names; non-ASCII names are covered by the
  // round-trip and system-tar tests above, which compare bytes, not names on disk.
  const asciiTree = tree.filter((entry) => /^[\x20-\x7e]*$/.test(entry.path));

  it("uploads a tree and checks the extracted manifest against the host's", async () => {
    const executor = new LocalTestExecutor();
    const dest = join(root, "workspace");
    const expected = manifestDigest(manifestOf(asciiTree));
    await uploadTreeVerified(executor, asciiTree, dest, expected, join(root, "scratch"));
    expect(readFileSync(join(dest, "data/nul.bin")).equals(binary)).toBe(true);
  });

  it("uploads a larger tree in parts that extract into one folder", async () => {
    const executor = new LocalTestExecutor();
    const dest = join(root, "workspace");
    const large = [1, 2].map((n) => ({
      path: `src/large-${n}.bin`,
      type: "file" as const,
      data: Buffer.alloc(9 * 1024 * 1024, n),
    }));
    const entries = [...asciiTree, ...large];
    const expected = manifestDigest(manifestOf(entries));
    await uploadTreeVerified(executor, entries, dest, expected, join(root, "scratch"));
    expect(executor.commands.filter((c) => c.includes("tar -xf"))).toHaveLength(2);
    expect(readFileSync(join(dest, "src/index.js"), "utf8")).toBe("console.log(1)\n");
    expect(readFileSync(join(dest, "src/large-2.bin")).equals(large[1].data)).toBe(true);
  });

  it("fails the upload when the extracted tree differs", async () => {
    const executor = new LocalTestExecutor();
    const wrong = manifestDigest(manifestOf(asciiTree.slice(0, 3)));
    await expect(
      uploadTreeVerified(executor, asciiTree, join(root, "w2"), wrong, join(root, "scratch")),
    ).rejects.toMatchObject({ reason: "mismatch" });
  });
});
