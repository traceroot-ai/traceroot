import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({ NextRequest: class {}, NextResponse: Response }));
const env = vi.hoisted(() => ({ LOOPS_ENABLED: "true" }));
vi.mock("@/env", () => ({ env }));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

const db = vi.hoisted(() => ({
  loop: { findFirst: vi.fn() },
  loopRun: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
  signal: { findFirst: vi.fn() },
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

/** A findFirst over `rows` that matches on every field of the where clause, as the database would. */
function findFirstIn<T extends object>(rows: T[]) {
  return async ({ where }: { where: Partial<T> }) =>
    rows.find((row) =>
      Object.entries(where).every(([key, value]) => row[key as keyof T] === value),
    ) ?? null;
}

const AT = new Date("2026-12-01T09:00:00Z");
const loops = [
  { id: "loop-1", projectId: "proj-1", detectorId: "det-1" },
  { id: "loop-2", projectId: "proj-1", detectorId: "det-2" },
];
const run = {
  id: "run-1",
  loopId: "loop-1",
  projectId: "proj-1",
  seq: 4,
  trigger: "schedule",
  slotAt: AT,
  status: "succeeded",
  attempts: 1,
  sessionId: "session-1",
  startedAt: AT,
  finishedAt: AT,
  summary: "One new problem.",
  findingKeys: ["slow-search"],
  tracesRead: 12,
  error: null,
  metadata: { toolCalls: 9, model: "m1", pendingFindings: [{ key: "slow-search" }] },
  costUsd: 0.25,
  createTime: AT,
};
const runExpected = expect.objectContaining({
  id: "run-1",
  loopId: "loop-1",
  seq: 4,
  status: "succeeded",
  startedAt: "2026-12-01T09:00:00.000Z",
  findingKeys: ["slow-search"],
  toolCalls: 9,
  modelUsed: { model: "m1", provider: null, source: null },
  costUsd: 0.25,
});

function expectPublicRun(shaped: unknown) {
  expect(shaped).toEqual(runExpected);
  expect(shaped).not.toHaveProperty("sessionId");
  expect(shaped).not.toHaveProperty("metadata");
}

beforeEach(() => {
  vi.resetAllMocks();
  env.LOOPS_ENABLED = "true";
  verifyInternalSecretMock.mockReturnValue(true);
  db.loop.findFirst.mockImplementation(findFirstIn(loops));
  db.loopRun.findFirst.mockImplementation(findFirstIn([run]));
  db.loopRun.findMany.mockResolvedValue([run]);
  db.loopRun.count.mockResolvedValue(1);
  db.signal.findFirst.mockImplementation(
    findFirstIn([
      { id: "sig-1", projectId: "proj-1", detectorId: "det-1", groupKey: "loop:slow-search" },
    ]),
  );
});

function expectNoReads() {
  expect(db.loop.findFirst).not.toHaveBeenCalled();
  expectNoRunReads();
}

function expectNoRunReads() {
  expect(db.loopRun.findFirst).not.toHaveBeenCalled();
  expect(db.loopRun.findMany).not.toHaveBeenCalled();
}

describe("POST /api/internal/project-loop-runs", () => {
  it("rejects an unauthorized caller before saying whether Loops are on", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    env.LOOPS_ENABLED = "false";

    const res = await post({ projectId: "proj-1", loopId: "loop-1" });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expectNoReads();
  });

  it("answers 404 while Loops are off", async () => {
    env.LOOPS_ENABLED = "false";

    for (const runId of [undefined, "run-1"]) {
      const res = await post({ projectId: "proj-1", loopId: "loop-1", runId });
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
    [{ loopId: "loop-1" }, "projectId is required"],
    [{ projectId: "proj-1" }, "loopId is required"],
    [{ projectId: "proj-1", loopId: "loop-1", runId: 7 }, "runId must be a string"],
    [{ projectId: "proj-1", loopId: "loop-1", status: "done" }, "status must be one of: pending,"],
  ])("rejects %j with a 400", async (body, error) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain(error);
    expectNoReads();
  });

  // The Loop lookup is all that keeps a run inside the caller's project: a run is
  // read by its Loop alone.
  it.each([
    ["another project's Loop", "proj-2", "loop-1", undefined],
    ["a run of another project's Loop", "proj-2", "loop-1", "run-1"],
    ["a Loop that does not exist", "proj-1", "loop-gone", undefined],
    ["a run of a Loop that does not exist", "proj-1", "loop-gone", "run-1"],
  ])("answers the same 404 for %s, reading no run", async (_name, projectId, loopId, runId) => {
    const res = await post({ projectId, loopId, runId });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Loop not found" });
    expectNoRunReads();
  });

  it("fetches one run, without its session or raw metadata", async () => {
    const res = await post({ projectId: "proj-1", loopId: "loop-1", runId: "run-1" });

    expect(res.status).toBe(200);
    expectPublicRun((await res.json()).run);
    expect(db.loopRun.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["another Loop's run", "loop-2", "run-1"],
    ["a run that does not exist", "loop-1", "run-gone"],
  ])("answers the same 404 for %s", async (_name, loopId, runId) => {
    const res = await post({ projectId: "proj-1", loopId, runId });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Run not found" });
  });

  it("lists the Loop's runs, newest first", async () => {
    const res = await post({ projectId: "proj-1", loopId: "loop-1" });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ runs: [runExpected], meta: { page: 0, limit: 50, total: 1 } });
    expectPublicRun(body.runs[0]);
    expect(db.loopRun.findMany).toHaveBeenCalledWith({
      where: { loopId: "loop-1" },
      orderBy: { seq: "desc" },
      skip: 0,
      take: 50,
    });
  });

  it("narrows to a status and to the runs that recorded a signal", async () => {
    await post({ projectId: "proj-1", loopId: "loop-1", status: "failed", signalId: "sig-1" });

    expect(db.loopRun.findMany.mock.calls[0][0].where).toEqual({
      loopId: "loop-1",
      status: "failed",
      findingKeys: { has: "slow-search" },
    });
  });

  it("lists nothing for a signal another Loop raised", async () => {
    const res = await post({ projectId: "proj-1", loopId: "loop-2", signalId: "sig-1" });

    expect(await res.json()).toEqual({ runs: [], meta: { page: 0, limit: 50, total: 0 } });
    expectNoRunReads();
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
    await post({ projectId: "proj-1", loopId: "loop-1", ...paging });

    expect(db.loopRun.findMany.mock.calls[0][0]).toMatchObject(expected);
  });
});
