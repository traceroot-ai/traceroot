/**
 * A repair candidate: the one set of file changes a controller made in the
 * attempt's sandbox, as the host captured it, and the rules it must meet before
 * any verification runs.
 *
 * The candidate is retained as a canonical manifest that carries every changed
 * file's bytes. Its digest identifies the candidate: the fresh verifier applies
 * exactly these bytes to the pinned base, and publication writes exactly them.
 * Parsing a manifest re-checks every digest and every rule, so a reader never
 * trusts the writer. Pure: no I/O, safe anywhere.
 *
 * The rules (a change allowlist):
 * - only files under the recipe's source roots, never the repository root,
 *   and never a path with a `.git` part, or a part NTFS reads as `.git`
 *   (trailing dots or spaces, the short name `git~1`);
 * - never a recipe file, `.traceroot/**` or `.github/**`;
 * - never a config, install or resolution file, even inside a source root:
 *   `tsconfig*`, a file in the root tsconfig's `extends` chain, `package.json`,
 *   lockfiles, `.npmrc`, `.yarnrc*`, `.pnpmfile.cjs`, anything under a
 *   `patches/` folder, `.nvmrc`, `.node-version`; names are compared after
 *   compatibility normalisation and in any letter case, so `package.j\u017fon`
 *   (a long s) is `package.json`, as a case-insensitive checkout sees it;
 * - regular, non-executable files only: no link, no other entry, no mode change;
 * - UTF-8 text without NUL bytes, within the file-count and size limits.
 * New and deleted files are allowed inside these rules.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { GitShaSchema, isRepoPath, Sha256Schema } from "./contracts.ts";
import { canonicalJson } from "./digest.ts";
import { unifiedFileDiff } from "./diff.ts";

export const REPAIR_CANDIDATE_LIMITS = {
  /** Most files one candidate may change. */
  maxFiles: 50,
  /** Most bytes of one changed file, before and after. */
  maxFileBytes: 512 * 1024,
  /** Most bytes of all changed files together. */
  maxTotalBytes: 4 * 1024 * 1024,
} as const;

/** The controller's limits within one candidate. */
export const REPAIR_CONTROLLER_LIMITS = {
  /** Tool calls the model may ask for, valid or not; the next one ends the turn. */
  toolCalls: 60,
  /** Wall clock for the controller's turn, within the attempt's deadline. */
  wallClockMs: 20 * 60 * 1000,
  /** Longest a single sandbox command may run. */
  commandTimeoutSec: 120,
  /** Most bytes of the retained transcript; longer tool results are cut. */
  transcriptBytes: 8 * 1024 * 1024,
} as const;

export const CANDIDATE_CHANGES = ["modified", "added", "deleted"] as const;
export type CandidateChange = (typeof CANDIDATE_CHANGES)[number];

/** Lockfiles of every package manager; a candidate changes none. */
const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]);
const CONFIG_FILES = new Set([
  "package.json",
  ".npmrc",
  ".pnpmfile.cjs",
  ".nvmrc",
  ".node-version",
]);

export interface CandidateRules {
  /** The recipe's source roots; a root is never the repository root. */
  sourceRoots: readonly string[];
  /**
   * Paths rejected wherever they are: the recipe's own files (config, entry,
   * harness, dataset, baseline pair, workflow) and the files in the root
   * tsconfig's `extends` chain.
   */
  protectedPaths: ReadonlySet<string>;
}

export type CandidatePathProblem =
  | "not_a_repository_path"
  | "outside_source_roots"
  | "protected_path";

/**
 * A name as a case-insensitive file system compares it: compatibility forms
 * replaced (a long s, ligatures, fullwidth letters, the Kelvin sign), then
 * lowercased.
 */
function foldName(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

/**
 * A path part git refuses to check out as `.git`: `.git` itself, or a form
 * NTFS reads as it, with trailing dots or spaces, or its short name `git~1`.
 */
function isDotGitPart(segment: string): boolean {
  const name = foldName(segment).replace(/[. ]+$/, "");
  return name === ".git" || name === "git~1";
}

/** Why `path` may not be changed by a candidate, or null. */
export function candidatePathProblem(
  path: string,
  rules: CandidateRules,
): CandidatePathProblem | null {
  // Git refuses to check out these parts (protectNTFS is on by default), so publication could not either.
  if (!isRepoPath(path) || path.split("/").some(isDotGitPart)) {
    return "not_a_repository_path";
  }
  if (isProtectedCandidatePath(path, rules)) return "protected_path";
  const inRoot = rules.sourceRoots.some(
    (root) => isRepoPath(root) && (path === root ? false : path.startsWith(`${root}/`)),
  );
  return inRoot ? null : "outside_source_roots";
}

/**
 * A config, install, resolution or recipe file, wherever it is. Names are
 * compared folded: on a case-insensitive checkout `Package.json` and
 * `package.j\u017fon` are the `package.json` they would replace.
 */
export function isProtectedCandidatePath(path: string, rules: CandidateRules): boolean {
  const folded = foldName(path);
  for (const known of rules.protectedPaths) if (foldName(known) === folded) return true;
  const segments = folded.split("/");
  const name = segments[segments.length - 1];
  if (segments[0] === ".github" || segments[0] === ".traceroot") return true;
  if (segments.slice(0, -1).includes("patches")) return true;
  if (LOCKFILES.has(name) || CONFIG_FILES.has(name)) return true;
  return name.startsWith("tsconfig") || name.startsWith(".yarnrc");
}

/**
 * The files reached from the root `tsconfig.json` through `extends`, the root
 * included when it exists. Only relative references are followed: a package
 * reference resolves into installed dependencies, which a candidate cannot
 * change anyway. `read` returns a base file's bytes, or undefined.
 */
export function tsconfigExtendsChain(
  read: (path: string) => Uint8Array | undefined,
  root = "tsconfig.json",
): string[] {
  const chain: string[] = [];
  const queue = [root];
  while (queue.length > 0 && chain.length < 32) {
    const path = queue.shift()!;
    if (chain.includes(path)) continue;
    const bytes = read(path);
    if (!bytes) continue;
    chain.push(path);
    const parsed = parseJsonc(new TextDecoder().decode(bytes));
    const extended =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { extends?: unknown }).extends
        : undefined;
    const refs =
      typeof extended === "string" ? [extended] : Array.isArray(extended) ? extended : [];
    for (const ref of refs) {
      if (typeof ref !== "string" || !(ref.startsWith("./") || ref.startsWith("../"))) continue;
      const resolved = joinRepoPath(path, ref);
      if (resolved === null) continue;
      queue.push(read(resolved) || resolved.endsWith(".json") ? resolved : `${resolved}.json`);
    }
  }
  return chain;
}

/** `ref` relative to the folder of `from`, or null when it leaves the repository. */
function joinRepoPath(from: string, ref: string): string | null {
  const parts = from.split("/").slice(0, -1);
  for (const segment of ref.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  const path = parts.join("/");
  return isRepoPath(path) ? path : null;
}

/** JSON with comments and trailing commas, as tsconfig allows; null when unreadable. */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else {
      out += c;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Changes between two listings of the working tree
// ---------------------------------------------------------------------------

/** One entry of a working-tree listing, as the sandbox listing script reports it. */
export type TreeEntryState =
  | { kind: "file"; sha256: string; sizeBytes: number; executable: boolean }
  | { kind: "symlink"; target: string }
  | { kind: "other" };

export interface CandidateTreeChange {
  path: string;
  /** null: the path did not exist before. */
  before: TreeEntryState | null;
  /** null: the path no longer exists. */
  after: TreeEntryState | null;
}

const sameEntry = (a: TreeEntryState, b: TreeEntryState) => canonicalJson(a) === canonicalJson(b);

/** Every path whose entry differs between two listings, sorted by its UTF-8 bytes. */
export function treeChanges(
  before: ReadonlyMap<string, TreeEntryState>,
  after: ReadonlyMap<string, TreeEntryState>,
): CandidateTreeChange[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  const changes: CandidateTreeChange[] = [];
  for (const path of paths) {
    const a = before.get(path) ?? null;
    const b = after.get(path) ?? null;
    if (a && b && sameEntry(a, b)) continue;
    changes.push({ path, before: a, after: b });
  }
  return changes.sort((x, y) => byUtf8(x.path, y.path));
}

export type CandidateProblemCode =
  | CandidatePathProblem
  | "invalid_manifest"
  | "not_regular_file"
  | "mode_change"
  | "not_text"
  | "too_large"
  | "too_many_files"
  | "empty";

export interface CandidateProblem {
  code: CandidateProblemCode;
  path: string | null;
  detail: string;
}

/**
 * The problems of a set of changes, judged from the listings alone (before any
 * file is read): paths, entry kinds, modes and sizes. An empty list means the
 * changed files may be read and checked as text.
 */
export function candidateChangeProblems(
  changes: readonly CandidateTreeChange[],
  rules: CandidateRules,
): CandidateProblem[] {
  const problems: CandidateProblem[] = [];
  if (changes.length === 0) {
    problems.push({ code: "empty", path: null, detail: "The controller changed no file" });
  }
  if (changes.length > REPAIR_CANDIDATE_LIMITS.maxFiles) {
    problems.push({
      code: "too_many_files",
      path: null,
      detail: `${changes.length} files changed; a candidate may change at most ${REPAIR_CANDIDATE_LIMITS.maxFiles}`,
    });
  }
  let total = 0;
  for (const change of changes) {
    const pathProblem = candidatePathProblem(change.path, rules);
    if (pathProblem) {
      problems.push({ code: pathProblem, path: change.path, detail: pathDetail(pathProblem) });
      continue;
    }
    const sides = [change.before, change.after].filter((s): s is TreeEntryState => s !== null);
    const irregular = sides.find((s) => s.kind !== "file");
    if (irregular) {
      problems.push({
        code: "not_regular_file",
        path: change.path,
        detail: `A ${irregular.kind === "symlink" ? "link" : "non-regular entry"} cannot be part of a candidate`,
      });
      continue;
    }
    const files = sides as Array<Extract<TreeEntryState, { kind: "file" }>>;
    if (files.some((f) => f.executable)) {
      problems.push({
        code: "mode_change",
        path: change.path,
        detail: "A candidate changes only non-executable files and never a file's mode",
      });
      continue;
    }
    for (const file of files) {
      if (file.sizeBytes > REPAIR_CANDIDATE_LIMITS.maxFileBytes) {
        problems.push({
          code: "too_large",
          path: change.path,
          detail: `The file is ${file.sizeBytes} bytes; at most ${REPAIR_CANDIDATE_LIMITS.maxFileBytes} may change`,
        });
      }
    }
    total += change.after?.kind === "file" ? change.after.sizeBytes : 0;
  }
  if (total > REPAIR_CANDIDATE_LIMITS.maxTotalBytes) {
    problems.push({
      code: "too_large",
      path: null,
      detail: `The changed files hold ${total} bytes; at most ${REPAIR_CANDIDATE_LIMITS.maxTotalBytes}`,
    });
  }
  return problems;
}

function pathDetail(problem: CandidatePathProblem): string {
  switch (problem) {
    case "not_a_repository_path":
      return "Not a path inside the repository";
    case "outside_source_roots":
      return "Outside the recipe's source roots";
    case "protected_path":
      return "A recipe, config, install or resolution file, which a candidate never changes";
  }
}

/** UTF-8 text with no NUL byte; anything else counts as binary. */
export function isCandidateText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The manifest
// ---------------------------------------------------------------------------

export const REPAIR_CANDIDATE_MANIFEST_VERSION = 1;

const CandidateFileSchema = z
  .object({
    path: z.string().refine(isRepoPath, "must be a repository path"),
    change: z.enum(CANDIDATE_CHANGES),
    /** SHA-256 of the base's bytes; null for an added file. */
    baseSha256: Sha256Schema.nullable(),
    /** SHA-256 of the candidate's bytes; null for a deleted file. */
    sha256: Sha256Schema.nullable(),
    /** Size of the candidate's bytes; 0 for a deleted file. */
    sizeBytes: z.number().int().min(0),
    /** The candidate's bytes, base64; null for a deleted file. */
    content: z.string().nullable(),
  })
  .strict();
export type RepairCandidateFile = z.infer<typeof CandidateFileSchema>;

export const RepairCandidateManifestSchema = z
  .object({
    version: z.literal(REPAIR_CANDIDATE_MANIFEST_VERSION),
    baseSha: GitShaSchema,
    /** The attempt's pinned input digest: the candidate is for these pins only. */
    inputSha256: Sha256Schema,
    sourceRoots: z.array(z.string()).min(1),
    files: z.array(CandidateFileSchema).min(1),
  })
  .strict();
export type RepairCandidateManifest = z.infer<typeof RepairCandidateManifestSchema>;

/** One changed file as captured: its path and both sides' bytes (null where absent). */
export interface CapturedCandidateFile {
  path: string;
  base: Uint8Array | null;
  candidate: Uint8Array | null;
}

const sha256Hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function byUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** The canonical bytes of a manifest: canonical JSON and a newline. */
export function candidateManifestBytes(manifest: RepairCandidateManifest): Uint8Array {
  return new TextEncoder().encode(`${canonicalJson(manifest)}\n`);
}

/** Build a manifest from captured files; files are sorted by the UTF-8 bytes of their path. */
export function buildCandidateManifest(params: {
  baseSha: string;
  inputSha256: string;
  sourceRoots: readonly string[];
  files: readonly CapturedCandidateFile[];
}): RepairCandidateManifest {
  const files = [...params.files]
    .sort((a, b) => byUtf8(a.path, b.path))
    .map((file): RepairCandidateFile => {
      const change: CandidateChange =
        file.base === null ? "added" : file.candidate === null ? "deleted" : "modified";
      return {
        path: file.path,
        change,
        baseSha256: file.base === null ? null : sha256Hex(file.base),
        sha256: file.candidate === null ? null : sha256Hex(file.candidate),
        sizeBytes: file.candidate?.length ?? 0,
        content: file.candidate === null ? null : Buffer.from(file.candidate).toString("base64"),
      };
    });
  return {
    version: REPAIR_CANDIDATE_MANIFEST_VERSION,
    baseSha: params.baseSha,
    inputSha256: params.inputSha256,
    sourceRoots: [...params.sourceRoots],
    files,
  };
}

export type ParsedCandidateManifest =
  | { ok: true; manifest: RepairCandidateManifest; files: Map<string, Uint8Array | null> }
  | { ok: false; problems: CandidateProblem[] };

const invalid = (detail: string, path: string | null = null): ParsedCandidateManifest => ({
  ok: false,
  problems: [{ code: "invalid_manifest", path, detail }],
});

/**
 * Read a retained manifest back, trusting nothing: canonical bytes, the
 * expected base and input digest, sorted unique paths, each file's bytes
 * matching its digest and size, the change kind matching what is present,
 * and every rule. Returns the candidate bytes per path (null for a deletion).
 */
export function parseCandidateManifest(
  bytes: Uint8Array,
  expect: { baseSha: string; inputSha256: string; rules: CandidateRules },
): ParsedCandidateManifest {
  let parsed: RepairCandidateManifest;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const result = RepairCandidateManifestSchema.safeParse(value);
    if (!result.success)
      return invalid("The candidate manifest does not have the manifest's shape");
    parsed = result.data;
  } catch {
    return invalid("The candidate manifest is not UTF-8 JSON");
  }
  if (!Buffer.from(candidateManifestBytes(parsed)).equals(Buffer.from(bytes))) {
    return invalid("The candidate manifest is not in canonical form");
  }
  if (parsed.baseSha !== expect.baseSha || parsed.inputSha256 !== expect.inputSha256) {
    return invalid("The candidate manifest is for another base or other pins");
  }
  if (canonicalJson(parsed.sourceRoots) !== canonicalJson([...expect.rules.sourceRoots])) {
    return invalid("The candidate manifest names other source roots");
  }
  const files = new Map<string, Uint8Array | null>();
  const changes: CandidateTreeChange[] = [];
  let previous: string | null = null;
  for (const file of parsed.files) {
    if (previous !== null && byUtf8(previous, file.path) >= 0) {
      return invalid("The candidate manifest's paths are not sorted and unique", file.path);
    }
    previous = file.path;
    const present = file.content !== null;
    const shapeOk =
      file.change === "deleted"
        ? !present && file.sha256 === null && file.sizeBytes === 0 && file.baseSha256 !== null
        : present &&
          file.sha256 !== null &&
          (file.change === "added" ? file.baseSha256 === null : file.baseSha256 !== null);
    if (!shapeOk) return invalid(`The entry does not match its change, ${file.change}`, file.path);
    let content: Uint8Array | null = null;
    if (file.content !== null) {
      const decoded = Buffer.from(file.content, "base64");
      if (decoded.toString("base64") !== file.content) {
        return invalid("The file's bytes are not canonical base64", file.path);
      }
      if (decoded.length !== file.sizeBytes || sha256Hex(decoded) !== file.sha256) {
        return invalid("The file's bytes do not match its digest or size", file.path);
      }
      if (!isCandidateText(decoded)) {
        return {
          ok: false,
          problems: [{ code: "not_text", path: file.path, detail: "Not UTF-8 text" }],
        };
      }
      content = decoded;
    }
    files.set(file.path, content);
    const entry = (sha256: string, sizeBytes: number): TreeEntryState => ({
      kind: "file",
      sha256,
      sizeBytes,
      executable: false,
    });
    changes.push({
      path: file.path,
      before: file.baseSha256 === null ? null : entry(file.baseSha256, 0),
      after: content === null ? null : entry(file.sha256!, file.sizeBytes),
    });
  }
  const problems = candidateChangeProblems(changes, expect.rules);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, manifest: parsed, files };
}

/**
 * The unified diff of a candidate against its base, file by file, for review.
 * `base(path)` returns the base's bytes of a modified or deleted file.
 */
export function candidateDiff(
  manifest: RepairCandidateManifest,
  base: (path: string) => Uint8Array | null,
): string {
  const decode = (bytes: Uint8Array | null) =>
    bytes === null ? null : new TextDecoder().decode(bytes);
  return manifest.files
    .map((file) => {
      const before = file.change === "added" ? null : decode(base(file.path));
      const after = file.content === null ? null : decode(Buffer.from(file.content, "base64"));
      return unifiedFileDiff(file.path, before, after);
    })
    .join("");
}
