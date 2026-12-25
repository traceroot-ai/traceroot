/**
 * Byte transfer into and out of a repair sandbox, checked on the other side.
 *
 * Every write is followed by a size and SHA-256 computed inside the sandbox,
 * and every read is preceded by one, so a lossy provider path (text decoding,
 * truncation, a merged or capped output stream) shows up as a mismatch rather
 * than as wrong data. Reads are bounded before anything is fetched.
 */
import { randomUUID } from "node:crypto";
import type { RepairExecutor } from "../executors/interface.js";
import { sha256Hex } from "./manifest.js";
import { TREE_MANIFEST_SCRIPT } from "./sandbox-scripts.js";
import { packTarParts, type PackEntry } from "./tar.js";

/** The tree goes up in parts of about this size, so the host holds one part besides the tree. */
const UPLOAD_PART_BYTES = 16 * 1024 * 1024;

/** Where the host keeps its own working files inside a repair sandbox, outside the source tree. */
export const SANDBOX_SCRATCH = "/tmp/traceroot-repair";

export class TransferError extends Error {
  constructor(
    message: string,
    readonly reason: "missing" | "too_large" | "mismatch" | "failed",
  ) {
    super(message);
    this.name = "TransferError";
  }
}

export interface SandboxFileStat {
  size: number;
  sha256: string;
}

const STAT_OUTPUT = /^(\d+)\n([0-9a-f]{64})\n?$/;

/**
 * Size and SHA-256 of a regular file in the sandbox, or null when the path is
 * missing, not a regular file, or a symlink. Errors are discarded inside the
 * sandbox so only the two expected lines can come back; anything else fails.
 */
export async function statInSandbox(
  executor: RepairExecutor,
  path: string,
): Promise<SandboxFileStat | null> {
  const result = await executor.exec(
    'if [ -L "$TR_PATH" ] || [ ! -f "$TR_PATH" ]; then exit 3; fi; ' +
      'wc -c < "$TR_PATH" 2>/dev/null && sha256sum < "$TR_PATH" 2>/dev/null | cut -c1-64',
    { env: { TR_PATH: path }, timeout: 60 },
  );
  if (result.code === 3) return null;
  const match = result.code === 0 ? STAT_OUTPUT.exec(result.stdout.replace(/^ +/, "")) : null;
  if (!match) {
    throw new TransferError(
      `Could not stat ${path} in the sandbox (exit ${result.code})`,
      "failed",
    );
  }
  return { size: Number(match[1]), sha256: match[2] };
}

/** Run a fixed command with `env`; throw with its output when it fails. */
async function mustExec(
  executor: RepairExecutor,
  command: string,
  env: Record<string, string>,
  what: string,
  timeout = 120,
): Promise<void> {
  const result = await executor.exec(command, { env, timeout });
  if (result.code !== 0) {
    throw new TransferError(
      `${what} failed (exit ${result.code}): ${(result.stderr || result.stdout).slice(0, 500)}`,
      "failed",
    );
  }
}

/** Write `data` to `path`, creating its folder, and check it arrived byte for byte. */
export async function writeVerified(
  executor: RepairExecutor,
  path: string,
  data: Buffer,
): Promise<SandboxFileStat> {
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : ".";
  await mustExec(executor, 'mkdir -p -- "$TR_DIR"', { TR_DIR: folder }, `Creating ${folder}`);
  try {
    await executor.writeBytes(path, data);
  } catch (error) {
    throw new TransferError(`Write to ${path} failed: ${(error as Error).message}`, "failed");
  }
  const stat = await statInSandbox(executor, path);
  const expected = { size: data.length, sha256: sha256Hex(data) };
  if (!stat) throw new TransferError(`${path} is missing after the write`, "missing");
  if (stat.size !== expected.size || stat.sha256 !== expected.sha256) {
    throw new TransferError(
      `${path} arrived as ${stat.size} bytes (${stat.sha256}), expected ${expected.size} (${expected.sha256})`,
      "mismatch",
    );
  }
  return stat;
}

/**
 * Read `path` byte for byte. The size is checked in the sandbox before the
 * read, so an oversized file is refused without fetching it, and the bytes
 * that come back must match the in-sandbox SHA-256 exactly.
 */
export async function readVerified(
  executor: RepairExecutor,
  path: string,
  maxBytes: number,
): Promise<Buffer> {
  const stat = await statInSandbox(executor, path);
  if (!stat) throw new TransferError(`${path} is missing or not a regular file`, "missing");
  if (stat.size > maxBytes) {
    throw new TransferError(
      `${path} is ${stat.size} bytes, over the ${maxBytes}-byte limit`,
      "too_large",
    );
  }
  let data: Buffer;
  try {
    data = await executor.readBytes(path, stat.size);
  } catch (error) {
    throw new TransferError(`Read of ${path} failed: ${(error as Error).message}`, "failed");
  }
  if (data.length !== stat.size || sha256Hex(data) !== stat.sha256) {
    throw new TransferError(
      `${path} read back as ${data.length} bytes that do not match the sandbox's SHA-256`,
      "mismatch",
    );
  }
  return data;
}

/**
 * Upload a tree as tar archives, each checked to have arrived intact and
 * extracted into `destDir`, then check the extracted tree's manifest digest
 * equals `expectedManifest`.
 */
export async function uploadTreeVerified(
  executor: RepairExecutor,
  entries: readonly PackEntry[],
  destDir: string,
  expectedManifest: { sha256: string; count: number },
  scratchDir = SANDBOX_SCRATCH,
): Promise<void> {
  const id = randomUUID();
  const tarPath = `${scratchDir}/${id}.tar`;
  const scriptPath = `${scratchDir}/tree-manifest.cjs`;
  const outPath = `${scratchDir}/${id}.manifest.json`;
  for (const part of packTarParts(entries, UPLOAD_PART_BYTES)) {
    await writeVerified(executor, tarPath, part);
    await mustExec(
      executor,
      'mkdir -p -- "$TR_DEST" && tar -xf "$TR_TAR" -C "$TR_DEST" --no-same-owner && rm -f -- "$TR_TAR"',
      { TR_DEST: destDir, TR_TAR: tarPath },
      "Extracting the source tree",
      300,
    );
  }
  await writeVerified(executor, scriptPath, Buffer.from(TREE_MANIFEST_SCRIPT, "utf8"));
  await mustExec(
    executor,
    'node "$TR_SCRIPT" "$TR_DEST" "$TR_OUT"',
    { TR_SCRIPT: scriptPath, TR_DEST: destDir, TR_OUT: outPath },
    "Computing the source tree manifest",
    300,
  );
  const reported = JSON.parse((await readVerified(executor, outPath, 4096)).toString("utf8")) as {
    sha256?: unknown;
    count?: unknown;
  };
  if (reported.sha256 !== expectedManifest.sha256 || reported.count !== expectedManifest.count) {
    throw new TransferError(
      `Extracted tree (${String(reported.count)} entries, ${String(reported.sha256)}) does not match ` +
        `the uploaded tree (${expectedManifest.count} entries, ${expectedManifest.sha256})`,
      "mismatch",
    );
  }
}
