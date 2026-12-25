"use client";

import { useState, useMemo, useRef, useEffect, type RefObject } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { DOMAIN_ICONS } from "@/components/icons/domain-icons";
import { cn, formatCost, formatDuration, formatTokenFlow } from "@/lib/utils";
import { SpanStatus, SpanKind, MODEL_SPAN_KINDS } from "@traceroot/core";
import { flattenTreeWithMetrics } from "../utils/timeline";
import {
  TREE_LAYOUT,
  TREE_OVERSCAN_ROWS,
  enrichSpansWithPending,
  getTraceDuration,
} from "../utils";
import { getSpanKindColor } from "./SpanKindIcon";
import type { TraceDetail } from "@/types/api";
import type { TraceSelection } from "../types";
import { unionNodeSpan, visibleUnionNodes, type UnionNode } from "@/lib/eval/union-tree";
import { diffScaleMs, isSpanSelected, unionBars, type DiffBar } from "../utils/diff";
import type { SpanTreeDiff } from "./SpanTreeView";
import { GhostBar, SpanTimelineDiffRow } from "./SpanTimelineDiffRow";

const ROW_HEIGHT = TREE_LAYOUT.ROW_HEIGHT;

// Adaptive ruler: target ≥ 80 px between ticks, snapped to a "nice" interval
const NICE_STEPS_SEC = [
  0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600,
  1800, 3600,
];

function formatTickLabel(sec: number): string {
  if (sec === 0) return "0";

  if (sec < 1) {
    return `${Math.round(sec * 1000)}ms`;
  }

  if (sec < 60) {
    return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1).replace(/\.0$/, "")}s`;
  }

  const totalSec = Math.round(sec);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (hours > 0) {
    if (minutes > 0) return `${hours}h ${minutes}m`;
    return `${hours}h`;
  }

  if (seconds > 0) {
    return `${minutes}m ${seconds}s`;
  }

  return `${minutes}m`;
}

type TimelineRow =
  | { type: "trace-root" }
  | { type: "span"; data: ReturnType<typeof flattenTreeWithMetrics>[number] }
  // Diff mode: a node of the union of this trace and the baseline's, with its two bars.
  | { type: "union"; node: UnionNode; bar: DiffBar | null; ghost: DiffBar | null };

interface SpanTimelineViewProps {
  trace: TraceDetail;
  selection: TraceSelection;
  onSelect: (s: TraceSelection) => void;
  collapsedIds: Set<string>;
  scrollRef: RefObject<HTMLDivElement | null>;
  onScroll?: () => void;
  hoveredSpanId: string | null;
  onHoverChange: (id: string | null) => void;
  /**
   * Diff mode (the evaluation comparison): the rows of the union of this trace and a
   * baseline trace of the same case, as the tree draws them, with the baseline's span as a
   * ghost behind each matched bar and alone for a span only the baseline has. The timeline
   * spans the longer run. Unless both traces were `measured` (neither is a reconstruction),
   * the baseline draws nothing and the timeline spans this trace alone, so no placeholder
   * timing is compared. Unset in production.
   */
  diff?: SpanTreeDiff;
}

/**
 * Gantt-style timeline that shows only the bar chart.
 * The tree hierarchy is rendered separately in SpanTreeView (left panel).
 *
 * Row layout (mirrors SpanTreeView exactly for scroll-sync):
 * Row 0  — trace-root bar (0 → 100 %)
 * Rows 1+ — one bar per visible span, DFS order
 *
 * Clicking any row calls onSelect; TraceViewerPanel switches to tree mode.
 */
export function SpanTimelineView({
  trace,
  selection,
  onSelect,
  collapsedIds,
  scrollRef,
  onScroll,
  hoveredSpanId,
  onHoverChange,
  diff,
}: SpanTimelineViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [timelineWidth, setTimelineWidth] = useState(800);

  useEffect(() => {
    if (!containerRef.current) return;
    const observer = new ResizeObserver((entries) => {
      setTimelineWidth(Math.max(400, entries[0].contentRect.width));
    });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, []);

  const traceDurationMs = useMemo(() => Math.max(1, getTraceDuration(trace) ?? 1), [trace]);
  // The baseline's whole duration, for its ghost on the trace row; only a measured baseline
  // draws one.
  const ghostBaseline = diff?.measured ? diff.baseline : null;
  const baselineDurationMs = useMemo(
    () => (ghostBaseline ? (getTraceDuration(ghostBaseline) ?? 0) : 0),
    [ghostBaseline],
  );
  // What the ruler and every bar measure against: this trace, or both runs when diffing
  // two measured traces.
  const scaleMs = useMemo(
    () => (diff?.measured ? diffScaleMs(trace, diff.baseline) : traceDurationMs),
    [diff, trace, traceDurationMs],
  );

  const ticks = useMemo(() => {
    const durationSec = scaleMs > 0 ? scaleMs / 1000 : 1;
    const maxTicks = Math.max(2, Math.floor(timelineWidth / 80));
    const stepSec = NICE_STEPS_SEC.find((s) => s >= durationSec / maxTicks) ?? 3600;
    const count = Math.ceil(durationSec / stepSec) + 1;
    return Array.from({ length: count }, (_, i) => {
      const sec = i * stepSec;
      if (sec > durationSec) return null;
      return { sec, leftPct: (sec / durationSec) * 100, label: formatTickLabel(sec) };
    }).filter((t): t is { sec: number; leftPct: number; label: string } => t !== null);
  }, [scaleMs, timelineWidth]);

  const traceAggregates = useMemo(() => {
    // Only coerce input/output to a number when at least one span reports it, so
    // a total-only trace renders "-" instead of a misleading 0.
    const hasInput = trace.spans.some((s) => s.input_tokens != null);
    const hasOutput = trace.spans.some((s) => s.output_tokens != null);
    const inputTokens = hasInput
      ? trace.spans.reduce((sum, s) => sum + (s.input_tokens || 0), 0)
      : null;
    const outputTokens = hasOutput
      ? trace.spans.reduce((sum, s) => sum + (s.output_tokens || 0), 0)
      : null;
    const totalTokens = trace.spans.reduce((sum, s) => sum + (s.total_tokens || 0), 0);
    const totalCost = trace.spans.reduce((sum, s) => sum + (s.cost || 0), 0);
    return { inputTokens, outputTokens, totalTokens, totalCost };
  }, [trace.spans]);

  const traceIsCollapsed = collapsedIds.has("trace");
  const flattenedItems = useMemo(() => {
    // Diff mode draws the union's rows instead.
    if (traceIsCollapsed || diff) return [];
    // Must enrich here too so row count matches SpanTreeView (pending placeholders add rows)
    const enrichedSpans = enrichSpansWithPending(trace.spans);
    return flattenTreeWithMetrics(enrichedSpans, collapsedIds, traceDurationMs, timelineWidth);
  }, [trace.spans, collapsedIds, traceIsCollapsed, traceDurationMs, timelineWidth, diff]);

  const allRows: TimelineRow[] = useMemo(() => {
    if (diff) {
      // The tree's rows, by the same collapse rule, so the two panels stay aligned.
      const bars = unionBars(diff.nodes);
      const nodes = traceIsCollapsed ? [] : visibleUnionNodes(diff.nodes, collapsedIds);
      return [
        { type: "trace-root" },
        ...nodes.map((node) => {
          const { bar, ghost } = bars.get(node.id)!;
          return { type: "union" as const, node, bar, ghost: diff.measured ? ghost : null };
        }),
      ];
    }
    return [
      { type: "trace-root" },
      ...flattenedItems.map((data) => ({ type: "span" as const, data })),
    ];
  }, [diff, traceIsCollapsed, collapsedIds, flattenedItems]);

  const rowVirtualizer = useVirtualizer({
    count: allRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: TREE_OVERSCAN_ROWS,
  });

  return (
    <div
      ref={containerRef}
      className="flex h-full flex-col overflow-hidden bg-background text-[12px] tabular-nums"
    >
      {/* TIME RULER — same height as SpanTreeView trace row for scroll alignment */}
      <div
        className="z-20 flex flex-shrink-0 border-b border-border"
        style={{ height: TREE_LAYOUT.HEADER_HEIGHT }}
      >
        <div className="relative flex-1 overflow-hidden">
          {ticks.map((tick) => {
            // Flip the text to the left side of the line if it's near the right edge
            const isNearEnd = tick.leftPct > 90;

            return (
              <div
                key={tick.sec}
                className={cn(
                  "absolute bottom-0 top-0 text-muted-foreground",
                  // The 0 tick sits on the tree divider; a second line there reads as a double rule.
                  tick.leftPct > 0 && "border-l border-border",
                )}
                style={{ left: `${tick.leftPct}%` }}
              >
                <span
                  className={cn(
                    "absolute top-1 whitespace-nowrap",
                    isNearEnd ? "right-1" : "left-1",
                  )}
                >
                  {tick.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      <div
        ref={scrollRef}
        className="relative flex-1 overflow-y-auto overflow-x-hidden [&::-webkit-scrollbar]:hidden"
        style={{ scrollbarWidth: "none" }}
        onScroll={onScroll}
      >
        {/* Virtualized rows */}
        <div
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            width: "100%",
            position: "relative",
          }}
        >
          {/* Background grid lines */}
          <div className="pointer-events-none absolute inset-0 z-0">
            {ticks.map((tick) => (
              <div
                key={tick.sec}
                className={cn(
                  "absolute bottom-0 top-0",
                  tick.leftPct > 0 && "border-l border-border/20",
                )}
                style={{ left: `${tick.leftPct}%` }}
              />
            ))}
          </div>

          {rowVirtualizer.getVirtualItems().map((virtualRow) => {
            const row = allRows[virtualRow.index];
            const rowStyle = {
              height: virtualRow.size,
              transform: `translateY(${virtualRow.start}px)`,
            };

            if (row.type === "trace-root") {
              const isSelected = selection.type === "trace";
              return (
                <div
                  key="trace-root"
                  className={cn(
                    "group absolute left-0 top-0 z-10 flex w-full cursor-pointer items-center border-b border-border/5 transition-colors hover:bg-muted",
                    hoveredSpanId === "trace" && "bg-muted",
                    isSelected && "bg-accent",
                  )}
                  style={rowStyle}
                  onMouseEnter={() => onHoverChange("trace")}
                  onMouseLeave={() => onHoverChange(null)}
                  onClick={() => onSelect({ type: "trace" })}
                >
                  <span className="absolute left-2 z-20 whitespace-nowrap text-[12px] font-medium text-muted-foreground">
                    {formatDuration(traceDurationMs)}
                  </span>
                  {(traceAggregates.totalTokens > 0 || traceAggregates.totalCost > 0) && (
                    <span className="absolute right-2 z-20 inline-flex items-center gap-2 whitespace-nowrap text-[12px] font-medium text-muted-foreground">
                      {traceAggregates.totalTokens > 0 && (
                        <span className="inline-flex items-center gap-0.5 font-sans font-medium">
                          <DOMAIN_ICONS.tokens className="h-2.5 w-2.5" />
                          {formatTokenFlow(
                            traceAggregates.inputTokens,
                            traceAggregates.outputTokens,
                            traceAggregates.totalTokens,
                          )}
                        </span>
                      )}
                      {traceAggregates.totalCost > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <DOMAIN_ICONS.cost className="h-2.5 w-2.5" />
                          {formatCost(traceAggregates.totalCost)}
                        </span>
                      )}
                    </span>
                  )}
                  {diff?.measured && (
                    <GhostBar
                      left="0px"
                      width={`${(baselineDurationMs / scaleMs) * 100}%`}
                      durationMs={baselineDurationMs}
                    />
                  )}
                  <div
                    className={cn(
                      "absolute z-10 overflow-hidden rounded-[2px] bg-foreground/[0.06] transition-colors group-hover:bg-foreground/15",
                      isSelected && "bg-foreground/15",
                    )}
                    style={{
                      left: "0px",
                      width: diff ? `${(traceDurationMs / scaleMs) * 100}%` : "100%",
                      height: "24px",
                    }}
                  />
                </div>
              );
            }

            if (row.type === "union") {
              const { node } = row;
              const shown = unionNodeSpan(node);
              return (
                <SpanTimelineDiffRow
                  key={node.id}
                  node={node}
                  bar={row.bar}
                  ghost={row.ghost}
                  scaleMs={scaleMs}
                  timelineWidth={timelineWidth}
                  style={rowStyle}
                  selected={isSpanSelected(selection, shown)}
                  hovered={hoveredSpanId === node.id}
                  onSelect={() => onSelect({ type: "span", span: shown })}
                  onMouseEnter={() => onHoverChange(node.id)}
                  onMouseLeave={() => onHoverChange(null)}
                />
              );
            }

            const item = row.data;
            const span = item.span;
            const isSelected = selection.type === "span" && selection.span.span_id === span.span_id;
            const isError = span.status === SpanStatus.ERROR;
            const isInProgress = item.metrics.isInProgress;
            const durationText = formatDuration(item.metrics.durationMs);

            const isRootSpan = span.parent_span_id === null;
            const showDuration =
              MODEL_SPAN_KINDS.has(span.span_kind) ||
              span.span_kind === SpanKind.TOOL ||
              isRootSpan;

            const showRightMetrics = MODEL_SPAN_KINDS.has(span.span_kind) || isRootSpan;
            const showTokens =
              showRightMetrics && span.total_tokens != null && span.total_tokens > 0;
            const showCost =
              (showRightMetrics || span.span_kind === SpanKind.TOOL) &&
              span.cost != null &&
              Number.isFinite(span.cost) &&
              span.cost > 0;

            return (
              <div
                key={span.span_id}
                className={cn(
                  "group absolute left-0 top-0 z-10 flex w-full cursor-pointer items-center border-b border-border/5 transition-colors",
                  hoveredSpanId === span.span_id ? "bg-muted" : "bg-transparent",
                  isSelected && "bg-accent",
                )}
                style={rowStyle}
                onMouseEnter={(e) => {
                  e.stopPropagation();
                  onHoverChange(span.span_id);
                }}
                onMouseLeave={(e) => {
                  e.stopPropagation();
                  onHoverChange(null);
                }}
                onClick={() => onSelect({ type: "span", span })}
              >
                {showDuration && (
                  <span className="absolute left-2 z-20 whitespace-nowrap text-[12px] text-muted-foreground">
                    {durationText}
                  </span>
                )}
                {(showTokens || showCost) && (
                  <span className="absolute right-2 z-20 inline-flex items-center gap-2 whitespace-nowrap text-[12px] text-muted-foreground">
                    {showTokens && (
                      <span className="inline-flex items-center gap-0.5 font-sans font-medium">
                        <DOMAIN_ICONS.tokens className="h-2.5 w-2.5" />
                        {formatTokenFlow(span.input_tokens, span.output_tokens, span.total_tokens)}
                      </span>
                    )}
                    {showCost && (
                      <span className="inline-flex items-center gap-0.5">
                        <DOMAIN_ICONS.cost className="h-2.5 w-2.5" />
                        {formatCost(span.cost)}
                      </span>
                    )}
                  </span>
                )}
                {item.metrics.isInstant && !item.metrics.isInProgress ? (
                  <div
                    className="absolute z-10 h-3 w-[2px] bg-muted-foreground/50 transition-colors"
                    style={{ left: `${item.metrics.startOffsetPx}px` }}
                  />
                ) : (
                  <div
                    className={cn(
                      "absolute z-10 overflow-hidden rounded-[2px] transition-colors",
                      isError
                        ? "bg-red-200 dark:bg-red-950/60"
                        : getSpanKindColor(span.span_kind).surface,
                      item.metrics.isInProgress && "animate-pulse border border-dashed opacity-70",
                      // Tinted bars wash out a neutral ring; foreground/50 stays legible on every kind
                      isSelected && "brightness-95",
                    )}
                    style={{
                      left: `${item.metrics.startOffsetPx}px`,
                      width: `${Math.max(4, item.metrics.widthPx)}px`,
                      height: "24px",
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
