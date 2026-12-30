/**
 * Grouping and aggregation for repeated attempts of a single logical test case within
 * an evaluation run (e.g. Harbor `-k > 1` or multi-trial SDK runs where each attempt
 * is stored under its own `testCaseId` and linked via `sourceTestCaseId`).
 *
 * Single source of truth shared by the N-run Compare page (`compare/model.ts`) and
 * the single-run detail comparison API (`api/.../runs/[runId]/route.ts`).
 *
 * Single-attempt groups pass through untouched (same object reference), preserving
 * downstream WeakMap caches and existing single-attempt semantics verbatim.
 */
import {
  readScore,
  type ComparisonResult,
  type ComparisonScore,
  type ComparisonScorerMeta,
  type ScorerDirection,
  type ScorerValueType,
} from "./comparison";

export type DeclaredScorerPolicy = Pick<ComparisonScorerMeta, "valueType" | "direction">;
export type ScorerPolicyMap = ReadonlyMap<string, DeclaredScorerPolicy>;

export interface CaseKeyed {
  testCaseId: string;
  sourceTestCaseId?: string | null;
}

/**
 * The logical dataset test-case id a result belongs to: `sourceTestCaseId` when the
 * uploader recorded one, otherwise `testCaseId`.
 */
export function logicalCaseId(result: CaseKeyed): string {
  return result.sourceTestCaseId ?? result.testCaseId;
}

/**
 * Group a run's results by `logicalCaseId` (or a caller-supplied key), preserving the
 * first-seen order of groups and the original order of attempts within each group.
 */
export function groupByLogicalCase<T extends CaseKeyed>(
  rows: readonly T[],
  keyOf: (row: T) => string = logicalCaseId,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function finiteOrNull(values: readonly (number | null | undefined)[]): number | null {
  const valid: number[] = [];
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) valid.push(v);
  }
  return meanOf(valid);
}

/**
 * Aggregate per-scorer score rows across `k > 1` attempts of one logical case.
 *
 * - Numeric scorers average finite numeric values (ignoring missing/errored attempts).
 * - Boolean scorers average as a pass-rate proportion in `[0, 1]` stored in
 *   `numericValue` (with `boolValue: null`), and the scorer name is recorded in
 *   `booleanAggregatedScorers` so a paired single-attempt boolean can be normalized
 *   to `0`/`1` numeric instead of producing a spurious `type_mismatch`.
 * - Scorers declared `valueType: "categorical"` are never averaged, even if a row
 *   carries a numeric or boolean value; they keep the value only when unanimous and
 *   otherwise emit `null`.
 * - Mixed observed kinds within one case (e.g. numeric + boolean, or numeric +
 *   categorical) emit `null` rather than fabricating a mean across incompatible types.
 * - Categorical scorers keep the value only when every scored attempt agrees; when
 *   attempts disagree, the cell becomes unscored (`null`) rather than inventing a
 *   winner on a tie.
 * - If attempts carry different `scorerVersion`s, only rows matching the highest
 *   version (matching `latestScoreByName`) contribute to the aggregate.
 * - If all non-missing attempts errored, the first error message is preserved.
 */
export function aggregateScoreRows<S extends ComparisonScore>(
  attempts: readonly { scores: readonly S[] }[],
  buildRow: (base: S, patch: ComparisonScore) => S,
  declaredPolicy?: ScorerPolicyMap,
): { scores: S[]; booleanAggregatedScorers: Set<string> } {
  const booleanAggregatedScorers = new Set<string>();
  const byScorer = new Map<string, S[]>();

  for (const attempt of attempts) {
    // Pick one row per scorer per attempt (highest scorerVersion wins).
    const latest = new Map<string, S>();
    for (const s of attempt.scores) {
      const existing = latest.get(s.scorerName);
      if (!existing || s.scorerVersion > existing.scorerVersion) {
        latest.set(s.scorerName, s);
      }
    }
    for (const [name, row] of latest) {
      const list = byScorer.get(name);
      if (list) list.push(row);
      else byScorer.set(name, [row]);
    }
  }

  const scores: S[] = [];
  for (const [scorerName, rows] of byScorer) {
    // Never mix scorer versions inside one case's mean; highest version wins.
    let winningVersion = rows[0].scorerVersion;
    for (const r of rows) {
      if (r.scorerVersion > winningVersion) winningVersion = r.scorerVersion;
    }
    const versionRows = rows.filter((r) => r.scorerVersion === winningVersion);
    const template = versionRows[0];
    const policy = declaredPolicy?.get(scorerName);
    const declaredCategorical = policy?.valueType === "categorical";

    const numericValues: number[] = [];
    const boolValues: number[] = [];
    const labels: string[] = [];
    const rawValues: Array<number | boolean | string> = [];
    let firstError: string | null = null;

    for (const r of versionRows) {
      const v = readScore(r);
      if (v.kind === "value") {
        if (v.valueType === "boolean") {
          boolValues.push(v.value ? 1 : 0);
          rawValues.push(v.value);
        } else if (v.valueType === "numeric") {
          if (typeof v.value === "number" && Number.isFinite(v.value)) {
            numericValues.push(v.value);
            rawValues.push(v.value);
          }
        } else {
          labels.push(String(v.value));
          rawValues.push(String(v.value));
        }
      } else if (v.kind === "error" && firstError === null) {
        firstError = r.error ?? "";
      }
    }

    const observedKinds =
      (numericValues.length > 0 ? 1 : 0) +
      (boolValues.length > 0 ? 1 : 0) +
      (labels.length > 0 ? 1 : 0);

    // Mixed kinds (e.g. boolean + numeric, or numeric + categorical) cannot be averaged.
    if (observedKinds > 1) {
      scores.push(
        buildRow(template, {
          scorerName,
          scorerVersion: winningVersion,
          numericValue: null,
          boolValue: null,
          stringValue: null,
          error: null,
        }),
      );
    } else if (declaredCategorical && rawValues.length > 0) {
      const unanimous = rawValues.every((v) => v === rawValues[0]);
      const only = rawValues[0];
      scores.push(
        buildRow(template, {
          scorerName,
          scorerVersion: winningVersion,
          numericValue: unanimous && typeof only === "number" ? only : null,
          boolValue: unanimous && typeof only === "boolean" ? only : null,
          stringValue: unanimous && typeof only === "string" ? only : null,
          error: null,
        }),
      );
    } else if (numericValues.length > 0) {
      scores.push(
        buildRow(template, {
          scorerName,
          scorerVersion: winningVersion,
          numericValue: meanOf(numericValues),
          boolValue: null,
          stringValue: null,
          error: null,
        }),
      );
    } else if (boolValues.length > 0) {
      booleanAggregatedScorers.add(scorerName);
      scores.push(
        buildRow(template, {
          scorerName,
          scorerVersion: winningVersion,
          numericValue: meanOf(boolValues),
          boolValue: null,
          stringValue: null,
          error: null,
        }),
      );
    } else if (labels.length > 0) {
      const unanimous = labels.every((l) => l === labels[0]);
      scores.push(
        buildRow(template, {
          scorerName,
          scorerVersion: winningVersion,
          numericValue: null,
          boolValue: null,
          stringValue: unanimous ? labels[0] : null,
          error: null,
        }),
      );
    } else if (firstError !== null) {
      scores.push(
        buildRow(template, {
          scorerName,
          scorerVersion: winningVersion,
          numericValue: null,
          boolValue: null,
          stringValue: null,
          error: firstError,
        }),
      );
    } else {
      scores.push(
        buildRow(template, {
          scorerName,
          scorerVersion: winningVersion,
          numericValue: null,
          boolValue: null,
          stringValue: null,
          error: null,
        }),
      );
    }
  }

  return { scores, booleanAggregatedScorers };
}

function aggregateStatus(attempts: readonly { status: string }[]): string {
  if (attempts.every((a) => a.status === "errored")) return "errored";
  if (attempts.every((a) => a.status === "not_scored")) return "not_scored";
  if (attempts.some((a) => a.status === "failed")) return "failed";
  if (attempts.some((a) => a.status === "passed")) return "passed";
  return "not_scored";
}

function hasAnyScoredValue(scores: readonly ComparisonScore[]): boolean {
  return scores.some((s) => readScore(s).kind === "value");
}

export interface AggregatableResultRow extends CaseKeyed {
  status: string;
  candidateOutput: string | null;
  taskError: string | null;
  durationMs: number | null;
  cost: number | null;
  scores: Array<ComparisonScore & { id: string; passed: boolean | null; explanation: string | null }>;
}

/**
 * Aggregate `k` attempts of a single logical case into one representative result row
 * for comparison display. Single-attempt groups return `attempts[0]` unchanged.
 *
 * When some attempts errored and others produced valid scores, `taskError` is cleared
 * on the aggregate row so UI cell states show the real mean over scored attempts
 * instead of hiding them behind one failed attempt.
 */
export function aggregateResultAttempts<T extends AggregatableResultRow>(
  attempts: readonly T[],
  caseId: string = logicalCaseId(attempts[0]),
  declaredPolicy?: ScorerPolicyMap,
): { result: T; booleanAggregatedScorers: Set<string> } {
  if (attempts.length === 1) {
    return { result: attempts[0], booleanAggregatedScorers: new Set() };
  }

  const representative = attempts.find((a) => a.status !== "errored") ?? attempts[0];
  const { scores, booleanAggregatedScorers } = aggregateScoreRows(
    attempts,
    (base, patch) => ({
      ...base,
      ...patch,
      passed: null,
      explanation: null,
    }),
    declaredPolicy,
  );
  const durationMean = finiteOrNull(attempts.map((a) => a.durationMs));
  const costMean = finiteOrNull(attempts.map((a) => a.cost));
  const status = aggregateStatus(attempts);
  const scored = hasAnyScoredValue(scores);
  const taskError = scored
    ? null
    : (attempts.find((a) => a.taskError !== null)?.taskError ?? null);

  return {
    result: {
      ...representative,
      testCaseId: caseId,
      status,
      taskError,
      durationMs: durationMean === null ? null : Math.round(durationMean),
      cost: costMean,
      scores,
    },
    booleanAggregatedScorers,
  };
}

/** Pick the single representative attempt for a logical case: first non-errored
 *  attempt if any, else the first attempt. Used identically for aggregate fields
 *  and linked trace selection. */
export function pickRepresentativeAttempt<T extends { status: string }>(
  attempts: readonly T[],
): T {
  return attempts.find((a) => a.status !== "errored") ?? attempts[0];
}

/**
 * Build a `ScorerPolicyMap` from parsed `ComparisonScorerMeta` lists (later entries
 * take precedence per field, matching `model.ts`'s declared policy merge).
 */
export function scorerPolicyMap(
  ...manifests: readonly (readonly ComparisonScorerMeta[])[]
): Map<string, DeclaredScorerPolicy> {
  const map = new Map<string, DeclaredScorerPolicy>();
  for (const list of manifests) {
    for (const meta of list) {
      const prev = map.get(meta.name);
      map.set(meta.name, {
        valueType: meta.valueType ?? prev?.valueType ?? null,
        direction: meta.direction ?? prev?.direction ?? null,
      });
    }
  }
  return map;
}

/**
 * Aggregate a run's `ComparisonResult[]` by `logicalCaseId` for the pure comparison
 * engine (`compareRuns`). Single-attempt runs return the input array untouched.
 */
export function aggregateComparisonResults(
  results: readonly ComparisonResult[],
  declaredPolicy?: ScorerPolicyMap,
): {
  results: ComparisonResult[];
  booleanAggregatedScorers: Set<string>;
  representativeIndexByCase: Map<string, number>;
} {
  const groups = groupByLogicalCase(results);
  const booleanAggregatedScorers = new Set<string>();
  const representativeIndexByCase = new Map<string, number>();
  const indexOf = new Map<ComparisonResult, number>();
  results.forEach((r, i) => indexOf.set(r, i));

  let anyRepeated = false;
  for (const [caseId, list] of groups) {
    const rep = pickRepresentativeAttempt(list);
    representativeIndexByCase.set(caseId, indexOf.get(rep) ?? 0);
    if (list.length > 1) anyRepeated = true;
  }
  const anyRemapped = results.some(
    (r) => r.sourceTestCaseId != null && r.sourceTestCaseId !== r.testCaseId,
  );
  if (!anyRepeated && !anyRemapped) {
    return {
      results: results as ComparisonResult[],
      booleanAggregatedScorers,
      representativeIndexByCase,
    };
  }

  const out: ComparisonResult[] = [];
  for (const [caseId, attempts] of groups) {
    if (attempts.length === 1) {
      const only = attempts[0];
      out.push(only.testCaseId === caseId ? only : { ...only, testCaseId: caseId });
      continue;
    }
    const rep = pickRepresentativeAttempt(attempts);
    const agg = aggregateScoreRows(attempts, (_base, patch) => patch, declaredPolicy);
    for (const name of agg.booleanAggregatedScorers) booleanAggregatedScorers.add(name);
    const durationMean = finiteOrNull(attempts.map((a) => a.durationMs));
    out.push({
      testCaseId: caseId,
      status: aggregateStatus(attempts),
      candidateOutput: rep.candidateOutput,
      durationMs: durationMean === null ? null : Math.round(durationMean),
      scores: agg.scores,
    });
  }
  return { results: out, booleanAggregatedScorers, representativeIndexByCase };
}

/**
 * When one side of a comparison aggregated boolean attempts into a `[0, 1]` numeric
 * pass rate, convert single-attempt boolean values for those scorers to `0`/`1` numeric
 * values on both sides so `compareRuns` computes a real delta instead of emitting a
 * spurious `type_mismatch`.
 */
export function normalizeBooleanScoresForPair(
  results: readonly ComparisonResult[],
  booleanAggregatedScorers: ReadonlySet<string>,
): ComparisonResult[] {
  if (booleanAggregatedScorers.size === 0) return results as ComparisonResult[];
  return results.map((r) => {
    let changed = false;
    const scores = r.scores.map((s) => {
      if (
        booleanAggregatedScorers.has(s.scorerName) &&
        s.error == null &&
        s.boolValue !== null &&
        s.boolValue !== undefined
      ) {
        changed = true;
        return { ...s, boolValue: null, numericValue: s.boolValue ? 1 : 0 };
      }
      return s;
    });
    return changed ? { ...r, scores } : r;
  });
}

/**
 * Aggregate candidate and baseline results by `logicalCaseId` and align any scorers
 * where either side turned boolean attempts into a mean pass rate.
 */
export function groupPairAttempts(
  candidateResults: readonly ComparisonResult[],
  baselineResults: readonly ComparisonResult[],
  declaredPolicy?: ScorerPolicyMap,
): {
  candidateResults: ComparisonResult[];
  baselineResults: ComparisonResult[];
  baselineRepresentativeIndexByCase: Map<string, number>;
} {
  const cand = aggregateComparisonResults(candidateResults, declaredPolicy);
  const base = aggregateComparisonResults(baselineResults, declaredPolicy);
  const coerced = new Set([
    ...cand.booleanAggregatedScorers,
    ...base.booleanAggregatedScorers,
  ]);
  return {
    candidateResults: normalizeBooleanScoresForPair(cand.results, coerced),
    baselineResults: normalizeBooleanScoresForPair(base.results, coerced),
    baselineRepresentativeIndexByCase: base.representativeIndexByCase,
  };
}

/** Whether an aggregated result row actually holds at least one averaged value
 *  (a numeric score mean, mean duration, or mean cost). */
function hasAveragedValue(
  result?: {
    durationMs: number | null;
    cost: number | null;
    scores: readonly ComparisonScore[];
  },
): boolean {
  if (!result) return false;
  if (result.durationMs !== null || result.cost !== null) return true;
  return result.scores.some((s) => typeof s.numericValue === "number" && Number.isFinite(s.numericValue));
}

/** Human-readable description of a multi-attempt row for tooltips. Uses "mean of"
 *  only when the aggregated row actually contains averaged values. */
export function attemptSummaryText(
  attempts: readonly { status: string }[],
  aggregated?: {
    durationMs: number | null;
    cost: number | null;
    scores: readonly ComparisonScore[];
  },
): string {
  const total = attempts.length;
  const errored = attempts.filter((a) => a.status === "errored").length;
  const prefix =
    aggregated === undefined || hasAveragedValue(aggregated)
      ? `mean of ${total} attempts`
      : `${total} attempts`;
  if (errored === 0) return prefix;
  return `${prefix} · ${errored} errored`;
}
