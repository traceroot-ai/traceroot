import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  makeEvalStore,
  prismaFacade,
  uniqueViolation,
  type EvalStore,
} from "@/app/api/public/__tests__/eval-store";

let store: EvalStore;
const requireEvalApiKeyProjectMock = vi.fn();

vi.mock("@/lib/eval/auth", () => ({
  requireEvalApiKeyProject: (...args: unknown[]) => requireEvalApiKeyProjectMock(...args),
}));

vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  prisma: prismaFacade(() => store),
}));

import { POST } from "./route";

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Request;
}

const params = { params: Promise.resolve({ runId: "run-1", testCaseId: "case-1" }) };

const judgeScore = {
  scorer_name: "judge",
  scorer_version: "1",
  numeric_value: 0.8,
  explanation: "close enough",
};

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  store = makeEvalStore();
  store.evaluationRun.rows.push({ id: "run-1", projectId: "proj-1", status: "running" });
  store.evaluationResult.rows.push({
    id: "result-1",
    runId: "run-1",
    testCaseId: "case-1",
    projectId: "proj-1",
  });
  requireEvalApiKeyProjectMock.mockReset();
  requireEvalApiKeyProjectMock.mockResolvedValue({ projectId: "proj-1" });
});

describe("POST … /results/[testCaseId]/scores", () => {
  it("records a scorer's outcome keyed on the (result, scorer) unique constraint", async () => {
    const upsert = vi.spyOn(store.score, "upsert");
    const findFirst = vi.spyOn(store.score, "findFirst");

    const res = await POST(makeRequest(judgeScore), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ score_id: "score-1" });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          resultId_scorerName_scorerVersion: {
            resultId: "result-1",
            scorerName: "judge",
            scorerVersion: "1",
          },
        },
      }),
    );
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("merges a retried report in place instead of duplicating the scorer's row", async () => {
    await POST(makeRequest(judgeScore), params);
    const res = await POST(makeRequest({ ...judgeScore, numeric_value: 0.9 }), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ score_id: "score-1" });
    expect(store.score.rows).toHaveLength(1);
    expect(store.score.rows[0]).toMatchObject({ scorerName: "judge", numericValue: 0.9 });
  });

  it("keeps a different scorer version as its own row", async () => {
    await POST(makeRequest(judgeScore), params);
    await POST(makeRequest({ ...judgeScore, scorer_version: "2" }), params);

    expect(store.score.rows).toHaveLength(2);
  });

  it("converges on a P2002 from a concurrent report instead of returning 500", async () => {
    // The concurrent request inserted the row between this one's read and write.
    store.score.failNextWrite(uniqueViolation("result_id, scorer_name, scorer_version"));
    store.score.rows.push({
      id: "score-9",
      resultId: "result-1",
      projectId: "proj-1",
      scorerName: "judge",
      scorerVersion: "1",
      numericValue: 0.1,
    });

    const res = await POST(makeRequest(judgeScore), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ score_id: "score-9" });
    expect(store.score.rows).toHaveLength(1);
    expect(store.score.rows[0]).toMatchObject({ numericValue: 0.8 });
  });

  it("returns a JSON 500 rather than leaking a database error", async () => {
    store.score.failNextWrite(new Error("connection terminated unexpectedly"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(makeRequest(judgeScore), params);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to record score" });
  });

  it("rejects a result owned by another project", async () => {
    requireEvalApiKeyProjectMock.mockResolvedValue({ projectId: "proj-2" });

    const res = await POST(makeRequest(judgeScore), params);

    expect(res.status).toBe(404);
    expect(store.score.rows).toHaveLength(0);
  });

  it("counts a score that arrives after the run completed", async () => {
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });

    await POST(makeRequest(judgeScore), params);
    await POST(
      makeRequest({ scorer_name: "tone", scorer_version: "1", error: "judge timed out" }),
      params,
    );

    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 1,
      taskErrorCount: 0,
      scorerErrorCount: 1,
    });
  });

  it("changes a finished run's counts when a score is replaced", async () => {
    // case-1 is scored by its judge score alone.
    store.score.rows.push({
      resultId: "result-1",
      projectId: "proj-1",
      scorerName: "judge",
      scorerVersion: "1",
      error: null,
    });
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 1,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });

    await POST(
      makeRequest({ scorer_name: "judge", scorer_version: "1", error: "judge timed out" }),
      params,
    );

    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 1,
    });
  });

  it("counts a score on a result whose task errored only as a scorer error", async () => {
    Object.assign(store.evaluationResult.rows[0], { taskError: "ValueError: bad input" });
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 1,
      scorerErrorCount: 0,
    });

    // A score that didn't error doesn't make a case whose task errored a scored one.
    await POST(makeRequest(judgeScore), params);
    await POST(
      makeRequest({ scorer_name: "tone", scorer_version: "1", error: "judge timed out" }),
      params,
    );

    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 0,
      taskErrorCount: 1,
      scorerErrorCount: 1,
    });
  });

  it("counts the whole run again when a late score would take a count below zero", async () => {
    // Counts no full count has set: they leave out case-1 and its errored judge score.
    store.score.rows.push({
      resultId: "result-1",
      projectId: "proj-1",
      scorerName: "judge",
      scorerVersion: "1",
      error: "judge timed out",
    });
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });

    // The judge is scored again without an error: taking it off the scorer errors would leave -1.
    const res = await POST(makeRequest(judgeScore), params);

    expect(res.status).toBe(200);
    expect(store.evaluationRun.rows[0]).toMatchObject({
      scoredCount: 1,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });
  });

  it("rolls the score back when the count's final write fails", async () => {
    Object.assign(store.evaluationRun.rows[0], {
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });
    // The run's only write in this request is the update of its counts.
    store.evaluationRun.failNextWrite(new Error("lock timeout"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(makeRequest(judgeScore), params);

    // The caller is told the score failed, and it is not stored.
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to record score" });
    expect(store.score.rows).toHaveLength(0);
    expect(store.evaluationRun.rows[0]).toMatchObject({
      status: "completed",
      scoredCount: 0,
      taskErrorCount: 0,
      scorerErrorCount: 0,
    });
    expect(log).toHaveBeenCalledWith(
      "Failed to record a score of evaluation run run-1 (project proj-1)",
      expect.objectContaining({ message: "lock timeout" }),
    );
  });
});
