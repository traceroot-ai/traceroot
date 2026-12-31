import { prisma, type Prisma } from "@traceroot/core";

/**
 * Set a finished run's scored, task-error and scorer-error counts from the results stored
 * for it. The SDKs count only the uploads they saw acknowledged, so the counts they send
 * leave out a result stored without the SDK seeing the reply, or stored after the run
 * finished. The stored results are the record, so they win.
 *
 * Counted the way the SDKs count the results they upload (see `countResults`):
 * - a task error is a result whose `task_error` is set;
 * - a scorer error is a score whose `error` is set: a scorer that raised, or one that
 *   returned NaN or Infinity, which the SDKs upload as an errored score;
 * - a scored case is a result with no task error and at least one score without an error.
 *
 * Does nothing while the run is running; the call that finishes the run runs this, after
 * its status write has committed. A result or score written once the run has finished
 * changes the counts by what it changed in its own result (see `writeRunResult`).
 *
 * Why the counts stay exact: every count of a finished run, this full one and each write's
 * change, happens under the run row's exclusive lock, held until its transaction commits,
 * so they apply one at a time in commit order. A full count includes every result committed
 * before it, and each later write adds exactly the change it made to its one result, so once
 * a full count has run, the counts stay what a full count would give. A write to a running
 * run changes no counts: the completion's status write waits for it to commit, so the full
 * count after it includes it. A run never goes back to running.
 *
 * Counts no full count has set (a run that finished before counts came from its stored
 * results, or one whose completion's count failed) stay as sent, plus later changes, until a
 * completion is sent again. A change that would take one of them below zero counts the whole
 * run instead, so a stored count is never negative.
 */
export async function syncFinishedRunCounts(runId: string, projectId: string): Promise<void> {
  const run = await prisma.evaluationRun.findFirst({
    where: { id: runId, projectId },
    select: { status: true },
  });
  if (!run || run.status === "running") return;

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM evaluation_runs WHERE id = ${runId} FOR UPDATE`;
    const counts = await countResults(tx, { runId, projectId });
    await tx.evaluationRun.update({ where: { id: runId }, data: counts });
  });
}

/** What the shared-lock transaction answers when the run has finished: it wrote nothing. */
const RUN_FINISHED = Symbol("run finished");

/**
 * Write to one of a run's results (the result itself or one of its scores, identified by its
 * test case) with `write`, and when the run has finished, change the run's counts in the
 * same transaction by what the write changed in that result's counts (or count the whole run,
 * if that change would take a count below zero). The write and the
 * counts commit together or not at all, so a failed count leaves the write unstored and the
 * caller's error reply true.
 *
 * The run row is locked before the write. While the run is running the lock is shared:
 * the run's other results write alongside this one, and the completion's status write
 * waits for this one to commit, so the completion's count includes it. Once the run has
 * finished the lock is exclusive, so changes to the run's counts apply in turn.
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
  testCaseId: string,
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
    const result = { runId, projectId, testCaseId };
    const before = await countResults(tx, result);
    const written = await write(tx);
    const after = await countResults(tx, result);
    const change = {
      scoredCount: after.scoredCount - before.scoredCount,
      taskErrorCount: after.taskErrorCount - before.taskErrorCount,
      scorerErrorCount: after.scorerErrorCount - before.scorerErrorCount,
    };
    if (change.scoredCount || change.taskErrorCount || change.scorerErrorCount) {
      // The update answers the new counts in the same statement, so the usual write costs no
      // extra query. Counts no full count has set can go below zero; then count the whole run.
      const counts = await tx.evaluationRun.update({
        where: { id: runId },
        data: {
          scoredCount: { increment: change.scoredCount },
          taskErrorCount: { increment: change.taskErrorCount },
          scorerErrorCount: { increment: change.scorerErrorCount },
        },
        select: { scoredCount: true, taskErrorCount: true, scorerErrorCount: true },
      });
      if (counts.scoredCount < 0 || counts.taskErrorCount < 0 || counts.scorerErrorCount < 0) {
        const recounted = await countResults(tx, { runId, projectId });
        await tx.evaluationRun.update({ where: { id: runId }, data: recounted });
      }
    }
    return written;
  });
}

type RunCounts = { scoredCount: number; taskErrorCount: number; scorerErrorCount: number };

/**
 * Count the stored results `results` selects: all of a run's, or one test case's. One
 * definition for both, so a write's change to its result's counts is exactly the change it
 * makes to the run's full count.
 */
async function countResults(
  tx: Prisma.TransactionClient,
  results: { runId: string; projectId: string; testCaseId?: string },
): Promise<RunCounts> {
  const scoredCount = await tx.evaluationResult.count({
    where: { ...results, taskError: null, scores: { some: { error: null } } },
  });
  const taskErrorCount = await tx.evaluationResult.count({
    where: { ...results, taskError: { not: null } },
  });
  const scorerErrorCount = await tx.score.count({
    where: { result: results, error: { not: null } },
  });
  return { scoredCount, taskErrorCount, scorerErrorCount };
}
