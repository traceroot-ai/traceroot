// Hourly First look sweep for new signups' projects, with retries of failed runs.
import type { Worker } from "bullmq";
import { prisma } from "@traceroot/core";
import {
  FIRST_LOOK,
  FIRST_LOOK_TEMPLATE,
  LOOP_LIMITS,
  createLoopWithDetector,
  createRun,
  firstLookReady,
  lockLoop,
  projectAtLoopCap,
  type LoopRunStatus,
} from "@traceroot/core/loops";
import { mapWithConcurrency } from "../alerts/concurrency.js";
import { isTruthyEnvValue } from "../scheduling/env-flag.js";
import { createScheduledJob } from "../scheduling/scheduled-job.js";
import { firstLookStats, loopWindowStart } from "./window-traces.js";

export const FIRST_LOOK_QUEUE = "first-look";
export const FIRST_LOOK_SCHEDULER_ID = "first-look-sweep";
export const FIRST_LOOK_CRON = "17 * * * *";

export const FIRST_LOOK_PAGE_SIZE = 200;
const FIRST_LOOK_CONCURRENCY = 4;
const DAY_MS = 24 * 3_600_000;

// Which First look run endings earn a retry: failed and timed-out only.
const RETRIES: Record<LoopRunStatus, boolean> = {
  failed: true,
  timed_out: true,
  skipped_no_traces: false,
  pending: false,
  running: false,
  succeeded: false,
  quiet: false,
  skipped_paused: false,
  skipped_blocked: false,
};
const RETRY_STATUSES = (Object.keys(RETRIES) as LoopRunStatus[]).filter((s) => RETRIES[s]);

export type FirstLookStart = "created" | "at_cap" | "taken" | "exists";
export type FirstLookRetry = "retried" | "not_needed";

const log = (message: string) => console.log(`[First look] ${message}`);
const logError = (message: string, error: unknown) =>
  console.error(`[First look] ${message}:`, error);

const job = createScheduledJob({
  queueName: FIRST_LOOK_QUEUE,
  schedulerId: FIRST_LOOK_SCHEDULER_ID,
  jobName: "sweep",
  pattern: FIRST_LOOK_CRON,
  logPrefix: "[First look]",
  label: "sweep",
  // Pages of 200 stats requests of up to 15s each, four at a time, with room to spare.
  lockDuration: 30 * 60_000,
  // The next hour's sweep is the retry.
  attempts: 1,
  run: async () => {
    // Never fails the job: the next hour's sweep redoes whatever this one missed.
    try {
      log(`sweep: ${JSON.stringify(await runFirstLookSweep(new Date(), job.signal))}`);
    } catch (error) {
      logError("sweep failed", error);
    }
  },
});

// When this deployment started offering First look, recorded by the first sweep and never moved.
async function firstLookCutoff(): Promise<Date> {
  await prisma.firstLookTracking.createMany({ data: [{ id: 1 }], skipDuplicates: true });
  return (await prisma.firstLookTracking.findUniqueOrThrow({ where: { id: 1 } })).startedAt;
}

// Keyset pages on id: a claimed project leaves the set, so a cursor row could vanish.
async function forEachPage<T extends { id: string }>(
  read: (after: { id?: { gt: string } }) => Promise<T[]>,
  each: (page: T[]) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let lastId: string | undefined;
  while (!signal?.aborted) {
    const page = await read(lastId ? { id: { gt: lastId } } : {});
    if (page.length === 0) return;
    lastId = page[page.length - 1]!.id;
    await each(page);
    if (page.length < FIRST_LOOK_PAGE_SIZE) return;
  }
}

export async function runFirstLookSweep(now = new Date(), signal?: AbortSignal) {
  const cutoff = await firstLookCutoff();
  const since = new Date(
    Math.max(cutoff.getTime(), now.getTime() - FIRST_LOOK.giveUpDays * DAY_MS),
  );
  // Upper bound: an account newer than `now` is not a signup this sweep can judge.
  const owners = await prisma.user.findMany({
    where: {
      createdAt: { gte: since, lte: now },
      OR: [{ banned: null }, { banned: false }],
    },
    select: { id: true },
  });
  if (owners.length === 0) return { checked: 0, created: 0, retried: 0 };
  const ownerIds = owners.map((u) => u.id);
  const started = await startPass(ownerIds, now, signal);
  return { ...started, retried: await retryPass(ownerIds, signal) };
}

async function startPass(ownerIds: string[], now: Date, signal?: AbortSignal) {
  const counts = { checked: 0, created: 0 };
  const windowStart = loopWindowStart(LOOP_LIMITS.defaultLookbackHours, now);
  await forEachPage(
    (after) =>
      prisma.project.findMany({
        where: {
          ...after,
          deleteTime: null,
          firstLookTime: null,
          firstTraceReceiveTime: { not: null },
          workspace: { createdBy: { in: ownerIds } },
        },
        select: { id: true, firstTraceReceiveTime: true },
        orderBy: { id: "asc" },
        take: FIRST_LOOK_PAGE_SIZE,
      }),
    async (page) => {
      counts.checked += page.length;
      const started = await mapWithConcurrency(page, FIRST_LOOK_CONCURRENCY, async (project) => {
        try {
          if (!project.firstTraceReceiveTime || signal?.aborted) return false;
          const stats = await firstLookStats(project.id, windowStart, signal);
          if (!firstLookReady(project.firstTraceReceiveTime, stats, now)) return false;
          return (await startFirstLook(project.id, now)) === "created";
        } catch (error) {
          if (!signal?.aborted) logError(`project=${project.id} skipped`, error);
          return false;
        }
      });
      counts.created += started.filter(Boolean).length;
    },
    signal,
  );
  return counts;
}

// Candidates only; retryFirstLook decides under the locks.
async function retryPass(ownerIds: string[], signal?: AbortSignal) {
  let retried = 0;
  await forEachPage(
    (after) =>
      prisma.project.findMany({
        where: {
          ...after,
          deleteTime: null,
          firstLookTime: { not: null },
          workspace: { createdBy: { in: ownerIds } },
          loopRuns: {
            some: {
              trigger: "first_look",
              status: { in: RETRY_STATUSES },
              loop: { status: "paused" },
            },
            none: { trigger: "first_look", status: { notIn: RETRY_STATUSES } },
          },
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: FIRST_LOOK_PAGE_SIZE,
      }),
    async (page) => {
      for (const { id: projectId } of page) {
        if (signal?.aborted) break;
        try {
          if ((await retryFirstLook(projectId)) === "retried") retried += 1;
        } catch (error) {
          logError(`project=${projectId} retry failed`, error);
        }
      }
    },
    signal,
  );
  return retried;
}

export async function startFirstLook(projectId: string, now: Date): Promise<FirstLookStart> {
  return prisma.$transaction(async (tx) => {
    const atCap = await projectAtLoopCap(tx, projectId);
    const claimed = await tx.project.updateMany({
      where: { id: projectId, firstLookTime: null, deleteTime: null },
      data: { firstLookTime: now },
    });
    if (claimed.count === 0) return "taken";
    // Claimed anyway, so a full project is not tried again every hour.
    if (atCap) return "at_cap";
    const existing = await tx.loop.findFirst({
      where: { projectId, name: FIRST_LOOK_TEMPLATE.name },
      select: { id: true },
    });
    if (existing) return "exists";
    const loop = await createLoopWithDetector(tx, {
      projectId,
      createdBy: FIRST_LOOK.actor,
      name: FIRST_LOOK_TEMPLATE.name,
      template: null,
      instructions: FIRST_LOOK_TEMPLATE.defaultInstructions,
      schedule: { ...FIRST_LOOK_TEMPLATE.defaultSchedule, timezone: "UTC" },
      dryRun: false,
      lookbackHours: LOOP_LIMITS.defaultLookbackHours,
      model: null,
      provider: null,
      source: null,
      now,
      status: "paused",
    });
    await createRun(tx, { loopId: loop.id, projectId, trigger: "first_look" });
    log(`project=${projectId} loop=${loop.id} created`);
    return "created";
  });
}

// One more pending run while every First look run so far failed and nobody has touched the Loop.
export async function retryFirstLook(projectId: string): Promise<FirstLookRetry> {
  return prisma.$transaction(async (tx) => {
    const [project] = await tx.$queryRaw<{ delete_time: Date | null }[]>`
      SELECT delete_time FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE`;
    if (!project || project.delete_time !== null) return "not_needed";
    // Runs go with their Loop, so a deleted First look Loop leaves none here.
    const runs = await tx.loopRun.findMany({
      where: { projectId, trigger: "first_look" },
      select: { loopId: true, status: true },
      orderBy: [{ createTime: "asc" }, { seq: "asc" }],
    });
    const latest = runs[runs.length - 1];
    if (!latest || runs.length >= FIRST_LOOK.maxRuns) return "not_needed";
    if (runs.some((r) => !RETRY_STATUSES.includes(r.status as LoopRunStatus))) return "not_needed";
    const loop = await lockLoop(tx, projectId, latest.loopId);
    // userTouchTime is read under the lock, so a concurrent user edit counts.
    if (loop?.status !== "paused" || loop.userTouchTime) return "not_needed";
    await createRun(tx, { loopId: loop.id, projectId, trigger: "first_look" });
    log(`project=${projectId} loop=${loop.id} retried (${runs.length + 1}/${FIRST_LOOK.maxRuns})`);
    return "retried";
  });
}

// Checks its own switch, as startLoopScheduler does: on when unset or blank, and off for any other
// value but "true", "1", "yes" or "on". While off, a schedule left in Redis by an earlier start is
// removed, so no sweep runs.
export function startFirstLookWorker(): Worker | undefined {
  const value = process.env.FIRST_LOOK_SCHEDULER_ENABLED;
  if (value?.trim() && !isTruthyEnvValue(value)) {
    void job.remove();
    log(
      `sweep off: FIRST_LOOK_SCHEDULER_ENABLED is ${JSON.stringify(value)} (set it to "true" to run it)`,
    );
    return undefined;
  }
  log("sweep scheduled");
  return job.start();
}

export function removeFirstLookScheduler(): Promise<void> {
  return job.remove();
}

// A sweep cut short stops between projects; the next hour's covers the rest.
export function closeFirstLookWorker(worker: Worker): Promise<void> {
  return job.close(worker);
}
