/**
 * Dependency installation for a repair sandbox: `npm ci` from the base
 * lockfile, before any model tool exists, exactly as the repository's CI job
 * runs it (same npm major, flags and lifecycle-script policy).
 *
 * The same primitive serves the fresh verifier later: it materialises base plus
 * candidate, runs this install, and compares the receipt with the
 * reproduction's using {@link compareInstallReceipts}. Compared: the lockfile
 * digest, Node, npm, architecture, the `npm ci` arguments and a per-package
 * digest of registry-sourced files. Recorded as notes only: files install
 * scripts added, workspace link targets, and packages hashed without a cached
 * tarball.
 *
 * The receipt is read back before any install script runs. The sandbox runs as
 * root, so a script could replace `node` or rewrite the digest's output. With the
 * recipe's scripts policy `run`, the install is therefore `npm ci --ignore-scripts`
 * first, then the digest, then the CI job's own `npm ci`, which re-installs from
 * the same lockfile and warm cache and runs every script in npm's order.
 */
import type { RepairExecutor } from "../executors/interface.js";
import { describeJson, RepairBlocked } from "./blocked.js";
import { sha256Hex } from "./manifest.js";
import { ALLOWED_NPM_CI_FLAGS, npmCiArgs, type RepairInstallRecipe } from "./recipe.js";
import { INSTALL_DIGEST_SCRIPT } from "./sandbox-scripts.js";
import type { SourceTree } from "./source.js";
import { readVerified, SANDBOX_SCRATCH, writeVerified } from "./verified-transfer.js";

export const NPM_REGISTRY = "https://registry.npmjs.org/";
/** Lockfiles of other package managers. Any of them, anywhere in the tree, blocks the attempt. */
export const OTHER_LOCKFILES: readonly string[] = [
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "npm-shrinkwrap.json",
];

/** The first path in `paths` that is another package manager's lockfile, at any depth. */
export function otherLockfile(paths: Iterable<string>): string | undefined {
  for (const path of paths) {
    if (OTHER_LOCKFILES.includes(path.split("/").pop() ?? "")) return path;
  }
  return undefined;
}

export type InstallBlockedReason =
  | "lockfile_unsupported"
  | "private_dependency"
  | "npm_mismatch"
  | "install_failed"
  | "digest_failed";

export class InstallBlockedError extends RepairBlocked<InstallBlockedReason> {}

/** What the host checked in the base before any install. */
export interface InstallPolicy {
  lockfileSha256: string;
  /** Lockfile keys of packages resolved from the public registry. */
  registryPackages: string[];
}

export interface LockPackage {
  resolved?: unknown;
  integrity?: unknown;
  link?: unknown;
  inBundle?: unknown;
  version?: unknown;
}

export interface NpmLockfile {
  lockfileVersion: 2 | 3;
  packages: Record<string, LockPackage>;
}

/** Parse a package-lock.json: JSON, version 2 or 3, with a `packages` object. */
export function parseNpmLockfile(bytes: Buffer): NpmLockfile {
  let lock: { lockfileVersion?: unknown; packages?: unknown };
  try {
    lock = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new InstallBlockedError("lockfile_unsupported", "package-lock.json is not valid JSON");
  }
  if (
    typeof lock !== "object" ||
    lock === null ||
    (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) ||
    typeof lock.packages !== "object" ||
    lock.packages === null ||
    Array.isArray(lock.packages)
  ) {
    throw new InstallBlockedError(
      "lockfile_unsupported",
      `package-lock.json version ${describeJson(lock?.lockfileVersion)} is not supported (2 or 3 is)`,
    );
  }
  return {
    lockfileVersion: lock.lockfileVersion,
    packages: lock.packages as Record<string, LockPackage>,
  };
}

/**
 * The lockfile keys of the packages `npm ci` takes from the public registry.
 * Throws when a package resolves from anywhere else, has no integrity hash or
 * isn't an object.
 * Exported so the start check applies the same rule.
 */
export function registryPackages(lock: NpmLockfile): string[] {
  const keys: string[] = [];
  for (const [key, meta] of Object.entries(lock.packages)) {
    if (typeof meta !== "object" || meta === null) {
      throw new InstallBlockedError(
        "lockfile_unsupported",
        `package-lock.json has no valid entry for ${JSON.stringify(key)}`,
      );
    }
    if (key === "" || meta.link === true) continue;
    if (!/(^|\/)node_modules\//.test(key)) continue; // a workspace member's own folder
    if (meta.inBundle === true && meta.resolved === undefined) continue; // shipped inside its parent
    if (typeof meta.resolved !== "string" || !meta.resolved.startsWith(NPM_REGISTRY)) {
      throw new InstallBlockedError(
        "private_dependency",
        `${key} resolves from ${typeof meta.resolved === "string" ? redactUrl(meta.resolved) : "no registry"}, not ${NPM_REGISTRY}`,
      );
    }
    if (typeof meta.integrity !== "string" || meta.integrity === "") {
      throw new InstallBlockedError(
        "private_dependency",
        `${key} has no integrity hash in package-lock.json`,
      );
    }
    keys.push(key);
  }
  return keys;
}

/**
 * Refuse anything but one npm lockfile resolving only from the public
 * registry, and any `.npmrc` that names a registry or a credential. Runs on
 * the host over the base tree, before a sandbox exists.
 */
export function checkInstallPolicy(tree: SourceTree): InstallPolicy {
  const other = otherLockfile(tree.entries.map((e) => e.path));
  if (other) {
    throw new InstallBlockedError(
      "lockfile_unsupported",
      `${other} is not supported; only npm's package-lock.json is`,
    );
  }
  const lockBytes = tree.file("package-lock.json");
  if (
    !lockBytes ||
    !tree.entries.some((e) => e.path === "package-lock.json" && e.type === "file")
  ) {
    throw new InstallBlockedError(
      "lockfile_unsupported",
      "The base has no package-lock.json at its root",
    );
  }
  const packages = registryPackages(parseNpmLockfile(lockBytes));

  for (const entry of tree.entries) {
    if (entry.path.split("/").pop() !== ".npmrc") continue;
    // npm follows a link, and what it points to is not checked here.
    const problem =
      entry.type === "file"
        ? npmrcProblem(entry.data?.toString("utf8") ?? "")
        : "it is not a regular file";
    if (problem) throw new InstallBlockedError("private_dependency", `${entry.path}: ${problem}`);
  }
  return { lockfileSha256: sha256Hex(lockBytes), registryPackages: packages };
}

/**
 * Settings that point npm at another registry, proxy, certificate or config
 * file, or give it a credential. Matched after the key is read the way npm's
 * config loader reads it (quotes removed, `[]` dropped) and lower-cased.
 */
const NPMRC_FORBIDDEN = new Set([
  "registry",
  "_auth",
  "_authtoken",
  "_password",
  "username",
  "email",
  "always-auth",
  "certfile",
  "keyfile",
  "cafile",
  "ca",
  "cert",
  "key",
  "https-proxy",
  "proxy",
  "globalconfig",
  "userconfig",
  "strict-ssl",
  "replace-registry-host",
]);

/**
 * Why a `.npmrc` is refused, or null. Each line is read the way npm's `ini`
 * parser reads it: the key is everything before the first `=`, a quoted key or
 * value is unquoted, and an unquoted one ends at the first unescaped `;` or
 * `#`. Exported so the start check applies the same rule.
 */
export function npmrcProblem(text: string): string | null {
  for (const line of text.split(/[\r\n]+/)) {
    if (/^\s*([;#]|$)/.test(line)) continue;
    if (/^\s*\[/.test(line)) return "sections are not supported";
    const eq = line.indexOf("=");
    const rawKey = iniUnquote(eq === -1 ? line : line.slice(0, eq));
    const value = eq === -1 ? "" : iniUnquote(line.slice(eq + 1));
    const key = (rawKey.endsWith("[]") ? rawKey.slice(0, -2) : rawKey).toLowerCase();
    if (key.includes("${") || value.includes("${")) {
      return `"${rawKey}" reads an environment variable, which the sandbox does not provide`;
    }
    if (key.startsWith("//")) {
      return "a per-registry setting (credential or scope) is not supported";
    }
    const name = key.slice(key.lastIndexOf(":") + 1);
    if (!NPMRC_FORBIDDEN.has(name)) continue;
    if (key === "registry" && value.replace(/\/?$/, "/") === NPM_REGISTRY) continue;
    if (key === "strict-ssl" && value === "true") continue;
    return `"${rawKey}" is not supported: only the public registry, without credentials, proxies or other config files, is`;
  }
  return null;
}

/** One side of an `ini` line, as npm's config loader reads it. */
function iniUnquote(text: string): string {
  const value = text.trim();
  const quoted =
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")));
  if (quoted) {
    const inner = value.startsWith("'") ? value.slice(1, -1) : value;
    try {
      const parsed: unknown = JSON.parse(inner);
      return typeof parsed === "string" ? parsed : String(parsed);
    } catch {
      return inner;
    }
  }
  let out = "";
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      out += "\\;#".includes(ch) ? ch : `\\${ch}`;
      escaped = false;
    } else if (ch === ";" || ch === "#") {
      break;
    } else if (ch === "\\") {
      escaped = true;
    } else {
      out += ch;
    }
  }
  return (escaped ? `${out}\\` : out).trim();
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return url.split(/[?#]/)[0].slice(0, 80);
  }
}

export interface InstallReceipt {
  lockfileSha256: string;
  node: string;
  npm: string;
  arch: string;
  args: string[];
  lifecycleScripts: "run" | "ignore";
  /** The digest was read back before any install script ran (always, since this was added). */
  digestBeforeScripts: true;
  /** Lockfile key → SHA-256 of its registry-sourced files as installed (or "absent"). */
  packages: Record<string, string>;
  /** Recorded, never compared. */
  notes: {
    extraFiles: Record<string, number>;
    workspaceLinks: Record<string, string | null>;
    uncached: string[];
    logTail: string;
  };
}

export interface InstallOptions {
  /** The extracted source root in the sandbox. */
  workdir: string;
  install: RepairInstallRecipe;
  policy: InstallPolicy;
  /** The sandbox's tool versions, as {@link sandboxToolVersions} read them. */
  versions: SandboxToolVersions;
  /** Bound for `npm ci` itself, in seconds. */
  timeoutSec?: number;
  scratchDir?: string;
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

export interface SandboxToolVersions {
  node: string;
  npm: string;
  arch: string;
}

/** The sandbox's Node and npm versions and CPU architecture, strictly parsed. */
export async function sandboxToolVersions(executor: RepairExecutor): Promise<SandboxToolVersions> {
  const result = await executor.exec(
    "node --version 2>/dev/null && npm --version 2>/dev/null && node -p process.arch 2>/dev/null",
    { timeout: 60 },
  );
  const lines = result.stdout.trim().split("\n");
  if (
    result.code !== 0 ||
    lines.length !== 3 ||
    !VERSION.test(lines[0]) ||
    !VERSION.test(lines[1])
  ) {
    throw new InstallBlockedError(
      "npm_mismatch",
      "Node or npm is missing or unreadable in the sandbox image",
    );
  }
  if (!/^[a-z0-9_]+$/.test(lines[2])) {
    throw new InstallBlockedError("npm_mismatch", "The sandbox architecture is unreadable");
  }
  return { node: lines[0].replace(/^v/, ""), npm: lines[1], arch: lines[2] };
}

/**
 * Run `npm ci` in the sandbox with the recipe's arguments and record the
 * receipt. Nothing from the host's environment reaches npm: its cache, home
 * and user config are fixed sandbox paths.
 */
export async function installDependencies(
  executor: RepairExecutor,
  options: InstallOptions,
): Promise<InstallReceipt> {
  const scratch = options.scratchDir ?? SANDBOX_SCRATCH;
  const args = npmCiArgs(options.install);
  for (const arg of args.slice(1)) {
    if (arg !== "--ignore-scripts" && !ALLOWED_NPM_CI_FLAGS.includes(arg)) {
      throw new InstallBlockedError("install_failed", `npm ci flag ${arg} is not supported`);
    }
  }
  const { versions } = options;
  if (Number(versions.npm.split(".")[0]) !== options.install.npmMajor) {
    throw new InstallBlockedError(
      "npm_mismatch",
      `The sandbox has npm ${versions.npm}; the recipe's CI job uses npm ${options.install.npmMajor}`,
    );
  }

  const lockfile = await readVerified(
    executor,
    `${options.workdir}/package-lock.json`,
    64 * 1024 * 1024,
  ).catch((error: unknown) => {
    throw new InstallBlockedError("lockfile_unsupported", (error as Error).message);
  });
  if (sha256Hex(lockfile) !== options.policy.lockfileSha256) {
    throw new InstallBlockedError(
      "lockfile_unsupported",
      "package-lock.json in the sandbox is not the base's",
    );
  }

  const cache = `${scratch}/npm-cache`;
  // npm's environment layer outranks the project's .npmrc, so the registry, TLS
  // check and user config hold even for a setting the policy did not recognise.
  // It does not for `globalconfig`, which npm lets a project set: only the policy
  // refuses that. Neither config file here exists (npm refuses one file as both).
  const env = {
    TR_WORKDIR: options.workdir,
    TR_LOG: `${scratch}/npm-ci.log`,
    HOME: `${scratch}/home`,
    npm_config_cache: cache,
    npm_config_userconfig: `${scratch}/home/.npmrc-none`,
    npm_config_globalconfig: `${scratch}/home/.npmrc-global-none`,
    npm_config_registry: NPM_REGISTRY,
    npm_config_strict_ssl: "true",
    npm_config_update_notifier: "false",
    CI: "true",
  };
  const readLog = (command: string) =>
    executor
      .exec(command, { env, timeout: 30 })
      .then((r) => r.stdout)
      .catch(() => "");
  /** One `npm ci`; blocks with npm's own error when it fails. Returns the log's tail. */
  const runNpmCi = async (npmArgs: readonly string[]): Promise<string> => {
    const install = await executor.exec(
      `mkdir -p "$HOME" && cd "$TR_WORKDIR" && npm ${npmArgs.join(" ")} > "$TR_LOG" 2>&1`,
      { env, timeout: options.timeoutSec ?? 900 },
    );
    const tail = await readLog('tail -c 4000 "$TR_LOG" 2>/dev/null');
    if (install.code !== 0) {
      // npm names the cause first; its usage text can follow for thousands of characters.
      const cause = await readLog(`sed -n '/^npm error/,$p' "$TR_LOG" 2>/dev/null | head -c 1500`);
      throw new InstallBlockedError(
        "install_failed",
        `npm ci exited with ${install.code}: ${cause || tail.slice(-1500)}`,
      );
    }
    return tail;
  };
  // No install script runs before the digest is back on the host.
  const scriptsRun = options.install.lifecycleScripts === "run";
  const withoutScripts = scriptsRun ? ["ci", "--ignore-scripts", ...args.slice(1)] : args;
  let logTail = await runNpmCi(withoutScripts);

  const scriptPath = `${scratch}/install-digest.cjs`;
  const outPath = `${scratch}/install-digest.json`;
  let digest: {
    packages: Record<string, string>;
    extraFiles: Record<string, number>;
    workspaceLinks: Record<string, string | null>;
    uncached: string[];
  };
  try {
    await writeVerified(executor, scriptPath, Buffer.from(INSTALL_DIGEST_SCRIPT, "utf8"));
    const run = await executor.exec('node "$TR_SCRIPT" "$TR_WORKDIR" "$TR_CACHE" "$TR_OUT"', {
      env: { TR_SCRIPT: scriptPath, TR_WORKDIR: options.workdir, TR_CACHE: cache, TR_OUT: outPath },
      timeout: 600,
    });
    if (run.code !== 0) throw new Error(`digest script exited with ${run.code}`);
    digest = JSON.parse((await readVerified(executor, outPath, 64 * 1024 * 1024)).toString("utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InstallBlockedError(
      "digest_failed",
      `Could not digest the installed packages: ${message}`,
    );
  }
  for (const key of options.policy.registryPackages) {
    if (typeof digest.packages[key] !== "string") {
      throw new InstallBlockedError("digest_failed", `${key} has no installed digest`);
    }
  }
  // The CI job's own command, scripts and all; what it adds is a note, never compared.
  if (scriptsRun) logTail = await runNpmCi(args);

  return {
    lockfileSha256: options.policy.lockfileSha256,
    ...versions,
    args,
    lifecycleScripts: options.install.lifecycleScripts,
    digestBeforeScripts: true,
    packages: digest.packages,
    notes: {
      extraFiles: digest.extraFiles,
      workspaceLinks: digest.workspaceLinks,
      uncached: digest.uncached,
      logTail,
    },
  };
}

/**
 * Compare two install receipts on what must match; notes are ignored. An
 * empty list means the installs are equivalent.
 */
export function compareInstallReceipts(a: InstallReceipt, b: InstallReceipt): string[] {
  const differences: string[] = [];
  for (const field of [
    "lockfileSha256",
    "node",
    "npm",
    "arch",
    "lifecycleScripts",
    "digestBeforeScripts",
  ] as const) {
    if (a[field] !== b[field]) differences.push(`${field}: ${a[field]} != ${b[field]}`);
  }
  if (a.args.join(" ") !== b.args.join(" "))
    differences.push(`args: ${a.args.join(" ")} != ${b.args.join(" ")}`);
  const keys = new Set([...Object.keys(a.packages), ...Object.keys(b.packages)]);
  for (const key of [...keys].sort()) {
    if (a.packages[key] !== b.packages[key]) differences.push(`package ${key} differs`);
  }
  return differences;
}
