/**
 * The usage ledger's cursor against a real Postgres with the migrations applied:
 * two runs that overlap freeze each hour once and compare each day once. Only a
 * real row lock shows that; the unit tests mock Prisma. Also, the comparison's
 * live side adds only the deleted-usage records applied within the day.
 * ClickHouse and metering are stubbed. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";

const mocks = vi.hoisted(() => ({
  logCounts: vi.fn(),
  logRepeats: vi.fn(),
  live: vi.fn(),
  afterCursorRead: { hook: null as null | (() => Promise<void>) },
}));

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return actual;
  // A real client with one seam: a test can hold a run just after it reads the
  // cursor, to line two runs up on the same day before either claims it.
  const prisma = new actual.PrismaClient({ datasources: { db: { url } } }).$extends({
    query: {
      usageHoursCursor: {
        async findUnique({ args, query }) {
          const cursor = await query(args);
          await mocks.afterCursorRead.hook?.();
          return cursor;
        },
      },
    },
  });
  return { ...actual, prisma };
});
vi.mock("../clickhouse.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clickhouse.js")>()),
  getUsageLogCounts: mocks.logCounts,
  getUsageLogRepeats: mocks.logRepeats,
  getWorkspaceUsageDetails: mocks.live,
}));

import { compareClosedDays, freezeUsageHours } from "../usageLedger.js";

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const workspaceId = `w_ledger_${suffix}`;
const projectId = `p_ledger_${suffix}`;

const HOUR_MS = 3_600_000;
const H0 = new Date("2026-12-01T00:00:00Z");
const hour = (n: number) => new Date(H0.getTime() + n * HOUR_MS);
const day = (n: number) => hour(24 * n);
const unlimited = { expired: () => false };

/** Resolves once `n` callers have arrived, so they all pass this point together. */
function barrier(n: number) {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return async () => {
    if (++arrived === n) open();
    await opened;
  };
}

describe.skipIf(!url)("usage ledger cursor on Postgres", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.afterCursorRead.hook = null;
    vi.spyOn(console, "log").mockImplementation(() => {});
    await prisma.usageHoursCursor.deleteMany({});
    await prisma.usageHour.deleteMany({ where: { projectId } });
    await prisma.deletedUsageHour.deleteMany({ where: { workspaceId } });
    await prisma.workspace.upsert({
      where: { id: workspaceId },
      create: { id: workspaceId, name: workspaceId, billingPlan: "free" },
      update: {},
    });
    await prisma.project.upsert({
      where: { id: projectId },
      create: { id: projectId, workspaceId, name: "p" },
      update: {},
    });
  });

  afterAll(async () => {
    await prisma.usageHoursCursor.deleteMany({});
    await prisma.usageHour.deleteMany({ where: { projectId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.$disconnect();
  });

  it("creates one cursor when two first runs start at once", async () => {
    const now = new Date("2026-12-03T10:05:00Z");

    await Promise.all([freezeUsageHours(now, unlimited), freezeUsageHours(now, unlimited)]);

    expect(await prisma.usageHoursCursor.findMany()).toEqual([
      expect.objectContaining({
        id: 1,
        startedAt: new Date("2026-12-03T10:00:00Z"),
        frozenThrough: new Date("2026-12-03T10:00:00Z"),
        comparedThrough: null,
      }),
    ]);
  });

  it("freezes each hour once when two runs overlap", async () => {
    await prisma.usageHoursCursor.create({ data: { id: 1, startedAt: H0, frozenThrough: H0 } });
    // Both runs read the first hour before either writes it, and each reads its own
    // span count, so whichever commits second would leave a trace if it wrote.
    const bothRead = barrier(2);
    let reads = 0;
    mocks.logCounts.mockImplementation(async ({ start }: { start: Date }) => {
      const spans = 100 + ++reads;
      if (start.getTime() === H0.getTime()) await bothRead();
      return { counts: [{ projectId, source: "user", traces: 1, spans }] };
    });
    const now = new Date(hour(4).getTime() + 30 * 60_000);

    const frozen = await Promise.all([
      freezeUsageHours(now, unlimited),
      freezeUsageHours(now, unlimited),
    ]);

    // One run froze all four closed hours; the other lost the first and stopped.
    expect(frozen.sort((a, b) => a - b)).toEqual([0, 4]);
    const rows = await prisma.usageHour.findMany({
      where: { projectId },
      orderBy: [{ hourStart: "asc" }, { meter: "asc" }],
    });
    expect(rows.map((r) => [r.hourStart, r.meter])).toEqual(
      [0, 1, 2, 3].flatMap((n) => [
        [hour(n), "spans"],
        [hour(n), "traces"],
      ]),
    );
    expect(rows.every((r) => r.workspaceId === workspaceId && r.source === "user")).toBe(true);
    // The first hour holds one of the two reads, written once.
    expect([101, 102]).toContain(rows[0]?.quantity);
    const cursor = await prisma.usageHoursCursor.findUniqueOrThrow({ where: { id: 1 } });
    expect(cursor.frozenThrough).toEqual(hour(4));
  });

  it("compares each day once when two runs overlap", async () => {
    // Frozen through the 5th, started on the 1st: the 2nd, 3rd and 4th are ready.
    await prisma.usageHoursCursor.create({
      data: { id: 1, startedAt: H0, frozenThrough: day(4) },
    });
    await prisma.usageHour.create({
      data: {
        workspaceId,
        projectId,
        meter: "spans",
        source: "user",
        hourStart: hour(24 + 5),
        quantity: 7,
      },
    });
    mocks.logRepeats.mockResolvedValue([]);
    mocks.live.mockResolvedValue({
      traces: 0,
      spans: 7,
      detectorRuns: 0,
      bySource: {
        user: { traces: 0, spans: 7 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 0, spans: 0 },
      },
    });
    // Both runs read the cursor (nothing compared yet), then the whole day, before
    // either claims it.
    const bothRead = barrier(2);
    let reads = 0;
    mocks.afterCursorRead.hook = async () => {
      if (++reads <= 2) await bothRead();
    };
    const scopes = [{ workspaceId, projectIds: [projectId] }];

    const compared = await Promise.all([
      compareClosedDays(scopes, unlimited),
      compareClosedDays(scopes, unlimited),
    ]);

    // One run claimed the 2nd and went on; the other read it too, lost the claim and
    // stopped without logging it.
    expect(compared.sort((a, b) => a - b)).toEqual([0, 3]);
    const lines = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map(([line]) => String(line))
      .filter(
        (line) => line.startsWith("[UsageLedger] daily day=") && line.includes(" workspace="),
      );
    expect(lines.map((line) => line.split(" ")[2])).toEqual([
      "day=2026-12-02",
      "day=2026-12-03",
      "day=2026-12-04",
    ]);
    expect(lines[0]).toContain(" spans.user=7/7/0 ");
    expect(mocks.live).toHaveBeenCalledTimes(4);
    const cursor = await prisma.usageHoursCursor.findUniqueOrThrow({ where: { id: 1 } });
    expect(cursor.comparedThrough).toEqual(day(4));
  });

  it("adds to the live side only the deleted-usage records applied within the day", async () => {
    // Frozen through the 3rd, started on the 1st: only the 2nd is ready.
    await prisma.usageHoursCursor.create({
      data: { id: 1, startedAt: H0, frozenThrough: day(2) },
    });
    const usage = (meter: string, source: string, at: Date, quantity: number) => ({
      workspaceId,
      projectId,
      meter,
      source,
      hourStart: at,
      quantity,
    });
    await prisma.usageHour.createMany({
      data: [usage("traces", "user", hour(24 + 3), 4), usage("spans", "agent", hour(24 + 23), 9)],
    });
    // The stored rows lack what a deletion removed: 2 of the traces, 5 of the spans.
    mocks.logRepeats.mockResolvedValue([]);
    mocks.live.mockResolvedValue({
      traces: 2,
      spans: 4,
      detectorRuns: 0,
      bySource: {
        user: { traces: 2, spans: 0 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 0, spans: 4 },
      },
    });
    const record = (
      requestId: string,
      state: string,
      meter: string,
      source: string,
      at: Date,
      quantity: number,
      project = projectId,
    ) => ({
      requestId: `${requestId}_${suffix}`,
      workspaceId,
      projectId: project,
      meter,
      source,
      hourStart: at,
      quantity,
      state,
    });
    await prisma.deletedUsageHour.createMany({
      data: [
        // Applied, in the day's first and last hours: added.
        record("r_in", "applied", "traces", "user", hour(24), 2),
        record("r_in", "applied", "spans", "agent", hour(24 + 23), 5),
        // Pending: its rows may still be stored.
        record("r_pending", "pending", "traces", "user", hour(24 + 5), 100),
        record("r_pending", "pending", "spans", "agent", hour(24 + 5), 100),
        // Applied, but in the hour before the day and the hour after it.
        record("r_out", "applied", "traces", "user", hour(23), 1000),
        record("r_out", "applied", "spans", "agent", hour(48), 1000),
        // Applied within the day, for a project billing does not count.
        record("r_other", "applied", "traces", "user", hour(24 + 3), 10_000, `${projectId}_x`),
      ],
    });

    expect(await compareClosedDays([{ workspaceId, projectIds: [projectId] }], unlimited)).toBe(1);

    const lines = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("[UsageLedger] daily day=2026-12-02"));
    expect(lines).toEqual([
      `[UsageLedger] daily day=2026-12-02 workspace=${workspaceId} ` +
        "traces.user=4/4/0 traces.detector=0/0/0 traces.agent=0/0/0 " +
        "spans.user=0/0/0 spans.detector=0/0/0 spans.agent=9/9/0 " +
        "repeats=0/0 (ledger/live/diff; repeats traces/spans)",
      "[UsageLedger] daily day=2026-12-02 done: 1 compared, 0 failed, 0 with a difference " +
        "(workspaces)",
    ]);
  });
});
