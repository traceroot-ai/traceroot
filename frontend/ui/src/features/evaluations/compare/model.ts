/**
 * The run comparison page's data: N runs lined up case by case against one baseline run,
 * and every baseline–candidate pair compared by the shared comparison engine.
 *
 * Alignment is decided per run against the baseline's DATASET (by `datasetId`, the stable
 * PK; never `datasetName`, which is display-only and freely renamed):
 *  · a run on the baseline's dataset aligns by `testCaseId`, the dataset-row id, which stays
 *    stable across input edits;
 *  · a run on a different dataset, whose case ids are dataset-scoped and never match, aligns
 *    by canonical input with a plain lookup, so one case for a shared input fills every row
 *    carrying that input.
 * Duplicates resolve keep-first within a run: a repeated case id only happens in a malformed
 * run, but a cross-dataset run that measured one input several times contributes only its
 * first such case. Duplicate inputs on the baseline's dataset keep distinct ids, so they
 * stay distinct rows. Occurrences are never paired across datasets: an `occurrence` is a
 * slot inside one dataset's history (a delete leaves a gap), not a portable ordinal.
 *
 * Rows are the union of every run's cases, so each pair can use exactly the cases both of
 * its runs have, whatever the other selected runs hold.
 */
import {
  aggregateResultAttempts,
  groupByLogicalCase,
  logicalCaseId,
  normalizeBooleanScoresForPair,
} from "@/lib/eval/attempts";
import {
  compareRuns,
  defaultDirection,
  readScore,
  type ComparisonResult,
  type CountBlock,
  type ComparisonScorerMeta,
  type ResultComparison,
  type RunComparison,
  type ScorerCellComparison,
  type ScorerAggregate,
  type ScorerDirection,
  type ScorerValueType,
} from "@/lib/eval/comparison";
import { parseScorers, toComparisonResults, toComparisonRun } from "@/lib/eval/comparison-db";
import { canonicalInputKey, decodeJsonValue, losesDigits } from "@/lib/eval/json-value";
import { normalizeForDiff } from "@/lib/eval/line-diff";
import type { ResultRow, RunDetail } from "../types";
import { isCompared, scoreRowsOf, scorerCellState, type CellFailure } from "./cell-state";
import { inferMetricFormat, type MetricFormat } from "./metric-format";
import { cutAtLimit } from "./coverage";
import { oldestFirst } from "./run-order";

export type AlignmentMode = "case_id" | "canonical_input";

export interface RunBundle {
  run: RunDetail;
  results: ResultRow[];
}

/** One aligned case (table row) across all selected runs. */
export interface CaseRow {
  /** `id:<testCaseId>` for a case on the baseline's dataset, `input:<canonical input>` for
   *  a cross-dataset case whose input no such case carries. */
  key: string;
  /** Stable display order: the baseline's cases first, in its order. */
  order: number;
  /** runId → that run's result; absent = the run has no result for this case. */
  byRun: ReadonlyMap<string, ResultRow>;
  /** runId → raw attempts when a run recorded more than one attempt for this case
   *  (grouped by `sourceTestCaseId`). Absent for single-attempt cases. */
  attemptsByRun?: ReadonlyMap<string, ResultRow[]>;
}

/** One baseline–candidate pair, computed by `compareRuns` over the aligned keys. */
export interface PairComparison {
  candidateRunId: string;
  comparison: RunComparison;
  /** Keyed by `CaseRow.key`. */
  byCase: ReadonlyMap<string, ResultComparison>;
  /** The engine has no cost block, so the paired cost mean is computed here the same way
   *  as its duration block: over cases where both runs reported a cost. */
  cost: {
    baselineMean: number | null;
    candidateMean: number | null;
    delta: number | null;
    pairedCount: number;
  };
}

export interface ScorerColumn {
  name: string;
  valueType: ScorerValueType;
  direction: ScorerDirection;
  format: MetricFormat;
}

export interface CompareModel {
  /** Display order: baseline first, then oldest to newest. */
  runs: RunBundle[];
  /** Empty only when there are no runs. */
  baselineRunId: string;
  /** `canonical_input` as soon as any run is on a different dataset than the baseline. */
  alignment: AlignmentMode;
  /** The union of cases across runs. */
  cases: CaseRow[];
  /** Cases present in every run. */
  sharedByAllCount: number;
  /** How many results of each run on another dataset than the baseline's repeat an input the
   *  run already has, so they aren't compared. Runs without any aren't listed. */
  repeatedInputs: ReadonlyMap<string, number>;
  scorers: ScorerColumn[];
  /** What the runs declared for each scorer. A pair reads its own two runs' declarations
   *  first, then these; whatever is left undeclared, it reads from its two runs' values. */
  declared: ReadonlyMap<string, DeclaredScorer>;
  /** Per run, scorer names whose boolean attempts were aggregated into `[0, 1]` numeric
   *  pass rates, so a paired single-attempt boolean coerces to `0`/`1` numeric instead of
   *  emitting a spurious `type_mismatch`. */
  booleanAggregatedScorers?: ReadonlyMap<string, ReadonlySet<string>>;
}

// Canonicalizing an input parses and re-serializes it; results are immutable query data,
// so remember the key per row and re-picking the baseline never canonicalizes again.
const inputKeys = new WeakMap<ResultRow, string>();
/** A result's input as aligned across datasets (`canonicalInputKey`), worked out once per
 *  result. */
export function inputKeyOf(r: ResultRow): string {
  let key = inputKeys.get(r);
  if (key === undefined) {
    key = canonicalInputKey(r.input);
    inputKeys.set(r, key);
  }
  return key;
}

/** A stored value as one key for every way it is written: the text a value diff reads
 *  (`normalizeForDiff`), whatever the key order, the spacing or a JSON encoding, and a number
 *  on its own by its value, since one run can store 20.0 where another stores 20. One a
 *  double can't hold, such as a long id, keeps every digit. */
function shownKey(stored: string): string {
  const value = decodeJsonValue(stored);
  return typeof value === "number" && !losesDigits(stored.trim())
    ? String(value)
    : normalizeForDiff(stored);
}

const shownInputKeys = new WeakMap<ResultRow, string>();
/** Whether two results' inputs show as one: they line up as the same input (`inputKeyOf`)
 *  and read the same. Alignment rounds a long number inside an object, so two it lines up
 *  can still show different ids. Worked out once per result. */
export function shownInputKeyOf(r: ResultRow): string {
  let key = shownInputKeys.get(r);
  if (key === undefined) {
    key = `${inputKeyOf(r)}\n${shownKey(r.input)}`;
    shownInputKeys.set(r, key);
  }
  return key;
}

const expectedKeys = new WeakMap<ResultRow, string>();
/** Whether two results expect the same output, in the table and the trace panel alike,
 *  however each is written (`shownKey`). None and an empty one stay apart. Worked out once
 *  per result. */
export function expectedKeyOf(r: ResultRow): string {
  let key = expectedKeys.get(r);
  if (key === undefined) {
    key = r.expectedOutput === null ? "" : `v:${shownKey(r.expectedOutput)}`;
    expectedKeys.set(r, key);
  }
  return key;
}

/** Keep-first insertion: a duplicate key keeps the earliest row. */
function keepFirst(rows: ResultRow[], keyOf: (r: ResultRow) => string): Map<string, ResultRow> {
  const map = new Map<string, ResultRow>();
  for (const r of rows) {
    const key = keyOf(r);
    if (!map.has(key)) map.set(key, r);
  }
  return map;
}

export type DeclaredScorer = Pick<ComparisonScorerMeta, "valueType" | "direction">;

/** Each scorer's declared policy, each field from the newest run that declares it: an
 *  older SDK recorded scorers as bare `{ name, version }`, which must not hide a direction
 *  a newer run declares. What none of `runs` declares comes from `rest`. */
function declaredScorers(
  runs: readonly RunBundle[],
  rest?: ReadonlyMap<string, DeclaredScorer>,
): Map<string, DeclaredScorer> {
  const declared = new Map(rest);
  for (const b of [...runs].sort((x, y) => oldestFirst(x.run, y.run))) {
    // A declaration that conflicts within one run falls back to an older run's field.
    for (const meta of parseScorers(b.run.scorers)) {
      const older = declared.get(meta.name);
      declared.set(meta.name, {
        valueType: meta.valueType ?? older?.valueType ?? null,
        direction: meta.direction ?? older?.direction ?? null,
      });
    }
  }
  return declared;
}

/** The results alignment kept for `runIds` (every run's when null), each once. A
 *  duplicate it set aside is never compared, so it never sets a scorer's type either. */
function keptResults(cases: readonly CaseRow[], runIds: ReadonlySet<string> | null) {
  const kept = new Set<ResultRow>();
  for (const c of cases) {
    for (const [runId, r] of c.byRun) if (!runIds || runIds.has(runId)) kept.add(r);
  }
  return kept;
}

/** Per scorer, the kinds of value the results recorded and every number among them. */
function observedScores(results: Iterable<ResultRow>) {
  const observed = new Map<string, { kinds: Set<ScorerValueType>; numbers: number[] }>();
  for (const r of results) {
    // One score per scorer per result (the latest version), as the aggregates use, so a
    // superseded row can't change a column's format.
    for (const s of scoreRowsOf(r).values()) {
      const seen = observed.get(s.scorerName) ?? { kinds: new Set(), numbers: [] };
      observed.set(s.scorerName, seen);
      const v = readScore(s);
      if (v.kind !== "value") continue;
      seen.kinds.add(v.valueType);
      if (typeof v.value === "boolean") seen.numbers.push(v.value ? 1 : 0);
      else if (typeof v.value === "number" && Number.isFinite(v.value)) {
        seen.numbers.push(v.value);
      }
    }
  }
  return observed;
}

/** Declared policy wins. Otherwise the type comes from the values (any text value makes it
 *  categorical) and the direction defaults. */
function scorerPolicy(
  meta: DeclaredScorer | undefined,
  kinds: ReadonlySet<ScorerValueType>,
): Pick<ScorerColumn, "valueType" | "direction"> {
  const onlyBooleans = kinds.size === 1 && kinds.has("boolean");
  const inferred: ScorerValueType = onlyBooleans ? "boolean" : "numeric";
  const valueType: ScorerValueType = kinds.has("categorical")
    ? "categorical"
    : (meta?.valueType ?? inferred);
  return { valueType, direction: meta?.direction ?? defaultDirection(valueType) };
}

/** One column per scorer the aligned results report, read from all their values
 *  (`scorerPolicy`). The format comes from every number they recorded for it, true/false
 *  counting as 1/0. */
function scorerColumns(
  cases: readonly CaseRow[],
  declared: ReadonlyMap<string, DeclaredScorer>,
): ScorerColumn[] {
  const observed = observedScores(keptResults(cases, null));
  return [...observed.keys()].sort().map((name) => {
    const { kinds, numbers } = observed.get(name)!;
    const policy = scorerPolicy(declared.get(name), kinds);
    return { name, ...policy, format: inferMetricFormat(policy.valueType, numbers) };
  });
}

export function buildCompareModel(
  bundles: RunBundle[],
  baselineRunId: string | null,
): CompareModel {
  const byAge = [...bundles].sort((a, b) => oldestFirst(a.run, b.run));
  const baseline = byAge.find((b) => b.run.id === baselineRunId) ?? byAge[0];
  if (!baseline) {
    return {
      runs: [],
      baselineRunId: "",
      alignment: "case_id",
      cases: [],
      sharedByAllCount: 0,
      repeatedInputs: new Map(),
      scorers: [],
      declared: new Map(),
    };
  }
  const runs = [baseline, ...byAge.filter((b) => b !== baseline)];
  const onBaselineDataset = (b: RunBundle) => b.run.datasetId === baseline.run.datasetId;

  const rows = new Map<
    string,
    {
      key: string;
      order: number;
      byRun: Map<string, ResultRow>;
      attemptsByRun: Map<string, ResultRow[]>;
    }
  >();
  const rowAt = (key: string) => {
    let row = rows.get(key);
    if (!row) {
      row = { key, order: rows.size, byRun: new Map(), attemptsByRun: new Map() };
      rows.set(key, row);
    }
    return row;
  };
  const booleanAggregatedByRun = new Map<string, Set<string>>();
  const recordBoolAgg = (runId: string, names: ReadonlySet<string>) => {
    if (names.size === 0) return;
    let set = booleanAggregatedByRun.get(runId);
    if (!set) {
      set = new Set();
      booleanAggregatedByRun.set(runId, set);
    }
    for (const n of names) set.add(n);
  };

  // Case-id rows, from every run on the baseline's dataset (the baseline first). Results
  // sharing a logical case id (`sourceTestCaseId ?? testCaseId`) are aggregated into one
  // representative row per case. A row's input is the input of the run that first brought
  // it, the baseline for its own rows.
  const declared = declaredScorers(byAge);
  const idRowsByInput = new Map<string, ReturnType<typeof rowAt>[]>();
  for (const b of runs.filter(onBaselineDataset)) {
    for (const [id, attempts] of groupByLogicalCase(b.results, logicalCaseId)) {
      const key = `id:${id}`;
      const isNew = !rows.has(key);
      const row = rowAt(key);
      const { result: r, booleanAggregatedScorers } = aggregateResultAttempts(
        attempts,
        id,
        declared,
      );
      recordBoolAgg(b.run.id, booleanAggregatedScorers);
      if (isNew) {
        const input = inputKeyOf(r);
        idRowsByInput.set(input, [...(idRowsByInput.get(input) ?? []), row]);
      }
      row.byRun.set(b.run.id, r);
      if (attempts.length > 1) row.attemptsByRun.set(b.run.id, attempts);
    }
  }
  // Cross-dataset runs fill every case-id row carrying the input, else an input row.
  // When a cross-dataset run links repeated attempts via `sourceTestCaseId`, group and
  // aggregate those attempts per logical case before aligning by canonical input.
  const repeatedInputs = new Map<string, number>();
  for (const b of runs.filter((x) => !onBaselineDataset(x))) {
    const hasSourceIds = b.results.some((r) => r.sourceTestCaseId != null);
    let logicalRows: ResultRow[];
    const attemptsByResult = new Map<ResultRow, ResultRow[]>();
    if (hasSourceIds) {
      logicalRows = [];
      for (const [id, attempts] of groupByLogicalCase(b.results, logicalCaseId)) {
        const { result: agg, booleanAggregatedScorers } = aggregateResultAttempts(
          attempts,
          id,
          declared,
        );
        recordBoolAgg(b.run.id, booleanAggregatedScorers);
        logicalRows.push(agg);
        if (attempts.length > 1) attemptsByResult.set(agg, attempts);
      }
    } else {
      logicalRows = b.results;
    }
    const byInput = keepFirst(logicalRows, inputKeyOf);
    const repeated = logicalRows.length - byInput.size;
    if (repeated > 0) repeatedInputs.set(b.run.id, repeated);
    for (const [input, r] of byInput) {
      const attempts = attemptsByResult.get(r);
      for (const row of idRowsByInput.get(input) ?? [rowAt(`input:${input}`)]) {
        row.byRun.set(b.run.id, r);
        if (attempts) row.attemptsByRun.set(b.run.id, attempts);
      }
    }
  }

  const cases: CaseRow[] = [...rows.values()].map(({ attemptsByRun, ...rest }) =>
    attemptsByRun.size > 0 ? { ...rest, attemptsByRun } : rest,
  );
  return {
    runs,
    baselineRunId: baseline.run.id,
    alignment: runs.every(onBaselineDataset) ? "case_id" : "canonical_input",
    cases,
    sharedByAllCount: cases.filter((c) => c.byRun.size === runs.length).length,
    repeatedInputs,
    scorers: scorerColumns(cases, declared),
    declared,
    ...(booleanAggregatedByRun.size > 0
      ? { booleanAggregatedScorers: booleanAggregatedByRun }
      : {}),
  };
}

function pairedCost(cases: CaseRow[], baselineRunId: string, candidateRunId: string) {
  let baseSum = 0;
  let candSum = 0;
  let n = 0;
  for (const c of cases) {
    const base = c.byRun.get(baselineRunId)?.cost;
    const cand = c.byRun.get(candidateRunId)?.cost;
    if (base == null || cand == null) continue;
    baseSum += base;
    candSum += cand;
    n += 1;
  }
  return {
    baselineMean: n > 0 ? baseSum / n : null,
    candidateMean: n > 0 ? candSum / n : null,
    delta: n > 0 ? (candSum - baseSum) / n : null,
    pairedCount: n,
  };
}

/** Pair summaries restricted to `keys` (all cases when omitted), keyed by candidate run id.
 *  Each pair uses only the cases both of its runs have. */
export function comparePairs(
  model: CompareModel,
  keys?: ReadonlySet<string>,
): Map<string, PairComparison> {
  const pairs = new Map<string, PairComparison>();
  const baseline = model.runs.find((b) => b.run.id === model.baselineRunId);
  if (!baseline) return pairs;
  const cases = keys ? model.cases.filter((c) => keys.has(c.key)) : model.cases;
  // The engine pairs by `testCaseId`; hand it each run's aligned results under the row key.
  const resultsOf = (runId: string): ComparisonResult[] =>
    toComparisonResults(
      cases.flatMap((c) => {
        const r = c.byRun.get(runId);
        return r ? [{ ...r, testCaseId: c.key }] : [];
      }),
    );
  const baselineRun = toComparisonRun(baseline.run);
  const baselineResults = resultsOf(baseline.run.id);
  for (const candidate of model.runs) {
    if (candidate === baseline) continue;
    // One policy for both sides: what either of the pair's runs declared, else what another
    // run did, so a pair from an older SDK still reads a direction declared elsewhere, but no
    // other run overrides the pair's own. The rest comes from the values this pair's runs
    // have in the comparison (every case, however the table is filtered), never another run's.
    const declared = declaredScorers([baseline, candidate], model.declared);
    const observed = observedScores(
      keptResults(model.cases, new Set([baseline.run.id, candidate.run.id])),
    );
    const policy: ComparisonScorerMeta[] = model.scorers.map(({ name }) => ({
      name,
      version: "",
      ...scorerPolicy(declared.get(name), observed.get(name)?.kinds ?? new Set()),
    }));
    const coerced = new Set<string>([
      ...(model.booleanAggregatedScorers?.get(baseline.run.id) ?? []),
      ...(model.booleanAggregatedScorers?.get(candidate.run.id) ?? []),
    ]);
    const { comparison, results } = compareRuns({
      candidate: { ...toComparisonRun(candidate.run), scorers: policy },
      candidateResults: normalizeBooleanScoresForPair(resultsOf(candidate.run.id), coerced),
      baseline: { ...baselineRun, scorers: policy },
      baselineResults: normalizeBooleanScoresForPair(baselineResults, coerced),
    });
    pairs.set(candidate.run.id, {
      candidateRunId: candidate.run.id,
      comparison,
      byCase: new Map(results.map((r) => [r.testCaseId, r])),
      cost: pairedCost(cases, baseline.run.id, candidate.run.id),
    });
  }
  return pairs;
}

/** One case compared between any two of the selected runs (the trace panel's pair, which
 *  may not involve the table's baseline), under the policy the table's pairs use: what
 *  the runs declared, the rest from the two runs' own values. Null when either run isn't
 *  compared, they are the same run, or no run has the case.
 *
 *  The case's results are the table's, aligned against the table's baseline: two runs
 *  that are both on another dataset than the baseline's met on the row by their input
 *  (the first result per input), not by the case id they share. */
export function compareCase(
  model: CompareModel,
  key: string,
  baselineRunId: string,
  candidateRunId: string,
): ResultComparison | null {
  const baseline = model.runs.find((b) => b.run.id === baselineRunId);
  const candidate = model.runs.find((b) => b.run.id === candidateRunId);
  if (!baseline || !candidate || baseline === candidate) return null;
  const pairs = comparePairs(
    { ...model, baselineRunId, runs: [baseline, candidate] },
    new Set([key]),
  );
  return pairs.get(candidateRunId)?.byCase.get(key) ?? null;
}

/** Why a case either run of a pair has is not in a scorer's paired count. `not_loaded` is a
 *  missing result of a run the page's result limit cut off, which may still have it. */
export type ExclusionReason = CellFailure | "not_loaded" | "version_mismatch" | "type_mismatch";

export interface Exclusion {
  reason: ExclusionReason;
  /** The run it happened in; null when it is both runs, or the pair itself (a scorer
   *  version or value type that changed between them). */
  runId: string | null;
  count: number;
}

const EXCLUSION_ORDER: readonly ExclusionReason[] = [
  "no_result",
  "not_loaded",
  "task_error",
  "scorer_error",
  "not_scored",
  "version_mismatch",
  "type_mismatch",
];

// When the two runs fail differently, the case counts once, under the more basic failure:
// a missing case, then a failed task, then a missing score before a failed one (the order
// the comparison engine checks them in).
const FAILURE_RANK: Record<CellFailure, number> = {
  no_result: 0,
  task_error: 1,
  not_scored: 2,
  scorer_error: 3,
};

/** Why a scorer cell is not in the pair's paired count, read off each run's cell state so
 *  the count and the table give the same reason; null when the cell was compared. */
export function exclusionOf(
  cell: ScorerCellComparison | undefined,
  scorerName: string,
  base: ResultRow | undefined,
  cand: ResultRow | undefined,
  baselineRunId: string,
  candidateRunId: string,
): Omit<Exclusion, "count"> | null {
  if (isCompared(cell)) return null;
  if (cell?.reason === "version_mismatch" || cell?.reason === "type_mismatch") {
    return { reason: cell.reason, runId: null };
  }
  const failure = (r: ResultRow | undefined): CellFailure | null => {
    const state = scorerCellState(r, scorerName);
    return state.kind === "value" ? null : state.kind;
  };
  const b = failure(base);
  const c = failure(cand);
  if (!b) {
    // With no failure on either side, both recorded a value the engine couldn't compare
    // (a non-finite number).
    return c ? { reason: c, runId: candidateRunId } : { reason: "not_scored", runId: null };
  }
  if (!c) return { reason: b, runId: baselineRunId };
  if (b === c) return { reason: b, runId: null };
  return FAILURE_RANK[b] < FAILURE_RANK[c]
    ? { reason: b, runId: baselineRunId }
    : { reason: c, runId: candidateRunId };
}

/** The reason, told apart when the result is missing from a run the result limit cut off.
 *  With none from either run of `pair`, a run that wasn't cut surely has none, so it is the
 *  one named. */
export function orNotLoaded<T extends Pick<Exclusion, "reason" | "runId">>(
  why: T | null,
  runs: readonly RunBundle[],
  pair: readonly [string, string],
): T | null {
  if (why?.reason !== "no_result") return why;
  const missing = why.runId === null ? pair : [why.runId];
  const whole = missing.filter((id) => !runs.some((b) => b.run.id === id && cutAtLimit(b)));
  if (whole.length === missing.length) return why;
  return whole.length > 0 ? { ...why, runId: whole[0] } : { ...why, reason: "not_loaded" };
}

/** Per scorer, the pair's cases left out of its paired count, counted by reason and run
 *  (baseline first, then candidate, then both). */
export function pairExclusions(
  model: CompareModel,
  pair: PairComparison,
): Map<string, Exclusion[]> {
  const { baselineRunId } = model;
  const { candidateRunId } = pair;
  const rowByKey = new Map(model.cases.map((c) => [c.key, c]));
  const tallies = new Map(model.scorers.map((s) => [s.name, new Map<string, Exclusion>()]));
  for (const [key, rc] of pair.byCase) {
    const row = rowByKey.get(key);
    const base = row?.byRun.get(baselineRunId);
    const cand = row?.byRun.get(candidateRunId);
    for (const [name, tally] of tallies) {
      const cell = rc.scorerCells.find((c) => c.scorerName === name);
      const why = orNotLoaded(
        exclusionOf(cell, name, base, cand, baselineRunId, candidateRunId),
        model.runs,
        [baselineRunId, candidateRunId],
      );
      if (!why) continue;
      const id = `${why.reason}:${why.runId}`;
      const entry = tally.get(id) ?? { ...why, count: 0 };
      entry.count += 1;
      tally.set(id, entry);
    }
  }
  const runRank = (runId: string | null) =>
    runId === baselineRunId ? 0 : runId === candidateRunId ? 1 : 2;
  return new Map(
    [...tallies].map(([name, tally]) => [
      name,
      [...tally.values()].sort(
        (a, b) =>
          EXCLUSION_ORDER.indexOf(a.reason) - EXCLUSION_ORDER.indexOf(b.reason) ||
          runRank(a.runId) - runRank(b.runId),
      ),
    ]),
  );
}

/** The pair's case cells per scorer, by classification — `scoreCellCounts`, split by
 *  scorer. */
export function countCellsByScorer(pair: PairComparison): Map<string, CountBlock> {
  const counts = new Map<string, CountBlock>();
  for (const rc of pair.byCase.values()) {
    for (const cell of rc.scorerCells) {
      const block = counts.get(cell.scorerName) ?? {
        improved: 0,
        regressed: 0,
        unchanged: 0,
        changed: 0,
        unpaired: 0,
        not_comparable: 0,
      };
      block[cell.classification] += 1;
      counts.set(cell.scorerName, block);
    }
  }
  return counts;
}

/** How many of the cases a scorer has no mean for changed value: a categorical scorer's own
 *  tally, or, for one that records numbers and labels with no better or worse, its cells'
 *  (`cells`, from `countCellsByScorer`). Undefined for a scorer with a mean, or with
 *  improved and regressed counts instead. */
export function scorerChanges(
  agg: ScorerAggregate,
  cells: CountBlock | undefined,
): { changed: number; unchanged: number } | undefined {
  if (agg.transitions) return agg.transitions;
  if (!agg.mixedValueTypes || agg.direction !== "none" || !cells) return undefined;
  return { changed: cells.changed, unchanged: cells.unchanged };
}
