/**
 * The Loop tick's claim, reclaim, finish and findings recovery against a real
 * Postgres with the migrations applied, so their compare-and-set writes and row
 * locks race the way two replicas would. The ClickHouse writes and the signal
 * enqueue are faked. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 *
 * Every timestamp sits in 2000, before any other suite's rows, so a tick here
 * claims, reclaims and republishes only this file's Loops and runs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, type Prisma } from "@traceroot/core";
import {
  FIRST_LOOK,
  FIRST_LOOK_TEMPLATE,
  LOOP_LIMITS,
  claimNextLoopAttempt,
  createLoopWithDetector,
  createRun,
  dispatchLoopAttempt,
} from "@traceroot/core/loops";
import {
  claimDueLoops,
  enqueuePendingRuns,
  reclaimStaleRuns,
  reconcileDurableRuns,
  runLoopTick,
  WORKER_STOPPED_ERROR,
} from "../scheduler.js";
import { finishLoopRun } from "../finish.js";
import {
  LOOP_FINDINGS_FAILED,
  LOOP_PUBLISH_BATCH,
  LOOP_PUBLISH_GIVE_UP_MS,
  LOOP_PUBLISH_GRACE_MS,
  PENDING_FINDINGS_KEY,
  republishPendingFindings,
} from "../publish.js";
import { LOOP_USER_TOUCH_SKIP, startLoopRun } from "../start.js";
import {
  FIRST_LOOK_PAGE_SIZE,
  retryFirstLook,
  runFirstLookSweep,
  startFirstLook,
} from "../first-look.js";

const mocks = vi.hoisted(() => ({
  writeDetectorFinding: vi.fn(),
  writeDetectorRun: vi.fn(),
  enqueueSignalHits: vi.fn(),
  firstLookStats: vi.fn(),
}));
vi.mock("../../detection/clickhouse-writer.js", () => ({
  writeDetectorFinding: mocks.writeDetectorFinding,
  writeDetectorRun: mocks.writeDetectorRun,
}));
vi.mock("../../ee/signals/queue.js", () => ({ enqueueSignalHits: mocks.enqueueSignalHits }));
// The First look sweep's trace list reads; the rest of the Loop data layer is real.
vi.mock("../window-traces.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../window-traces.js")>()),
  firstLookStats: mocks.firstLookStats,
}));

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const ids = { workspace: `w_tick_${suffix}`, project: `p_tick_${suffix}` };

const SLOT = new Date("2000-01-01T10:00:00Z");
const NOW = new Date("2000-01-01T10:02:00Z");
const TIMEOUT_MS = 20 * 60_000;
const STARTED_LONG_AGO = new Date(NOW.getTime() - TIMEOUT_MS - 6 * 60_000);

let loopCount = 0;

/** An active hourly Loop due at `nextRunAt`. */
async function loopDueAt(nextRunAt: Date | null, status = "active", projectId = ids.project) {
  loopCount += 1;
  const loop = await prisma.$transaction((tx) =>
    createLoopWithDetector(tx, {
      projectId,
      createdBy: "u1",
      name: `tick ${loopCount}`,
      template: null,
      instructions: "look",
      schedule: { kind: "interval", intervalHours: 1 },
      dryRun: false,
      lookbackHours: 24,
      model: null,
      provider: null,
      source: null,
      now: NOW,
    }),
  );
  return prisma.loop.update({ where: { id: loop.id }, data: { nextRunAt, status } });
}

async function runOf(
  loopId: string,
  data: {
    status: "pending" | "running";
    attempts?: number;
    trigger?: "schedule" | "first_look" | "manual";
  },
  projectId = ids.project,
) {
  return prisma.$transaction((tx) =>
    createRun(tx, {
      loopId,
      projectId,
      trigger: data.trigger ?? "schedule",
      status: data.status,
      data: {
        attempts: data.attempts ?? 1,
        startedAt: data.status === "running" ? STARTED_LONG_AGO : null,
      },
    }),
  );
}

/** Records every add, so a test can count how often one run was enqueued. */
function fakeQueue() {
  const added: string[] = [];
  return {
    added,
    jobs: { has: (jobId: string) => added.includes(jobId) },
    add: async (_name: string, _data: unknown, opts: { jobId?: string }) => {
      added.push(opts.jobId!);
    },
  };
}

/** A run that accepted one finding at `finishedAt` and never published it. */
async function acceptedRun(loopId: string, finishedAt: Date) {
  const pending = {
    findings: [
      {
        key: "tool-timeouts",
        title: "Tool calls time out",
        covers: "Traces where a tool call times out.",
        summary: "Two traces hit the tool timeout.",
        traceIds: ["t1", "t2"],
      },
    ],
  };
  return prisma.$transaction((tx) =>
    createRun(tx, {
      loopId,
      projectId: ids.project,
      trigger: "schedule",
      status: "succeeded",
      data: {
        finishedAt,
        findingKeys: ["tool-timeouts"],
        metadata: { model: "m", [PENDING_FINDINGS_KEY]: pending },
      },
    }),
  );
}

async function pendingOf(runId: string) {
  const { metadata } = await prisma.loopRun.findUniqueOrThrow({ where: { id: runId } });
  return (metadata as Record<string, unknown> | null)?.[PENDING_FINDINGS_KEY] as
    | { findings: unknown[] }
    | undefined;
}

describe.skipIf(!url)("Loop tick on Postgres", () => {
  beforeEach(() => {
    mocks.writeDetectorFinding.mockReset().mockResolvedValue(undefined);
    mocks.writeDetectorRun.mockReset().mockResolvedValue(undefined);
    mocks.enqueueSignalHits.mockReset().mockResolvedValue(1);
  });
  beforeAll(async () => {
    await prisma.workspace.create({ data: { id: ids.workspace, name: `tick ${suffix}` } });
    await prisma.project.create({
      data: { id: ids.project, workspaceId: ids.workspace, name: "p" },
    });
  });
  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: ids.workspace } });
    await prisma.$disconnect();
  });

  describe("claimDueLoops", () => {
    it("advances a due Loop's nextRunAt and creates one scheduled run for the slot", async () => {
      const loop = await loopDueAt(SLOT);

      const created = await claimDueLoops(NOW);

      const runs = await prisma.loopRun.findMany({ where: { loopId: loop.id } });
      expect(runs).toHaveLength(1);
      expect(created).toContain(runs[0]!.id);
      expect(runs[0]).toMatchObject({
        trigger: "schedule",
        status: "pending",
        seq: 1,
        slotAt: SLOT,
      });
      // An interval counts from the claimed slot, not from the tick's lateness.
      const after = await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } });
      expect(after.nextRunAt).toEqual(new Date("2000-01-01T11:00:00Z"));
    });

    it("creates one run per slot when several ticks claim at once", async () => {
      const loop = await loopDueAt(SLOT);

      await Promise.all(Array.from({ length: 5 }, () => claimDueLoops(NOW)));

      expect(await prisma.loopRun.count({ where: { loopId: loop.id } })).toBe(1);
      const after = await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } });
      expect(after.nextRunAt).toEqual(new Date("2000-01-01T11:00:00Z"));
    });

    it("runs only the latest slot after missing several, counting the next from now", async () => {
      const loop = await loopDueAt(new Date("2000-01-01T05:00:00Z"));

      await claimDueLoops(NOW);

      expect(await prisma.loopRun.count({ where: { loopId: loop.id } })).toBe(1);
      const after = await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } });
      expect(after.nextRunAt).toEqual(new Date("2000-01-01T11:02:00Z"));
    });

    it("advances the slot without a second run while the Loop has one going", async () => {
      const loop = await loopDueAt(SLOT);
      await runOf(loop.id, { status: "running" });

      await claimDueLoops(NOW);

      expect(await prisma.loopRun.count({ where: { loopId: loop.id } })).toBe(1);
      const after = await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } });
      expect(after.nextRunAt).toEqual(new Date("2000-01-01T11:00:00Z"));
    });

    it("leaves paused and not-yet-due Loops alone", async () => {
      const paused = await loopDueAt(SLOT, "paused");
      const later = await loopDueAt(new Date("2000-01-01T12:00:00Z"));

      await claimDueLoops(NOW);

      expect(await prisma.loopRun.count({ where: { loopId: { in: [paused.id, later.id] } } })).toBe(
        0,
      );
    });

    it("leaves a Loop of a deleted project alone", async () => {
      const projectId = `p_gone_${suffix}`;
      await prisma.project.create({
        data: { id: projectId, workspaceId: ids.workspace, name: "gone", deleteTime: NOW },
      });
      const loop = await loopDueAt(SLOT, "active", projectId);

      await claimDueLoops(NOW);

      expect(await prisma.loopRun.count({ where: { loopId: loop.id } })).toBe(0);
    });
  });

  describe("reclaimStaleRuns", () => {
    it("puts a dead worker's run back to pending once, then fails it", async () => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running" });
      const queue = fakeQueue();

      await reclaimStaleRuns(NOW, queue, TIMEOUT_MS);
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "pending",
        attempts: 2,
        startedAt: null,
      });
      expect(queue.jobs.has(`loop-run-${run.id}`)).toBe(true);

      // The retry was picked up and its worker died too.
      await prisma.loopRun.update({
        where: { id: run.id },
        data: { status: "running", startedAt: STARTED_LONG_AGO },
      });
      await reclaimStaleRuns(NOW, queue, TIMEOUT_MS);
      const failed = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(failed).toMatchObject({ status: "failed", error: WORKER_STOPPED_ERROR });
      expect(failed.finishedAt).toEqual(NOW);
      expect(await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } })).toMatchObject({
        failureStreak: 1,
        lastRunAt: NOW,
      });
    });

    it("retries a stale run once when several ticks reclaim it at once", async () => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running" });
      const queue = fakeQueue();

      await Promise.all(Array.from({ length: 5 }, () => reclaimStaleRuns(NOW, queue, TIMEOUT_MS)));

      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "pending",
        attempts: 2,
      });
      // One tick won the reset; the others saw it already done.
      expect(queue.added.filter((id) => id === `loop-run-${run.id}`)).toHaveLength(1);
    });

    it("fails a stale last attempt once when several ticks reclaim it at once", async () => {
      const loop = await loopDueAt(null);
      await runOf(loop.id, { status: "running", attempts: 2 });

      await Promise.all(
        Array.from({ length: 5 }, () => reclaimStaleRuns(NOW, fakeQueue(), TIMEOUT_MS)),
      );

      expect(await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } })).toMatchObject({
        failureStreak: 1,
      });
    });

    it("leaves a run still inside its timeout and grace alone", async () => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running" });
      await prisma.loopRun.update({
        where: { id: run.id },
        data: { startedAt: new Date(NOW.getTime() - TIMEOUT_MS - 4 * 60_000) },
      });

      await reclaimStaleRuns(NOW, fakeQueue(), TIMEOUT_MS);

      expect((await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
        "running",
      );
    });
    it("leaves a stale run that has a durable attempt to reconciliation, and resets one without", async () => {
      const loop = await loopDueAt(null);
      const durable = await runOf(loop.id, { status: "running" });
      await attemptOf(durable, { deadline: new Date(STARTED_LONG_AGO.getTime() + TIMEOUT_MS) });
      const legacy = await runOf((await loopDueAt(null)).id, { status: "running" });
      const queue = fakeQueue();

      await reclaimStaleRuns(NOW, queue, TIMEOUT_MS);

      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: durable.id } })).toMatchObject({
        status: "running",
        attempts: 1,
        startedAt: STARTED_LONG_AGO,
      });
      expect(queue.added).not.toContain(`loop-run-${durable.id}`);
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({
        status: "pending",
        attempts: 2,
        startedAt: null,
      });
      expect(queue.added).toContain(`loop-run-${legacy.id}`);
    });
  });

  describe("finishLoopRun", () => {
    it("saves a quiet First look report only for the winning attempt", async () => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running", trigger: "first_look" });
      const target = { ...run, fromStatus: "running" as const, metadata: { model: "test" } };
      const finish = {
        status: "quiet" as const,
        summary: "Limited sample.\nOnly two traces.",
        metadata: { agentStatus: "budget_exhausted" },
      };
      expect(await finishLoopRun(target, finish, NOW, async () => false)).toBe(false);
      const untouched = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(untouched.summary).toBeNull();
      expect(untouched.metadata ?? {}).not.toHaveProperty("reportV1");
      expect(await finishLoopRun(target, finish, NOW)).toBe(true);
      expect(await finishLoopRun(target, { ...finish, summary: "Late." }, NOW)).toBe(false);
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "quiet",
        summary: finish.summary,
        metadata: {
          model: "test",
          agentStatus: "budget_exhausted",
          reportV1: {
            version: 1,
            blocks: [
              { kind: "headline", text: "Limited sample." },
              { kind: "paragraph", lines: ["Only two traces."] },
            ],
          },
        },
      });
    });

    it.each([
      ["manual", "quiet"],
      ["schedule", "quiet"],
      ["first_look", "timed_out"],
      ["first_look", "failed"],
    ] as const)("leaves %s / %s summaries untouched", async (trigger, status) => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running", trigger });
      const summary = "Original\n1. **Slow.**\nFix prompt: Cache.";
      await finishLoopRun({ ...run, fromStatus: "running" }, { status, summary }, NOW);
      const saved = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(saved.summary).toBe(summary);
      expect(saved.metadata ?? {}).not.toHaveProperty("reportV1");
    });

    it("lands once when a reclaim and a late worker finish the same run", async () => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running" });
      const target = { ...run, fromStatus: "running" as const };

      const results = await Promise.all([
        finishLoopRun(target, { status: "failed", error: WORKER_STOPPED_ERROR }, NOW),
        finishLoopRun(target, { status: "quiet", summary: "done" }, NOW),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
      const finished = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
      const streak = (await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } }))
        .failureStreak;
      // Whichever won, the Loop was settled once, by that outcome.
      expect(streak).toBe(finished.status === "failed" ? 1 : 0);
    });

    it("does not let a first try that outlived its reclaim finish the retry", async () => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running" });
      // The first try's worker took the run as it was before the reclaim.
      const firstTry = { ...run, fromStatus: "running" as const };

      await reclaimStaleRuns(NOW, fakeQueue(), TIMEOUT_MS);
      // The retry was picked up and is running now.
      await prisma.loopRun.update({
        where: { id: run.id },
        data: { status: "running", startedAt: NOW },
      });
      const retry = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(retry.attempts).toBe(firstTry.attempts + 1);

      expect(await finishLoopRun(firstTry, { status: "quiet", summary: "late" }, NOW)).toBe(false);
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "running",
        summary: null,
        finishedAt: null,
      });
      expect(
        (await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } })).lastRunAt,
      ).toBeNull();

      const retryTarget = { ...retry, fromStatus: "running" as const };
      expect(await finishLoopRun(retryTarget, { status: "quiet", summary: "done" }, NOW)).toBe(
        true,
      );
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "quiet",
        summary: "done",
      });
    });
  });

  describe("republishPendingFindings", () => {
    const PAST_GRACE = new Date(NOW.getTime() - LOOP_PUBLISH_GRACE_MS - 60_000);

    it("republishes findings left pending past the grace period, then clears them", async () => {
      const loop = await loopDueAt(null);
      const run = await acceptedRun(loop.id, PAST_GRACE);

      const counts = await republishPendingFindings(NOW);

      expect(counts).toEqual({ published: 1, gave_up: 0 });
      expect(mocks.writeDetectorFinding).toHaveBeenCalledTimes(2);
      expect(mocks.writeDetectorRun).toHaveBeenCalledTimes(2);
      // The hits keep the time the run accepted them.
      for (const [row] of mocks.writeDetectorRun.mock.calls) {
        expect(row).toMatchObject({
          detectorId: loop.detectorId,
          timestampMs: PAST_GRACE.getTime(),
        });
      }
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
      const row = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(row).toMatchObject({ status: "succeeded", error: null, metadata: { model: "m" } });
      expect(await pendingOf(run.id)).toBeUndefined();
    });

    it("leaves runs with nothing pending, and runs inside the grace period, alone", async () => {
      const loop = await loopDueAt(null);
      const fresh = await acceptedRun(loop.id, new Date(NOW.getTime() - 60_000));
      const done = await prisma.$transaction((tx) =>
        createRun(tx, {
          loopId: loop.id,
          projectId: ids.project,
          trigger: "schedule",
          status: "succeeded",
          data: { finishedAt: PAST_GRACE, findingKeys: ["a"], metadata: { model: "m" } },
        }),
      );

      await republishPendingFindings(NOW);

      expect(mocks.writeDetectorFinding).not.toHaveBeenCalled();
      expect(mocks.enqueueSignalHits).not.toHaveBeenCalled();
      expect(await pendingOf(fresh.id)).toBeDefined();
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: done.id } })).toMatchObject({
        metadata: { model: "m" },
        error: null,
      });
      // Out of the way of the later ticks below.
      await prisma.loopRun.delete({ where: { id: fresh.id } });
    });

    it("keeps the findings pending when the writes fail, and retries them every tick", async () => {
      const loop = await loopDueAt(null);
      const run = await acceptedRun(loop.id, PAST_GRACE);
      mocks.writeDetectorFinding.mockRejectedValue(new Error("Backend API error 503"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      expect(await republishPendingFindings(NOW)).toEqual({ published: 0, gave_up: 0 });
      expect(await republishPendingFindings(NOW)).toEqual({ published: 0, gave_up: 0 });
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        error: null,
        metadata: { [PENDING_FINDINGS_KEY]: expect.anything() },
      });

      mocks.writeDetectorFinding.mockReset().mockResolvedValue(undefined);
      expect(await republishPendingFindings(NOW)).toMatchObject({ published: 1 });
      expect(await pendingOf(run.id)).toBeUndefined();
      vi.mocked(console.error).mockRestore();
    });

    it("gives up on a run that still fails past the give-up age, keeping it succeeded", async () => {
      const loop = await loopDueAt(null);
      const pastGiveUp = new Date(NOW.getTime() - LOOP_PUBLISH_GIVE_UP_MS - 60_000);
      const run = await acceptedRun(loop.id, pastGiveUp);
      mocks.writeDetectorFinding.mockRejectedValue(new Error("Backend API error 503"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      expect(await republishPendingFindings(NOW)).toMatchObject({ gave_up: 1 });

      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "succeeded",
        error: LOOP_FINDINGS_FAILED,
        findingKeys: ["tool-timeouts"],
      });
      expect(await pendingOf(run.id)).toBeUndefined();
      vi.mocked(console.error).mockRestore();
    });

    it("rewrites the same hits when several ticks republish at once", async () => {
      const loop = await loopDueAt(null);
      const run = await acceptedRun(loop.id, PAST_GRACE);

      await Promise.all(Array.from({ length: 4 }, () => republishPendingFindings(NOW)));

      const runIds = mocks.writeDetectorRun.mock.calls.map(([row]) => row.runId);
      expect(new Set(runIds).size).toBe(2);
      expect(await pendingOf(run.id)).toBeUndefined();
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        error: null,
      });
    });

    it("republishes at most a batch of runs per tick, oldest finish first", async () => {
      const loop = await loopDueAt(null);
      const runs = [];
      for (let i = 0; i <= LOOP_PUBLISH_BATCH; i++) {
        runs.push(await acceptedRun(loop.id, new Date(PAST_GRACE.getTime() - i * 1_000)));
      }

      expect(await republishPendingFindings(NOW)).toMatchObject({
        published: LOOP_PUBLISH_BATCH,
      });
      // The newest finish waits for the next tick.
      expect(await pendingOf(runs[0]!.id)).toBeDefined();
      for (const run of runs.slice(1)) expect(await pendingOf(run.id)).toBeUndefined();

      expect(await republishPendingFindings(NOW)).toMatchObject({ published: 1 });
      expect(await pendingOf(runs[0]!.id)).toBeUndefined();
    });
  });

  describe("republishPendingFindings with a backlog", () => {
    const TICK_MS = 5 * 60_000; // DEFAULT_LOOP_TICK_CRON

    /** Runs that all finished together, ticked every 5 minutes; the first `failingTicks` can't write. */
    async function backlog(size: number, finishedAt: Date, failingTicks = 0) {
      const loop = await loopDueAt(null);
      const runs = [];
      for (let i = 0; i < size; i++) {
        // A millisecond apart, so each hit's timestamp names its run.
        runs.push(await acceptedRun(loop.id, new Date(finishedAt.getTime() + i)));
      }
      let gaveUp = 0;
      vi.spyOn(console, "error").mockImplementation(() => {});
      for (let tick = 1; tick <= 8; tick++) {
        const now = new Date(finishedAt.getTime() + tick * TICK_MS);
        if (tick <= failingTicks) {
          mocks.writeDetectorFinding.mockRejectedValue(new Error("Backend API error 503"));
        } else {
          mocks.writeDetectorFinding.mockResolvedValue(undefined);
        }
        gaveUp += (await republishPendingFindings(now)).gave_up;
      }
      vi.mocked(console.error).mockRestore();
      const attempted = new Set(mocks.writeDetectorRun.mock.calls.map(([row]) => row.timestampMs));
      const neverAttempted = runs.filter((run) => !attempted.has(run.finishedAt!.getTime())).length;
      return { gaveUp, neverAttempted };
    }

    // All dated before every other run in this file, which keeps them out of these ticks.
    it("publishes a backlog that fits in the ticks before the give-up age", async () => {
      expect(await backlog(10, new Date("1998-01-01T10:00:00Z"))).toEqual({
        gaveUp: 0,
        neverAttempted: 0,
      });
    });

    it("gives up on no run it never tried to publish", async () => {
      const { neverAttempted } = await backlog(25, new Date("1999-01-01T10:00:00Z"));

      expect(neverAttempted).toBe(0);
    });

    it("publishes every run of a backlog once a 15 minute outage ends", async () => {
      expect(await backlog(25, new Date("1997-01-01T10:00:00Z"), 3)).toEqual({
        gaveUp: 0,
        neverAttempted: 0,
      });
    });
  });

  describe("enqueue", () => {
    it("enqueues a pending run under its deterministic job id", async () => {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "pending" });
      const queue = fakeQueue();

      await enqueuePendingRuns(queue);

      expect(queue.added.filter((id) => id === `loop-run-${run.id}`)).toHaveLength(1);
    });

    it("claims a due Loop and enqueues its new run in the same tick", async () => {
      const loop = await loopDueAt(SLOT);
      const queue = fakeQueue();

      await runLoopTick(NOW, queue);

      const run = await prisma.loopRun.findFirstOrThrow({ where: { loopId: loop.id } });
      expect(queue.jobs.has(`loop-run-${run.id}`)).toBe(true);
    });
  });

  describe("startLoopRun", () => {
    it("starts only one of two Loops' runs racing for the project's last daily run", async () => {
      // A project of its own, so no other test's runs count toward its cap.
      const projectId = `p_cap_${suffix}`;
      await prisma.project.create({
        data: { id: projectId, workspaceId: ids.workspace, name: "cap" },
      });
      const filler = await loopDueAt(null, "active", projectId);
      // Running runs count before they have a session: 23 of 24 used.
      for (let i = 0; i < LOOP_LIMITS.runsPerProjectPerDay - 1; i++) {
        await runOf(filler.id, { status: "running" }, projectId);
      }
      const first = await runOf(
        (await loopDueAt(null, "active", projectId)).id,
        {
          status: "pending",
        },
        projectId,
      );
      const second = await runOf(
        (await loopDueAt(null, "active", projectId)).id,
        {
          status: "pending",
        },
        projectId,
      );

      const outcomes = await Promise.all([startLoopRun(first), startLoopRun(second)]);

      expect(outcomes.sort()).toEqual(["skipped", "started"]);
      const runs = await prisma.loopRun.findMany({
        where: { id: { in: [first.id, second.id] } },
        select: { status: true },
      });
      expect(runs.map((r) => r.status).sort()).toEqual(["running", "skipped_blocked"]);
    });

    it("refuses as taken when the run's attempt is no longer the caller's", async () => {
      const loop = await loopDueAt(null);
      const loaded = await runOf(loop.id, { status: "pending" });
      // A reclaim moved the run to its next attempt after this worker loaded it.
      await prisma.loopRun.update({ where: { id: loaded.id }, data: { attempts: 2 } });

      expect(await startLoopRun(loaded)).toBe("taken");
      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: loaded.id } })).toMatchObject({
        status: "pending",
        attempts: 2,
        startedAt: null,
      });
      expect(await startLoopRun({ ...loaded, attempts: 2 })).toBe("started");
    });
  });

  // Last in the file: the tick tests above would enqueue its pending runs.
  describe("first look sweep", () => {
    const HOUR_MS = 3_600_000;
    const DAY_MS = 24 * HOUR_MS;
    /** Before every signup here, so only the 14 days count unless a test moves it. */
    const CUTOFF = new Date(NOW.getTime() - 30 * DAY_MS);
    const READY = { traces: 200, modelOrToolTraces: 200 };
    const FIRST_LOOK_NAME = FIRST_LOOK_TEMPLATE.name;
    /** Stats per project; any other project (also outside this file) reads as no traces. */
    const stats = new Map<string, { traces: number; modelOrToolTraces: number } | Error>();
    let projectCount = 0;
    /** The shared database's cutoff, put back afterwards. */
    let priorCutoff: Date | null = null;

    const setCutoff = (startedAt: Date) =>
      prisma.firstLookTracking.upsert({
        where: { id: 1 },
        create: { id: 1, startedAt },
        update: { startedAt },
      });

    beforeAll(async () => {
      priorCutoff =
        (await prisma.firstLookTracking.findUnique({ where: { id: 1 } }))?.startedAt ?? null;
    });
    afterAll(async () => {
      await prisma.workspace.deleteMany({ where: { id: { startsWith: `w_fl_${suffix}_` } } });
      await prisma.user.deleteMany({ where: { id: { startsWith: `u_fl_${suffix}_` } } });
      if (priorCutoff) await setCutoff(priorCutoff);
      else await prisma.firstLookTracking.deleteMany({});
    });
    beforeEach(async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      mocks.firstLookStats.mockReset().mockImplementation(async (projectId: string) => {
        const answer = stats.get(projectId) ?? { traces: 0, modelOrToolTraces: 0 };
        if (answer instanceof Error) throw answer;
        return answer;
      });
      await setCutoff(CUTOFF);
    });

    /** A workspace created by a user who signed up `signupDaysAgo` before NOW; null: no creator. */
    async function newWorkspace(signupDaysAgo: number | null) {
      projectCount += 1;
      const userId = `u_fl_${suffix}_${projectCount}`;
      if (signupDaysAgo !== null) {
        await prisma.user.create({
          data: {
            id: userId,
            email: `${userId}@example.com`,
            createdAt: new Date(NOW.getTime() - signupDaysAgo * DAY_MS),
          },
        });
      }
      const workspace = await prisma.workspace.create({
        data: {
          id: `w_fl_${suffix}_${projectCount}`,
          name: `fl ${projectCount}`,
          createdBy: signupDaysAgo === null ? null : userId,
        },
      });
      return { workspaceId: workspace.id, userId };
    }

    /** A project in a workspace of its own whose first trace came `firstTraceHoursAgo` before NOW. */
    async function newProject(
      firstTraceHoursAgo: number | null,
      answer: { traces: number; modelOrToolTraces: number } | Error = READY,
      signupDaysAgo: number | null = 1,
    ) {
      const { workspaceId } = await newWorkspace(signupDaysAgo);
      const id = `p_fl_${suffix}_${projectCount}`;
      await prisma.project.create({
        data: {
          id,
          workspaceId,
          name: `fl ${projectCount}`,
          firstTraceReceiveTime:
            firstTraceHoursAgo === null
              ? null
              : new Date(NOW.getTime() - firstTraceHoursAgo * HOUR_MS),
        },
      });
      stats.set(id, answer);
      return id;
    }

    const projectRow = (id: string) => prisma.project.findUniqueOrThrow({ where: { id } });
    const loopsOf = (projectId: string) => prisma.loop.findMany({ where: { projectId } });
    const firstLookRuns = (projectId: string) =>
      prisma.loopRun.findMany({
        where: { projectId, trigger: "first_look" },
        orderBy: { seq: "asc" },
      });
    const wasAsked = (projectId: string) =>
      mocks.firstLookStats.mock.calls.some(([id]) => id === projectId);

    /** A project whose First look was created, its run ended in `status`. */
    async function firstLookEnded(status: string) {
      const projectId = await newProject(25);
      await runFirstLookSweep(NOW);
      const [run] = await firstLookRuns(projectId);
      await prisma.loopRun.update({ where: { id: run!.id }, data: { status } });
      return { projectId, loopId: run!.loopId };
    }

    /** Ends the project's latest First look run in `status`. */
    async function endLatest(projectId: string, status: string) {
      const runs = await firstLookRuns(projectId);
      await prisma.loopRun.update({ where: { id: runs.at(-1)!.id }, data: { status } });
    }

    it("creates one paused First look Loop with one pending run for a new signup's project", async () => {
      const projectId = await newProject(25);
      await runFirstLookSweep(NOW);

      const loops = await loopsOf(projectId);
      expect(loops).toHaveLength(1);
      expect(loops[0]).toMatchObject({
        name: FIRST_LOOK_NAME,
        template: null,
        instructions: FIRST_LOOK_TEMPLATE.defaultInstructions,
        createdBy: "system:first-look",
        status: "paused",
      });
      const runs = await firstLookRuns(projectId);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ loopId: loops[0]!.id, status: "pending" });
      expect((await projectRow(projectId)).firstLookTime).toEqual(NOW);

      // A second sweep leaves it alone.
      await runFirstLookSweep(NOW);
      expect(await loopsOf(projectId)).toHaveLength(1);
      expect(await prisma.loopRun.count({ where: { projectId } })).toBe(1);
    });

    it("creates exactly one Loop when two sweeps run at once", async () => {
      const projectId = await newProject(25);
      await Promise.all([runFirstLookSweep(NOW), runFirstLookSweep(NOW)]);
      expect(await loopsOf(projectId)).toHaveLength(1);
      expect(await firstLookRuns(projectId)).toHaveLength(1);
    });

    it("skips a user who signed up before the cutoff", async () => {
      await setCutoff(new Date(NOW.getTime() - 5 * DAY_MS));
      const before = await newProject(25, READY, 6);
      const after = await newProject(25, READY, 4);
      await runFirstLookSweep(NOW);
      expect(wasAsked(before)).toBe(false);
      expect(await loopsOf(before)).toHaveLength(0);
      expect(await loopsOf(after)).toHaveLength(1);
    });

    it("skips a user who signed up over 14 days ago, even with a recent first trace", async () => {
      const projectId = await newProject(25, READY, 15);
      await runFirstLookSweep(NOW);
      expect(wasAsked(projectId)).toBe(false);
      expect(await loopsOf(projectId)).toHaveLength(0);
      expect((await projectRow(projectId)).firstLookTime).toBeNull();
    });

    it("skips a banned owner's project", async () => {
      const projectId = await newProject(25);
      const { workspace } = await prisma.project.findUniqueOrThrow({
        where: { id: projectId },
        select: { workspace: { select: { createdBy: true } } },
      });
      await prisma.user.update({ where: { id: workspace.createdBy! }, data: { banned: true } });
      await runFirstLookSweep(NOW);
      expect(wasAsked(projectId)).toBe(false);
      expect(await loopsOf(projectId)).toHaveLength(0);
    });

    it("skips a workspace with no creator, and a project with no first trace", async () => {
      const noCreator = await newProject(25, READY, null);
      const noTrace = await newProject(null);
      await runFirstLookSweep(NOW);
      for (const projectId of [noCreator, noTrace]) {
        expect(wasAsked(projectId)).toBe(false);
        expect(await loopsOf(projectId)).toHaveLength(0);
      }
    });

    it("records the cutoff on its first sweep, once, and never moves it", async () => {
      await prisma.firstLookTracking.deleteMany({});
      await Promise.all([runFirstLookSweep(NOW), runFirstLookSweep(NOW)]);
      const recorded = await prisma.firstLookTracking.findMany();
      expect(recorded).toHaveLength(1);

      await runFirstLookSweep(new Date(NOW.getTime() + DAY_MS));
      expect(await prisma.firstLookTracking.findMany()).toEqual(recorded);
    });

    it("still creates a First look in a project that has other Loops", async () => {
      const projectId = await newProject(25);
      await loopDueAt(null, "paused", projectId);
      await runFirstLookSweep(NOW);
      const loops = await loopsOf(projectId);
      expect(loops).toHaveLength(2);
      expect(loops.filter((l) => l.createdBy === FIRST_LOOK.actor)).toHaveLength(1);
      expect(await firstLookRuns(projectId)).toHaveLength(1);
    });

    it("claims a project at the Loop cap so it is not tried again, and creates nothing", async () => {
      const projectId = await newProject(25);
      for (let i = 0; i < LOOP_LIMITS.loopsPerProject; i++) {
        await loopDueAt(null, "paused", projectId);
      }
      await runFirstLookSweep(NOW);
      expect(await loopsOf(projectId)).toHaveLength(LOOP_LIMITS.loopsPerProject);
      expect(await firstLookRuns(projectId)).toHaveLength(0);
      expect((await projectRow(projectId)).firstLookTime).toEqual(NOW);

      await prisma.project.update({ where: { id: projectId }, data: { firstLookTime: null } });
      expect(await startFirstLook(projectId, NOW)).toBe("at_cap");
      expect((await projectRow(projectId)).firstLookTime).toEqual(NOW);
    });

    it("claims a project that already has a Loop named First look, and creates nothing", async () => {
      const projectId = await newProject(25);
      const loop = await loopDueAt(null, "paused", projectId);
      await prisma.loop.update({ where: { id: loop.id }, data: { name: FIRST_LOOK_NAME } });
      expect(await startFirstLook(projectId, NOW)).toBe("exists");
      expect((await projectRow(projectId)).firstLookTime).toEqual(NOW);
      expect(await loopsOf(projectId)).toHaveLength(1);
      expect(await firstLookRuns(projectId)).toHaveLength(0);
    });

    it("waits while the gate is not passed", async () => {
      const projectId = await newProject(25, { traces: 10, modelOrToolTraces: 10 });
      await runFirstLookSweep(NOW);
      expect(wasAsked(projectId)).toBe(true);
      expect(await loopsOf(projectId)).toHaveLength(0);
      expect((await projectRow(projectId)).firstLookTime).toBeNull();
    });

    it("waits when the stats cannot be read, without claiming the project", async () => {
      const projectId = await newProject(25, new Error("backend down"));
      await runFirstLookSweep(NOW);
      expect(wasAsked(projectId)).toBe(true);
      expect(await loopsOf(projectId)).toHaveLength(0);
      expect((await projectRow(projectId)).firstLookTime).toBeNull();
    });

    it("pages through more candidates than one page holds", async () => {
      const { workspaceId } = await newWorkspace(1);
      // Pages split on id.
      const firstTraceReceiveTime = new Date(NOW.getTime() - 25 * HOUR_MS);
      const projectIds = Array.from(
        { length: FIRST_LOOK_PAGE_SIZE + 1 },
        (_, i) => `p_fl_${suffix}_page_${String(i).padStart(3, "0")}`,
      );
      await prisma.project.createMany({
        data: projectIds.map((id) => ({ id, workspaceId, name: id, firstTraceReceiveTime })),
      });
      // All ready, so whichever project ends a page is claimed and leaves the set mid-sweep.
      for (const id of projectIds) stats.set(id, READY);

      const result = await runFirstLookSweep(NOW);
      expect(result.checked).toBeGreaterThan(FIRST_LOOK_PAGE_SIZE);
      expect(projectIds.filter((id) => !wasAsked(id))).toEqual([]);
      const claimed = await prisma.project.count({
        where: { id: { in: projectIds }, firstLookTime: { not: null } },
      });
      expect(claimed).toBe(projectIds.length);
    });

    it("stops at shutdown without reading stats or claiming", async () => {
      const projectId = await newProject(25);
      const shutdown = new AbortController();
      shutdown.abort();
      await runFirstLookSweep(NOW, shutdown.signal);
      expect(wasAsked(projectId)).toBe(false);
      expect(await firstLookRuns(projectId)).toHaveLength(0);
    });

    it.each(["failed", "timed_out"])("retries a First look run that ended %s", async (status) => {
      const { projectId, loopId } = await firstLookEnded(status);
      await runFirstLookSweep(NOW);
      const runs = await firstLookRuns(projectId);
      expect(runs.map((r) => r.status)).toEqual([status, "pending"]);
      expect(runs[1]!.loopId).toBe(loopId);

      // Another sweep while the retry waits adds nothing.
      await runFirstLookSweep(NOW);
      expect(await firstLookRuns(projectId)).toHaveLength(2);
    });

    it("retries up to 3 times, then stops at 4 First look runs", async () => {
      const { projectId } = await firstLookEnded("failed");
      for (const status of ["timed_out", "failed", "failed"]) {
        await runFirstLookSweep(NOW);
        await endLatest(projectId, status);
      }
      expect(await firstLookRuns(projectId)).toHaveLength(FIRST_LOOK.maxRuns);
      await runFirstLookSweep(NOW);
      expect((await firstLookRuns(projectId)).map((r) => r.status)).toEqual([
        "failed",
        "timed_out",
        "failed",
        "failed",
      ]);
      expect(await retryFirstLook(projectId)).toBe("not_needed");
    });

    it.each(["quiet", "succeeded", "skipped_no_traces", "skipped_paused", "skipped_blocked"])(
      "does not retry after a run that ended %s",
      async (status) => {
        const { projectId } = await firstLookEnded(status);
        await runFirstLookSweep(NOW);
        expect(await firstLookRuns(projectId)).toHaveLength(1);

        // Not even when a later one failed.
        const [run] = await firstLookRuns(projectId);
        await prisma.$transaction((tx) =>
          createRun(tx, {
            loopId: run!.loopId,
            projectId,
            trigger: "first_look",
            status: "failed",
          }),
        );
        await runFirstLookSweep(NOW);
        expect(await firstLookRuns(projectId)).toHaveLength(2);
        expect(await retryFirstLook(projectId)).toBe("not_needed");
      },
    );

    it("does not retry once someone paused, resumed or edited the Loop", async () => {
      const { projectId, loopId } = await firstLookEnded("failed");
      await prisma.loop.update({ where: { id: loopId }, data: { userTouchTime: NOW } });
      await runFirstLookSweep(NOW);
      expect(await firstLookRuns(projectId)).toHaveLength(1);
      expect(await retryFirstLook(projectId)).toBe("not_needed");
    });

    it("does not retry when an edit commits while the retry waits for the Loop lock", async () => {
      const { projectId, loopId } = await firstLookEnded("failed");
      let retry: ReturnType<typeof retryFirstLook> | undefined;
      // Holds the Loop row like updateLoop does.
      await prisma.$transaction(async (tx) => {
        await tx.loop.update({
          where: { id: loopId },
          data: { instructions: "edited", userTouchTime: NOW },
        });
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        retry = retryFirstLook(projectId);
        await vi.waitFor(async () => {
          const blocked = await prisma.$queryRaw<unknown[]>`
            SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          expect(blocked).toHaveLength(1);
        });
      });
      expect(await retry).toBe("not_needed");
      expect(await firstLookRuns(projectId)).toHaveLength(1);
    });

    const touches: Record<string, (id: string) => Promise<unknown>> = {
      edits: (id) =>
        prisma.loop.update({ where: { id }, data: { instructions: "edited", userTouchTime: NOW } }),
      "resumes then pauses": async (id) => {
        for (const status of ["active", "paused"]) {
          await prisma.loop.update({ where: { id }, data: { status, userTouchTime: NOW } });
        }
      },
    };

    it.each(Object.keys(touches))(
      "skips a waiting retry when the user %s the Loop",
      async (touch) => {
        const { projectId, loopId } = await firstLookEnded("failed");
        await runFirstLookSweep(NOW);
        await touches[touch]!(loopId);
        const retry = (await firstLookRuns(projectId))[1]!;

        expect(await startLoopRun(retry)).toBe("skipped");
        expect((await firstLookRuns(projectId))[1]).toMatchObject({
          status: "skipped_paused",
          error: LOOP_USER_TOUCH_SKIP,
        });
      },
    );

    it("starts a waiting retry nobody touched", async () => {
      const { projectId } = await firstLookEnded("failed");
      await runFirstLookSweep(NOW);
      const retry = (await firstLookRuns(projectId))[1]!;

      expect(await startLoopRun(retry)).toBe("started");
    });

    it.each(["active", "paused_by_system"])(
      "does not retry when the Loop is %s",
      async (status) => {
        const { projectId, loopId } = await firstLookEnded("failed");
        await prisma.loop.update({ where: { id: loopId }, data: { status } });
        await runFirstLookSweep(NOW);
        expect(await firstLookRuns(projectId)).toHaveLength(1);
        expect(await retryFirstLook(projectId)).toBe("not_needed");
      },
    );

    it("does not retry once the owner's signup is over 14 days old", async () => {
      const { projectId } = await firstLookEnded("failed");
      const { workspace } = await prisma.project.findUniqueOrThrow({
        where: { id: projectId },
        select: { workspace: { select: { createdBy: true } } },
      });
      await prisma.user.update({
        where: { id: workspace.createdBy! },
        data: { createdAt: new Date(NOW.getTime() - 15 * DAY_MS) },
      });
      await runFirstLookSweep(NOW);
      expect(await firstLookRuns(projectId)).toHaveLength(1);
    });
  });
  async function attemptOf(
    run: { id: string; attempts: number },
    data: { deadline: Date; result?: Prisma.InputJsonValue; owner?: string; leaseUntil?: Date },
  ) {
    const session = await prisma.aISession.create({
      data: { projectId: ids.project, workspaceId: ids.workspace },
    });
    await prisma.loopRun.update({ where: { id: run.id }, data: { sessionId: session.id } });
    await prisma.loopRunAttempt.create({
      data: { runId: run.id, attempt: run.attempts, sessionId: session.id, ...data },
    });
  }
  const stored = (findings: Prisma.InputJsonObject[] = []) => ({
    status: "submitted",
    summary: "Complete",
    tracesRead: 2,
    toolCalls: 3,
    costUsd: 0.25,
    error: null,
    modelUsed: null,
    findings,
  });

  it("accepts a stored durable result once across concurrent reconcilers", async () => {
    const loop = await loopDueAt(null);
    const run = await runOf(loop.id, { status: "running" });
    await attemptOf(run, { deadline: new Date(Date.now() - 1000), result: stored() });
    await Promise.all([reconcileDurableRuns(new Date()), reconcileDurableRuns(new Date())]);
    const completed = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(completed).toMatchObject({ status: "quiet", summary: "Complete", tracesRead: 2 });
    expect(Number(completed.costUsd)).toBe(0.25);
    const updatedLoop = await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } });
    expect(updatedLoop.failureStreak).toBe(0);
  });
  it("reconciles findings with dispatch disabled", async () => {
    vi.stubEnv("LOOP_DURABLE_EXECUTION", "false");
    try {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running" });
      await attemptOf(run, {
        deadline: new Date(Date.now() + 60_000),
        result: stored([
          {
            key: "tool-timeouts",
            title: "Tool calls time out",
            covers: "Traces where a tool call times out.",
            summary: "Two traces hit the tool timeout.",
            traceIds: ["t1", "t2"],
          },
        ]),
      });
      await reconcileDurableRuns(new Date());
      const completed = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
      expect(completed).toMatchObject({ status: "succeeded", findingKeys: ["tool-timeouts"] });
      expect(mocks.writeDetectorFinding).toHaveBeenCalledTimes(2);
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
      await reconcileDurableRuns(new Date());
      expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("ends an expired owner as lost without enqueueing another execution", async () => {
    const loop = await loopDueAt(null);
    const run = await runOf(loop.id, { status: "running" });
    await attemptOf(run, {
      deadline: new Date(Date.now() + 60_000),
      owner: `lost-${suffix}`,
      leaseUntil: new Date(Date.now() - 1),
    });
    const queue = fakeQueue();
    await reclaimStaleRuns(new Date(), queue);
    await reconcileDurableRuns(new Date());
    const ended = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(ended).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "The agent executing this loop stopped.",
    });
    expect(queue.added).not.toContain(`loop-run-${run.id}`);
  });

  it("ends a stored result that fails the contract as failed", async () => {
    const loop = await loopDueAt(null);
    const run = await runOf(loop.id, { status: "running" });
    await attemptOf(run, {
      deadline: new Date(Date.now() + 60_000),
      result: { status: "submitted", summary: 42 },
    });
    await reconcileDurableRuns(new Date());
    expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "failed",
      error: "The agent returned an invalid result.",
      findingKeys: [],
    });
    expect(mocks.writeDetectorFinding).not.toHaveBeenCalled();
  });

  const overCapFindings = Array.from({ length: LOOP_LIMITS.findingsPerRun + 1 }, (_, i) => ({
    key: `problem-${i + 1}`,
    title: `Problem ${i + 1}`,
    covers: "Traces that show the problem.",
    summary: "Seen in two traces.",
    traceIds: ["t1"],
  }));

  it("ends a scheduled run's stored result with more findings than its cap allows as failed", async () => {
    const loop = await loopDueAt(null);
    const run = await runOf(loop.id, { status: "running" });
    await attemptOf(run, {
      deadline: new Date(Date.now() + 60_000),
      result: stored(overCapFindings),
    });
    await reconcileDurableRuns(new Date());
    expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "failed",
      error: "The agent returned an invalid result.",
      findingKeys: [],
    });
    expect(mocks.writeDetectorFinding).not.toHaveBeenCalled();
  });

  it("recovers and publishes a stored First look result above the scheduled cap", async () => {
    const loop = await loopDueAt(null);
    const run = await runOf(loop.id, { status: "running", trigger: "first_look" });
    await attemptOf(run, {
      deadline: new Date(Date.now() + 60_000),
      result: {
        ...stored(overCapFindings),
        summary: "Repeated reads.\n1. [Speed] Six reads.\nFix prompt: Cache the result.",
      },
    });

    await reconcileDurableRuns(new Date());

    expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
      status: "succeeded",
      findingKeys: overCapFindings.map((finding) => finding.key),
      summary: "Repeated reads.\n1. [Speed] Six reads.",
      metadata: {
        agentStatus: "submitted",
        reportV1: {
          version: 1,
          blocks: [
            { kind: "headline", text: "Repeated reads." },
            { kind: "item", item: { lines: ["Six reads."], fix: ["Cache the result."] } },
          ],
        },
      },
    });
    expect(await pendingOf(run.id)).toBeUndefined();
    expect(mocks.writeDetectorFinding).toHaveBeenCalledTimes(overCapFindings.length);
    expect(mocks.writeDetectorRun).toHaveBeenCalledTimes(overCapFindings.length);
    expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
  });

  it("accepts and publishes a stored result's findings once over two ticks", async () => {
    const loop = await loopDueAt(null);
    const run = await runOf(loop.id, { status: "running" });
    await attemptOf(run, {
      deadline: new Date(Date.now() + 60_000),
      result: stored([
        {
          key: "tool-timeouts",
          title: "Tool calls time out",
          covers: "Traces where a tool call times out.",
          summary: "Two traces hit the tool timeout.",
          traceIds: ["t1", "t2"],
        },
      ]),
    });

    await reconcileDurableRuns(new Date());
    const first = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(first).toMatchObject({ status: "succeeded", findingKeys: ["tool-timeouts"] });
    expect(await pendingOf(run.id)).toBeUndefined();
    const writes = mocks.writeDetectorFinding.mock.calls.length;
    const runWrites = mocks.writeDetectorRun.mock.calls.length;
    expect(writes).toBeGreaterThan(0);
    const streak = (await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } })).failureStreak;

    await reconcileDurableRuns(new Date());
    const second = await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(second).toEqual(first);
    expect(mocks.writeDetectorFinding).toHaveBeenCalledTimes(writes);
    expect(mocks.writeDetectorRun).toHaveBeenCalledTimes(runWrites);
    expect(mocks.enqueueSignalHits).toHaveBeenCalledTimes(1);
    expect((await prisma.loop.findUniqueOrThrow({ where: { id: loop.id } })).failureStreak).toBe(
      streak,
    );
  });

  describe("a dispatched attempt waiting for an agent slot", () => {
    /** A running run on a session of its own, started at `startedAt`. */
    async function startedRun(startedAt: Date) {
      const loop = await loopDueAt(null);
      const run = await runOf(loop.id, { status: "running" });
      const session = await prisma.aISession.create({
        data: { projectId: ids.project, workspaceId: ids.workspace },
      });
      await prisma.loopRun.update({
        where: { id: run.id },
        data: { sessionId: session.id, startedAt },
      });
      return { ...run, sessionId: session.id, loopId: loop.id };
    }
    const dispatch = (run: { id: string; sessionId: string }, timeoutMs: number) =>
      dispatchLoopAttempt(prisma, {
        runId: run.id,
        attempt: 1,
        sessionId: run.sessionId,
        timeoutMs,
        model: null,
        provider: null,
        source: null,
      });
    /** Until the DB clock, which claims and guards read, and this clock are past `deadline`. */
    const waitPast = (deadline: Date) =>
      vi.waitFor(
        async () => {
          const [{ past }] = await prisma.$queryRaw<Array<{ past: boolean }>>`
            SELECT ${deadline}::timestamp < (clock_timestamp() AT TIME ZONE 'UTC') AS past`;
          expect(past && Date.now() > deadline.getTime()).toBe(true);
        },
        { timeout: 10_000, interval: 100 },
      );

    it("times out an attempt never claimed before its deadline, without the agent running", async () => {
      const run = await startedRun(new Date());
      expect(await dispatch(run, 1_500)).toBe(true);
      const { deadline } = await prisma.loopRunAttempt.findUniqueOrThrow({
        where: { runId: run.id },
      });
      await waitPast(deadline);

      expect(await claimNextLoopAttempt(prisma, 30_000)).toBeNull();
      await reconcileDurableRuns(new Date());

      expect(await prisma.loopRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
        status: "timed_out",
        error: "The run exceeded its deadline.",
      });
      expect(
        await prisma.loopRunAttempt.findUniqueOrThrow({ where: { runId: run.id } }),
      ).toMatchObject({ owner: null, leaseUntil: null, result: null });
    });

    // BUG: the deadline runs from started_at at dispatch, so time spent waiting for an agent slot burns it.
    it.fails(
      "gives the third of three runs started together its budget once an agent slot frees",
      async () => {
        // The worker starts and dispatches all three at once: its processor returns
        // right after the dispatch, so its own concurrency never holds a run back.
        const startedAt = new Date();
        const runs = [];
        for (let i = 0; i < 3; i++) runs.push(await startedRun(startedAt));
        for (const run of runs) expect(await dispatch(run, 2_000)).toBe(true);
        const attempts = await prisma.loopRunAttempt.findMany({
          where: { runId: { in: runs.map((r) => r.id) } },
        });
        // One deadline for all three, fixed at dispatch from the shared started_at.
        expect(new Set(attempts.map((a) => a.deadline.getTime()))).toEqual(
          new Set([startedAt.getTime() + 2_000]),
        );

        // One agent replica, loopRunConcurrency() = 2: it claims two and is then full.
        const claimed = [
          await claimNextLoopAttempt(prisma, 30_000),
          await claimNextLoopAttempt(prisma, 30_000),
        ];
        const claimedIds = claimed.map((c) => c!.runId);
        expect(runs.map((r) => r.id)).toEqual(expect.arrayContaining(claimedIds));
        const waiting = runs.find((r) => !claimedIds.includes(r.id))!;

        // Both turns run for their whole budget; their slots free only at the deadline.
        await waitPast(attempts[0]!.deadline);
        const next = await claimNextLoopAttempt(prisma, 30_000);
        await reconcileDurableRuns(new Date());
        const { status, error } = await prisma.loopRun.findUniqueOrThrow({
          where: { id: waiting.id },
        });
        const { owner } = await prisma.loopRunAttempt.findUniqueOrThrow({
          where: { runId: waiting.id },
        });

        // The run that never got a slot should be claimed now and keep running.
        expect({ claimed: next?.runId ?? null, ran: owner !== null, status, error }).toEqual({
          claimed: waiting.id,
          ran: true,
          status: "running",
          error: null,
        });
      },
    );
  });
});
