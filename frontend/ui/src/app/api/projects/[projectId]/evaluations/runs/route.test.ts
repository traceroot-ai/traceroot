/** Run-list reads keep per-case outputs and scores in the database. */
import { it, expect, vi, beforeEach } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const prismaMock = vi.hoisted(() => ({
  evaluationRun: { findMany: vi.fn(), count: vi.fn() },
  dataset: { findMany: vi.fn() },
  evaluationResult: { findMany: vi.fn(), groupBy: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (arr: Promise<unknown>[]) => Promise.all(arr)),
}));
const auth = vi.hoisted(() => ({ requireAuth: vi.fn(), requireProjectAccess: vi.fn() }));

vi.mock("@traceroot/core", async () => ({
  prisma: prismaMock,
  Prisma: (await import("@prisma/client")).Prisma,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: auth.requireAuth,
  requireProjectAccess: auth.requireProjectAccess,
  errorResponse: (message: string, status: number) => ({
    status,
    json: async () => ({ error: message }),
  }),
  successResponse: (data: unknown, status = 200) => ({ status, json: async () => data }),
}));

import { GET } from "./route";

const nextUrl = (qs = "") => ({ nextUrl: { searchParams: new URLSearchParams(qs) } });
const params = { params: Promise.resolve({ projectId: "p1" }) };

/**
 * One row as `groupBy(["runId", "status"])` returns it. Counts, cost and case
 * duration are aggregated in the database, so the route never sees result rows for
 * them — only these groups.
 */
function group(
  runId: string,
  status: string,
  count: number,
  sums: { cost?: number; durationMs?: number } = {},
) {
  return {
    runId,
    status,
    _count: { _all: count },
    _sum: { cost: sums.cost ?? null, durationMs: sums.durationMs ?? null },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.requireAuth.mockResolvedValue({ user: { id: "u1" } });
  auth.requireProjectAccess.mockResolvedValue({ project: { id: "p1" } });
  prismaMock.$transaction.mockImplementation(async (arr: Promise<unknown>[]) => Promise.all(arr));
  prismaMock.dataset.findMany.mockResolvedValue([{ id: "ds1", name: "support" }]);
  prismaMock.evaluationResult.groupBy.mockResolvedValue([]);
});

it("reads comparability and elapsed time without loading case outputs or scores", async () => {
  const candidate = run({ id: "run_c", baselineRunId: "run_b" });
  const baseline = run({ id: "run_b" });
  prismaMock.evaluationRun.findMany
    .mockResolvedValueOnce([candidate])
    .mockResolvedValueOnce([baseline]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);
  prismaMock.$queryRaw.mockResolvedValueOnce([{ id: candidate.id }]);
  // Duration is the sum of the run's per-case durations (900 + 950), from the grouped
  // aggregate — not wall-clock.
  prismaMock.evaluationResult.groupBy.mockResolvedValue([
    group("run_c", "passed", 2, { durationMs: 1850 }),
  ]);

  const body = (await (await GET(nextUrl() as never, params)).json()) as {
    data: Record<string, unknown>[];
  };
  const row = body.data[0];
  // Metric-first: no single headline delta or per-case regressed count on the row.
  expect(row.regressedCaseCount).toBeNull();
  expect(row.changeFromBaseline).toBeNull();
  expect(row.baselineComparable).toBe(true);
  expect(row.elapsedMs).toBe(1850);
  expect(prismaMock.evaluationRun.findMany).toHaveBeenCalledTimes(2);
  expect(prismaMock.evaluationResult.groupBy).toHaveBeenCalledTimes(1);
  expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
  expect(prismaMock.evaluationResult.findMany).not.toHaveBeenCalled();
});

it("shows null comparison fields for a run with no baseline", async () => {
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([
    {
      id: "run_solo",
      projectId: "p1",
      evaluationId: "e1",
      datasetId: "ds1",
      datasetVersionId: "dv1",
      runNumber: 1,
      candidateVersion: "opus",
      status: "completed",
      baselineRunId: null,

      taskErrorCount: 0,
      scorerErrorCount: 0,
      scorers: [],
      startedAt: new Date("2026-07-21T00:00:00Z"),
      completedAt: null,
      evaluation: { name: "e" },
      datasetVersion: {
        label: "v1",
        createTime: new Date("2026-07-16T00:00:00Z"),
        versionNumber: 1,
      },
    },
  ]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);

  const body = (await (await GET(nextUrl() as never, params)).json()) as {
    data: Record<string, unknown>[];
  };
  const row = body.data[0];
  expect(row.changeFromBaseline).toBeNull();
  expect(row.regressedCaseCount).toBeNull();
  expect(row.baselineComparable).toBe(false);
  // Mid-flight with no cases yet: nothing to derive a duration from either way.
  expect(row.elapsedMs).toBeNull();
  expect(prismaMock.evaluationRun.findMany).toHaveBeenCalledTimes(1);
  expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  expect(prismaMock.evaluationResult.findMany).not.toHaveBeenCalled();
});

it("derives per-status counts for a listed run", async () => {
  const run = {
    id: "run_c",
    projectId: "p1",
    evaluationId: "e1",
    datasetId: "ds1",
    datasetVersionId: "dv1",
    runNumber: 2,
    candidateVersion: "sonnet",
    status: "completed",
    baselineRunId: null,

    taskErrorCount: 1,
    scorerErrorCount: 0,
    scorers: [{ name: "acc", version: "unversioned" }],
    startedAt: new Date("2026-07-21T00:00:00Z"),
    completedAt: new Date("2026-07-21T00:00:05Z"),
    evaluation: { name: "ticket-routing" },
    datasetVersion: { label: "v1", createTime: new Date("2026-07-16T00:00:00Z"), versionNumber: 1 },
  };
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([run]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);
  prismaMock.evaluationResult.groupBy.mockResolvedValue([
    group("run_c", "passed", 2),
    group("run_c", "failed", 1),
    group("run_c", "errored", 1),
    group("run_c", "not_scored", 1),
  ]);

  const body = (await (await GET(nextUrl() as never, params)).json()) as {
    data: Record<string, unknown>[];
  };
  expect(body.data[0].erroredCount).toBe(1);
  expect(body.data[0].notScoredCount).toBe(1);
});

it("summarises the unscorable cases, derived from the same counts", async () => {
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([
    {
      id: "run_c",
      projectId: "p1",
      evaluationId: "e1",
      datasetId: "ds1",
      datasetVersionId: "dv1",
      runNumber: 2,
      candidateVersion: "sonnet",
      status: "completed",
      baselineRunId: null,

      taskErrorCount: 0,
      scorerErrorCount: 0,
      scorers: [],
      startedAt: new Date("2026-07-21T00:00:00Z"),
      completedAt: new Date("2026-07-21T00:00:05Z"),
      evaluation: { name: "ticket-routing" },
      datasetVersion: {
        label: "v1",
        createTime: new Date("2026-07-16T00:00:00Z"),
        versionNumber: 1,
      },
    },
  ]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);
  prismaMock.evaluationResult.groupBy.mockResolvedValue([
    group("run_c", "errored", 2),
    group("run_c", "not_scored", 1),
  ]);

  const body = (await (await GET(nextUrl() as never, params)).json()) as {
    data: Record<string, unknown>[];
  };
  expect(body.data[0].excludedSummary).toBe("2 errored, 1 not scored");
  expect(body.data[0].erroredCount).toBe(2);
  expect(body.data[0].notScoredCount).toBe(1);
});

it("reports an all-errored run through its errored count", async () => {
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([
    {
      id: "run_c",
      projectId: "p1",
      evaluationId: "e1",
      datasetId: "ds1",
      datasetVersionId: "dv1",
      runNumber: 3,
      candidateVersion: "sonnet",
      status: "completed_with_errors",
      baselineRunId: null,

      taskErrorCount: 3,
      scorerErrorCount: 0,
      scorers: [],
      startedAt: new Date("2026-07-21T00:00:00Z"),
      completedAt: new Date("2026-07-21T00:00:05Z"),
      evaluation: { name: "ticket-routing" },
      datasetVersion: {
        label: "v1",
        createTime: new Date("2026-07-16T00:00:00Z"),
        versionNumber: 1,
      },
    },
  ]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);
  prismaMock.evaluationResult.groupBy.mockResolvedValue([group("run_c", "errored", 3)]);

  const body = (await (await GET(nextUrl() as never, params)).json()) as {
    data: Record<string, unknown>[];
  };
  expect(body.data[0].erroredCount).toBe(3);
  expect(body.data[0].notScoredCount).toBe(0);
  expect(body.data[0].excludedSummary).toBe("3 errored");
});

// A non-terminal run still reports a running duration. Returning null
// would blank the duration column on exactly the row someone is watching.
it("reports a running duration for a mid-flight run with no completedAt", async () => {
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([
    {
      id: "run_live",
      projectId: "p1",
      evaluationId: "e1",
      datasetId: "ds1",
      datasetVersionId: "dv1",
      runNumber: 4,
      candidateVersion: "sonnet",
      status: "running",
      baselineRunId: null,

      taskErrorCount: 0,
      scorerErrorCount: 0,
      scorers: [],
      startedAt: new Date("2026-07-21T00:00:00Z"),
      completedAt: null,
      evaluation: { name: "ticket-routing" },
      datasetVersion: {
        label: "v1",
        createTime: new Date("2026-07-16T00:00:00Z"),
        versionNumber: 1,
      },
    },
  ]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);
  prismaMock.evaluationResult.groupBy.mockResolvedValue([
    group("run_live", "passed", 80, { cost: 0.4, durationMs: 72000 }),
    group("run_live", "failed", 40, { cost: 0.2, durationMs: 36000 }),
  ]);

  const body = (await (await GET(nextUrl() as never, params)).json()) as {
    data: Record<string, unknown>[];
  };
  const row = body.data[0];
  expect(row.elapsedMs).toBe(108000);
  // Cost stays coherent beside it.
  expect(row.cost).toBeCloseTo(0.6);
});

it("reports zero counts for a run with no results, without extra queries", async () => {
  const run = {
    id: "run_empty",
    projectId: "p1",
    evaluationId: "e1",
    datasetId: "ds1",
    datasetVersionId: "dv1",
    runNumber: 1,
    candidateVersion: "sonnet",
    status: "running",
    baselineRunId: null,

    taskErrorCount: 0,
    scorerErrorCount: 0,
    scorers: [],
    startedAt: new Date("2026-07-21T00:00:00Z"),
    completedAt: null,
    evaluation: { name: "ticket-routing" },
    datasetVersion: { label: "v1", createTime: new Date("2026-07-16T00:00:00Z"), versionNumber: 1 },
  };
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([run]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);

  const body = (await (await GET(nextUrl() as never, params)).json()) as {
    data: Record<string, unknown>[];
  };
  expect(body.data[0].erroredCount).toBe(0);
  expect(body.data[0].notScoredCount).toBe(0);
  // Still exactly one grouped query — the counts add no round trips.
  expect(prismaMock.evaluationResult.groupBy).toHaveBeenCalledTimes(1);
});

// ── sort/order whitelist + started_after/started_before ────────────────────

function run(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "run_x",
    projectId: "p1",
    evaluationId: "e1",
    datasetId: "ds1",
    datasetVersionId: "dv1",
    runNumber: 1,
    candidateVersion: "sonnet",
    status: "completed",
    baselineRunId: null,

    taskErrorCount: 0,
    scorerErrorCount: 0,
    scorers: [],
    startedAt: new Date("2026-07-21T00:00:00Z"),
    completedAt: new Date("2026-07-21T00:00:05Z"),
    evaluation: { name: "ticket-routing" },
    datasetVersion: { label: "v1", createTime: new Date("2026-07-16T00:00:00Z"), versionNumber: 1 },
    ...overrides,
  };
}

it("whitelists sort — an unrecognized value falls back to startedAt desc, never reaching orderBy raw", async () => {
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([run()]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);

  await GET(nextUrl("sort=%27%3B%20DROP%20TABLE%20runs%3B--&order=asc") as never, params);

  // sort is unrecognized, so it falls back to the default field (startedAt);
  // order is independently valid ("asc") and still applies to that field —
  // the point is that the raw sort value never reaches `orderBy`. The unique id is
  // the secondary key so equal values still have a stable total order across pages.
  expect(prismaMock.evaluationRun.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ orderBy: [{ startedAt: "asc" }, { id: "asc" }] }),
  );
});

it("sorts by cost across the FULL filtered set (not just the fetched page), nulls last", async () => {
  const cheap = run({ id: "run_cheap" });
  const pricey = run({ id: "run_pricey" });
  const noCost = run({ id: "run_no_cost" });
  // No skip/take here — the cost/elapsedMs branch fetches the whole filtered
  // set once (not paginated) so it can sort before slicing to a page.
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([cheap, pricey, noCost]);
  // meta.total is the TRUE filtered count (a separate count()), NOT the size of the
  // in-memory sort window — so pages past the window aren't hidden. Here the window
  // holds 3 runs but the project has 512 matching runs.
  prismaMock.evaluationRun.count.mockResolvedValueOnce(512);
  // The route asks for `_count: { _all: true }` alongside `_sum`, and reads
  // `g._count._all` to derive the per-status counts — so the group rows must
  // carry it or the handler throws before the sort is ever exercised.
  prismaMock.evaluationResult.groupBy.mockResolvedValue([
    { runId: "run_cheap", status: "passed", _count: { _all: 1 }, _sum: { cost: 1.5 } },
    { runId: "run_pricey", status: "passed", _count: { _all: 1 }, _sum: { cost: 42 } },
    // run_no_cost has no group row at all (no results with a non-null cost).
  ]);

  const body = (await (await GET(nextUrl("sort=cost&order=desc") as never, params)).json()) as {
    data: Record<string, unknown>[];
    meta: { total: number };
  };

  expect(body.data.map((r) => r.id)).toEqual(["run_pricey", "run_cheap", "run_no_cost"]);
  expect(body.meta.total).toBe(512);
  // This branch derives the sort key + slices in Node (the DB isn't asked to order or
  // paginate), but meta.total still comes from a real count(), not the window size.
  expect(prismaMock.evaluationRun.count).toHaveBeenCalledTimes(1);
});

it("sorts by elapsedMs, treating a still-running run (no completedAt) as sorting last", async () => {
  const slow = run({
    id: "run_slow",
    startedAt: new Date("2026-07-21T00:00:00Z"),
    completedAt: new Date("2026-07-21T00:10:00Z"),
  });
  const fast = run({
    id: "run_fast",
    startedAt: new Date("2026-07-21T00:00:00Z"),
    completedAt: new Date("2026-07-21T00:00:01Z"),
  });
  const running = run({
    id: "run_running",
    startedAt: new Date("2026-07-21T00:00:00Z"),
    completedAt: null,
  });
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([slow, fast, running]);
  // Duration now sorts on the per-run case-duration sum. The still-running run reported
  // no case durations, so it has no row here → sorts last (null), as before.
  prismaMock.evaluationResult.groupBy.mockResolvedValue([
    group("run_slow", "passed", 1, { durationMs: 600_000 }),
    group("run_fast", "passed", 1, { durationMs: 1_000 }),
  ]);

  const body = (await (await GET(nextUrl("sort=elapsedMs&order=asc") as never, params)).json()) as {
    data: Record<string, unknown>[];
  };

  expect(body.data.map((r) => r.id)).toEqual(["run_fast", "run_slow", "run_running"]);
});

it("narrows to a startedAt window via started_after/started_before", async () => {
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([run()]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);

  await GET(
    nextUrl(
      "started_after=2026-07-01T00:00:00.000Z&started_before=2026-07-31T00:00:00.000Z",
    ) as never,
    params,
  );

  expect(prismaMock.evaluationRun.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        startedAt: {
          gte: new Date("2026-07-01T00:00:00.000Z"),
          lte: new Date("2026-07-31T00:00:00.000Z"),
        },
      }),
    }),
  );
});

it("drops an unparseable started_after instead of erroring", async () => {
  prismaMock.evaluationRun.findMany.mockResolvedValueOnce([run()]);
  prismaMock.evaluationRun.count.mockResolvedValue(1);

  await GET(nextUrl("started_after=not-a-date") as never, params);

  expect(prismaMock.evaluationRun.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.not.objectContaining({ startedAt: expect.anything() }),
    }),
  );
});
