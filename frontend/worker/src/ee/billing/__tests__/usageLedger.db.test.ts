/**
 * The usage ledger's cursor against a real Postgres with the migrations applied:
 * two runs that overlap freeze each hour once. Only a real row lock shows that;
 * the unit tests mock Prisma. ClickHouse is stubbed, and each run reads a
 * different count, so a second write of an hour would show. Skipped unless
 * TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter traceroot-worker test db.test
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@traceroot/core";

const mocks = vi.hoisted(() => ({ logCounts: vi.fn() }));

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const url = process.env.TEST_DATABASE_URL;
  return url
    ? { ...actual, prisma: new actual.PrismaClient({ datasources: { db: { url } } }) }
    : actual;
});
vi.mock("../clickhouse.js", () => ({ getUsageLogCounts: mocks.logCounts }));

import { freezeUsageHours } from "../usageLedger.js";

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const workspaceId = `w_ledger_${suffix}`;
const projectId = `p_ledger_${suffix}`;

const HOUR_MS = 3_600_000;
const H0 = new Date("2026-12-01T00:00:00Z");
const hour = (n: number) => new Date(H0.getTime() + n * HOUR_MS);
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
    vi.spyOn(console, "log").mockImplementation(() => {});
    await prisma.usageHoursCursor.deleteMany({});
    await prisma.usageHour.deleteMany({ where: { projectId } });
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
      return { counts: [{ projectId, source: "user", traces: 1, spans }], repeats: null };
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
});
