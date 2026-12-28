/**
 * Capturing a repair candidate from the attempt's sandbox.
 *
 * The sandbox is untrusted once a controller has run in it, so nothing it
 * reports is taken on its word:
 *   1. the working tree is listed before the controller and after it, by a
 *      script the host uploads and reads back by digest;
 *   2. the changes (pre-edit against post-edit) must pass the change rules
 *      before any file is read;
 *   3. each changed file is read back byte for byte, and must hash to the
 *      digest its listing gave;
 *   4. the tree is listed again, and must not have changed since step 1, so
 *      a process still writing in the sandbox cannot slip bytes in between;
 *   5. the manifest is built from the bytes read, against the base's own
 *      bytes, and parsed back with every rule.
 * Whatever the sandbox does after this never reaches the candidate: the
 * verifier and publication use the retained manifest, never the sandbox.
 */
import {
  buildCandidateManifest,
  candidateChangeProblems,
  candidateDiff,
  candidateManifestBytes,
  isCandidateText,
  parseCandidateManifest,
  REPAIR_CANDIDATE_LIMITS,
  treeChanges,
  type CandidateProblem,
  type CandidateRules,
  type CapturedCandidateFile,
  type RepairCandidateManifest,
  type TreeEntryState,
} from "@traceroot/core/repair-attempts";
import type { RepairExecutor } from "../executors/interface.js";
import { sha256Hex } from "./manifest.js";
import { TREE_LIST_SCRIPT } from "./sandbox-scripts.js";
import { readVerified, SANDBOX_SCRATCH, writeVerified } from "./verified-transfer.js";

/** Most entries a working-tree listing may hold (dependency folders are skipped). */
const MAX_LISTED_ENTRIES = 200_000;
/** Most bytes of the listing file itself. */
const MAX_LISTING_BYTES = 64 * 1024 * 1024;

export class CaptureError extends Error {
  constructor(
    readonly reason: "candidate_unstable" | "capture_failed",
    message: string,
  ) {
    super(message);
    this.name = "CaptureError";
  }
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Parse a listing strictly; anything unexpected fails the capture. */
export function parseWorkTreeListing(bytes: Buffer): Map<string, TreeEntryState> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new CaptureError("capture_failed", "The working-tree listing is not JSON");
  }
  const entries = (value as { entries?: unknown })?.entries;
  if (!Array.isArray(entries)) {
    throw new CaptureError("capture_failed", "The working-tree listing has no entries");
  }
  const listing = new Map<string, TreeEntryState>();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 5 || typeof entry[0] !== "string") {
      throw new CaptureError("capture_failed", "The working-tree listing has a malformed entry");
    }
    const [path, kind, digest, size, executable] = entry as [
      string,
      unknown,
      unknown,
      unknown,
      unknown,
    ];
    if (listing.has(path)) {
      throw new CaptureError("capture_failed", `The working-tree listing names ${path} twice`);
    }
    if (kind === "file") {
      if (
        typeof digest !== "string" ||
        !HEX64.test(digest) ||
        !Number.isSafeInteger(size) ||
        (size as number) < 0 ||
        (executable !== 0 && executable !== 1)
      ) {
        throw new CaptureError(
          "capture_failed",
          `The working-tree listing's entry ${path} is malformed`,
        );
      }
      listing.set(path, {
        kind: "file",
        sha256: digest,
        sizeBytes: size as number,
        executable: executable === 1,
      });
    } else if (kind === "symlink" && typeof digest === "string") {
      listing.set(path, { kind: "symlink", target: digest });
    } else if (kind === "other") {
      listing.set(path, { kind: "other" });
    } else {
      throw new CaptureError(
        "capture_failed",
        `The working-tree listing's entry ${path} is malformed`,
      );
    }
  }
  return listing;
}

/** List the working tree in the sandbox, read back by digest. */
export async function listWorkTree(
  executor: RepairExecutor,
  workdir: string,
  scratchDir = SANDBOX_SCRATCH,
): Promise<Map<string, TreeEntryState>> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const script = `${scratchDir}/tree-list.cjs`;
  const out = `${scratchDir}/tree-list-${id}.json`;
  try {
    await writeVerified(executor, script, Buffer.from(TREE_LIST_SCRIPT, "utf8"));
    const run = await executor.exec('node "$TR_SCRIPT" "$TR_ROOT" "$TR_OUT" "$TR_MAX"', {
      env: {
        TR_SCRIPT: script,
        TR_ROOT: workdir,
        TR_OUT: out,
        TR_MAX: String(MAX_LISTED_ENTRIES),
      },
      timeout: 300,
    });
    if (run.code !== 0) throw new Error(`the listing script exited with ${run.code}`);
    return parseWorkTreeListing(await readVerified(executor, out, MAX_LISTING_BYTES));
  } catch (error) {
    if (error instanceof CaptureError) throw error;
    throw new CaptureError(
      "capture_failed",
      `Could not list the working tree: ${(error as Error).message}`,
    );
  }
}

/** The base as the capture needs it: its regular files under the source roots. */
export interface CaptureBase {
  baseSha: string;
  /** The base's bytes of a regular file under a source root, or undefined. */
  file(path: string): Buffer | undefined;
}

export type CaptureResult =
  | {
      status: "captured";
      manifest: RepairCandidateManifest;
      manifestBytes: Uint8Array;
      diff: string;
    }
  | { status: "rejected"; problems: CandidateProblem[] };

/**
 * Capture the candidate: the changes between the pre-edit listing and now,
 * checked, read back by digest, re-listed, and built into a manifest.
 */
export async function captureCandidate(params: {
  executor: RepairExecutor;
  workdir: string;
  before: ReadonlyMap<string, TreeEntryState>;
  rules: CandidateRules;
  base: CaptureBase;
  inputSha256: string;
  scratchDir?: string;
}): Promise<CaptureResult> {
  const { executor, workdir, rules, base } = params;
  const after = await listWorkTree(executor, workdir, params.scratchDir);
  const changes = treeChanges(params.before, after);
  const problems = candidateChangeProblems(changes, rules);
  // A file an install step made, not the base, is not the candidate's to change.
  for (const change of changes) {
    if (change.before && !base.file(change.path) && problems.every((p) => p.path !== change.path)) {
      problems.push({
        code: "not_regular_file",
        path: change.path,
        detail:
          "Not a file of the base commit (made while installing), so a candidate cannot change it",
      });
    }
  }
  if (problems.length > 0) return { status: "rejected", problems };

  const files: CapturedCandidateFile[] = [];
  for (const change of changes) {
    const baseBytes = base.file(change.path) ?? null;
    let candidate: Buffer | null = null;
    if (change.after?.kind === "file") {
      try {
        candidate = await readVerified(
          executor,
          `${workdir}/${change.path}`,
          REPAIR_CANDIDATE_LIMITS.maxFileBytes,
        );
      } catch (error) {
        throw new CaptureError(
          "candidate_unstable",
          `${change.path} could not be read back as listed: ${(error as Error).message}`,
        );
      }
      if (sha256Hex(candidate) !== change.after.sha256) {
        throw new CaptureError(
          "candidate_unstable",
          `${change.path} changed between its listing and its read`,
        );
      }
    }
    for (const [side, bytes] of [
      ["base", baseBytes],
      ["candidate", candidate],
    ] as const) {
      if (bytes && !isCandidateText(bytes)) {
        problems.push({
          code: "not_text",
          path: change.path,
          detail: `The ${side}'s bytes are not UTF-8 text`,
        });
      }
    }
    files.push({ path: change.path, base: baseBytes, candidate });
  }
  if (problems.length > 0) return { status: "rejected", problems };

  const again = await listWorkTree(executor, workdir, params.scratchDir);
  if (treeChanges(after, again).length > 0) {
    throw new CaptureError(
      "candidate_unstable",
      "The working tree kept changing while the candidate was captured",
    );
  }

  // Only differences from the base count: a file put back to the base's bytes is no change.
  const relevant = files.filter(
    (f) =>
      (f.base !== null || f.candidate !== null) &&
      !(f.base && f.candidate && Buffer.from(f.base).equals(Buffer.from(f.candidate))),
  );
  if (relevant.length === 0) {
    return {
      status: "rejected",
      problems: [
        { code: "empty", path: null, detail: "The candidate leaves every file as the base has it" },
      ],
    };
  }
  const manifest = buildCandidateManifest({
    baseSha: base.baseSha,
    inputSha256: params.inputSha256,
    sourceRoots: rules.sourceRoots,
    files: relevant,
  });
  const manifestBytes = candidateManifestBytes(manifest);
  const parsed = parseCandidateManifest(manifestBytes, {
    baseSha: base.baseSha,
    inputSha256: params.inputSha256,
    rules,
  });
  if (!parsed.ok) return { status: "rejected", problems: parsed.problems };
  const diff = candidateDiff(manifest, (path) => base.file(path) ?? null);
  return { status: "captured", manifest, manifestBytes, diff };
}
