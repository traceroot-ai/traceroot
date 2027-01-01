"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  X,
  ArrowUp,
  ArrowDown,
  ListTree,
  SquareGanttChart,
  Expand,
  Shrink,
  SquareArrowOutUpRight,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn, buildUrlWithFilters, parseAsUTC } from "@/lib/utils";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { LoadingState } from "@/components/ui/loading-state";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { getTrace } from "@/lib/api";
import type { Span, TraceDetail } from "@/types/api";
import { isCustomerTraffic, type TraceSource } from "@/lib/api/traces";
import { ApiError } from "@/lib/api/errors";
import type { TraceSelection } from "../types";
import { SpanTreeView, type SpanTreeViewHandle } from "./SpanTreeView";
import { SpanInfoPanel } from "./SpanInfoPanel";
import { useLayout } from "@/components/layout/layout-context";
import { AiAssistantPanel } from "@/features/ai-assistant/components/ai-assistant-panel";
import { useTraceStream } from "../hooks/use-trace-stream";
import { traceQueryKey } from "../hooks";
import { SpanTimelineView } from "./SpanTimelineView";
import { TREE_LAYOUT } from "../utils";
import { useTraceFindings, useRca } from "@/features/detectors/hooks/use-findings";
import { TraceDetectorsTab } from "./TraceDetectorsTab";
import { isRetentionError, getRetentionDetail } from "@/lib/api/retention";
import { RetentionGateBanner } from "@/components/RetentionGateBanner";
import { traceUnion } from "@/lib/eval/union-tree";
import { DiffToggle, DivergenceChip } from "./TraceDiffControls";
import { findUnionNode } from "../utils/diff";
import { matchingSpan } from "../utils/matching-span";
import type { SpanInfoDiff } from "./SpanDiffDetail";

/** A baseline trace of the same case, for the viewer's diff mode. */
export interface TraceDiffBaseline {
  /** The baseline's trace; null when there is none to compare with. */
  trace: TraceDetail | null;
  /** The baseline trace is a reconstruction (no telemetry was emitted), so its timings and
   *  usage aren't measurements to compare. */
  reconstructed?: boolean;
  /** Why there is no baseline trace, said in place of the divergence. */
  unavailable?: ReactNode;
  /** At the trace root in diff mode: chips and boxes of the host's own in place of the
   *  root's figures and Input, Output and Metadata (the comparison's case). */
  root?: SpanInfoDiff["root"];
  /** How each side is named in a diff. */
  sides?: SpanInfoDiff["sides"];
}

interface TraceViewerPanelProps {
  projectId: string;
  traceId: string;
  onClose: () => void;
  onNavigate: (direction: "up" | "down") => void;
  canNavigateUp: boolean;
  canNavigateDown: boolean;
  dateFilter?: { id: string; isCustom?: boolean };
  customStartDate?: Date | null;
  customEndDate?: Date | null;
  /** When true, auto-opens chat with RCA loaded on mount (detector findings page only) */
  autoOpenRca?: boolean;
  /** When true, the panel mounts already expanded to full width (e.g. opened in a new tab). */
  initialFullscreen?: boolean;
  /**
   * Width of the overlay when not fullscreen; defaults to 70% of the viewport. A
   * narrower value lets the panel the trace was opened from show beneath it.
   */
  overlayWidthClassName?: string;
  /** Span to select once the trace loads — the deep link behind a chat tool step's "Open span". */
  initialSpanId?: string;
  /**
   * Moving to another trace keeps the selected span when that trace has its counterpart
   * (`matchingSpan`), instead of opening on the root: for a host that steps from trace to
   * trace. A deep link (`initialSpanId`) still wins. Unset, every trace opens on its root.
   */
  keepSpanSelection?: boolean;
  /**
   * Rendered inside another surface (the agent-trace sheet, which itself lives
   * inside the assistant panel) rather than as the page's own overlay. Drops
   * the fixed full-height positioning so the host controls the bounds, never
   * claims the app's AI slot (that would hide or duplicate the very panel the
   * sheet is in), and neither mounts a nested assistant nor shows the AI
   * Assistant control that would toggle one.
   */
  embedded?: boolean;
  /**
   * Base path the "open in new tab" button targets, so the trace pops out back
   * into the page it was opened from. Defaults to the project traces page; the
   * detector page passes its own path so the popped-out trace stays in the
   * detector tab.
   */
  newTabPath?: string;
  /**
   * More query parameters the new tab keeps, such as the list's filters and
   * page, so the page it reopens still holds the row this trace came from.
   */
  newTabParams?: Record<string, string>;
  /**
   * When provided, this trace is used directly instead of fetching it, and the
   * live SSE stream + detector-findings lookups are disabled. Lets the
   * offline-eval surface render the genuine viewer from provided data.
   * Unset in production.
   */
  traceOverride?: TraceDetail;
  /**
   * Hide the Detectors tab entirely. The offline-eval surface opens a test case's REAL run
   * trace (so `traceOverride` is unset), but detectors are never part of that view. Unset in
   * production.
   */
  hideDetectors?: boolean;
  /**
   * Optional action bar for the span detail panel, computed per selection —
   * e.g. offline-eval's "Save as test case" / "Review". Return null to hide it
   * (e.g. at trace level). Unset in production.
   */
  spanActions?: (selection: TraceSelection) => ReactNode;
  /**
   * Optional action for the span panel's header title row, computed per
   * selection — e.g. offline-eval's "Save as test case". Unset in production.
   */
  spanHeaderAction?: (selection: TraceSelection) => ReactNode;
  /**
   * Optional extra chips for the span panel's badge row, computed per selection
   * — e.g. offline-eval's "Dataset:" chip. Unset in production.
   */
  spanExtraTags?: (selection: TraceSelection) => ReactNode;
  /** Saved labels for the current trace or span selection. */
  spanLabels?: (selection: TraceSelection) => ReactNode;
  /**
   * Notified whenever the selected span (or the trace root) changes, so an open
   * side panel can follow the tree — e.g. offline-eval's "Save as test case"
   * drawer tracking the clicked span. Unset in production.
   */
  onSelectionChange?: (selection: TraceSelection) => void;
  /**
   * Replaces the main header's "Trace" label + id. The evaluation run page sets it
   * on a result whose trace is missing, so the header names the trace the result
   * reported rather than the reconstruction's own id. Unset, the header shows
   * "Trace" + traceId.
   */
  headerIdentity?: { label: string; value: string };
  /**
   * A badge rendered in the main header, immediately left of the navigation
   * buttons. offline-eval puts the test case's outcome (Passed / Did not pass / Errored) here. Unset in production.
   */
  headerStatus?: ReactNode;
  /**
   * Frames the viewer as one item of a list the host steps through other than traces (the
   * evaluation comparison's cases): `title` stands in for "Trace <id>", previous/next and
   * close are named for the item, and full screen is reported to the host, which sizes an
   * embedded viewer itself. Unset in production.
   */
  headerItem?: {
    title: ReactNode;
    /** What previous/next step through, e.g. "case". */
    noun: string;
    onFullscreenChange?: (fullscreen: boolean) => void;
  };
  /**
   * Diff mode (the evaluation comparison): a baseline trace of the same case to compare
   * this one with. A Diff toggle joins the view tabs; while it is on, how the two traces
   * diverge and `diffToolbar` sit beside it. Unset in production.
   */
  diffBaseline?: TraceDiffBaseline;
  /** Open with diff mode on; the toggle still turns it off. */
  defaultDiffOn?: boolean;
  /** The host's controls beside the Diff toggle while it is on (the comparison's run
   *  pickers and swap). */
  diffToolbar?: ReactNode;
  /**
   * Shown in place of the tree and details, with nothing fetched: the host has no trace to
   * show and says why (the comparison's run with no result for the case, or a trace still
   * being ingested). The header and view bar stay. Unset in production.
   */
  notice?: ReactNode;
  /**
   * Scope the trace fetch: "detector" opens a detector self-trace, "agent"
   * opens an agent (RCA/chat) trace (both excluded from normal reads), "user"
   * excludes internal traces. Omit for no scoping.
   */
  source?: TraceSource;
  /**
   * ISO timestamp of the detector run being viewed. Bounds how long a missing
   * self-trace still reads as "being recorded" — see
   * SELF_TRACE_PENDING_WINDOW_MS. Omit when unknown.
   */
  runTimestamp?: string;
}

/**
 * How long a detector self-trace may legitimately be missing. The SDK batches
 * exports on a 5s delay with a 30s export timeout, so ~35s plus ingest lag is
 * the worst case for a trace that is genuinely still on its way. Past this
 * window a miss means the export failed for good, not that it is pending.
 */
const SELF_TRACE_PENDING_WINDOW_MS = 60_000;

/**
 * Whether a missing self-trace is still plausibly in flight. An unknown run
 * time (absent or unparseable) stays "pending": not knowing when the run
 * started is no evidence that its export failed.
 */
function isSelfTracePending(runTimestamp: string | undefined): boolean {
  if (!runTimestamp) return true;
  // parseAsUTC, not new Date(): the runs endpoint serializes a ClickHouse DateTime64
  // with no timezone marker, and bare Date() would read that as local time — shifting
  // the window by the viewer's offset and accusing a healthy in-flight export of
  // having failed everywhere east of UTC.
  const startedAt = parseAsUTC(runTimestamp).getTime();
  return Number.isNaN(startedAt) || Date.now() - startedAt < SELF_TRACE_PENDING_WINDOW_MS;
}

/**
 * Full-screen slide-in panel for viewing trace details.
 *
 * Resize hierarchy:
 *   top-level: [ Main content | AI Assistant (optional) ]
 *   main:      [ Trace Tree | Span Details ]
 *
 * The AI assistant is a top-level sibling of the main content so it stays
 * visible on every view. The trace tree stays mounted on the left across all
 * views; the toggle swaps the right detail panel between span details, the
 * timeline, and the detectors table. AI state lives in AiChatProvider above
 * this component, so chat survives trace switching.
 */
export function TraceViewerPanel({
  projectId,
  traceId,
  onClose,
  onNavigate,
  canNavigateUp,
  canNavigateDown,
  dateFilter,
  customStartDate,
  customEndDate,
  autoOpenRca,
  initialFullscreen,
  overlayWidthClassName,
  embedded,
  initialSpanId,
  keepSpanSelection,
  newTabPath,
  newTabParams,
  traceOverride,
  hideDetectors,
  spanActions,
  spanHeaderAction,
  spanExtraTags,
  spanLabels,
  onSelectionChange,
  headerIdentity,
  headerStatus,
  headerItem,
  diffBaseline,
  defaultDiffOn,
  diffToolbar,
  notice,
  source,
  runTimestamp,
}: TraceViewerPanelProps) {
  const [selection, setSelection] = useState<TraceSelection>({ type: "trace" });
  // Emit selection changes to the parent (kept in a ref so an inline callback
  // doesn't retrigger the effect — it fires only when `selection` actually changes).
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  useEffect(() => {
    onSelectionChangeRef.current?.(selection);
  }, [selection]);
  const [viewMode, setViewMode] = useState<"tree" | "timeline" | "detectors">("tree");
  // Fullscreen widens the slide-in overlay from ~70% to the full viewport.
  // Seeded from initialFullscreen so a trace opened in a new tab lands expanded.
  // Local + resets when the panel unmounts (i.e. on close/reopen); it
  // intentionally persists while navigating between traces, since the panel
  // instance stays mounted across ↑/↓ navigation.
  const [isFullscreen, setIsFullscreen] = useState(initialFullscreen ?? false);
  const toggleFullscreen = () => {
    const next = !isFullscreen;
    setIsFullscreen(next);
    headerItem?.onFullscreenChange?.(next);
  };
  // Diff mode is only on offer with a baseline; it then stays as left while the host moves
  // the panel from case to case.
  const [diffOn, setDiffOn] = useState(defaultDiffOn ?? false);
  const diffing = !!diffBaseline && diffOn;
  // With a notice there is no trace to fetch, stream or look findings up for.
  const showsTrace = !notice;
  const { aiPanelOpen, setAiPanelOpen, setAiContext, setAiInitialSessionId, registerAiHost } =
    useLayout();

  // Claim the AI slot for this viewer so AppLayout's project rail steps aside.
  // `registerAiHost()` returns its own cleanup, which we return from the effect
  // so React runs it on unmount and the rail comes back.
  useEffect(() => {
    // Embedded (inside the assistant panel's sheet) the viewer must not claim
    // the slot its own host lives in.
    if (embedded) return;
    return registerAiHost();
  }, [registerAiHost, embedded]);

  // Shared collapse state (SpanTreeView + SpanTimelineView stay in sync)
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());

  // Scroll sync refs
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const isSyncing = useRef(false);
  // Imperative handle so a timeline click can scroll the tree to the span;
  // the tree owns the virtualizer and resolves the row index itself.
  const treeViewRef = useRef<SpanTreeViewHandle>(null);

  const [hoveredSpanId, setHoveredSpanId] = useState<string | null>(null);

  // Detector findings → auto-open the RCA chat when entered from the findings
  // page. The trace-level finding (at most one per trace) carries the RCA
  // session the worker already populated. With an override we render hardcoded
  // data and touch no network: disable the findings lookup (empty id), the
  // trace fetch, and the live SSE stream. The lookup is also skipped for an internal trace opened directly (a detector
  // self-trace, an agent trace): detectors never target those, so the answer
  // is always empty.
  const { data: traceFindingsData } = useTraceFindings(
    projectId,
    traceOverride || !showsTrace || !isCustomerTraffic(source) ? "" : traceId,
  );
  const traceFinding = traceFindingsData?.findings?.[0];
  const { data: rcaData } = useRca(projectId, traceFinding?.finding_id ?? "");
  const rcaSessionId = rcaData?.rca?.sessionId ?? undefined;

  // Detectors never target internal traces (the judge's read asserts
  // source = 'user' server-side), so a detector self-trace or an agent (RCA)
  // trace can never carry findings — the tab would only ever render empty.
  // Also hidden under an eval override, whose synthetic id backs no rows.
  const detectorsHidden = !!traceOverride || !!hideDetectors || !isCustomerTraffic(source);
  // If the tab disappears while active (the detectors page keeps one panel
  // mounted and re-points it from an original trace to a self/agent trace),
  // fall back to the tree view instead of a blank pane.
  useEffect(() => {
    if (detectorsHidden && viewMode === "detectors") setViewMode("tree");
  }, [detectorsHidden, viewMode]);

  // Auto-open chat with RCA session loaded when arriving from /detectors.
  // Waits for rcaSessionId so the chat opens already pointing at the session,
  // avoiding a fresh-chat flash before the id resolves.
  useEffect(() => {
    if (!autoOpenRca || !rcaSessionId) return;
    setAiContext(traceOverride ? null : { traceId });
    setAiInitialSessionId(rcaSessionId);
    setAiPanelOpen(true);
  }, [
    autoOpenRca,
    rcaSessionId,
    traceId,
    traceOverride,
    setAiContext,
    setAiInitialSessionId,
    setAiPanelOpen,
  ]);

  const {
    data: fetchedTrace,
    isLoading: isFetching,
    error,
  } = useQuery({
    queryKey: traceQueryKey(projectId, traceId, source),
    queryFn: () => getTrace(projectId, traceId, "", undefined, source),
    enabled: !traceOverride && showsTrace,
  });
  const trace = traceOverride ?? fetchedTrace;

  const isLoading = traceOverride ? false : isFetching;
  const notFound = error instanceof ApiError && error.status === 404;

  // source must match the query key above, or SSE span merging silently no-ops.
  useTraceStream(projectId, traceId, !traceOverride && showsTrace, source);

  // The two traces as one tree, while diffing and both are in.
  const baselineTrace = diffBaseline?.trace ?? null;
  const union = useMemo(
    () => (diffing && baselineTrace && trace ? traceUnion(baselineTrace, trace) : null),
    [diffing, baselineTrace, trace],
  );
  // Figures are only compared when both traces measured them: an override, like a
  // reconstructed baseline, carries placeholders (see `isEvalShaped`).
  const measured = !traceOverride && !diffBaseline?.reconstructed;
  const treeDiff = useMemo(
    () =>
      union && baselineTrace
        ? { baseline: baselineTrace, nodes: union.nodes, measured }
        : undefined,
    [union, baselineTrace, measured],
  );

  // Reset when the displayed trace or the deep link changes, then apply a
  // *pending* selection, cancelled by a manual pick:
  //   · the deep link, `initialSpanId`: armed on each (trace, span) change and
  //     consumed once the span is in the loaded trace (spans stream in over
  //     SSE, so a miss is not final);
  //   · with `keepSpanSelection` and no deep link, on a move to another trace:
  //     the span selected in the trace before, looked up once the next trace
  //     is in. Its counterpart is selected, or the root stays when there is
  //     none; either way it is looked up only once, so a later batch never
  //     moves the selection.
  // One effect owns these writes, so there is no ordering to get right between them.
  const pendingRef = useRef<{
    key: string;
    traceId: string;
    deepLink: string | null;
    kept: { span: Span; from: Span[] } | null;
    /** The trace last shown under this key. */
    trace?: TraceDetail;
  } | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  useEffect(() => {
    const key = `${traceId}:${initialSpanId ?? ""}`;
    let pending = pendingRef.current;
    if (pending?.key !== key) {
      const last = pending;
      const shown = last?.trace;
      const selected = selectionRef.current;
      // A span of the trace shown, not one only the diff's baseline has.
      const selectedThere =
        selected.type === "span" && shown && selected.span.trace_id === shown.trace_id
          ? { span: selected.span, from: shown.spans ?? [] }
          : null;
      // Or the span still waiting for a trace that never came in (an item with nothing
      // to show), carried on to the next one.
      const kept =
        keepSpanSelection && !initialSpanId && last && last.traceId !== traceId
          ? (last.kept ?? selectedThere)
          : null;
      pending = { key, traceId, deepLink: initialSpanId ?? null, kept };
      pendingRef.current = pending;
      setCollapsedIds(new Set());
      setSelection({ type: "trace" });
    }
    if (!trace) return;
    pending.trace = trace;
    if (pending.kept) {
      const span = matchingSpan(pending.kept.span, pending.kept.from, trace.spans ?? []);
      pending.kept = null;
      if (span) setSelection({ type: "span", span });
      return;
    }
    const deepLink = pending.deepLink;
    if (!deepLink) return;
    const span = (trace.spans ?? []).find((s) => s.span_id === deepLink);
    if (!span) return;
    pending.deepLink = null;
    setSelection({ type: "span", span });
  }, [traceId, initialSpanId, trace, keepSpanSelection]);
  // The details compare the selected span with its counterpart; at the root, the host's
  // own content, or the two whole traces.
  const spanDiff = useMemo((): SpanInfoDiff | undefined => {
    if (!diffing) return undefined;
    const common = {
      baseline: baselineTrace,
      measured,
      reconstructed: { baseline: !!diffBaseline.reconstructed, candidate: !!traceOverride },
      root: diffBaseline.root,
      sides: diffBaseline.sides,
    };
    if (selection.type === "trace") {
      return baselineTrace || diffBaseline.root ? { ...common, node: null } : undefined;
    }
    const node =
      union && findUnionNode(union.nodes, selection.span, baselineTrace?.trace_id ?? null);
    return node ? { ...common, node } : undefined;
  }, [diffing, diffBaseline, baselineTrace, measured, traceOverride, selection, union]);

  // A span only the baseline has, picked in diff mode, isn't in this trace: once the union
  // no longer has it (diff mode off, another baseline), the selection goes back to the root.
  useEffect(() => {
    if (!diffBaseline || selection.type !== "span" || !trace) return;
    if (selection.span.trace_id === trace.trace_id) return;
    if (union && findUnionNode(union.nodes, selection.span, baselineTrace?.trace_id ?? null))
      return;
    // Only the selection judged here: the span kept on a move to the next case can land in
    // the same commit, and is judged when this runs for it.
    setSelection((current) => (current === selection ? { type: "trace" } : current));
  }, [diffBaseline, selection, trace, union, baselineTrace]);
  // Leaving diff mode on a span only the baseline has goes back to the root at once, so the
  // plain details never look that span up in this trace.
  const toggleDiff = (on: boolean) => {
    setDiffOn(on);
    if (!on && selection.type === "span" && trace && selection.span.trace_id !== trace.trace_id) {
      setSelection({ type: "trace" });
    }
  };
  // A manual pick wins over a deep link or a kept span that has not resolved yet.
  const selectManually = useCallback((sel: TraceSelection) => {
    if (pendingRef.current) {
      pendingRef.current.deepLink = null;
      pendingRef.current.kept = null;
    }
    setSelection(sel);
  }, []);

  useEffect(() => {
    if (viewMode !== "timeline") return;
    requestAnimationFrame(() => {
      if (!treeScrollRef.current || !timelineScrollRef.current) return;
      timelineScrollRef.current.scrollTop = treeScrollRef.current.scrollTop;
    });
  }, [viewMode]);
  // Close the panel on Escape. A nested Radix overlay (dialog/select/popover/menu) that
  // consumes the Escape calls preventDefault() in the capture phase, before this
  // bubble-phase listener runs — so defaultPrevented means "already handled, leave the panel open".
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);
  const handleToggleCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  /**
   * Called when the user clicks a bar in the timeline.
   * Switches to tree mode so the user lands on the full span details view, then
   * scrolls the tree to the selected span. The tree owns the virtualized row
   * model, so it resolves the span's index and scroll position itself — this
   * panel no longer duplicates the collapse-visibility walk or row-height math.
   */
  const handleTimelineSelect = useCallback(
    (sel: TraceSelection) => {
      selectManually(sel);
      setViewMode("tree");
      if (sel.type === "span") {
        // Defer a frame so the tree has its up-to-date (non-compact) row model
        // before the virtualizer scrolls.
        requestAnimationFrame(() => treeViewRef.current?.scrollToSpan(sel.span));
      }
    },
    [selectManually],
  );

  // Sync tree scroll → timeline
  const handleTreeScroll = useCallback(() => {
    if (isSyncing.current || !treeScrollRef.current || !timelineScrollRef.current) return;
    isSyncing.current = true;
    timelineScrollRef.current.scrollTop = treeScrollRef.current.scrollTop;
    requestAnimationFrame(() => {
      isSyncing.current = false;
    });
  }, []);

  // Sync timeline scroll → tree
  const handleTimelineScroll = useCallback(() => {
    if (isSyncing.current || !treeScrollRef.current || !timelineScrollRef.current) return;
    isSyncing.current = true;
    treeScrollRef.current.scrollTop = timelineScrollRef.current.scrollTop;
    requestAnimationFrame(() => {
      isSyncing.current = false;
    });
  }, []);

  return (
    <div
      className={cn(
        // Embedded, the host (a drawer) owns the bounds: filling it is the whole
        // job. Keeping the fixed 70%-viewport overlay here would ignore the
        // drawer and paint over the page instead of inside it. The non-embedded
        // branch is written out in full, in its original order, because the
        // user-trace snapshot test compares this markup byte for byte.
        embedded
          ? cn(
              "flex h-full w-full flex-col",
              !headerItem && "border-l border-border",
              "bg-background",
            )
          : cn(
              "animate-slide-in-right fixed bottom-0 right-0 z-50 border-l border-border bg-background shadow-[0_4px_12px_rgba(11,16,21,0.08)] transition-[width,top] duration-200",
              // Fullscreen stays clear of the header and sidebar; AppLayout sets their sizes.
              isFullscreen
                ? "top-[var(--app-header-h)] w-[calc(100%-var(--app-nav-w))] border-l-0 shadow-none max-md:w-full"
                : cn("top-0", overlayWidthClassName ?? "w-[70%]"),
            ),
      )}
    >
      <div className="flex h-full flex-col bg-background">
        {/* ── MAIN HEADER ── */}
        <div className="flex h-11 items-center justify-between border-b border-border px-4">
          <div className="flex min-w-0 items-center gap-1.5">
            <DOMAIN_ICONS.trace className="h-4 w-4 shrink-0 text-muted-foreground" />
            {headerItem ? (
              headerItem.title
            ) : (
              <>
                <span className="shrink-0 text-[13px] font-medium">
                  {headerIdentity?.label ?? "Trace"}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {headerIdentity?.value ?? traceId}
                </span>
                {/* Copy affordance for the header id. Only offered when an identity is
                    supplied; the standard trace header is unchanged. */}
                {headerIdentity && (
                  <CopyButton
                    value={headerIdentity.value}
                    className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                    title={`Copy ${headerIdentity.label.toLowerCase()} id`}
                  />
                )}
              </>
            )}
          </div>
          <div className="flex items-center gap-1">
            {headerStatus}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onNavigate("up")}
              disabled={!canNavigateUp}
              className="h-7 w-7 p-0"
              title={headerItem ? `Previous ${headerItem.noun}` : "Previous trace"}
            >
              <ArrowUp className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onNavigate("down")}
              disabled={!canNavigateDown}
              className="h-7 w-7 p-0"
              title={headerItem ? `Next ${headerItem.noun}` : "Next trace"}
            >
              <ArrowDown className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={toggleFullscreen}
              className="h-7 w-7 p-0"
              title={isFullscreen ? "Restore default size" : "Expand to full screen"}
            >
              {isFullscreen ? <Shrink className="h-4 w-4" /> : <Expand className="h-4 w-4" />}
            </Button>
            {/* Hidden under an override: traceId is the synthetic eval-<resultId>,
                which nothing downstream can resolve from a URL. */}
            {!traceOverride && showsTrace && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  window.open(
                    buildUrlWithFilters(newTabPath ?? `/projects/${projectId}/traces`, {
                      dateFilter,
                      customStartDate,
                      customEndDate,
                      // A self-trace or agent trace's id matches no list row's
                      // trace_id, so the receiving page needs the source to
                      // reopen it as one instead of looking it up as an original.
                      extraParams: !isCustomerTraffic(source)
                        ? { ...newTabParams, traceId: traceId, fullscreen: "1", source: source }
                        : { ...newTabParams, traceId: traceId, fullscreen: "1" },
                    }),
                    "_blank",
                  )
                }
                className="h-7 w-7 p-0"
                title="Open in new tab"
              >
                <SquareArrowOutUpRight className="h-4 w-4" />
              </Button>
            )}
            <div className="w-2" />
            {/* AI Assistant sits immediately left of Close, separated by a gap
                from the navigation/view controls, so the agent button stays the
                rightmost action regardless of the other header controls. Hidden
                when embedded — the assistant it toggles is outside this
                container. */}
            {!embedded && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  // The customer trace: the assistant's tools read customer
                  // traffic only.
                  setAiContext(traceOverride ? null : { traceId });
                  // Bot button always opens a fresh chat; an active RCA session
                  // would otherwise hijack the next message into the worker's
                  // session instead of starting a new one.
                  setAiInitialSessionId(undefined);
                  setAiPanelOpen(!aiPanelOpen);
                }}
                className="h-7 w-7 p-0"
                title="AI Assistant"
              >
                <DOMAIN_ICONS.assistant className="h-4 w-4" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              className="h-7 w-7 p-0"
              title={headerItem ? "Close" : undefined}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* ── VIEW TOGGLE SUB-HEADER ── */}
        <div className="flex h-11 items-center border-b border-border">
          <div className="flex items-center gap-1 px-4">
            <button
              onClick={() => setViewMode("tree")}
              className={cn(
                "flex items-center gap-1.5 rounded-[2px] px-2.5 py-1.5 text-[13px] font-medium transition-colors",
                viewMode === "tree"
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <ListTree className="h-3.5 w-3.5" /> Trace
            </button>
            <button
              onClick={() => setViewMode("timeline")}
              className={cn(
                "flex items-center gap-1.5 rounded-[2px] px-2.5 py-1.5 text-[13px] font-medium transition-colors",
                viewMode === "timeline"
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <SquareGanttChart className="h-3.5 w-3.5" /> Timeline
            </button>
            {!detectorsHidden && (
              <button
                onClick={() => setViewMode("detectors")}
                className={cn(
                  "flex items-center gap-1.5 rounded-[2px] px-2.5 py-1.5 text-[13px] font-medium transition-colors",
                  viewMode === "detectors"
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                <DOMAIN_ICONS.detector className="h-3.5 w-3.5" /> Detectors
              </button>
            )}
            {diffBaseline && (
              <>
                <div aria-hidden className="mx-1 h-4 w-px bg-border" />
                <DiffToggle on={diffOn} onChange={toggleDiff} />
              </>
            )}
          </div>
          {diffing && (
            // Scrolls rather than spill out of a narrow panel.
            <div className="ml-auto flex min-w-0 items-center gap-3 overflow-x-auto pr-4 text-[12px]">
              {/* Nothing to count until this trace is in. */}
              {(trace || !baselineTrace) && (
                <DivergenceChip
                  nodes={union?.nodes ?? null}
                  unavailable={diffBaseline.unavailable}
                />
              )}
              {diffToolbar}
            </div>
          )}
        </div>

        {/* ── CONTENT AREA ── */}
        <div className="relative flex flex-1 overflow-hidden">
          {/* Top-level split: [ main content | AI assistant (optional) ]. The AI
            panel is hoisted up here so it sits beside the main content on every
            view, so it stays usable on the Detectors view too. */}
          {!showsTrace ? (
            <div className="flex min-w-0 flex-1 flex-col overflow-auto">{notice}</div>
          ) : (
            <ResizablePanelGroup orientation="horizontal" className="h-full min-w-0">
              <ResizablePanel id="trace-main" minSize="420px" className="min-w-0 overflow-hidden">
                <ResizablePanelGroup orientation="horizontal" className="h-full min-w-0">
                  {/* LEFT: tree panel */}
                  <ResizablePanel
                    id="trace-tree"
                    defaultSize="32%"
                    minSize="260px"
                    maxSize="50%"
                    className="flex min-w-0 flex-col"
                  >
                    <div
                      className="flex flex-shrink-0 items-center border-b border-border px-3"
                      style={{ height: TREE_LAYOUT.HEADER_HEIGHT }}
                    >
                      <span className="text-[12px] font-medium text-muted-foreground">
                        Trace Tree
                      </span>
                    </div>
                    <div
                      ref={treeScrollRef}
                      className="flex-1 overflow-y-auto overflow-x-hidden"
                      onScroll={handleTreeScroll}
                    >
                      {trace && (
                        <SpanTreeView
                          ref={treeViewRef}
                          trace={trace}
                          scrollRef={treeScrollRef}
                          selection={selection}
                          onSelect={viewMode === "tree" ? selectManually : handleTimelineSelect}
                          collapsedIds={collapsedIds}
                          onToggleCollapse={handleToggleCollapse}
                          compact={viewMode === "timeline"}
                          hoveredSpanId={hoveredSpanId}
                          onHoverChange={setHoveredSpanId}
                          disableIOPrefetch={!!traceOverride}
                          diff={treeDiff}
                        />
                      )}
                    </div>
                  </ResizablePanel>

                  <ResizableHandle />

                  {/* RIGHT: span details / timeline */}
                  <ResizablePanel
                    id="trace-detail"
                    minSize="320px"
                    className="min-w-0 overflow-hidden border-l border-border bg-background"
                  >
                    {/* Detectors fetches its own data by traceId, so it renders
                    ahead of the trace-load guards — a slow or failed *trace*
                    fetch must not hide independently-loaded detector data. */}
                    {viewMode === "detectors" && !detectorsHidden ? (
                      <TraceDetectorsTab projectId={projectId} traceId={traceId} />
                    ) : isLoading ? (
                      <div className="flex h-full items-center justify-center">
                        <LoadingState label="Loading trace..." />
                      </div>
                    ) : error && isRetentionError(error) ? (
                      <RetentionGateBanner
                        projectId={projectId}
                        detail={getRetentionDetail(error)!}
                      />
                    ) : error || !trace ? (
                      <div className="flex h-full items-center justify-center">
                        {!isCustomerTraffic(source) && (!error || notFound) ? (
                          source === "agent" ? (
                            // Every way into an agent trace — a Finding ID cell, a tool
                            // step's Open span — gates on the execution's
                            // traceStatus being "available", i.e. the agent already reported
                            // a successful export. So a 404 here is ingest lag, never a
                            // failed export, and the detector run's timestamp window below
                            // says nothing about it: the analysis starts after the run and
                            // takes minutes.
                            <p className="text-sm text-muted-foreground">
                              This analysis trace has been exported but isn&rsquo;t ingested yet.
                              Check back in a moment.
                            </p>
                          ) : source === "detector" ? (
                            // self_traced is set optimistically at emit time, and the SDK
                            // export is batched, so the trace may not be ingested yet and a
                            // 404 miss here is expected, not an error. A non-404 failure
                            // still surfaces as a real error below. Once the export window
                            // has passed, the stamp is stale: the export failed and nothing
                            // will arrive, so say so instead of telling the user to keep
                            // waiting.
                            isSelfTracePending(runTimestamp) ? (
                              <p className="text-sm text-muted-foreground">
                                This detector run&rsquo;s trace is still being recorded. Check back
                                in a moment.
                              </p>
                            ) : (
                              <p className="text-sm text-muted-foreground">
                                No trace was recorded for this run — the self-trace export
                                didn&rsquo;t reach the backend.
                              </p>
                            )
                          ) : (
                            // Only the internal kinds above know why their trace can be
                            // missing; any other internal source gets the plain error
                            // rather than borrowing a detector run's copy.
                            <p className="text-sm text-destructive">Error loading trace</p>
                          )
                        ) : isCustomerTraffic(source) && notFound ? (
                          // Links to a trace outlive it once the project's trace retention
                          // deletes it (alerts, digests, dataset items), so a missing trace
                          // is not an error; it may also simply not have arrived yet.
                          <p className="text-sm text-muted-foreground">
                            This trace has expired or isn&rsquo;t ingested yet.
                          </p>
                        ) : (
                          <p className="text-sm text-destructive">Error loading trace</p>
                        )}
                      </div>
                    ) : viewMode === "tree" ? (
                      <SpanInfoPanel
                        projectId={projectId}
                        trace={trace}
                        selection={selection}
                        onClose={onClose}
                        dateFilter={dateFilter}
                        customStartDate={customStartDate}
                        customEndDate={customEndDate}
                        spanActions={spanActions?.(selection)}
                        headerAction={spanHeaderAction?.(selection)}
                        extraTags={spanExtraTags?.(selection)}
                        labels={spanLabels?.(selection)}
                        isEvalShaped={!!traceOverride}
                        diff={spanDiff}
                      />
                    ) : (
                      <SpanTimelineView
                        trace={trace}
                        selection={selection}
                        onSelect={handleTimelineSelect}
                        collapsedIds={collapsedIds}
                        scrollRef={timelineScrollRef}
                        onScroll={handleTimelineScroll}
                        hoveredSpanId={hoveredSpanId}
                        onHoverChange={setHoveredSpanId}
                        diff={treeDiff}
                      />
                    )}
                  </ResizablePanel>
                </ResizablePanelGroup>
              </ResizablePanel>

              {!embedded && aiPanelOpen && (
                <>
                  <ResizableHandle />
                  <ResizablePanel
                    id="trace-ai-chat"
                    defaultSize="31%"
                    minSize="320px"
                    maxSize="45%"
                    className="min-w-0 border-l border-border bg-background"
                  >
                    <AiAssistantPanel
                      projectId={projectId}
                      compact
                      onClose={() => {
                        setAiPanelOpen(false);
                        setAiContext(null);
                        setAiInitialSessionId(undefined);
                      }}
                    />
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          )}
        </div>
      </div>
    </div>
  );
}
