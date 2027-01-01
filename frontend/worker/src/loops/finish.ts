/**
 * The writes that end a Loop run: the run row, the Loop's lastRunAt, and the
 * failure streak that pauses a Loop whose scheduled runs keep failing. Each
 * finish lands only while the run is still the try's, so a run with findings
 * stores them in the same write and only the try that owns the run accepts
 * them (see publish.ts).
 */
import { prisma, type Prisma } from "@traceroot/core";
import { buildFirstLookReport, LOOP_LIMITS, type LoopRunStatus } from "@traceroot/core/loops";

/**
 * A run's end state. The gates' skips are written by startLoopRun; an empty
 * window's skip is written here, after the run started.
 */
export type LoopRunOutcome = Extract<
  LoopRunStatus,
  "succeeded" | "quiet" | "failed" | "timed_out" | "skipped_no_traces"
>;

export interface LoopRunFinish {
  status: LoopRunOutcome;
  summary?: string | null;
  error?: string | null;
  /** The finding keys the run accepted, each once; set only when it succeeded. */
  findingKeys?: string[];
  tracesRead?: number;
  costUsd?: number | null;
  /** Merged into the run's metadata. */
  metadata?: Record<string, unknown>;
  /** No agent ever started it, which says nothing about the Loop. */
  neverStarted?: boolean;
}

export interface FinishTarget {
  id: string;
  loopId: string;
  trigger: string;
  /** The status the run must still have for this write to land. */
  fromStatus: LoopRunStatus;
  /**
   * The try this write belongs to: a reclaim bumps it, so a first try that
   * outlives its reclaim cannot finish the retry's run.
   */
  attempts: number;
  metadata?: Prisma.JsonValue | null;
}

/** Checked first in the finish's transaction; false leaves the run as it is. */
export type FinishGuard = (tx: Prisma.TransactionClient) => Promise<boolean>;

/**
 * Finish a run once: the update only lands while the run is still this try's
 * (it has `fromStatus` and was not reclaimed since), so a reclaim and a late
 * worker cannot both finish it. Returns false when someone else already did.
 */
export async function finishLoopRun(
  run: FinishTarget,
  finish: LoopRunFinish,
  now: Date = new Date(),
  guard?: FinishGuard,
): Promise<boolean> {
  const report =
    run.trigger === "first_look" &&
    (finish.status === "succeeded" || finish.status === "quiet") &&
    finish.summary
      ? buildFirstLookReport(finish.summary)
      : null;
  const metadata =
    finish.metadata === undefined && !report
      ? undefined
      : ({
          ...((run.metadata as Record<string, unknown> | null) ?? {}),
          ...finish.metadata,
          ...(report && { reportV1: report.reportV1 }),
        } as Prisma.InputJsonObject);
  return prisma.$transaction(async (tx) => {
    if (guard && !(await guard(tx))) return false;
    const written = await tx.loopRun.updateMany({
      where: { id: run.id, status: run.fromStatus, attempts: run.attempts },
      data: {
        status: finish.status,
        finishedAt: now,
        summary: report?.summary ?? finish.summary ?? null,
        error: finish.error ?? null,
        findingKeys: finish.findingKeys ?? [],
        ...(finish.tracesRead !== undefined && { tracesRead: finish.tracesRead }),
        ...(finish.costUsd !== undefined && { costUsd: finish.costUsd }),
        ...(metadata !== undefined && { metadata }),
        // Its wait is not time it worked.
        ...(finish.neverStarted && { startedAt: null }),
      },
    });
    if (written.count === 0) return false;

    // A run that did not run leaves the Loop's lastRunAt and streak as they were.
    if (finish.status !== "skipped_no_traces" && !finish.neverStarted)
      await settleLoop(tx, run, finish.status, now);
    return true;
  });
}

/**
 * lastRunAt, and the failure streak. Only scheduled runs move the streak: a
 * manual run is someone trying the Loop out and says nothing about its schedule.
 */
async function settleLoop(
  tx: Prisma.TransactionClient,
  run: FinishTarget,
  status: LoopRunOutcome,
  now: Date,
): Promise<void> {
  const counts = run.trigger === "schedule";
  const failed = status === "failed" || status === "timed_out";
  const loop = await tx.loop.update({
    where: { id: run.loopId },
    data: {
      lastRunAt: now,
      ...(counts && (failed ? { failureStreak: { increment: 1 } } : { failureStreak: 0 })),
    },
    select: { status: true, failureStreak: true },
  });
  if (
    counts &&
    failed &&
    loop.status === "active" &&
    loop.failureStreak >= LOOP_LIMITS.failureStreakToPause
  ) {
    await tx.loop.update({
      where: { id: run.loopId },
      data: { status: "paused_by_system" },
    });
  }
}
