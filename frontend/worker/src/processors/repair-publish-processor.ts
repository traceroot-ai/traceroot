/**
 * Runs one publication of an approved repair under the attempt's `publishing`
 * lease. The worker owns the attempt's state; the agent service writes to GitHub
 * from its host and records each step on the attempt as it goes.
 *
 *   approved awaiting_approval attempt → gates (rollout, agent capability)
 *     → claim: awaiting_approval → publishing (the claim checks the approval binds
 *       the attempt's current result); or a publishing attempt whose lease ran
 *       out → publishing again, to reconcile what its last publisher wrote
 *       → renew the lease on a timer; stop on lease loss
 *         → POST the agent's publish route (system call, lease owner + row version,
 *           `reconcile` once the publication is older than its window)
 *           → published: publishing → published (the store needs the recorded pull request)
 *           → blocked: publishing → blocked with the agent's reason
 *           → retry, an unreachable agent or a deadline: nothing is applied
 *
 * A write may have happened whenever the outcome is unknown, so it is never
 * recorded as blocked: the lease lapses, the dispatch tick enqueues the attempt
 * again (whether or not repairs are on) and the next claim reconciles. An answer
 * this worker cannot use blocks the attempt only while nothing reachable was
 * written (no commit is recorded yet).
 */
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { Worker, type Job } from "bullmq";
import { prisma } from "@traceroot/core";
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import {
  agentSupportsRepair,
  claimRepairAttemptLease,
  isRepairLeaseLive,
  parseStoredRepairPublication,
  readRepairEvidence,
  renewRepairAttemptLease,
  repairAttemptsEnabledFor,
  repairCancelRequested,
  REPAIR_AGENT_PROTOCOL,
  REPAIR_CAPABILITIES_PATH,
  REPAIR_PUBLISH_MAX_AGE_MS,
  REPAIR_PUBLISH_MAX_DEADLINE_MS,
  REPAIR_PUBLISH_OPERATION,
  RepairPublishAnswerSchema,
  RepairReasonCodeSchema,
  transitionRepairAttempt,
  type RepairPublishMode,
} from "@traceroot/core/repair-attempts";
import {
  REPAIR_AGENT_ABORT_SLACK_MS,
  REPAIR_LEASE_RENEW_MS,
  REPAIR_LEASE_TTL_MS,
  REPAIR_PUBLISH_CONCURRENCY,
} from "../repairs/config.js";
import { createRedisConnection } from "../queues/repair-reproduce-queue.js";
import { REPAIR_PUBLISH_QUEUE, type RepairPublishJob } from "../queues/repair-publish-queue.js";
import type { ReproductionDeps } from "./repair-reproduce-processor.js";

const log = (message: string) => console.log(`[Repairs] ${message}`);

/** What the processor needs; the same shape as a reproduction's. */
export type PublicationDeps = ReproductionDeps;

export function defaultPublicationDeps(): PublicationDeps {
  const instance = `${hostname()}:${process.pid}`.slice(0, 64);
  return {
    db: prisma,
    claim: claimRepairAttemptLease,
    transition: transitionRepairAttempt,
    renew: renewRepairAttemptLease,
    cancelRequested: repairCancelRequested,
    readEvidence: async (params) => (await readRepairEvidence(params)).bytes,
    fetch: (input, init) => fetch(input, init),
    agentUrl: process.env.AGENT_SERVICE_URL || "http://localhost:8100",
    env: process.env,
    now: () => new Date(),
    owner: () => `worker:${instance}:${randomUUID()}`,
    timeoutMs: REPAIR_PUBLISH_MAX_DEADLINE_MS,
    leaseTtlMs: REPAIR_LEASE_TTL_MS,
    renewEveryMs: REPAIR_LEASE_RENEW_MS,
  };
}

export type PublicationRun =
  | { status: "skipped" | "taken" | "lease_lost" | "stale" | "left_to_reconcile" }
  | { status: "blocked_before_claim"; reason: string }
  | { status: "finished"; state: "published" | "blocked"; reason: string | null };

/** Whether the agent service advertises publication (the dispatch tick asks too). */
export async function agentCanPublish(
  deps: Pick<PublicationDeps, "fetch" | "agentUrl">,
): Promise<boolean> {
  const res = await deps.fetch(`${deps.agentUrl}${REPAIR_CAPABILITIES_PATH}`, {
    headers: agentRequestHeaders({ system: true }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return false;
  if (!res.ok)
    throw new Error(`The agent service answered HTTP ${res.status} for its capabilities`);
  return agentSupportsRepair(await res.json(), REPAIR_PUBLISH_OPERATION);
}

export async function processRepairPublication(
  job: RepairPublishJob,
  deps: PublicationDeps = defaultPublicationDeps(),
): Promise<PublicationRun> {
  const { attemptId, projectId } = job;
  const where = { id: attemptId, projectId, project: { deleteTime: null } };
  const attempt = await deps.db.repairAttempt.findFirst({
    where,
    select: {
      state: true,
      rowVersion: true,
      leaseOwner: true,
      leaseExpiresAt: true,
      approvedAt: true,
      lastStateChangeAt: true,
    },
  });
  if (!attempt) return { status: "skipped" };

  let mode: RepairPublishMode;
  if (attempt.state === "awaiting_approval") {
    // A new publication needs the member's approval and the project in the rollout.
    if (attempt.approvedAt === null) return { status: "skipped" };
    if (!repairAttemptsEnabledFor(projectId, deps.env)) return { status: "skipped" };
    const blockApproved = async (reason: string): Promise<PublicationRun> => {
      const moved = await deps.transition(deps.db, {
        projectId,
        attemptId,
        expectedRowVersion: attempt.rowVersion,
        to: "blocked",
        reason,
        now: deps.now(),
      });
      if (!moved.ok) return { status: "taken" };
      log(`attempt=${attemptId} blocked before publication: ${reason}`);
      return { status: "blocked_before_claim", reason };
    };
    if (!(await agentCanPublish(deps))) return blockApproved("agent_unsupported");
    mode = "publish";
  } else if (attempt.state === "publishing") {
    // A publication whose publisher went away, reconciled whatever the rollout says.
    if (isRepairLeaseLive(attempt, deps.now())) return { status: "skipped" };
    if (!(await agentCanPublish(deps))) return { status: "skipped" };
    const age = deps.now().getTime() - attempt.lastStateChangeAt.getTime();
    mode = age > REPAIR_PUBLISH_MAX_AGE_MS ? "reconcile" : "publish";
  } else {
    return { status: "skipped" };
  }

  const owner = deps.owner();
  const claimed = await deps.claim(deps.db, {
    projectId,
    attemptId,
    expectedRowVersion: attempt.rowVersion,
    to: "publishing",
    owner,
    ttlMs: deps.leaseTtlMs,
    now: deps.now(),
  });
  if (!claimed.ok && claimed.reason === "not_ready" && attempt.state === "awaiting_approval") {
    // The approval no longer binds the result, or its evidence expired: nothing was written.
    const reason = (claimed.blockers ?? []).find(
      (b) => RepairReasonCodeSchema.safeParse(b).success,
    );
    const moved = await deps.transition(deps.db, {
      projectId,
      attemptId,
      expectedRowVersion: attempt.rowVersion,
      to: "blocked",
      reason: reason ?? "not_ready",
      now: deps.now(),
    });
    return moved.ok
      ? { status: "blocked_before_claim", reason: reason ?? "not_ready" }
      : { status: "taken" };
  }
  if (!claimed.ok) return { status: "taken" };
  const rowVersion = claimed.attempt.rowVersion;
  let leaseUntil = claimed.attempt.leaseExpiresAt?.getTime() ?? 0;
  log(`attempt=${attemptId} publishing (${mode}, lease ${owner})`);

  const stop = new AbortController();
  let leaseLost = false;
  const watch = async () => {
    try {
      const renewed = await deps.renew(deps.db, {
        projectId,
        attemptId,
        owner,
        ttlMs: deps.leaseTtlMs,
        now: deps.now(),
      });
      if (!renewed.ok) {
        leaseLost = true;
        stop.abort("lease_lost");
        return;
      }
      leaseUntil = renewed.leaseExpiresAt.getTime();
    } catch (error) {
      console.error(`[Repairs] attempt=${attemptId} lease watch failed:`, error);
      if (deps.now().getTime() >= leaseUntil) {
        leaseLost = true;
        stop.abort("lease_lost");
      }
    }
  };
  const timer = setInterval(() => void watch(), deps.renewEveryMs);

  /** Whether anything reachable on GitHub may exist: a branch needs a recorded commit. */
  const wroteNothingReachable = async () => {
    const row = await deps.db.repairAttempt.findFirst({ where, select: { publication: true } });
    return !parseStoredRepairPublication(row?.publication)?.commitSha;
  };
  const leaveToReconcile = (why: string): PublicationRun => {
    log(`attempt=${attemptId} publication outcome unknown (${why}); the next claim reconciles it`);
    return { status: "left_to_reconcile" };
  };
  /** An answer this worker cannot use: blocked only while nothing reachable was written. */
  const unusable = async (reason: string): Promise<{ to: "blocked"; reason: string } | null> =>
    (await wroteNothingReachable()) ? { to: "blocked", reason } : null;

  let verdict: { to: "published" | "blocked"; reason: string | null } | null;
  try {
    const res = await deps.fetch(
      `${deps.agentUrl}/api/v1/projects/${encodeURIComponent(projectId)}/repair-attempts/${encodeURIComponent(attemptId)}/publish`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...agentRequestHeaders({ system: true }) },
        body: JSON.stringify({
          protocol: REPAIR_AGENT_PROTOCOL,
          leaseOwner: owner,
          rowVersion,
          deadlineMs: deps.timeoutMs,
          mode,
        }),
        signal: AbortSignal.any([
          stop.signal,
          AbortSignal.timeout(deps.timeoutMs + REPAIR_AGENT_ABORT_SLACK_MS),
        ]),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      log(`attempt=${attemptId} agent refused with HTTP ${res.status}: ${text.slice(0, 300)}`);
      verdict = await unusable("agent_refused");
    } else {
      const parsed = RepairPublishAnswerSchema.safeParse(await res.json().catch(() => null));
      const answer = parsed.success ? parsed.data : null;
      if (!answer) {
        verdict = await unusable("agent_answer_invalid");
      } else if (
        answer.attemptId !== attemptId ||
        answer.projectId !== projectId ||
        answer.leaseOwner !== owner ||
        answer.rowVersion !== rowVersion
      ) {
        verdict = await unusable("agent_answer_mismatch");
      } else if (answer.outcome === "retry") {
        verdict = null;
      } else if (answer.outcome === "blocked") {
        verdict = { to: "blocked", reason: answer.reason ?? "agent_blocked" };
      } else {
        verdict = { to: "published", reason: null };
      }
    }
  } catch (error) {
    if (leaseLost) {
      log(`attempt=${attemptId} lost its lease; nothing is applied`);
      return { status: "lease_lost" };
    }
    console.error(`[Repairs] attempt=${attemptId} agent call failed:`, error);
    return leaveToReconcile("agent unreachable or past its deadline");
  } finally {
    clearInterval(timer);
  }
  if (leaseLost) return { status: "lease_lost" };
  if (!verdict) return leaveToReconcile("the agent asked to retry");

  const moved = await deps.transition(deps.db, {
    projectId,
    attemptId,
    expectedRowVersion: rowVersion,
    to: verdict.to,
    reason: verdict.reason,
    leaseOwner: owner,
    now: deps.now(),
  });
  if (!moved.ok && moved.reason === "not_ready") {
    // Published, but the pull request is not recorded: read again by the next claim.
    return leaveToReconcile("the pull request is not recorded");
  }
  if (!moved.ok) {
    log(`attempt=${attemptId} result not applied (${moved.reason})`);
    return { status: "stale" };
  }
  log(`attempt=${attemptId} ${verdict.to}${verdict.reason ? ` (${verdict.reason})` : ""}`);
  return { status: "finished", state: verdict.to, reason: verdict.reason };
}

export function startRepairPublishWorker(): Worker<RepairPublishJob> {
  const worker = new Worker<RepairPublishJob>(
    REPAIR_PUBLISH_QUEUE,
    async (job: Job<RepairPublishJob>) => {
      await processRepairPublication(job.data);
    },
    { connection: createRedisConnection(), concurrency: REPAIR_PUBLISH_CONCURRENCY },
  );
  worker.on("failed", (job, err) => {
    console.error(`[Repairs] Job ${job?.id} failed:`, err.message);
  });
  return worker;
}
