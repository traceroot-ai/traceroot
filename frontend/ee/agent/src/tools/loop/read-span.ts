import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ApiClient } from "@traceroot-ai/tools";
import type { LoopRunState } from "./budget.js";
import { clip } from "./format.js";

export const READ_SPAN_TOOL = "loop_read_span";

const readSpanSchema = Type.Object({
  trace_id: Type.String({ description: "A trace you opened this run with get_trace." }),
  span_id: Type.String({ description: "A span_id from that trace's get_trace result." }),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        "Characters to skip in each text, to read on past a cut. An LLM input usually ends with " +
        "its newest message. Leave out to read from the start.",
    }),
  ),
});

function text(value: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text: value }], details: undefined };
}

/** One span's full input, output and metadata, for a trace this run opened inside its window. */
export function createReadSpanTool(
  projectId: string,
  state: LoopRunState,
  http: ApiClient,
): AgentTool<typeof readSpanSchema> {
  return {
    name: READ_SPAN_TOOL,
    label: "Read span",
    description:
      "Read one span's full input, output and metadata, each cut at " +
      `${SPAN_READ_CHARS.toLocaleString("en-US")} characters, when get_trace cut the text you need; pass offset to read on past the cut. ` +
      "Only for a trace you opened this run with get_trace that started inside this run's window.",
    parameters: readSpanSchema,
    execute: async (_id, args: Static<typeof readSpanSchema>, signal) => {
      const traceId = String(args.trace_id ?? "").trim();
      const spanId = String(args.span_id ?? "").trim();
      if (!state.openedTraceIds.has(traceId)) {
        return text(
          `Not read: trace ${JSON.stringify(traceId)} was not opened inside this run's window. ` +
            "Open it with get_trace first; a trace outside the window cannot be read this way.",
        );
      }
      if (!spanId) return text("Not read: span_id is required.");
      const path =
        `/api/v1/projects/${encodeURIComponent(projectId)}/traces/` +
        `${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}/io`;
      try {
        return text(formatSpanIo(await http.request("get", path, { signal }), args.offset ?? 0));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return text(`Error calling ${READ_SPAN_TOOL}: ${message}`);
      }
    },
  };
}

/** Characters kept of a span's input, output and metadata in loop_read_span. */
const SPAN_READ_CHARS = 8_000;

/** loop_read_span: one span's texts from `offset` on, each clipped. */
function formatSpanIo(data: unknown, offset: number): string {
  const body = (data ?? {}) as Record<string, unknown>;
  const field = (name: string) => {
    const value = body[name];
    if (value === null || value === undefined || value === "") return `${name}: (none)`;
    const full = typeof value === "string" ? value : JSON.stringify(value);
    if (offset === 0) return `${name}:\n${clip(full, SPAN_READ_CHARS)}`;
    if (offset >= full.length) {
      return `${name}: (none past character ${offset}; ${full.length} in all)`;
    }
    // Step back off the second half of a surrogate pair, as clip does at the other end.
    const from = /[\uDC00-\uDFFF]/.test(full[offset]) ? offset - 1 : offset;
    return `${name} (from character ${from}):\n${clip(full.slice(from), SPAN_READ_CHARS)}`;
  };
  return [
    `Span ${body.span_id ?? "?"} of trace ${body.trace_id ?? "?"}`,
    field("input"),
    field("output"),
    field("metadata"),
  ].join("\n");
}
