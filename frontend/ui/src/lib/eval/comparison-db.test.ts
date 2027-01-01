import { describe, it, expect } from "vitest";
import {
  declarationsForSummary,
  parseScorers,
  toComparisonRun,
  toComparisonResults,
} from "./comparison-db";

describe("parseScorers", () => {
  it("tolerates the legacy {name, version} shape (no metadata)", () => {
    expect(parseScorers([{ name: "acc", version: "v1" }])).toEqual([
      { name: "acc", version: "v1", valueType: null, direction: null, threshold: null },
    ]);
  });

  it("reads richer metadata when present and ignores unknown values", () => {
    expect(
      parseScorers([
        {
          name: "lat",
          version: "v2",
          value_type: "numeric",
          direction: "lower_is_better",
          threshold: 0.5,
        },
        { name: "bad", version: "v1", value_type: "nonsense", direction: "sideways" },
      ]),
    ).toEqual([
      {
        name: "lat",
        version: "v2",
        valueType: "numeric",
        direction: "lower_is_better",
        threshold: 0.5,
      },
      { name: "bad", version: "v1", valueType: null, direction: null, threshold: null },
    ]);
  });

  it("surfaces only the emitted metrics (not the definition name), each with its own policy", () => {
    // A `grade` definition emits `quality`/`relevance`; a Score reports the METRIC name as
    // scorer_name, never `grade` — so only the emitted metrics are surfaced (no phantom `grade`).
    expect(
      parseScorers([
        {
          name: "grade",
          version: "v2",
          emitted_metrics: [
            {
              name: "quality",
              value_type: "numeric",
              direction: "higher_is_better",
              threshold: 0.8,
            },
            { name: "relevance", value_type: "boolean" },
          ],
        },
      ]),
    ).toEqual([
      {
        name: "quality",
        version: "v2",
        valueType: "numeric",
        direction: "higher_is_better",
        threshold: 0.8,
      },
      { name: "relevance", version: "v2", valueType: "boolean", direction: null, threshold: null },
    ]);
  });

  it("drops a metric to non-directional when two scorers emit the same name with conflicting policy", () => {
    // judge_a and judge_b both emit `score` but disagree on direction — a Score keyed on `score`
    // can't be attributed to one, so its policy resolves to null (compared as a plain value change).
    expect(
      parseScorers([
        {
          name: "judge_a",
          version: "v1",
          emitted_metrics: [{ name: "score", direction: "higher_is_better", threshold: 0.5 }],
        },
        {
          name: "judge_b",
          version: "v1",
          emitted_metrics: [{ name: "score", direction: "lower_is_better", threshold: 0.9 }],
        },
      ]),
    ).toEqual([
      { name: "score", version: "v1", valueType: null, direction: null, threshold: null },
    ]);
  });

  it("does not let manifest order choose a version when two scorers emit one metric", () => {
    // The policy agrees, so this is not the direction conflict above. The versions
    // do not. The run summary counts the declared version, and "v9" sorts above
    // "v10", so the listed order must not be what chooses the version.
    const scorers = (first: string, second: string) => [
      {
        name: "judge_a",
        version: first,
        emitted_metrics: [{ name: "acc", value_type: "numeric", direction: "higher_is_better" }],
      },
      {
        name: "judge_b",
        version: second,
        emitted_metrics: [{ name: "acc", value_type: "numeric", direction: "higher_is_better" }],
      },
    ];
    const byVersion = (rows: ReturnType<typeof parseScorers>) =>
      [...rows].sort((a, b) => a.version.localeCompare(b.version));
    const forward = parseScorers(scorers("v10", "v9"));
    const reversed = parseScorers(scorers("v9", "v10"));
    const both = [
      {
        name: "acc",
        version: "v10",
        valueType: "numeric" as const,
        direction: "higher_is_better" as const,
        threshold: null,
      },
      {
        name: "acc",
        version: "v9",
        valueType: "numeric" as const,
        direction: "higher_is_better" as const,
        threshold: null,
      },
    ];
    expect(byVersion(forward)).toEqual(byVersion(both));
    expect(byVersion(reversed)).toEqual(byVersion(both));
    // The catalog keeps both versions. A summary still must not pick one by list order.
    expect(declarationsForSummary(forward)).toEqual(declarationsForSummary(reversed));
    expect(declarationsForSummary(forward)).toEqual([
      {
        name: "acc",
        version: "",
        valueType: "numeric",
        direction: "higher_is_better",
        threshold: null,
      },
    ]);
  });

  it("returns [] for null / non-array / malformed entries", () => {
    expect(parseScorers(null)).toEqual([]);
    expect(parseScorers("nope")).toEqual([]);
    expect(parseScorers([{ version: "v1" }, 42, null])).toEqual([]);
  });
});

describe("toComparisonRun", () => {
  it("maps DB run fields and parses scorers", () => {
    const run = toComparisonRun({
      id: "r1",
      runNumber: 3,
      evaluationId: "e1",
      datasetVersionId: "dsv1",
      candidateVersion: "sonnet",
      status: "completed",
      baselineRunId: "r0",
      scorers: [{ name: "acc", version: "unversioned" }],
    });
    expect(run.scorers).toEqual([
      { name: "acc", version: "unversioned", valueType: null, direction: null, threshold: null },
    ]);
  });
});

describe("toComparisonResults", () => {
  it("maps results + scores to engine inputs", () => {
    const [r] = toComparisonResults([
      {
        testCaseId: "t1",
        status: "passed",
        candidateOutput: "out",
        durationMs: 123,
        scores: [
          {
            scorerName: "acc",
            scorerVersion: "v1",
            numericValue: 1,
            boolValue: null,
            stringValue: null,
            error: null,
          },
        ],
      },
    ]);
    expect(r.testCaseId).toBe("t1");
    expect(r.durationMs).toBe(123);
    expect(r.scores[0]).toMatchObject({ scorerName: "acc", numericValue: 1 });
  });
});
