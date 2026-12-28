/**
 * The agent service's repair routes. Host-only: like every route here they sit
 * behind the internal credential, and none is reachable from a sandbox or a model
 * tool.
 *
 *   GET  /api/v1/repair/capabilities
 *        Which repair operations this agent speaks. An agent built before repairs
 *        answers 404, and callers then treat repairs as unavailable rather than
 *        falling back to a chat session.
 *   POST /api/v1/projects/:projectId/repair/check
 *        The start check at a base commit (the web app's prepare and start), blocked
 *        at once when this agent's configuration allows no repair sandbox.
 *   POST /api/v1/projects/:projectId/repair-attempts/:attemptId/reproduce
 *        One reproduction, for the worker holding the attempt's lease. The stored
 *        attempt must be this project's, in `reproducing`, at the row version and
 *        under the live lease the worker names; anything else is refused before any
 *        side effect. The worker owns the attempt's state: this route never writes
 *        it, and answers with the outcome and the retained evidence's digests.
 *   POST /api/v1/projects/:projectId/repair-attempts/:attemptId/verify
 *        One verification, for the worker holding the attempt's `verifying` lease,
 *        refused the same way: one bounded candidate, then fresh verification of
 *        it. Every sandbox command and stage checks the stored lease again, and a
 *        member's cancel stops it. Answers with the outcome, the seal and the
 *        retained evidence's digests; the worker judges them again.
 *   POST /api/v1/projects/:projectId/repair-attempts/:attemptId/publish
 *        One publication of an approved result, for the worker holding the
 *        attempt's `publishing` lease, refused the same way. Writes the branch and
 *        pull request from this host with the publish token, recording each step on
 *        the attempt under the lease. With repairs off for the project, or when the
 *        worker asks only to reconcile, it writes nothing new and records what
 *        exists. Answers with the outcome; the worker records the state.
 *   GET  /api/v1/projects/:projectId/repair-attempts/:attemptId/ci
 *        The required CI check of a published attempt's pull request, read from
 *        this host (see repair/ci-status.ts) with a read-only token, never the
 *        publish token. Works with repairs off, so turning repairs off keeps the
 *        status readable. One attempt's answer is reused for 30 seconds, so page
 *        loads and several viewers do not each read GitHub.
 */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { hasMinRole, prisma, Role } from "@traceroot/core";
import {
  isRepairLeaseLive,
  parseStoredRepairInput,
  REPAIR_AGENT_PROTOCOL,
  REPAIR_CAPABILITIES_PATH,
  REPAIR_CHECK_OPERATION,
  REPAIR_REPRODUCE_MAX_DEADLINE_MS,
  REPAIR_REPRODUCE_OPERATION,
  REPAIR_VERIFY_MAX_DEADLINE_MS,
  REPAIR_VERIFY_OPERATION,
  RepairReproduceRequestSchema,
  RepairVerifyRequestSchema,
  RepairStartCheckRequestSchema,
  repairAttemptsEnabledFor,
  boundedDetail,
  type RepairAgentCapabilities,
  type RepairReproduceAnswer,
  type RepairStartCheck,
  type RepairVerifyAnswer,
  REPAIR_VERIFY_EVIDENCE,
  recordRepairPublication,
  REPAIR_PUBLISH_MAX_DEADLINE_MS,
  REPAIR_PUBLISH_OPERATION,
  RepairPublishRequestSchema,
  type RepairPublishAnswer,
  parseStoredRepairPublication,
  REPAIR_CI_STATUS_OPERATION,
  type RepairCiStatus,
  unavailableRepairCiStatus,
} from "@traceroot/core/repair-attempts";
import { callerIdentity } from "./internal-auth.js";
import { repairSandboxProvider } from "./executors/index.js";
import {
  REPAIR_NODE_VERSION,
  repairDeploymentId,
  RepairUnsupportedError,
} from "./executors/repair-profile.js";
import { webAppInstallationTokens, type InstallationTokenSource } from "./repair/github-reader.js";
import { publishRepairAttempt, type PublishResult } from "./repair/publish.js";
import { BaseDriftCache, readRepairCiStatus } from "./repair/ci-status.js";
import { publicUiUrl } from "./tools/origins.js";
import { HARNESS_ALLOWLIST, TOOLCHAIN_PINS } from "./repair/harness-allowlist.js";
import {
  backendEvidenceStore,
  type EvidenceStore,
  reproduceRepairAttempt,
  type ReproduceDeps,
  type ReproduceResult,
} from "./repair/reproduce.js";
import { checkRepairStart, publicStartCheck, type StartCheckDeps } from "./repair/start-check.js";
import {
  runRepairVerification,
  type RepairVerificationDeps,
  type RepairVerificationResult,
} from "./repair/verify-attempt.js";

type Db = Pick<typeof prisma, "project" | "repairAttempt" | "workspaceMember">;

export interface RepairRouteDeps {
  db: Db;
  /** The installation tokens of a workspace (the web app's internal token route). */
  tokens: (workspaceId: string) => InstallationTokenSource;
  fetch: typeof fetch;
  /** Builds a reproduction's dependencies; tests replace the sandbox and evidence store. */
  reproduceDeps: (params: {
    projectId: string;
    attemptId: string;
    tokens: InstallationTokenSource;
    check: StartCheckDeps;
  }) => ReproduceDeps;
  reproduce?: typeof reproduceRepairAttempt;
  /** Builds a verification's dependencies; tests replace the sandbox, evidence store and model. */
  verifyDeps: (params: {
    projectId: string;
    attemptId: string;
    tokens: InstallationTokenSource;
    check: StartCheckDeps;
  }) => RepairVerificationDeps;
  verify?: typeof runRepairVerification;
  /**
   * The publish tokens of a workspace (`access=repair_publish`): the only write
   * credential, used by the publisher on this host and never given to a sandbox.
   */
  publishTokens: (workspaceId: string) => InstallationTokenSource;
  /** The CI status read's tokens of a workspace (`access=repair_ci`): read only. */
  ciTokens: (workspaceId: string) => InstallationTokenSource;
  /** Where a publication reads the approved candidate back from. */
  publishEvidence: (projectId: string, attemptId: string) => Pick<EvidenceStore, "read">;
  publish?: typeof publishRepairAttempt;
  ciStatus?: typeof readRepairCiStatus;
  env?: NodeJS.ProcessEnv;
}

/** What this agent advertises; the worker and web app compare it with their own protocol. */
export function repairCapabilities(): RepairAgentCapabilities {
  return {
    repair: {
      protocol: REPAIR_AGENT_PROTOCOL,
      operations: [
        REPAIR_CHECK_OPERATION,
        REPAIR_REPRODUCE_OPERATION,
        REPAIR_VERIFY_OPERATION,
        REPAIR_PUBLISH_OPERATION,
        REPAIR_CI_STATUS_OPERATION,
      ],
      harnessVersions: Object.keys(HARNESS_ALLOWLIST),
      toolchain: {
        cli: TOOLCHAIN_PINS["traceroot-cli"],
        sdk: TOOLCHAIN_PINS["@traceroot-ai/traceroot"],
        tsx: TOOLCHAIN_PINS.tsx,
      },
      sandboxNode: REPAIR_NODE_VERSION,
    },
  };
}

/**
 * A blocked start when this agent's configuration allows no repair sandbox, or null.
 * The runtime checks the same two settings, but only once an attempt exists.
 */
function withoutSandboxes(env: NodeJS.ProcessEnv): RepairStartCheck | null {
  try {
    repairSandboxProvider(env);
    repairDeploymentId(env);
    return null;
  } catch (error) {
    if (!(error instanceof RepairUnsupportedError)) throw error;
    return { status: "blocked", reason: "unsupported", detail: error.message };
  }
}

const INSTANCE = `agent-repair:${randomUUID()}`;

/** Attempts this process is reproducing or verifying now; a second request for one is refused. */
const running = new Map<string, { stop: AbortController; done: Promise<void> }>();

/**
 * Stop every reproduction this process runs and wait until each has destroyed
 * its sandbox (shutdown only). The worker's request then ends as if the agent
 * had died: the attempt's lease lapses and the attempt is recorded as interrupted.
 */
export async function stopRepairReproductions(): Promise<void> {
  const runs = [...running.values()];
  for (const run of runs) run.stop.abort("shutdown");
  await Promise.all(runs.map((run) => run.done));
}

async function liveWorkspaceId(db: Db, projectId: string): Promise<string | null> {
  const project = await db.project.findFirst({
    where: { id: projectId, deleteTime: null },
    select: { workspaceId: true },
  });
  return project?.workspaceId ?? null;
}

/**
 * Whether a member may still approve repairs in a workspace: MEMBER or above, and
 * not a visitor of the demo workspace (anyone below ADMIN there).
 */
async function approverHasAccess(
  db: Db,
  workspaceId: string,
  userId: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const member = await db.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { role: true },
  });
  if (!member || !hasMinRole(member.role, Role.MEMBER)) return false;
  const demo = env.DEMO_WORKSPACE_ID?.trim();
  return !(demo && demo === workspaceId && member.role !== Role.ADMIN);
}

/** A status read runs the start check again when the base moved; it must still answer promptly. */
const CI_STATUS_TIMEOUT_MS = 90_000;
/** How long one attempt's CI status answer is reused. */
const CI_STATUS_REUSE_MS = 30_000;
/** At most this many answers are kept; the oldest go first. */
const CI_STATUS_KEPT = 500;

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

export function createRepairRoute(deps: RepairRouteDeps): Hono {
  const route = new Hono();
  const env = () => deps.env ?? process.env;
  /**
   * Recent CI status reads by project, attempt, published commit and pull request,
   * oldest first. A read in flight is shared; a read that threw is dropped.
   */
  const ciReads = new Map<
    string,
    { at: number; answer: Promise<RepairCiStatus>; signal: AbortSignal }
  >();
  /** Moved-base comparisons, kept longer than an answer: a status read re-pays none of them. */
  const baseDrift = new BaseDriftCache();

  route.get(REPAIR_CAPABILITIES_PATH, (c) => c.json(repairCapabilities()));

  route.post("/api/v1/projects/:projectId/repair/check", async (c) => {
    const projectId = c.req.param("projectId");
    if (!callerIdentity(c, { allowSystem: true })) {
      return c.json({ error: "a user or system identity is required" }, 400);
    }
    if (!repairAttemptsEnabledFor(projectId, env())) {
      return c.json({ error: "repairs are not enabled for this project" }, 403);
    }
    const parsed = RepairStartCheckRequestSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "invalid check request" }, 400);
    const workspaceId = await liveWorkspaceId(deps.db, projectId);
    if (!workspaceId) return c.json({ error: "project not found" }, 404);
    const unsupported = withoutSandboxes(env());
    if (unsupported) return c.json(unsupported);
    const check = await checkRepairStart(parsed.data, {
      tokens: deps.tokens(workspaceId),
      fetch: deps.fetch,
    });
    return c.json(publicStartCheck(check));
  });

  route.post("/api/v1/projects/:projectId/repair-attempts/:attemptId/reproduce", async (c) => {
    const projectId = c.req.param("projectId");
    const attemptId = c.req.param("attemptId");
    // Only the worker starts a reproduction, as the platform, never for a user.
    if (!callerIdentity(c, { allowSystem: true })?.system) {
      return c.json({ error: "a system call is required" }, 400);
    }
    const parsed = RepairReproduceRequestSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "invalid reproduce request" }, 400);
    const request = parsed.data;

    const attempt = await deps.db.repairAttempt.findFirst({
      where: { id: attemptId, projectId, project: { deleteTime: null } },
      select: {
        id: true,
        state: true,
        rowVersion: true,
        leaseOwner: true,
        leaseExpiresAt: true,
        input: true,
        inputVersion: true,
        project: { select: { workspaceId: true } },
      },
    });
    // Another project's attempt is as missing as no attempt at all.
    if (!attempt) return c.json({ error: "repair attempt not found" }, 404);
    if (attempt.state !== "reproducing") {
      return c.json({ error: `repair attempt is ${attempt.state}, not reproducing` }, 409);
    }
    if (attempt.rowVersion !== request.rowVersion) {
      return c.json({ error: "repair attempt changed since the lease was claimed" }, 409);
    }
    if (attempt.leaseOwner !== request.leaseOwner || !isRepairLeaseLive(attempt, new Date())) {
      return c.json({ error: "the caller does not hold this attempt's lease" }, 409);
    }
    if (running.has(attempt.id)) {
      return c.json({ error: "this attempt is already being reproduced" }, 409);
    }

    const answer = (result: ReproduceResult): RepairReproduceAnswer => ({
      protocol: REPAIR_AGENT_PROTOCOL,
      attemptId: attempt.id,
      projectId,
      leaseOwner: request.leaseOwner,
      rowVersion: request.rowVersion,
      outcome: result.outcome,
      reason: result.reason,
      detail: boundedDetail(result.detail),
      evidence: result.evidence,
    });
    const refuse = (reason: string, detail: string) =>
      c.json(
        answer({
          outcome: "blocked",
          reason,
          detail,
          evidence: { reproduction_run: null, reproduction_cases: null, reproduction_output: null },
        }),
      );

    if (!repairAttemptsEnabledFor(projectId, env())) {
      return refuse("repairs_disabled", "Repairs are not enabled for this project");
    }
    const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
    if (!stored.supported) {
      return refuse(
        "input_unsupported",
        "This agent cannot read the attempt's pinned input version",
      );
    }

    // The worker is the only client: when its request goes away (it stopped, lost
    // the lease or was cancelled), the reproduction stops and its sandbox goes.
    const stop = new AbortController();
    let finished!: () => void;
    running.set(attempt.id, { stop, done: new Promise((resolve) => (finished = resolve)) });
    const request_ = c.req.raw.signal;
    const onAbort = () => stop.abort("cancelled");
    if (request_.aborted) onAbort();
    request_.addEventListener("abort", onAbort, { once: true });
    try {
      const tokens = deps.tokens(attempt.project.workspaceId);
      const check: StartCheckDeps = { tokens, fetch: deps.fetch };
      const result = await (deps.reproduce ?? reproduceRepairAttempt)(
        { projectId, attemptId: attempt.id, input: stored.input },
        deps.reproduceDeps({ projectId, attemptId: attempt.id, tokens, check }),
        {
          deadlineMs: Math.min(request.deadlineMs, REPAIR_REPRODUCE_MAX_DEADLINE_MS),
          signal: stop.signal,
        },
      );
      // Stopped by this agent's shutdown, which is not a member's cancel.
      if (stop.signal.reason === "shutdown") {
        return refuse("agent_stopped", "The agent service stopped during the reproduction");
      }
      return c.json(answer(result));
    } catch (error) {
      console.error(`[Agent] Repair reproduction ${attempt.id} failed:`, error);
      return refuse("agent_error", "The agent service failed while reproducing");
    } finally {
      request_.removeEventListener("abort", onAbort);
      running.delete(attempt.id);
      finished();
    }
  });

  route.post("/api/v1/projects/:projectId/repair-attempts/:attemptId/verify", async (c) => {
    const projectId = c.req.param("projectId");
    const attemptId = c.req.param("attemptId");
    if (!callerIdentity(c, { allowSystem: true })?.system) {
      return c.json({ error: "a system call is required" }, 400);
    }
    const parsed = RepairVerifyRequestSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "invalid verify request" }, 400);
    const request = parsed.data;
    const select = {
      id: true,
      state: true,
      rowVersion: true,
      leaseOwner: true,
      leaseExpiresAt: true,
      cancelRequestedAt: true,
      input: true,
      inputVersion: true,
      project: { select: { workspaceId: true } },
      receipts: { select: { kind: true, sha256: true, expiredAt: true } },
    } as const;
    const read = () =>
      deps.db.repairAttempt.findFirst({
        where: { id: attemptId, projectId, project: { deleteTime: null } },
        select,
      });
    const attempt = await read();
    if (!attempt) return c.json({ error: "repair attempt not found" }, 404);
    if (attempt.state !== "verifying") {
      return c.json({ error: `repair attempt is ${attempt.state}, not verifying` }, 409);
    }
    if (attempt.rowVersion !== request.rowVersion) {
      return c.json({ error: "repair attempt changed since the lease was claimed" }, 409);
    }
    if (attempt.leaseOwner !== request.leaseOwner || !isRepairLeaseLive(attempt, new Date())) {
      return c.json({ error: "the caller does not hold this attempt's lease" }, 409);
    }
    if (running.has(attempt.id)) {
      return c.json({ error: "this attempt is already being verified" }, 409);
    }

    const answer = (result: RepairVerificationResult): RepairVerifyAnswer => ({
      protocol: REPAIR_AGENT_PROTOCOL,
      attemptId: attempt.id,
      projectId,
      leaseOwner: request.leaseOwner,
      rowVersion: request.rowVersion,
      outcome: result.outcome,
      reason: result.reason,
      detail: boundedDetail(result.detail),
      seal: result.seal,
      evidence: result.evidence,
    });
    const none = Object.fromEntries(
      REPAIR_VERIFY_EVIDENCE.map((kind) => [kind, null]),
    ) as RepairVerificationResult["evidence"];
    const refuse = (reason: string, detail: string) =>
      c.json(answer({ outcome: "blocked", reason, detail, seal: null, evidence: none }));

    if (!repairAttemptsEnabledFor(projectId, env())) {
      return refuse("repairs_disabled", "Repairs are not enabled for this project");
    }
    const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
    if (!stored.supported) {
      return refuse(
        "input_unsupported",
        "This agent cannot read the attempt's pinned input version",
      );
    }
    const live = (kind: string) =>
      attempt.receipts.find((r) => r.kind === kind && r.expiredAt === null)?.sha256 ?? null;
    const runSha256 = live("reproduction_run");
    const casesSha256 = live("reproduction_cases");
    if (!runSha256 || !casesSha256) {
      return refuse("reproduction_missing", "The attempt holds no retained reproduction");
    }

    // The stored attempt, read again before every sandbox command and stage.
    const authority = async (): Promise<"lease_lost" | "cancelled" | null> => {
      const now = await read();
      if (now?.cancelRequestedAt) return "cancelled";
      return now?.state === "verifying" &&
        now.rowVersion === request.rowVersion &&
        now.leaseOwner === request.leaseOwner &&
        isRepairLeaseLive(now, new Date())
        ? null
        : "lease_lost";
    };
    const stop = new AbortController();
    let finished!: () => void;
    running.set(attempt.id, { stop, done: new Promise((resolve) => (finished = resolve)) });
    const request_ = c.req.raw.signal;
    const onAbort = () => stop.abort("cancelled");
    if (request_.aborted) onAbort();
    request_.addEventListener("abort", onAbort, { once: true });
    try {
      const tokens = deps.tokens(attempt.project.workspaceId);
      const check: StartCheckDeps = { tokens, fetch: deps.fetch };
      const result = await (deps.verify ?? runRepairVerification)(
        {
          projectId,
          attemptId: attempt.id,
          state: attempt.state,
          input: stored.input,
          reproduction: { runSha256, casesSha256, setupSha256: live("setup_output") },
        },
        deps.verifyDeps({ projectId, attemptId: attempt.id, tokens, check }),
        {
          deadlineMs: Math.min(request.deadlineMs, REPAIR_VERIFY_MAX_DEADLINE_MS),
          signal: stop.signal,
          authority,
        },
      );
      if (stop.signal.reason === "shutdown") {
        return refuse("agent_stopped", "The agent service stopped during the verification");
      }
      return c.json(answer(result));
    } catch (error) {
      console.error(`[Agent] Repair verification ${attempt.id} failed:`, error);
      return refuse("agent_error", "The agent service failed while verifying");
    } finally {
      request_.removeEventListener("abort", onAbort);
      running.delete(attempt.id);
      finished();
    }
  });

  route.post("/api/v1/projects/:projectId/repair-attempts/:attemptId/publish", async (c) => {
    const projectId = c.req.param("projectId");
    const attemptId = c.req.param("attemptId");
    if (!callerIdentity(c, { allowSystem: true })?.system) {
      return c.json({ error: "a system call is required" }, 400);
    }
    const parsed = RepairPublishRequestSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "invalid publish request" }, 400);
    const request = parsed.data;
    const select = {
      id: true,
      state: true,
      rowVersion: true,
      leaseOwner: true,
      leaseExpiresAt: true,
      inputSha256: true,
      input: true,
      inputVersion: true,
      evidenceExpiredAt: true,
      approval: true,
      publication: true,
      project: { select: { workspaceId: true } },
      receipts: {
        select: { kind: true, sha256: true, sizeBytes: true, exitCode: true, expiredAt: true },
      },
    } as const;
    const read = () =>
      deps.db.repairAttempt.findFirst({
        where: { id: attemptId, projectId, project: { deleteTime: null } },
        select,
      });
    const attempt = await read();
    if (!attempt) return c.json({ error: "repair attempt not found" }, 404);
    if (attempt.state !== "publishing") {
      return c.json({ error: `repair attempt is ${attempt.state}, not publishing` }, 409);
    }
    if (attempt.rowVersion !== request.rowVersion) {
      return c.json({ error: "repair attempt changed since the lease was claimed" }, 409);
    }
    if (attempt.leaseOwner !== request.leaseOwner || !isRepairLeaseLive(attempt, new Date())) {
      return c.json({ error: "the caller does not hold this attempt's lease" }, 409);
    }
    if (running.has(attempt.id)) {
      return c.json({ error: "this attempt is already being published" }, 409);
    }

    const answer = (result: PublishResult): RepairPublishAnswer => ({
      protocol: REPAIR_AGENT_PROTOCOL,
      attemptId: attempt.id,
      projectId,
      leaseOwner: request.leaseOwner,
      rowVersion: request.rowVersion,
      outcome: result.outcome,
      reason: result.reason,
      detail: boundedDetail(result.detail),
      publication: result.publication,
    });
    // Something may have been written: an unknown outcome is retried, never blocked.
    const unknown = (reason: string, detail: string) =>
      c.json(answer({ outcome: "retry", reason, detail, publication: null }));

    const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
    if (!stored.supported) {
      return c.json(
        answer({
          outcome: "blocked",
          reason: "input_unsupported",
          detail: "This agent cannot read the attempt's pinned input version",
          publication: null,
        }),
      );
    }
    // With repairs off, a publication only records what exists and writes nothing.
    const reconcileReason = !repairAttemptsEnabledFor(projectId, env())
      ? {
          reason: "repairs_disabled",
          detail: "Repairs are not enabled for this project; nothing new is written",
        }
      : request.mode === "reconcile"
        ? {
            reason: "publication_expired",
            detail: "The publication ran too long; nothing new is written",
          }
        : undefined;

    const authority = async (): Promise<string | null> => {
      const now = await read();
      return now?.state === "publishing" &&
        now.rowVersion === request.rowVersion &&
        now.leaseOwner === request.leaseOwner &&
        isRepairLeaseLive(now, new Date())
        ? null
        : "lease_lost";
    };
    const stop = new AbortController();
    let finished!: () => void;
    running.set(attempt.id, { stop, done: new Promise((resolve) => (finished = resolve)) });
    const request_ = c.req.raw.signal;
    const onAbort = () => stop.abort("cancelled");
    if (request_.aborted) onAbort();
    request_.addEventListener("abort", onAbort, { once: true });
    try {
      const workspaceId = attempt.project.workspaceId;
      const result = await (deps.publish ?? publishRepairAttempt)(
        {
          projectId,
          attemptId: attempt.id,
          state: attempt.state,
          inputSha256: attempt.inputSha256,
          inputVersion: attempt.inputVersion,
          storedInput: attempt.input,
          input: stored.input,
          approval: attempt.approval,
          publication: attempt.publication,
          receipts: attempt.receipts,
          evidenceExpired: attempt.evidenceExpiredAt !== null,
        },
        {
          check: { tokens: deps.tokens(workspaceId), fetch: deps.fetch },
          writeTokens: deps.publishTokens(workspaceId),
          fetch: deps.fetch,
          evidence: deps.publishEvidence(projectId, attempt.id),
          approverHasAccess: (userId) => approverHasAccess(deps.db, workspaceId, userId, env()),
          record: async (publication) =>
            (
              await recordRepairPublication(deps.db, {
                projectId,
                attemptId: attempt.id,
                leaseOwner: request.leaseOwner,
                rowVersion: request.rowVersion,
                publication,
              })
            ).ok,
          publicUrl: publicUiUrl(),
        },
        {
          mode: reconcileReason ? "reconcile" : "publish",
          reconcileReason,
          deadlineMs: Math.min(request.deadlineMs, REPAIR_PUBLISH_MAX_DEADLINE_MS),
          signal: stop.signal,
          authority,
        },
      );
      if (stop.signal.reason === "shutdown") {
        return unknown("agent_stopped", "The agent service stopped during the publication");
      }
      return c.json(answer(result));
    } catch (error) {
      console.error(`[Agent] Repair publication ${attempt.id} failed:`, error);
      return unknown("agent_error", "The agent service failed while publishing");
    } finally {
      request_.removeEventListener("abort", onAbort);
      running.delete(attempt.id);
      finished();
    }
  });

  route.get("/api/v1/projects/:projectId/repair-attempts/:attemptId/ci", async (c) => {
    const projectId = c.req.param("projectId");
    const attemptId = c.req.param("attemptId");
    if (!callerIdentity(c, { allowSystem: true })) {
      return c.json({ error: "a user or system identity is required" }, 400);
    }
    const attempt = await deps.db.repairAttempt.findFirst({
      where: { id: attemptId, projectId, project: { deleteTime: null } },
      select: {
        id: true,
        input: true,
        inputVersion: true,
        publication: true,
        project: { select: { workspaceId: true } },
      },
    });
    if (!attempt) return c.json({ error: "repair attempt not found" }, 404);
    const publication = parseStoredRepairPublication(attempt.publication);
    if (!publication?.pullRequest || !publication.commitSha) {
      return c.json({ error: "repair attempt has no pull request", reason: "not_published" }, 409);
    }
    const pullRequest = {
      number: publication.pullRequest.number,
      url: publication.pullRequest.url,
    };
    const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
    if (!stored.supported) {
      return c.json({ error: "this agent cannot read the attempt's pinned input version" }, 409);
    }
    const workspaceId = attempt.project.workspaceId;
    const commitSha = publication.commitSha;
    const key = JSON.stringify([projectId, attempt.id, commitSha, pullRequest.number]);
    const now = Date.now();
    for (const [old, read] of ciReads) {
      if (now - read.at < CI_STATUS_REUSE_MS && ciReads.size <= CI_STATUS_KEPT) break;
      ciReads.delete(old);
    }
    let read = ciReads.get(key);
    if (!read) {
      // Shared by every request in the window: only the deadline stops it, never one caller leaving.
      const signal = AbortSignal.timeout(CI_STATUS_TIMEOUT_MS);
      const answer = (deps.ciStatus ?? readRepairCiStatus)(
        { projectId, attemptId: attempt.id, input: stored.input, commitSha, pullRequest },
        {
          check: { tokens: deps.tokens(workspaceId), fetch: deps.fetch, signal },
          baseDrift,
          tokens: deps.ciTokens(workspaceId),
          fetch: deps.fetch,
          signal,
        },
      );
      const entry = { at: now, answer, signal };
      ciReads.set(key, entry);
      answer.catch(() => {
        if (ciReads.get(key) === entry) ciReads.delete(key);
      });
      read = entry;
    }
    const signal = read.signal;
    try {
      return c.json(await read.answer);
    } catch (error) {
      console.error(`[Agent] Repair CI status ${attempt.id} failed:`, error);
      const { workflow } = stored.input.recipe;
      return c.json(
        unavailableRepairCiStatus({
          attemptId: attempt.id,
          projectId,
          commitSha: publication.commitSha,
          pullRequest,
          check: {
            workflowPath: workflow.path,
            workflowId: workflow.workflowId,
            jobName: workflow.jobName,
          },
          pinnedBase: stored.input.repository.baseSha,
          reason: signal.aborted ? "deadline" : "agent_error",
          detail: "The agent service could not read the CI status",
          now: new Date(),
        }),
      );
    }
  });

  return route;
}

/** The production dependencies: the database, the web app's tokens and the backend's evidence store. */
export const repairRoute = createRepairRoute({
  db: prisma,
  tokens: (workspaceId) => webAppInstallationTokens(workspaceId),
  publishTokens: (workspaceId) =>
    webAppInstallationTokens(workspaceId, (input, init) => fetch(input, init), "repair_publish"),
  ciTokens: (workspaceId) =>
    webAppInstallationTokens(workspaceId, (input, init) => fetch(input, init), "repair_ci"),
  publishEvidence: (projectId, attemptId) => backendEvidenceStore(projectId, attemptId),
  fetch: (input, init) => fetch(input, init),
  reproduceDeps: ({ projectId, attemptId, tokens, check }) => ({
    check,
    evidence: backendEvidenceStore(projectId, attemptId),
    runtime: {
      source: {
        fetch: (input, init) => fetch(input, init),
        token: async (repository) => (await tokens(repository)).token,
      },
      env: process.env,
      ownerId: INSTANCE,
    },
  }),
  verifyDeps: ({ projectId, attemptId, tokens, check }) => {
    const evidence = backendEvidenceStore(projectId, attemptId);
    const runtime = {
      source: {
        fetch: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
          fetch(input, init),
        token: async (repository: Parameters<InstallationTokenSource>[0]) =>
          (await tokens(repository)).token,
      },
      env: process.env,
      ownerId: INSTANCE,
    };
    return { candidate: { check, runtime, evidence }, verify: { check, runtime, evidence } };
  },
});
