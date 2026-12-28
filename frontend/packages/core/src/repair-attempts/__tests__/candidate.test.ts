/**
 * The candidate's change allowlist, its manifest and its diff.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildCandidateManifest,
  candidateChangeProblems,
  candidateDiff,
  candidateManifestBytes,
  candidatePathProblem,
  isCandidateText,
  parseCandidateManifest,
  REPAIR_CANDIDATE_LIMITS,
  treeChanges,
  tsconfigExtendsChain,
  type CandidateRules,
  type CandidateTreeChange,
  type TreeEntryState,
} from "../candidate.ts";
import { unifiedFileDiff } from "../diff.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BASE = "1".repeat(40);
const INPUT = "a".repeat(64);
const RULES: CandidateRules = {
  sourceRoots: ["src", "lib/agent"],
  protectedPaths: new Set([
    ".traceroot/repair.json",
    "repair/adapter.mjs",
    "evals/repair-harness-v1.eval.ts",
    "evals/healthy.jsonl",
    "evals/baseline/run.json",
    "evals/baseline/run.cases.jsonl",
    ".github/workflows/repair-gate.yml",
    "src/config/base.json",
  ]),
};
const file = (text: string, executable = false): TreeEntryState => ({
  kind: "file",
  sha256: sha(text),
  sizeBytes: Buffer.byteLength(text),
  executable,
});
const modified = (path: string, before = "a", after = "b"): CandidateTreeChange => ({
  path,
  before: file(before),
  after: file(after),
});

describe("candidate paths", () => {
  it("allows files under a source root", () => {
    expect(candidatePathProblem("src/router.mjs", RULES)).toBeNull();
    expect(candidatePathProblem("lib/agent/deep/x.ts", RULES)).toBeNull();
  });

  it.each([
    ["the repository root's files", "README.md"],
    ["a sibling folder whose name starts like a root", "src2/router.mjs"],
    ["the parent of a nested root", "lib/other.ts"],
    ["a root itself", "src"],
  ])("rejects %s as outside the source roots", (_label, path) => {
    expect(candidatePathProblem(path, RULES)).toBe("outside_source_roots");
  });

  it.each([
    ["traversal", "src/../package.json"],
    ["an absolute path", "/src/router.mjs"],
    ["an empty segment", "src//router.mjs"],
    ["a backslash", "src\\router.mjs"],
    ["a .git folder", "src/.git/config"],
    ["a .git folder in any case", "src/deep/.GIT/hooks/pre-commit"],
    ["a file named .git", "src/.Git"],
    ["a .git folder with a trailing dot", "src/.git./config"],
    ["a .git folder with a trailing space", "src/.git /config"],
    ["a .git name with trailing dots and spaces", "src/deep/.GIT. .."],
    ["the short name git~1", "src/git~1/config"],
    ["the short name git~1 in any case", "src/GIT~1/hooks/pre-commit"],
    ["the short name git~1 with a trailing dot", "src/Git~1."],
    ["a .git folder in compatibility letters", "src/\uff0e\uff47\uff49\uff54/config"],
  ])("rejects %s as not a repository path", (_label, path) => {
    expect(candidatePathProblem(path, RULES)).toBe("not_a_repository_path");
  });

  it.each([
    "src/.gitignore",
    "src/.git.d/x.ts",
    "src/.gitx/x.ts",
    "src/git~10/x.ts",
    "src/git~2/x.ts",
    "src/my.git/x.ts",
  ])("allows %s, which only starts or ends like .git", (path) => {
    expect(candidatePathProblem(path, RULES)).toBeNull();
  });

  it.each([
    "src/tsconfig.json",
    "src/tsconfig.build.json",
    "src/package.json",
    "src/package-lock.json",
    "src/npm-shrinkwrap.json",
    "src/yarn.lock",
    "src/pnpm-lock.yaml",
    "src/bun.lockb",
    "src/.npmrc",
    "src/.yarnrc.yml",
    "src/.pnpmfile.cjs",
    "src/patches/lodash+4.17.21.patch",
    "src/.nvmrc",
    "src/.node-version",
    "src/config/base.json",
    ".github/workflows/repair-gate.yml",
    ".github/workflows/other.yml",
    ".traceroot/repair.json",
    ".traceroot/eval/runs/x.json",
    "evals/healthy.jsonl",
    "evals/baseline/run.json",
    "repair/adapter.mjs",
  ])("rejects %s as protected, wherever it is", (path) => {
    expect(candidatePathProblem(path, RULES)).toBe("protected_path");
  });

  it.each([
    "src/Package.json",
    "src/TSCONFIG.json",
    "src/.NPMRC",
    "src/Yarn.lock",
    "src/.YarnRC.yml",
    "src/Patches/lodash+4.17.21.patch",
    "src/Config/Base.json",
    "Repair/Adapter.mjs",
  ])("rejects %s as protected in any letter case", (path) => {
    expect(candidatePathProblem(path, RULES)).toBe("protected_path");
  });

  // A case-insensitive checkout folds these letters too: on APFS `package.j\u017fon` is `package.json`.
  it.each([
    ["a long s", "src/package.j\u017fon"],
    ["a long s in tsconfig", "src/t\u017fconfig.json"],
    ["a long s in a patches folder", "src/patche\u017f/x.patch"],
    ["a long s in .pnpmfile.cjs", "src/.pnpmfile.cj\u017f"],
    ["a long s in .node-version", "src/.node-ver\u017fion"],
    ["a long s in a recipe file", "repair/adapter.mj\u017f"],
    ["a Kelvin sign", "src/pac\u212aage.json"],
    ["an fi ligature", "src/tscon\ufb01g.json"],
    ["fullwidth letters", "src/\uff50\uff41\uff43\uff4b\uff41\uff47\uff45.json"],
    ["a fullwidth stop in .github", "\uff0egithub/workflows/x.yml"],
  ])("rejects %s as protected after compatibility folding", (_label, path) => {
    expect(candidatePathProblem(path, RULES)).toBe("protected_path");
  });
});

describe("the root tsconfig's extends chain", () => {
  const files: Record<string, string> = {
    "tsconfig.json": `{
      // comments and trailing commas are allowed
      "extends": ["./configs/base", "@tsconfig/node22/tsconfig.json"],
      "compilerOptions": { "strict": true, },
    }`,
    "configs/base.json": '{ "extends": "../src/config/shared.json" }',
    "src/config/shared.json": '{ "extends": "./shared.json" }',
  };
  const read = (path: string) => (files[path] ? Buffer.from(files[path]) : undefined);

  it("follows relative references, adding .json, and stops on a cycle", () => {
    expect(tsconfigExtendsChain(read)).toEqual([
      "tsconfig.json",
      "configs/base.json",
      "src/config/shared.json",
    ]);
  });

  it("is empty without a root tsconfig, and never leaves the repository", () => {
    expect(tsconfigExtendsChain(() => undefined)).toEqual([]);
    const outside = (path: string) =>
      path === "tsconfig.json" ? Buffer.from('{ "extends": "../../etc/x.json" }') : undefined;
    expect(tsconfigExtendsChain(outside)).toEqual(["tsconfig.json"]);
  });
});

describe("changes between listings", () => {
  it("finds added, deleted and modified paths, sorted, and ignores unchanged ones", () => {
    const before = new Map<string, TreeEntryState>([
      ["src/a.ts", file("a")],
      ["src/b.ts", file("b")],
      ["src/same.ts", file("same")],
    ]);
    const after = new Map<string, TreeEntryState>([
      ["src/a.ts", file("A")],
      ["src/same.ts", file("same")],
      ["src/c.ts", file("c")],
    ]);
    expect(treeChanges(before, after).map((c) => [c.path, !!c.before, !!c.after])).toEqual([
      ["src/a.ts", true, true],
      ["src/b.ts", true, false],
      ["src/c.ts", false, true],
    ]);
  });

  it("sees a mode change alone as a change", () => {
    const before = new Map([["src/a.sh", file("x")]]);
    const after = new Map([["src/a.sh", file("x", true)]]);
    expect(treeChanges(before, after)).toHaveLength(1);
  });
});

describe("change problems", () => {
  const codes = (changes: CandidateTreeChange[]) =>
    candidateChangeProblems(changes, RULES).map((p) => p.code);

  it("accepts modified, new and deleted text files inside the rules", () => {
    expect(
      codes([
        modified("src/router.mjs"),
        { path: "src/new.mjs", before: null, after: file("n") },
        { path: "src/old.mjs", before: file("o"), after: null },
      ]),
    ).toEqual([]);
  });

  it("rejects an empty candidate", () => {
    expect(codes([])).toEqual(["empty"]);
  });

  it("rejects new and deleted files outside the rules", () => {
    expect(codes([{ path: "dist/out.js", before: null, after: file("x") }])).toEqual([
      "outside_source_roots",
    ]);
    expect(codes([{ path: "package-lock.json", before: file("x"), after: null }])).toEqual([
      "protected_path",
    ]);
  });

  it("rejects edits to the lockfile, the workflow and the evaluation's files", () => {
    expect(
      codes([
        modified("package-lock.json"),
        modified(".github/workflows/repair-gate.yml"),
        modified("evals/healthy.jsonl"),
        modified("evals/baseline/run.cases.jsonl"),
      ]),
    ).toEqual(["protected_path", "protected_path", "protected_path", "protected_path"]);
  });

  it("rejects a link made, replaced or removed, and any other entry", () => {
    const link: TreeEntryState = { kind: "symlink", target: "../../etc/passwd" };
    expect(codes([{ path: "src/link", before: null, after: link }])).toEqual(["not_regular_file"]);
    expect(codes([{ path: "src/a.ts", before: file("a"), after: link }])).toEqual([
      "not_regular_file",
    ]);
    expect(codes([{ path: "src/l", before: link, after: null }])).toEqual(["not_regular_file"]);
    expect(codes([{ path: "src/fifo", before: null, after: { kind: "other" } }])).toEqual([
      "not_regular_file",
    ]);
  });

  it("rejects executable files and mode changes", () => {
    expect(codes([{ path: "src/run.sh", before: null, after: file("x", true) }])).toEqual([
      "mode_change",
    ]);
    expect(codes([{ path: "src/a.sh", before: file("x"), after: file("x", true) }])).toEqual([
      "mode_change",
    ]);
  });

  it("rejects too many files, a file too large, and too many bytes in all", () => {
    const many = Array.from({ length: REPAIR_CANDIDATE_LIMITS.maxFiles + 1 }, (_, i) =>
      modified(`src/f${i}.ts`),
    );
    expect(codes(many)).toContain("too_many_files");
    const big: TreeEntryState = {
      kind: "file",
      sha256: "b".repeat(64),
      sizeBytes: REPAIR_CANDIDATE_LIMITS.maxFileBytes + 1,
      executable: false,
    };
    expect(codes([{ path: "src/big.ts", before: null, after: big }])).toContain("too_large");
    const share = Math.floor(REPAIR_CANDIDATE_LIMITS.maxFileBytes * 0.9);
    const pieces = Array.from({ length: 10 }, (_, i) => ({
      path: `src/p${i}.ts`,
      before: null,
      after: { ...big, sizeBytes: share },
    }));
    expect(codes(pieces)).toEqual(["too_large"]);
  });
});

describe("text", () => {
  it("accepts UTF-8 text and rejects NUL bytes and invalid UTF-8", () => {
    expect(isCandidateText(Buffer.from("const x = 'é';\n"))).toBe(true);
    expect(isCandidateText(Buffer.from([0x61, 0x00, 0x62]))).toBe(false);
    expect(isCandidateText(Buffer.from([0xff, 0xfe, 0x41]))).toBe(false);
  });
});

describe("the manifest", () => {
  const routerBefore = 'export const x = "lookup";\n';
  const routerAfter = 'export const x = "create";\n';
  const build = () =>
    buildCandidateManifest({
      baseSha: BASE,
      inputSha256: INPUT,
      sourceRoots: RULES.sourceRoots,
      files: [
        { path: "src/z-new.mjs", base: null, candidate: Buffer.from("new\n") },
        {
          path: "src/router.mjs",
          base: Buffer.from(routerBefore),
          candidate: Buffer.from(routerAfter),
        },
        { path: "src/gone.mjs", base: Buffer.from("old\n"), candidate: null },
      ],
    });
  const expectation = { baseSha: BASE, inputSha256: INPUT, rules: RULES };

  it("is canonical, sorted, and reads back with every file's bytes", () => {
    const manifest = build();
    expect(manifest.files.map((f) => [f.path, f.change])).toEqual([
      ["src/gone.mjs", "deleted"],
      ["src/router.mjs", "modified"],
      ["src/z-new.mjs", "added"],
    ]);
    const bytes = candidateManifestBytes(manifest);
    // The same capture gives the same bytes, so the same digest.
    expect(Buffer.from(candidateManifestBytes(build())).equals(Buffer.from(bytes))).toBe(true);
    const parsed = parseCandidateManifest(bytes, expectation);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
    expect(parsed.files.get("src/gone.mjs")).toBeNull();
    expect(Buffer.from(parsed.files.get("src/router.mjs")!).toString()).toBe(routerAfter);
  });

  it("refuses bytes that do not match a digest, and non-canonical bytes", () => {
    const manifest = build();
    manifest.files[1].content = Buffer.from('export const x = "forged";\n').toString("base64");
    expect(parseCandidateManifest(candidateManifestBytes(manifest), expectation)).toMatchObject({
      ok: false,
      problems: [{ code: "invalid_manifest", path: "src/router.mjs" }],
    });
    const pretty = Buffer.from(JSON.stringify(build(), null, 2));
    expect(parseCandidateManifest(pretty, expectation)).toMatchObject({ ok: false });
  });

  it("refuses a manifest for another base, other pins or other roots", () => {
    const bytes = candidateManifestBytes(build());
    for (const other of [
      { ...expectation, baseSha: "2".repeat(40) },
      { ...expectation, inputSha256: "b".repeat(64) },
      { ...expectation, rules: { ...RULES, sourceRoots: ["src"] } },
    ]) {
      expect(parseCandidateManifest(bytes, other)).toMatchObject({ ok: false });
    }
  });

  it("re-applies the rules when read, so a forged manifest cannot change a protected file", () => {
    const forged = buildCandidateManifest({
      baseSha: BASE,
      inputSha256: INPUT,
      sourceRoots: RULES.sourceRoots,
      files: [{ path: "package-lock.json", base: Buffer.from("{}"), candidate: Buffer.from("[]") }],
    });
    expect(parseCandidateManifest(candidateManifestBytes(forged), expectation)).toMatchObject({
      ok: false,
      problems: [{ code: "protected_path" }],
    });
    const binary = buildCandidateManifest({
      baseSha: BASE,
      inputSha256: INPUT,
      sourceRoots: RULES.sourceRoots,
      files: [{ path: "src/x.bin", base: null, candidate: Buffer.from([0, 1, 2]) }],
    });
    expect(parseCandidateManifest(candidateManifestBytes(binary), expectation)).toMatchObject({
      ok: false,
      problems: [{ code: "not_text" }],
    });
  });

  it("refuses unsorted or duplicate paths, and a change kind that does not match", () => {
    const manifest = build();
    manifest.files.reverse();
    expect(parseCandidateManifest(candidateManifestBytes(manifest), expectation)).toMatchObject({
      ok: false,
    });
    const wrongKind = build();
    wrongKind.files[2].change = "modified";
    expect(parseCandidateManifest(candidateManifestBytes(wrongKind), expectation)).toMatchObject({
      ok: false,
    });
  });

  it("gives a diff of every file against the base", () => {
    const diff = candidateDiff(build(), (path) =>
      path === "src/router.mjs"
        ? Buffer.from(routerBefore)
        : path === "src/gone.mjs"
          ? Buffer.from("old\n")
          : null,
    );
    expect(diff).toBe(
      [
        "diff --git a/src/gone.mjs b/src/gone.mjs",
        "deleted file mode 100644",
        "--- a/src/gone.mjs",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-old",
        "diff --git a/src/router.mjs b/src/router.mjs",
        "--- a/src/router.mjs",
        "+++ b/src/router.mjs",
        "@@ -1 +1 @@",
        '-export const x = "lookup";',
        '+export const x = "create";',
        "diff --git a/src/z-new.mjs b/src/z-new.mjs",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/z-new.mjs",
        "@@ -0,0 +1 @@",
        "+new",
        "",
      ].join("\n"),
    );
  });
});

describe("unifiedFileDiff", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

  it("shows three lines of context and joins nearby changes into one hunk", () => {
    const before = `${lines(20).join("\n")}\n`;
    const after = before.replace("line 5\n", "line five\n").replace("line 9\n", "line nine\n");
    expect(unifiedFileDiff("f.ts", before, after).split("\n").slice(3, 15)).toEqual([
      "@@ -2,11 +2,11 @@",
      " line 2",
      " line 3",
      " line 4",
      "-line 5",
      "+line five",
      " line 6",
      " line 7",
      " line 8",
      "-line 9",
      "+line nine",
      " line 10",
    ]);
  });

  it("splits far-apart changes into separate hunks", () => {
    const before = `${lines(40).join("\n")}\n`;
    const after = before.replace("line 2\n", "line two\n").replace("line 35\n", "line 35b\n");
    const hunks = unifiedFileDiff("f.ts", before, after)
      .split("\n")
      .filter((l) => l.startsWith("@@"));
    expect(hunks).toEqual(["@@ -1,5 +1,5 @@", "@@ -32,7 +32,7 @@"]);
  });

  it("marks a missing final newline, and sees adding one as a change", () => {
    expect(unifiedFileDiff("f", "a\nb", "a\nb\n")).toBe(
      [
        "diff --git a/f b/f",
        "--- a/f",
        "+++ b/f",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "\\ No newline at end of file",
        "+b",
        "",
      ].join("\n"),
    );
  });

  it("is empty for an unchanged file", () => {
    expect(unifiedFileDiff("f", "same\n", "same\n")).toBe("");
  });
});
