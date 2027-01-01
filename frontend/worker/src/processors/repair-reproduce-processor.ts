/**
 * Runs one repair reproduction. The worker owns the attempt's state; the agent
 * service owns the sandbox.
 *
 *   pending attempt → gates (rollout, age, input, retained original case, agent capability)
 *     → claim the lease: pending → reproducing (compare-and-set; one worker wins)
 *       → renew the lease on a timer; stop on lease loss (or no renewal before the
 *         last one runs out), a member's cancel or rollout off
 *         → POST the agent's reproduce route (system call, lease owner + row version)
 *           → check the answer names this attempt, project, lease and row version
 *             → re-derive the verdict from the retained run files
 *               → reproducing → reproduced | not_reproduced | blocked (compare-and-set;
 *                 a cancel recorded meanwhile makes it blocked as cancelled)
 *
 * Nothing is applied from an answer this worker cannot tie to its own claim, and a
 * worker that lost the lease applies nothing. A crash leaves the lease to expire;
 * the dispatch tick then interrupts the attempt.
 */
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { Worker, type Job } from "bullmq";
import { prisma } from "@traceroot/core";
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import {
  agentSupportsRepair,
  claimRepairAttemptLease,
  evaluateReproductionProof,
  parseOriginalCaseJsonl,
  parseStoredRepairInput,
  readRepairEvidence,
  renewRepairAttemptLease,
  repairAttemptsEnabledFor,
  repairCancelRequested,
  REPAIR_AGENT_PROTOCOL,
  REPAIR_CANCELLED_REASON,
  REPAIR_CAPABILITIES_PATH,
  REPAIR_REPRODUCE_OPERATION,
  RepairReasonCodeSchema,
  RepairReproduceAnswerSchema,
  transitionRepairAttempt,
  type RepairEvidenceKind,
  type RepairReproduceAnswer,
} from "@traceroot/core/repair-attempts";
import {
  pendingBlockReason,
  REPAIR_AGENT_ABORT_SLACK_MS,
  REPAIR_LEASE_RENEW_MS,
  REPAIR_LEASE_TTL_MS,
  REPAIR_ORIGINAL_CASE_GRACE_MS,
  repairReproduceConcurrency,
  repairReproduceTimeoutMs,
} from "../repairs/config.js";
import {
  createRedisConnection,
  REPAIR_REPRODUCE_QUEUE,
  type RepairReproduceJob,
} from "../queues/repair-reproduce-queue.js";

const log = (message: string) => console.log(`[Repairs] ${message}`);

type Db = typeof prisma;

/** What the processor needs; tests replace the store, the agent and the clock. */
export interface ReproductionDeps {
  db: Db;
  claim: typeof claimRepairAttemptLease;
  transition: typeof transitionRepairAttempt;
  renew: typeof renewRepairAttemptLease;
  cancelRequested: typeof repairCancelRequested;
  readEvidence: (params: {
    projectId: string;
    attemptId: string;
    kind: RepairEvidenceKind;
    sha256: string;
  }) => Promise<Uint8Array>;
  fetch: typeof fetch;
  agentUrl: string;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  owner: () => string;
  timeoutMs: number;
  leaseTtlMs: number;
  renewEveryMs: number;
}

export function defaultReproductionDeps(): ReproductionDeps {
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
    timeoutMs: repairReproduceTimeoutMs(),
    leaseTtlMs: REPAIR_LEASE_TTL_MS,
    renewEveryMs: REPAIR_LEASE_RENEW_MS,
  };
}

/** What became of one job, for logs and tests. */
export type ReproductionRun =
  | { status: "skipped" | "waiting" | "taken" | "lease_lost" | "stale" }
  | { status: "blocked_before_claim"; reason: string }
  | {
      status: "finished";
      state: "reproduced" | "not_reproduced" | "blocked";
      reason: string | null;
    };

type Verdict = { to: "reproduced" | "not_reproduced" | "blocked"; reason: string | null };

const blocked = (reason: string): Verdict => ({ to: "blocked", reason });

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

async function agentCapable(deps: ReproductionDeps): Promise<boolean> {
  const res = await deps.fetch(`${deps.agentUrl}${REPAIR_CAPABILITIES_PATH}`, {
    headers: agentRequestHeaders({ system: true }),
    signal: AbortSignal.timeout(15_000),
  });
  // An agent built before repairs has no such route: unavailable, never a fallback.
  if (res.status === 404) return false;
  if (!res.ok)
    throw new Error(`The agent service answered HTTP ${res.status} for its capabilities`);
  // An unreadable answer throws, like an outage: the attempt stays pending and is retried.
  return agentSupportsRepair(await res.json(), REPAIR_REPRODUCE_OPERATION);
}

/**
 * The verdict an answer supports, or blocked when it cannot be trusted: it must be
 * for this claim, and a reproduced or not-reproduced outcome must be what the
 * retained run files themselves say.
 */
async function verdictOf(
  answer: RepairReproduceAnswer,
  claim: { attemptId: string; projectId: string; owner: string; rowVersion: number },
  context: { originalCaseSha256: string; harnessVersion: string },
  deps: ReproductionDeps,
): Promise<Verdict> {
  if (
    answer.attemptId !== claim.attemptId ||
    answer.projectId !== claim.projectId ||
    answer.leaseOwner !== claim.owner ||
    answer.rowVersion !== claim.rowVersion
  ) {
    return blocked("agent_answer_mismatch");
  }
  if (answer.outcome === "blocked") {
    return blocked(
      RepairReasonCodeSchema.safeParse(answer.reason).success ? answer.reason! : "agent_blocked",
    );
  }
  const run = answer.evidence.reproduction_run;
  const cases = answer.evidence.reproduction_cases;
  if (!run || !cases) return blocked("proof_missing");
  const read = (kind: RepairEvidenceKind, sha256: string) =>
    deps.readEvidence({ projectId: claim.projectId, attemptId: claim.attemptId, kind, sha256 });
  let runJson: Uint8Array;
  let casesJsonl: Uint8Array;
  let caseBytes: Uint8Array;
  try {
    [runJson, casesJsonl, caseBytes] = await Promise.all([
      read("reproduction_run", run.sha256),
      read("reproduction_cases", cases.sha256),
      read("original_case", context.originalCaseSha256),
    ]);
  } catch {
    return blocked("evidence_unavailable");
  }
  const originalCase = parseOriginalCaseJsonl(caseBytes);
  if (!originalCase) return blocked("original_case_invalid");
  const proof = evaluateReproductionProof({
    runJson,
    casesJsonl,
    originalCase,
    harnessVersion: context.harnessVersion,
  });
  if (proof.outcome !== answer.outcome) return blocked("proof_mismatch");
  return { to: proof.outcome, reason: proof.reason };
}

export async function processRepairReproduction(
  job: RepairReproduceJob,
  deps: ReproductionDeps = defaultReproductionDeps(),
): Promise<ReproductionRun> {
  const { attemptId, projectId } = job;
  const attempt = await deps.db.repairAttempt.findFirst({
    where: { id: attemptId, projectId, project: { deleteTime: null } },
    select: {
      state: true,
      rowVersion: true,
      createTime: true,
      input: true,
      inputVersion: true,
      receipts: { select: { kind: true, sha256: true, expiredAt: true } },
    },
  });
  // A finished, running or vanished attempt: another worker had it, or nothing to do.
  if (!attempt || attempt.state !== "pending") return { status: "skipped" };

  const now = deps.now();
  const blockPending = async (reason: string): Promise<ReproductionRun> => {
    const moved = await deps.transition(deps.db, {
      projectId,
      attemptId,
      expectedRowVersion: attempt.rowVersion,
      to: "blocked",
      reason,
      now,
    });
    if (!moved.ok) return { status: "taken" };
    log(`attempt=${attemptId} blocked before reproduction: ${reason}`);
    return { status: "blocked_before_claim", reason };
  };

  const pendingReason = pendingBlockReason(
    { projectId, createTime: attempt.createTime },
    deps.env,
    now,
  );
  if (pendingReason) return blockPending(pendingReason);
  const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
  if (!stored.supported) return blockPending("input_unsupported");
  const { input } = stored;
  const caseReceipt = attempt.receipts.find(
    (r) =>
      r.kind === "original_case" &&
      r.sha256 === input.originalAssertion.casesSha256 &&
      r.expiredAt === null,
  );
  if (!caseReceipt) {
    // The start writes the case right after creating the attempt; give it a moment.
    if (now.getTime() - attempt.createTime.getTime() < REPAIR_ORIGINAL_CASE_GRACE_MS) {
      return { status: "waiting" };
    }
    return blockPending("original_case_missing");
  }
  // A network failure here throws: the attempt stays pending and the tick retries it.
  if (!(await agentCapable(deps))) return blockPending("agent_unsupported");

  const owner = deps.owner();
  const claimed = await deps.claim(deps.db, {
    projectId,
    attemptId,
    expectedRowVersion: attempt.rowVersion,
    to: "reproducing",
    owner,
    ttlMs: deps.leaseTtlMs,
    now: deps.now(),
  });
  // The trace retention was shortened since the start: the case is gone, or about to be.
  if (!claimed.ok && claimed.reason === "not_ready") return blockPending("evidence_expired");
  if (!claimed.ok) return { status: "taken" };
  const rowVersion = claimed.attempt.rowVersion;
  // The lease is ours until the last expiry the store confirmed, and no longer.
  let leaseUntil = claimed.attempt.leaseExpiresAt?.getTime() ?? 0;
  log(`attempt=${attemptId} reproducing (lease ${owner})`);

  // Hold the lease while the agent works; stop on its loss, a cancel or rollout off.
  const stop = new AbortController();
  const stopped: { reason: "lease_lost" | "cancelled" | "repairs_disabled" | null } = {
    reason: null,
  };
  const halt = (reason: NonNullable<typeof stopped.reason>) => {
    if (stopped.reason) return;
    stopped.reason = reason;
    stop.abort(reason);
  };
  const watch = async () => {
    try {
      const renewed = await deps.renew(deps.db, {
        projectId,
        attemptId,
        owner,
        ttlMs: deps.leaseTtlMs,
        now: deps.now(),
      });
      if (!renewed.ok) return halt("lease_lost");
      leaseUntil = renewed.leaseExpiresAt.getTime();
      if (await deps.cancelRequested(deps.db, { projectId, attemptId })) return halt("cancelled");
      if (!repairAttemptsEnabledFor(projectId, deps.env)) return halt("repairs_disabled");
    } catch (error) {
      console.error(`[Repairs] attempt=${attemptId} lease watch failed:`, error);
      // Unable to renew: once the last confirmed lease runs out, the attempt is not ours.
      if (deps.now().getTime() >= leaseUntil) halt("lease_lost");
    }
  };
  const timer = setInterval(() => void watch(), deps.renewEveryMs);
  await watch();

  let verdict: Verdict;
  try {
    if (stop.signal.aborted) throw new DOMException("stopped", "AbortError");
    const res = await deps.fetch(
      `${deps.agentUrl}/api/v1/projects/${encodeURIComponent(projectId)}/repair-attempts/${encodeURIComponent(attemptId)}/reproduce`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...agentRequestHeaders({ system: true }) },
        body: JSON.stringify({
          protocol: REPAIR_AGENT_PROTOCOL,
          leaseOwner: owner,
          rowVersion,
          deadlineMs: deps.timeoutMs,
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
      verdict = blocked("agent_refused");
    } else {
      const parsed = RepairReproduceAnswerSchema.safeParse(await res.json().catch(() => null));
      verdict = parsed.success
        ? await verdictOf(
            parsed.data,
            { attemptId, projectId, owner, rowVersion },
            {
              originalCaseSha256: input.originalAssertion.casesSha256,
              harnessVersion: input.recipe.harness.version,
            },
            deps,
          )
        : blocked("agent_answer_invalid");
      // Stopped while the answer was being checked: the same as stopped before it came.
      stop.signal.throwIfAborted();
    }
  } catch (error) {
    if (stopped.reason === "lease_lost") {
      log(`attempt=${attemptId} lost its lease; nothing is applied`);
      return { status: "lease_lost" };
    }
    if (stopped.reason) {
      verdict = blocked(stopped.reason === "cancelled" ? REPAIR_CANCELLED_REASON : stopped.reason);
    } else if (isAbort(error)) verdict = blocked("deadline");
    else {
      console.error(`[Repairs] attempt=${attemptId} agent call failed:`, error);
      verdict = blocked("agent_unreachable");
    }
  } finally {
    clearInterval(timer);
  }

  const finish = (to: Verdict["to"], reason: string | null, expectedRowVersion = rowVersion) =>
    deps.transition(deps.db, {
      projectId,
      attemptId,
      expectedRowVersion,
      to,
      reason,
      leaseOwner: owner,
      now: deps.now(),
    });
  let moved = await finish(verdict.to, verdict.reason);
  if (!moved.ok && moved.reason === "cancel_requested") {
    // A member cancelled after the last lease watch: the stage ends cancelled.
    verdict = blocked(REPAIR_CANCELLED_REASON);
    moved = await finish(verdict.to, verdict.reason);
  }
  if (!moved.ok && moved.reason === "stale") {
    // The retention sweep expires a running attempt's evidence under a new row version
    // and leaves its lease alone, so the stage is still this worker's to end.
    const now = await deps.db.repairAttempt.findFirst({
      where: { id: attemptId, projectId, project: { deleteTime: null } },
      select: { rowVersion: true, leaseOwner: true, evidenceExpiredAt: true },
    });
    if (now?.leaseOwner === owner && now.evidenceExpiredAt !== null) {
      verdict = blocked("evidence_expired");
      moved = await finish(verdict.to, verdict.reason, now.rowVersion);
    }
  }
  if (!moved.ok) {
    // The lease ran out or the attempt changed under us: an out-of-date result.
    log(`attempt=${attemptId} result not applied (${moved.reason})`);
    return { status: "stale" };
  }
  // The store says `cancelled` for any blocked outcome once a member cancelled.
  const reason = moved.attempt.stateReason;
  log(`attempt=${attemptId} ${verdict.to}${reason ? ` (${reason})` : ""}`);
  return { status: "finished", state: verdict.to, reason };
}

export function startRepairReproduceWorker(): Worker<RepairReproduceJob> {
  const worker = new Worker<RepairReproduceJob>(
    REPAIR_REPRODUCE_QUEUE,
    async (job: Job<RepairReproduceJob>) => {
      await processRepairReproduction(job.data);
    },
    { connection: createRedisConnection(), concurrency: repairReproduceConcurrency() },
  );
  worker.on("failed", (job, err) => {
    console.error(`[Repairs] Job ${job?.id} failed:`, err.message);
  });
  return worker;
}
