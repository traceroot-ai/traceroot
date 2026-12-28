/**
 * The original-case proof reads only the retained run files. The shapes below are
 * those the pinned SDK (0.8.3) writes through the TraceRoot repair harness; every
 * departure from a clean, complete, single-case boolean verdict is blocked.
 */
import { describe, expect, it } from "vitest";
import {
  evaluateOriginalCaseRun,
  evaluateReproductionProof,
  jsonEqual,
  REPAIR_HARNESS_SCORER,
} from "../proof.ts";

const ORIGINAL = {
  id: "refund-routing",
  input: { intent: "refund", orderId: "o-77" },
  expected: { tool: "refunds.create", args: { orderId: "o-77" } },
};

type Json = Record<string, unknown>;

function caseLine(overrides: Json = {}, score: Json = {}): Json {
  return {
    schema_version: "1",
    case_id: ORIGINAL.id,
    status: "not_scored",
    input: ORIGINAL.input,
    output: { tool: "refunds.lookup", args: { orderId: "o-77" } },
    expected: ORIGINAL.expected,
    scores: [
      {
        scorer_name: REPAIR_HARNESS_SCORER,
        scorer_version: "1",
        value: false,
        passed: false,
        explanation: null,
        ...score,
      },
    ],
    scorer_errors: [],
    task_error: null,
    trace_id: null,
    duration_ms: 52.1,
    ...overrides,
  };
}

function runFile(value: unknown = false, overrides: Json = {}): Json {
  return {
    schema_version: "1",
    kind: "eval_run",
    local_run_id: "run_01M9F9SVJP3D577DSAYR69KYVH",
    run_id: null,
    evaluation_name: "traceroot-repair-harness",
    status: "completed",
    run_mode: "full",
    is_final: true,
    scorers: [{ name: REPAIR_HARNESS_SCORER, version: "1" }],
    counts: { cases: 1, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 1 },
    artifact: {
      run: ".traceroot/eval/runs/run_x.json",
      cases: ".traceroot/eval/runs/run_x.cases.jsonl",
      payloads: "complete",
    },
    cases: [
      {
        case_id: ORIGINAL.id,
        status: "not_scored",
        scores: [{ scorer_name: REPAIR_HARNESS_SCORER, scorer_version: "1", value }],
        task_error: null,
        scorer_errors: [],
      },
    ],
    ...overrides,
  };
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const jsonl = (...lines: unknown[]) =>
  new TextEncoder().encode(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

function proof(run: unknown, cases: Uint8Array | null, original = ORIGINAL) {
  return evaluateReproductionProof({
    runJson: run === null ? null : run instanceof Uint8Array ? run : bytes(run),
    casesJsonl: cases,
    originalCase: original,
    harnessVersion: "1",
  });
}

describe("reproduction proof", () => {
  it("is reproduced when the one supplied case scores a JSON boolean false", () => {
    expect(proof(runFile(), jsonl(caseLine()))).toEqual({
      outcome: "reproduced",
      reason: null,
      detail: expect.any(String),
    });
  });

  it("is not reproduced when the supplied case already passes", () => {
    const cases = jsonl(caseLine({}, { value: true, passed: true }));
    expect(proof(runFile(true), cases)).toMatchObject({
      outcome: "not_reproduced",
      reason: "original_case_passed",
    });
  });

  it.each([
    ["null", null],
    ["a number", 0],
    ["one", 1],
    ['"NaN"', "NaN"],
    ['"Infinity"', "Infinity"],
    ['"-Infinity"', "-Infinity"],
    ['"false"', "false"],
  ])("is blocked when the score is %s", (_label, value) => {
    const result = proof(runFile(value), jsonl(caseLine({}, { value })));
    expect(result).toMatchObject({ outcome: "blocked", reason: "score_not_boolean" });
  });

  it("is blocked when a bare NaN token makes the cases file unreadable", () => {
    const text = JSON.stringify(caseLine()).replace('"value":false', '"value":NaN');
    const result = proof(runFile(), new TextEncoder().encode(`${text}\n`));
    expect(result).toMatchObject({ outcome: "blocked", reason: "cases_unreadable" });
  });

  it("is blocked when the harness scorer is missing", () => {
    const cases = jsonl(caseLine({ scores: [] }));
    expect(proof(runFile(), cases)).toMatchObject({ outcome: "blocked", reason: "scorer_missing" });
  });

  it("is blocked when another scorer scored the case", () => {
    const cases = jsonl(
      caseLine({
        scores: [
          { scorer_name: "custom_judge", scorer_version: "1", value: false },
          { scorer_name: REPAIR_HARNESS_SCORER, scorer_version: "1", value: false },
        ],
      }),
    );
    expect(proof(runFile(), cases)).toMatchObject({
      outcome: "blocked",
      reason: "unexpected_scorer",
    });
  });

  it("is blocked when the scorer version is not the harness version", () => {
    const cases = jsonl(caseLine({}, { scorer_version: "2" }));
    expect(proof(runFile(), cases)).toMatchObject({
      outcome: "blocked",
      reason: "scorer_version_mismatch",
    });
  });

  it("is blocked when the run's case is another case", () => {
    const cases = jsonl(caseLine({ case_id: "healthy-1" }));
    expect(proof(runFile(), cases)).toMatchObject({ outcome: "blocked", reason: "wrong_case" });
  });

  it("is blocked when the case carries another input or expected value", () => {
    const otherInput = jsonl(caseLine({ input: { intent: "refund", orderId: "o-1" } }));
    expect(proof(runFile(), otherInput)).toMatchObject({ reason: "case_mismatch" });
    const otherExpected = jsonl(caseLine({ expected: { tool: "refunds.lookup" } }));
    expect(proof(runFile(), otherExpected)).toMatchObject({ reason: "case_mismatch" });
  });

  it("is blocked when the cases file holds no case or more than the supplied one", () => {
    expect(proof(runFile(), new TextEncoder().encode("\n"))).toMatchObject({
      reason: "case_missing",
    });
    expect(proof(runFile(), jsonl(caseLine(), caseLine({ case_id: "x" })))).toMatchObject({
      reason: "unexpected_cases",
    });
  });

  it("is blocked on a task error, including an adapter that needs a provider key", () => {
    const cases = jsonl(
      caseLine({
        status: "errored",
        scores: [],
        task_error: "Error: The adapter failed: OPENAI_API_KEY is not set",
      }),
    );
    expect(proof(runFile(), cases)).toMatchObject({ outcome: "blocked", reason: "task_error" });
  });

  it("is blocked on a scorer error", () => {
    const cases = jsonl(
      caseLine({
        status: "errored",
        scores: [],
        scorer_errors: [{ scorer_name: REPAIR_HARNESS_SCORER, message: "Error: empty expected" }],
      }),
    );
    expect(proof(runFile(), cases)).toMatchObject({ outcome: "blocked", reason: "scorer_error" });
  });

  it("is blocked when the case status says it errored", () => {
    expect(proof(runFile(), jsonl(caseLine({ status: "errored" })))).toMatchObject({
      reason: "case_errored",
    });
  });

  it.each([
    ["an incomplete run", { status: "incomplete" }, "run_incomplete"],
    ["a run with errors", { status: "completed_with_errors" }, "run_incomplete"],
    ["a sampled run", { run_mode: "sample" }, "run_not_full"],
    ["a run that is not final", { is_final: false }, "run_not_final"],
    [
      "truncated payloads",
      { artifact: { run: "r", cases: "c", payloads: "truncated" } },
      "payloads_incomplete",
    ],
    ["no artifact block", { artifact: undefined }, "payloads_incomplete"],
    ["another schema", { schema_version: "2" }, "run_unsupported"],
    ["no scorers", { scorers: [] }, "unexpected_scorer"],
    [
      "counts with an error",
      { counts: { cases: 1, errored: 1, task_errors: 1, scorer_errors: 0 } },
      "run_inconsistent",
    ],
    [
      "counts that leave the case out",
      { counts: { cases: 1, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 0 } },
      "run_inconsistent",
    ],
    [
      "a run summary that disagrees",
      { cases: [{ case_id: ORIGINAL.id, scores: [{ value: true }] }] },
      "run_inconsistent",
    ],
  ])("is blocked for %s", (_label, overrides, reason) => {
    expect(proof(runFile(false, overrides as Json), jsonl(caseLine()))).toMatchObject({
      outcome: "blocked",
      reason,
    });
  });

  it("is blocked when a file is missing or unreadable", () => {
    expect(proof(null, jsonl(caseLine()))).toMatchObject({ reason: "run_missing" });
    expect(proof(runFile(), null)).toMatchObject({ reason: "cases_missing" });
    expect(proof(new Uint8Array([0xff, 0xfe]), jsonl(caseLine()))).toMatchObject({
      reason: "run_unreadable",
    });
    expect(proof(new TextEncoder().encode("[1]"), jsonl(caseLine()))).toMatchObject({
      reason: "run_unreadable",
    });
  });

  it("reads a passing verdict for verification as a JSON boolean true", () => {
    const result = evaluateOriginalCaseRun({
      runJson: bytes(runFile(true)),
      casesJsonl: jsonl(caseLine({}, { value: true, passed: true })),
      originalCase: ORIGINAL,
      harnessVersion: "1",
    });
    expect(result).toEqual({ status: "scored", value: true });
  });
});

describe("JSON equality", () => {
  it("ignores key order and compares arrays by position", () => {
    expect(jsonEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(jsonEqual(null, {})).toBe(false);
  });
});
