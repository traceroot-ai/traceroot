"use client";

import * as React from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type {
  CountBlock,
  ScorerAggregate,
  ScorerDirection,
  ScorerValueType,
} from "@/lib/eval/comparison";
import { Delta } from "./cells";
import { casesText } from "./coverage";
import { sameFilter, type CaseFilter } from "./filters";
import { formatMetricDelta, formatMetricValue } from "./metric-format";
import { scorerChanges, type Exclusion, type PairComparison, type ScorerColumn } from "./model";

/** One line of the "not included" list, e.g. "1 case with a task error in #2". */
export function describeExclusion(e: Exclusion, tagOf: (runId: string) => string): string {
  const cases = casesText(e.count);
  const where = e.runId === null ? "both runs" : tagOf(e.runId);
  switch (e.reason) {
    case "no_result":
      return `${cases} with no result in ${where}`;
    case "not_loaded":
      return `${cases} with no result loaded from ${where}`;
    case "task_error":
      return `${cases} with a task error in ${where}`;
    case "scorer_error":
      return `${cases} with a scorer error in ${where}`;
    case "not_scored":
      return e.runId === null
        ? `${cases} not scored in either run`
        : `${cases} not scored in ${where}`;
    case "version_mismatch":
      return `${cases} scored by different scorer versions`;
    case "type_mismatch":
      return `${cases} scored as different value types`;
  }
}

/** "n=7", explaining on hover which cases the number covers and which it leaves out. */
function PairedCount({
  n,
  covers,
  notIncluded = [],
}: {
  n: number;
  covers: string;
  notIncluded?: string[];
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="cursor-default">
          n={n}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="end" className="max-w-[320px] text-left">
        <p>{covers}</p>
        {notIncluded.length > 0 && (
          <>
            <p className="mt-1">Not included:</p>
            <ul>
              {notIncluded.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

const CHANGE_ARROW = { improved: "↗", regressed: "↘" } as const;

/** "↗ 6 ↘ 1": how many of the pair's cases the candidate improved and regressed on, quiet
 *  beside the means. Each count filters the table to those cases, and takes the filter off
 *  again. */
function ChangeCounts({
  counts,
  scorer,
  runId,
  tag,
  filters,
  onToggleFilter,
}: {
  counts: Pick<CountBlock, "improved" | "regressed">;
  scorer: string;
  runId: string;
  tag: string;
  filters: readonly CaseFilter[];
  onToggleFilter: (filter: CaseFilter) => void;
}) {
  return (
    <span
      role="group"
      aria-label={`${counts.improved} improved, ${counts.regressed} regressed vs baseline`}
      className="inline-flex gap-0.5"
    >
      {(["improved", "regressed"] as const).map((kind) => {
        const n = counts[kind];
        const filter: CaseFilter = { kind, scorer, runId };
        const active = filters.some((f) => sameFilter(f, filter));
        return (
          <button
            key={kind}
            type="button"
            aria-label={`Show ${casesText(n)} where ${tag} ${kind} on ${scorer}`}
            aria-pressed={active}
            disabled={n === 0 && !active}
            onClick={() => onToggleFilter(filter)}
            className={cn(
              "rounded-[2px] px-0.5 hover:bg-muted hover:text-foreground disabled:pointer-events-none",
              active && "bg-muted text-foreground ring-1 ring-inset ring-border",
            )}
          >
            {CHANGE_ARROW[kind]} {n}
          </button>
        );
      })}
    </span>
  );
}

/** A summary line's value: the main figure, then the small, muted detail beside it (or
 *  under it, when the column is narrow). */
function SummaryValue({ main, sub }: { main: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <span className="inline-flex flex-wrap items-baseline justify-end gap-x-1.5">
      <span className="whitespace-nowrap">{main}</span>
      {sub && (
        <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap text-[11px] text-muted-foreground">
          {sub}
        </span>
      )}
    </span>
  );
}

/** "78.6% → 82.1% +3.6 pp": the baseline's and the candidate's paired means, and the change. */
function MeanLine({
  baseline,
  candidate,
  delta,
  fmt,
  deltaText,
  direction,
}: {
  baseline: number;
  candidate: number;
  delta: number;
  fmt: (v: number) => string;
  deltaText: string;
  direction: ScorerDirection;
}) {
  return (
    <span>
      <span>{`${fmt(baseline)} → ${fmt(candidate)}`}</span>
      <Delta value={delta} text={deltaText} direction={direction} />
    </span>
  );
}

const VALUE_KINDS: Record<ScorerValueType, string> = {
  numeric: "numbers",
  boolean: "true/false values",
  categorical: "labels",
};

/** "7 cases", or "7 loaded cases" when the result limit cut one of the pair's runs off. */
const pairedCasesText = (n: number, loaded: boolean) =>
  loaded ? `${n} loaded ${n === 1 ? "case" : "cases"}` : casesText(n);

/** What a scorer's count covers, or why those cases have no mean; of the loaded cases, when
 *  the result limit left some out (`loaded`). */
function scoredCasesText(
  { pairedCount: n, direction, mixedValueTypes, transitions }: ScorerAggregate,
  loaded: boolean,
) {
  if (n === 0) return `No ${loaded ? "loaded case" : "case"} was scored in both runs.`;
  const scored = `the ${pairedCasesText(n, loaded)} both runs scored`;
  if (mixedValueTypes && direction !== "none") {
    const kinds = mixedValueTypes.map((type) => VALUE_KINDS[type]);
    const list = new Intl.ListFormat("en", { type: "conjunction" }).format(kinds);
    return `No mean: ${scored} mix ${list}.`;
  }
  return `${transitions || mixedValueTypes ? "Changes across" : "Mean of"} ${scored}.`;
}

/** A candidate's line under a scorer: both means over the cases the pair scored and the
 *  change, or for a categorical scorer how many of those cases changed value; then n and
 *  the improved/regressed counts. */
export function ScorerSummary({
  pair,
  exclusions,
  counts,
  column,
  tagOf,
  filters,
  onToggleFilter,
  loaded = false,
}: {
  pair: PairComparison | undefined;
  /** Scorer name → the pair's cases left out of its count. */
  exclusions: ReadonlyMap<string, Exclusion[]> | undefined;
  /** Scorer name → the pair's cells by classification. */
  counts: ReadonlyMap<string, CountBlock> | undefined;
  column: ScorerColumn;
  tagOf: (runId: string) => string;
  /** The table's filters, so a count shows when it is the one applied. */
  filters: readonly CaseFilter[];
  onToggleFilter: (filter: CaseFilter) => void;
  /** The result limit cut one of the pair's runs off, so it speaks for loaded cases only. */
  loaded?: boolean;
}) {
  const agg = pair?.comparison.scorers.find((s) => s.name === column.name);
  if (!pair || !agg) return <span>—</span>;
  const runId = pair.candidateRunId;
  const n = agg.pairedCount;
  const count = (
    <PairedCount
      n={n}
      covers={scoredCasesText(agg, loaded)}
      notIncluded={exclusions?.get(column.name)?.map((e) => describeExclusion(e, tagOf))}
    />
  );
  const cells = counts?.get(column.name);
  const changed = scorerChanges(agg, cells)?.changed;
  if (changed !== undefined) {
    // Unknown is a dash, as for a mean: "changed 0 of 0" would read as no change.
    const main = n === 0 ? "—" : `changed ${changed} of ${n}`;
    return <SummaryValue main={main} sub={count} />;
  }
  const sub = (
    <>
      {count}
      {cells && (
        <ChangeCounts
          counts={cells}
          scorer={column.name}
          runId={runId}
          tag={tagOf(runId)}
          filters={filters}
          onToggleFilter={onToggleFilter}
        />
      )}
    </>
  );
  if (agg.baselineMean === null || agg.candidateMean === null || agg.delta === null) {
    return <SummaryValue main="—" sub={sub} />;
  }
  // Coloured by the pair's own direction, the one its improved and regressed counts used.
  return (
    <SummaryValue
      main={
        <MeanLine
          baseline={agg.baselineMean}
          candidate={agg.candidateMean}
          delta={agg.delta}
          fmt={(v) => formatMetricValue(v, column.format)}
          deltaText={formatMetricDelta(agg.delta, column.format)}
          direction={agg.direction}
        />
      }
      sub={sub}
    />
  );
}

export interface PairedMean {
  baselineMean: number | null;
  candidateMean: number | null;
  delta: number | null;
  pairedCount: number;
}

/** A candidate's line under a per-case measure (latency, cost; lower is better): both
 *  means over the cases where both runs reported it, the change, then n. */
export function MeanSummary({
  mean,
  measure,
  fmt,
  fmtDelta,
  loaded = false,
}: {
  mean: PairedMean | undefined;
  /** What the mean is of, for its explanation, e.g. "latency". */
  measure: string;
  fmt: (v: number) => string;
  fmtDelta: (delta: number) => string;
  /** The result limit cut one of the pair's runs off, so it speaks for loaded cases only. */
  loaded?: boolean;
}) {
  if (!mean) return <span>—</span>;
  const n = mean.pairedCount;
  const count = (
    <PairedCount
      n={n}
      covers={
        n === 0
          ? `No ${loaded ? "loaded case" : "case"} has a ${measure} in both runs.`
          : `Mean of the ${pairedCasesText(n, loaded)} where both runs reported a ${measure}.`
      }
    />
  );
  if (mean.baselineMean === null || mean.candidateMean === null || mean.delta === null) {
    return <SummaryValue main="—" sub={count} />;
  }
  return (
    <SummaryValue
      main={
        <MeanLine
          baseline={mean.baselineMean}
          candidate={mean.candidateMean}
          delta={mean.delta}
          fmt={fmt}
          deltaText={fmtDelta(mean.delta)}
          direction="lower_is_better"
        />
      }
      sub={count}
    />
  );
}
