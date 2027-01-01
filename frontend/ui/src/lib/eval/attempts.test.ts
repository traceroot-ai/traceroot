import { describe, expect, it } from "vitest";
import {
  aggregateComparisonResults,
  aggregateResultAttempts,
  attemptSummaryText,
  groupByLogicalCase,
  groupPairAttempts,
  logicalCaseId,
  type AggregatableResultRow,
} from "./attempts";
import type { ComparisonResult, ComparisonScore } from "./comparison";

function score(
  scorerName: string,
  patch: Partial<ComparisonScore> = {},
): ComparisonScore & { id: string; passed: boolean | null; explanation: string | null } {
  return {
    id: `${scorerName}-1`,
    scorerName,
    scorerVersion: "v1",
    numericValue: null,
    boolValue: null,
    stringValue: null,
    error: null,
    passed: null,
    explanation: null,
    ...patch,
  };
}

function row(
  testCaseId: string,
  patch: Partial<AggregatableResultRow> = {},
): AggregatableResultRow {
  return {
    testCaseId,
    sourceTestCaseId: null,
    status: "passed",
    candidateOutput: `out-${testCaseId}`,
    taskError: null,
    durationMs: 1000,
    cost: 0.01,
    scores: [],
    ...patch,
  };
}

describe("logicalCaseId and groupByLogicalCase", () => {
  it("prefers sourceTestCaseId when present and falls back to testCaseId", () => {
    expect(logicalCaseId({ testCaseId: "tc_1~h1", sourceTestCaseId: "tc_1" })).toBe("tc_1");
    expect(logicalCaseId({ testCaseId: "tc_1", sourceTestCaseId: null })).toBe("tc_1");
    expect(logicalCaseId({ testCaseId: "tc_1" })).toBe("tc_1");
  });

  it("groups attempts in first-seen logical case order", () => {
    const groups = groupByLogicalCase([
      row("tc_a~1", { sourceTestCaseId: "tc_a" }),
      row("tc_b~1", { sourceTestCaseId: "tc_b" }),
      row("tc_a~2", { sourceTestCaseId: "tc_a" }),
    ]);
    expect([...groups.keys()]).toEqual(["tc_a", "tc_b"]);
    expect(groups.get("tc_a")?.map((r) => r.testCaseId)).toEqual(["tc_a~1", "tc_a~2"]);
  });
});

describe("aggregateResultAttempts", () => {
  it("passes a single attempt through unchanged (same reference)", () => {
    const single = row("tc_1", { scores: [score("q", { numericValue: 0.8 })] });
    const out = aggregateResultAttempts([single], "tc_1");
    expect(out.result).toBe(single);
    expect(out.booleanAggregatedScorers.size).toBe(0);
  });

  it("averages numeric scores, duration, and cost across attempts", () => {
    const attempts = [
      row("tc_1~1", {
        sourceTestCaseId: "tc_1",
        durationMs: 1000,
        cost: 0.01,
        scores: [score("reward", { numericValue: 1 })],
      }),
      row("tc_1~2", {
        sourceTestCaseId: "tc_1",
        durationMs: 1400,
        cost: 0.03,
        scores: [score("reward", { numericValue: 0 })],
      }),
      row("tc_1~3", {
        sourceTestCaseId: "tc_1",
        durationMs: 1200,
        cost: null,
        scores: [score("reward", { numericValue: 0.5 })],
      }),
    ];
    const { result, booleanAggregatedScorers } = aggregateResultAttempts(attempts, "tc_1");
    expect(result.testCaseId).toBe("tc_1");
    expect(result.durationMs).toBe(1200);
    expect(result.cost).toBeCloseTo(0.02);
    expect(result.scores[0].numericValue).toBeCloseTo(0.5);
    expect(booleanAggregatedScorers.size).toBe(0);
  });

  it("averages boolean scores as numeric pass rate in [0, 1]", () => {
    const attempts = [
      row("tc_1~1", { sourceTestCaseId: "tc_1", scores: [score("pass", { boolValue: true })] }),
      row("tc_1~2", { sourceTestCaseId: "tc_1", scores: [score("pass", { boolValue: false })] }),
      row("tc_1~3", { sourceTestCaseId: "tc_1", scores: [score("pass", { boolValue: true })] }),
    ];
    const { result, booleanAggregatedScorers } = aggregateResultAttempts(attempts, "tc_1");
    expect(result.scores[0].boolValue).toBeNull();
    expect(result.scores[0].numericValue).toBeCloseTo(2 / 3);
    expect(booleanAggregatedScorers.has("pass")).toBe(true);
  });

  it("keeps unanimous categorical labels and clears disagreeing ones", () => {
    const agreed = aggregateResultAttempts(
      [
        row("tc_1~1", { scores: [score("route", { stringValue: "billing" })] }),
        row("tc_1~2", { scores: [score("route", { stringValue: "billing" })] }),
      ],
      "tc_1",
    );
    expect(agreed.result.scores[0].stringValue).toBe("billing");

    const split = aggregateResultAttempts(
      [
        row("tc_1~1", { scores: [score("route", { stringValue: "billing" })] }),
        row("tc_1~2", { scores: [score("route", { stringValue: "support" })] }),
      ],
      "tc_1",
    );
    expect(split.result.scores[0].stringValue).toBeNull();
    expect(split.result.scores[0].error).toBeNull();
  });

  it("clears taskError on partial failures so valid scores stay visible", () => {
    const attempts = [
      row("tc_1~1", {
        sourceTestCaseId: "tc_1",
        status: "errored",
        taskError: "timeout",
        candidateOutput: null,
        scores: [],
      }),
      row("tc_1~2", {
        sourceTestCaseId: "tc_1",
        status: "passed",
        scores: [score("reward", { numericValue: 1 })],
      }),
      row("tc_1~3", {
        sourceTestCaseId: "tc_1",
        status: "failed",
        scores: [score("reward", { numericValue: 0 })],
      }),
    ];
    const { result } = aggregateResultAttempts(attempts, "tc_1");
    expect(result.taskError).toBeNull();
    expect(result.candidateOutput).toBe("out-tc_1~2");
    expect(result.scores[0].numericValue).toBe(0.5);
    expect(result.status).toBe("failed");
  });

  it("preserves taskError when every attempt errored", () => {
    const attempts = [
      row("tc_1~1", { status: "errored", taskError: "boom 1", candidateOutput: null }),
      row("tc_1~2", { status: "errored", taskError: "boom 2", candidateOutput: null }),
    ];
    const { result } = aggregateResultAttempts(attempts, "tc_1");
    expect(result.status).toBe("errored");
    expect(result.taskError).toBe("boom 1");
  });

  it("does not mix scorer versions inside a single case mean", () => {
    const attempts = [
      row("tc_1~1", { scores: [score("q", { scorerVersion: "v1", numericValue: 0.2 })] }),
      row("tc_1~2", { scores: [score("q", { scorerVersion: "v2", numericValue: 0.9 })] }),
    ];
    const { result } = aggregateResultAttempts(attempts, "tc_1");
    expect(result.scores[0].scorerVersion).toBe("v2");
    expect(result.scores[0].numericValue).toBe(0.9);
  });

  it("preserves the first error when every scored attempt errored", () => {
    const attempts = [
      row("tc_1~1", { scores: [score("q", { error: "judge failed 1" })] }),
      row("tc_1~2", { scores: [score("q", { error: "judge failed 2" })] }),
    ];
    const { result } = aggregateResultAttempts(attempts, "tc_1");
    expect(result.scores[0].error).toBe("judge failed 1");
    expect(result.scores[0].numericValue).toBeNull();
  });

  it("emits null for mixed numeric and boolean scorer values instead of averaging them", () => {
    const { result, booleanAggregatedScorers } = aggregateResultAttempts(
      [
        row("tc_1~1", { scores: [score("s", { boolValue: true })] }),
        row("tc_1~2", { scores: [score("s", { numericValue: 0.2 })] }),
      ],
      "tc_1",
    );
    expect(result.scores[0]).toMatchObject({
      numericValue: null,
      boolValue: null,
      stringValue: null,
      error: null,
    });
    expect(booleanAggregatedScorers.size).toBe(0);
  });

  it("respects declared categorical policy and never averages numeric values", () => {
    const policy = new Map([
      ["tier", { valueType: "categorical" as const, direction: "none" as const }],
    ]);
    const split = aggregateResultAttempts(
      [
        row("tc_1~1", { scores: [score("tier", { numericValue: 1 })] }),
        row("tc_1~2", { scores: [score("tier", { numericValue: 3 })] }),
      ],
      "tc_1",
      policy,
    );
    expect(split.result.scores[0]).toMatchObject({
      numericValue: null,
      boolValue: null,
      stringValue: null,
      error: null,
    });

    const unanimous = aggregateResultAttempts(
      [
        row("tc_1~1", { scores: [score("tier", { numericValue: 2 })] }),
        row("tc_1~2", { scores: [score("tier", { numericValue: 2 })] }),
      ],
      "tc_1",
      policy,
    );
    expect(unanimous.result.scores[0].numericValue).toBe(2);
  });
});

describe("aggregateComparisonResults and groupPairAttempts", () => {
  it("remaps single-attempt results that carry sourceTestCaseId", () => {
    const res: ComparisonResult[] = [
      {
        testCaseId: "tc_1~hashA",
        sourceTestCaseId: "tc_1",
        status: "passed",
        candidateOutput: "ok",
        durationMs: 500,
        scores: [score("q", { numericValue: 1 })],
      },
    ];
    const out = aggregateComparisonResults(res);
    expect(out.results[0].testCaseId).toBe("tc_1");
  });

  it("coerces single-attempt boolean scores to 0/1 numeric when paired with averaged booleans", () => {
    const base: ComparisonResult[] = [
      {
        testCaseId: "tc_1",
        status: "passed",
        candidateOutput: "a",
        durationMs: 500,
        scores: [score("pass", { boolValue: true })],
      },
    ];
    const cand: ComparisonResult[] = [
      {
        testCaseId: "tc_1~1",
        sourceTestCaseId: "tc_1",
        status: "passed",
        candidateOutput: "b1",
        durationMs: 500,
        scores: [score("pass", { boolValue: true })],
      },
      {
        testCaseId: "tc_1~2",
        sourceTestCaseId: "tc_1",
        status: "failed",
        candidateOutput: "b2",
        durationMs: 700,
        scores: [score("pass", { boolValue: false })],
      },
    ];
    const paired = groupPairAttempts(cand, base);
    expect(paired.baselineResults[0].scores[0]).toMatchObject({
      boolValue: null,
      numericValue: 1,
    });
    expect(paired.candidateResults[0].scores[0]).toMatchObject({
      boolValue: null,
      numericValue: 0.5,
    });
  });
});

describe("attemptSummaryText", () => {
  it("describes clean and partially errored attempt groups", () => {
    expect(attemptSummaryText([{ status: "passed" }, { status: "failed" }])).toBe(
      "mean of 2 attempts",
    );
    expect(
      attemptSummaryText([{ status: "passed" }, { status: "errored" }, { status: "failed" }]),
    ).toBe("mean of 3 attempts · 1 errored");
  });

  it("uses neutral wording when the aggregated row has no averaged values", () => {
    expect(
      attemptSummaryText([{ status: "passed" }, { status: "passed" }], {
        durationMs: null,
        cost: null,
        scores: [score("route", { stringValue: "billing" })],
      }),
    ).toBe("2 attempts");
    expect(
      attemptSummaryText([{ status: "errored" }, { status: "errored" }], {
        durationMs: null,
        cost: null,
        scores: [],
      }),
    ).toBe("2 attempts · 2 errored");
    expect(
      attemptSummaryText([{ status: "errored" }, { status: "passed" }], {
        durationMs: 500,
        cost: null,
        scores: [],
      }),
    ).toBe("mean of 2 attempts · 1 errored");
  });
});
