import { describe, it, expect } from "vitest";
import type { ComparisonScore, ComparisonScorerMeta } from "./comparison";
import { ScoreSummarizer, summarizeRun, type SummaryItem, type SummaryResult } from "./run-summary";

// ── builders ─────────────────────────────────────────────────────────────

function score(name: string, opts: Partial<ComparisonScore> = {}): ComparisonScore {
  return {
    scorerName: name,
    scorerVersion: opts.scorerVersion ?? "v1",
    numericValue: opts.numericValue ?? null,
    boolValue: opts.boolValue ?? null,
    stringValue: opts.stringValue ?? null,
    error: opts.error ?? null,
  };
}

function result(opts: Partial<SummaryResult> = {}): SummaryResult {
  return {
    durationMs: opts.durationMs ?? null,
    cost: opts.cost ?? null,
    promptTokens: opts.promptTokens ?? null,
    completionTokens: opts.completionTokens ?? null,
    totalTokens: opts.totalTokens ?? null,
    llmCalls: opts.llmCalls ?? null,
    llmDurationMs: opts.llmDurationMs ?? null,
    scores: opts.scores ?? [],
  };
}

const meta = (name: string, opts: Partial<ComparisonScorerMeta> = {}): ComparisonScorerMeta => ({
  name,
  version: "v1",
  ...opts,
});

const byName = (items: SummaryItem[]) => Object.fromEntries(items.map((i) => [i.name, i]));

// ── scores ───────────────────────────────────────────────────────────────

describe("summarizeRun — scores", () => {
  it("averages a numeric scorer over the results that reported it", () => {
    const { scores } = summarizeRun(
      [meta("acc")],
      [
        result({ scores: [score("acc", { numericValue: 1 })] }),
        result({ scores: [score("acc", { numericValue: 0.5 })] }),
        result({ scores: [score("acc", { numericValue: 0 })] }),
      ],
    );
    expect(scores).toEqual([
      {
        name: "acc",
        unit: null,
        direction: "higher_is_better",
        valueType: "numeric",
        value: 0.5,
        observedCount: 3,
      },
    ]);
  });

  it("reads a boolean scorer's mean as its pass rate", () => {
    const { scores } = summarizeRun(
      [meta("exact")],
      [
        result({ scores: [score("exact", { boolValue: true })] }),
        result({ scores: [score("exact", { boolValue: true })] }),
        result({ scores: [score("exact", { boolValue: false })] }),
        result({ scores: [score("exact", { boolValue: true })] }),
      ],
    );
    expect(scores[0]).toMatchObject({ valueType: "boolean", value: 0.75, observedCount: 4 });
  });

  it("leaves errored, empty and missing scores out of the mean instead of counting them as 0", () => {
    const { scores } = summarizeRun(
      [meta("acc")],
      [
        result({ scores: [score("acc", { numericValue: 0.8 })] }),
        result({ scores: [score("acc", { error: "judge timed out" })] }),
        result({ scores: [score("acc")] }), // a row with no value and no error
        result({ scores: [] }), // the scorer never ran on this case
      ],
    );
    expect(scores[0]).toMatchObject({ value: 0.8, observedCount: 1 });
  });

  it("keeps a declared scorer nothing scored, with a null mean", () => {
    // An empty row is information: the scorer was declared and produced nothing.
    const { scores } = summarizeRun(
      [meta("acc")],
      [result({ scores: [score("acc", { error: "boom" })] })],
    );
    expect(scores).toEqual([
      {
        name: "acc",
        unit: null,
        direction: "higher_is_better",
        valueType: "numeric",
        value: null,
        observedCount: 0,
      },
    ]);
  });

  it("never averages a categorical score, but still counts its labels", () => {
    const { scores } = summarizeRun(
      [meta("route", { valueType: "categorical" })],
      [
        result({ scores: [score("route", { stringValue: "billing" })] }),
        result({ scores: [score("route", { stringValue: "refunds" })] }),
      ],
    );
    expect(scores[0]).toEqual({
      name: "route",
      unit: null,
      direction: "none",
      valueType: "categorical",
      value: null,
      observedCount: 2,
    });
  });

  it("does not average a scorer declared categorical even if it stored numbers", () => {
    const { scores } = summarizeRun(
      [meta("grade", { valueType: "categorical" })],
      [result({ scores: [score("grade", { numericValue: 3 })] })],
    );
    expect(scores[0]).toMatchObject({
      valueType: "categorical",
      value: null,
      direction: "none",
      observedCount: 1,
    });
  });

  it("carries a declared direction instead of the default", () => {
    const { scores } = summarizeRun(
      [meta("hallucination", { direction: "lower_is_better" })],
      [result({ scores: [score("hallucination", { numericValue: 0.1 })] })],
    );
    expect(scores[0].direction).toBe("lower_is_better");
  });

  it("counts the row carrying the declared version when a result has two for one scorer", () => {
    // The manifest says which version the run ran with. String order would not: "v10"
    // sorts below "v9", and an llm_judge version is a config hash with no order at all.
    const rows = [
      score("acc", { scorerVersion: "v9", numericValue: 0.2 }),
      score("acc", { scorerVersion: "v10", numericValue: 0.9 }),
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const { scores } = summarizeRun(
        [meta("acc", { version: "v10" })],
        [result({ scores: ordered })],
      );
      expect(scores[0]).toMatchObject({ value: 0.9, observedCount: 1 });
    }
  });

  it("falls back to the engine's tie-break when no row carries the declared version", () => {
    const rows = [
      score("acc", { scorerVersion: "v2", numericValue: 1 }),
      score("acc", { scorerVersion: "v1", numericValue: 0 }),
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const { scores } = summarizeRun(
        [meta("acc", { version: "v0" })],
        [result({ scores: ordered })],
      );
      expect(scores[0]).toMatchObject({ value: 1, observedCount: 1 });
    }
  });

  it("gives no mean to an undeclared scorer that stored labels and numbers together", () => {
    // The engine calls this type_mismatch: the instrument changed, so no single reading
    // of it is honest. Every observation still counts toward observedCount.
    const { scores } = summarizeRun(
      [],
      [
        result({ scores: [score("grade", { stringValue: "a" })] }),
        result({ scores: [score("grade", { stringValue: "b" })] }),
        result({ scores: [score("grade", { numericValue: 0.2 })] }),
      ],
    );
    expect(scores[0]).toMatchObject({
      valueType: "categorical",
      direction: "none",
      value: null,
      observedCount: 3,
    });
  });

  it("gives no mean to a scorer that stored booleans beside plain numbers", () => {
    // true/false averages as a pass rate and 0.4 as a score; mixing them yields neither.
    const { scores } = summarizeRun(
      [],
      [
        result({ scores: [score("grade", { boolValue: true })] }),
        result({ scores: [score("grade", { numericValue: 0.4 })] }),
      ],
    );
    expect(scores[0]).toMatchObject({ value: null, observedCount: 2 });
  });

  it("gives no mean to a declared numeric scorer that also stored a label", () => {
    const { scores } = summarizeRun(
      [meta("acc", { valueType: "numeric" })],
      [
        result({ scores: [score("acc", { numericValue: 0.4 })] }),
        result({ scores: [score("acc", { stringValue: "n/a" })] }),
      ],
    );
    expect(scores[0]).toMatchObject({ valueType: "numeric", value: null, observedCount: 2 });
  });

  it("keeps an undeclared scorer that only ever errored, with a null mean", () => {
    const { scores } = summarizeRun(
      [meta("acc")],
      [
        result({
          scores: [score("acc", { numericValue: 1 }), score("judge", { error: "timed out" })],
        }),
      ],
    );
    expect(scores.map((s) => s.name)).toEqual(["acc", "judge"]);
    expect(scores[1]).toMatchObject({ value: null, observedCount: 0 });
  });

  it("drops a non-finite stored value rather than poisoning the mean", () => {
    const { scores } = summarizeRun(
      [meta("acc")],
      [
        result({ scores: [score("acc", { numericValue: Number.NaN })] }),
        result({ scores: [score("acc", { numericValue: 0.4 })] }),
      ],
    );
    expect(scores[0]).toMatchObject({ value: 0.4, observedCount: 1 });
  });

  it("lists declared scorers first, in declared order, then undeclared ones by name", () => {
    const { scores } = summarizeRun(
      [meta("declared_b"), meta("declared_a")],
      [
        result({ scores: [score("extra_z", { numericValue: 1 })] }),
        result({ scores: [score("extra_y", { numericValue: 1 })] }),
        result({ scores: [score("declared_a", { numericValue: 1 })] }),
      ],
    );
    // By name, not first-seen: the results query has no order, so first-seen is not stable.
    expect(scores.map((s) => s.name)).toEqual(["declared_b", "declared_a", "extra_y", "extra_z"]);
  });
});

// ── derived metrics ──────────────────────────────────────────────────────

describe("ScoreSummarizer — totals summed elsewhere", () => {
  it("folds a scorer's totals into the same items as the rows they came from", () => {
    const scorers = [meta("acc"), meta("exact")];
    const rows = [
      [score("acc", { numericValue: 1 }), score("exact", { boolValue: true })],
      [score("acc", { numericValue: 0.5 }), score("exact", { boolValue: false })],
      [score("acc", { error: "judge timed out" }), score("tone", { stringValue: "warm" })],
    ];
    const fromTotals = new ScoreSummarizer(scorers);
    fromTotals.addTotals("acc", { sum: 1.5, numeric: 2, booleans: 0, labels: 0 });
    fromTotals.addTotals("exact", { sum: 1, numeric: 2, booleans: 2, labels: 0 });
    fromTotals.addTotals("tone", { sum: 0, numeric: 0, booleans: 0, labels: 1 });
    const fromRows = summarizeRun(
      scorers,
      rows.map((scores) => result({ scores })),
    ).scores;
    expect(fromTotals.items()).toEqual(fromRows);
  });
});

describe("ScoreSummarizer — declared type disagrees with what was stored", () => {
  it("returns a null mean, not a numeric average, for a Boolean scorer that stored numbers", () => {
    const { scores } = summarizeRun(
      [meta("quality", { valueType: "boolean" })],
      [
        result({ scores: [score("quality", { numericValue: 2 })] }),
        result({ scores: [score("quality", { numericValue: 4 })] }),
      ],
    );
    const item = byName(scores)["quality"];
    expect(item.valueType).toBe("boolean");
    expect(item.observedCount).toBe(2);
    expect(item.value).toBeNull();
  });

  it("returns a null mean, not a pass rate, for a Numeric scorer that stored booleans", () => {
    const { scores } = summarizeRun(
      [meta("quality", { valueType: "numeric" })],
      [
        result({ scores: [score("quality", { boolValue: true })] }),
        result({ scores: [score("quality", { boolValue: false })] }),
        result({ scores: [score("quality", { boolValue: true })] }),
      ],
    );
    const item = byName(scores)["quality"];
    expect(item.valueType).toBe("numeric");
    expect(item.observedCount).toBe(3);
    expect(item.value).toBeNull();
  });

  it("still averages when the declared type agrees with what was stored", () => {
    const { scores } = summarizeRun(
      [meta("quality", { valueType: "boolean" })],
      [
        result({ scores: [score("quality", { boolValue: true })] }),
        result({ scores: [score("quality", { boolValue: false })] }),
      ],
    );
    expect(byName(scores)["quality"].value).toBe(0.5);
  });

  it("still infers and averages when nothing is declared", () => {
    const { scores } = summarizeRun(
      [meta("quality")],
      [
        result({ scores: [score("quality", { numericValue: 2 })] }),
        result({ scores: [score("quality", { numericValue: 4 })] }),
      ],
    );
    expect(byName(scores)["quality"].value).toBe(3);
  });
});

describe("summarizeRun — derived metrics", () => {
  it("averages each metric over the results that reported it, with its unit", () => {
    const { metrics } = summarizeRun(
      [],
      [result({ durationMs: 100, cost: 0.02 }), result({ durationMs: 300, cost: null })],
    );
    const m = byName(metrics);
    expect(m.duration).toEqual({
      name: "duration",
      unit: "ms",
      direction: "lower_is_better",
      valueType: "numeric",
      value: 200,
      observedCount: 2,
    });
    expect(m.cost).toMatchObject({ unit: "$", value: 0.02, observedCount: 1 });
  });

  it("returns every metric in a stable order, null where nothing reported it", () => {
    const { metrics } = summarizeRun([], [result({ durationMs: 50 })]);
    expect(metrics.map((m) => m.name)).toEqual([
      "duration",
      "cost",
      "prompt_tokens",
      "completion_tokens",
      "total_tokens",
      "llm_calls",
      "llm_duration",
    ]);
    expect(byName(metrics).cost).toMatchObject({ value: null, observedCount: 0 });
  });

  it("averages token, call and model-call-time metrics per case, skipping cases with no LLM call", () => {
    const { metrics } = summarizeRun(
      [],
      [
        result({
          durationMs: 900,
          promptTokens: 100,
          completionTokens: 20,
          totalTokens: 120,
          llmCalls: 1,
          llmDurationMs: 400,
        }),
        result({
          durationMs: 1500,
          promptTokens: 300,
          completionTokens: 60,
          totalTokens: 360,
          llmCalls: 3,
          llmDurationMs: 800,
        }),
        // A task that made no model call: its LLM metrics are NULL, not 0.
        result({ durationMs: 30 }),
      ],
    );
    const m = byName(metrics);
    expect(m.prompt_tokens).toEqual({
      name: "prompt_tokens",
      unit: "tok",
      direction: "lower_is_better",
      valueType: "numeric",
      value: 200,
      observedCount: 2,
    });
    expect(m.completion_tokens).toMatchObject({ unit: "tok", value: 40, observedCount: 2 });
    expect(m.total_tokens).toMatchObject({ unit: "tok", value: 240, observedCount: 2 });
    expect(m.llm_calls).toMatchObject({
      unit: "count",
      direction: "lower_is_better",
      value: 2,
      observedCount: 2,
    });
    expect(m.llm_duration).toMatchObject({ unit: "ms", value: 600, observedCount: 2 });
    // The whole-case duration still counts every case.
    expect(m.duration).toMatchObject({ value: 810, observedCount: 3 });
  });

  it("treats a reported zero as a measurement, not as missing", () => {
    const { metrics } = summarizeRun([], [result({ cost: 0 }), result({ cost: 0.04 })]);
    expect(byName(metrics).cost).toMatchObject({ value: 0.02, observedCount: 2 });
  });

  it("summarizes an empty run as nulls, not zeros", () => {
    const { scores, metrics } = summarizeRun([meta("acc")], []);
    expect(scores[0]).toMatchObject({ value: null, observedCount: 0 });
    for (const m of metrics) expect(m).toMatchObject({ value: null, observedCount: 0 });
  });
});
