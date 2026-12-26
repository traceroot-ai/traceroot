import { describe, expect, it } from "vitest";
import { SpanKind, SpanStatus } from "@traceroot/core";
import type { Span } from "@/types/api";
import { matchingSpan } from "./matching-span";

const T0 = Date.UTC(2026, 0, 1);
const at = (ms: number) => new Date(T0 + ms).toISOString();

type Row = [
  id: string,
  parent: string | null,
  name: string,
  kind?: Span["span_kind"],
  extra?: Partial<Span>,
];

// Spans start 10ms apart in listed order, so siblings sort exactly as written.
function trace(traceId: string, rows: Row[]): Span[] {
  return rows.map(([span_id, parent_span_id, name, span_kind = SpanKind.SPAN, extra], i) => ({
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
    ...extra,
  }));
}

const FAILED = { status: SpanStatus.ERROR };
const { AGENT, LLM, TOOL } = SpanKind;

/** The id of the span `to` has for the span `id` of `from`, or null. */
const pick = (from: Span[], id: string, to: Span[]) =>
  matchingSpan(from.find((s) => s.span_id === id)!, from, to)?.span_id ?? null;

describe("matchingSpan", () => {
  it("finds a repeated step by its place among the steps of that name", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "llm", LLM],
      ["a2", "a0", "search", TOOL],
      ["a3", "a0", "llm", LLM],
    ]);
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      ["b1", "b0", "llm", LLM],
      ["b2", "b0", "search", TOOL],
      ["b3", "b0", "llm", LLM],
      ["b4", "b0", "search", TOOL],
      ["b5", "b0", "llm", LLM],
    ]);
    expect(pick(from, "a1", to)).toBe("b1");
    // The second call stays the second, even when the next trace loops once more.
    expect(pick(from, "a3", to)).toBe("b3");
  });

  it("finds the attempt that ran when this trace retried the step", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "search", TOOL, FAILED],
      ["a2", "a0", "search", TOOL],
      ["a3", "a0", "llm", LLM],
    ]);
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      ["b1", "b0", "search", TOOL],
      ["b2", "b0", "llm", LLM],
    ]);
    expect(pick(from, "a2", to)).toBe("b1");
  });

  it("finds the attempt that ran, not the failed one, when the next trace retried the step", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "search", TOOL],
      ["a2", "a0", "llm", LLM],
    ]);
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      ["b1", "b0", "search", TOOL, FAILED],
      ["b2", "b0", "search", TOOL],
      ["b3", "b0", "llm", LLM],
    ]);
    expect(pick(from, "a1", to)).toBe("b2");
  });

  it("follows a retried parent to the attempt whose children ran", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "step", SpanKind.SPAN, FAILED],
      ["a2", "a1", "tool", TOOL],
      ["a3", "a0", "step"],
      ["a4", "a3", "tool", TOOL],
    ]);
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      ["b1", "b0", "step"],
      ["b2", "b1", "tool", TOOL],
    ]);
    expect(pick(from, "a4", to)).toBe("b2");
  });

  it("takes the first of a step the next trace ran twice", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "search", TOOL],
      ["a2", "a0", "llm", LLM],
    ]);
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      ["b1", "b0", "search", TOOL],
      ["b2", "b0", "search", TOOL],
      ["b3", "b0", "llm", LLM],
    ]);
    expect(pick(from, "a1", to)).toBe("b1");
  });

  it("finds a step under the same parent when the next trace has one by that name elsewhere too", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "planner"],
      ["a2", "a1", "search", TOOL],
    ]);
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      ["b1", "b0", "executor"],
      ["b2", "b1", "search", TOOL],
      ["b3", "b0", "planner"],
      ["b4", "b3", "search", TOOL],
    ]);
    expect(pick(from, "a2", to)).toBe("b4");
  });

  it("finds nothing for a step the next trace ran under another parent", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "planner"],
      ["a2", "a1", "search", TOOL],
    ]);
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      ["b1", "b0", "plan"],
      ["b2", "b1", "search", TOOL],
    ]);
    expect(pick(from, "a2", to)).toBeNull();
  });

  it("pairs the two roots even when they are named differently, as diff mode does", () => {
    // A reconstructed result's root is named after its case.
    const from = trace("eval-res1", [
      ["r1-root", null, "support-bot · case-1", SpanKind.EVALUATION],
      ["r1-task", "r1-root", "task", SpanKind.TASK],
      ["r1-score", "r1-root", "accuracy", SpanKind.SCORER],
    ]);
    const to = trace("eval-res2", [
      ["r2-root", null, "support-bot · case-2", SpanKind.EVALUATION],
      ["r2-task", "r2-root", "task", SpanKind.TASK],
      ["r2-score", "r2-root", "accuracy", SpanKind.SCORER],
    ]);
    expect(pick(from, "r1-root", to)).toBe("r2-root");
    expect(pick(from, "r1-task", to)).toBe("r2-task");
    expect(pick(from, "r1-score", to)).toBe("r2-score");
  });

  it("finds nothing for a step that hasn't arrived in the next trace, only its placeholder", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "search", TOOL],
      ["a2", "a1", "http", SpanKind.SPAN],
    ]);
    // Still running: only the search's child is in, carrying the path to its parent.
    const to = trace("b", [
      ["b0", null, "agent", AGENT],
      [
        "b2",
        "b1",
        "http",
        SpanKind.SPAN,
        {
          metadata: JSON.stringify({
            "traceroot.span.ids_path": ["b0", "b1"],
            "traceroot.span.path": ["agent", "search", "http"],
          }),
        },
      ],
    ]);
    expect(pick(from, "a1", to)).toBeNull();
    expect(pick(from, "a2", to)).toBe("b2");
  });

  it("finds the root span of a trace of the same operation", () => {
    const from = trace("a", [
      ["a0", null, "agent", AGENT],
      ["a1", "a0", "llm", LLM],
    ]);
    const to = trace("b", [["b0", null, "agent", AGENT]]);
    expect(pick(from, "a0", to)).toBe("b0");
    expect(pick(from, "a1", to)).toBeNull();
  });

  it("goes by structure, not by id, when the next trace reuses the span's id for another step", () => {
    const from = trace("a", [
      ["s0", null, "agent", AGENT],
      ["s1", "s0", "search", TOOL],
      ["s2", "s0", "llm", LLM],
    ]);
    // Span ids are only unique within a trace.
    const to = trace("b", [
      ["s0", null, "agent", AGENT],
      ["s1", "s0", "llm", LLM],
      ["s9", "s0", "search", TOOL],
    ]);
    expect(pick(from, "s1", to)).toBe("s9");
  });
});
