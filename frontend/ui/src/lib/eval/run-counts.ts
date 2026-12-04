import { prisma, type Prisma } from "@traceroot/core";

/**
 * Set a finished run's scored, task-error and scorer-error counts from the results stored
 * for it. The SDKs count only the uploads they saw acknowledged, so the counts they send
 * leave out a result stored without the SDK seeing the reply, or stored after the run
 * finished. The stored results are the record, so they win.
 *
 * Counted the way the SDKs count the results they upload:
 * - a task error is a result whose `task_error` is set;
 * - a scorer error is a score whose `error` is set: a scorer that raised, or one that
 *   returned NaN or Infinity, which the SDKs upload as an errored score;
 * - a scored case is a result with no task error and at least one score without an error.
 *
 * Does nothing while the run is running; the call that finishes the run runs this, after
 * its status write has committed, and a result or score counts in its own transaction (see
 * `writeRunResult`). A run never goes back to running, so whichever of a write and the
 * run's completion commits second sees the other: the completion counts the write, or the
 * writer finds the run finished and counts. The run row is locked while counting, so two
 * counts of one run write in turn, and the later one counts every result committed before
 * it.
 */
export async function syncFinishedRunCounts(runId: string, projectId: string): Promise<void> {
  const run = await prisma.evaluationRun.findFirst({
    where: { id: runId, projectId },
    select: { status: true },
  });
  if (!run || run.status === "running") return;

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM evaluation_runs WHERE id = ${runId} FOR UPDATE`;
    await writeRunCounts(tx, runId, projectId);
  });
}

/** What the shared-lock transaction answers when the run has finished: it wrote nothing. */
const RUN_FINISHED = Symbol("run finished");

/**
 * Write to one of a run's results (the result itself or one of its scores) with `write`,
 * and when the run has finished, recount it in the same transaction. The write and the
 * counts commit together or not at all, so a failed count leaves the write unstored and
 * the caller's error reply true.
 *
 * The run row is locked before the write. While the run is running the lock is shared:
 * the run's other results write alongside this one, and the completion's status write
 * waits for this one to commit, so the completion's count includes it. Once the run has
 * finished the lock is exclusive, so counts of the run write in turn.
 *
 * `seenStatus` is the run's status as the caller read it. A finished run never runs
 * again, so it goes straight to the exclusive lock. A run seen running is read again under
 * the shared lock; if it has finished since, that transaction writes nothing and ends, and
 * the write runs again under the exclusive lock. A shared lock is never raised to an
 * exclusive one, so late writes queue on the exclusive lock instead of deadlocking.
 */
export async function writeRunResult<T>(
  runId: string,
  projectId: string,
  seenStatus: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if (seenStatus === "running") {
    const written = await prisma.$transaction(async (tx) => {
      const [run] = await tx.$queryRaw<
        { status: string }[]
      >`SELECT status FROM evaluation_runs WHERE id = ${runId} FOR SHARE`;
      if (run?.status !== "running") return RUN_FINISHED;
      return write(tx);
    });
    if (written !== RUN_FINISHED) return written;
  }

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM evaluation_runs WHERE id = ${runId} FOR UPDATE`;
    const written = await write(tx);
    await writeRunCounts(tx, runId, projectId);
    return written;
  });
}

/** Count the run's stored results and write the counts. The caller holds the run row lock. */
async function writeRunCounts(
  tx: Prisma.TransactionClient,
  runId: string,
  projectId: string,
): Promise<void> {
  const results = { runId, projectId };
  const scoredCount = await tx.evaluationResult.count({
    where: { ...results, taskError: null, scores: { some: { error: null } } },
  });
  const taskErrorCount = await tx.evaluationResult.count({
    where: { ...results, taskError: { not: null } },
  });
  const scorerErrorCount = await tx.score.count({
    where: { result: results, error: { not: null } },
  });
  await tx.evaluationRun.update({
    where: { id: runId },
    data: { scoredCount, taskErrorCount, scorerErrorCount },
  });
}
