import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({ NextRequest: class {}, NextResponse: Response }));
const env = vi.hoisted(() => ({ LOOPS_ENABLED: "true" }));
vi.mock("@/env", () => ({ env }));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

const db = vi.hoisted(() => ({
  loop: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
  loopRun: { findFirst: vi.fn(), groupBy: vi.fn() },
  signal: { groupBy: vi.fn() },
}));
// Only the prisma client is replaced: the queries and the public shapes are core's own.
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: db,
}));

import { POST } from "./route";

function post(body: unknown) {
  return POST({ json: async () => body } as unknown as Parameters<typeof POST>[0]);
}

const AT = new Date("2026-12-01T09:00:00Z");
const loopRow = {
  id: "loop-1",
  projectId: "proj-1",
  detectorId: "det-1",
  name: "Tool errors",
  template: null,
  instructions: "Find tool errors.",
  scheduleKind: "interval",
  intervalHours: 6,
  weekday: null,
  hour: null,
  timezone: null,
  status: "active",
  dryRun: false,
  model: null,
  provider: null,
  source: null,
  lookbackHours: 720,
  nextRunAt: null,
  lastRunAt: null,
  failureStreak: 0,
  createdBy: "user-1",
  createTime: AT,
  updateTime: AT,
  detector: { enableRca: true },
};
const loopExpected = {
  id: "loop-1",
  projectId: "proj-1",
  detectorId: "det-1",
  name: "Tool errors",
  template: null,
  instructions: "Find tool errors.",
  schedule: { kind: "interval", intervalHours: 6 },
  status: "active",
  dryRun: false,
  model: null,
  provider: null,
  source: null,
  lookbackHours: 720,
  nextRunAt: null,
  lastRunAt: null,
  failureStreak: 0,
  createTime: "2026-12-01T09:00:00.000Z",
  updateTime: "2026-12-01T09:00:00.000Z",
  lastRun: null,
  runCount: 2,
  avgCostUsd: 0.25,
  signalCount: 3,
};

beforeEach(() => {
  vi.resetAllMocks();
  env.LOOPS_ENABLED = "true";
  verifyInternalSecretMock.mockReturnValue(true);
  db.loop.findMany.mockResolvedValue([loopRow]);
  // Matches on every field of the where clause, as the database would.
  db.loop.findFirst.mockImplementation(async ({ where }) =>
    Object.entries(where).every(([key, value]) => loopRow[key as keyof typeof loopRow] === value)
      ? loopRow
      : null,
  );
  db.loop.count.mockResolvedValue(1);
  db.loopRun.findFirst.mockResolvedValue(null);
  db.loopRun.groupBy.mockResolvedValue([
    { loopId: "loop-1", _count: { _all: 2 }, _avg: { costUsd: 0.25 } },
  ]);
  db.signal.groupBy.mockResolvedValue([{ detectorId: "det-1", _count: { _all: 3 } }]);
});

function expectNoReads() {
  expect(db.loop.findMany).not.toHaveBeenCalled();
  expect(db.loop.findFirst).not.toHaveBeenCalled();
}

describe("POST /api/internal/project-loops", () => {
  it("rejects an unauthorized caller before saying whether Loops are on", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    env.LOOPS_ENABLED = "false";

    const res = await post({ projectId: "proj-1" });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expectNoReads();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";

    for (const body of [{ projectId: "proj-1" }, { projectId: "proj-1", loopId: "loop-1" }]) {
      const res = await post(body);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Loops are not enabled on this deployment" });
    }
    expectNoReads();
  });

  it("rejects invalid JSON with a 400", async () => {
    const res = await POST({
      json: async () => {
        throw new Error("bad json");
      },
    } as unknown as Parameters<typeof POST>[0]);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
  });

  it.each([
    [{}, "projectId is required"],
    [{ projectId: "" }, "projectId is required"],
    [{ projectId: "proj-1", loopId: 7 }, "loopId must be a string"],
  ])("rejects %j with a 400", async (body, error) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expectNoReads();
  });

  it("lists the project's Loops without their creator, with the capacity meta", async () => {
    const res = await post({ projectId: "proj-1" });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      loops: [loopExpected],
      meta: { page: 0, limit: 50, total: 1, capacity: { used: 1, max: 5 } },
    });
    expect(db.loop.findMany.mock.calls[0][0]).toMatchObject({
      where: { projectId: "proj-1" },
      skip: 0,
      take: 50,
    });
    // Without a search the page count doubles as the capacity count.
    expect(db.loop.count).toHaveBeenCalledTimes(1);
  });

  it("trims the search, and counts the whole project for the capacity", async () => {
    db.loop.count.mockResolvedValueOnce(1).mockResolvedValueOnce(4);

    const res = await post({ projectId: "proj-1", searchQuery: "  tool " });

    expect((await res.json()).meta).toEqual({
      page: 0,
      limit: 50,
      total: 1,
      capacity: { used: 4, max: 5 },
    });
    expect(db.loop.findMany.mock.calls[0][0]).toMatchObject({
      where: { projectId: "proj-1", name: { contains: "tool", mode: "insensitive" } },
    });
    expect(db.loop.count.mock.calls[1][0]).toEqual({ where: { projectId: "proj-1" } });
  });

  it.each([
    [
      { limit: 999, page: 2 },
      { take: 200, skip: 400 },
    ],
    [
      { limit: 0, page: -1 },
      { take: 1, skip: 0 },
    ],
    [
      { limit: 1, page: 99_999 },
      { take: 1, skip: 10_000 },
    ],
  ])("clamps %j", async (paging, expected) => {
    await post({ projectId: "proj-1", ...paging });

    expect(db.loop.findMany.mock.calls[0][0]).toMatchObject(expected);
  });

  it("fetches one Loop of the project", async () => {
    const res = await post({ projectId: "proj-1", loopId: "loop-1" });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ loop: loopExpected });
  });

  it.each([
    ["another project's Loop", { projectId: "proj-2", loopId: "loop-1" }],
    ["a Loop that does not exist", { projectId: "proj-1", loopId: "loop-gone" }],
  ])("answers the same 404 for %s", async (_name, body) => {
    const res = await post(body);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Loop not found" });
  });
});
