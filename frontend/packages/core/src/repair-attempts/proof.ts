/**
 * The original-case proof, read from a retained harness run and nothing else.
 *
 * The TraceRoot repair harness writes two files per run: the run JSON (status,
 * mode, finality, payload completeness, scorers and counts) and the cases JSONL
 * (each case's input, expected value, output, scores and errors). The CLI's exit
 * code and its printed summary describe the run, not the case: a run whose only
 * case had a task error still exits 0. So the verdict comes from the files:
 *
 * - the cases file holds exactly the supplied case, by id, input and expected value;
 * - that case has no task error and no scorer error;
 * - its one score is the harness scorer's, at the harness version, and its value is
 *   a JSON boolean. Null, a number, or a "NaN"/"Infinity" token is not proof;
 * - the run is `completed`, `run_mode: full`, `is_final: true`, its artifact block
 *   says `payloads: complete`, and its scorers and counts agree with the case.
 *
 * Anything else is blocked with a reason code. Pure: no I/O, safe anywhere.
 */

/** The harness's one scorer. Its version is the harness version. */
export const REPAIR_HARNESS_SCORER = "repair_subset_match";

export type OriginalCaseRunResult =
  | { status: "scored"; value: boolean }
  | { status: "blocked"; reason: string; detail: string };

export type ReproductionProof =
  | { outcome: "reproduced"; reason: null; detail: string }
  | { outcome: "not_reproduced"; reason: "original_case_passed"; detail: string }
  | { outcome: "blocked"; reason: string; detail: string };

export interface OriginalCaseRunInput {
  runJson: Uint8Array | null;
  casesJsonl: Uint8Array | null;
  originalCase: { id: string; input: unknown; expected: unknown };
  harnessVersion: string;
}

type Json = Record<string, unknown>;

class ProofBlocked extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

function blocked(reason: string, detail: string): never {
  throw new ProofBlocked(reason, detail);
}

function decode(bytes: Uint8Array, what: string, reason: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return blocked(reason, `The ${what} is not UTF-8`);
  }
}

function parseObject(text: string, what: string, reason: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return blocked(reason, `The ${what} is not valid JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return blocked(reason, `The ${what} is not a JSON object`);
  }
  return value as Json;
}

/** Structural equality of two JSON values; object key order does not matter. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => jsonEqual(item, b[i]))
    );
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return (
    ak.length === bk.length &&
    ak.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        jsonEqual((a as Json)[key], (b as Json)[key]),
    )
  );
}

function readCase(input: OriginalCaseRunInput): { line: Json; value: boolean } {
  const { originalCase, harnessVersion } = input;
  if (input.casesJsonl === null) blocked("cases_missing", "The run saved no cases file");
  const lines = decode(input.casesJsonl, "cases file", "cases_unreadable")
    .split("\n")
    .filter((line) => line.trim() !== "");
  if (lines.length === 0) blocked("case_missing", "The cases file holds no case");
  if (lines.length > 1) {
    blocked("unexpected_cases", `The cases file holds ${lines.length} cases; one was supplied`);
  }
  const line = parseObject(lines[0], "case", "cases_unreadable");
  if (line.case_id !== originalCase.id) {
    blocked("wrong_case", "The run's case is not the supplied original case");
  }
  if (
    !jsonEqual(line.input, originalCase.input) ||
    !jsonEqual(line.expected, originalCase.expected)
  ) {
    blocked(
      "case_mismatch",
      "The run's case input or expected value differs from the supplied case",
    );
  }
  if (line.task_error !== null) {
    blocked("task_error", "The adapter failed on the original case");
  }
  if (!Array.isArray(line.scorer_errors)) {
    blocked("cases_unreadable", "The case has no scorer error list");
  }
  if (line.scorer_errors.length > 0) {
    blocked("scorer_error", "The scorer failed on the original case");
  }
  if (line.status !== "not_scored") {
    blocked("case_errored", `The case's status is ${JSON.stringify(line.status)}`);
  }
  if (!Array.isArray(line.scores)) blocked("cases_unreadable", "The case has no score list");
  const scores = line.scores as unknown[];
  const ours = scores.filter(
    (s) => typeof s === "object" && s !== null && (s as Json).scorer_name === REPAIR_HARNESS_SCORER,
  ) as Json[];
  if (ours.length === 0) blocked("scorer_missing", "The case has no harness score");
  if (scores.length !== 1 || ours.length !== 1) {
    blocked("unexpected_scorer", "The case has scores other than the harness's one score");
  }
  const score = ours[0];
  if (score.scorer_version !== harnessVersion) {
    blocked(
      "scorer_version_mismatch",
      `The harness score is version ${JSON.stringify(score.scorer_version)}, not ${harnessVersion}`,
    );
  }
  if (typeof score.value !== "boolean") {
    blocked(
      "score_not_boolean",
      `The harness score is ${score.value === null ? "null" : `a ${typeof score.value}`}, not a JSON boolean`,
    );
  }
  return { line, value: score.value };
}

function checkRun(input: OriginalCaseRunInput, value: boolean): void {
  if (input.runJson === null) blocked("run_missing", "The run saved no run file");
  const run = parseObject(
    decode(input.runJson, "run file", "run_unreadable"),
    "run file",
    "run_unreadable",
  );
  if (run.schema_version !== "1" || run.kind !== "eval_run") {
    blocked("run_unsupported", "The run file is not a schema 1 evaluation run");
  }
  if (run.status !== "completed") {
    blocked("run_incomplete", `The run's status is ${JSON.stringify(run.status)}`);
  }
  if (run.run_mode !== "full") {
    blocked("run_not_full", `The run's mode is ${JSON.stringify(run.run_mode)}, not full`);
  }
  if (run.is_final !== true) blocked("run_not_final", "The run is not final");
  const artifact = run.artifact as Json | undefined;
  if (typeof artifact !== "object" || artifact === null || artifact.payloads !== "complete") {
    blocked("payloads_incomplete", "The run's payloads are not complete");
  }
  const scorers = run.scorers;
  if (
    !Array.isArray(scorers) ||
    scorers.length !== 1 ||
    !jsonEqual(scorers[0], { name: REPAIR_HARNESS_SCORER, version: input.harnessVersion })
  ) {
    blocked("unexpected_scorer", "The run's scorers are not exactly the harness scorer");
  }
  const counts = run.counts as Json | undefined;
  if (
    typeof counts !== "object" ||
    counts === null ||
    counts.cases !== 1 ||
    counts.errored !== 0 ||
    counts.task_errors !== 0 ||
    counts.scorer_errors !== 0 ||
    // The harness scorer has no pass mark, so its one case counts as not scored.
    counts.not_scored !== 1
  ) {
    blocked("run_inconsistent", "The run's counts do not describe one clean case");
  }
  // The run file repeats each case's scores; it must agree with the cases file.
  if (run.cases !== undefined) {
    const cases = run.cases;
    const summary = Array.isArray(cases) && cases.length === 1 ? (cases[0] as Json) : null;
    const scores = summary && Array.isArray(summary.scores) ? (summary.scores as Json[]) : null;
    if (
      !summary ||
      summary.case_id !== input.originalCase.id ||
      !scores ||
      scores.length !== 1 ||
      scores[0].value !== value
    ) {
      blocked("run_inconsistent", "The run file and the cases file disagree");
    }
  }
}

/**
 * Read the original case's verdict from a retained run: a JSON boolean, or why
 * there is none. Shared by reproduction (which needs `false`) and verification
 * (which needs `true`).
 */
export function evaluateOriginalCaseRun(input: OriginalCaseRunInput): OriginalCaseRunResult {
  try {
    const { value } = readCase(input);
    checkRun(input, value);
    return { status: "scored", value };
  } catch (error) {
    if (error instanceof ProofBlocked) {
      return { status: "blocked", reason: error.reason, detail: error.message };
    }
    throw error;
  }
}

/** Reproduction: `false` reproduces the failure, `true` means it already passes. */
export function evaluateReproductionProof(input: OriginalCaseRunInput): ReproductionProof {
  const result = evaluateOriginalCaseRun(input);
  if (result.status === "blocked") {
    return { outcome: "blocked", reason: result.reason, detail: result.detail };
  }
  return result.value
    ? {
        outcome: "not_reproduced",
        reason: "original_case_passed",
        detail: "The original case already passes at the base commit",
      }
    : {
        outcome: "reproduced",
        reason: null,
        detail: "The original case fails at the base commit",
      };
}
