// @vitest-environment jsdom
/**
 * A host that steps the panel from trace to trace (the traces page, run detail's results,
 * the comparison's cases) asks it to keep the selected span: the next trace opens on that
 * span's counterpart, or on its root when it has none. A deep link still wins, and a host
 * that doesn't ask opens every trace on its root.
 *
 * The tree is stubbed to list a pick button per span it is handed (per node in diff
 * mode) and to show the selection the panel resolved.
 */
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SpanKind, SpanStatus } from "@traceroot/core";
import type { Span, TraceDetail } from "@/types/api";

const mocks = vi.hoisted(() => ({
  /** The trace each id loads as; an id that isn't here is still loading. */
  traces: new Map<string, unknown>(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey: unknown[]; enabled?: boolean }) => {
    const data =
      options.enabled === false ? undefined : mocks.traces.get(String(options.queryKey[2]));
    return { data, isLoading: options.enabled !== false && data === undefined, error: null };
  },
}));
vi.mock("@/lib/api", () => ({ getTrace: vi.fn() }));
vi.mock("../../hooks/use-trace-stream", () => ({ useTraceStream: vi.fn() }));
vi.mock("@/features/detectors/hooks/use-findings", () => ({
  useTraceFindings: () => ({ data: undefined }),
  useRca: () => ({ data: undefined }),
}));
vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({
    aiPanelOpen: false,
    setAiPanelOpen: vi.fn(),
    setAiContext: vi.fn(),
    setAiInitialSessionId: vi.fn(),
    registerAiHost: () => () => {},
    sidebarCollapsed: false,
  }),
}));
vi.mock("../SpanTreeView", async () => {
  const React = await import("react");
  type Sel = { type: "trace" } | { type: "span"; span: Span };
  return {
    SpanTreeView: React.forwardRef(function TreeProbe(
      props: {
        trace: TraceDetail;
        selection: Sel;
        onSelect: (sel: Sel) => void;
        diff?: { nodes: Array<{ candidate: Span | null; baseline: Span | null }> };
      },
      _ref: React.Ref<unknown>,
    ) {
      const spans = props.diff
        ? props.diff.nodes.map((n) => (n.candidate ?? n.baseline)!)
        : props.trace.spans;
      return (
        <div
          data-testid="tree"
          data-selected={props.selection.type === "span" ? props.selection.span.span_id : "trace"}
        >
          {spans.map((s) => (
            <button
              key={`${s.trace_id}:${s.span_id}`}
              type="button"
              onClick={() => props.onSelect({ type: "span", span: s })}
            >
              {`pick-${s.span_id}`}
            </button>
          ))}
        </div>
      );
    }),
  };
});
vi.mock("../SpanInfoPanel", () => ({ SpanInfoPanel: () => <div data-testid="span-info" /> }));
vi.mock("../SpanTimelineView", () => ({ SpanTimelineView: () => null }));
vi.mock("../TraceDetectorsTab", () => ({ TraceDetectorsTab: () => null }));
vi.mock("@/features/ai-assistant/components/ai-assistant-panel", () => ({
  AiAssistantPanel: () => null,
}));
vi.mock("@/components/RetentionGateBanner", () => ({ RetentionGateBanner: () => null }));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
}));

import { TraceViewerPanel } from "../TraceViewerPanel";

const T0 = Date.UTC(2026, 11, 1, 10);
const at = (ms: number) => new Date(T0 + ms).toISOString();

type Row = [id: string, parent: string | null, name: string, kind: Span["span_kind"]];

// Spans start 10ms apart in listed order, so siblings sort exactly as written.
function traceOf(traceId: string, rows: Row[]): TraceDetail {
  return {
    trace_id: traceId,
    project_id: "p1",
    name: rows[0][2],
    trace_start_time: at(0),
    user_id: null,
    session_id: null,
    git_ref: null,
    git_repo: null,
    environment: "production",
    release: null,
    input: null,
    output: null,
    metadata: null,
    spans: rows.map(([span_id, parent_span_id, name, span_kind], i) => ({
      span_id,
      trace_id: traceId,
      parent_span_id,
      name,
      span_kind,
      span_start_time: at(i * 10),
      span_end_time: at(i * 10 + 5),
      status: SpanStatus.OK,
      status_message: null,
      error_type: "",
      model_name: null,
      cost: null,
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      git_source_file: null,
      git_source_line: null,
      git_source_function: null,
    })),
  };
}

const { AGENT, LLM, TOOL } = SpanKind;
// Two traces of the same agent: plan, search, answer.
const TRACE_A = traceOf("trace-a", [
  ["a0", null, "agent", AGENT],
  ["a1", "a0", "llm", LLM],
  ["a2", "a0", "search", TOOL],
  ["a3", "a0", "llm", LLM],
]);
const TRACE_B = traceOf("trace-b", [
  ["b0", null, "agent", AGENT],
  ["b1", "b0", "llm", LLM],
  ["b2", "b0", "search", TOOL],
  ["b3", "b0", "llm", LLM],
]);
// The same agent answering without a search.
const TRACE_C = traceOf("trace-c", [
  ["c0", null, "agent", AGENT],
  ["c1", "c0", "llm", LLM],
]);

type Props = React.ComponentProps<typeof TraceViewerPanel>;
const panel = (props: Partial<Props>) => (
  <TraceViewerPanel
    projectId="p1"
    traceId="trace-a"
    onClose={vi.fn()}
    onNavigate={vi.fn()}
    canNavigateUp
    canNavigateDown
    embedded
    hideDetectors
    keepSpanSelection
    {...props}
  />
);
const selected = () => screen.getByTestId("tree").dataset.selected;
const pickSpan = (id: string) => fireEvent.click(screen.getByText(`pick-${id}`));

beforeEach(() => {
  mocks.traces = new Map<string, unknown>([
    ["trace-a", TRACE_A],
    ["trace-b", TRACE_B],
    ["trace-c", TRACE_C],
  ]);
});
afterEach(() => cleanup());

describe("TraceViewerPanel moving to another trace", () => {
  it("keeps the selected span when the next trace has it", () => {
    const { rerender } = render(panel({ traceId: "trace-a" }));
    pickSpan("a3");
    expect(selected()).toBe("a3");

    rerender(panel({ traceId: "trace-b" }));
    // The second llm call, not the first.
    expect(selected()).toBe("b3");

    rerender(panel({ traceId: "trace-a" }));
    expect(selected()).toBe("a3");
  });

  it("goes to the trace root when the next trace has no such span", () => {
    const { rerender } = render(panel({ traceId: "trace-a" }));
    pickSpan("a2");
    rerender(panel({ traceId: "trace-c" }));
    expect(selected()).toBe("trace");
  });

  it("lets a deep link win over the kept span", () => {
    const { rerender } = render(panel({ traceId: "trace-a" }));
    pickSpan("a2");
    rerender(panel({ traceId: "trace-b", initialSpanId: "b1" }));
    expect(selected()).toBe("b1");
  });

  it("opens every trace on its root for a host that doesn't keep the span", () => {
    const { rerender } = render(panel({ traceId: "trace-a", keepSpanSelection: false }));
    pickSpan("a2");
    rerender(panel({ traceId: "trace-b", keepSpanSelection: false }));
    expect(selected()).toBe("trace");
  });

  it("still goes to the root when the deep link is withdrawn on the same trace", () => {
    const { rerender } = render(panel({ traceId: "trace-a", initialSpanId: "a2" }));
    expect(selected()).toBe("a2");
    rerender(panel({ traceId: "trace-a" }));
    expect(selected()).toBe("trace");
  });

  it("keeps the span for a next trace that is still loading", () => {
    mocks.traces.delete("trace-b");
    const { rerender } = render(panel({ traceId: "trace-a" }));
    pickSpan("a2");
    rerender(panel({ traceId: "trace-b" }));
    expect(screen.queryByTestId("tree")).toBeNull();

    mocks.traces.set("trace-b", TRACE_B);
    rerender(panel({ traceId: "trace-b" }));
    expect(selected()).toBe("b2");
  });

  it("looks once: a span arriving later doesn't move the selection", () => {
    const { rerender } = render(panel({ traceId: "trace-a" }));
    pickSpan("a2");
    rerender(panel({ traceId: "trace-c" }));
    expect(selected()).toBe("trace");

    // A later batch of the live trace brings a search.
    mocks.traces.set("trace-c", {
      ...TRACE_C,
      spans: [...TRACE_C.spans, { ...TRACE_B.spans[2], span_id: "c2", trace_id: "trace-c" }],
    });
    rerender(panel({ traceId: "trace-c" }));
    expect(selected()).toBe("trace");
  });

  it("doesn't take back a span picked after the move when a batch lands", () => {
    const { rerender } = render(panel({ traceId: "trace-a" }));
    pickSpan("a2");
    rerender(panel({ traceId: "trace-b" }));
    expect(selected()).toBe("b2");
    pickSpan("b1");

    mocks.traces.set("trace-b", { ...TRACE_B });
    rerender(panel({ traceId: "trace-b" }));
    expect(selected()).toBe("b1");
  });

  it("keeps the span between reconstructed results, whose roots are named per case", () => {
    const result = (n: number) =>
      traceOf(`eval-res${n}`, [
        [`r${n}-root`, null, `support-bot · case-${n}`, SpanKind.EVALUATION],
        [`r${n}-task`, `r${n}-root`, "task", SpanKind.TASK],
        [`r${n}-score`, `r${n}-root`, "accuracy", SpanKind.SCORER],
      ]);
    const { rerender } = render(panel({ traceId: "eval-res1", traceOverride: result(1) }));
    pickSpan("r1-score");
    rerender(panel({ traceId: "eval-res2", traceOverride: result(2) }));
    expect(selected()).toBe("r2-score");
  });

  it("keeps the span past an item with no trace to show", () => {
    const { rerender } = render(panel({ traceId: "trace-a" }));
    pickSpan("a2");
    // The comparison's case with no result in the candidate run.
    rerender(panel({ traceId: "", notice: <p>No result</p> }));
    expect(screen.queryByTestId("tree")).toBeNull();

    rerender(panel({ traceId: "trace-b" }));
    expect(selected()).toBe("b2");
  });
});

describe("TraceViewerPanel moving to another case in diff mode", () => {
  // Each case's baseline searched the web before answering.
  const baselineOf = (traceId: string) =>
    traceOf(traceId, [
      ["x0", null, "agent", AGENT],
      ["x1", "x0", "llm", LLM],
      ["x2", "x0", "web_search", TOOL],
      ["x3", "x0", "search", TOOL],
      ["x4", "x0", "llm", LLM],
    ]);
  const diffPanel = (traceId: string, baseline: TraceDetail) =>
    panel({ traceId, diffBaseline: { trace: baseline }, defaultDiffOn: true });

  it("keeps a span of this run's trace on the next case", () => {
    const { rerender } = render(diffPanel("trace-a", baselineOf("base-1")));
    pickSpan("a2");
    rerender(diffPanel("trace-b", baselineOf("base-2")));
    expect(selected()).toBe("b2");
  });

  it("goes to the root for a span only the baseline has", () => {
    const { rerender } = render(diffPanel("trace-a", baselineOf("base-1")));
    pickSpan("x2");
    expect(selected()).toBe("x2");
    rerender(diffPanel("trace-b", baselineOf("base-2")));
    expect(selected()).toBe("trace");
  });
});
