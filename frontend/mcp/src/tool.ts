import {
  ApiError,
  callArgs,
  dispatch,
  toolAnnotations,
  visibleSchema,
  type ApiClient,
  type InputSchema,
  type RegistryEntry,
  type TextContent,
  type ToolAnnotations,
} from "@traceroot-ai/tools";
import { fitToBudget, type FittedResult } from "./fit.js";
import { redactCredentials } from "./redaction.js";
import { untrustedReminder } from "./untrusted.js";
import { argumentChecker, isPlainObject, type ArgumentCheck } from "./validate.js";

export interface McpToolResult {
  /**
   * The result as JSON text, then, for a result of project data, the reminder
   * that it is data and not instructions (untrusted.ts).
   */
  content: TextContent[];
  /**
   * The result object the text encodes, for clients that read structured
   * output. Present only when the result is a JSON object.
   */
  structuredContent?: Record<string, unknown>;
  /** Set when the call failed; the text then carries the backend's detail. */
  isError?: true;
  /** How the call went, for the server's own telemetry. Never sent to the client. */
  report: McpCallReport;
}

/** Why a call failed, coarse enough to count. */
export type McpErrorKind =
  | "invalid_arguments"
  | "api_error"
  | "timeout"
  | "aborted"
  | "network"
  | "internal";

/** What a call did, without its arguments or result content. */
export interface McpCallReport {
  isError: boolean;
  errorKind?: McpErrorKind;
  /** The backend's status when it answered with an error. */
  httpStatus?: number;
  /** Length of the result text returned to the client, not counting the reminder. */
  resultChars: number;
  /** The result was shrunk to fit the character budget. */
  truncated: boolean;
  /** Values withheld as credentials. */
  redactions: number;
}

/** The server's tool: its listing, its argument check and its call. */
export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: InputSchema;
  annotations: ToolAnnotations;
  /** Compiled once; the server hands it to its SDK as the argument validator. */
  checkArguments: (raw: unknown) => ArgumentCheck;
  /** Run a call whose arguments already passed `checkArguments`. */
  execute: (args: Readonly<Record<string, unknown>>, call: CallContext) => Promise<McpToolResult>;
}

/** What one call runs with: the caller's client and the server's result budget. */
export interface CallContext {
  client: ApiClient;
  signal?: AbortSignal;
  /** Longest result text returned. Defaults to DEFAULT_MAX_RESULT_CHARS. */
  maxResultChars?: number;
}

export interface ToMcpToolOptions {
  /**
   * Params this surface hides on top of the entry's agentHiddenParams, e.g.
   * the project id an API key already fixes. Dropped from calls the same way.
   */
  hiddenParams?: readonly string[];
  /** This surface's description, from the entry's. */
  describe?: (description: string) => string;
  /**
   * Shapes the API result before it is redacted and rendered, given the args
   * the call was made with (defaults applied). The content-withholding default
   * of a trace read is the motivating case.
   */
  transformResult?: (result: unknown, args: Readonly<Record<string, unknown>>) => unknown;
  /**
   * Descriptions for params the registry leaves undescribed, by param name. A
   * description the registry already carries wins. A model picks arguments from
   * these, so a bare `trace_id` that does not say where the id comes from is a
   * guess waiting to happen.
   */
  paramDescriptions?: Readonly<Record<string, string>>;
  /**
   * Schema keywords this surface sets on a param, by param name, over the
   * registry's (e.g. a lower `maximum` and a `default`). Arguments are checked
   * against the result, and a param's `default` is sent when the caller leaves
   * it out.
   */
  paramOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /**
   * The result is the project's recorded data, which the traced app's users and
   * models may have written, so a reminder that it is data and not instructions
   * follows it. Defaults to true; false only for a result the server itself
   * fixes, such as the SQL schema.
   */
  untrusted?: boolean;
}

/** About 20k tokens of JSON: under the limit clients such as Claude Code apply to a tool result. */
export const DEFAULT_MAX_RESULT_CHARS = 80_000;

/**
 * How to ask for less, from the params the tool actually takes; stored as the
 * shrunk result's `_hint`.
 */
export function narrowingHint(schema: InputSchema, limit: number): string {
  const has = (name: string) => name in schema.properties;
  const ways: string[] = [];
  if (has("limit")) ways.push("a smaller limit");
  if (has("max_rows")) ways.push("a lower max_rows");
  if (has("start_after") && has("end_before")) {
    ways.push("a shorter time window (start_after, end_before)");
  } else if (has("start_time") && has("end_time")) {
    ways.push("a shorter time window (start_time, end_time)");
  }
  if (has("fields")) ways.push("a lighter fields value");
  const paging = ["cursor", "page"].filter(has);
  const narrow = ways.length > 0 ? `Ask for less (${ways.join(", ")})` : "Narrow the request";
  const page =
    paging.length > 0 ? `, or page through with ${paging.join("/")} once nothing is dropped` : "";
  return (
    `This result was over the ${limit}-character limit and was shortened: a cut value ends ` +
    `in "…[truncated N chars]" and dropped list items are counted in _truncated, by path. ` +
    `${narrow}${page} and call again.`
  );
}

/**
 * Adapt a registry entry to an MCP tool: hide the entry's agentHiddenParams
 * and the surface's hiddenParams from the schema and drop them from calls,
 * send each param's schema default when the caller leaves it out, and run a
 * call as dispatch → per-tool shaping → credential redaction → fit to the
 * budget. Failures come back as `isError` results carrying the backend's own
 * detail so the model can read it and adapt.
 */
export function toMcpTool(entry: RegistryEntry, options: ToMcpToolOptions = {}): McpTool {
  const {
    hiddenParams = [],
    describe = (description) => description,
    transformResult = (result) => result,
    paramDescriptions = {},
    paramOverrides = {},
    untrusted = true,
  } = options;

  const hidden = new Set([...(entry.agentHiddenParams ?? []), ...hiddenParams]);
  const inputSchema = visibleSchema(entry, hidden);
  for (const [name, schema] of Object.entries(inputSchema.properties)) {
    const fallback = paramDescriptions[name];
    inputSchema.properties[name] = {
      ...(fallback && !("description" in schema) ? { ...schema, description: fallback } : schema),
      ...paramOverrides[name],
    };
  }
  const defaults = Object.fromEntries(
    Object.entries(inputSchema.properties)
      .filter(([, schema]) => schema.default !== undefined)
      .map(([name, schema]) => [name, schema.default]),
  );
  const annotations = toolAnnotations(entry);
  const reminder = untrusted ? untrustedReminder(entry.name) : undefined;

  return {
    name: entry.name,
    title: annotations.title,
    description: describe(entry.description),
    inputSchema,
    annotations,
    checkArguments: argumentChecker(entry.name, inputSchema, hidden),
    execute: async (args, { client, signal, maxResultChars = DEFAULT_MAX_RESULT_CHARS }) => {
      try {
        const sent = callArgs(args, hidden, () => defaults);
        const result = await dispatch(entry, sent, client, { signal });
        const { value, redactions } = redact(transformResult(result, sent));
        const hint = narrowingHint(inputSchema, maxResultChars);
        // The reminder counts toward the limit, so the whole result stays within
        // what toolMeta declares to the client.
        const budget = Math.max(1, maxResultChars - (reminder?.length ?? 0));
        return success(fitToBudget(value, budget, { hint }), redactions, reminder);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failure(`Error calling ${entry.name}: ${message}`, classify(error, signal));
      }
    },
  };
}

/**
 * Withhold credentials from every result, after any per-tool shaping, so no
 * `fields` value and no tool (run_sql can select any span attribute) returns
 * one. See redaction.ts for the rule.
 */
function redact(value: unknown): { value: unknown; redactions: number } {
  const tally = { redactions: 0 };
  return { value: redactCredentials(value, tally), redactions: tally.redactions };
}

// Compact JSON: the model reads it as well as indented, in about a third fewer tokens. It stays
// the first block, alone, so it is still the same object as structuredContent.
function success(fitted: FittedResult, redactions: number, reminder?: string): McpToolResult {
  const content: TextContent[] = [{ type: "text", text: fitted.text }];
  if (reminder !== undefined) content.push({ type: "text", text: reminder });
  return {
    content,
    ...(isPlainObject(fitted.value) ? { structuredContent: fitted.value } : {}),
    report: {
      isError: false,
      resultChars: fitted.text.length,
      truncated: fitted.truncated,
      redactions,
    },
  };
}

function failure(
  text: string,
  report: Pick<McpCallReport, "errorKind" | "httpStatus">,
): McpToolResult {
  return {
    content: [{ type: "text", text }],
    isError: true,
    report: { isError: true, resultChars: text.length, truncated: false, redactions: 0, ...report },
  };
}

/** The error kind of a failed call, from the error's class. */
function classify(
  error: unknown,
  signal: AbortSignal | undefined,
): Pick<McpCallReport, "errorKind" | "httpStatus"> {
  if (error instanceof ApiError) {
    return { errorKind: "api_error", httpStatus: error.status };
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return { errorKind: "timeout" };
  }
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
    return { errorKind: "aborted" };
  }
  if (error instanceof TypeError) {
    // fetch reports an unreachable backend as a TypeError.
    return { errorKind: "network" };
  }
  return { errorKind: "internal" };
}
