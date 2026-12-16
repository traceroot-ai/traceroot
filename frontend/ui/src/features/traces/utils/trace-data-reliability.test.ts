import { SpanKind, SpanStatus } from "@traceroot/core";
import { expect, it } from "vitest";
import type { Span, TraceDetail } from "@/types/api";
import { enrichSpansWithPending, getTraceDuration, getTraceTokenUsage } from "./index";

function makeSpan(overrides: Partial<Span> & { span_id: string }): Span {
  return {
    trace_id: "trace-1",
    parent_span_id: null,
    name: overrides.span_id,
    span_kind: SpanKind.SPAN,
    span_start_time: "2024-01-01T00:00:00.000Z",
    span_end_time: "2024-01-01T00:00:01.000Z",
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
    ...overrides,
  };
}

it.each(["null", '{"traceroot.span.ids_path":["root"],"traceroot.span.path":1}'])(
  "keeps traces renderable with malformed path metadata %s",
  (metadata) => {
    const span = makeSpan({ span_id: "child", parent_span_id: "root", metadata });
    expect(enrichSpansWithPending([span])).toEqual([span]);
  },
);

it("measures traces too large for a single variadic Math call", () => {
  const span = makeSpan({ span_id: "root" });
  const spans = Array<Span>(150_000).fill(span);
  expect(getTraceDuration({ spans } as TraceDetail)).toBe(1000);
});

it("keeps the duration of valid spans when a root timestamp is invalid", () => {
  const root = makeSpan({ span_id: "root", span_start_time: "invalid timestamp" });
  const child = makeSpan({ span_id: "child", parent_span_id: "root" });
  expect(getTraceDuration({ spans: [root, child] } as TraceDetail)).toBe(1000);
});

it("counts partial usage from providers that omit total_tokens", () => {
  const spans = [
    makeSpan({ span_id: "root", total_tokens: 7, input_tokens: 2, output_tokens: 5 }),
    makeSpan({ span_id: "child", input_tokens: 11, usage_details: { cache_read_tokens: 6 } }),
  ];
  expect(getTraceTokenUsage({ spans } as TraceDetail)).toMatchObject({
    inputTokens: 13,
    outputTokens: 5,
    totalTokens: 18,
    cacheReadTokens: 6,
  });
});
