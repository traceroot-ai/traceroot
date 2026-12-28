/**
 * Runs one repair verification: a bounded candidate and its fresh verification,
 * under one `verifying` lease. The worker owns the attempt's state; the agent
 * service owns the sandboxes and the controller.
 *
 *   reproduced attempt → gates (rollout, input, agent capability)
 *     → claim the lease: reproduced → verifying (compare-and-set; one worker wins)
 *       → renew the lease on a timer; stop on lease loss, a member's cancel or rollout off
 *         → POST the agent's verify route (system call, lease owner + row version)
 *           → check the answer names this attempt, project, lease and row version
 *             → for `verified`: every sealed receipt is stored with the answer's digest,
 *               both verdicts judged again from the retained bytes, the seal recomputed
 *               → verifying → verified | blocked (compare-and-set; a cancel recorded
 *                 meanwhile makes it blocked as cancelled)
 *
 * Nothing is applied from an answer this worker cannot tie to its own claim, and
 * the agent's narrative never stands in for the retained files. A crash leaves the
 * lease to expire; the dispatch tick then interrupts the attempt.
 */
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { Worker, type Job } from "bullmq";
import { prisma } from "@traceroot/core";
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import {
  agentSupportsRepair,
  claimRepairAttemptLease,
  judgeRepairVerification,
  parseOriginalCaseJsonl,
  parseStoredRepairInput,
  readRepairEvidence,
  renewRepairAttemptLease,
  repairAttemptsEnabledFor,
  repairCancelRequested,
  repairVerificationSeal,
  REPAIR_AGENT_PROTOCOL,
  REPAIR_CANCELLED_REASON,
  REPAIR_CAPABILITIES_PATH,
  REPAIR_SEALED_EVIDENCE,
  REPAIR_VERIFY_OPERATION,
  RepairReasonCodeSchema,
  RepairVerifyAnswerSchema,
  transitionRepairAttempt,
  type RepairAttemptInputV1,
  type RepairEvidenceKind,
  type RepairVerifyAnswer,
  type SealedReceipt,
} from "@traceroot/core/repair-attempts";
import {
  REPAIR_AGENT_ABORT_SLACK_MS,
  REPAIR_LEASE_RENEW_MS,
  REPAIR_LEASE_TTL_MS,
  repairVerifyConcurrency,
  repairVerifyTimeoutMs,
} from "../repairs/config.js";
import { createRedisConnection } from "../queues/repair-reproduce-queue.js";
import { REPAIR_VERIFY_QUEUE, type RepairVerifyJob } from "../queues/repair-verify-queue.js";
import type { ReproductionDeps } from "./repair-reproduce-processor.js";

const log = (message: string) => console.log(`[Repairs] ${message}`);

/** What the processor needs; the same shape as a reproduction's. */
export type VerificationDeps = ReproductionDeps;

export function defaultVerificationDeps(): VerificationDeps {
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
    timeoutMs: repairVerifyTimeoutMs(),
    leaseTtlMs: REPAIR_LEASE_TTL_MS,
    renewEveryMs: REPAIR_LEASE_RENEW_MS,
  };
}

export type VerificationRun =
  | { status: "skipped" | "taken" | "lease_lost" | "stale" }
  | { status: "blocked_before_claim"; reason: string }
  | { status: "finished"; state: "verified" | "blocked"; reason: string | null };

type Verdict = { to: "verified" | "blocked"; reason: string | null };
const blocked = (reason: string): Verdict => ({ to: "blocked", reason });

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

async function agentCanVerify(deps: VerificationDeps): Promise<boolean> {
  const res = await deps.fetch(`${deps.agentUrl}${REPAIR_CAPABILITIES_PATH}`, {
    headers: agentRequestHeaders({ system: true }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return false;
  if (!res.ok)
    throw new Error(`The agent service answered HTTP ${res.status} for its capabilities`);
  return agentSupportsRepair(await res.json(), REPAIR_VERIFY_OPERATION);
}

/**
 * The verdict an answer supports. A verified answer must be for this claim, name
 * exactly the sealed receipts the attempt now holds, pass both verdicts again on
 * the retained bytes, and carry the seal those receipts give.
 */
async function verdictOf(
  answer: RepairVerifyAnswer,
  claim: { attemptId: string; projectId: string; owner: string; rowVersion: number },
  input: RepairAttemptInputV1,
  deps: VerificationDeps,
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
  const row = await deps.db.repairAttempt.findFirst({
    where: { id: claim.attemptId, projectId: claim.projectId, project: { deleteTime: null } },
    select: {
      inputSha256: true,
      receipts: {
        select: { kind: true, sha256: true, sizeBytes: true, exitCode: true, expiredAt: true },
      },
    },
  });
  if (!row) return blocked("proof_missing");
  const sealed = {} as Record<(typeof REPAIR_SEALED_EVIDENCE)[number], SealedReceipt>;
  for (const kind of REPAIR_SEALED_EVIDENCE) {
    const named = answer.evidence[kind];
    const stored = row.receipts.filter((r) => r.kind === kind && r.expiredAt === null);
    if (!named || stored.length !== 1 || stored[0].sha256 !== named.sha256)
      return blocked("proof_missing");
    sealed[kind] = {
      sha256: stored[0].sha256,
      sizeBytes: stored[0].sizeBytes,
      exitCode: stored[0].exitCode,
    };
  }
  const read = (kind: RepairEvidenceKind, sha256: string) =>
    deps.readEvidence({ projectId: claim.projectId, attemptId: claim.attemptId, kind, sha256 });
  let bytes: Uint8Array[];
  try {
    bytes = await Promise.all([
      read("original_case", input.originalAssertion.casesSha256),
      read("baseline_cases", input.reviewedBaseline.casesSha256),
      read("verification_run", sealed.verification_run.sha256),
      read("verification_cases", sealed.verification_cases.sha256),
      read("gate_output", sealed.gate_output.sha256),
      read("gate_run", sealed.gate_run.sha256),
      read("gate_cases", sealed.gate_cases.sha256),
    ]);
  } catch {
    return blocked("evidence_unavailable");
  }
  const [
    caseBytes,
    baselineCases,
    verificationRun,
    verificationCases,
    gateOutput,
    gateRun,
    gateCases,
  ] = bytes;
  const originalCase = parseOriginalCaseJsonl(caseBytes);
  if (!originalCase) return blocked("original_case_invalid");
  const verdict = judgeRepairVerification({
    originalCase,
    harnessVersion: input.recipe.harness.version,
    verification: { runJson: verificationRun, casesJsonl: verificationCases },
    gate: {
      exitCode: sealed.gate_output.exitCode,
      stdout: gateOutput,
      runJson: gateRun,
      casesJsonl: gateCases,
    },
    baselineCasesJsonl: baselineCases,
  });
  if (verdict.status !== "verified") return blocked("proof_mismatch");
  const seal = repairVerificationSeal({
    attemptId: claim.attemptId,
    baseSha: input.repository.baseSha,
    inputSha256: row.inputSha256,
    receipts: sealed,
    verdicts: { original: "passed", healthy: "passed" },
  });
  if (seal !== answer.seal) return blocked("seal_mismatch");
  return { to: "verified", reason: null };
}

export async function processRepairVerification(
  job: RepairVerifyJob,
  deps: VerificationDeps = defaultVerificationDeps(),
): Promise<VerificationRun> {
  const { attemptId, projectId } = job;
  const attempt = await deps.db.repairAttempt.findFirst({
    where: { id: attemptId, projectId, project: { deleteTime: null } },
    select: { state: true, rowVersion: true, input: true, inputVersion: true },
  });
  if (!attempt || attempt.state !== "reproduced") return { status: "skipped" };
  // Off for the project: it stays reproduced, as the switch leaves every stage.
  if (!repairAttemptsEnabledFor(projectId, deps.env)) return { status: "skipped" };

  const blockReproduced = async (reason: string): Promise<VerificationRun> => {
    const moved = await deps.transition(deps.db, {
      projectId,
      attemptId,
      expectedRowVersion: attempt.rowVersion,
      to: "blocked",
      reason,
      now: deps.now(),
    });
    if (!moved.ok) return { status: "taken" };
    log(`attempt=${attemptId} blocked before verification: ${reason}`);
    return { status: "blocked_before_claim", reason };
  };
  const stored = parseStoredRepairInput(attempt.input, attempt.inputVersion);
  if (!stored.supported) return blockReproduced("input_unsupported");
  if (!(await agentCanVerify(deps))) return blockReproduced("agent_unsupported");

  const owner = deps.owner();
  const claimed = await deps.claim(deps.db, {
    projectId,
    attemptId,
    expectedRowVersion: attempt.rowVersion,
    to: "verifying",
    owner,
    ttlMs: deps.leaseTtlMs,
    now: deps.now(),
  });
  if (!claimed.ok && claimed.reason === "not_ready") return blockReproduced("evidence_expired");
  if (!claimed.ok) return { status: "taken" };
  const rowVersion = claimed.attempt.rowVersion;
  let leaseUntil = claimed.attempt.leaseExpiresAt?.getTime() ?? 0;
  log(`attempt=${attemptId} verifying (lease ${owner})`);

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
      if (deps.now().getTime() >= leaseUntil) halt("lease_lost");
    }
  };
  const timer = setInterval(() => void watch(), deps.renewEveryMs);
  await watch();

  let verdict: Verdict;
  try {
    if (stop.signal.aborted) throw new DOMException("stopped", "AbortError");
    const res = await deps.fetch(
      `${deps.agentUrl}/api/v1/projects/${encodeURIComponent(projectId)}/repair-attempts/${encodeURIComponent(attemptId)}/verify`,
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
      const parsed = RepairVerifyAnswerSchema.safeParse(await res.json().catch(() => null));
      verdict = parsed.success
        ? await verdictOf(
            parsed.data,
            { attemptId, projectId, owner, rowVersion },
            stored.input,
            deps,
          )
        : blocked("agent_answer_invalid");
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
    verdict = blocked(REPAIR_CANCELLED_REASON);
    moved = await finish(verdict.to, verdict.reason);
  }
  if (!moved.ok && moved.reason === "stale") {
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
    log(`attempt=${attemptId} result not applied (${moved.reason})`);
    return { status: "stale" };
  }
  const reason = moved.attempt.stateReason;
  log(`attempt=${attemptId} ${verdict.to}${reason ? ` (${reason})` : ""}`);
  return { status: "finished", state: verdict.to, reason };
}

export function startRepairVerifyWorker(): Worker<RepairVerifyJob> {
  const worker = new Worker<RepairVerifyJob>(
    REPAIR_VERIFY_QUEUE,
    async (job: Job<RepairVerifyJob>) => {
      await processRepairVerification(job.data);
    },
    { connection: createRedisConnection(), concurrency: repairVerifyConcurrency() },
  );
  worker.on("failed", (job, err) => {
    console.error(`[Repairs] Job ${job?.id} failed:`, err.message);
  });
  return worker;
}
