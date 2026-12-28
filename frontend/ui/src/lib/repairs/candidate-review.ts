/**
 * The change a member reviews before approving a repair: the retained diff, cut
 * into one section per file and checked against the retained candidate manifest.
 *
 * The manifest is what verification ran and what publication writes: it is part of
 * the seal the approval binds, and it carries every changed file's bytes and the
 * digest of each file's base. The diff is the host's rendering of that manifest
 * against the base, kept beside it. A section is shown only when it is the
 * manifest's file, in the manifest's order, with the manifest's kind of change, and
 * the section is the whole change between the two:
 *
 * - every line it shows on the new side is the candidate's line at that position
 *   (all of them for an added file, none for a deleted one);
 * - the base rebuilt from it (the candidate's lines outside the hunks, each hunk's
 *   old side in its place) has the manifest's base digest, so no hunk is left out
 *   and no removed line is invented. An added file shows no removed line.
 *
 * So the diff on the page shows exactly the change from the base the candidate was
 * made from to the bytes that would be published. Pure: no I/O.
 */
import { createHash } from "node:crypto";
import type { RepairCandidateManifest } from "@traceroot/core/repair-attempts";

export interface ReviewedCandidateFile {
  path: string;
  change: "modified" | "added" | "deleted";
  /** The candidate's size in bytes; 0 for a deleted file. */
  sizeBytes: number;
  /** SHA-256 of the candidate's bytes; null for a deleted file. */
  sha256: string | null;
  /** SHA-256 of the base's bytes; null for an added file. */
  baseSha256: string | null;
  /** This file's section of the retained diff, exactly as stored. */
  diff: string;
}

export type CandidateReview =
  | { ok: true; files: ReviewedCandidateFile[] }
  | { ok: false; path: string | null; detail: string };

/** A line as git compares it, with whether git marked it as lacking a final newline. */
interface Line {
  text: string;
  noNewline: boolean;
}

interface Hunk {
  oldStart: number;
  newStart: number;
  /** The old side's lines in order (context and removed lines). */
  oldLines: Line[];
  /** The new side's lines in order (context and added lines). */
  newLines: Line[];
}

interface Section {
  path: string;
  kind: "modified" | "added" | "deleted";
  text: string;
  hunks: Hunk[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/;

/** The path of a `diff --git a/<p> b/<p>` line whose two sides agree, or null. */
function headerPath(line: string): string | null {
  const prefix = "diff --git a/";
  if (!line.startsWith(prefix)) return null;
  const rest = line.slice(prefix.length);
  const size = (rest.length - 3) / 2;
  if (!Number.isInteger(size) || size < 1) return null;
  const path = rest.slice(0, size);
  return rest === `${path} b/${path}` ? path : null;
}

/** Cut the diff into sections, following each hunk's line counts; null when it is malformed. */
function parseSections(text: string): Section[] | string {
  if (text === "") return [];
  if (!text.endsWith("\n")) return "The diff does not end with a newline";
  const lines = text.slice(0, -1).split("\n");
  const sections: Section[] = [];
  let i = 0;
  let start = 0;
  while (i < lines.length) {
    const path = headerPath(lines[i]);
    if (path === null) return `Line ${i + 1} does not start a file's section`;
    start = i;
    i += 1;
    let kind: Section["kind"] = "modified";
    if (lines[i] === "new file mode 100644") {
      kind = "added";
      i += 1;
    } else if (lines[i] === "deleted file mode 100644") {
      kind = "deleted";
      i += 1;
    }
    const minus = kind === "added" ? "--- /dev/null" : `--- a/${path}`;
    const plus = kind === "deleted" ? "+++ /dev/null" : `+++ b/${path}`;
    if (lines[i] !== minus || lines[i + 1] !== plus) return `${path}: unexpected file headers`;
    i += 2;
    const hunks: Hunk[] = [];
    while (i < lines.length && lines[i].startsWith("@@")) {
      const match = HUNK.exec(lines[i]);
      if (!match) return `${path}: unreadable hunk header`;
      let oldLeft = match[2] === undefined ? 1 : Number(match[2]);
      let newLeft = match[4] === undefined ? 1 : Number(match[4]);
      const hunk: Hunk = {
        oldStart: Number(match[1]),
        newStart: Number(match[3]),
        oldLines: [],
        newLines: [],
      };
      i += 1;
      // The lines a "\ No newline" marker applies to: the line just before it, on its sides.
      let marked: Line[] = [];
      while (oldLeft > 0 || newLeft > 0 || lines[i] === "\\ No newline at end of file") {
        const line = lines[i];
        if (line === undefined) return `${path}: a hunk ends early`;
        if (line === "\\ No newline at end of file") {
          for (const last of marked) last.noNewline = true;
          marked = [];
          i += 1;
          continue;
        }
        const mark = line[0];
        const body = line.slice(1);
        if (mark === " " && oldLeft > 0 && newLeft > 0) {
          oldLeft -= 1;
          newLeft -= 1;
          marked = [
            { text: body, noNewline: false },
            { text: body, noNewline: false },
          ];
          hunk.oldLines.push(marked[0]);
          hunk.newLines.push(marked[1]);
        } else if (mark === "-" && oldLeft > 0) {
          oldLeft -= 1;
          marked = [{ text: body, noNewline: false }];
          hunk.oldLines.push(marked[0]);
        } else if (mark === "+" && newLeft > 0) {
          newLeft -= 1;
          marked = [{ text: body, noNewline: false }];
          hunk.newLines.push(marked[0]);
        } else {
          return `${path}: a hunk's lines do not match its header`;
        }
        i += 1;
      }
      hunks.push(hunk);
    }
    sections.push({ path, kind, hunks, text: `${lines.slice(start, i).join("\n")}\n` });
  }
  return sections;
}

/** A text file's lines as git compares them; the last one marked when it has no newline. */
function fileLines(bytes: Uint8Array): Line[] {
  const text = new TextDecoder().decode(bytes);
  if (text === "") return [];
  const endsWithNewline = text.endsWith("\n");
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split("\n");
  return lines.map((line, index) => ({
    text: line,
    noNewline: !endsWithNewline && index === lines.length - 1,
  }));
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const BYTE_ORDER_MARK = new Uint8Array([0xef, 0xbb, 0xbf]);

/**
 * Whether rebuilt base lines are the base the manifest names. The host decodes both
 * sides before diffing, which drops a leading byte order mark, so a base that starts
 * with one matches with it put back.
 */
function isBase(lines: Line[], baseSha256: string): boolean {
  // Only a file's last line may lack its newline.
  if (lines.slice(0, -1).some((line) => line.noNewline)) return false;
  const bytes = new TextEncoder().encode(
    lines.map((line) => (line.noNewline ? line.text : `${line.text}\n`)).join(""),
  );
  if (sha256Hex(bytes) === baseSha256) return true;
  const marked = new Uint8Array(BYTE_ORDER_MARK.length + bytes.length);
  marked.set(BYTE_ORDER_MARK);
  marked.set(bytes, BYTE_ORDER_MARK.length);
  return sha256Hex(marked) === baseSha256;
}

/**
 * Check the retained diff against the parsed manifest and its files (as
 * `parseCandidateManifest` returns them), and cut it into one section per file.
 */
export function reviewCandidateDiff(
  manifest: Pick<RepairCandidateManifest, "files">,
  files: ReadonlyMap<string, Uint8Array | null>,
  diffText: string,
): CandidateReview {
  const parsed = parseSections(diffText);
  if (typeof parsed === "string") return { ok: false, path: null, detail: parsed };
  if (parsed.length !== manifest.files.length) {
    return {
      ok: false,
      path: null,
      detail: `The diff has ${parsed.length} files; the candidate changes ${manifest.files.length}`,
    };
  }
  const reviewed: ReviewedCandidateFile[] = [];
  for (const [index, file] of manifest.files.entries()) {
    const section = parsed[index];
    const fail = (detail: string): CandidateReview => ({ ok: false, path: file.path, detail });
    if (section.path !== file.path) return fail(`The diff shows ${section.path} in its place`);
    if (section.kind !== file.change) {
      return fail(`The diff shows it ${section.kind}; the candidate has it ${file.change}`);
    }
    const content = files.get(file.path) ?? null;
    const lines = content === null ? [] : fileLines(content);
    // The base, rebuilt as the diff describes it: the candidate's lines between and
    // around the hunks are unchanged, and each hunk's old side stands in for its new.
    const base: Line[] = [];
    let shown = 0;
    let next = 1;
    for (const hunk of section.hunks) {
      // An empty side is numbered from the line before it.
      const first = hunk.newLines.length === 0 ? hunk.newStart + 1 : hunk.newStart;
      if (first < next || first - 1 > lines.length) {
        return fail("The diff's hunks overlap or are out of order");
      }
      for (const [offset, line] of hunk.newLines.entries()) {
        const actual = lines[first - 1 + offset];
        if (!actual || actual.text !== line.text || actual.noNewline !== line.noNewline) {
          return fail(`Line ${first + offset} of the diff is not the candidate's line`);
        }
      }
      for (let n = next; n < first; n += 1) base.push(lines[n - 1]);
      const oldFirst = hunk.oldLines.length === 0 ? hunk.oldStart + 1 : hunk.oldStart;
      if (oldFirst !== base.length + 1) {
        return fail("The diff's line numbers on the base side do not follow the file");
      }
      for (const line of hunk.oldLines) base.push(line);
      shown += hunk.newLines.length;
      next = first + hunk.newLines.length;
    }
    for (let n = next; n <= lines.length; n += 1) base.push(lines[n - 1]);
    if (file.change === "added") {
      if (shown !== lines.length) return fail("The diff does not show the whole added file");
      if (section.hunks.some((hunk) => hunk.oldLines.length > 0)) {
        return fail("The diff shows removed lines in an added file");
      }
    } else if (file.baseSha256 === null || !isBase(base, file.baseSha256)) {
      return fail("The diff's removed lines do not rebuild the base the candidate was made from");
    }
    if (file.change === "deleted" && shown !== 0) {
      return fail("The diff shows lines on the new side of a deleted file");
    }
    if (file.change === "modified" && section.hunks.length === 0) {
      return fail("The diff shows no change to a modified file");
    }
    reviewed.push({
      path: file.path,
      change: file.change,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      baseSha256: file.baseSha256,
      diff: section.text,
    });
  }
  return { ok: true, files: reviewed };
}
