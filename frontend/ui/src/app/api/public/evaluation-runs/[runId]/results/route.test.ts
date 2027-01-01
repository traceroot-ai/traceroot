import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  makeEvalStore,
  prismaFacade,
  uniqueViolation,
  type EvalStore,
  type Row,
} from "@/app/api/public/__tests__/eval-store";

let store: EvalStore;
const requireEvalApiKeyProjectMock = vi.fn();

vi.mock("@/lib/eval/auth", () => ({
  requireEvalApiKeyProject: (...args: unknown[]) => requireEvalApiKeyProjectMock(...args),
}));

vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The real contract schemas are kept — absent-vs-explicit-null is the thing
  // under test, and a hand-written stub schema could not exercise it.
  prisma: prismaFacade(() => store),
}));

import { POST } from "./route";

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Request;
}

const params = { params: Promise.resolve({ runId: "run-1" }) };

/** The full first report the SDK sends once a case has run and been scored. */
function firstReport() {
  return {
    test_case_id: "case-1",
    input: "what is 2+2?",
    status: "passed",
    trace_id: "trace-aaa",
    cost: 0.012,
    expected_output: "4",
    candidate_output: "4",
    duration_ms: 900,
    change: "improved",
    scores: [{ scorer_name: "exact_match", scorer_version: "1", numeric_value: 1 }],
  };
}

function storedResult(): Row {
  expect(store.evaluationResult.rows).toHaveLength(1);
  return store.evaluationResult.rows[0];
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  store = makeEvalStore();
  store.evaluationRun.rows.push({
    id: "run-1",
    projectId: "proj-1",
    evaluationId: "eval-1",
    status: "running",
  });
  requireEvalApiKeyProjectMock.mockReset();
  requireEvalApiKeyProjectMock.mockResolvedValue({ projectId: "proj-1" });
});

describe("POST /api/public/evaluation-runs/[runId]/results — first report", () => {
  it("creates the result and its scores", async () => {
    const res = await POST(makeRequest(firstReport()), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ evaluation_result_id: "result-1" });
    expect(storedResult()).toMatchObject({
      runId: "run-1",
      evaluationId: "eval-1",
      projectId: "proj-1",
      testCaseId: "case-1",
      traceId: "trace-aaa",
      cost: 0.012,
      status: "passed",
    });
    expect(store.score.rows).toHaveLength(1);
    expect(store.score.rows[0]).toMatchObject({ scorerName: "exact_match", numericValue: 1 });
  });

  it("stores absent optional fields as null on the create path", async () => {
    await POST(makeRequest({ test_case_id: "case-1", input: "in", status: "not_scored" }), params);

    expect(storedResult()).toMatchObject({ traceId: null, cost: null, expectedOutput: null });
  });

  it("keys the write on the (run, test case) unique constraint, not a read-then-write", async () => {
    const upsert = vi.spyOn(store.evaluationResult, "upsert");
    const findFirst = vi.spyOn(store.evaluationResult, "findFirst");

    await POST(makeRequest(firstReport()), params);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { runId_testCaseId: { runId: "run-1", testCaseId: "case-1" } },
      }),
    );
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("rejects a run owned by another project", async () => {
    requireEvalApiKeyProjectMock.mockResolvedValue({ projectId: "proj-2" });

    const res = await POST(makeRequest(firstReport()), params);

    expect(res.status).toBe(404);
    expect(store.evaluationResult.rows).toHaveLength(0);
  });
});

describe("POST … /results — a follow-up report only writes what it sent", () => {
  it("leaves existing scores alone when the body omits `scores`", async () => {
    await POST(makeRequest(firstReport()), params);

    // The trace-linking call the issue describes: minimal, no `scores` key.
    const res = await POST(
      makeRequest({
        test_case_id: "case-1",
        input: "what is 2+2?",
        status: "passed",
        trace_id: "trace-bbb",
      }),
      params,
    );

    expect(res.status).toBe(200);
    expect(store.score.rows).toHaveLength(1);
    expect(store.score.rows[0]).toMatchObject({ scorerName: "exact_match", numericValue: 1 });
    expect(storedResult()).toMatchObject({ traceId: "trace-bbb" });
  });

  it("does NOT bulk-clear scores on an explicit empty `scores`", async () => {
    await POST(makeRequest(firstReport()), params);

    await POST(
      makeRequest({
        test_case_id: "case-1",
        input: "what is 2+2?",
        status: "passed",
        scores: [],
      }),
      params,
    );

    // An empty array names no scorers, so nothing is merged and the existing score
    // survives — a report never bulk-wipes, so it can't clobber side-band `/scores` writes.
    expect(store.score.rows).toHaveLength(1);
    expect(store.score.rows[0]).toMatchObject({ scorerName: "exact_match" });
  });

  it("merges a new scorer without dropping the ones it didn't name", async () => {
    await POST(makeRequest(firstReport()), params);

    await POST(
      makeRequest({
        test_case_id: "case-1",
        input: "what is 2+2?",
        status: "passed",
        scores: [{ scorer_name: "judge", scorer_version: "2", numeric_value: 0.5 }],
      }),
      params,
    );

    // exact_match (from the first report, unnamed here) survives; judge is added.
    expect(store.score.rows.map((s) => s.scorerName).sort()).toEqual(["exact_match", "judge"]);
    expect(store.score.rows.find((s) => s.scorerName === "judge")).toMatchObject({
      numericValue: 0.5,
    });
  });

  it("does not null trace_id, cost, expected_output or change when they are omitted", async () => {
    await POST(makeRequest(firstReport()), params);

    // The scorer finished late: same case, updated score, nothing else known.
    const res = await POST(
      makeRequest({
        test_case_id: "case-1",
        input: "what is 2+2?",
        status: "failed",
        scores: [{ scorer_name: "exact_match", scorer_version: "1", numeric_value: 0 }],
      }),
      params,
    );

    expect(res.status).toBe(200);
    expect(storedResult()).toMatchObject({
      status: "failed",
      traceId: "trace-aaa",
      cost: 0.012,
      expectedOutput: "4",
      candidateOutput: "4",
      change: "improved",
      durationMs: 900,
    });
  });

  it("still clears a field the caller explicitly sends as null", async () => {
    await POST(makeRequest(firstReport()), params);

    await POST(
      makeRequest({
        test_case_id: "case-1",
        input: "what is 2+2?",
        status: "passed",
        trace_id: null,
        cost: null,
      }),
      params,
    );

    expect(storedResult()).toMatchObject({ traceId: null, cost: null, expectedOutput: "4" });
  });

  it("updates in place rather than inserting a second row for the same test case", async () => {
    await POST(makeRequest(firstReport()), params);
    const res = await POST(makeRequest(firstReport()), params);

    expect(await res.json()).toEqual({ evaluation_result_id: "result-1" });
    expect(store.evaluationResult.rows).toHaveLength(1);
  });
});

describe("POST … /results — concurrency and failure", () => {
  it("converges on a P2002 from a concurrent report instead of returning 500", async () => {
    // Both requests saw no row and both tried to insert; this one lost.
    store.evaluationResult.failNextWrite(uniqueViolation("run_id, test_case_id"));
    store.evaluationResult.rows.push({
      id: "result-9",
      runId: "run-1",
      testCaseId: "case-1",
      projectId: "proj-1",
      traceId: "trace-aaa",
    });

    const res = await POST(
      makeRequest({ test_case_id: "case-1", input: "in", status: "passed", cost: 0.5 }),
      params,
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ evaluation_result_id: "result-9" });
    expect(store.evaluationResult.rows).toHaveLength(1);
    expect(storedResult()).toMatchObject({ traceId: "trace-aaa", cost: 0.5 });
  });

  it("returns a JSON 500 rather than leaking a database error", async () => {
    store.evaluationResult.failNextWrite(new Error("connection terminated unexpectedly"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(makeRequest(firstReport()), params);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to record result" });
  });
});

describe("POST … /results — the run's counts", () => {
  it("counts a result stored after its run completed", async () => {
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });

    const res = await POST(
      makeRequest({
        ...firstReport(),
        scores: [
          { scorer_name: "exact_match", scorer_version: "1", numeric_value: 1 },
          { scorer_name: "judge", scorer_version: "1", error: "judge timed out" },
        ],
      }),
      params,
    );

    expect(res.status).toBe(200);
    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 1,
      taskErrorCount: 0,
      scorerErrorCount: 1,
    });
  });

  it("changes a finished run's counts by what a new or replaced result changed", async () => {
    // Counts that include results this test doesn't store: a late write adds only its own
    // change to them, without counting the run again.
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 7,
      taskErrorCount: 2,
      scorerErrorCount: 3,
    });

    await POST(makeRequest(firstReport()), params);

    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 8,
      taskErrorCount: 2,
      scorerErrorCount: 3,
    });

    // The same case reported again with a task error: no longer scored, now a task error.
    await POST(
      makeRequest({
        ...firstReport(),
        status: "errored",
        candidate_output: null,
        task_error: "TimeoutError: lookup_invoice timed out",
      }),
      params,
    );

    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 7,
      taskErrorCount: 3,
      scorerErrorCount: 3,
    });
  });

  it("leaves a finished run's counts alone when a result is reported again unchanged", async () => {
    store.evaluationResult.rows.push({
      id: "result-1",
      runId: "run-1",
      projectId: "proj-1",
      testCaseId: "case-1",
      taskError: null,
    });
    store.score.rows.push({
      resultId: "result-1",
      projectId: "proj-1",
      scorerName: "exact_match",
      scorerVersion: "1",
      error: null,
    });
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 1,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });
    const update = vi.spyOn(store.evaluationRun, "update");

    const res = await POST(makeRequest(firstReport()), params);

    expect(res.status).toBe(200);
    expect(update).not.toHaveBeenCalled();
    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 1,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });
  });

  it("counts the whole run again when a late result would take a count below zero", async () => {
    // Counts no full count has set, as a run that finished before its counts came from its
    // stored results can have them: they leave out case-1, which is stored and scored.
    store.evaluationResult.rows.push({
      id: "result-1",
      runId: "run-1",
      projectId: "proj-1",
      testCaseId: "case-1",
      taskError: null,
    });
    store.score.rows.push({
      resultId: "result-1",
      projectId: "proj-1",
      scorerName: "exact_match",
      scorerVersion: "1",
      error: null,
    });
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });

    // case-1's task now fails: taking it off the scored count would leave -1.
    const res = await POST(
      makeRequest({
        ...firstReport(),
        status: "errored",
        candidate_output: null,
        task_error: "TimeoutError: lookup_invoice timed out",
      }),
      params,
    );

    expect(res.status).toBe(200);
    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 0,
      taskErrorCount: 1,
      scorerErrorCount: 0,
    });
  });

  it("leaves a running run's counts to its completion", async () => {
    Object.assign(store.evaluationRun.rows[0], { scoredCount: 0 });
    const locks = recordLocks();

    await POST(makeRequest(firstReport()), params);

    expect(store.evaluationRun.rows[0]).toMatchObject({ status: "running", scoredCount: 0 });
    // A shared lock: the run's other results still write alongside this one, while its
    // completion's status write waits for this one to commit.
    expect(locks).toEqual([{ lock: "FOR SHARE", resultsStored: 0 }]);
  });

  it("writes again under the exclusive lock when the run finishes between the read and the write", async () => {
    const read = store.evaluationRun.findFirst;
    vi.spyOn(store.evaluationRun, "findFirst").mockImplementationOnce(async (args) => {
      // The route reads the run while it is running, and the completion commits right after.
      const run = { ...(await read(args)) };
      Object.assign(store.evaluationRun.rows[0], {
        status: "completed",
        scoredCount: 0,
        taskErrorCount: 0,
        scorerErrorCount: 0,
      });
      return run;
    });
    const transaction = vi.spyOn(store, "$transaction");
    const upsert = vi.spyOn(store.evaluationResult, "upsert");
    const locks = recordLocks();

    const res = await POST(makeRequest(firstReport()), params);

    expect(res.status).toBe(200);
    // The shared-lock transaction finds the run finished and writes nothing; a second
    // transaction takes the exclusive lock, writes the result and counts it.
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(locks).toEqual([
      { lock: "FOR SHARE", resultsStored: 0 },
      { lock: "FOR UPDATE", resultsStored: 0 },
    ]);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(store.evaluationResult.rows).toHaveLength(1);
    expect(store.evaluationRun.rows[0]).toMatchObject({ status: "completed", scoredCount: 1 });
  });

  it("rolls the result back when the count's final write fails", async () => {
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });
    // The run's only write in this request is the update of its counts.
    store.evaluationRun.failNextWrite(new Error("lock timeout"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(makeRequest(firstReport()), params);

    // The SDK records this case's upload as failed, and nothing of it is stored.
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to record result" });
    expect(store.evaluationResult.rows).toHaveLength(0);
    expect(store.score.rows).toHaveLength(0);
    expect(store.evaluationRun.rows[0]).toMatchObject({
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });
    expect(log).toHaveBeenCalledWith(
      "Failed to record a result of evaluation run run-1 (project proj-1)",
      expect.objectContaining({ message: "lock timeout" }),
    );
  });
});

/** Record the row lock each raw query takes, in order, and how many results were stored then. */
function recordLocks() {
  const locks: { lock: string | undefined; resultsStored: number }[] = [];
  const queryRaw = store.$queryRaw;
  vi.spyOn(store, "$queryRaw").mockImplementation((sql, ...values) => {
    locks.push({
      lock: sql.join("?").match(/FOR (SHARE|UPDATE)/)?.[0],
      resultsStored: store.evaluationResult.rows.length,
    });
    return queryRaw(sql, ...values);
  });
  return locks;
}

describe("POST … /results — validation", () => {
  it("rejects a body that reports the same scorer twice", async () => {
    const res = await POST(
      makeRequest({
        test_case_id: "case-1",
        input: "in",
        status: "passed",
        scores: [
          { scorer_name: "judge", scorer_version: "1", numeric_value: 1 },
          { scorer_name: "judge", scorer_version: "1", numeric_value: 0 },
        ],
      }),
      params,
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "scores contains a duplicate (scorer_name, scorer_version)",
    });
    expect(store.evaluationResult.rows).toHaveLength(0);
  });
});

describe("POST … /results — source_test_case_id", () => {
  it("stores source_test_case_id on create, preserves it when omitted, and clears it on null", async () => {
    await POST(
      makeRequest({
        ...firstReport(),
        test_case_id: "case-1~trial1",
        source_test_case_id: "case-1",
      }),
      params,
    );
    expect(storedResult()).toMatchObject({
      testCaseId: "case-1~trial1",
      sourceTestCaseId: "case-1",
    });

    // Omitting source_test_case_id on a follow-up trace link leaves it intact.
    await POST(
      makeRequest({
        test_case_id: "case-1~trial1",
        input: "what is 2+2?",
        status: "passed",
        trace_id: "trace-ccc",
      }),
      params,
    );
    expect(storedResult()).toMatchObject({
      sourceTestCaseId: "case-1",
      traceId: "trace-ccc",
    });

    // Explicit null clears it.
    await POST(
      makeRequest({
        test_case_id: "case-1~trial1",
        input: "what is 2+2?",
        status: "passed",
        source_test_case_id: null,
      }),
      params,
    );
    expect(storedResult()).toMatchObject({ sourceTestCaseId: null });
  });
});
