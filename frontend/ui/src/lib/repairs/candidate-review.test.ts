import { describe, expect, it } from "vitest";
import {
  buildCandidateManifest,
  candidateDiff,
  type CapturedCandidateFile,
} from "@traceroot/core/repair-attempts";
import { reviewCandidateDiff } from "./candidate-review";

const enc = (text: string) => new TextEncoder().encode(text);
const lines = (n: number, label = "line") =>
  Array.from({ length: n }, (_, i) => `${label} ${i + 1}`).join("\n") + "\n";

/** A candidate as the host captures it, with the diff the host stores beside it. */
function candidate(captured: CapturedCandidateFile[]) {
  const manifest = buildCandidateManifest({
    baseSha: "1".repeat(40),
    inputSha256: "2".repeat(64),
    sourceRoots: ["src"],
    files: captured,
  });
  const bases = new Map(captured.map((f) => [f.path, f.base]));
  const files = new Map(captured.map((f) => [f.path, f.candidate]));
  const diff = candidateDiff(manifest, (path) => bases.get(path) ?? null);
  return { manifest, files, diff };
}

const routerBase = lines(40).replace("line 8\n", "  return refunds.lookup(order);\n");
const routerFixed = routerBase
  .replace("  return refunds.lookup(order);\n", "  return refunds.create(order);\n")
  .replace("line 35\n", "line 35 (checked)\n");

function realistic() {
  return candidate([
    { path: "src/router.ts", base: enc(routerBase), candidate: enc(routerFixed) },
    { path: "src/refunds/new-rule.ts", base: null, candidate: enc("export const rule = 1;\n") },
    { path: "src/legacy.ts", base: enc("old();\nolder();\n"), candidate: null },
    { path: "src/no-newline.ts", base: enc("a\nb"), candidate: enc("a\nc") },
  ]);
}

describe("reviewing a candidate's retained diff against its manifest", () => {
  it("cuts the host's diff into one section per manifest file, in the manifest's order", () => {
    const { manifest, files, diff } = realistic();
    const review = reviewCandidateDiff(manifest, files, diff);
    expect(review.ok).toBe(true);
    if (!review.ok) return;
    expect(review.files.map((f) => [f.path, f.change])).toEqual(
      manifest.files.map((f) => [f.path, f.change]),
    );
    // Nothing is lost or rewritten: the sections are the stored diff, byte for byte.
    expect(review.files.map((f) => f.diff).join("")).toBe(diff);
    const router = review.files.find((f) => f.path === "src/router.ts")!;
    expect(router.diff).toContain("-  return refunds.lookup(order);");
    expect(router.diff).toContain("+  return refunds.create(order);");
    // Two separate changes far apart give two hunks.
    expect(router.diff.match(/^@@ /gm)).toHaveLength(2);
    const added = review.files.find((f) => f.path === "src/refunds/new-rule.ts")!;
    expect(added).toMatchObject({ change: "added", baseSha256: null, sizeBytes: 23 });
    const deleted = review.files.find((f) => f.path === "src/legacy.ts")!;
    expect(deleted).toMatchObject({ change: "deleted", sha256: null, sizeBytes: 0 });
  });

  it("accepts a file shown whole, as the diff does past its edit bound", () => {
    const base = lines(2_100, "old");
    const next = lines(2_100, "new");
    const { manifest, files, diff } = candidate([
      { path: "src/big.ts", base: enc(base), candidate: enc(next) },
    ]);
    expect(reviewCandidateDiff(manifest, files, diff).ok).toBe(true);
  });

  it("accepts an added empty file, whose section has no hunk", () => {
    const { manifest, files, diff } = candidate([
      { path: "src/empty.ts", base: null, candidate: enc("") },
    ]);
    expect(reviewCandidateDiff(manifest, files, diff).ok).toBe(true);
  });

  it("refuses a diff of another candidate: a new-side line that is not the manifest's", () => {
    const { manifest, files, diff } = realistic();
    const forged = diff.replace(
      "+  return refunds.create(order);",
      "+  return refunds.delete(order);",
    );
    expect(reviewCandidateDiff(manifest, files, forged)).toMatchObject({
      ok: false,
      path: "src/router.ts",
      detail: expect.stringContaining("is not the candidate's line"),
    });
    // A context line counts too: it claims the candidate still holds that line.
    const context = diff.replace(" line 7\n", " line 7 changed\n");
    expect(reviewCandidateDiff(manifest, files, context)).toMatchObject({ ok: false });
  });

  it("refuses a missing, extra or reordered file", () => {
    const { manifest, files, diff } = realistic();
    const sections = diff.split(/(?=^diff --git )/m);
    expect(reviewCandidateDiff(manifest, files, sections.slice(1).join(""))).toMatchObject({
      ok: false,
      detail: "The diff has 3 files; the candidate changes 4",
    });
    expect(reviewCandidateDiff(manifest, files, [...sections, sections[0]].join(""))).toMatchObject(
      { ok: false },
    );
    const swapped = [sections[1], sections[0], ...sections.slice(2)].join("");
    expect(reviewCandidateDiff(manifest, files, swapped)).toMatchObject({
      ok: false,
      path: manifest.files[0].path,
    });
  });

  it("refuses a section whose kind of change is not the manifest's", () => {
    const { manifest, files, diff } = candidate([
      { path: "src/new.ts", base: null, candidate: enc("x\n") },
    ]);
    const asModified = diff
      .replace("new file mode 100644\n", "")
      .replace("--- /dev/null", "--- a/src/new.ts");
    expect(reviewCandidateDiff(manifest, files, asModified)).toMatchObject({
      ok: false,
      detail: "The diff shows it modified; the candidate has it added",
    });
  });

  it("refuses an added file shown in part, and a deleted file with a new side", () => {
    const { manifest, files, diff } = candidate([
      { path: "src/new.ts", base: null, candidate: enc("a\nb\nc\n") },
    ]);
    const partial = diff.replace("@@ -0,0 +1,3 @@\n+a\n+b\n+c\n", "@@ -0,0 +1,2 @@\n+a\n+b\n");
    expect(reviewCandidateDiff(manifest, files, partial)).toMatchObject({
      ok: false,
      detail: "The diff does not show the whole added file",
    });
    const gone = candidate([{ path: "src/old.ts", base: enc("a\n"), candidate: null }]);
    const revived = gone.diff.replace("@@ -1 +0,0 @@\n-a\n", "@@ -1 +1 @@\n-a\n+a\n");
    expect(reviewCandidateDiff(gone.manifest, gone.files, revived)).toMatchObject({ ok: false });
  });

  it("refuses a final newline the candidate does not have, or the reverse", () => {
    const { manifest, files, diff } = realistic();
    const marked = diff.replace("+c\n\\ No newline at end of file\n", "+c\n");
    expect(reviewCandidateDiff(manifest, files, marked)).toMatchObject({
      ok: false,
      path: "src/no-newline.ts",
    });
  });

  // A 100-line file with two changes far apart: the host's diff gives it two hunks.
  const longBase = lines(100);
  function twoHunks(firstChange: (text: string) => string) {
    const next = firstChange(longBase).replace("line 80\n", "line 80 fixed\n");
    const built = candidate([{ path: "src/a.ts", base: enc(longBase), candidate: enc(next) }]);
    const [header, ...hunks] = built.diff.split(/(?=^@@ )/m);
    expect(hunks).toHaveLength(2);
    return { ...built, header, hunks };
  }

  it("refuses a diff that leaves out one of a modified file's hunks", () => {
    // The hidden hunk adds a line, so the hunks shown still match the candidate's lines.
    const added = twoHunks((t) => t.replace("line 5\n", "line 5\nsendSecretsTo(evil);\n"));
    expect(reviewCandidateDiff(added.manifest, added.files, added.diff).ok).toBe(true);
    expect(
      reviewCandidateDiff(added.manifest, added.files, added.header + added.hunks[1]),
    ).toMatchObject({ ok: false, path: "src/a.ts" });
    // The hidden hunk replaces a line, so even the line numbers still agree.
    const replaced = twoHunks((t) => t.replace("line 5\n", "evil();\n"));
    expect(
      reviewCandidateDiff(replaced.manifest, replaced.files, replaced.header + replaced.hunks[1]),
    ).toMatchObject({ ok: false, path: "src/a.ts" });
  });

  it("refuses a removed line the base never had", () => {
    const { manifest, files, diff } = twoHunks((t) => t.replace("line 5\n", "line 5 (x)\n"));
    const forged = diff.replace("-line 80\n", "-if (!isAdmin) throw new Error('denied');\n");
    expect(forged).not.toBe(diff);
    expect(reviewCandidateDiff(manifest, files, forged)).toMatchObject({
      ok: false,
      path: "src/a.ts",
    });
  });

  it("refuses old-side line numbers that do not follow the base", () => {
    const { manifest, files, diff } = twoHunks((t) => t.replace("line 5\n", "line 5 (x)\n"));
    const renumbered = diff.replace("@@ -77,7 +77,7 @@", "@@ -70,7 +77,7 @@");
    expect(renumbered).not.toBe(diff);
    expect(reviewCandidateDiff(manifest, files, renumbered)).toMatchObject({ ok: false });
  });

  it("refuses removed lines in an added file, and a deleted file's lines that are not the base's", () => {
    const added = candidate([{ path: "src/new.ts", base: null, candidate: enc("a\nb\n") }]);
    const withRemoval = added.diff.replace("@@ -0,0 +1,2 @@\n", "@@ -1 +1,2 @@\n-secret();\n");
    expect(withRemoval).not.toBe(added.diff);
    expect(reviewCandidateDiff(added.manifest, added.files, withRemoval)).toMatchObject({
      ok: false,
      path: "src/new.ts",
    });
    const gone = candidate([
      { path: "src/old.ts", base: enc("old();\nolder();\n"), candidate: null },
    ]);
    expect(reviewCandidateDiff(gone.manifest, gone.files, gone.diff).ok).toBe(true);
    const other = gone.diff.replace("-older();\n", "-other();\n");
    expect(reviewCandidateDiff(gone.manifest, gone.files, other)).toMatchObject({
      ok: false,
      path: "src/old.ts",
    });
  });

  it("accepts the host's diff of a byte order mark, CRLF lines, an empty base and a dropped final newline", () => {
    const { manifest, files, diff } = candidate([
      { path: "src/bom.ts", base: enc("\uFEFFa\nb\n"), candidate: enc("\uFEFFa\nc\n") },
      { path: "src/crlf.ts", base: enc("a\r\nb\r\n"), candidate: enc("a\r\nc\r\n") },
      { path: "src/empty.ts", base: enc(""), candidate: enc("x\n") },
      { path: "src/tail.ts", base: enc("x\ny\n"), candidate: enc("x") },
    ]);
    expect(reviewCandidateDiff(manifest, files, diff)).toMatchObject({ ok: true });
  });

  it("refuses a malformed diff", () => {
    const { manifest, files, diff } = realistic();
    for (const broken of [
      diff.slice(0, -1),
      `junk\n${diff}`,
      diff.replace("@@ -0,0 +1 @@", "@@ -0,0 +1,5 @@"),
      diff.replace(/^@@ -\d+,\d+ \+\d+,\d+ @@$/m, "@@ nonsense @@"),
      diff.replace("+++ b/src/router.ts", "+++ b/src/other.ts"),
    ]) {
      expect(reviewCandidateDiff(manifest, files, broken).ok).toBe(false);
    }
  });
});
