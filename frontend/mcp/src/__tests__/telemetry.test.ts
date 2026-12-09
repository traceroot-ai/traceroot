import { SpanKind, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  initialize: vi.fn(),
  flush: vi.fn(async () => {}),
  resolveCredentials: vi.fn(() => ({ apiKey: "", baseUrl: "https://traceroot.test/" })),
}));
vi.mock("@traceroot-ai/traceroot", () => ({ TraceRoot: sdk }));

import {
  callRecorder,
  flushTelemetry,
  initTelemetry,
  logLine,
  spanExporter,
  type ToolCallRecord,
} from "../telemetry.js";

const call: ToolCallRecord = {
  tool: "get_trace",
  clientName: "claude-code",
  clientVersion: "2.1.0",
  startTimeMs: 1_763_000_000_000,
  durationMs: 42.4,
  isError: true,
  errorKind: "api_error",
  httpStatus: 404,
  resultChars: 61,
  truncated: false,
  redactions: 3,
  unwrappedArguments: false,
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  sdk.initialize.mockClear();
});

describe("spanExporter", () => {
  it("records one root server span per call with the call's attributes and nothing else", () => {
    const span = { setStatus: vi.fn(), end: vi.fn() };
    const startSpan = vi.fn(() => span);
    vi.spyOn(trace, "getTracer").mockReturnValue({ startSpan } as unknown as Tracer);
    spanExporter.record(call);
    expect(startSpan).toHaveBeenCalledWith("tools/call get_trace", {
      kind: SpanKind.SERVER,
      root: true,
      startTime: 1_763_000_000_000,
      attributes: {
        "traceroot.span.type": "TOOL",
        "mcp.tool.name": "get_trace",
        "mcp.client.name": "claude-code",
        "mcp.client.version": "2.1.0",
        "mcp.tool.is_error": true,
        "error.type": "api_error",
        "http.response.status_code": 404,
        "mcp.tool.duration_ms": 42,
        "mcp.tool.result_chars": 61,
        "mcp.tool.truncated": false,
        "mcp.tool.redactions": 3,
        "mcp.tool.unwrapped_arguments": false,
      },
    });
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR });
    expect(span.end).toHaveBeenCalledWith(1_763_000_000_042.4);
  });

  it("marks a successful call OK", () => {
    const span = { setStatus: vi.fn(), end: vi.fn() };
    vi.spyOn(trace, "getTracer").mockReturnValue({
      startSpan: () => span,
    } as unknown as Tracer);
    spanExporter.record({ ...call, isError: false, errorKind: undefined });
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
  });
});

describe("initTelemetry", () => {
  it("is off, with no SDK started, unless TRACEROOT_API_KEY is set", () => {
    vi.stubEnv("TRACEROOT_API_KEY", " ");
    expect(initTelemetry().exportOrigin).toBeUndefined();
    expect(sdk.initialize).not.toHaveBeenCalled();
  });

  it("starts the SDK with no auto-instrumentation and reports where spans go", () => {
    vi.stubEnv("TRACEROOT_API_KEY", "tr-telemetry");
    vi.stubEnv("TRACEROOT_HOST_URL", "");
    expect(initTelemetry().exportOrigin).toBe("https://traceroot.test");
    expect(sdk.initialize).toHaveBeenCalledWith({ baseUrl: undefined, instrumentModules: {} });
  });
});

describe("flushTelemetry", () => {
  it("reports a failed export without throwing", async () => {
    sdk.flush.mockRejectedValueOnce(new TypeError("fetch failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(flushTelemetry()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("MCP telemetry export failed: TypeError");
  });
});

describe("callRecorder", () => {
  it("logs one line per call with the tool, duration and outcome, then exports it", () => {
    const lines: string[] = [];
    const exporter = { record: vi.fn() };
    callRecorder(exporter, (line) => lines.push(line)).record(call);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "mcp_tool_call",
        tool: "get_trace",
        duration_ms: 42,
        is_error: true,
        error_kind: "api_error",
        client: "claude-code",
      },
    ]);
    expect(exporter.record).toHaveBeenCalledWith(call);
    expect(logLine({ ...call, isError: false, errorKind: undefined, clientName: undefined })).toBe(
      '{"event":"mcp_tool_call","tool":"get_trace","duration_ms":42,"is_error":false}',
    );
  });
});
