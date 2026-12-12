"use client";

import { PageBackHeader } from "@/features/dashboards/components/PageBackHeader";
import * as React from "react";
import Link from "next/link";
import { Loader2, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchFilterBar } from "@/components/search-filter-bar";
import { Table, TBody, THead, TR, TRHead, Td, Th } from "@/components/ui/table";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { useSeedTraceIO } from "@/features/offline-eval/components";
import { TraceViewerPanel } from "@/features/traces/components";
import { useTrace } from "@/features/traces/hooks";
import type { Span, TraceDetail } from "@/types/api";
import type { SpanKind, SpanStatus } from "@traceroot/core";
import { ApiError } from "@/lib/api/errors";
import { useListReturnHref } from "@/lib/hooks/use-list-return";
import { useEvaluationRun } from "../hooks";
import { SaveTestCaseDrawer } from "../components/trace-integration";
import type { ResultRow, RunDetail, ScoreRow } from "../types";

/** Case/run duration; "Unknown" when unmeasured (never 0s). */
function fmtDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "Unknown";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function scoreValue(s: ScoreRow): string {
  if (s.error) return "error";
  if (s.numericValue !== null) return String(s.numericValue);
  if (s.boolValue !== null) return s.boolValue ? "true" : "false";
  if (s.stringValue !== null) return s.stringValue;
  if (s.passed !== null) return s.passed ? "pass" : "fail";
  return "—";
}

/** Base span with the fields the trace viewer expects; `partial` overrides. */
function evalSpan(
  partial: Partial<Span> & Pick<Span, "span_id" | "trace_id" | "name" | "span_kind">,
): Span {
  return {
    parent_span_id: null,
    span_start_time: "1970-01-01T00:00:00.000Z",
    span_end_time: "1970-01-01T00:00:00.000Z",
    status: "OK" as SpanStatus,
    status_message: null,
    error_type: partial.status === "ERROR" ? "unknown" : "",
    model_name: null,
    cost: null,
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    input: null,
    output: null,
    metadata: null,
    git_source_file: null,
    git_source_line: null,
    git_source_function: null,
    ...partial,
  };
}

/**
 * The eval-shaped trace for one result, so the run detail opens into the real
 * trace viewer (span tree + span detail) — the shape the SDK reports:
 *
 *   evaluation item (root)
 *     ├─ task span      ← the candidate application's run
 *     ├─ scorer span    ← siblings of the task, one per scorer that ran
 *     └─ scorer span
 *
 * Built from the actual result + scores only (no fabricated sub-spans). This is a
 * clearly-LABELED fallback, used when a result emitted no trace or the trace it
 * reported can't be found; a result whose trace is available opens that real trace
 * directly instead. Always under the synthetic id `eval-<resultId>`, never the real
 * trace id, so nothing reads it as (or mixes it with) the real trace.
 */
function buildEvalTrace(result: ResultRow, run: RunDetail): TraceDetail {
  const id = `eval-${result.id}`;
  const failed = Boolean(result.taskError);
  const rootStatus = (failed ? "ERROR" : "OK") as SpanStatus;

  // Ordered fake timestamps so the reconstructed tree is deterministic and reads in
  // the real order: task first, then scorers (which run after it). Without distinct
  // starts, the stable sibling sort would tie and fall back to span_id.
  const base = new Date(result.createTime).getTime();
  const t0 = Number.isFinite(base) ? base : 0;
  const iso = (ms: number) => new Date(ms).toISOString();

  const spans: Span[] = [
    evalSpan({
      span_id: `${id}-root`,
      trace_id: id,
      name: `${run.evaluationName} · ${result.testCaseId}`,
      span_kind: "AGENT" as SpanKind,
      span_start_time: iso(t0),
      span_end_time: iso(t0 + result.scores.length + 2),
      input: result.input,
      output: result.candidateOutput,
      status: rootStatus,
      status_message: result.taskError ?? null,
      metadata: JSON.stringify({
        evaluation: run.evaluationName,
        candidate_version: run.candidateVersion,
        dataset: run.datasetName,
        test_case: result.testCaseId,
      }),
    }),
    evalSpan({
      span_id: `${id}-task`,
      trace_id: id,
      parent_span_id: `${id}-root`,
      name: "task",
      span_kind: "SPAN" as SpanKind,
      span_start_time: iso(t0),
      span_end_time: iso(t0 + 1),
      input: result.input,
      output: result.candidateOutput,
      cost: result.cost,
      status: rootStatus,
      status_message: result.taskError ?? null,
      metadata: JSON.stringify({ step: "task" }),
    }),
  ];

  // Scorer spans — siblings of the task, one per scorer that ran, starting after it.
  result.scores.forEach((s, i) => {
    spans.push(
      evalSpan({
        span_id: `${id}-scorer-${s.id}`,
        trace_id: id,
        parent_span_id: `${id}-root`,
        name: s.scorerName,
        span_kind: "SPAN" as SpanKind,
        span_start_time: iso(t0 + i + 2),
        span_end_time: iso(t0 + i + 2),
        input: `output: ${result.candidateOutput ?? "—"}\nexpected: ${result.expectedOutput ?? "—"}`,
        output: s.error ?? scoreValue(s),
        status: (s.error ? "ERROR" : "OK") as SpanStatus,
        status_message: s.error ?? null,
        metadata: JSON.stringify({ scorer: s.scorerName, version: s.scorerVersion }),
      }),
    );
  });

  return {
    trace_id: id,
    project_id: run.evaluationId,
    name: `${run.evaluationName} · ${result.testCaseId}`,
    trace_start_time: result.createTime,
    user_id: null,
    session_id: null,
    git_ref: null,
    git_repo: null,
    environment: "evaluation",
    release: null,
    input: result.input,
    output: result.candidateOutput,
    metadata: JSON.stringify({ evaluation: run.evaluationName, test_case: result.testCaseId }),
    spans,
  };
}

type RunLoadError = "not_found" | "no_access" | "failed";

/** Classify a failed run fetch from the status in the error message ("Request failed: <status>"). */
function runLoadError(error: unknown): RunLoadError {
  const message = error instanceof Error ? error.message : "";
  if (/\b404\b/.test(message)) return "not_found";
  if (/\b(401|403)\b/.test(message)) return "no_access";
  return "failed";
}

/**
 * Evaluation run detail — a plain, trace-list-style surface: the experiment name
 * rides in the breadcrumb, then a searchable table of the run's per-case results
 * (one column per scorer). Run identity, run switching, and cross-run comparison
 * all live on the Experiments list now (row selection → Actions → Compare), so
 * this page carries no header of its own.
 *
 * Opening a result opens the REAL trace viewer (span tree + span detail) on that
 * result's trace — or, when a result emitted no telemetry or its trace can't be
 * found, a clearly-labeled reconstructed eval-shaped trace built from the result +
 * its scores.
 */
export function RunDetailView({ projectId, runId }: { projectId: string; runId: string }) {
  const { data, isLoading, error, refetch } = useEvaluationRun(projectId, runId);
  const runsListHref = useListReturnHref(
    `evaluations:${projectId}`,
    `/projects/${projectId}/evaluations`,
  );
  const [openResultId, setOpenResultId] = React.useState<string | null>(null);
  // "Save as test case" drawer (only for real ingested traces): which span it targets.
  const [saveTestCaseOpen, setSaveTestCaseOpen] = React.useState(false);
  const [saveTestCaseSpanId, setSaveTestCaseSpanId] = React.useState<string | undefined>(undefined);

  const loadError = runLoadError(error);
  // A refused request (404/401/403) replaces the cached run; only a temporary
  // failure keeps the last good data on screen.
  const showData = !!data && loadError !== "not_found" && loadError !== "no_access";

  const results = React.useMemo(() => (showData ? (data?.results ?? []) : []), [data, showData]);
  const run = showData ? data?.run : undefined;

  const openResult = openResultId ? (results.find((r) => r.id === openResultId) ?? null) : null;

  // Prefer the result's REAL ingested trace. Probe it with TraceViewerPanel's own query
  // key, so a trace the probe loaded opens in the real panel from the cache.
  // A result trace id means telemetry was emitted: show the real trace when it's
  // available. When no trace id was emitted (fully-local run), fall back to a
  // clearly-labeled reconstructed trace.
  const realTraceId = openResult?.traceId ?? null;
  const realTrace = useTrace(projectId, realTraceId ?? "", !!realTraceId);
  // A reported trace the backend can't find (404) either expired under the project's
  // trace retention or hasn't arrived yet, and nothing here can tell which. Show the
  // saved result, reconstructed, and say both. Every other failure (server, network,
  // access, the plan's retention gate) goes to the real trace panel: a failed query
  // has no data, so the panel's own query fetches it again, then shows its own error.
  // While the trace is merely loading, the real panel stays mounted with its own
  // loading state, so navigating between results updates in place instead of
  // re-animating the slide-in.
  const notFound =
    !!realTraceId && realTrace.error instanceof ApiError && realTrace.error.status === 404;
  // Fetching a trace that never loaded again (Try again, stepping back to its result,
  // refocusing the window) clears its 404 and leaves it pending until the answer
  // arrives, or paused while offline. A trace already found missing keeps its saved
  // result and the button through that check, instead of dropping to the panel. Any other
  // answer (the trace, or another failure) forgets it, so the real panel takes over
  // for good: the panel's refetch of a failed trace must not bring the saved result back.
  const [missingTraceIds, setMissingTraceIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  React.useEffect(() => {
    if (!realTraceId || realTrace.isPending) return;
    const known = missingTraceIds.has(realTraceId);
    if (notFound && !known) {
      setMissingTraceIds((ids) => new Set(ids).add(realTraceId));
    } else if (!notFound && known) {
      setMissingTraceIds((ids) => {
        const next = new Set(ids);
        next.delete(realTraceId);
        return next;
      });
    }
  }, [notFound, realTraceId, missingTraceIds, realTrace.isPending]);
  const traceMissing =
    notFound || (!!realTraceId && missingTraceIds.has(realTraceId) && realTrace.isPending);
  const useRealTrace = !!realTraceId && !traceMissing;

  // Reconstructed eval-shaped trace — the labeled fallback.
  const fallbackTrace = React.useMemo(
    () => (run && openResult && !useRealTrace ? buildEvalTrace(openResult, run) : undefined),
    [run, openResult, useRealTrace],
  );
  // Seed its span I/O when it opens, for the span panel to read from the cache: a
  // span is only selected by a click, after this runs.
  const seededTraces = React.useMemo(() => (fallbackTrace ? [fallbackTrace] : []), [fallbackTrace]);
  useSeedTraceIO(projectId, seededTraces);

  const panelTraceId = useRealTrace ? realTraceId : fallbackTrace?.trace_id;
  const panelOverride = useRealTrace ? undefined : fallbackTrace;

  const closeResult = () => setOpenResultId(null);

  // The trace panel's up/down chevrons step between this run's results, so you can
  // walk case-by-case without closing it.
  const openIndex = openResult ? results.findIndex((r) => r.id === openResult.id) : -1;
  const navigateResult = (dir: "up" | "down") => {
    if (openIndex === -1) return;
    const next = dir === "up" ? openIndex - 1 : openIndex + 1;
    if (next >= 0 && next < results.length) setOpenResultId(results[next].id);
  };

  return (
    <>
      {/* The experiment name rides in the top breadcrumb bar (Workspace / Project /
          Evaluations / <name>), like the dataset detail page. */}
      <ProjectBreadcrumb projectId={projectId} />
      <PageBackHeader
        backHref={runsListHref}
        backLabel="Evaluations"
        title={run?.evaluationName ?? "Run"}
      />
      <div className="flex flex-1 flex-col overflow-hidden text-[12px]">
        {isLoading ? (
          <div className="flex h-64 items-center justify-center">
            <p className="text-[13px] text-muted-foreground">Loading run...</p>
          </div>
        ) : !showData ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2">
            {loadError === "failed" ? (
              <>
                <p className="text-[13px] text-destructive">Couldn&apos;t load this run</p>
                <button
                  type="button"
                  onClick={() => refetch()}
                  className="text-[12px] text-muted-foreground underline"
                >
                  Try again
                </button>
              </>
            ) : (
              <>
                <p className="text-[13px] text-destructive">
                  {loadError === "no_access"
                    ? "You don't have access to this run"
                    : "Evaluation run not found"}
                </p>
                <Link href={runsListHref} className="text-[12px] text-muted-foreground underline">
                  Back to evaluations
                </Link>
              </>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <ResultsSection
              results={results}
              onOpen={setOpenResultId}
              openResultId={openResultId}
            />
          </div>
        )}
      </div>

      {/* The result opens directly in the REAL trace viewer (span tree + span detail)
          when its trace is available; otherwise a clearly-labeled reconstructed trace.
          The evaluation context, scores, and human review are the span-actions panel. */}
      {openResult && run && panelTraceId && (
        <TraceViewerPanel
          // No key on panelTraceId: navigating results updates the panel in place
          // (TraceViewerPanel resets its selection on traceId change), matching the
          // trace-list navigation — a fresh key would replay the slide-in animation.
          projectId={projectId}
          traceId={panelTraceId}
          traceOverride={panelOverride}
          hideDetectors
          newTabPath={`/projects/${projectId}/evaluations/${runId}`}
          onClose={closeResult}
          onNavigate={navigateResult}
          canNavigateUp={openIndex > 0}
          canNavigateDown={openIndex >= 0 && openIndex < results.length - 1}
          // The header reads "Trace <trace-id>" exactly like a normal trace detail (the
          // eval-specific "Test case" label + the odd test-case id are gone). A result
          // whose trace is missing shows the reconstruction's synthetic id otherwise, so
          // its header names the trace the result reported instead.
          headerIdentity={
            traceMissing && realTraceId ? { label: "Trace", value: realTraceId } : undefined
          }
          // While the "Save as test case" drawer is open, clicking a different span
          // retargets it to that span.
          onSelectionChange={(selection) => {
            if (saveTestCaseOpen) {
              setSaveTestCaseSpanId(selection.type === "span" ? selection.span.span_id : undefined);
            }
          }}
          // The same "+ Add to datasets" affordance as a normal trace detail: save the
          // selected span (or the trace root) of this result's trace as a test case.
          // Only for a REAL ingested trace — a reconstructed result has no trace to save
          // from, so SaveTestCaseDrawer gets no trace id and refuses to render, and the
          // button would be a no-op. Omit it there rather than show a dead control.
          // A result whose trace is missing gets a way to check for it again instead.
          spanHeaderAction={
            useRealTrace
              ? (selection) => (
                  <Button
                    variant="outline"
                    className="h-7 shrink-0 gap-1.5 text-[12px]"
                    onClick={() => {
                      setSaveTestCaseSpanId(
                        selection.type === "span" ? selection.span.span_id : undefined,
                      );
                      setSaveTestCaseOpen(true);
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                    Add to datasets
                  </Button>
                )
              : traceMissing
                ? () => (
                    <Button
                      variant="outline"
                      className="h-7 shrink-0 gap-1.5 text-[12px]"
                      disabled={realTrace.isFetching}
                      onClick={() => void realTrace.refetch()}
                    >
                      {realTrace.isFetching && (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      )}
                      Try again
                    </Button>
                  )
                : undefined
          }
          spanExtraTags={() =>
            useRealTrace ? null : (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-warning-border bg-warning-soft px-2.5 py-1 text-xs text-warning">
                {traceMissing
                  ? "Reconstructed — this result's trace has expired or isn't ingested yet"
                  : "Reconstructed — no telemetry was emitted for this result"}
              </span>
            )
          }
        />
      )}

      {/* Save a span (or the trace root) of the open result's real trace as a test case. */}
      <SaveTestCaseDrawer
        projectId={projectId}
        traceId={useRealTrace ? realTraceId : null}
        spanId={saveTestCaseSpanId}
        open={saveTestCaseOpen}
        onOpenChange={setSaveTestCaseOpen}
      />
    </>
  );
}

function ResultsSection({
  results,
  onOpen,
  openResultId,
}: {
  results: ResultRow[];
  onOpen: (id: string) => void;
  openResultId: string | null;
}) {
  const [keyword, setKeyword] = React.useState("");

  const visible = React.useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return results;
    return results.filter(
      (r) =>
        r.input.toLowerCase().includes(q) ||
        (r.candidateOutput ?? "").toLowerCase().includes(q) ||
        (r.expectedOutput ?? "").toLowerCase().includes(q),
    );
  }, [results, keyword]);

  // One column per scorer that appears in the results (union, stable order). A run
  // can carry many scorers, so the table below scrolls horizontally rather than
  // squeezing them. Each cell shows that scorer's value for the case, or "—".
  const scorerNames = React.useMemo(() => {
    const names = new Set<string>();
    for (const r of results) for (const s of r.scores) names.add(s.scorerName);
    return [...names].sort();
  }, [results]);
  const scoreFor = (result: ResultRow, name: string) =>
    result.scores.find((s) => s.scorerName === name) ?? null;
  // Input, Output, Expected, Duration, Cost + one per scorer.
  const columnCount = 5 + scorerNames.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Just a search over the run's per-case results — no headline metrics,
          status filters, pass-rate summary, or worst-regression sort. A run has
          many scores; the per-case rows speak for themselves, like a trace's spans. */}
      <SearchFilterBar
        searchInput={
          <div className="relative min-w-[10rem] max-w-lg flex-1">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="Search..."
              className="h-8 pl-8 text-[13px]"
            />
          </div>
        }
      />

      <div className="min-h-0 flex-1 overflow-auto">
        <Table>
          <THead>
            <TRHead>
              <Th className="min-w-[200px]">Input</Th>
              <Th className="min-w-[200px]">Output</Th>
              <Th className="min-w-[180px]">Expected</Th>
              {/* One column per scorer (e.g. no_conclusion, covers_both_cities). */}
              {scorerNames.map((name) => (
                <Th key={name} className="w-[130px] whitespace-nowrap text-right capitalize">
                  {name}
                </Th>
              ))}
              <Th className="w-[90px] text-right">Duration</Th>
              <Th className="w-[90px] text-right">Cost</Th>
            </TRHead>
          </THead>
          <TBody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={columnCount}>
                  <p className="px-4 py-12 text-center text-[12px] text-muted-foreground">
                    {results.length === 0
                      ? "No per-case results reported for this run yet."
                      : "No results match this filter."}
                  </p>
                </td>
              </tr>
            ) : (
              visible.map((result) => (
                <TR
                  key={result.id}
                  interactive
                  selected={result.id === openResultId}
                  onClick={() => onOpen(result.id)}
                >
                  <Td className="max-w-[260px] truncate">{result.input}</Td>
                  <Td className="max-w-[260px]">
                    <span className="block truncate">
                      {result.candidateOutput ?? (
                        <span className="text-muted-foreground">No output</span>
                      )}
                    </span>
                  </Td>
                  <Td className="max-w-[220px] truncate text-muted-foreground">
                    {result.expectedOutput ?? "—"}
                  </Td>
                  {scorerNames.map((name) => {
                    const s = scoreFor(result, name);
                    return (
                      <Td
                        key={name}
                        className="whitespace-nowrap text-right text-[12px] tabular-nums"
                      >
                        {s ? scoreValue(s) : <span className="text-muted-foreground">—</span>}
                      </Td>
                    );
                  })}
                  <Td className="whitespace-nowrap text-right text-[12px] tabular-nums text-muted-foreground">
                    {fmtDurationMs(result.durationMs)}
                  </Td>
                  <Td className="whitespace-nowrap text-right text-[12px] tabular-nums text-muted-foreground">
                    {result.cost === null ? "—" : `$${result.cost.toFixed(4)}`}
                  </Td>
                </TR>
              ))
            )}
          </TBody>
        </Table>
      </div>
    </div>
  );
}
