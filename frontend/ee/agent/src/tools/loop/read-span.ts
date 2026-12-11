import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ApiClient } from "@traceroot-ai/tools";
import type { LoopRunState } from "./budget.js";
import { SPAN_READ_CHARS, formatSpanIo } from "./format.js";

export const READ_SPAN_TOOL = "loop_read_span";

const readSpanSchema = Type.Object({
  trace_id: Type.String({ description: "A trace you opened this run with get_trace." }),
  span_id: Type.String({ description: "A span_id from that trace's get_trace result." }),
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
      `${SPAN_READ_CHARS.toLocaleString("en-US")} characters, when get_trace cut the text you need. ` +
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
        return text(formatSpanIo(await http.request("get", path, { signal })));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return text(`Error calling ${READ_SPAN_TOOL}: ${message}`);
      }
    },
  };
}
