/**
 * Publishing a run's findings once its finish accepted them: an outbox. The
 * finish that marks the run succeeded also stores its findings on the row
 * (metadata.pendingFindings), and lands only while the run is still the try's
 * (see finishLoopRun), so a stale try never has findings to publish. Publishing
 * reads them back from the row, writes them as hits of the Loop's hidden
 * detector at the run's finishedAt, and clears them once every write landed.
 * Every hit has a deterministic id, so any number of publishers, in any order,
 * rewrite the same rows.
 *
 * The Loop tick republishes runs still pending LOOP_PUBLISH_GRACE_MS after
 * they finished. A run that still fails LOOP_PUBLISH_GIVE_UP_MS after its
 * finish is given up: it stays succeeded and its error says that some findings
 * were not recorded. A run waiting behind the batch is never given up untried.
 */
import { prisma, type Prisma } from "@traceroot/core";
import { loopFindingSchema, type LoopFinding } from "@traceroot/core/loops";
import { mapWithConcurrency } from "../alerts/concurrency.js";
import { recordLoopFindings } from "./findings.js";

/** The metadata entry that holds a run's unpublished findings, as `{ findings }`. */
export const PENDING_FINDINGS_KEY = "pendingFindings";

/** How long after its finish the tick leaves a run's publish to the worker that accepted it. */
export const LOOP_PUBLISH_GRACE_MS = 2 * 60_000;
/** How long after its finish a failed republish gives up on a run's findings. */
export const LOOP_PUBLISH_GIVE_UP_MS = 20 * 60_000;
/** Runs one tick republishes at most, all at once. */
export const LOOP_PUBLISH_BATCH = 5;

export const LOOP_FINDINGS_FAILED = "Some of the run's findings could not be recorded.";

const findingsSchema = loopFindingSchema.array();

function readPending(metadata: Prisma.JsonValue | null | undefined): LoopFinding[] | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = metadata[PENDING_FINDINGS_KEY] as Record<string, unknown> | null | undefined;
  if (!value || typeof value !== "object") return null;
  const findings = findingsSchema.safeParse(value.findings);
  return findings.success ? findings.data : null;
}

/**
 * Write the run's pending findings, and clear them when every hit landed.
 * True when they were published; false when none were pending or some failed.
 */
export async function publishLoopFindings(runId: string): Promise<boolean> {
  const run = await prisma.loopRun.findUnique({
    where: { id: runId },
    select: {
      projectId: true,
      finishedAt: true,
      metadata: true,
      loop: { select: { detectorId: true } },
    },
  });
  const findings = readPending(run?.metadata);
  if (!run?.finishedAt || !findings) return false;

  const { failed } = await recordLoopFindings({
    projectId: run.projectId,
    loop: run.loop,
    findings,
    atMs: run.finishedAt.getTime(),
  });
  if (failed > 0) {
    console.error(`[Loops] run=${runId} publish incomplete; the tick retries it`);
    return false;
  }
  await prisma.$executeRaw`
    UPDATE loop_runs SET metadata = metadata - 'pendingFindings' WHERE id = ${runId}`;
  return true;
}

/**
 * The tick's step: republish at most `batch` runs pending longer than `graceMs`,
 * oldest first, then give up on those that failed and have been pending longer
 * than `giveUpMs` after their finish. Pending means the worker crashed, a write
 * failed, or the backend was slow.
 */
export async function republishPendingFindings(
  now: Date,
  {
    graceMs = LOOP_PUBLISH_GRACE_MS,
    giveUpMs = LOOP_PUBLISH_GIVE_UP_MS,
    batch = LOOP_PUBLISH_BATCH,
  } = {},
): Promise<{ published: number; gave_up: number }> {
  // finished_at is `timestamp without time zone` holding UTC: bind it as text.
  const before = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const due = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM loop_runs
    WHERE status = 'succeeded'
      AND metadata->'pendingFindings' IS NOT NULL
      AND finished_at < ${before(graceMs)}::timestamp
    ORDER BY finished_at, id
    LIMIT ${batch}`;
  const published = await mapWithConcurrency(due, batch, (run) =>
    publishLoopFindings(run.id).catch((error: unknown) => {
      console.error(`[Loops] run=${run.id} republish failed:`, error);
      return false;
    }),
  );
  // Only runs tried just now. The pending check skips one another replica published.
  const failed = due.filter((_, i) => !published[i]).map((run) => run.id);
  const gaveUp = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE loop_runs
    SET metadata = metadata - 'pendingFindings', error = ${LOOP_FINDINGS_FAILED}
    WHERE id = ANY(${failed}::text[])
      AND metadata->'pendingFindings' IS NOT NULL
      AND finished_at < ${before(giveUpMs)}::timestamp
    RETURNING id`;
  for (const { id } of gaveUp) console.error(`[Loops] run=${id} gave up publishing its findings`);
  return { published: published.filter(Boolean).length, gave_up: gaveUp.length };
}
