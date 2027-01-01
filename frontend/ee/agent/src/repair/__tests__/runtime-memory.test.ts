import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEFAULT_SOURCE_LIMITS } from "../source.js";
import { packTar } from "../tar.js";
import { BASE_SHA, fixtureFiles, TOP } from "./fixture-repo.js";

const here = dirname(fileURLToPath(import.meta.url));
const MIB = 1024 * 1024;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-memory-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("prepares two bases near the size cap, of many small files, holding only one of them at a time", async () => {
  const files = 60_000;
  const contents = Buffer.alloc(1_400, "export const value = 1;\n");
  const tar = packTar(
    [
      ...fixtureFiles(),
      ...Array.from({ length: files }, (_, i) => ({
        path: `${TOP}/vendor/d${i % 100}/f${i}.js`,
        type: "file" as const,
        data: contents,
      })),
    ],
    { comment: BASE_SHA },
  );
  expect(tar.length).toBeGreaterThan(115 * MIB);
  expect(tar.length).toBeLessThan(DEFAULT_SOURCE_LIMITS.maxExpandedBytes);
  const archive = join(root, "base.tar.gz");
  writeFileSync(archive, gzipSync(tar, { level: 1 }));

  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--expose-gc", "--import", "tsx", join(here, "two-preparations.ts"), archive, root],
    { cwd: join(here, "../../.."), env: { PATH: process.env.PATH, HOME: root, TMPDIR: root } },
  );
  const result = JSON.parse(stdout.trim().split("\n").pop()!) as {
    peakBytes: number;
    attempts: Array<{ uploadedFiles: number }>;
  };
  // Every file of both bases was uploaded and matched the host's manifest.
  for (const attempt of result.attempts) {
    expect(attempt).toMatchObject({
      status: "blocked",
      detail: expect.stringContaining("/package-lock.json is missing"),
    });
    expect(attempt.uploadedFiles).toBeGreaterThan(files);
  }
  // One base and one 16 MiB part of it; a second base, or a second copy, would be over.
  expect(result.peakBytes).toBeGreaterThan(files * contents.length);
  expect(result.peakBytes).toBeLessThan(1.5 * tar.length);
}, 120_000);
