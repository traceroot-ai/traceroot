// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { SpanStatus } from "@traceroot/core";
import type { Span, SpanIO, TraceDetail } from "@/types/api";
import type { TraceSelection } from "../types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const io = vi.hoisted(() => ({ data: undefined as Partial<SpanIO> | undefined }));
vi.mock("../hooks", () => ({
  useSpanIO: (_p: string, _t: string, spanId: string | null) => ({
    data: spanId ? io.data : undefined,
    isLoading: false,
  }),
}));

vi.mock("@/components/ui/expandable-section", () => ({
  ExpandableSection: ({
    children,
    title,
    onCopy,
  }: {
    children: ReactNode;
    title: string;
    onCopy?: () => void;
  }) => (
    <div data-testid={`section-${title.toLowerCase()}`}>
      {onCopy && (
        <button type="button" onClick={onCopy}>
          copy {title}
        </button>
      )}
      {children}
    </div>
  ),
}));

import { SpanInfoPanel } from "./SpanInfoPanel";

afterEach(() => cleanup());

const FRAME = "https://media.example/frame.png?sig=abc&exp=9";
const REC = "https://media.example/run.mp4?sig=def&exp=9";
// Deliberately odd whitespace and key order: copy must hand back exactly this.
const INPUT = `{ "steps":[ {"frame":"${FRAME}"} ] ,\n "z":1}`;
const OUTPUT = `{"artifacts":[{"recording":"${REC}"}]}`;

function makeSpan(overrides: Partial<Span> = {}): Span {
  return {
    span_id: "root-span",
    trace_id: "trace-1",
    parent_span_id: null,
    name: "agent",
    span_kind: "SPAN",
    span_start_time: "2026-07-17T10:24:00.000Z",
    span_end_time: "2026-07-17T10:24:02.500Z",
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
    ...overrides,
  };
}

function makeTrace(spans: Span[]): TraceDetail {
  return {
    trace_id: "trace-1",
    project_id: "proj-1",
    name: "agent",
    trace_start_time: "2026-07-17T10:24:00.000Z",
    user_id: null,
    session_id: null,
    git_ref: null,
    git_repo: null,
    environment: "default",
    release: null,
    input: INPUT,
    output: OUTPUT,
    metadata: JSON.stringify({ shot: FRAME }),
    spans,
  };
}

const CHILD = makeSpan({ span_id: "tool-span", parent_span_id: "root-span", name: "browser" });

beforeEach(() => {
  io.data = {
    span_id: "tool-span",
    trace_id: "trace-1",
    input: INPUT,
    output: OUTPUT,
    metadata: JSON.stringify({ shot: FRAME }),
  };
});

const buttons = (section: string) =>
  within(screen.getByTestId(`section-${section}`)).queryAllByRole("button", {
    name: /preview for/,
  });

describe("SpanInfoPanel external media", () => {
  it("offers previews in a selected span's Input and Output only", () => {
    const selection: TraceSelection = { type: "span", span: CHILD };
    render(
      <SpanInfoPanel
        projectId="proj-1"
        trace={makeTrace([makeSpan(), CHILD])}
        selection={selection}
      />,
    );
    expect(buttons("input").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Image preview for steps[0].frame",
    ]);
    expect(buttons("output").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Video preview for artifacts[0].recording",
    ]);
    expect(buttons("metadata")).toEqual([]);
    expect(document.querySelectorAll("img, video").length).toBe(0);
  });

  it("offers none on a trace selection", () => {
    render(
      <SpanInfoPanel
        projectId="proj-1"
        trace={makeTrace([makeSpan(), CHILD])}
        selection={{ type: "trace" }}
      />,
    );
    expect(buttons("input")).toEqual([]);
    expect(buttons("output")).toEqual([]);
  });

  it("copies the exact original strings before and after opening previews", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(
      <SpanInfoPanel
        projectId="proj-1"
        trace={makeTrace([makeSpan(), CHILD])}
        selection={{ type: "span", span: CHILD }}
      />,
    );
    const copy = () => {
      fireEvent.click(screen.getByRole("button", { name: "copy Input" }));
      fireEvent.click(screen.getByRole("button", { name: "copy Output" }));
    };
    copy();
    fireEvent.click(buttons("input")[0]);
    fireEvent.click(buttons("output")[0]);
    copy();
    expect(writeText.mock.calls.map((c) => c[0])).toEqual([INPUT, OUTPUT, INPUT, OUTPUT]);
  });

  it("drops open previews when another span is selected", () => {
    const other = makeSpan({ span_id: "other", parent_span_id: "root-span", name: "other" });
    const trace = makeTrace([makeSpan(), CHILD, other]);
    const { rerender } = render(
      <SpanInfoPanel projectId="proj-1" trace={trace} selection={{ type: "span", span: CHILD }} />,
    );
    fireEvent.click(buttons("output")[0]);
    expect(document.querySelectorAll("video").length).toBe(1);
    io.data = {
      span_id: "other",
      trace_id: "trace-1",
      input: "plain",
      output: "plain",
      metadata: null,
    };
    rerender(
      <SpanInfoPanel projectId="proj-1" trace={trace} selection={{ type: "span", span: other }} />,
    );
    expect(document.querySelectorAll("video").length).toBe(0);
  });
});
