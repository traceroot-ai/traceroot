/**
 * The reviewed baseline pair, read on the host the way the CI gate loads it, so a
 * start is ready only with a baseline the gate can compare a new run against.
 *
 * The gate reads a saved run as its run file (`<run>.json`) and the case lines
 * beside it (`<run>.cases.jsonl`). It refuses a baseline in which anything raised or
 * any check fails, and compares two runs only when both ran every case to the end
 * over the same dataset revision. Its new run is the harness over the healthy
 * dataset, so this checks the pair against the harness and that dataset:
 *
 * - both files hold the fields the gate reads, and the run file is the harness's
 *   evaluation, run in full, with complete payloads and counts that match its cases;
 * - every case, in both files, has the harness's one score, at the harness's version,
 *   and passes; the two files list the same cases, each once;
 * - the case lines hold exactly the dataset's cases, each with the dataset's input
 *   and expected value, and the run records a content revision (`rev_<16 hex>`). The
 *   revision is not recomputed here; the paired ids, inputs and expected values are
 *   what the host can check.
 *
 * One gate rule is not applied: the gate also needs the scorer's policy
 * (`scorer_specs`, `emitted_metrics`), which the pinned SDK does not record. Moving
 * the pins to an SDK that does is what adds it here.
 *
 * Pure: the caller reads the files.
 */
import { jsonEqual, REPAIR_HARNESS_SCORER } from "@traceroot/core/repair-attempts";
import { jsonTextProblem } from "./bridge.js";

/** A dataset object's content revision, as the SDK records it. Not recomputed here. */
const CONTENT_REVISION = /^rev_[0-9a-f]{16}$/;

/** The evaluation name the TraceRoot repair harness runs under. */
export const REPAIR_HARNESS_EVALUATION = "traceroot-repair-harness";

export interface BaselinePairFiles {
  run: Uint8Array;
  cases: Uint8Array;
  /** The recipe's healthy dataset, which the gate's new run evaluates. */
  dataset: Uint8Array;
  /** The committed harness's version, which its scorer records. */
  harnessVersion: string;
}

export interface BaselineProblem {
  reason:
    | "baseline_unreadable"
    | "baseline_not_comparable"
    | "baseline_not_passing"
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

/** UTF-8 text, or null. A byte order mark stays in it, so parsing refuses it as the gate does. */
function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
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

/** Whether a field is absent, null, or of this type. */
const optional = (value: unknown, type: "string" | "number" | "boolean") =>
  value === undefined || value === null || typeof value === type;

/**
 * The id of a case of either file, once it is shown to be a case the gate can read
 * and the harness passed. Neither message quotes an error: one can hold the payload.
 */
function passingCase(item: unknown, harnessVersion: string): string {
  if (
    !isObj(item) ||
    typeof item.case_id !== "string" ||
    (item.status !== "not_scored" && item.status !== "errored") ||
    !optional(item.task_error, "string") ||
    !optional(item.duration_ms, "number") ||
    !Array.isArray(item.scorer_errors) ||
    !Array.isArray(item.scores) ||
    !item.scores.every((score) => isObj(score) && optional(score.passed, "boolean"))
  ) {
    fail("baseline_unreadable", "The baseline has a case the gate cannot read");
  }
  const name = JSON.stringify(item.case_id);
  if (typeof item.task_error === "string" || item.scorer_errors.length > 0) {
    const what = typeof item.task_error === "string" ? "adapter" : "scorer";
    fail("baseline_not_passing", `The ${what} failed on case ${name} of the baseline`);
  }
  const [score] = item.scores as Obj[];
  if (
    item.status !== "not_scored" ||
    item.scores.length !== 1 ||
    score.scorer_name !== REPAIR_HARNESS_SCORER ||
    score.scorer_version !== harnessVersion
  ) {
    fail(
      "baseline_not_comparable",
      `Case ${name} of the baseline does not hold exactly the score of harness version ${harnessVersion}`,
    );
  }
  if (score.value !== true || score.passed !== true) {
    fail(
      "baseline_not_passing",
      `Case ${name} of the baseline fails; a baseline passes every case`,
    );
  }
  return item.case_id;
}

/** The ids of one file's cases, each listed once. */
function passingCases(items: unknown[], harnessVersion: string): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    const id = passingCase(item, harnessVersion);
    if (ids.has(id)) {
      fail("baseline_not_comparable", `The baseline lists case ${JSON.stringify(id)} twice`);
    }
    ids.add(id);
  }
  return ids;
}

/** A field for a message: its text, or only its type, since writing out a deep value can overflow. */
const shown = (value: unknown) =>
  typeof value === "string" ? JSON.stringify(value) : `a ${typeof value}`;

/** Why the gate would refuse this run file beside `cases` passing cases, or null. */
function incomparable(run: Obj, cases: number, harnessVersion: string): string | null {
  if (run.schema_version !== "1" || run.kind !== "eval_run") {
    return "it is not a schema 1 evaluation run";
  }
  if (run.evaluation_name !== REPAIR_HARNESS_EVALUATION) {
    return `it is a run of ${shown(run.evaluation_name)}, not of the TraceRoot repair harness`;
  }
  if (run.run_mode !== "full") {
    return `it ran only some of its cases (run_mode ${shown(run.run_mode)})`;
  }
  if (run.is_final !== true) return "it is not final (is_final is not true)";
  if (run.status !== "completed") return `its status is ${shown(run.status)}`;
  if (typeof run.local_run_id !== "string" || run.local_run_id === "") {
    return "it records no local_run_id";
  }
  if (!isObj(run.artifact) || run.artifact.payloads !== "complete") {
    return "its stored payloads are not complete";
  }
  const scorer = { name: REPAIR_HARNESS_SCORER, version: harnessVersion };
  if (!jsonEqual(run.scorers, [scorer])) return "its scorer is not exactly the harness's";
  if (!isObj(run.dataset) || typeof run.dataset.revision !== "string") {
    return "it records no dataset revision";
  }
  const counts = isObj(run.counts) ? run.counts : {};
  const scores = isObj(run.scores) ? run.scores : {};
  const summary = scores[REPAIR_HARNESS_SCORER];
  if (
    run.dataset.case_count !== cases ||
    counts.cases !== cases ||
    counts.not_scored !== cases ||
    counts.errored !== 0 ||
    counts.task_errors !== 0 ||
    counts.scorer_errors !== 0 ||
    Object.keys(scores).length !== 1 ||
    !isObj(summary) ||
    summary.count !== cases
  ) {
    return `its counts do not describe its ${cases} case lines`;
  }
  return null;
}

interface DatasetCase {
  id: string;
  input: unknown;
  expected: unknown;
}

/**
 * The healthy dataset as the harness reads it: one case per line, unique string
 * ids, input and expected present, and no number JSON cannot carry exactly. Nesting
 * is limited as an adapter's output is, so comparing two cases cannot overflow.
 */
function readDataset(bytes: Uint8Array): DatasetCase[] {
  const lines = textLines(bytes);
  if (lines === null) fail("dataset_invalid", "The healthy dataset is not UTF-8");
  const ids = new Set<string>();
  const cases = lines.map((line, i) => {
    const value = parseObject(line);
    if (!value)
      fail("dataset_invalid", `Case ${i + 1} of the healthy dataset is not a JSON object`);
    const problem = jsonTextProblem(line);
    if (problem) fail("dataset_invalid", `Case ${i + 1} of the healthy dataset ${problem}`);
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
  const { harnessVersion } = files;
  const run = parseObject(decode(files.run) ?? "");
  const upload = run?.upload ?? {};
  if (
    !run ||
    !Array.isArray(run.cases) ||
    !Array.isArray(run.scorers) ||
    !isObj(upload) ||
    !optional(upload.dashboard_url, "string")
  ) {
    fail("baseline_unreadable", "The baseline run file is not a run the gate can read");
  }
  const lines = (textLines(files.cases) ?? [""]).map(parseObject);
  if (lines.some((line) => line === null || !("input" in line) || !("expected" in line))) {
    fail("baseline_unreadable", "The baseline case lines are not lines the gate can read");
  }
  const byId = new Map((lines as Obj[]).map((line) => [line.case_id as string, line]));

  const fromLines = passingCases(lines, harnessVersion);
  const fromRun = passingCases(run.cases, harnessVersion);
  const unpaired = [...fromLines].filter((id) => !fromRun.has(id));
  if (unpaired.length > 0 || fromRun.size !== fromLines.size) {
    fail(
      "baseline_pair_mismatch",
      unpaired.length > 0
        ? `The baseline run file lacks case ${listed(unpaired)} of its case lines; they are not one run's files`
        : "The baseline run file lists cases its case lines lack; they are not one run's files",
    );
  }
  const why = incomparable(run, fromLines.size, harnessVersion);
  if (why) fail("baseline_not_comparable", `The gate cannot compare with the baseline: ${why}`);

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
  if (!CONTENT_REVISION.test(revision)) {
    fail(
      "baseline_dataset_mismatch",
      `The baseline records dataset revision ${JSON.stringify(revision)}, not one that identifies the dataset's content`,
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
