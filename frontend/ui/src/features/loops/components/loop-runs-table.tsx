"use client";

import Link from "next/link";
import { FileText } from "lucide-react";
import { TR } from "@/components/ui/table";
import { cn, formatCost, formatDate, formatDuration } from "@/lib/utils";
import {
  DETECTOR_TD,
  DETECTOR_TH,
  EmptyIdCell,
  IdCell,
  SummaryText,
} from "@/features/detectors/components/detector-table-cells";
import {
  readFirstLookReport,
  reportDisplayText,
  LOOP_RUN_TRIGGER_POLICY,
  type LoopRunDto,
} from "@traceroot/core/loops/pure";
import { runOutcomeLabel, runStatusShort } from "../loop-display";

/** Outcomes a person has to act on: the only ones not in the muted colour. */
const FAILED = new Set(["failed", "timed_out"]);

const EMPTY = "—";

/**
 * How long the run worked, or null when it did none: never started or never
 * finished, skipped, failed before its agent started (no session), or ended
 * the instant it began.
 */
function durationMs(run: LoopRunDto): number | null {
  if (!run.startedAt || !run.finishedAt || run.status.startsWith("skipped")) return null;
  if (run.status === "failed" && !run.sessionId) return null;
  const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  return ms >= 1 ? ms : null;
}

interface LoopRunsTableProps {
  runs: LoopRunDto[];
  search?: string;
  onViewReport?: (link: HTMLAnchorElement) => void;
  /** Opens the run's transcript. */
  onOpenTranscript: (run: LoopRunDto) => void;
  /** The run a link pointed at (`?run=`), marked when it is in this list. */
  highlightRunId?: string | null;
}

/** A Loop's runs, newest first, one line each, laid out like a detector's runs. */
export function LoopRunsTable({
  runs,
  onOpenTranscript,
  highlightRunId,
  search,
  onViewReport,
}: LoopRunsTableProps) {
  const rows = runs.map((run) => {
    const blocks = run.trigger === "first_look" ? readFirstLookReport(run) : null;
    const hasReport = !!blocks?.length && (run.status === "quiet" || run.status === "succeeded");
    const summary = blocks ? blocks.map(reportDisplayText).join("\n") : run.summary;
    return { run, hasReport, summary };
  });
  const showReports = rows.some((row) => row.hasReport);
  return (
    <table className="data-table w-full">
      <thead className="sticky top-0 bg-background">
        <tr className="border-b border-border">
          <th className={cn(DETECTOR_TH, "w-[160px]", showReports && "max-sm:hidden")}>
            Timestamp
          </th>
          <th className={cn(DETECTOR_TH, "w-[110px]", showReports && "max-sm:w-auto")}>
            Run{showReports && <span className="sm:hidden"> / Report</span>}
          </th>
          <th className={cn(DETECTOR_TH, "w-[9rem]")}>Session ID</th>
          <th className={cn(DETECTOR_TH, "w-[80px] text-right")}>Duration</th>
          <th className={cn(DETECTOR_TH, "w-[80px] text-right")}>Cost</th>
          <th className={DETECTOR_TH}>Summary</th>
          <th className={cn(DETECTOR_TH, "w-[90px] border-r-0")}>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ run, hasReport, summary }) => {
          const ms = durationMs(run);
          const url = new URLSearchParams(search);
          url.delete("run");
          url.set("report", run.id);
          const entry = hasReport && (
            <Link
              scroll={false}
              href={"?" + url}
              onClick={(e) => onViewReport?.(e.currentTarget)}
              className="inline-flex h-7 shrink-0 items-center gap-1 font-medium text-brand hover:underline focus-visible:ring-1 focus-visible:ring-ring max-lg:h-9"
            >
              <FileText className="h-3.5 w-3.5" />
              View report
            </Link>
          );
          const outcome = runOutcomeLabel(run.status, run.findingKeys.length);
          const linked = run.id === highlightRunId;
          return (
            <TR
              key={run.id}
              selected={linked}
              // TR hovers only interactive rows; keep the hover on these.
              className={cn(!linked && "hover:bg-muted")}
              aria-current={linked ? "true" : undefined}
            >
              <td
                className={cn(
                  DETECTOR_TD,
                  "whitespace-nowrap text-muted-foreground",
                  showReports && "max-sm:hidden",
                )}
              >
                {formatDate(run.startedAt ?? run.createTime)}
              </td>
              <td
                className={cn(
                  DETECTOR_TD,
                  "text-muted-foreground",
                  !showReports && "max-w-[110px] truncate",
                )}
              >
                <span className="tabular-nums">#{run.seq}</span>
                {` · ${LOOP_RUN_TRIGGER_POLICY[run.trigger].label}`}
                {showReports && (
                  <>
                    <span className="ml-4 lg:hidden">{entry}</span>
                    <span className="block pb-2 text-xs sm:hidden">
                      {formatDate(run.startedAt ?? run.createTime)} · {runStatusShort(run.status)}
                    </span>
                  </>
                )}
              </td>
              {run.sessionId ? (
                <IdCell
                  id={run.sessionId}
                  title={`${run.sessionId} — open the transcript of run #${run.seq}`}
                  onOpen={() => onOpenTranscript(run)}
                />
              ) : (
                <EmptyIdCell />
              )}
              <td className={cn(DETECTOR_TD, "text-right tabular-nums text-muted-foreground")}>
                {ms === null ? EMPTY : formatDuration(ms)}
              </td>
              <td className={cn(DETECTOR_TD, "text-right tabular-nums text-muted-foreground")}>
                {run.costUsd ? formatCost(run.costUsd) : EMPTY}
              </td>
              <td
                className={cn(
                  DETECTOR_TD,
                  "text-foreground",
                  showReports ? "max-w-[220px]" : "max-w-[400px]",
                )}
              >
                <div className="flex items-center gap-3">
                  {entry && <span className="hidden lg:flex">{entry}</span>}
                  <SummaryText summary={run.error ?? summary ?? ""} />
                </div>
              </td>
              <td
                className={cn(
                  DETECTOR_TD,
                  "border-r-0",
                  FAILED.has(run.status) ? "text-destructive" : "text-muted-foreground",
                )}
                title={outcome}
              >
                {runStatusShort(run.status)}
              </td>
            </TR>
          );
        })}
      </tbody>
    </table>
  );
}
