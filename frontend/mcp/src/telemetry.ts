/**
 * Per-call telemetry for tool calls.
 *
 * Every call logs one JSON line to stdout (tool, duration, outcome). When
 * TRACEROOT_API_KEY is set, every call is also exported as one span through
 * the TraceRoot SDK, to that key's project at TRACEROOT_HOST_URL.
 *
 * A record holds what the call did, never what it carried: no argument values,
 * no result content and no credential. The tool name, the client's
 * self-reported name and version, timing, outcome and sizes are all it has.
 */
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { McpErrorKind } from "@traceroot-ai/tools";
import { TraceRoot } from "@traceroot-ai/traceroot";

/** One finished tool call. */
export interface ToolCallRecord {
  tool: string;
  /** The client's name and version from its MCP handshake, when it sent one. */
  clientName?: string;
  clientVersion?: string;
  /** The HTTP User-Agent, when the handshake named no client. */
  userAgent?: string;
  startTimeMs: number;
  durationMs: number;
  isError: boolean;
  errorKind?: McpErrorKind;
  httpStatus?: number;
  resultChars: number;
  truncated: boolean;
  redactions: number;
  unwrappedArguments: boolean;
}

/** Where finished calls go. */
export interface CallRecorder {
  record(call: ToolCallRecord): void;
}

/** The stdout line: enough to grep a failing tool, nothing a call carried. */
export function logLine(call: ToolCallRecord): string {
  return JSON.stringify({
    event: "mcp_tool_call",
    tool: call.tool,
    duration_ms: Math.round(call.durationMs),
    is_error: call.isError,
    ...(call.errorKind ? { error_kind: call.errorKind } : {}),
    ...(call.clientName ? { client: call.clientName } : {}),
  });
}

/** Logs each call to stdout, then hands it to the exporter, if one is set. */
export function callRecorder(
  exporter: CallRecorder | undefined,
  log: (line: string) => void = console.log,
): CallRecorder {
  return {
    record(call) {
      log(logLine(call));
      exporter?.record(call);
    },
  };
}

/** The span attributes of a call; the only fields that leave the process. */
export function spanAttributes(call: ToolCallRecord): [string, string | number | boolean][] {
  const attributes: [string, string | number | boolean | undefined][] = [
    // Shown as a tool span in TraceRoot.
    ["traceroot.span.type", "TOOL"],
    ["mcp.tool.name", call.tool],
    ["mcp.client.name", call.clientName],
    ["mcp.client.version", call.clientVersion],
    ["user_agent.original", call.userAgent],
    ["mcp.tool.is_error", call.isError],
    ["error.type", call.errorKind],
    ["http.response.status_code", call.httpStatus],
    ["mcp.tool.duration_ms", Math.round(call.durationMs)],
    ["mcp.tool.result_chars", call.resultChars],
    ["mcp.tool.truncated", call.truncated],
    ["mcp.tool.redactions", call.redactions],
    ["mcp.tool.unwrapped_arguments", call.unwrappedArguments],
  ];
  return attributes.filter(
    (entry): entry is [string, string | number | boolean] => entry[1] !== undefined,
  );
}

/** Exports each call as one server span, on the tracer provider the SDK registered. */
export const spanExporter: CallRecorder = {
  record(call) {
    const span = trace.getTracer("traceroot-mcp").startSpan(`tools/call ${call.tool}`, {
      kind: SpanKind.SERVER,
      root: true,
      startTime: call.startTimeMs,
      attributes: Object.fromEntries(spanAttributes(call)),
    });
    span.setStatus({ code: call.isError ? SpanStatusCode.ERROR : SpanStatusCode.OK });
    span.end(call.startTimeMs + call.durationMs);
  },
};

/**
 * The recorder every call goes to. With TRACEROOT_API_KEY set, starts the SDK
 * (which reads TRACEROOT_API_KEY and TRACEROOT_HOST_URL itself) and also
 * exports each call; `exportOrigin` is where the spans go.
 */
export function initTelemetry(): { recorder: CallRecorder; exportOrigin?: string } {
  if (!process.env.TRACEROOT_API_KEY?.trim()) return { recorder: callRecorder(undefined) };
  TraceRoot.initialize({
    // A blank TRACEROOT_HOST_URL (compose passes one) means the SDK's default.
    baseUrl: process.env.TRACEROOT_HOST_URL?.trim() || undefined,
    // Only the spans recorded here: nothing else in this process is traced.
    instrumentModules: {},
  });
  return {
    recorder: callRecorder(spanExporter),
    exportOrigin: new URL(TraceRoot.resolveCredentials().baseUrl).origin,
  };
}

/** Exports the spans still waiting. Never rejects: a failed export is only logged. */
export async function flushTelemetry(): Promise<void> {
  try {
    await TraceRoot.flush();
  } catch (error) {
    console.warn(`MCP telemetry export failed: ${error instanceof Error ? error.name : "error"}`);
  }
}
