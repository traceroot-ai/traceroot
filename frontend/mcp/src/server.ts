import { McpServer, fromJsonSchema } from "@modelcontextprotocol/server";
import { ApiClient } from "@traceroot-ai/tools";
import { SURFACE_HIDDEN_PARAMS, exposedEntries, type ExposedTool } from "./exposure.js";
import { FeedbackDesk, feedbackTool } from "./feedback.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { PARAM_DESCRIPTIONS } from "./param-docs.js";
import type { CallRecorder, ToolCallRecord } from "./telemetry.js";
import {
  DEFAULT_MAX_RESULT_CHARS,
  toMcpTool,
  type McpCallReport,
  type McpTool,
  type ToMcpToolOptions,
} from "./tool.js";
import { LIST_TRACES_DEFAULT_LIMIT, dropFields, withholdTraceContent } from "./trace-content.js";
import { sdkValidator } from "./validate.js";

const GET_TRACE_NOTE =
  " On this surface the default is fields=skeleton, and the trace-level input, output and metadata are left out unless fields asks for io, metadata or full.";
const LIST_TRACES_NOTE =
  " Each row is a summary without the trace's input, output or metadata; read those for one trace with get_trace.";
const LIST_SESSIONS_NOTE =
  " Each row is a summary without the session's input or output; get_session lists its traces and get_trace reads one trace's content.";
const GET_SESSION_NOTE =
  " Each trace is a summary without its input, output or metadata; read those for one trace with get_trace.";
const LIST_EVALUATION_RUNS_NOTE =
  " Runs that started before the plan's retention window are still listed, but get_evaluation_run refuses to read them.";
const LOOP_DETECTOR_NOTE =
  " A Loop's signal carries the Loop's own detector_id, which get_detector and list_findings don't read.";

/**
 * run_sql rows on this surface: a small default and a hard cap, so one query
 * cannot push a large result through the shared server process. The CLI and
 * the API keep their own limits.
 */
export const SQL_DEFAULT_ROWS = 100;
export const SQL_MAX_ROWS = 1_000;

/**
 * Client-specific _meta on every listed tool. Claude Code saves a tool result
 * over its own default length to a file instead of showing it to the model;
 * declaring this server's limit keeps results up to that length inline.
 */
export function toolMeta(maxResultChars: number): Record<string, unknown> {
  return { "anthropic/maxResultSizeChars": maxResultChars };
}

export interface ServerConfig {
  /** Origin of the Python public API (`rest`). */
  backendUrl: string;
  /** Per-request timeout for calls to the backend. */
  timeoutMs?: number;
  /** fetch override, for tests. */
  fetchImpl?: typeof fetch;
  /** Longest tool result text; a longer one is shrunk, as valid JSON, with a note on how to narrow the call. */
  maxResultChars?: number;
  /** Receives one record per tool call (no arguments, no content); unset records nothing. */
  recorder?: CallRecorder;
  /** Where submit_feedback delivers; unset delivers nowhere, and the tool says so. */
  feedback?: FeedbackDesk;
}

const FEEDBACK_OFF = new FeedbackDesk({});

/** The fields of a telemetry record that the call itself decides. */
type CallOutcome = McpCallReport & Pick<ToolCallRecord, "unwrappedArguments">;

/**
 * `MCP_MAX_RESULT_CHARS` as a positive integer; unset or blank keeps the
 * adapter's default. Anything else fails at startup rather than serving
 * uncapped or empty results.
 */
export function parseMaxResultChars(raw: string | undefined): number | undefined {
  const value = (raw ?? "").trim();
  if (value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`MCP_MAX_RESULT_CHARS must be a positive integer, got "${value}"`);
  }
  return parsed;
}

/** What a tool's entry in TOOL_OPTIONS may set; the rest applies to every tool. */
type ToolShaping = Omit<ToMcpToolOptions, "hiddenParams" | "paramDescriptions">;

/** Per-tool shaping that is specific to this surface. */
const TOOL_OPTIONS: Readonly<Partial<Record<ExposedTool, ToolShaping>>> = {
  list_traces: {
    paramOverrides: {
      limit: {
        default: LIST_TRACES_DEFAULT_LIMIT,
        description: `Most traces to return, newest first (${LIST_TRACES_DEFAULT_LIMIT} when left out)`,
      },
    },
    transformResult: dropFields("data", ["input", "output", "metadata_map"]),
    describe: (description) => description + LIST_TRACES_NOTE,
  },
  run_sql: {
    paramOverrides: {
      max_rows: {
        maximum: SQL_MAX_ROWS,
        default: SQL_DEFAULT_ROWS,
        description: `Rows to return: ${SQL_DEFAULT_ROWS} when left out, at most ${SQL_MAX_ROWS.toLocaleString("en-US")}. Aggregate in the query rather than reading many rows.`,
      },
    },
  },
  list_sessions: {
    transformResult: dropFields("data", ["input", "output"]),
    describe: (description) => description + LIST_SESSIONS_NOTE,
  },
  get_session: {
    transformResult: dropFields("traces", ["input", "output", "metadata"]),
    describe: (description) => description + GET_SESSION_NOTE,
  },
  get_trace: {
    transformResult: withholdTraceContent,
    describe: (description) => description + GET_TRACE_NOTE,
  },
  list_evaluation_runs: {
    paramOverrides: {
      evaluation_id: {
        description: "Id of the evaluation whose runs to list, as returned by list_evaluations.",
      },
    },
    describe: (description) => description + LIST_EVALUATION_RUNS_NOTE,
  },
  list_signals: {
    paramOverrides: {
      detector_id: {
        description: "Id of the detector whose signals to list, as returned by list_detectors.",
      },
    },
    describe: (description) => description + LOOP_DETECTOR_NOTE,
  },
  get_signal: {
    describe: (description) => description + LOOP_DETECTOR_NOTE,
  },
};

// Looked up by entry name; the typed map above is what catches a misspelt tool.
const optionsByName: Readonly<Partial<Record<string, ToolShaping>>> = TOOL_OPTIONS;

/** The exposed tools, built once: what a connected assistant is offered. */
export const TOOLS: readonly McpTool[] = exposedEntries().map((entry) =>
  toMcpTool(entry, {
    hiddenParams: SURFACE_HIDDEN_PARAMS,
    paramDescriptions: PARAM_DESCRIPTIONS,
    ...optionsByName[entry.name],
  }),
);

/**
 * Build the server for one request. The caller's credential is forwarded
 * unchanged as the backend's bearer; the backend validates it and scopes the
 * call to the key's project, so nothing here holds or checks a credential.
 * `userAgent` is for telemetry when the client names itself nowhere else.
 */
export function createServer(
  authorization: string,
  config: ServerConfig,
  userAgent?: string,
): McpServer {
  const client = new ApiClient({
    baseUrl: config.backendUrl,
    headers: { Authorization: authorization },
    timeoutMs: config.timeoutMs,
    fetchImpl: config.fetchImpl,
  });
  const server = new McpServer(
    { name: "traceroot", version: "0.0.1" },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const maxResultChars = config.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const _meta = toolMeta(maxResultChars);
  const record = (tool: string, startTimeMs: number, outcome: CallOutcome) => {
    if (!config.recorder) return;
    const peer = server.server.getClientVersion();
    config.recorder.record({
      tool,
      clientName: peer?.name,
      clientVersion: peer?.version,
      userAgent: peer ? undefined : userAgent?.slice(0, 200),
      startTimeMs,
      durationMs: Date.now() - startTimeMs,
      ...outcome,
    });
  };
  // Arguments the validator read from inside a wrapper object, for telemetry.
  const unwrapped = new WeakSet<object>();
  const feedback = feedbackTool(config.feedback ?? FEEDBACK_OFF, () => ({
    // A stateless request often has no handshake: then the User-Agent names the client.
    client: server.server.getClientVersion() ?? { name: userAgent?.slice(0, 200) },
  }));
  for (const tool of [...TOOLS, feedback]) {
    const validator = sdkValidator(tool.checkArguments, {
      invalid: (message) =>
        record(tool.name, Date.now(), {
          isError: true,
          errorKind: "invalid_arguments",
          resultChars: message.length,
          truncated: false,
          redactions: 0,
          unwrappedArguments: false,
        }),
      unwrapped: (args) => unwrapped.add(args),
    });
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema, validator),
        annotations: tool.annotations,
        _meta,
      },
      async (args, ctx) => {
        const started = Date.now();
        const { content, structuredContent, isError, report } = await tool.execute(args, {
          client,
          signal: ctx.mcpReq.signal,
          maxResultChars,
        });
        record(tool.name, started, { ...report, unwrappedArguments: unwrapped.has(args) });
        // Rebuilt as a literal: the SDK's result type carries an index
        // signature that the adapter's structural interface does not, and the
        // report stays on this side.
        return { content, isError, ...(structuredContent ? { structuredContent } : {}) };
      },
    );
  }
  return server;
}
