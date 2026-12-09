// Hourly First look sweep for new signups' projects, with retries of failed runs.
import type { Worker } from "bullmq";
import { prisma } from "@traceroot/core";
import {
  ACTIVE_RUN_STATUSES,
  FIRST_LOOK,
  LOOP_LIMITS,
  createLoopWithDetector,
  createRun,
  fetchFirstLookStats,
  firstLookReady,
  firstLookWindowStart,
  hasActiveRun,
  lockLoop,
  projectAtLoopCap,
  templateLoopInput,
  type LoopRunStatus,
} from "@traceroot/core/loops";
import { mapWithConcurrency } from "../alerts/concurrency.js";
import { createScheduledJob } from "../scheduling/scheduled-job.js";
import { isUniqueViolation } from "./scheduler.js";

export const FIRST_LOOK_QUEUE = "first-look";
export const FIRST_LOOK_SCHEDULER_ID = "first-look-sweep";
/** Minute 17 of every hour, UTC. */
export const FIRST_LOOK_CRON = "17 * * * *";

/** Projects read per page; the sweep pages through all of them. */
export const FIRST_LOOK_PAGE_SIZE = 200;
/** Stats requests in flight at once. */
const FIRST_LOOK_CONCURRENCY = 4;
const DAY_MS = 24 * 3_600_000;
/** A First look run ending in one of these is retried. */
const RETRY_STATUSES: LoopRunStatus[] = ["failed", "timed_out"];
/** A First look run in one of these is done or still going: no retry. */
const NO_RETRY_STATUSES: LoopRunStatus[] = ["quiet", "succeeded", ...ACTIVE_RUN_STATUSES];

export type FirstLookStart = "created" | "at_cap" | "taken" | "exists";
export type FirstLookRetry = "retried" | "not_needed" | "busy";

const log = (message: string) => console.log(`[First look] ${message}`);
const logError = (message: string, error: unknown) =>
  console.error(`[First look] ${message}:`, error);

/** When this deployment started offering First look (the cutoff); null until recorded. */
export async function firstLookTrackingStart(): Promise<Date | null> {
  const row = await prisma.firstLookTracking.findUnique({
    where: { id: 1 },
    select: { startedAt: true },
  });
  return row?.startedAt ?? null;
}

/** Records `startedAt` as the cutoff unless one is recorded, and returns the recorded one; never moves it. */
export async function startFirstLookTracking(startedAt: Date): Promise<Date> {
  const existing = await firstLookTrackingStart();
  if (existing) return existing;
  try {
    const created = await prisma.firstLookTracking.create({ data: { id: 1, startedAt } });
    return created.startedAt;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  // Another sweep recorded it a moment ago.
  return (await firstLookTrackingStart()) ?? startedAt;
}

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

/**
 * One sweep over projects of owners who signed up after the cutoff and within
 * giveUpDays: starts each ready First look, then retries failed ones. A project
 * whose stats cannot be read, or a sweep stopped by `signal`, is left for the next sweep.
 */
export async function runFirstLookSweep(
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<{ checked: number; created: number; retried: number }> {
  const cutoff = await startFirstLookTracking(now);
  const since = new Date(
    Math.max(cutoff.getTime(), now.getTime() - FIRST_LOOK.giveUpDays * DAY_MS),
  );
  // Upper bound: an account newer than `now` is not a signup this sweep can judge.
  const owners = await prisma.user.findMany({
    where: { createdAt: { gte: since, lte: now } },
    select: { id: true, createdAt: true },
  });
  const result = { checked: 0, created: 0, retried: 0 };
  if (owners.length === 0) return result;
  const signups = new Map(owners.map((u) => [u.id, u.createdAt]));
  const ownerIds = [...signups.keys()];

  const windowStart = firstLookWindowStart(now);
  // Keyset pages on id: a claimed project leaves the set, so a cursor row could vanish.
  let lastId: string | undefined;
  while (!signal?.aborted) {
    const page = await prisma.project.findMany({
      where: {
        ...(lastId ? { id: { gt: lastId } } : {}),
        deleteTime: null,
        firstLookTime: null,
        firstTraceReceiveTime: { not: null },
        workspace: { createdBy: { in: ownerIds } },
      },
      select: {
        id: true,
        firstTraceReceiveTime: true,
        firstLookTime: true,
        workspace: { select: { createdBy: true } },
      },
      orderBy: { id: "asc" },
      take: FIRST_LOOK_PAGE_SIZE,
    });
    if (page.length === 0) break;
    lastId = page[page.length - 1]!.id;
    result.checked += page.length;
    const started = await mapWithConcurrency(page, FIRST_LOOK_CONCURRENCY, async (project) => {
      try {
        const signupTime = signups.get(project.workspace.createdBy ?? "");
        if (!signupTime || signal?.aborted) return false;
        const stats = await fetchFirstLookStats(project.id, windowStart, signal);
        if (!firstLookReady({ ...project, signupTime }, stats, now)) return false;
        return (await startFirstLook(project.id, now)) === "created";
      } catch (error) {
        if (!signal?.aborted) logError(`project=${project.id} skipped`, error);
        return false;
      }
    });
    result.created += started.filter(Boolean).length;
    if (page.length < FIRST_LOOK_PAGE_SIZE) break;
  }

  // Projects whose First look runs all ended failed or timed out; retryFirstLook re-checks the rest.
  let retryLastId: string | undefined;
  while (!signal?.aborted) {
    const page = await prisma.project.findMany({
      where: {
        ...(retryLastId ? { id: { gt: retryLastId } } : {}),
        deleteTime: null,
        firstLookTime: { not: null },
        workspace: { createdBy: { in: ownerIds } },
        loopRuns: {
          some: { trigger: "first_look", status: { in: RETRY_STATUSES } },
          none: { trigger: "first_look", status: { in: NO_RETRY_STATUSES } },
        },
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: FIRST_LOOK_PAGE_SIZE,
    });
    if (page.length === 0) break;
    retryLastId = page[page.length - 1]!.id;
    for (const { id: projectId } of page) {
      if (signal?.aborted) break;
      try {
        if ((await retryFirstLook(projectId)) === "retried") result.retried += 1;
      } catch (error) {
        logError(`project=${projectId} retry failed`, error);
      }
    }
    if (page.length < FIRST_LOOK_PAGE_SIZE) break;
  }

  return result;
}

/**
 * Claims the project's First look and creates its paused Loop with one pending
 * run, in one transaction under the project's row lock. At the Loop cap nothing
 * is claimed; with a Loop already named like the template, it is claimed only.
 */
export async function startFirstLook(projectId: string, now: Date): Promise<FirstLookStart> {
  const input = templateLoopInput(FIRST_LOOK.templateId, "UTC");
  if (!input) throw new Error(`Loop template ${FIRST_LOOK.templateId} is missing`);
  return prisma.$transaction(async (tx) => {
    if (await projectAtLoopCap(tx, projectId)) return "at_cap";
    const claimed = await tx.project.updateMany({
      where: { id: projectId, firstLookTime: null, deleteTime: null },
      data: { firstLookTime: now },
    });
    if (claimed.count === 0) return "taken";
    const existing = await tx.loop.findFirst({
      where: { projectId, name: input.name },
      select: { id: true },
    });
    if (existing) return "exists";
    const loop = await createLoopWithDetector(tx, {
      ...input,
      projectId,
      createdBy: FIRST_LOOK.actor,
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

/**
 * One more pending `first_look` run on the First look Loop, checked again under
 * the project's row lock: fewer than maxRuns so far, none quiet, succeeded or
 * going, and the latest failed or timed out. "busy": the Loop has a run going.
 */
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
    if (runs.some((r) => NO_RETRY_STATUSES.includes(r.status as LoopRunStatus))) {
      return "not_needed";
    }
    if (!RETRY_STATUSES.includes(latest.status as LoopRunStatus)) return "not_needed";
    if (!(await lockLoop(tx, projectId, latest.loopId))) return "not_needed";
    // A Loop never has two active runs; a resumed Loop's scheduled run may be going.
    if (await hasActiveRun(tx, latest.loopId)) return "busy";
    await createRun(tx, { loopId: latest.loopId, projectId, trigger: "first_look" });
    log(
      `project=${projectId} loop=${latest.loopId} retried (${runs.length + 1}/${FIRST_LOOK.maxRuns})`,
    );
    return "retried";
  });
}

export function startFirstLookWorker(): Worker {
  return job.start();
}

/** Removes the sweep's scheduler while Loops are off. Best effort: a failure is logged. */
export function removeFirstLookScheduler(): Promise<void> {
  return job.remove();
}

/** Stops the worker; a sweep cut short stops between projects and the next hour's covers the rest. */
export function closeFirstLookWorker(worker: Worker): Promise<void> {
  return job.close(worker);
}
