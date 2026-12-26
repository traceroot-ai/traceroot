"use client";

import * as React from "react";
import { RetentionGateBanner } from "@/components/RetentionGateBanner";
import { useLayout } from "@/components/layout/layout-context";
import { CopyButton } from "@/components/ui/copy-button";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import { TraceViewerPanel, type TraceDiffBaseline } from "@/features/traces/components";
import { useTraceStream } from "@/features/traces/hooks";
import { isRetentionError } from "@/lib/api/retention";
import { normalizeForDiff } from "@/lib/eval/line-diff";
import { cn } from "@/lib/utils";
import { ReconstructedTraceTag } from "../../components/reconstructed-trace-tag";
import { TryTraceAgain } from "../../components/try-trace-again";
import { cutAtLimit, missingResultText } from "../coverage";
import type { CaseRow, CompareModel } from "../model";
import { CaseDetail } from "./case-detail";
import { useCaseTrace, type CaseTrace } from "./case-traces";
import type { OutputMode } from "./output-modes";
import { PairPicker } from "./pair-picker";
import { PairMeasures, type UsageSide } from "./pair-usage";
import { SaveToDatasetDrawer, SaveToDatasetMenu, type DatasetSave } from "./save-to-dataset";
import type { CaseInspectorState } from "./use-case-inspector";

export interface CaseInspectorProps {
  projectId: string;
  /** The comparison: its runs (either side of the pair is one of them) and scorers. */
  model: CompareModel;
  /** The case shown. */
  row: CaseRow;
  /** The table's rows in their current order, for previous/next. */
  rows: readonly CaseRow[];
  /** The two runs compared, `[baseline, candidate]`. */
  pair: readonly [string, string];
  tagOf: (runId: string) => string;
  dotFor: (runId: string) => string;
  /** Show another case (previous/next), keeping the pair. */
  onMove: (row: CaseRow) => void;
  /** Compare the case on other runs, or the same two swapped; the table is unaffected. */
  onChangePair: (pair: [string, string]) => void;
  onClose: () => void;
  /** Put focus back on the case's row once the panel has closed. */
  returnFocus: (row: CaseRow) => void;
}

/** A trace the result names that has neither loaded nor failed to load yet. */
const traceLoading = (
  traceId: string | null | undefined,
  trace: { data?: unknown; isError: boolean },
) => !!traceId && !trace.data && !trace.isError;

/** "#2 has no result for this case", or none loaded for a run the result limit cut off. */
const noResultFor = (tag: string, cut: boolean) =>
  `${tag} has no result${cut ? " loaded" : ""} for this case`;

/** The baseline's trace for the panel's diff mode, or why there is none to compare with. */
function diffTraceOf(
  side: CaseTrace,
  tag: string,
  cut: boolean,
): Pick<TraceDiffBaseline, "trace" | "reconstructed" | "unavailable"> {
  switch (side.kind) {
    case "no_result":
      return { trace: null, unavailable: noResultFor(tag, cut) };
    case "missing":
      return { trace: null, unavailable: `${tag}'s trace has expired or isn't ingested yet` };
    case "reconstructed":
      return { trace: side.trace, reconstructed: true };
    case "reported":
      if (side.trace) return { trace: side.trace };
      if (!side.error) return { trace: null, unavailable: `Loading ${tag}'s trace…` };
      return {
        trace: null,
        unavailable: isRetentionError(side.error)
          ? `${tag}'s trace is outside your retention window`
          : `Couldn't load ${tag}'s trace`,
      };
  }
}

/**
 * One case of the comparison in the trace panel: the candidate's trace, in diff mode
 * against the baseline's. The root holds the case: both outputs compared, the expected
 * output, the scores and each run's usage, with Save to dataset for the candidate's result.
 * The table stays usable behind it; clicking another row shows that case here instead.
 */
export function CaseInspector({
  projectId,
  model,
  row,
  rows,
  pair,
  tagOf,
  dotFor,
  onMove,
  onChangePair,
  onClose,
  returnFocus,
}: CaseInspectorProps) {
  const [fullscreen, setFullscreen] = React.useState(false);
  // What the root compares the candidate's output with, kept from case to case.
  const [outputMode, setOutputMode] = React.useState<OutputMode>("vs_baseline");
  // A save opened from the root stays open while the panel moves on.
  const [save, setSave] = React.useState<DatasetSave | null>(null);
  const saveTrigger = React.useRef<HTMLButtonElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);

  // Claim the assistant's slot while open, as the trace viewer does, so the page's assistant
  // rail and its resize handle step aside instead of painting over this panel.
  const { registerAiHost } = useLayout();
  React.useEffect(() => registerAiHost(), [registerAiHost]);

  const index = rows.indexOf(row);
  const previous = index > 0 ? rows[index - 1] : null;
  const next = index >= 0 && index < rows.length - 1 ? rows[index + 1] : null;

  const [baselineId, candidateId] = pair;
  const bundleOf = (runId: string) => model.runs.find((b) => b.run.id === runId)!;
  const baselineBundle = bundleOf(baselineId);
  const candidateBundle = bundleOf(candidateId);
  const baselineRun = baselineBundle.run;
  const candidateRun = candidateBundle.run;
  const baselineResult = row.byRun.get(baselineId);
  const candidateResult = row.byRun.get(candidateId);
  // The case as the baseline's dataset names it, else as the run that has it does.
  const shown = baselineResult ?? candidateResult ?? [...row.byRun.values()][0];
  const caseId = shown?.testCaseId ?? "";
  const input = shown?.input;
  const preview = React.useMemo(
    () => (input ? normalizeForDiff(input).replace(/\s+/g, " ").trim() : ""),
    [input],
  );

  // Only the open case's two traces are fetched.
  const { fetch: baselineFetch, trace: baselineTrace } = useCaseTrace(
    projectId,
    baselineResult,
    baselineRun,
  );
  const { fetch: candidateFetch, trace: candidateTrace } = useCaseTrace(
    projectId,
    candidateResult,
    candidateRun,
  );
  // The panel streams the candidate's trace while it is ingested; stream the baseline's too,
  // so its spans that land after the case opens reach the diff instead of reading as added.
  const baselineLive = baselineTrace.kind === "reported";
  useTraceStream(projectId, baselineLive ? baselineTrace.traceId : "", baselineLive);

  const baselineTag = tagOf(baselineId);
  const candidateTag = tagOf(candidateId);
  const usage: [UsageSide, UsageSide] = [
    {
      heading: `Baseline · ${baselineTag}`,
      dot: dotFor(baselineId),
      result: baselineResult,
      missing: missingResultText(baselineBundle),
      trace: baselineFetch.data,
      traceLoading: traceLoading(baselineResult?.traceId, baselineFetch),
    },
    {
      heading: `Candidate · ${candidateTag}`,
      dot: dotFor(candidateId),
      result: candidateResult,
      missing: missingResultText(candidateBundle),
      trace: candidateFetch.data,
      traceLoading: traceLoading(candidateResult?.traceId, candidateFetch),
    },
  ];

  // The baseline's trace may still arrive, or load the next time; the plan's retention window
  // is final.
  const retryBaseline =
    baselineTrace.kind === "missing" ||
    (baselineTrace.kind === "reported" &&
      !baselineTrace.trace &&
      !!baselineTrace.error &&
      !isRetentionError(baselineTrace.error));

  const caseDetail = (
    <CaseDetail
      model={model}
      row={row}
      pair={pair}
      tagOf={tagOf}
      dotFor={dotFor}
      mode={outputMode}
      onModeChange={setOutputMode}
      usage={usage}
    />
  );

  const caseTags = <PairMeasures baseline={usage[0]} candidate={usage[1]} />;
  // The save acts on the candidate's result, not its trace, so it's offered whenever there
  // is a result: on the trace's root, or beside the case when its trace can't be shown.
  const saveMenu = candidateResult ? (
    <SaveToDatasetMenu
      ref={saveTrigger}
      tag={candidateTag}
      onPick={(action) => setSave({ action, result: candidateResult, run: candidateRun })}
    />
  ) : null;
  // With no trace of the candidate's to show, the panel says why, above the case: the run
  // has no result, or its trace failed to load for a reason other than being missing (a
  // missing trace shows the result rebuilt, as run detail does).
  const traceFailure = candidateTrace.kind === "reported" ? candidateTrace.error : null;
  const caseWithoutTrace = (
    <div className="space-y-3 p-4 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        {caseTags}
        {saveMenu && <div className="ml-auto">{saveMenu}</div>}
      </div>
      {caseDetail}
    </div>
  );
  const notice =
    candidateTrace.kind === "no_result" ? (
      <>
        <p className="px-4 pt-4 text-[12px] text-muted-foreground">
          {`${noResultFor(candidateTag, cutAtLimit(candidateBundle))}.`}
        </p>
        {caseWithoutTrace}
      </>
    ) : traceFailure ? (
      <>
        {/* Its own row, so it doesn't stretch over the case below it. */}
        <div className="flex border-b border-border">
          {isRetentionError(traceFailure) ? (
            <div className="flex-1">
              <RetentionGateBanner projectId={projectId} detail={traceFailure.detail} />
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-[13px] text-destructive">{`Couldn't load ${candidateTag}'s trace`}</p>
              <TryTraceAgain trace={candidateFetch} focusAfter={contentRef} />
            </div>
          )}
        </div>
        {caseWithoutTrace}
      </>
    ) : undefined;
  // A result that reported no trace, or whose trace is missing, shows the result rebuilt, as
  // run detail does. Any other failure of the candidate's trace is the panel's own to show:
  // it fetches the trace again under the same key, then shows its own error.
  const override =
    candidateTrace.kind === "reconstructed" || candidateTrace.kind === "missing"
      ? candidateTrace.trace
      : undefined;
  const traceId =
    candidateTrace.kind === "reported" ? candidateTrace.traceId : (override?.trace_id ?? "");

  const diffBaseline: TraceDiffBaseline = {
    ...diffTraceOf(baselineTrace, baselineTag, cutAtLimit(baselineBundle)),
    root: { tags: caseTags, body: caseDetail },
    sides: {
      baseline: { label: "Baseline", tag: baselineTag, dot: dotFor(baselineId) },
      candidate: { label: "Candidate", tag: candidateTag, dot: dotFor(candidateId) },
    },
  };

  return (
    <Drawer open onOpenChange={(open) => !open && onClose()}>
      <DrawerContent
        ref={contentRef}
        hideClose
        // In place, not portalled: full screen sizes itself with the app shell's
        // --app-header-h and --app-nav-w, which only resolve inside the shell.
        portal={false}
        width={
          fullscreen
            ? "w-[calc(100%-var(--app-nav-w))] max-md:w-full"
            : "w-full md:w-[70vw] md:min-w-[720px]"
        }
        className={cn(
          "max-w-none text-[12px] transition-[width,top] duration-200",
          // Full screen stays clear of the app header and sidebar, like the trace viewer.
          fullscreen && "top-[var(--app-header-h)] border-l-0 shadow-none",
        )}
        // Start on the panel itself, not on the first control in its header: moving to
        // another case shouldn't be one keypress away on open.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          contentRef.current?.focus();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          returnFocus(row);
        }}
      >
        <TraceViewerPanel
          // No key: moving between cases updates the panel in place, its view, diff mode,
          // size and selected span kept, as stepping through results on run detail does.
          projectId={projectId}
          traceId={traceId}
          keepSpanSelection
          traceOverride={override}
          notice={notice}
          embedded
          hideDetectors
          headerItem={{
            title: (
              <>
                {/* As the trace header reads "Trace <id>". */}
                <DrawerTitle className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium">
                  <span className="shrink-0">Case</span>{" "}
                  <span className="truncate text-xs font-normal text-muted-foreground">
                    {caseId}
                  </span>
                </DrawerTitle>
                {caseId && (
                  <CopyButton
                    value={caseId}
                    className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                    title="Copy case id"
                  />
                )}
                {/* Read out when the case changes; a filter behind the panel doesn't move it. */}
                <span key={row.key} role="status" aria-live="polite" className="sr-only">
                  {caseId ? `Case ${caseId}` : "Case"}
                </span>
                <DrawerDescription className="sr-only">{preview || "No input"}</DrawerDescription>
              </>
            ),
            noun: "case",
            onFullscreenChange: setFullscreen,
          }}
          onNavigate={(direction) => {
            const to = direction === "up" ? previous : next;
            if (to) onMove(to);
          }}
          canNavigateUp={!!previous}
          canNavigateDown={!!next}
          onClose={onClose}
          defaultDiffOn
          diffBaseline={diffBaseline}
          diffToolbar={
            <>
              {retryBaseline && (
                <TryTraceAgain
                  trace={baselineFetch}
                  name={`${baselineTag}'s trace`}
                  focusAfter={contentRef}
                />
              )}
              <PairPicker
                runs={model.runs}
                pair={pair}
                tagOf={tagOf}
                dotFor={dotFor}
                onChange={onChangePair}
              />
            </>
          }
          // At the trace's root, the save; on a missing trace, a way to check for it again,
          // as on run detail.
          spanHeaderAction={(selection) => {
            const retry =
              candidateTrace.kind === "missing" ? (
                <TryTraceAgain trace={candidateFetch} focusAfter={contentRef} />
              ) : null;
            const save = selection.type === "trace" ? saveMenu : null;
            return retry && save ? (
              <div className="flex flex-wrap items-center gap-2">
                {retry}
                {save}
              </div>
            ) : (
              (retry ?? save)
            );
          }}
          spanExtraTags={() =>
            override ? <ReconstructedTraceTag missing={candidateTrace.kind === "missing"} /> : null
          }
        />
        {save && (
          <SaveToDatasetDrawer
            projectId={projectId}
            save={save}
            onClose={() => setSave(null)}
            trigger={saveTrigger}
            fallback={contentRef}
          />
        )}
      </DrawerContent>
    </Drawer>
  );
}

/** The trace panel's place on the page: the hint the rows point screen readers to, and the
 *  panel itself while a case is open. */
export function InspectorHost({
  inspector,
  tagOf,
  dotFor,
}: {
  inspector: CaseInspectorState;
  tagOf: (runId: string) => string;
  dotFor: (runId: string) => string;
}) {
  const { openRow, pair } = inspector;
  return (
    <>
      <p id={inspector.hintId} className="sr-only">
        Press Enter to open this case.
      </p>
      {openRow && pair && (
        <CaseInspector
          projectId={inspector.projectId}
          model={inspector.model}
          row={openRow}
          rows={inspector.rows}
          pair={pair}
          tagOf={tagOf}
          dotFor={dotFor}
          onMove={inspector.move}
          onChangePair={inspector.setPair}
          onClose={inspector.close}
          returnFocus={inspector.returnFocus}
        />
      )}
    </>
  );
}
