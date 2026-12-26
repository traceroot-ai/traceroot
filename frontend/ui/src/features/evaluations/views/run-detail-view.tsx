"use client";

import { PageBackHeader } from "@/features/dashboards/components/PageBackHeader";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchFilterBar } from "@/components/search-filter-bar";
import { Table, TBody, THead, TR, TRHead, Td, Th } from "@/components/ui/table";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectBreadcrumb } from "@/features/projects/components";
import { TraceViewerPanel } from "@/features/traces/components";
import { useTrace } from "@/features/traces/hooks";
import { readScore } from "@/lib/eval/comparison";
import { useListReturnHref } from "@/lib/hooks/use-list-return";
import { runLoadError, useEvaluationRun } from "../hooks";
import { CellStateLabel } from "../compare/cells";
import { scoreRowsOf, taskErrorOf } from "../compare/cell-state";
import { clickOpensRow } from "../compare/row-activation";
import { oldestFirst } from "../compare/run-order";
import { RunPicker } from "../compare/run-picker";
import { ReconstructedTraceTag } from "../components/reconstructed-trace-tag";
import { SaveTestCaseDrawer } from "../components/trace-integration";
import { TryTraceAgain } from "../components/try-trace-again";
import { buildEvalTrace, scoreValue } from "../eval-trace";
import type { ResultRow, RunRow } from "../types";
import { useTraceMissing } from "../use-trace-missing";

/** Case/run duration; "Unknown" when unmeasured (never 0s). */
function fmtDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "Unknown";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Evaluation run detail — a plain, trace-list-style surface: the experiment name
 * rides in the breadcrumb, then a searchable table of the run's per-case results
 * (one column per scorer). Run identity and run switching live on the Experiments
 * list (row selection → Actions → Compare), so this page carries no run header of its
 * own; "Compare with…" starts a comparison of this run with another, the previous run
 * on its dataset suggested first.
 *
 * Opening a result opens the REAL trace viewer (span tree + span detail) on that
 * result's trace — or, when a result emitted no telemetry or its trace can't be
 * found, a clearly-labeled reconstructed eval-shaped trace built from the result +
 * its scores.
 */
export function RunDetailView({ projectId, runId }: { projectId: string; runId: string }) {
  const { data, isLoading, error, refetch } = useEvaluationRun(projectId, runId);
  const router = useRouter();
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
  const showData = !!data && loadError === "failed";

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
  // A reported trace the backend can't find is missing: show the saved result,
  // reconstructed, and say why (see `useTraceMissing`). Every other failure goes to the
  // real trace panel, which shows its own error. While the trace is merely loading, the
  // real panel stays mounted with its own loading state, so navigating between results
  // updates in place instead of re-animating the slide-in.
  const traceMissing = useTraceMissing(realTraceId, realTrace);
  const useRealTrace = !!realTraceId && !traceMissing;

  // Reconstructed eval-shaped trace — the labeled fallback.
  const fallbackTrace = React.useMemo(
    () => (run && openResult && !useRealTrace ? buildEvalTrace(openResult, run) : undefined),
    [run, openResult, useRealTrace],
  );

  const panelTraceId = useRealTrace ? realTraceId : fallbackTrace?.trace_id;
  const panelOverride = useRealTrace ? undefined : fallbackTrace;

  const closeResult = () => setOpenResultId(null);

  // This run first; the older of the two is the baseline, as on the runs list.
  const compareWith = (other: RunRow) => {
    if (!run) return;
    const baseline = oldestFirst(other, run) < 0 ? other : run;
    router.push(
      `/projects/${projectId}/evaluations/compare?runs=${run.id},${other.id}&baseline=${baseline.id}`,
    );
  };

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
        actions={
          run && (
            <RunPicker
              projectId={projectId}
              selectedIds={[run.id]}
              anchor={run}
              datasetId={run.datasetId}
              onPick={compareWith}
              label="Compare with"
            >
              <Button variant="outline" size="sm" className="text-[12px]">
                Compare with…
              </Button>
            </RunPicker>
          )
        }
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
                ? () => <TryTraceAgain trace={realTrace} />
                : undefined
          }
          spanExtraTags={() =>
            useRealTrace ? null : <ReconstructedTraceTag missing={traceMissing} />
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

/** A result's output, or why it has none: a task that raised (marked, its message on
 *  hover), or a task that returned nothing. A case can fail after its task returned (a
 *  case deadline hit while scoring), so the output it returned stays beside the mark. */
function ResultOutput({ result }: { result: ResultRow }) {
  const taskError = taskErrorOf(result);
  if (taskError === null) {
    return result.candidateOutput ?? <span className="text-muted-foreground">No output</span>;
  }
  return (
    <>
      <CellStateLabel state={{ kind: "task_error", message: taskError }} marked />
      {result.candidateOutput && <span className="ml-1.5">{result.candidateOutput}</span>}
    </>
  );
}

/** What a scorer recorded on a result, read from the row the comparison reads, whatever
 *  the task did: a case deadline hit while scoring fails the case after its scorers may
 *  already have raised or scored. A scorer that raised is marked in its own column, its
 *  message on hover; a scorer with no row reads "—" (a task that raised is marked once, in
 *  the result's output). */
function ResultScore({ result, scorerName }: { result: ResultRow; scorerName: string }) {
  const score = scoreRowsOf(result).get(scorerName);
  if (!score) return <span className="text-muted-foreground">—</span>;
  if (readScore(score).kind === "error") {
    return <CellStateLabel state={{ kind: "scorer_error", message: score.error ?? "" }} marked />;
  }
  return scoreValue(score);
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
  // The text each row points screen readers to for how to open it.
  const openHintId = React.useId();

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
  // squeezing them. Each cell shows that scorer's value for the case, its error, or "—".
  const scorerNames = React.useMemo(() => {
    const names = new Set<string>();
    for (const r of results) for (const s of r.scores) names.add(s.scorerName);
    return [...names].sort();
  }, [results]);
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

      {/* An error's message shows on hover or focus, as on the comparison page. */}
      <p id={openHintId} className="sr-only">
        Press Enter to open this result.
      </p>
      <TooltipProvider delayDuration={400}>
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
                    // A table row, not the button `interactive` makes it: a button's
                    // children are presentational, so the error labels it holds (and their
                    // messages) would never reach a screen reader. As on the comparison
                    // page, the row says how to open it instead.
                    role="row"
                    aria-describedby={openHintId}
                    selected={result.id === openResultId}
                    // An error's message renders outside the row; a click in it (to
                    // select the message, say) isn't a click on the row.
                    onClick={(e) => {
                      if (clickOpensRow(e.target as Element, e.currentTarget)) onOpen(result.id);
                    }}
                  >
                    <Td className="max-w-[260px] truncate">{result.input}</Td>
                    <Td className="max-w-[260px]">
                      <span className="block truncate">
                        <ResultOutput result={result} />
                      </span>
                    </Td>
                    <Td className="max-w-[220px] truncate text-muted-foreground">
                      {result.expectedOutput ?? "—"}
                    </Td>
                    {scorerNames.map((name) => (
                      <Td
                        key={name}
                        className="whitespace-nowrap text-right text-[12px] tabular-nums"
                      >
                        <ResultScore result={result} scorerName={name} />
                      </Td>
                    ))}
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
      </TooltipProvider>
    </div>
  );
}
