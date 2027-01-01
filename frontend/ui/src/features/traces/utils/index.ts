/**
 * Trace feature utilities
 */
import { SpanKind, SpanStatus } from "@traceroot/core";
import type { Span, TraceDetail } from "@/types/api";
import type { SpanTreeRow } from "../types";
import { parseAsUTC } from "@/lib/utils";

export function parseTimestamp(ts: string): number {
  return parseAsUTC(ts.trim()).getTime();
}

/**
 * Deterministic sibling order. `span_start_time` is only ms-precision, so spans that
 * start within the same millisecond (common for a task + its scorers in an eval trace,
 * or any sub-ms-parallel siblings) tie and would otherwise fall back to arrival order
 * and flip between reloads. Break ties by end time, then span_id, so the order is
 * stable — matching the server-side export order.
 * Total ordering for sibling spans that is stable across fetches/streams of the
 * same trace. `span_start_time` is stored at millisecond precision (ClickHouse
 * DateTime64(3)), so sub-millisecond-fast parallel siblings (e.g. parallel tool
 * calls) collapse to an identical start and would otherwise order arbitrarily.
 *
 * Tie-break start → end → span_id, mirroring the backend
 * `ORDER BY span_start_time ASC, span_end_time ASC, span_id ASC` so the tree and
 * timeline views agree with each other and with the server. In-progress spans
 * have no end time; sorting them as +Infinity places them after completed
 * siblings that share a start, and keeps two end-less siblings equal so the
 * span_id tie-break decides. span_id is the final, always-present discriminator.
 */
export function compareSpansForStableDisplay(a: Span, b: Span): number {
  const startDelta = parseTimestamp(a.span_start_time) - parseTimestamp(b.span_start_time);
  if (startDelta !== 0) return startDelta;

  const aEnd = a.span_end_time ? parseTimestamp(a.span_end_time) : Number.POSITIVE_INFINITY;
  const bEnd = b.span_end_time ? parseTimestamp(b.span_end_time) : Number.POSITIVE_INFINITY;
  // Strict inequality (not delta !== 0) so two in-progress spans — both
  // +Infinity, whose subtraction is NaN — fall through to the span_id tie-break.
  if (aEnd !== bEnd) return aEnd - bEnd;

  return a.span_id.localeCompare(b.span_id);
}

function parseMetadata(metadata: string | null): Record<string, unknown> {
  if (!metadata) return {};
  try {
    const parsed: unknown = JSON.parse(metadata);
    // "null", a number or an array is valid JSON but has no keys to read.
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * The ancestry the SDK recorded in a span's metadata, as stored: `traceroot.span.path`
 * (root → span names) and `traceroot.span.ids_path` (root → parent ids). Either is
 * undefined when the metadata is missing or isn't JSON, or the key isn't a list of strings.
 */
export function spanMetadataPaths(span: Pick<Span, "metadata">): {
  idsPath: string[] | undefined;
  namePath: string[] | undefined;
} {
  const meta = parseMetadata(span.metadata ?? null);
  const path = (key: string): string[] | undefined => {
    const value = meta[key];
    return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;
  };
  return {
    idsPath: path("traceroot.span.ids_path"),
    namePath: path("traceroot.span.path"),
  };
}

/**
 * For every span that carries traceroot.span.ids_path (ancestor IDs, root→parent)
 * and traceroot.span.path (root→current names) in its metadata, create lightweight
 * placeholder spans for any missing ancestors.
 *
 * Works for both live SSE streaming AND completed traces loaded from ClickHouse,
 * because both carry the same metadata JSON.
 */
export function enrichSpansWithPending(spans: Span[]): Span[] {
  const existingSpanIds = new Set(spans.map((s) => s.span_id));
  const pendingSpans = new Map<string, Span>();

  for (const span of spans) {
    if (span.pending) pendingSpans.set(span.span_id, span);
  }

  for (const span of spans) {
    if (!span.parent_span_id) continue;

    // Both delivery paths carry these keys: the trace-detail skeleton returns a
    // small path-only metadata subset (extracted server-side), and live SSE
    // spans carry the same keys inside their full metadata — including spans
    // that set explicit user metadata, which the ingest transform merges the
    // paths into rather than replacing.
    const { idsPath, namePath } = spanMetadataPaths(span);

    if (!idsPath || !namePath || idsPath.length === 0) continue;
    const ancestorNames = namePath.slice(0, -1);
    if (idsPath.length !== ancestorNames.length) continue;

    for (let i = 0; i < idsPath.length; i++) {
      const spanId = idsPath[i];
      const spanName = ancestorNames[i];

      if (existingSpanIds.has(spanId) && !pendingSpans.has(spanId)) continue;

      if (pendingSpans.has(spanId)) {
        const existing = pendingSpans.get(spanId)!;
        const existStart = parseTimestamp(existing.span_start_time);
        const curStart = parseTimestamp(span.span_start_time);
        if (curStart < existStart) {
          pendingSpans.set(spanId, { ...existing, span_start_time: span.span_start_time });
        }
        continue;
      }

      const parentId = i > 0 ? idsPath[i - 1] : null;
      pendingSpans.set(spanId, {
        span_id: spanId,
        trace_id: span.trace_id,
        parent_span_id: parentId,
        name: spanName,
        span_kind: SpanKind.SPAN,
        span_start_time: span.span_start_time,
        span_end_time: null,
        status: SpanStatus.OK,
        status_message: null,
        error_type: "",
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
        pending: true,
      });
    }
  }

  const nonPendingSpans = spans.filter((s) => !s.pending);
  const nonPendingIds = new Set(nonPendingSpans.map((s) => s.span_id));
  const newPending = [...pendingSpans.values()].filter((s) => !nonPendingIds.has(s.span_id));
  return [...nonPendingSpans, ...newPending];
}

// Layout constants for tree alignment
export const TREE_LAYOUT = {
  NESTING_INDENT: 22, // Space per nesting level
  ROW_HEIGHT: 32, // Height of each row; equals a table row so list and tree rows line up
  HEADER_HEIGHT: 32, // Tree/timeline column header, same as a table header row
  ICON_BOX_SIZE: 20, // Size of icon box
  LEFT_PADDING: 8, // Left padding before first icon
} as const;

// Row overscan: how many rows @tanstack/react-virtual renders beyond the
// viewport on each side. Shared by both virtualized views (SpanTreeView +
// SpanTimelineView) so the scroll-synced, row-aligned panels buffer identically
// and never drift. A larger buffer means fewer blank-row flashes during fast /
// momentum scrolling, at a small extra-DOM cost — and rows here are fixed-height
// and cheap (~18 nodes each), so we keep a generous buffer. 26 rows ≈ 730px,
// past the point of visible flashing on a quick fling.
export const TREE_OVERSCAN_ROWS = 26;

/**
 * Calculate span duration in milliseconds.
 * In-progress spans (no end_time) measure against now() so live bars grow.
 *
 * Pending placeholders are NOT in-progress spans: they are ancestors we have
 * inferred but never received, so their duration is unknown, not "still
 * running". Measuring them against now() would draw an ever-growing bar for a
 * parent that may have died days ago (a trace whose process was killed keeps
 * its placeholders forever), so they report null instead.
 */
export function getSpanDuration(span: Span): number | null {
  if (span.pending) return null;
  if (!span.span_start_time) return null;
  const start = parseTimestamp(span.span_start_time);
  const end = span.span_end_time ? parseTimestamp(span.span_end_time) : Date.now();
  return Math.max(0, end - start);
}

/**
 * Calculate trace duration as the full span extent: max(end) − min(start)
 * across all spans (in-progress spans measure against now() so live traces grow).
 *
 * We don't use the root span's own duration as the window: a root span can
 * finish well before its descendants (e.g. a streaming handler that returns its
 * response while work continues in the background), and dividing the timeline by
 * that short duration pushes every child bar far past the viewport. The root
 * duration is kept only as a floor so a still-open root doesn't collapse the
 * window. Matches the backend trace-list query (min start → max end).
 */
export function getTraceDuration(trace: TraceDetail): number | null {
  const allSpans = enrichSpansWithPending(trace.spans);
  if (!allSpans.length) return null;

  const now = Date.now();
  const minStart = Math.min(...allSpans.map((s) => parseTimestamp(s.span_start_time)));
  // Pending placeholders never define the trace's extent: their end time is
  // unknown, and treating it as now() would stretch a long-finished trace whose
  // ancestors never arrived (killed process) all the way to the present — the
  // timeline scale would then squash every real span into an invisible sliver.
  // Real spans with no end are genuinely running and still grow against now().
  const realSpans = allSpans.filter((s) => !s.pending);
  const maxEnd = Math.max(
    ...(realSpans.length ? realSpans : allSpans).map((s) =>
      s.span_end_time ? parseTimestamp(s.span_end_time) : now,
    ),
  );
  const extent = Math.max(0, maxEnd - minStart);

  const root = allSpans.find((s) => !s.parent_span_id);
  const rootDuration = root ? (getSpanDuration(root) ?? 0) : 0;

  return Math.max(rootDuration, extent);
}

/**
 * Find one deterministic root per parent-pointer cycle in `spans` (the earliest
 * span on the cycle by `compareSpansForStableDisplay`).
 *
 * Malformed OTLP data can contain self-parenting spans or multi-span cycles
 * (`A -> B -> A`). Those spans are neither roots (`parent_span_id === null`) nor
 * orphans (`parent_span_id` missing from `spans`), so without this they — and all
 * of their descendants — are silently dropped by both `buildSpanTree` and
 * `flattenTreeWithMetrics`. Shared by both flatteners so tree and timeline stay
 * row-aligned.
 */
export function findParentCycleRoots(spans: Span[]): Span[] {
  const spanById = new Map(spans.map((s) => [s.span_id, s]));
  // 1 = on the current ancestor walk, 2 = already resolved
  const state = new Map<string, 1 | 2>();
  const cycleRoots: Span[] = [];

  for (const span of spans) {
    if (state.has(span.span_id)) continue;
    const path: Span[] = [];
    let cur: Span | undefined = span;
    while (cur && !state.has(cur.span_id)) {
      state.set(cur.span_id, 1);
      path.push(cur);
      cur = cur.parent_span_id !== null ? spanById.get(cur.parent_span_id) : undefined;
    }
    if (cur && state.get(cur.span_id) === 1) {
      const cycle = path.slice(path.indexOf(cur));
      let best = cycle[0];
      for (let i = 1; i < cycle.length; i++) {
        if (compareSpansForStableDisplay(cycle[i], best) < 0) best = cycle[i];
      }
      cycleRoots.push(best);
    }
    for (const s of path) state.set(s.span_id, 2);
  }

  return cycleRoots;
}

/**
 * Build a linearized tree structure from spans for rendering
 */
export function buildSpanTree(spans: Span[]): SpanTreeRow[] {
  const childrenByParent = new Map<string | null, Span[]>();
  const spanIds = new Set(spans.map((s) => s.span_id));

  spans.forEach((span) => {
    const pid = span.parent_span_id;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid)!.push(span);
  });

  // Sort children within each parent so connector lines (isTerminal /
  // parentLevels) are stable regardless of SSE arrival order. start_time alone
  // ties for sub-ms parallel spans, so compareSpansForStableDisplay falls back
  // to end_time then span_id.
  for (const children of childrenByParent.values()) {
    children.sort(compareSpansForStableDisplay);
  }

  const rows: SpanTreeRow[] = [];
  const visited = new Set<string>();

  function traverse(span: Span, level: number, isTerminal: boolean, parentLevels: number[]) {
    if (visited.has(span.span_id)) return;
    visited.add(span.span_id);
    rows.push({ span, level, isTerminal, parentLevels });
    const children = (childrenByParent.get(span.span_id) || []).filter(
      (child) => !visited.has(child.span_id),
    );
    children.forEach((child, idx) => {
      const childIsTerminal = idx === children.length - 1;
      const nextParentLevels = childIsTerminal ? parentLevels : [...parentLevels, level];
      traverse(child, level + 1, childIsTerminal, nextParentLevels);
    });
  }

  // Combine true roots, orphan spans (parent not yet arrived), and one
  // deterministic root per parent cycle into a single top-level list, stably
  // sorted (start → end → span_id). This ensures:
  // 1. Connector lines are correct across all top-level items.
  // 2. Orphans and cyclic spans are always visible, never silently dropped.
  const orphans = spans.filter((s) => s.parent_span_id !== null && !spanIds.has(s.parent_span_id));
  const cycleRoots = findParentCycleRoots(spans);
  const topLevel = [...(childrenByParent.get(null) ?? []), ...orphans, ...cycleRoots].sort(
    compareSpansForStableDisplay,
  );
  topLevel.forEach((span, idx) => {
    traverse(span, 0, idx === topLevel.length - 1, []);
  });

  return rows;
}

/**
 * Build children map for checking if spans have children
 */
export function buildChildrenMap(spans: Span[]): Map<string | null, Span[]> {
  const childrenByParent = new Map<string | null, Span[]>();
  spans.forEach((span) => {
    const pid = span.parent_span_id;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid)!.push(span);
  });
  return childrenByParent;
}

/**
 * Truncate text with ellipsis
 */
export function truncateText(text: string | null, maxLength: number = 50): string {
  if (!text) return "-";
  if (text.length <= maxLength) return text;
  return text.substring(0, maxLength) + "...";
}

/**
 * Format content preview, attempting JSON parsing
 */
export function formatContentPreview(text: string | null): string {
  if (!text) return "-";
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === "object") {
      const preview = JSON.stringify(parsed).substring(0, 80);
      return preview.length < JSON.stringify(parsed).length ? preview + "..." : preview;
    }
    return truncateText(String(parsed), 80);
  } catch {
    return truncateText(text, 80);
  }
}

/**
 * Calculate total cost from all spans in a trace
 */
export function getTraceTotalCost(trace: TraceDetail): number | null {
  const costs = trace.spans
    .filter((s) => s.cost != null && Number.isFinite(s.cost))
    .map((s) => s.cost!);
  if (costs.length === 0) return null;
  return costs.reduce((sum, cost) => sum + cost, 0);
}

/**
 * Check if a trace has any errored spans
 */
export function getTraceHasError(trace: TraceDetail): boolean {
  return trace.spans.some((s) => s.status === SpanStatus.ERROR);
}

/**
 * Calculate total token usage from all spans in a trace
 */
export function getTraceTokenUsage(trace: TraceDetail): {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
} | null {
  // A streamed span that hasn't reported usage lacks the keys altogether, so a missing key
  // reads like a null one: until a span reports usage, the trace's is unknown, not 0.
  const spansWithTokens = trace.spans.filter((s) => s.total_tokens != null);
  if (spansWithTokens.length === 0) return null;
  // Preserve the unknown-vs-zero distinction: only coerce input/output to a
  // number when at least one span actually reports it, so a total-only trace
  // renders "-" (via formatTokenFlow) instead of a misleading 0.
  const hasInput = spansWithTokens.some((s) => s.input_tokens != null);
  const hasOutput = spansWithTokens.some((s) => s.output_tokens != null);
  const acc = spansWithTokens.reduce(
    (acc, s) => {
      acc.inputTokens += s.input_tokens ?? 0;
      acc.outputTokens += s.output_tokens ?? 0;
      acc.totalTokens += s.total_tokens ?? 0;
      acc.cacheReadTokens += s.usage_details?.cache_read_tokens ?? 0;
      acc.cacheWriteTokens += s.usage_details?.cache_write_tokens ?? 0;
      acc.reasoningTokens += s.usage_details?.reasoning_tokens ?? 0;
      return acc;
    },
    {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
  );
  return {
    ...acc,
    inputTokens: hasInput ? acc.inputTokens : null,
    outputTokens: hasOutput ? acc.outputTokens : null,
  };
}

// Cost breakdown categories stored in cost_details. Used by
// getTraceCostBreakdown to aggregate across spans; summarizeCostDetails reads
// these same keys explicitly.
const COST_DETAIL_KEYS = [
  "input_uncached_cost",
  "cache_read_cost",
  "cache_write_cost",
  "output_cost",
] as const;

/**
 * Group a span's (or a merged trace's) per-category cost_details into the
 * input/output sections shown in the cost breakdown popup. Input
 * cost is the sum of uncached, cache-read and cache-write costs; total is input +
 * output. Missing keys default to 0.
 */
export function summarizeCostDetails(details: Record<string, number> | undefined | null): {
  inputUncachedCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  inputCost: number;
  outputCost: number;
  total: number;
} {
  const inputUncachedCost = details?.input_uncached_cost ?? 0;
  const cacheReadCost = details?.cache_read_cost ?? 0;
  const cacheWriteCost = details?.cache_write_cost ?? 0;
  const outputCost = details?.output_cost ?? 0;
  const inputCost = inputUncachedCost + cacheReadCost + cacheWriteCost;
  return {
    inputUncachedCost,
    cacheReadCost,
    cacheWriteCost,
    inputCost,
    outputCost,
    total: inputCost + outputCost,
  };
}

/**
 * Sum each cost_details category across a trace's spans for the trace-level cost
 * popup (mirrors getTraceTokenUsage). Returns null when no span reports a
 * breakdown, or when any span with a positive cost has none (e.g. a
 * caller-reported cost), so the popup never shows a total that disagrees with the
 * trace cost; the trace cost chip then renders without a popup. A $0 span without
 * a breakdown cannot skew the totals, so it does not hide the popup.
 */
export function getTraceCostBreakdown(trace: TraceDetail): Record<string, number> | null {
  const hasDetails = (s: Span) => !!s.cost_details && Object.keys(s.cost_details).length > 0;
  if (trace.spans.some((s) => (s.cost ?? 0) > 0 && !hasDetails(s))) {
    return null;
  }
  const spansWithDetails = trace.spans.filter(hasDetails);
  if (spansWithDetails.length === 0) return null;
  const merged: Record<string, number> = {};
  for (const key of COST_DETAIL_KEYS) {
    merged[key] = spansWithDetails.reduce((sum, s) => sum + (s.cost_details?.[key] ?? 0), 0);
  }
  return merged;
}
