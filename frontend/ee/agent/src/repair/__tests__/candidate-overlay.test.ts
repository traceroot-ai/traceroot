/**
 * The verifier's overlay of a retained candidate on the pinned base, on the
 * host: a manifest the change rules accept must still land as plain files in
 * real folders of the base, or the candidate is invalid before any upload.
 */
import { describe, expect, it } from "vitest";
import { buildCandidateManifest, candidateManifestBytes } from "@traceroot/core/repair-attempts";
import type { SourceTree } from "../source.js";
import type { PackEntry } from "../tar.js";
import { candidateOverlay } from "../verify.js";

const BASE_SHA = "a".repeat(40);
const INPUT_SHA = "b".repeat(64);
const entries: PackEntry[] = [
  { path: "lib", type: "directory" },
  { path: "lib/x.ts", type: "file", data: Buffer.from("export const x = 1;\n") },
  { path: "src", type: "directory" },
  { path: "src/a.ts", type: "file", data: Buffer.from("export const a = 1;\n") },
  { path: "src/link", type: "symlink", linkpath: "../lib" },
  { path: "src/self", type: "symlink", linkpath: "." },
];
const tree = {
  baseSha: BASE_SHA,
  entries,
  recipe: {
    entry: "adapter.mjs",
    sourceRoots: ["src"],
    harness: "evals/harness.eval.ts",
    healthyDataset: "evals/healthy.jsonl",
    baseline: { run: "evals/baseline.json", cases: "evals/baseline.cases.jsonl" },
    workflow: ".github/workflows/gate.yml",
  },
  file: (path: string) => entries.find((e) => e.path === path && e.type === "file")?.data,
} as unknown as SourceTree;

const overlay = (files: Array<{ path: string; base: string | null; candidate: string | null }>) =>
  candidateOverlay(
    candidateManifestBytes(
      buildCandidateManifest({
        baseSha: BASE_SHA,
        inputSha256: INPUT_SHA,
        sourceRoots: ["src"],
        files: files.map((f) => ({
          path: f.path,
          base: f.base === null ? null : Buffer.from(f.base),
          candidate: f.candidate === null ? null : Buffer.from(f.candidate),
        })),
      }),
    ),
    INPUT_SHA,
  )(tree);

describe("the candidate overlay", () => {
  it("adds a file in a new folder and edits a base file", () => {
    const result = overlay([
      { path: "src/a.ts", base: "export const a = 1;\n", candidate: "export const a = 2;\n" },
      { path: "src/new/b.ts", base: null, candidate: "export const b = 1;\n" },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((e) => `${e.type}:${e.path}`)).toEqual([
      "directory:lib",
      "file:lib/x.ts",
      "directory:src",
      "file:src/a.ts",
      "symlink:src/link",
      "directory:src/new",
      "file:src/new/b.ts",
      "symlink:src/self",
    ]);
  });

  it.each([
    ["a link that leaves the source root", "src/link/evil.ts", "src/link"],
    ["a link back into the source root", "src/self/a.ts", "src/self"],
    ["a file", "src/a.ts/evil.ts", "src/a.ts"],
  ])("refuses a file added under %s at the base", (_label, path, under) => {
    const result = overlay([{ path, base: null, candidate: "export const evil = 1;\n" }]);
    expect(result).toEqual({ ok: false, detail: expect.stringContaining(under) });
  });

  it("lets a file become a folder when the same candidate deletes the file", () => {
    const result = overlay([
      { path: "src/a.ts", base: "export const a = 1;\n", candidate: null },
      { path: "src/a.ts/index.ts", base: null, candidate: "export const a = 2;\n" },
    ]);
    expect(result.ok).toBe(true);
  });

  it("refuses a .git path through the change rules", () => {
    const result = overlay([{ path: "src/.git/config", base: null, candidate: "[core]\n" }]);
    expect(result).toEqual({ ok: false, detail: expect.stringContaining("change rules") });
  });
});
