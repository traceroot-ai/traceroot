import { DatabaseSync } from "node:sqlite";
import type { Prisma } from "@prisma/client";
import { beforeEach, expect, it, vi } from "vitest";
import { compareRuns, type ComparisonResult, type ComparisonRun } from "./comparison";
import { listComparableRunIds } from "./list-comparable-runs";

const db = vi.hoisted(() => ({ findMany: vi.fn(), query: vi.fn() }));
vi.mock("@traceroot/core", async () => ({
  Prisma: (await import("@prisma/client")).Prisma,
  prisma: { evaluationRun: { findMany: db.findMany }, $queryRaw: db.query },
}));

function run(id: string, overrides: Partial<ComparisonRun> = {}): ComparisonRun {
  return {
    id,
    runNumber: 1,
    candidateVersion: "v1",
    baselineRunId: null,
    evaluationId: "eval",
    datasetVersionId: "dataset_v1",
    status: "completed",
    scorers: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

it("skips both reads for pages with no finished candidate that has a baseline", async () => {
  const candidates = ["running", "incomplete", "cancelled"].map((status) =>
    run(status, { status, baselineRunId: "outside" }),
  );
  expect(await listComparableRunIds("project", [run("solo"), ...candidates])).toEqual(new Set());
  expect(db.findMany).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
});

it("skips case reads when no baseline passes the run-detail metadata checks", async () => {
  db.findMany.mockResolvedValue([run("base"), run("live", { status: "running" })]);
  const candidates = [
    run("missing", { baselineRunId: "outside" }),
    run("running", { baselineRunId: "base", status: "running" }),
    run("different-eval", { baselineRunId: "base", evaluationId: "other" }),
    run("different-dataset", { baselineRunId: "base", datasetVersionId: "other" }),
    run("live-baseline", { baselineRunId: "live" }),
  ];
  expect(await listComparableRunIds("project", candidates)).toEqual(new Set());
  expect(db.findMany).toHaveBeenCalledWith({
    where: { projectId: "project", id: { in: ["outside", "base", "live"] } },
    select: { id: true, evaluationId: true, datasetVersionId: true, status: true },
  });
  expect(db.query).not.toHaveBeenCalled();
});

it("loads each off-page baseline once and reuses the ones already on the page", async () => {
  db.findMany.mockResolvedValue([run("outside")]);
  db.query.mockResolvedValue([{ id: "local" }, { id: "first" }, { id: "second" }]);
  const candidates = [
    run("local", { baselineRunId: "visible" }),
    run("first", { baselineRunId: "outside" }),
    run("second", { baselineRunId: "outside", status: "failed" }),
    run("visible"),
    run("pending", { baselineRunId: "unused", status: "running" }),
  ];
  expect(await listComparableRunIds("project", candidates)).toEqual(
    new Set(["local", "first", "second"]),
  );
  expect(db.findMany).toHaveBeenCalledTimes(1);
  expect(db.findMany.mock.calls[0][0].where).toEqual({
    projectId: "project",
    id: { in: ["outside"] },
  });
  expect(db.query).toHaveBeenCalledTimes(1);
});

// Execute the bound SQL against a schema with no model outputs or scores.
function openResultsDb() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`CREATE TABLE evaluation_results (
    project_id TEXT NOT NULL, run_id TEXT NOT NULL, test_case_id TEXT NOT NULL, UNIQUE(run_id, test_case_id)
  )`);
  db.query.mockImplementation((statement: Prisma.Sql) =>
    sql.prepare(statement.sql).all(...(statement.values as string[])),
  );
  return sql;
}

it("matches the comparison engine for all pairs of case subsets", async () => {
  const sql = openResultsDb();
  try {
    const insert = sql.prepare("INSERT INTO evaluation_results VALUES (?, ?, ?)");
    const subsets: ComparisonResult[][] = Array.from({ length: 8 }, (_, mask) =>
      ["a", "b", "c"]
        .filter((_, i) => mask & (1 << i))
        .map((testCaseId) => ({
          testCaseId,
          status: "not_scored",
          durationMs: null,
          candidateOutput: null,
          scores: [],
        })),
    );
    const baselines = subsets.map((results, i) => {
      const baseline = run(`base_${i}`, { status: "completed_with_errors" });
      for (const { testCaseId } of results) insert.run("project", baseline.id, testCaseId);
      return baseline;
    });
    const candidates: ComparisonRun[] = [];
    const expected = new Set<string>();
    for (const [i, candidateResults] of subsets.entries()) {
      for (const [j, baseline] of baselines.entries()) {
        const candidate = run(`candidate_${i}_${j}`, { baselineRunId: baseline.id });
        candidates.push(candidate);
        for (const { testCaseId } of candidateResults) {
          insert.run("project", candidate.id, testCaseId);
        }
        const { comparison } = compareRuns({
          candidate,
          candidateResults,
          baseline,
          baselineResults: subsets[j],
        });
        if (comparison.trustworthy) expected.add(candidate.id);
      }
    }
    // Foreign-project results on either side must not change a matching pair.
    insert.run("elsewhere", "candidate_3_3", "other-case");
    insert.run("elsewhere", baselines[4].id, "other-baseline-case");
    candidates.push(...baselines.map((b, i) => (i === 1 ? { ...b, baselineRunId: b.id } : b)));
    expected.add(baselines[1].id);
    expect(await listComparableRunIds("project", candidates)).toEqual(expected);
    expect(db.findMany).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledTimes(1);
  } finally {
    sql.close();
  }
});

it("checks the full run when a substitution occurs after the first 1,000 cases", async () => {
  const sql = openResultsDb();
  try {
    const baseline = run("baseline");
    const match = run("match", { baselineRunId: baseline.id });
    const different = run("different", { baselineRunId: baseline.id });
    const insert = sql.prepare("INSERT INTO evaluation_results VALUES (?, ?, ?)");
    for (let i = 1; i <= 1001; i++) {
      const id = `case_${i}`;
      insert.run("project", baseline.id, id);
      insert.run("project", match.id, id);
      insert.run("project", different.id, i === 1001 ? "replacement" : id);
    }
    expect(await listComparableRunIds("project", [baseline, match, different])).toEqual(
      new Set([match.id]),
    );
  } finally {
    sql.close();
  }
});
