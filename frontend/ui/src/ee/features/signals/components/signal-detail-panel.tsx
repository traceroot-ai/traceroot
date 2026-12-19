"use client";

import { useEffect, type ReactNode } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, ArrowUpRight, Expand, Shrink, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { LoadingState } from "@/components/ui/loading-state";
import { MarkdownView } from "@/components/ui/markdown-view";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { TR } from "@/components/ui/table";
import { useLayout } from "@/components/layout/layout-context";
import { AiAssistantPanel } from "@/features/ai-assistant/components/ai-assistant-panel";
import { QueryWidgetRenderer } from "@/features/dashboards/components/renderers";
import { cn, formatCost, formatDate, formatDuration, formatRelativeTime } from "@/lib/utils";
import { LOOP_LIMITS } from "@traceroot/core/loops/pure";
import {
  rcaInProgress,
  useSignal,
  useSignalTraces,
  type SignalDetail,
  type SignalTimeRange,
  type SignalVersion,
} from "../hooks";
import { SignalSourceSummary, hitNoun } from "./signal-source";
import { RunRca } from "./run-rca";
import { SignalStatusControl } from "./signal-status-control";

/**
 * One block of the panel: a titled box like ExpandableSection's, but always
 * open. `headerAction` sits at the right of the header; a block whose header
 * holds controls drops the shaded bar so they fit.
 */
function Block({
  title,
  headerAction,
  plain = false,
  children,
}: {
  title: string;
  headerAction?: ReactNode;
  plain?: boolean;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="overflow-hidden rounded-[2px] border border-border">
      <div
        className={cn(
          "flex items-center justify-between gap-2",
          plain ? "px-4 pt-3" : "border-b border-border px-4 py-2",
        )}
      >
        <h3 className="text-[13px] font-medium text-foreground">{title}</h3>
        {headerAction}
      </div>
      {children}
    </section>
  );
}

interface SignalDetailPanelProps {
  projectId: string;
  signalId: string;
  onClose: () => void;
  onNavigate: (direction: "up" | "down") => void;
  canNavigateUp: boolean;
  canNavigateDown: boolean;
  /** Navigate to the signal's Tracing list with this trace's detail open. */
  onOpenTrace: (traceId: string) => void;
  /** The list's time window; it sets the chart and the traces shown, not the signal. */
  range: SignalTimeRange;
  /** The list's time picker, shown again over the chart. */
  rangePicker: ReactNode;
  /** The Tracing list narrowed to this signal's traces in the window. */
  tracesHref: string;
  /** The same list narrowed further to one code version's traces; omitted, versions do not link. */
  versionTracesHref?: (gitRef: string) => string;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
}

/**
 * The signal opened from the Signals list: what it covers, its root cause
 * analysis, how often it happened per day, and its latest traces.
 */
/** What happened to the analysis of a reopening, in the sentence after "before the signal reopened". */
function reopeningState(state: string | null, available: boolean): string {
  // Without the key no analysis runs at all; the run control says so.
  if (!available) return "";
  if (state === null) {
    return "No new analysis ran, because the last one was less than 24 hours earlier or root cause analysis is Manual.";
  }
  if (state === "failed") return "The new analysis failed.";
  if (rcaInProgress(state)) return "A new analysis is running.";
  return "";
}

export function SignalDetailPanel({
  projectId,
  signalId,
  onClose,
  onNavigate,
  canNavigateUp,
  canNavigateDown,
  onOpenTrace,
  range,
  rangePicker,
  tracesHref,
  versionTracesHref,
  fullscreen,
  onToggleFullscreen,
}: SignalDetailPanelProps) {
  const { aiPanelOpen, setAiPanelOpen, setAiContext, setAiInitialSessionId, registerAiHost } =
    useLayout();
  const { data, isPending, isPlaceholderData, error } = useSignal(projectId, signalId, range);

  // Claim the AI slot for this panel, as the session panel does. On unmount,
  // also clear the AI state: otherwise aiPanelOpen stays true after this host
  // releases the slot, and the assistant reappears as the global rail panel.
  useEffect(() => {
    const release = registerAiHost();
    return () => {
      release();
      setAiPanelOpen(false);
      setAiContext(null);
      setAiInitialSessionId(undefined);
    };
  }, [registerAiHost, setAiPanelOpen, setAiContext, setAiInitialSessionId]);

  // Escape closes the panel unless a nested overlay takes the key.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const detail = data && !data.merged ? data : null;
  const rca = detail?.signal.canonicalRca ?? null;

  const openAgent = (sessionId?: string) => {
    setAiContext(rca?.traceId ? { traceId: rca.traceId } : null);
    setAiInitialSessionId(sessionId);
    setAiPanelOpen(true);
  };

  return (
    <div className="flex h-full flex-col bg-background">
      {/* A container, so the header fits the panel's own width: the body never
          shows the title, so a narrow panel drops the label and the id first
          and shortens the title; the copy button and actions always stay in view. */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4 @container">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          <DOMAIN_ICONS.signal className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="hidden shrink-0 text-[13px] font-medium @[420px]:inline">Signal</span>
          {detail && (
            <h2
              className="min-w-0 truncate text-[13px] text-muted-foreground"
              title={detail.signal.title}
            >
              {detail.signal.title}
            </h2>
          )}
          <span
            className="hidden min-w-0 max-w-[16rem] truncate text-[12px] text-muted-foreground @[640px]:inline"
            title={signalId}
          >
            {signalId}
          </span>
          <CopyButton
            value={signalId}
            className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
            title="Copy signal ID"
          />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onNavigate("up")}
            disabled={!canNavigateUp}
            className="h-7 w-7 p-0"
            title="Previous signal"
          >
            <ArrowUp className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onNavigate("down")}
            disabled={!canNavigateDown}
            className="h-7 w-7 p-0"
            title="Next signal"
          >
            <ArrowDown className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onToggleFullscreen}
            className="h-7 w-7 p-0"
            title={fullscreen ? "Restore default size" : "Expand to full screen"}
          >
            {fullscreen ? <Shrink className="h-4 w-4" /> : <Expand className="h-4 w-4" />}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => (aiPanelOpen ? setAiPanelOpen(false) : openAgent())}
            className="ml-2 h-7 w-7 p-0"
            title="AI Assistant"
          >
            <DOMAIN_ICONS.assistant className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="h-7 w-7 p-0"
            title="Close signal"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <ResizablePanelGroup orientation="horizontal" className="h-full min-w-0">
          <ResizablePanel id="signal-detail-main" minSize="320px" className="min-w-0">
            <div className="h-full space-y-3 overflow-auto p-4">
              {isPending ? (
                <div className="flex h-64 items-center justify-center">
                  <LoadingState label="Loading signal..." />
                </div>
              ) : error || !data ? (
                <p className="p-4 text-[13px] text-destructive">Error loading signal</p>
              ) : data.merged ? (
                <p className="p-4 text-[13px] text-muted-foreground">
                  This signal was merged into{" "}
                  <span className="text-[12px]">{data.mergedIntoId}</span>.
                </p>
              ) : (
                <SignalBlocks
                  refreshing={isPlaceholderData}
                  projectId={projectId}
                  detail={data}
                  rangePicker={rangePicker}
                  tracesHref={tracesHref}
                  versionTracesHref={versionTracesHref}
                  onOpenAgent={openAgent}
                  onOpenTrace={onOpenTrace}
                />
              )}
            </div>
          </ResizablePanel>

          {aiPanelOpen && (
            <>
              <ResizableHandle />
              <ResizablePanel
                id="signal-ai-chat"
                defaultSize="33%"
                minSize="280px"
                maxSize="50%"
                className="min-w-0 bg-background"
              >
                <AiAssistantPanel
                  projectId={projectId}
                  compact
                  onClose={() => {
                    setAiPanelOpen(false);
                    setAiContext(null);
                    // The assistant clears its transcript on close. Drop the preload
                    // too so reopening the same RCA session loads its messages again.
                    setAiInitialSessionId(undefined);
                  }}
                />
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
      </div>
    </div>
  );
}

function SignalBlocks({
  refreshing = false,
  projectId,
  detail,
  rangePicker,
  tracesHref,
  versionTracesHref,
  onOpenAgent,
  onOpenTrace,
}: {
  /** The window changed and the previous answer shows until the new one arrives. */
  refreshing?: boolean;
  projectId: string;
  detail: SignalDetail;
  rangePicker: ReactNode;
  tracesHref: string;
  versionTracesHref?: (gitRef: string) => string;
  onOpenAgent: (sessionId?: string) => void;
  onOpenTrace: (traceId: string) => void;
}) {
  const { signal, hits, hitSeries, window } = detail;
  // An older route answers without versions or a reopen; read those as none.
  const versions = detail.versions ?? [];
  // The automatic reopen that started the current opening, if that is how it opened.
  const reopen =
    signal.status === "open" && detail.statusEvents?.[0]?.reason === "new_hit"
      ? (detail.lastReopen ?? null)
      : null;
  const rca = signal.canonicalRca;
  // The analysis shown is of an earlier opening: the signal reopened since it ran.
  // One carried over from a merged signal (a negative sequence) is not.
  const earlier =
    rca?.result && rca.reopenSeq >= 0 && rca.reopenSeq < signal.reopenSeq ? rca : null;
  const earlierAt = earlier
    ? signal.rcaHistory.find((h) => h.reopenSeq === earlier.reopenSeq)?.createTime
    : undefined;
  // The analysis shown came with a merged signal, and hides that this signal's
  // own analysis failed or is running.
  const ownState = signal.rca.currentState;
  const mergedIn =
    !!rca?.result && rca.reopenSeq < 0 && (ownState === "failed" || rcaInProgress(ownState));
  const affected = hitSeries.reduce((sum, b) => sum + b.hits, 0);
  const noun = hitNoun(signal.source);
  // The traces the signal's detector checked in the window; null when that count is
  // unavailable, and always for a Loop's signal, whose detector checks no traces.
  const total = hitSeries.some((b) => b.unaffected === null)
    ? null
    : hitSeries.reduce((sum, b) => sum + b.hits + (b.unaffected ?? 0), 0);

  return (
    <>
      <Block title="Status">
        <div className="px-3 py-2.5">
          <SignalStatusControl
            projectId={projectId}
            signalId={signal.id}
            title={signal.title}
            status={signal.status}
          />
          {reopen && <ReopenedBy reopen={reopen} versionTracesHref={versionTracesHref} />}
        </div>
      </Block>

      <Block title="Summary">
        <p className="px-3 py-2.5 text-[13px] text-foreground">{signal.criteriaCovers}</p>
        <SignalSourceSummary projectId={projectId} source={signal.source} signalId={signal.id} />
        {signal.criteriaValidated === false && (
          // A diagnostic only: the signal was created anyway.
          <p className="px-3 pb-2.5 text-[12px] text-muted-foreground">
            These criteria did not pass the check when the signal was created: they may not match
            its first hit, or may also match another signal&apos;s hits.
          </p>
        )}
      </Block>

      <Block
        title="Root Cause Analysis"
        headerAction={
          rca?.sessionId ? (
            <button
              type="button"
              onClick={() => onOpenAgent(rca.sessionId ?? undefined)}
              className="flex items-center gap-0.5 text-[12px] font-medium text-foreground hover:underline"
            >
              Open in agent <ArrowUpRight className="h-3 w-3" />
            </button>
          ) : undefined
        }
      >
        <div className="px-4 py-3">
          {rca?.result ? (
            <div className="space-y-3">
              {(earlier || mergedIn) && (
                <div className="space-y-2">
                  <p className="text-[12px] text-muted-foreground">
                    {earlier ? (
                      <>
                        This analysis is from{" "}
                        {earlierAt ? (
                          <span title={formatDate(earlierAt)}>{formatRelativeTime(earlierAt)}</span>
                        ) : (
                          "earlier"
                        )}
                        , before the signal reopened. {reopeningState(ownState, detail.grouping)}
                      </>
                    ) : (
                      <>
                        This analysis is from a signal merged into this one. This signal&apos;s own
                        analysis {ownState === "failed" ? "failed" : "is running"}.
                      </>
                    )}
                  </p>
                  <RunRca
                    projectId={projectId}
                    signalId={signal.id}
                    state={ownState}
                    available={detail.grouping}
                    showState={false}
                  />
                </div>
              )}
              <MarkdownView
                content={rca.result}
                className="text-[13px] leading-6 [&_code]:text-[12px] [&_h1]:text-[15px] [&_h2]:text-[14px] [&_h3]:text-[13px] [&_ol]:mb-3 [&_p]:mb-3 [&_ul]:mb-3"
              />
            </div>
          ) : (
            <RunRca
              projectId={projectId}
              signalId={signal.id}
              state={signal.rca.currentState}
              available={detail.grouping}
            />
          )}
        </div>
      </Block>

      <Block
        title={noun === "example" ? "Examples over time" : "Count over time"}
        plain
        headerAction={rangePicker}
      >
        <div
          className={cn("px-3 pb-2.5 pt-1 transition-opacity", refreshing && "opacity-50")}
          aria-busy={refreshing}
        >
          <p className="pb-2 text-[13px] text-muted-foreground">
            <HitCount noun={noun} affected={affected} total={total} />
          </p>
          <div className="h-72">
            <QueryWidgetRenderer
              display="area"
              agg="count"
              seriesLabel="Traces"
              result={{
                columns: ["bucket", "series", "value"],
                // b.bucket is also the x-axis key: for an hour bucket it now ends in
                // the local hour's UTC offset (e.g. "...T01:00-04:00"), so the two real
                // hours of a DST fall-back night plot as separate points instead of
                // one merged bar. QueryWidgetRenderer's hour tick format slices the
                // string to "MM-DDTHH:00" (unaffected, the offset comes after) and its
                // tooltip prints the offset verbatim, which still reads fine.
                // Affected first, so it draws at the bottom of the stack.
                rows: hitSeries.flatMap((b) =>
                  total === null
                    ? [[b.bucket, noun === "example" ? "Examples" : "Affected", b.hits]]
                    : [
                        [b.bucket, "Affected", b.hits],
                        [b.bucket, "Unaffected", b.unaffected ?? 0],
                      ],
                ),
                meta: { granularity: window.granularity },
              }}
            />
          </div>
        </div>
      </Block>

      <Versions
        versions={versions}
        reopenedBy={reopen?.gitRef ?? null}
        versionTracesHref={versionTracesHref}
      />

      <AffectedTraces
        title={noun === "example" ? "Example traces" : "Affected traces"}
        projectId={projectId}
        hits={hits}
        refreshing={refreshing}
        viewAllHref={tracesHref}
        onOpenTrace={onOpenTrace}
      />
    </>
  );
}

/** The window's hit count: a share of the traces the detector checked when that is known. */
function HitCount({
  noun,
  affected,
  total,
}: {
  noun: "affected" | "example";
  affected: number;
  total: number | null;
}) {
  if (noun === "example") {
    // A Loop's hits are the example traces its runs cited, not every trace that had
    // the problem, so they are never shown as a share of the traces in the window.
    return (
      <>
        <span
          className="font-medium text-foreground"
          title={`A loop cites up to ${LOOP_LIMITS.tracesPerFinding} example traces per finding.`}
        >
          {affected}
        </span>{" "}
        example {affected === 1 ? "trace" : "traces"}
      </>
    );
  }
  if (total === null) {
    return (
      <>
        <span className="font-medium text-foreground">{affected}</span>{" "}
        {affected === 1 ? "trace" : "traces"} affected
      </>
    );
  }
  return (
    <>
      <span className="font-medium text-foreground">
        {total > 0 ? Math.round((affected / total) * 100) : 0}%
      </span>{" "}
      {affected} of {total} traces affected
    </>
  );
}

/** Rows shown before "View all". */
const TRACES_SHOWN = 10;

/**
 * The signal's hits per code version over its life, the most recently hit first:
 * which deploy introduced the problem, and whether the latest one still has it.
 * Shown only when some trace reported a git ref.
 */
function Versions({
  versions,
  reopenedBy,
  versionTracesHref,
}: {
  versions: SignalVersion[];
  /** The version whose hit reopened the signal, while it is open from that reopen. */
  reopenedBy: string | null;
  versionTracesHref?: (gitRef: string) => string;
}) {
  const versioned = versions.filter((v): v is SignalVersion & { gitRef: string } => !!v.gitRef);
  if (versioned.length === 0) return null;
  const unversioned = versions.find((v) => v.gitRef === null);
  return (
    <Block title="Versions" plain>
      <table className="mt-1 w-full">
        <thead>
          <tr className="border-b border-border">
            <th className={TH}>Version</th>
            <th className={cn(TH, "text-right")}>Hits</th>
            <th className={TH}>First seen</th>
            <th className={TH}>Last seen</th>
          </tr>
        </thead>
        <tbody>
          {versioned.map((v, i) => (
            <TR key={v.gitRef}>
              <td className={TD}>
                <span className="flex flex-wrap items-center gap-1.5">
                  {versionTracesHref ? (
                    <Link
                      href={versionTracesHref(v.gitRef)}
                      title={`${v.gitRef}: open its traces`}
                      className="font-mono text-foreground hover:underline"
                    >
                      {shortRef(v.gitRef)}
                    </Link>
                  ) : (
                    <span title={v.gitRef} className="font-mono text-foreground">
                      {shortRef(v.gitRef)}
                    </span>
                  )}
                  {i === 0 && <VersionTag>latest hit</VersionTag>}
                  {v.gitRef === reopenedBy && <VersionTag>reopened the signal</VersionTag>}
                </span>
              </td>
              <td className={cn(TD, "text-right tabular-nums text-foreground")}>
                {v.hits.toLocaleString()}
              </td>
              <td className={cn(TD, "whitespace-nowrap tabular-nums text-muted-foreground")}>
                {v.firstSeenAt ? formatRelativeTime(v.firstSeenAt) : "-"}
              </td>
              <td className={cn(TD, "whitespace-nowrap tabular-nums text-muted-foreground")}>
                {v.lastSeenAt ? formatRelativeTime(v.lastSeenAt) : "-"}
              </td>
            </TR>
          ))}
        </tbody>
      </table>
      {unversioned && (
        <p className="px-3 py-2 text-[12px] text-muted-foreground">
          {unversioned.hits.toLocaleString()} {unversioned.hits === 1 ? "hit" : "hits"} came from
          traces that reported no git ref.
        </p>
      )}
    </Block>
  );
}

/** A commit SHA shows as its first 7 characters, as git does; a tag shows as is. */
function shortRef(ref: string): string {
  return /^[0-9a-f]{40,64}$/i.test(ref) ? ref.slice(0, 7) : ref;
}

/**
 * Which build brought the signal back: the version of the hit behind its latest
 * reopen, linked to that version's traces. Later hits never change it.
 */
function ReopenedBy({
  reopen,
  versionTracesHref,
}: {
  reopen: { gitRef: string | null; reopenedAt: string };
  versionTracesHref?: (gitRef: string) => string;
}) {
  const when = formatRelativeTime(reopen.reopenedAt);
  const ref = reopen.gitRef;
  return (
    <p className="mt-2 text-[12px] text-muted-foreground">
      {ref ? (
        <>
          Reopened {when} by a finding from{" "}
          {versionTracesHref ? (
            <Link
              href={versionTracesHref(ref)}
              title={`${ref}: open its traces`}
              className="font-mono text-foreground hover:underline"
            >
              {shortRef(ref)}
            </Link>
          ) : (
            <span title={ref} className="font-mono text-foreground">
              {shortRef(ref)}
            </span>
          )}
          .
        </>
      ) : (
        <>Reopened {when} by a new finding; its trace reported no git ref.</>
      )}
    </p>
  );
}

function VersionTag({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-[2px] border border-border px-1 py-px text-[11px] text-muted-foreground">
      {children}
    </span>
  );
}

const TH = "px-3 py-1.5 text-left text-[12px] font-medium text-muted-foreground";
const TD = "px-3 py-1.5 text-[12px]";

/**
 * The signal's latest traces in the window, as the traces list shows them; a row
 * opens the Tracing list narrowed to the signal with that trace's detail open;
 * "View all" opens the same list. While
 * a new window loads, the previous window's rows stay up, faded like the chart.
 */
function AffectedTraces({
  title,
  projectId,
  hits,
  refreshing = false,
  viewAllHref,
  onOpenTrace,
}: {
  /** "Example traces" for a Loop's signal, whose hits are the traces its runs cited. */
  title: string;
  projectId: string;
  hits: SignalDetail["hits"];
  refreshing?: boolean;
  viewAllHref: string;
  onOpenTrace: (traceId: string) => void;
}) {
  const traceIds = [...new Set(hits.map((h) => h.traceId))].slice(0, TRACES_SHOWN);
  const { data: traces, isPending } = useSignalTraces(projectId, traceIds);
  const traceStartTimes = new Map(hits.map((h) => [h.traceId, h.traceStartTime]));

  return (
    <Block
      title={title}
      plain
      headerAction={
        <Link
          href={viewAllHref}
          className="text-[12px] font-medium text-foreground hover:underline"
        >
          View all
        </Link>
      }
    >
      <div className={cn("transition-opacity", refreshing && "opacity-50")} aria-busy={refreshing}>
        {traceIds.length === 0 ? (
          <p className="px-3 py-2.5 text-[12px] text-muted-foreground">
            No traces in this time range.
          </p>
        ) : (
          <table className="w-full">
            <thead>
              <tr className="border-b border-border">
                <th className={TH}>Timestamp</th>
                <th className={TH}>Name</th>
                <th className={TH}>Errors</th>
                <th className={TH}>Cost</th>
                <th className={TH}>Latency</th>
              </tr>
            </thead>
            <tbody>
              {traceIds.map((traceId) => {
                const t = traces?.get(traceId);
                const pending = isPending ? "…" : "-";
                return (
                  <TR key={traceId} interactive onClick={() => onOpenTrace(traceId)}>
                    <td className={cn(TD, "whitespace-nowrap tabular-nums text-muted-foreground")}>
                      {formatDate(t?.trace_start_time ?? traceStartTimes.get(traceId))}
                    </td>
                    <td className={cn(TD, "text-foreground")}>
                      {t?.name || (
                        <span className="text-[12px] text-muted-foreground">{traceId}</span>
                      )}
                    </td>
                    <td className={TD}>
                      {!t ? (
                        <span className="text-muted-foreground">{pending}</span>
                      ) : t.error_count > 0 ? (
                        <span className="inline-flex min-w-5 justify-center rounded bg-danger-soft px-1.5 py-0.5 text-[12px] font-medium text-danger">
                          {t.error_count}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )}
                    </td>
                    <td className={cn(TD, "text-muted-foreground")}>
                      {t?.total_cost != null ? formatCost(t.total_cost) : pending}
                    </td>
                    <td className={cn(TD, "text-muted-foreground")}>
                      {t ? formatDuration(t.duration_ms) : pending}
                    </td>
                  </TR>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Block>
  );
}
