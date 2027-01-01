/**
 * The TraceRoot repair harness versions this agent accepts, and the pinned
 * host toolchain that runs them.
 *
 * Each harness version is immutable: its SHA-256 is taken over the file's
 * committed (git blob) bytes, so a repository's `.gitattributes` cannot change
 * it, and a customer's committed copy is checked against the same digest. A
 * new harness is a new version, file and digest; the old entry stays until no
 * recipe uses it.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface HarnessVersion {
  version: string;
  /** Path inside the toolchain directory. */
  file: string;
  sha256: string;
}

export const HARNESS_ALLOWLIST: Readonly<Record<string, HarnessVersion>> = {
  "1": {
    version: "1",
    file: "harness/repair-harness-v1.eval.ts",
    sha256: "4e7ae504ade063ad40973987ba25fb023407b8deeac5f237419b1d3575acaea2",
  },
};

export const CURRENT_HARNESS_VERSION = "1";

/** Where the host runner looks for the installed toolchain unless it is given another folder. */
export const DEFAULT_TOOLCHAIN_DIR = "/app/repair-toolchain";

/** Exact versions the toolchain's lockfile must resolve; changing one is a recipe-version change. */
export const TOOLCHAIN_PINS: Readonly<Record<string, string>> = {
  "traceroot-cli": "0.10.0",
  "@traceroot-ai/traceroot": "0.8.3",
  tsx: "4.21.0",
};

/** The CLI entry inside the toolchain, run with `node`, never through a shell or PATH lookup. */
export const TOOLCHAIN_CLI = "node_modules/traceroot-cli/bin/traceroot.mjs";
/** The host-owned tsconfig the harness is compiled with (`TSX_TSCONFIG_PATH`). */
export const TOOLCHAIN_TSCONFIG = "tsconfig.harness.json";

export class ToolchainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolchainError";
  }
}

/** The harness version a git-blob SHA-256 belongs to, or null. */
export function harnessVersionForDigest(sha256: string): string | null {
  return Object.values(HARNESS_ALLOWLIST).find((h) => h.sha256 === sha256)?.version ?? null;
}

/** Read the toolchain's harness copy and check it is the allowlisted version, byte for byte. */
export async function verifyHarnessFile(
  toolchainDir: string,
  version: string = CURRENT_HARNESS_VERSION,
): Promise<{ path: string; sha256: string; version: string }> {
  const entry = HARNESS_ALLOWLIST[version];
  if (!entry) throw new ToolchainError(`Harness version ${version} is not allowlisted`);
  const path = join(toolchainDir, entry.file);
  const sha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  if (sha256 !== entry.sha256) {
    throw new ToolchainError(`${path} is not harness version ${version} (SHA-256 ${sha256})`);
  }
  return { path, sha256, version };
}

export interface ToolchainReceipt {
  lockfileSha256: string;
  versions: Record<string, string>;
  /** The host Node that runs the toolchain; recorded, never compared with CI. */
  node: string;
}

/** Check the installed toolchain resolves exactly the pinned versions; record its lockfile digest. */
export async function toolchainPreflight(toolchainDir: string): Promise<ToolchainReceipt> {
  let lockfile: Buffer;
  try {
    lockfile = await readFile(join(toolchainDir, "package-lock.json"));
  } catch {
    throw new ToolchainError(`No toolchain lockfile in ${toolchainDir}`);
  }
  const versions: Record<string, string> = {};
  for (const [name, pinned] of Object.entries(TOOLCHAIN_PINS)) {
    let installed: unknown;
    try {
      installed = JSON.parse(
        await readFile(join(toolchainDir, "node_modules", name, "package.json"), "utf8"),
      ).version;
    } catch {
      throw new ToolchainError(`${name} is not installed in ${toolchainDir}`);
    }
    if (installed !== pinned) {
      throw new ToolchainError(`${name} ${String(installed)} is installed; ${pinned} is pinned`);
    }
    versions[name] = pinned;
  }
  return {
    lockfileSha256: createHash("sha256").update(lockfile).digest("hex"),
    versions,
    node: process.versions.node,
  };
}
