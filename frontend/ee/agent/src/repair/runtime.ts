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
 *   1. the configured provider supports the repair profile (Daytona; Docker in tests);
 *   2. the host toolchain and harness are the pinned, allowlisted ones;
 *   3. the host fetches the base and builds the sandbox tree;
 *   4. the base's lockfile and registries are allowed;
 *   5. the sandbox starts from the pinned image;
 *   6. preflight: exact Node, npm major and required shell tools;
 *   7. the tree is uploaded and checked;
 *   8. `npm ci` runs from the base lockfile.
 * The base is in the agent's memory during steps 3 to 7, so an agent does those
 * for one attempt at a time. Waiting counts against the attempt's deadline.
 * Anything that fails after the sandbox exists destroys it before returning.
 * The request is built by the attempt controller from the attempt's stored
 * pins, never from client input.
 */
import type { RepairExecutor } from "../executors/interface.js";
import {
  createRepairExecutor,
  sandboxProvider,
  type RepairExecutorOptions,
} from "../executors/index.js";
import {
  REPAIR_NODE_IMAGE,
  REPAIR_NODE_VERSION,
  repairDeploymentId,
  RepairUnsupportedError,
  type RepairSandboxKind,
  type RepairSandboxProfile,
} from "../executors/repair-profile.js";
import { RepairBlocked } from "./blocked.js";
import { runAdapterCase, type BridgeAnswer } from "./bridge.js";
import {
  DEFAULT_TOOLCHAIN_DIR,
  toolchainPreflight,
  ToolchainError,
  verifyHarnessFile,
  type ToolchainReceipt,
} from "./harness-allowlist.js";
import { runHarnessOnHost, type HostGateBaseline, type HostHarnessRun } from "./host-runner.js";
import {
  checkInstallPolicy,
  installDependencies,
  sandboxToolVersions,
  type InstallBlockedReason,
  type InstallReceipt,
} from "./install.js";
import { RECIPE_CONFIG_PATH, type RepairRecipeConfig } from "./recipe.js";
import {
  acquireBaseSource,
  type RepositoryRef,
  type SourceBlockedReason,
  type SourceDeps,
  type SourceLimits,
} from "./source.js";
import { SANDBOX_SCRATCH, uploadTreeVerified } from "./verified-transfer.js";
import { tsconfigExtendsChain, type CandidateRules } from "@traceroot/core/repair-attempts";
import type { SourceTree } from "./source.js";
import type { PackEntry } from "./tar.js";

/** The npm major bundled with {@link REPAIR_NODE_IMAGE}'s Node. */
export const REPAIR_NPM_MAJOR = 11;

export interface RepairRuntimeRequest {
  projectId: string;
  attemptId: string;
  kind: RepairSandboxKind;
  repository: RepositoryRef;
  baseSha: string;
  /** The attempt controller's deadline for this runtime, from now. */
  deadlineMs: number;
  /**
   * A `verification` runtime's candidate: given the pinned base, the tree to
   * upload instead (the base with the candidate's files applied), or why the
   * candidate cannot apply to it. Applied on the host, before upload.
   */
  overlay?: (tree: SourceTree) => TreeOverlay;
}

export type TreeOverlay =
  | { ok: true; entries: PackEntry[]; manifest: { sha256: string; count: number } }
  | { ok: false; detail: string };

export interface RepairRuntimeDeps {
  source: SourceDeps;
  /**
   * Deployment environment: SANDBOX_PROVIDER, REPAIR_DEPLOYMENT_ID and
   * DAYTONA_ORGANIZATION_TIER.
   */
  env?: NodeJS.ProcessEnv;
  ownerId?: string;
  toolchainDir?: string;
  /** Server-side profile overrides, for tests; never client input. */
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
  | "unsupported"
  | "toolchain_unavailable"
  | SourceBlockedReason
  | InstallBlockedReason
  | "image_unavailable"
  | "preflight_failed"
  | "transfer_failed"
  | "candidate_invalid"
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

function blocked(reason: RepairBlockedReason, message: string): RepairBlocked<RepairBlockedReason> {
  return new RepairBlocked(reason, message);
}

function stoppedReason(signal: AbortSignal): "deadline" | "cancelled" {
  return signal.reason === "deadline" ? "deadline" : "cancelled";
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

/**
 * What a candidate is judged against, kept from the base for a `candidate`
 * runtime only: the base's regular files under the source roots (the only
 * files a candidate may change) and the change rules, whose protected paths
 * include the recipe's files and the root tsconfig's `extends` chain.
 */
export interface CandidateBase {
  baseSha: string;
  file(path: string): Buffer | undefined;
  rules: CandidateRules;
}

/** The candidate base of a source tree; see {@link CandidateBase}. */
export function candidateBaseOf(tree: SourceTree): CandidateBase {
  const { recipe } = tree;
  const files = new Map<string, Buffer>();
  for (const entry of tree.entries) {
    if (entry.type !== "file") continue;
    if (recipe.sourceRoots.some((root) => entry.path.startsWith(`${root}/`))) {
      files.set(entry.path, entry.data ?? Buffer.alloc(0));
    }
  }
  const chain = tsconfigExtendsChain((path) => tree.file(path));
  return {
    baseSha: tree.baseSha,
    file: (path) => files.get(path),
    rules: {
      sourceRoots: [...recipe.sourceRoots],
      protectedPaths: new Set([
        RECIPE_CONFIG_PATH,
        recipe.entry,
        recipe.harness,
        recipe.healthyDataset,
        recipe.baseline.run,
        recipe.baseline.cases,
        recipe.workflow,
        ...chain,
      ]),
    },
  };
}

/** A prepared attempt sandbox. Host-only: no model tool or route ever holds one. */
export class RepairRuntime {
  private destroyed = false;

  /**
   * Only the recipe is kept from the base tree: its file bytes are in the
   * sandbox now, and holding them for the attempt's whole run would keep the
   * base in the agent's memory.
   */
  constructor(
    readonly executor: RepairExecutor,
    readonly workdir: string,
    readonly recipe: RepairRecipeConfig,
    private readonly options: { toolchainDir: string; scratchDir: string; caseTimeoutSec: number },
    /** Set for a `candidate` runtime only. */
    readonly candidateBase: CandidateBase | null = null,
  ) {}

  /** Sandbox folder for host-owned files. */
  get scratchDir(): string {
    return this.options.scratchDir;
  }

  /** Run one case input through the adapter in the sandbox. */
  runCase(input: unknown): Promise<BridgeAnswer> {
    if (this.destroyed) throw new Error("Repair runtime is destroyed");
    return runAdapterCase(this.executor, input, {
      workdir: this.workdir,
      entry: this.recipe.entry,
      timeoutSec: this.options.caseTimeoutSec,
      scratchDir: this.options.scratchDir,
    });
  }

  /** Run the allowlisted harness on the host over `casesJsonl`, each case answered by this sandbox. */
  runHarness(options: {
    casesJsonl: Buffer;
    timeoutMs: number;
    signal?: AbortSignal;
    /** Run through the strict gate against this baseline pair. */
    gate?: HostGateBaseline;
  }): Promise<HostHarnessRun> {
    if (this.destroyed) throw new Error("Repair runtime is destroyed");
    return runHarnessOnHost({
      toolchainDir: this.options.toolchainDir,
      casesJsonl: options.casesJsonl,
      gate: options.gate,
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

/** Settles when the last preparation to ask for its turn is done with its base. */
let lastBase: Promise<void> = Promise.resolve();

/** Run `work` once every earlier call's work has settled. */
function oneBaseAtATime<T>(work: () => Promise<T>): Promise<T> {
  const turn = lastBase.then(work);
  lastBase = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

/**
 * Prepare an attempt's runtime, or say why the attempt is blocked. When
 * `signal` fires, this returns at once: the sandbox, if any, is destroyed
 * first, and a step still waiting on something that does not watch the signal
 * is left to finish, with anything it produces torn down.
 */
export async function prepareRepairRuntime(
  request: RepairRuntimeRequest,
  deps: RepairRuntimeDeps,
  signal?: AbortSignal,
): Promise<PrepareOutcome> {
  const teardown: { destroying?: Promise<void> } = {};
  const preparing = prepare(request, deps, teardown, signal);
  if (!signal) return preparing;
  let onStop: (() => void) | undefined;
  const stopped = new Promise<"stopped">((resolve) => {
    onStop = () => resolve("stopped");
    if (signal.aborted) onStop();
    else signal.addEventListener("abort", onStop, { once: true });
  });
  try {
    const first = await Promise.race([preparing, stopped]);
    if (first !== "stopped") return first;
  } finally {
    if (onStop) signal.removeEventListener("abort", onStop);
  }
  void preparing
    .then((outcome) => (outcome.status === "ready" ? outcome.runtime.destroy() : undefined))
    .catch(() => undefined);
  await teardown.destroying;
  return {
    status: "blocked",
    reason: stoppedReason(signal),
    detail: "The attempt was stopped before its runtime was ready",
  };
}

async function prepare(
  request: RepairRuntimeRequest,
  deps: RepairRuntimeDeps,
  teardown: { destroying?: Promise<void> },
  signal?: AbortSignal,
): Promise<PrepareOutcome> {
  const env = deps.env ?? process.env;
  let executor: RepairExecutor | null = null;
  let onAbort: (() => void) | null = null;
  const checkSignal = () => {
    if (signal?.aborted) throw blocked(stoppedReason(signal), "The attempt was stopped");
  };

  try {
    checkSignal();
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
      deploymentId: repairDeploymentId(env),
      limits: deps.profile?.limits,
    };
    const make = deps.createExecutor ?? createRepairExecutor;
    executor = make({ repair: profile, extraLabels: deps.extraLabels }, env);
    // Stopping the attempt destroys the sandbox at once, which also ends a
    // long step (an install, an extraction) that is still running in it.
    const sandbox = executor;
    onAbort = () => {
      teardown.destroying = sandbox.destroy().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const toolchainDir = deps.toolchainDir ?? DEFAULT_TOOLCHAIN_DIR;
    const [harness, toolchain] = await Promise.all([
      verifyHarnessFile(toolchainDir),
      toolchainPreflight(toolchainDir),
    ]);
    checkSignal();

    const scratchDir = deps.scratchDir ?? SANDBOX_SCRATCH;
    const base = await oneBaseAtATime(async () => {
      checkSignal();
      const tree = await acquireBaseSource(
        { repository: request.repository, baseSha: request.baseSha },
        deps.source,
        deps.sourceLimits,
        signal,
      );
      const policy = checkInstallPolicy(tree);
      checkSignal();

      try {
        await sandbox.init();
      } catch (error) {
        throw blocked(
          "image_unavailable",
          `The repair sandbox did not start: ${(error as Error).message}`,
        );
      }
      checkSignal();

      const versions = await sandboxToolVersions(sandbox).catch((error: Error) => {
        throw blocked("preflight_failed", error.message);
      });
      if (versions.node !== profile.nodeVersion) {
        throw blocked(
          "preflight_failed",
          `The image has Node ${versions.node}; the recipe pins ${profile.nodeVersion}`,
        );
      }
      if (Number(versions.npm.split(".")[0]) !== profile.npmMajor) {
        throw blocked(
          "preflight_failed",
          `The image has npm ${versions.npm}; the recipe pins npm ${profile.npmMajor}`,
        );
      }
      const tools = await sandbox.exec(
        `for t in ${REQUIRED_TOOLS.join(" ")}; do command -v "$t" > /dev/null 2>&1 || echo "$t"; done`,
        { timeout: 30 },
      );
      const missing = tools.stdout.split(/\s+/).filter(Boolean);
      if (tools.code !== 0 || missing.length > 0) {
        throw blocked(
          "preflight_failed",
          `The image lacks required tools: ${missing.join(", ") || "unknown"}`,
        );
      }
      checkSignal();

      const workdir = `${sandbox.getWorkspacePath()}/repo`;
      const upload = request.overlay ? request.overlay(tree) : { ok: true as const, ...tree };
      if (!upload.ok) throw blocked("candidate_invalid", upload.detail);
      try {
        await uploadTreeVerified(sandbox, upload.entries, workdir, upload.manifest, scratchDir);
      } catch (error) {
        throw blocked("transfer_failed", (error as Error).message);
      }
      checkSignal();
      // What the rest needs from the tree; its file bytes end with this turn, except
      // a candidate runtime's source-root files.
      const { recipe, baseSha, manifest, stripped, recipeSha256 } = tree;
      const candidateBase = request.kind === "candidate" ? candidateBaseOf(tree) : null;
      return {
        recipe,
        baseSha,
        manifest,
        stripped,
        recipeSha256,
        policy,
        versions,
        workdir,
        candidateBase,
      };
    });

    const { versions, workdir } = base;
    const install = await installDependencies(executor, {
      workdir,
      install: base.recipe.install,
      policy: base.policy,
      versions,
      timeoutSec: deps.installTimeoutSec,
      scratchDir,
    });
    checkSignal();

    const runtime = new RepairRuntime(
      executor,
      workdir,
      base.recipe,
      { toolchainDir, scratchDir, caseTimeoutSec: deps.caseTimeoutSec ?? 60 },
      base.candidateBase,
    );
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
        baseSha: base.baseSha,
        sourceManifest: base.manifest,
        stripped: base.stripped,
        recipeSha256: base.recipeSha256,
        install,
        toolchain,
        harness: { version: harness.version, sha256: harness.sha256 },
      },
    };
  } catch (error) {
    await executor?.destroy().catch(() => undefined);
    if (signal?.aborted) {
      return {
        status: "blocked",
        reason: stoppedReason(signal),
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
  // Source, install and the steps above all throw RepairBlocked with one of these reasons.
  if (error instanceof RepairBlocked)
    return { reason: error.reason as RepairBlockedReason, detail: error.message };
  if (error instanceof RepairUnsupportedError)
    return { reason: "unsupported", detail: error.message };
  if (error instanceof ToolchainError)
    return { reason: "toolchain_unavailable", detail: error.message };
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
        reject(blocked(stoppedReason(controller.signal), "The attempt was stopped"));
      if (controller.signal.aborted) fail();
      controller.signal.addEventListener("abort", fail, { once: true });
    });
    stopped.catch(() => undefined);
    const value = await Promise.race([fn(runtime, prepared.receipts, controller.signal), stopped]);
    return { status: "done", value, receipts: prepared.receipts };
  } catch (error) {
    if (error instanceof RepairBlocked)
      return {
        status: "blocked",
        reason: error.reason as RepairBlockedReason,
        detail: error.message,
      };
    throw error;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onCancel);
    await runtime?.destroy().catch(() => undefined);
  }
}
