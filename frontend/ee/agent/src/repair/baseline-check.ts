/**
 * The reviewed baseline pair, read on the host the way the CI gate loads it, so a
 * start is ready only with a baseline the gate can compare a new run against.
 *
 * The gate reads a saved run as its run file (`<run>.json`) and the case lines
 * beside it (`<run>.cases.jsonl`), and compares two runs only when both ran every
 * case to the end, record a dataset revision, repeat no case id (nor a scorer name
 * on one case), record the same revision, and hold the same case ids with the same
 * stored input and expected value. Its new run is the harness over the healthy
 * dataset, so this checks the pair against that dataset:
 *
 * - both files parse, and the run file is the harness's evaluation, run in full;
 * - the run file's cases and the case lines are the same cases with the same scores,
 *   so the two files come from one run;
 * - the case lines hold exactly the dataset's cases, each with the dataset's input
 *   and expected value, and the run records a revision of the form the harness's
 *   runs record: a content revision (`rev_<16 hex>`) from a dataset object, or,
 *   while the harness passes cases inline, `local-<case count>` for this dataset.
 *   A content revision is not recomputed here; the paired ids, inputs and expected
 *   values are what the host can check.
 *
 * Pure: the caller reads the files.
 */
import { jsonEqual } from "@traceroot/core/repair-attempts";

/** A dataset object's content revision, as the SDK records it. Not recomputed here. */
const CONTENT_REVISION = /^rev_[0-9a-f]{16}$/;

/**
 * The revision a run records when the harness passes its cases inline:
 * `local-<case count>`. Accepted only while the harness does so. The gate-capable
 * CLI refuses this form, so a harness that loads a dataset object removes it here
 * (and its test, "accepts an inline-case revision only while the harness passes
 * cases inline").
 */
function inlineRevision(caseCount: number): string {
  return `local-${caseCount}`;
}

/** The evaluation name the TraceRoot repair harness runs under. */
export const REPAIR_HARNESS_EVALUATION = "traceroot-repair-harness";

export interface BaselinePairFiles {
  run: Uint8Array;
  cases: Uint8Array;
  /** The recipe's healthy dataset, which the gate's new run evaluates. */
  dataset: Uint8Array;
}

export interface BaselineProblem {
  reason:
    | "baseline_unreadable"
    | "baseline_not_comparable"
    | "baseline_pair_mismatch"
    | "baseline_dataset_mismatch"
    | "dataset_invalid";
  detail: string;
}

type Obj = Record<string, unknown>;

class Problem extends Error {
  constructor(
    readonly reason: BaselineProblem["reason"],
    message: string,
  ) {
    super(message);
  }
}

function fail(reason: BaselineProblem["reason"], detail: string): never {
  throw new Problem(reason, detail);
}

const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Non-blank lines of a UTF-8 file, or null when it is not UTF-8. */
function textLines(bytes: Uint8Array): string[] | null {
  return (
    decode(bytes)
      ?.split("\n")
      .filter((line) => line.trim() !== "") ?? null
  );
}

function parseObject(text: string): Obj | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObj(value) ? value : null;
  } catch {
    return null;
  }
}

interface CaseScores {
  id: string;
  scores: unknown[];
  scorerErrors: unknown[];
}

function scoresOf(item: Obj): CaseScores | null {
  if (typeof item.case_id !== "string" || !Array.isArray(item.scores)) return null;
  const errors = item.scorer_errors ?? [];
  if (!Array.isArray(errors)) return null;
  return { id: item.case_id, scores: item.scores, scorerErrors: errors };
}

function scorerName(item: unknown): string | null {
  return isObj(item) && typeof item.scorer_name === "string" ? item.scorer_name : null;
}

/** Why the gate would refuse to compare with this run on its own, or null. */
function incomparable(run: Obj, cases: CaseScores[]): string | null {
  if (run.run_mode === "sample" || run.run_mode === "first") {
    return `it ran only some of its cases (run_mode "${run.run_mode}")`;
  }
  if (run.status === "incomplete") return 'it was interrupted (status "incomplete")';
  if (run.is_final !== true) return "it is not final (is_final is not true)";
  if (!isObj(run.dataset) || typeof run.dataset.revision !== "string") {
    return "it records no dataset revision";
  }
  const ids = new Set<string>();
  for (const item of cases) {
    if (ids.has(item.id)) return `it lists case ${JSON.stringify(item.id)} twice`;
    ids.add(item.id);
    const names = [...item.scores, ...item.scorerErrors].map(scorerName);
    if (names.some((name) => name === null)) {
      return `case ${JSON.stringify(item.id)} has a score without a scorer name`;
    }
    if (new Set(names).size !== names.length) {
      return `case ${JSON.stringify(item.id)} lists one scorer name twice`;
    }
  }
  return null;
}

interface DatasetCase {
  id: string;
  input: unknown;
  expected: unknown;
}

/**
 * Whether every number in valid JSON text survives a parse exactly, as the harness
 * requires: no integer beyond ±2^53 and nothing outside the double range. A plain
 * scan, as the harness's own, so a long string cannot exhaust the stack.
 */
function exactNumbers(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i += 1;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      const start = i;
      while (i < text.length && "-+.eE0123456789".includes(text[i])) i += 1;
      const number = Number(text.slice(start, i));
      if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) return false;
    } else {
      i += 1;
    }
  }
  return true;
}

/**
 * The healthy dataset as the harness reads it: one case per line, unique string
 * ids, input and expected present, and no number JSON cannot carry exactly.
 */
function readDataset(bytes: Uint8Array): DatasetCase[] {
  const lines = textLines(bytes);
  if (lines === null) fail("dataset_invalid", "The healthy dataset is not UTF-8");
  const ids = new Set<string>();
  const cases = lines.map((line, i) => {
    const value = parseObject(line);
    if (!value)
      fail("dataset_invalid", `Case ${i + 1} of the healthy dataset is not a JSON object`);
    if (!exactNumbers(line)) {
      fail(
        "dataset_invalid",
        `Case ${i + 1} of the healthy dataset has a number JSON cannot carry exactly (beyond ±2^53 or not finite)`,
      );
    }
    if (typeof value.id !== "string" || value.id === "" || ids.has(value.id)) {
      fail("dataset_invalid", `Case ${i + 1} of the healthy dataset needs a unique string id`);
    }
    if (!("input" in value) || !("expected" in value)) {
      fail("dataset_invalid", `Case ${i + 1} of the healthy dataset needs input and expected`);
    }
    ids.add(value.id);
    return { id: value.id, input: value.input, expected: value.expected };
  });
  if (cases.length === 0) fail("dataset_invalid", "The healthy dataset has no cases");
  return cases;
}

function listed(ids: string[]): string {
  const shown = ids.slice(0, 3).map((id) => JSON.stringify(id));
  return ids.length > 3 ? `${shown.join(", ")} and ${ids.length - 3} more` : shown.join(", ");
}

function check(files: BaselinePairFiles): void {
  const runText = decode(files.run);
  const run = runText === null ? null : parseObject(runText);
  const runCases = Array.isArray(run?.cases)
    ? run.cases.map((c) => (isObj(c) ? scoresOf(c) : null))
    : null;
  if (!run || !runCases || runCases.some((c) => c === null)) {
    fail("baseline_unreadable", "The baseline run file is not a run the gate can read");
  }
  const lines = textLines(files.cases);
  const caseLines = (lines ?? []).map(parseObject);
  const caseScores = caseLines.map((line) => (line ? scoresOf(line) : null));
  if (
    lines === null ||
    caseLines.some((line) => line === null || !("input" in line) || !("expected" in line)) ||
    caseScores.some((c) => c === null)
  ) {
    fail("baseline_unreadable", "The baseline case lines are not lines the gate can read");
  }
  const byId = new Map((caseLines as Obj[]).map((line) => [line.case_id as string, line]));

  if (run.evaluation_name !== REPAIR_HARNESS_EVALUATION) {
    fail(
      "baseline_not_comparable",
      `The baseline is a run of ${JSON.stringify(run.evaluation_name)}, not of the TraceRoot repair harness`,
    );
  }
  const why = incomparable(run, caseScores as CaseScores[]);
  if (why) fail("baseline_not_comparable", `The gate cannot compare with the baseline: ${why}`);

  // The run file's cases and the case lines are one run's.
  const fromRun = new Map((runCases as CaseScores[]).map((c) => [c.id, c]));
  const fromLines = new Map((caseScores as CaseScores[]).map((c) => [c.id, c]));
  if (fromRun.size !== runCases.length) {
    fail("baseline_not_comparable", "The baseline run file lists a case twice");
  }
  const pairedIds = [...fromLines.keys()].filter((id) => fromRun.has(id));
  const differing = [...fromLines.keys()].filter((id) => {
    const a = fromRun.get(id);
    const b = fromLines.get(id)!;
    return !a || !jsonEqual(a.scores, b.scores) || !jsonEqual(a.scorerErrors, b.scorerErrors);
  });
  if (fromRun.size !== pairedIds.length || differing.length > 0) {
    fail(
      "baseline_pair_mismatch",
      differing.length > 0
        ? `The baseline run file and case lines disagree on case ${listed(differing)}; they are not one run's files`
        : "The baseline run file lists cases its case lines lack; they are not one run's files",
    );
  }

  // The case lines are the dataset's cases, as the gate's new run will store them.
  const dataset = readDataset(files.dataset);
  const datasetIds = new Set(dataset.map((c) => c.id));
  const onlyBaseline = [...byId.keys()].filter((id) => !datasetIds.has(id));
  const onlyDataset = dataset.map((c) => c.id).filter((id) => !byId.has(id));
  if (onlyBaseline.length > 0 || onlyDataset.length > 0) {
    fail(
      "baseline_dataset_mismatch",
      onlyDataset.length > 0
        ? `The healthy dataset has case ${listed(onlyDataset)}, which the baseline lacks`
        : `The baseline has case ${listed(onlyBaseline)}, which the healthy dataset lacks`,
    );
  }
  const changed = dataset
    .filter((c) => {
      const line = byId.get(c.id)!;
      return !jsonEqual(line.input, c.input) || !jsonEqual(line.expected, c.expected);
    })
    .map((c) => c.id);
  if (changed.length > 0) {
    fail(
      "baseline_dataset_mismatch",
      `The baseline's input or expected value for case ${listed(changed)} differs from the healthy dataset's`,
    );
  }
  const revision = (run.dataset as Obj).revision as string;
  if (!CONTENT_REVISION.test(revision) && revision !== inlineRevision(dataset.length)) {
    fail(
      "baseline_dataset_mismatch",
      `The baseline records dataset revision ${JSON.stringify(revision)}, which a run of the healthy dataset would not record`,
    );
  }
}

/** Why the gate could not compare a new run with this baseline pair, or null when it can. */
export function checkBaselinePair(files: BaselinePairFiles): BaselineProblem | null {
  try {
    check(files);
    return null;
  } catch (error) {
    if (error instanceof Problem) return { reason: error.reason, detail: error.message };
    throw error;
  }
}
