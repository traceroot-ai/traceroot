/** Managed judgment only. This module deliberately has no finding/Signal/RCA writer. */
import { Worker, type Job } from "bullmq";
import { prisma, Prisma, priceReportedCall } from "@traceroot/core";
import {
  assertReplayConfigurationSupported,
  hashReplayConfiguration,
  hashReplayValue,
  parseReplayEvidence,
} from "@traceroot/core/detector-replay";
import { runDetectionForTrace, type EvalResult } from "../detection/sandbox-eval.js";
import { buildJudgeInput } from "../detection/judge-input.js";
import { createRedisConnection } from "../queues/detector-run-queue.js";

export const DETECTOR_REPLAY_QUEUE = "detector-replay";
export interface DetectorReplayJob {
  replayId: string;
}

interface Dependencies {
  db: typeof prisma;
  judge: typeof runDetectionForTrace;
  now: () => Date;
}

const defaults: Dependencies = { db: prisma, judge: runDetectionForTrace, now: () => new Date() };

export async function priceReplayInference(result: EvalResult): Promise<number | null> {
  if (result.skipCostFallback || !result.inferenceModel || !result.inferenceCalls.length) {
    return Number.isFinite(result.inferenceCost) && result.inferenceCost >= 0
      ? result.inferenceCost
      : null;
  }
  try {
    let total = 0;
    for (const call of result.inferenceCalls)
      total += await priceReportedCall(result.inferenceModel, call);
    return Number.isFinite(total) && total >= 0 ? total : null;
  } catch {
    // Unknown price remains null in the durable accounting record, never invented as zero.
    return result.inferenceCost > 0 ? result.inferenceCost : null;
  }
}

/** Preserve known provider usage even if evidence was deleted or a claim was interrupted. */
async function settleUsage(
  tx: Prisma.TransactionClient,
  caseId: string,
  result: EvalResult | null,
  outcome: "completed" | "pre_call" | "unknown",
  pricedCost?: number | null,
) {
  await tx.$queryRaw`SELECT id FROM detector_replay_usage WHERE case_id = ${caseId} FOR UPDATE`;
  const usage = await tx.detectorReplayUsage.findUnique({ where: { caseId } });
  if (!usage || usage.state === "known" || usage.state === "released") return;
  if (!result) {
    await tx.detectorReplayUsage.update({
      where: { id: usage.id },
      data: {
        state: outcome === "unknown" ? "unknown" : "released",
        usedInference: outcome === "unknown" ? null : false,
      },
    });
    return;
  }
  const usedInference =
    result.inferenceInputTokens + result.inferenceOutputTokens > 0 ||
    result.inferenceCalls.length > 0 ||
    (pricedCost != null && pricedCost > 0);
  const completed = outcome === "completed";
  if (outcome === "unknown") {
    await tx.detectorReplayUsage.update({
      where: { id: usage.id },
      data: {
        state: "unknown",
        usedInference: usedInference ? true : null,
        model: result.inferenceModel,
        provider: result.inferenceProvider,
        inputTokens: usedInference ? result.inferenceInputTokens : null,
        outputTokens: usedInference ? result.inferenceOutputTokens : null,
        // This is a known subtotal, not a claimed total for the interrupted attempt.
        cost: usedInference ? pricedCost : null,
      },
    });
    return;
  }
  if (!completed && !usedInference) {
    await tx.detectorReplayUsage.update({
      where: { id: usage.id },
      data: { state: "released", usedInference: false },
    });
    return;
  }
  const cost =
    pricedCost === undefined
      ? Number.isFinite(result.inferenceCost) && result.inferenceCost >= 0
        ? result.inferenceCost
        : null
      : pricedCost;
  await tx.detectorReplayUsage.update({
    where: { id: usage.id },
    data: {
      state: "known",
      completed,
      usedInference,
      model: result.inferenceModel,
      provider: result.inferenceProvider,
      inputTokens: result.inferenceInputTokens,
      outputTokens: result.inferenceOutputTokens,
      cost,
    },
  });
  // The immutable attempt fact supplies the paired meter count/cost in one query.
  // Do not duplicate it into AIMessage, whose legacy aggregation would double-count spend.
}

/** One persisted batch. A claimed/terminal case is never sent to a provider twice. */
export async function processDetectorReplay(replayId: string, deps: Dependencies = defaults) {
  const { db, judge, now } = deps;
  const run = await db.detectorReplayRun.findUnique({
    where: { id: replayId },
    include: { project: { select: { deleteTime: true } } },
  });
  if (!run || run.project.deleteTime !== null || run.status !== "queued") return;
  const claimed = await db.detectorReplayRun.updateMany({
    where: { id: run.id, status: "queued" },
    data: { status: "running" },
  });
  if (claimed.count !== 1) return;
  const cases = await db.detectorReplayCase.findMany({
    where: { runId: run.id },
    orderBy: { id: "asc" },
  });
  let config;
  try {
    config = assertReplayConfigurationSupported(run.configuration);
    if (hashReplayConfiguration(config) !== run.configurationHash)
      throw new Error("identity mismatch");
  } catch {
    await db.$transaction(async (tx) => {
      for (const c of cases.filter((c) => c.status === "queued")) {
        await tx.detectorReplayCase.updateMany({
          where: { id: c.id, status: "queued" },
          data: {
            status: "errored",
            error: "Captured execution version is unavailable",
            completedAt: now(),
          },
        });
        await settleUsage(tx, c.id, null, "pre_call");
      }
      await tx.detectorReplayRun.update({ where: { id: run.id }, data: { status: "failed" } });
    });
    return;
  }
  for (const c of cases) {
    if (c.status !== "queued") continue;
    const current = await db.project.findFirst({
      where: { id: run.projectId, deleteTime: null },
      select: { id: true },
    });
    const live = await db.detectorReplayRun.findFirst({
      where: { id: run.id, status: "running" },
      select: { id: true },
    });
    if (!live) break;
    if (!current) {
      await db.$transaction(async (tx) => {
        const pending = await tx.detectorReplayCase.findMany({
          where: { runId: run.id, status: "queued" },
        });
        for (const pendingCase of pending) {
          await settleUsage(tx, pendingCase.id, null, "pre_call");
          await tx.detectorReplayCase.updateMany({
            where: { id: pendingCase.id, status: "queued" },
            data: {
              status: "errored",
              error: "Project is unavailable",
              completedAt: now(),
            },
          });
        }
        await tx.detectorReplayRun.updateMany({
          where: { id: run.id },
          data: { status: "failed" },
        });
      });
      break;
    }
    const source = await db.testCase.findUnique({
      where: {
        datasetVersionId_testCaseId: {
          datasetVersionId: run.datasetVersionId,
          testCaseId: c.testCaseId,
        },
      },
      select: { input: true },
    });
    const parsed = parseReplayEvidence(source?.input);
    const judgeInput = parsed.ok
      ? buildJudgeInput(parsed.evidence.trace_id, parsed.evidence.spans_jsonl, {
          budgetChars: config.execution.options.contextMaxChars,
        })
      : null;
    // A complete recorded snapshot does not guarantee a complete model view.
    const available =
      parsed.ok &&
      c.inputHash === parsed.inputHash &&
      judgeInput &&
      judgeInput.stats.pass === 1 &&
      judgeInput.stats.skipped_lines === 0;
    if (!available || !parsed.ok || !judgeInput) {
      await db.$transaction(async (tx) => {
        await tx.detectorReplayCase.updateMany({
          where: { id: c.id, status: "queued" },
          data: {
            status: "unavailable",
            error: "Required frozen trace evidence is unavailable or reduced",
            completedAt: now(),
          },
        });
        await settleUsage(tx, c.id, null, "pre_call");
      });
      continue;
    }
    const started = now();
    const didClaim = await db.$transaction(async (tx) => {
      const changed = await tx.detectorReplayCase.updateMany({
        where: { id: c.id, status: "queued" },
        data: {
          status: "running",
          claimedAt: started,
          preparedRequestHash: hashReplayValue({
            configuration: run.configurationHash,
            input: judgeInput.text,
          }),
          rendererStats: judgeInput.stats,
        },
      });
      if (changed.count !== 1) return false;
      // Mark inference-uncertain before leaving the transaction. If evidence is deleted
      // during the call, an orphaned queued reservation can be distinguished safely.
      await tx.detectorReplayUsage.update({
        where: { caseId: c.id },
        data: { state: "unknown", accountedAt: started },
      });
      return true;
    });
    if (!didClaim) continue;
    let inferenceStarts = 0;
    try {
      const result = await judge({
        traceId: parsed.evidence.trace_id,
        spansJsonl: parsed.evidence.spans_jsonl,
        getJudgeInput: () => judgeInput,
        detector: config.detector,
        workspaceId: run.workspaceId,
        replayConfiguration: config,
        onInferenceStart: () => {
          inferenceStarts += 1;
        },
      });
      const pricedCost = await priceReplayInference(result);
      await db.$transaction(async (tx) => {
        const unknown = !!result.error && inferenceStarts > result.inferenceCalls.length;
        await settleUsage(
          tx,
          c.id,
          result,
          unknown ? "unknown" : result.error ? "pre_call" : "completed",
          pricedCost,
        );
        await tx.detectorReplayCase.updateMany({
          where: { id: c.id, status: "running" },
          data: {
            status: result.error ? "errored" : "completed",
            decision: result.error
              ? Prisma.DbNull
              : ({
                  identified: result.identified,
                  summary: result.summary,
                  data: result.data,
                } as Prisma.InputJsonObject),
            // Provider details may contain credentials. A bounded generic error is sufficient here.
            error: result.error
              ? "Detector judgment failed; see recorded usage and execution provenance"
              : null,
            completedAt: now(),
          },
        });
      });
    } catch {
      await db.$transaction(async (tx) => {
        await settleUsage(tx, c.id, null, inferenceStarts > 0 ? "unknown" : "pre_call");
        await tx.detectorReplayCase.updateMany({
          where: { id: c.id, status: "running" },
          data: {
            status: "errored",
            error:
              inferenceStarts > 0
                ? "Judgment interrupted; inference usage is unknown and reserved"
                : "Judgment preparation failed before inference",
            completedAt: now(),
          },
        });
      });
    }
    await db.detectorReplayRun.updateMany({
      where: { id: run.id, status: "running" },
      data: { updateTime: now() },
    });
  }
  const failures = await db.detectorReplayCase.count({
    where: { runId: run.id, status: { in: ["unavailable", "errored"] } },
  });
  await db.detectorReplayRun.updateMany({
    where: { id: run.id, status: "running" },
    data: {
      status: failures ? "completed_with_errors" : "completed",
    },
  });
}

/** A lost process consumes no second provider call. Preserve started usage as unknown. */
export async function recoverInterruptedReplays(db = prisma, now = new Date()) {
  // Evidence deletion releases only work which never began. In-flight unknown facts survive.
  await db.$executeRaw`UPDATE detector_replay_usage u SET state = 'released', used_inference = false
    WHERE u.state = 'reserved' AND NOT EXISTS (SELECT 1 FROM detector_replay_cases c WHERE c.id = u.case_id)`;
  const candidates = await db.detectorReplayRun.findMany({
    where: {
      OR: [{ status: "running" }, { status: "queued", project: { deleteTime: { not: null } } }],
    },
    take: 100,
    orderBy: { updateTime: "asc" },
    include: { project: { select: { deleteTime: true } }, cases: { where: { status: "running" } } },
  });
  for (const run of candidates) {
    let maxAgeMs = 180_000;
    try {
      const config = assertReplayConfigurationSupported(run.configuration);
      maxAgeMs = config.execution.options.timeoutMs * config.execution.options.maxAttempts + 60_000;
    } catch {
      /* An incompatible old consumer is still recovered conservatively. */
    }
    const stale = run.cases.some(
      (c) => c.claimedAt && now.getTime() - c.claimedAt.getTime() > maxAgeMs,
    );
    if (
      run.project.deleteTime === null &&
      !stale &&
      (run.cases.length || now.getTime() - run.updateTime.getTime() <= maxAgeMs)
    )
      continue;
    await db.$transaction(async (tx) => {
      const changed = await tx.detectorReplayRun.updateMany({
        where: { id: run.id, status: run.status },
        data: { status: "failed" },
      });
      if (!changed.count) return;
      const cases = await tx.detectorReplayCase.findMany({
        where: { runId: run.id, status: { in: ["queued", "running"] } },
      });
      for (const c of cases) {
        await settleUsage(tx, c.id, null, c.status === "running" ? "unknown" : "pre_call");
        await tx.detectorReplayCase.updateMany({
          where: { id: c.id, status: c.status },
          data: {
            status: "errored",
            error:
              c.status === "running"
                ? "Worker interrupted; usage is unknown and reserved"
                : "Batch interrupted before judgment",
            completedAt: now,
          },
        });
      }
    });
  }
}

export function startDetectorReplayWorker() {
  const connection = createRedisConnection();
  const worker = new Worker<DetectorReplayJob>(
    DETECTOR_REPLAY_QUEUE,
    async (job: Job<DetectorReplayJob>) => processDetectorReplay(job.data.replayId),
    { connection, concurrency: 2, maxStalledCount: 0 },
  );
  const timer = setInterval(() => {
    void recoverInterruptedReplays().catch(() =>
      console.error("[Detector replay] Recovery failed"),
    );
  }, 30_000);
  timer.unref();
  return {
    close: async () => {
      clearInterval(timer);
      await worker.close();
      await connection.quit();
    },
  };
}
