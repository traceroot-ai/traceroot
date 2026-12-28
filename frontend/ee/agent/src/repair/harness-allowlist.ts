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
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "./manifest.js";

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
    sha256: "d036a8fc260f3395dc3060e30231607dc02675752b257f12469639af2f423260",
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

/**
 * The first released CLI and SDK that carry the strict CI gate: `traceroot evals
 * run --gate --baseline <run file>` in the CLI, and the run-file fields it reads
 * (each scorer's policy) in the SDK. Fresh verification runs the healthy cases
 * through that gate, so a candidate is worth making only when the pinned
 * toolchain is at or above both.
 *
 * `null` until those releases exist. Then set it from the first actual
 * releases (never a planned number), re-pin {@link TOOLCHAIN_PINS} and the
 * toolchain lockfile to them, and regenerate the fixture's reviewed baseline
 * with the policy-recording SDK. The CLI release waits on both SDKs (Python
 * and TypeScript), so this waits on the later of them.
 */
export const GATE_CAPABLE_TOOLCHAIN: Readonly<{ cli: string; sdk: string }> | null = null;

function atLeast(version: string | undefined, floor: string): boolean {
  const parse = (v: string) => v.split(".").map((part) => Number(part));
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [a, b] = [parse(version), parse(floor)];
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/**
 * Whether the pinned toolchain has the strict gate, or why not. A pre-release
 * or any non-numeric version is never gate-capable.
 */
export function gateCapability(
  pins: Readonly<Record<string, string>> = TOOLCHAIN_PINS,
  gate: Readonly<{ cli: string; sdk: string }> | null = GATE_CAPABLE_TOOLCHAIN,
): { ok: true } | { ok: false; reason: "gate_unreleased"; detail: string } {
  if (gate === null) {
    return {
      ok: false,
      reason: "gate_unreleased",
      detail:
        "No released TraceRoot CLI and SDK carry the strict CI gate yet; fresh verification waits on them",
    };
  }
  const cli = pins["traceroot-cli"];
  const sdk = pins["@traceroot-ai/traceroot"];
  if (!atLeast(cli, gate.cli) || !atLeast(sdk, gate.sdk)) {
    return {
      ok: false,
      reason: "gate_unreleased",
      detail: `The host toolchain (CLI ${cli}, SDK ${sdk}) is older than the first with the strict gate (CLI ${gate.cli}, SDK ${gate.sdk})`,
    };
  }
  return { ok: true };
}

/**
 * SHA-256 of the toolchain's `package-lock.json`. The image build installs
 * from it with integrity checks; the preflight refuses an installed toolchain
 * whose lockfile has changed since. Changing the lockfile changes this pin.
 */
export const TOOLCHAIN_LOCKFILE_SHA256 =
  "2f2d95d876ffbaebc48a8351cc8de82384e8c56a55ad247495c8abf38a818e49";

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
  const sha256 = sha256Hex(await readFile(path));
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

/** Check the installed toolchain is the pinned lockfile and resolves exactly the pinned versions. */
export async function toolchainPreflight(
  toolchainDir: string,
  expectedLockfileSha256: string = TOOLCHAIN_LOCKFILE_SHA256,
): Promise<ToolchainReceipt> {
  let lockfile: Buffer;
  try {
    lockfile = await readFile(join(toolchainDir, "package-lock.json"));
  } catch {
    throw new ToolchainError(`No toolchain lockfile in ${toolchainDir}`);
  }
  const lockfileSha256 = sha256Hex(lockfile);
  if (lockfileSha256 !== expectedLockfileSha256) {
    throw new ToolchainError(
      `The toolchain lockfile in ${toolchainDir} is not the pinned one (SHA-256 ${lockfileSha256})`,
    );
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
    lockfileSha256,
    versions,
    node: process.versions.node,
  };
}
