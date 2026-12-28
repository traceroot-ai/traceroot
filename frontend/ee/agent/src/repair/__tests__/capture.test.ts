/**
 * Capturing a candidate from a working tree, with the host shell standing in
 * for the sandbox: what counts as a change, what the change rules refuse, and
 * a tree that keeps changing while it is captured.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseCandidateManifest,
  REPAIR_CANDIDATE_LIMITS,
  type CandidateRules,
} from "@traceroot/core/repair-attempts";
import type { ExecOptions, ExecResult } from "../../executors/interface.js";
import {
  captureCandidate,
  CaptureError,
  listWorkTree,
  parseWorkTreeListing,
  type CaptureBase,
} from "../capture.js";
import { LocalTestExecutor } from "./local-executor.js";

const BASE_SHA = "a".repeat(40);
const INPUT_SHA = "b".repeat(64);
const ROUTER = 'export function route() {\n  return { tool: "refunds.lookup" };\n}\n';
const FIXED = 'export function route() {\n  return { tool: "refunds.create" };\n}\n';

const BASE_FILES: Record<string, string> = {
  "src/router.mjs": ROUTER,
  "src/legacy.mjs": "export const legacy = 1;\n",
  "package.json": '{ "name": "app", "type": "module" }\n',
  "package-lock.json": '{ "lockfileVersion": 3 }\n',
  "tsconfig.json": '{ "extends": "./tsconfig.base.json" }\n',
  "tsconfig.base.json": "{}\n",
  ".github/workflows/repair-gate.yml": "name: gate\n",
  "repair/adapter.mjs": "import './../src/router.mjs';\n",
  "docs/notes.md": "# Notes\n",
};
const RULES: CandidateRules = {
  sourceRoots: ["src"],
  protectedPaths: new Set([
    ".traceroot/repair.json",
    "repair/adapter.mjs",
    "evals/repair-harness-v1.eval.ts",
    "evals/healthy.jsonl",
    "evals/baseline/run.json",
    "evals/baseline/run.cases.jsonl",
    ".github/workflows/repair-gate.yml",
    "tsconfig.json",
    "tsconfig.base.json",
  ]),
};
const BASE: CaptureBase = {
  baseSha: BASE_SHA,
  file: (path) =>
    path.startsWith("src/") && BASE_FILES[path] !== undefined
      ? Buffer.from(BASE_FILES[path])
      : undefined,
};

/** A sandbox stand-in with hooks after each listing and each read-back. */
class HookedExecutor extends LocalTestExecutor {
  listings = 0;
  afterListing: (n: number) => void = () => {};
  afterRead: (path: string) => void = () => {};

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const result = await super.exec(command, options);
    if (options?.env?.TR_SCRIPT?.endsWith("tree-list.cjs")) this.afterListing(++this.listings);
    return result;
  }

  async readBytes(path: string, maxBytes: number): Promise<Buffer> {
    const data = await super.readBytes(path, maxBytes);
    this.afterRead(path);
    return data;
  }
}

let root: string;
let workdir: string;
let scratch: string;
let executor: HookedExecutor;

const put = (path: string, content: string | Buffer) => {
  mkdirSync(dirname(join(workdir, path)), { recursive: true });
  writeFileSync(join(workdir, path), content);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repair-capture-"));
  workdir = join(root, "repo");
  scratch = join(root, "scratch");
  for (const [path, content] of Object.entries(BASE_FILES)) put(path, content);
  put("node_modules/dep/index.js", "module.exports = 1;\n");
  executor = new HookedExecutor({ workspace: root });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

let before: Awaited<ReturnType<typeof listWorkTree>>;
/** The pre-edit listing, as the candidate flow takes it before the controller runs. */
async function snapshot() {
  before = await listWorkTree(executor, workdir, scratch);
}

function capture() {
  return captureCandidate({
    executor,
    workdir,
    before,
    rules: RULES,
    base: BASE,
    inputSha256: INPUT_SHA,
    scratchDir: scratch,
  });
}

describe("listing a working tree", () => {
  it("lists files by digest, links by target and skips installed dependencies", async () => {
    symlinkSync("router.mjs", join(workdir, "src/alias.mjs"));
    const listing = await listWorkTree(executor, workdir, scratch);
    expect(listing.get("src/router.mjs")).toEqual({
      kind: "file",
      sha256: createHash("sha256").update(ROUTER).digest("hex"),
      sizeBytes: Buffer.byteLength(ROUTER),
      executable: false,
    });
    expect(listing.get("src/alias.mjs")).toEqual({ kind: "symlink", target: "router.mjs" });
    expect([...listing.keys()].some((p) => p.startsWith("node_modules"))).toBe(false);
  });

  it.each([
    ["not JSON", "nope"],
    ["no entries", "{}"],
    ["a duplicate path", '{"entries":[["a","other","",0,0],["a","other","",0,0]]}'],
    ["a bad digest", '{"entries":[["a","file","xyz",1,0]]}'],
    ["a negative size", `{"entries":[["a","file","${"0".repeat(64)}",-1,0]]}`],
    ["an unknown kind", '{"entries":[["a","fifo","",0,0]]}'],
  ])("refuses a listing with %s", (_label, text) => {
    expect(() => parseWorkTreeListing(Buffer.from(text))).toThrow(CaptureError);
  });
});

describe("capturing a candidate", () => {
  it("captures a modified file under a source root, with a manifest that parses back", async () => {
    await snapshot();
    put("src/router.mjs", FIXED);
    const result = await capture();
    if (result.status !== "captured") throw new Error(JSON.stringify(result));
    expect(result.manifest.files.map((f) => [f.path, f.change])).toEqual([
      ["src/router.mjs", "modified"],
    ]);
    expect(result.diff).toContain('-  return { tool: "refunds.lookup" };');
    expect(result.diff).toContain('+  return { tool: "refunds.create" };');
    const parsed = parseCandidateManifest(result.manifestBytes, {
      baseSha: BASE_SHA,
      inputSha256: INPUT_SHA,
      rules: RULES,
    });
    expect(parsed.ok).toBe(true);
  });

  it("captures added and deleted files under a source root", async () => {
    await snapshot();
    put("src/refunds.mjs", "export const create = true;\n");
    unlinkSync(join(workdir, "src/legacy.mjs"));
    const result = await capture();
    if (result.status !== "captured") throw new Error(JSON.stringify(result));
    expect(result.manifest.files.map((f) => [f.path, f.change])).toEqual([
      ["src/legacy.mjs", "deleted"],
      ["src/refunds.mjs", "added"],
    ]);
  });

  it.each([
    ["the lockfile", "package-lock.json", "protected_path"],
    ["package.json", "package.json", "protected_path"],
    ["the workflow", ".github/workflows/repair-gate.yml", "protected_path"],
    ["a new workflow", ".github/workflows/other.yml", "protected_path"],
    ["the harness", "evals/repair-harness-v1.eval.ts", "protected_path"],
    ["the healthy dataset", "evals/healthy.jsonl", "protected_path"],
    ["the baseline", "evals/baseline/run.json", "protected_path"],
    ["the adapter", "repair/adapter.mjs", "protected_path"],
    ["the tsconfig chain", "tsconfig.base.json", "protected_path"],
    ["an .npmrc under a source root", "src/.npmrc", "protected_path"],
    ["a patches folder under a source root", "src/patches/x.patch", "protected_path"],
    ["a file outside the source roots", "lib/extra.mjs", "outside_source_roots"],
  ])("rejects an edit to %s before reading anything", async (_label, path, code) => {
    await snapshot();
    put(path, "changed\n");
    const reads: string[] = [];
    executor.afterRead = (p) => reads.push(p);
    const result = await capture();
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.problems).toContainEqual(expect.objectContaining({ code, path }));
    }
    expect(reads.filter((p) => p.startsWith(workdir))).toEqual([]);
  });

  it("rejects deleting a file outside the source roots", async () => {
    await snapshot();
    unlinkSync(join(workdir, "docs/notes.md"));
    const result = await capture();
    expect(result).toMatchObject({
      status: "rejected",
      problems: [expect.objectContaining({ code: "outside_source_roots", path: "docs/notes.md" })],
    });
  });

  it("rejects a symlink, a link swapped in for a file, and a mode change", async () => {
    await snapshot();
    symlinkSync("/etc/passwd", join(workdir, "src/passwd.mjs"));
    unlinkSync(join(workdir, "src/legacy.mjs"));
    symlinkSync("router.mjs", join(workdir, "src/legacy.mjs"));
    chmodSync(join(workdir, "src/router.mjs"), 0o755);
    const result = await capture();
    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") return;
    expect(result.problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "not_regular_file", path: "src/passwd.mjs" }),
        expect.objectContaining({ code: "not_regular_file", path: "src/legacy.mjs" }),
        expect.objectContaining({ code: "mode_change", path: "src/router.mjs" }),
      ]),
    );
  });

  it.each([
    ["invalid UTF-8", Buffer.from([0xc3, 0x28, 0x0a])],
    ["a NUL byte", Buffer.from("export const a = 1;\0\n")],
  ])("rejects a binary file (%s)", async (_label, bytes) => {
    await snapshot();
    put("src/router.mjs", bytes);
    expect(await capture()).toMatchObject({
      status: "rejected",
      problems: [expect.objectContaining({ code: "not_text", path: "src/router.mjs" })],
    });
  });

  it("rejects a file over the size limit before reading it", async () => {
    await snapshot();
    put("src/big.mjs", "x".repeat(REPAIR_CANDIDATE_LIMITS.maxFileBytes + 1));
    const result = await capture();
    expect(result).toMatchObject({
      status: "rejected",
      problems: [expect.objectContaining({ code: "too_large", path: "src/big.mjs" })],
    });
  });

  it("is empty when nothing changed, or only installed dependencies did", async () => {
    await snapshot();
    put("node_modules/dep/index.js", "module.exports = 2;\n");
    expect(await capture()).toMatchObject({
      status: "rejected",
      problems: [expect.objectContaining({ code: "empty" })],
    });
  });

  it("does not see a write outside the repository folder", async () => {
    await snapshot();
    writeFileSync(join(root, "escape.mjs"), "export const x = 1;\n");
    expect(await capture()).toMatchObject({
      status: "rejected",
      problems: [expect.objectContaining({ code: "empty" })],
    });
  });

  it("is empty when a file an install step changed is put back to the base's bytes", async () => {
    put("src/router.mjs", "// rewritten while installing\n");
    await snapshot();
    put("src/router.mjs", ROUTER);
    expect(await capture()).toMatchObject({
      status: "rejected",
      problems: [expect.objectContaining({ code: "empty" })],
    });
  });

  it("refuses to change a file the install made rather than the base", async () => {
    put("src/generated.mjs", "export const built = 1;\n");
    await snapshot();
    put("src/generated.mjs", "export const built = 2;\n");
    expect(await capture()).toMatchObject({
      status: "rejected",
      problems: [expect.objectContaining({ code: "not_regular_file", path: "src/generated.mjs" })],
    });
  });

  it("fails when a file changes between its listing and its read", async () => {
    await snapshot();
    put("src/router.mjs", FIXED);
    executor.afterListing = (n) => {
      if (n === 2) put("src/router.mjs", `${FIXED}// slipped in\n`);
    };
    await expect(capture()).rejects.toMatchObject({
      name: "CaptureError",
      reason: "candidate_unstable",
    });
  });

  it("fails when the tree changes after the snapshot was read", async () => {
    await snapshot();
    put("src/router.mjs", FIXED);
    executor.afterRead = (path) => {
      if (path.endsWith("src/router.mjs")) put("src/legacy.mjs", "export const legacy = 2;\n");
    };
    await expect(capture()).rejects.toMatchObject({
      name: "CaptureError",
      reason: "candidate_unstable",
    });
    // The bytes read are what was listed; the later edit is not in any manifest.
    expect(readFileSync(join(workdir, "src/legacy.mjs"), "utf8")).toContain("legacy = 2");
  });
});
