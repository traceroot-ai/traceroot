/**
 * The repair attempt runtime: one sandbox, owned by one attempt, prepared from
 * the attempt's pins and destroyed when the attempt's controller is done.
 *
 * Only the host controller (the agent service) calls this. It never goes
 * through the chat session registry, never receives session tools or
 * executors, and never puts a credential in the sandbox: the GitHub token is
 * used on the host to fetch the base, and the harness runs on the host.
 *
 * Preparation order, each step blocking the attempt when it fails:
 *   1. the request matches the attempt's pinned project, repository and base;
 *   2. the configured provider supports the repair profile (Docker or Daytona);
 *   3. the host toolchain and harness are the pinned, allowlisted ones;
 *   4. the host fetches the base and builds the sandbox tree;
 *   5. the base's lockfile and registries are allowed;
 *   6. the sandbox starts from the pinned image;
 *   7. preflight: exact Node, npm major and required shell tools;
 *   8. the tree is uploaded and checked;
 *   9. `npm ci` runs from the base lockfile.
 * Anything that fails after the sandbox exists destroys it before returning.
 */
import type { RepairExecutor } from "../executors/interface.js";
import { createExecutor, sandboxProvider, type RepairExecutorOptions } from "../executors/index.js";
import {
  REPAIR_NODE_IMAGE,
  REPAIR_NODE_VERSION,
  RepairUnsupportedError,
  type RepairSandboxKind,
  type RepairSandboxProfile,
} from "../executors/repair-profile.js";
import { runAdapterCase, type BridgeAnswer } from "./bridge.js";
import {
  DEFAULT_TOOLCHAIN_DIR,
  toolchainPreflight,
  ToolchainError,
  verifyHarnessFile,
  type ToolchainReceipt,
} from "./harness-allowlist.js";
import { runHarnessOnHost, type HostHarnessRun } from "./host-runner.js";
import {
  checkInstallPolicy,
  installDependencies,
  InstallBlockedError,
  sandboxToolVersions,
  type InstallBlockedReason,
  type InstallReceipt,
} from "./install.js";
import {
  acquireBaseSource,
  SourceBlockedError,
  type RepositoryRef,
  type SourceBlockedReason,
  type SourceDeps,
  type SourceLimits,
  type SourceTree,
} from "./source.js";
import { packTar } from "./tar.js";
import { SANDBOX_SCRATCH, uploadTreeVerified } from "./verified-transfer.js";

/** The npm major bundled with {@link REPAIR_NODE_IMAGE}'s Node. */
export const REPAIR_NPM_MAJOR = 11;

export interface RepairRuntimeRequest {
  projectId: string;
  attemptId: string;
  kind: RepairSandboxKind;
  repository: RepositoryRef;
  baseSha: string;
  /** What the attempt pinned at start. The request must name exactly this. */
  pinned: { projectId: string; repository: RepositoryRef; baseSha: string };
  /** The attempt controller's deadline for this runtime, from now. */
  deadlineMs: number;
}

export interface RepairRuntimeDeps {
  source: SourceDeps;
  /** Deployment environment: SANDBOX_PROVIDER and DAYTONA_ORGANIZATION_TIER. */
  env?: NodeJS.ProcessEnv;
  ownerId?: string;
  toolchainDir?: string;
  /** Server-side profile overrides (tests and the authorized provider preflight); never client input. */
  profile?: Partial<
    Pick<RepairSandboxProfile, "image" | "nodeVersion" | "npmMajor" | "network" | "limits">
  >;
  /** Docker only: extra labels such as a test run id. */
  extraLabels?: Record<string, string>;
  createExecutor?: (options: RepairExecutorOptions, env: NodeJS.ProcessEnv) => RepairExecutor;
  /** Sandbox folder for host-owned files; defaults to /tmp/traceroot-repair. */
  scratchDir?: string;
  installTimeoutSec?: number;
  caseTimeoutSec?: number;
  /** Size limits for the base archive; the defaults in source.ts apply when unset. */
  sourceLimits?: SourceLimits;
}

export type RepairBlockedReason =
  | "pin_mismatch"
  | "unsupported"
  | "toolchain_unavailable"
  | SourceBlockedReason
  | InstallBlockedReason
  | "image_unavailable"
  | "preflight_failed"
  | "transfer_failed"
  | "deadline"
  | "cancelled";

export interface RepairRuntimeReceipts {
  provider: string;
  image: string;
  nodeVersion: string;
  npm: string;
  arch: string;
  /** Docker's network mode in tests; on Daytona, what the organisation tier enforces. */
  network: string;
  networkTier: string;
  baseSha: string;
  sourceManifest: { sha256: string; count: number };
  stripped: string[];
  recipeSha256: string;
  install: InstallReceipt;
  toolchain: ToolchainReceipt;
  harness: { version: string; sha256: string };
}

export type PrepareOutcome =
  | { status: "ready"; runtime: RepairRuntime; receipts: RepairRuntimeReceipts }
  | { status: "blocked"; reason: RepairBlockedReason; detail: string };

class Blocked extends Error {
  constructor(
    readonly reason: RepairBlockedReason,
    message: string,
  ) {
    super(message);
  }
}

const REQUIRED_TOOLS = [
  "sh",
  "tar",
  "sha256sum",
  "timeout",
  "wc",
  "cut",
  "rm",
  "mkdir",
  "node",
  "npm",
];

function sameRepository(a: RepositoryRef, b: RepositoryRef): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.name.toLowerCase() === b.name.toLowerCase() &&
    a.id === b.id
  );
}

/** A prepared attempt sandbox. Host-only: no model tool or route ever holds one. */
export class RepairRuntime {
  private destroyed = false;

  constructor(
    readonly executor: RepairExecutor,
    readonly workdir: string,
    readonly tree: SourceTree,
    private readonly options: { toolchainDir: string; scratchDir: string; caseTimeoutSec: number },
  ) {}

  /** Run one case input through the adapter in the sandbox. */
  runCase(input: unknown): Promise<BridgeAnswer> {
    if (this.destroyed) throw new Error("Repair runtime is destroyed");
    return runAdapterCase(this.executor, input, {
      workdir: this.workdir,
      entry: this.tree.recipe.entry,
      timeoutSec: this.options.caseTimeoutSec,
      scratchDir: this.options.scratchDir,
    });
  }

  /** Run the allowlisted harness on the host over `casesJsonl`, each case answered by this sandbox. */
  runHarness(options: {
    casesJsonl: Buffer;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<HostHarnessRun> {
    if (this.destroyed) throw new Error("Repair runtime is destroyed");
    return runHarnessOnHost({
      toolchainDir: this.options.toolchainDir,
      casesJsonl: options.casesJsonl,
      bridge: (input) => this.runCase(input),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      caseTimeoutMs: (this.options.caseTimeoutSec + 60) * 1000,
    });
  }

  /** Destroy the sandbox. Safe to call more than once. */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    await this.executor.destroy();
  }
}

/** Prepare an attempt's runtime, or say why the attempt is blocked. */
export async function prepareRepairRuntime(
  request: RepairRuntimeRequest,
  deps: RepairRuntimeDeps,
  signal?: AbortSignal,
): Promise<PrepareOutcome> {
  const env = deps.env ?? process.env;
  let executor: RepairExecutor | null = null;
  let onAbort: (() => void) | null = null;
  const checkSignal = () => {
    if (signal?.aborted) {
      throw new Blocked(
        signal.reason === "deadline" ? "deadline" : "cancelled",
        "The attempt was stopped",
      );
    }
  };

  try {
    if (
      request.projectId !== request.pinned.projectId ||
      request.baseSha !== request.pinned.baseSha ||
      !sameRepository(request.repository, request.pinned.repository)
    ) {
      throw new Blocked(
        "pin_mismatch",
        "The request does not match the attempt's pinned project, repository or base",
      );
    }

    const provider = sandboxProvider(env);
    const profile: RepairSandboxProfile = {
      attemptId: request.attemptId,
      kind: request.kind,
      image: deps.profile?.image ?? REPAIR_NODE_IMAGE,
      nodeVersion: deps.profile?.nodeVersion ?? REPAIR_NODE_VERSION,
      npmMajor: deps.profile?.npmMajor ?? REPAIR_NPM_MAJOR,
      deadlineMs: request.deadlineMs,
      network: deps.profile?.network ?? "open",
      networkTier:
        provider === "daytona"
          ? env.DAYTONA_ORGANIZATION_TIER?.trim() || "unknown"
          : "not-applicable",
      ownerId: deps.ownerId,
      limits: deps.profile?.limits,
    };
    const make = deps.createExecutor ?? ((options, e) => createExecutor(options, e));
    executor = make({ repair: profile, ownerId: deps.ownerId, extraLabels: deps.extraLabels }, env);
    // Stopping the attempt destroys the sandbox at once, which also ends a
    // long step (an install, an extraction) that is still running in it.
    const created = executor;
    onAbort = () => void created.destroy().catch(() => undefined);
    signal?.addEventListener("abort", onAbort, { once: true });

    const toolchainDir = deps.toolchainDir ?? DEFAULT_TOOLCHAIN_DIR;
    const [harness, toolchain] = await Promise.all([
      verifyHarnessFile(toolchainDir),
      toolchainPreflight(toolchainDir),
    ]);
    checkSignal();

    const tree = await acquireBaseSource(
      { repository: request.repository, baseSha: request.baseSha },
      deps.source,
      deps.sourceLimits,
    );
    const policy = checkInstallPolicy(tree);
    checkSignal();

    try {
      await executor.init();
    } catch (error) {
      throw new Blocked(
        "image_unavailable",
        `The repair sandbox did not start: ${(error as Error).message}`,
      );
    }
    checkSignal();

    const versions = await sandboxToolVersions(executor).catch((error: Error) => {
      throw new Blocked("preflight_failed", error.message);
    });
    if (versions.node !== profile.nodeVersion) {
      throw new Blocked(
        "preflight_failed",
        `The image has Node ${versions.node}; the recipe pins ${profile.nodeVersion}`,
      );
    }
    if (Number(versions.npm.split(".")[0]) !== profile.npmMajor) {
      throw new Blocked(
        "preflight_failed",
        `The image has npm ${versions.npm}; the recipe pins npm ${profile.npmMajor}`,
      );
    }
    const tools = await executor.exec(
      `for t in ${REQUIRED_TOOLS.join(" ")}; do command -v "$t" > /dev/null 2>&1 || echo "$t"; done`,
      { timeout: 30 },
    );
    const missing = tools.stdout.split(/\s+/).filter(Boolean);
    if (tools.code !== 0 || missing.length > 0) {
      throw new Blocked(
        "preflight_failed",
        `The image lacks required tools: ${missing.join(", ") || "unknown"}`,
      );
    }
    checkSignal();

    const scratchDir = deps.scratchDir ?? SANDBOX_SCRATCH;
    const workdir = `${executor.getWorkspacePath()}/repo`;
    try {
      await uploadTreeVerified(executor, packTar(tree.entries), workdir, tree.manifest, scratchDir);
    } catch (error) {
      throw new Blocked("transfer_failed", (error as Error).message);
    }
    checkSignal();

    const install = await installDependencies(executor, {
      workdir,
      install: tree.recipe.install,
      policy,
      timeoutSec: deps.installTimeoutSec,
      scratchDir,
    });
    checkSignal();

    const runtime = new RepairRuntime(executor, workdir, tree, {
      toolchainDir,
      scratchDir,
      caseTimeoutSec: deps.caseTimeoutSec ?? 60,
    });
    return {
      status: "ready",
      runtime,
      receipts: {
        provider,
        image: profile.image,
        nodeVersion: versions.node,
        npm: versions.npm,
        arch: versions.arch,
        network: provider === "docker" ? `docker-${profile.network}` : "provider-enforced",
        networkTier: profile.networkTier,
        baseSha: tree.baseSha,
        sourceManifest: tree.manifest,
        stripped: tree.stripped,
        recipeSha256: tree.recipeSha256,
        install,
        toolchain,
        harness: { version: harness.version, sha256: harness.sha256 },
      },
    };
  } catch (error) {
    await executor?.destroy().catch(() => undefined);
    if (signal?.aborted) {
      const reason = signal.reason === "deadline" ? "deadline" : "cancelled";
      return {
        status: "blocked",
        reason,
        detail: "The attempt was stopped before its runtime was ready",
      };
    }
    return { status: "blocked", ...blockedFrom(error) };
  } finally {
    // Once ready, the caller owns teardown (withRepairRuntime destroys in its `finally`).
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function blockedFrom(error: unknown): { reason: RepairBlockedReason; detail: string } {
  if (error instanceof Blocked) return { reason: error.reason, detail: error.message };
  if (error instanceof RepairUnsupportedError)
    return { reason: "unsupported", detail: error.message };
  if (error instanceof ToolchainError)
    return { reason: "toolchain_unavailable", detail: error.message };
  if (error instanceof SourceBlockedError) return { reason: error.reason, detail: error.message };
  if (error instanceof InstallBlockedError) return { reason: error.reason, detail: error.message };
  return {
    reason: "preflight_failed",
    detail: error instanceof Error ? error.message : String(error),
  };
}

export type RepairRunOutcome<T> =
  | { status: "done"; value: T; receipts: RepairRuntimeReceipts }
  | { status: "blocked"; reason: RepairBlockedReason; detail: string };

/**
 * Prepare a runtime, run `fn` with it under the attempt's deadline, and
 * destroy the sandbox in `finally` whatever happens: success, error, deadline
 * or cancellation. When the deadline or `signal` fires first, the sandbox is
 * destroyed without waiting for `fn`, which also ends anything still running in it.
 */
export async function withRepairRuntime<T>(
  request: RepairRuntimeRequest,
  deps: RepairRuntimeDeps,
  fn: (runtime: RepairRuntime, receipts: RepairRuntimeReceipts, signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<RepairRunOutcome<T>> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort("deadline"), request.deadlineMs);
  const onCancel = () => controller.abort("cancelled");
  if (signal?.aborted) onCancel();
  signal?.addEventListener("abort", onCancel, { once: true });
  let runtime: RepairRuntime | null = null;
  try {
    const prepared = await prepareRepairRuntime(request, deps, controller.signal);
    if (prepared.status === "blocked") return prepared;
    runtime = prepared.runtime;
    const stopped = new Promise<never>((_, reject) => {
      const fail = () =>
        reject(
          new Blocked(
            controller.signal.reason === "deadline" ? "deadline" : "cancelled",
            "The attempt was stopped",
          ),
        );
      if (controller.signal.aborted) fail();
      controller.signal.addEventListener("abort", fail, { once: true });
    });
    stopped.catch(() => undefined);
    const value = await Promise.race([fn(runtime, prepared.receipts, controller.signal), stopped]);
    return { status: "done", value, receipts: prepared.receipts };
  } catch (error) {
    if (error instanceof Blocked)
      return { status: "blocked", reason: error.reason, detail: error.message };
    throw error;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onCancel);
    await runtime?.destroy().catch(() => undefined);
  }
}
