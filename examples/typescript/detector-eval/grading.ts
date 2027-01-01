/** Independent grading: this module never calls the detector or a model. */
export const GRADER_VERSION = "1";
export type Json = Record<string, unknown>;
export interface ReviewedCase {
  id: string;
  input: Json;
  expected?: boolean | null;
}
export interface ReviewedDataset {
  name: string;
  key: string;
  cases: ReviewedCase[];
}
export interface ReplayCase {
  case_id: string;
  test_case_id: string;
  status: string;
  decision: { identified: boolean; summary: string; data: Json } | null;
  error: string | null;
  source_trace_id: string | null;
  usage: Json | null;
}
export interface Replay {
  replay_id: string;
  status: string;
  configuration_hash: string;
  dataset_version_id: string;
  detector_id: string;
  cases: ReplayCase[];
  next_cursor: string | null;
}
export function reviewedCases(
  dataset: ReviewedDataset,
): Map<string, ReviewedCase> {
  if (!Array.isArray(dataset.cases) || dataset.cases.length === 0)
    throw new Error("Reviewed dataset must contain cases");
  const result = new Map<string, ReviewedCase>();
  for (const entry of dataset.cases) {
    if (
      !entry ||
      typeof entry.id !== "string" ||
      entry.id === "" ||
      result.has(entry.id)
    )
      throw new Error("Reviewed case ids must be nonempty and unique");
    if (entry.expected != null && typeof entry.expected !== "boolean")
      throw new Error("Reviewed expected labels must be boolean or null");
    result.set(entry.id, entry);
  }
  return result;
}
export function replayCases(replay: Replay): Map<string, ReplayCase> {
  if (!Array.isArray(replay.cases))
    throw new Error("Replay needs a cases array");
  const result = new Map<string, ReplayCase>();
  for (const entry of replay.cases) {
    if (
      !entry ||
      typeof entry.test_case_id !== "string" ||
      entry.test_case_id === "" ||
      result.has(entry.test_case_id)
    )
      throw new Error("Duplicate or empty replay test_case_id");
    result.set(entry.test_case_id, entry);
  }
  return result;
}
export function requireDecision(entry: ReplayCase) {
  if (entry.status !== "completed" || entry.error != null)
    throw new Error(
      "Replay case is unavailable or errored; no decision can be graded",
    );
  if (!entry.decision || typeof entry.decision.identified !== "boolean")
    throw new Error("Replay decision must contain a boolean identified value");
  return entry.decision;
}
export function classify(
  entry: ReplayCase,
  expected: unknown,
): "tp" | "fp" | "fn" | "tn" {
  const decision = requireDecision(entry);
  if (typeof expected !== "boolean")
    throw new Error("An independent reviewed boolean label is required");
  return expected
    ? decision.identified
      ? "tp"
      : "fn"
    : decision.identified
      ? "fp"
      : "tn";
}
export function summarize(dataset: ReviewedDataset, replay: Replay) {
  const labels = reviewedCases(dataset);
  const decisions = replayCases(replay);
  if (
    labels.size !== decisions.size ||
    [...labels.keys()].some((key) => !decisions.has(key))
  )
    throw new Error(
      "Replay and reviewed dataset must contain exactly the same case ids",
    );
  const counts = {
    total_cases: labels.size,
    labeled_cases: 0,
    judged_labeled_cases: 0,
    unlabeled_cases: 0,
    unavailable_cases: 0,
    errored_cases: 0,
    invalid_cases: 0,
    tp: 0,
    fp: 0,
    fn: 0,
    tn: 0,
  };
  for (const [key, label] of labels) {
    const entry = decisions.get(key)!;
    if (typeof label.expected === "boolean") counts.labeled_cases++;
    else counts.unlabeled_cases++;
    if (entry.status === "unavailable") {
      counts.unavailable_cases++;
      continue;
    }
    if (entry.status === "errored") {
      counts.errored_cases++;
      continue;
    }
    try {
      requireDecision(entry);
    } catch {
      counts.invalid_cases++;
      continue;
    }
    if (typeof label.expected !== "boolean") continue;
    counts[classify(entry, label.expected)]++;
    counts.judged_labeled_cases++;
  }
  const ratio = (a: number, b: number) => (b === 0 ? null : a / b);
  return {
    ...counts,
    precision: ratio(counts.tp, counts.tp + counts.fp),
    recall: ratio(counts.tp, counts.tp + counts.fn),
    agreement: ratio(counts.tp + counts.tn, counts.judged_labeled_cases),
    coverage: ratio(counts.judged_labeled_cases, counts.labeled_cases),
  };
}
