/**
 * The tool calls a trace's models made and what its TOOL spans returned: which
 * call a TOOL span answers, and whether a tool message sent back to a model
 * holds what the TOOL span returned.
 */

import { canonical, isObject } from "./messages.js";
import type { SpanLine } from "./span-line.js";
import type { ModelCall } from "./threads.js";
import { parsed, type ResultRef, resultKey } from "./transcript-messages.js";
import type { JsonValue } from "./typesafe-client.js";

const TOOL_ID_KEYS = ["ai.toolCall.id", "tool_call_id", "toolCallId", "tool_use_id", "call_id"];
const TOOL_NAME_KEYS = ["ai.toolCall.name", "tool.name"];

/** What a TOOL span ran and returned. */
export interface ToolRun {
  span: number;
  id?: string;
  /** The names a model may have called the tool by. */
  names: string[];
  args?: JsonValue;
  result?: JsonValue;
  /** Another tool ran it, so it answers no model call. */
  insideTool: boolean;
}

export interface CallMatch {
  call: ModelCall;
  /** What the run and the call share, strongest first. */
  how: "id" | "name-and-args" | "name";
}

function firstString(record: Record<string, JsonValue>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

export function readToolRun(
  span: {
    line: SpanLine;
    input?: JsonValue;
    output?: JsonValue;
    metadata: Record<string, JsonValue>;
  },
  insideTool: boolean,
): ToolRun {
  const { line, metadata } = span;
  const name = firstString(metadata, TOOL_NAME_KEYS);
  const args = span.input ?? metadata["ai.toolCall.args"];
  const result = span.output ?? metadata["ai.toolCall.result"];
  return {
    span: line.index,
    id:
      firstString(metadata, TOOL_ID_KEYS) ??
      (isObject(span.input) ? firstString(span.input, TOOL_ID_KEYS) : undefined),
    // Some SDKs name the span "running tool: get_weather".
    names: name ? [name] : [line.name, ...line.name.split(/[\s:]+/).slice(-1)],
    args: args === undefined ? undefined : parsed(args),
    result: result === undefined || result === null ? undefined : parsed(result),
    insideTool,
  };
}

export class ToolLedger {
  private readonly answered = new Set<ModelCall>();
  /** What the last run for each call id returned. */
  private readonly resultById = new Map<string, string>();
  /** What the runs that answered each thread's calls returned. */
  private readonly resultsByThread = new Map<number, Set<string>>();

  /** `calls` may grow: Threads adds each model output's calls to it. */
  constructor(private readonly calls: readonly ModelCall[]) {}

  /** Records what a tool run returned, and gives the call it answers. */
  answer(run: ToolRun): CallMatch | undefined {
    const match = this.match(run);
    const key = run.result === undefined ? "" : resultKey(run.result);
    const id = match?.call.id ?? run.id;
    if (id !== undefined) this.resultById.set(id, key);
    if (match) {
      this.answered.add(match.call);
      const { thread } = match.call;
      const results = this.resultsByThread.get(thread);
      if (results) results.add(key);
      else this.resultsByThread.set(thread, new Set([key]));
    }
    return match;
  }

  /**
   * Compares the results a model was sent with what the TOOL spans returned.
   * One with a call id is compared with that call's last run only; one without,
   * with every result of the thread's calls. "unknown": no run is known to
   * have answered the call.
   */
  compareReplay(results: ResultRef[], thread: number): "same" | "differs" | "unknown" {
    const same = results.every(({ id, key }) =>
      id !== undefined
        ? this.resultById.get(id) === key
        : this.resultsByThread.get(thread)?.has(key),
    );
    if (same) return "same";
    return results.some(({ id }) => id !== undefined && this.resultById.has(id))
      ? "differs"
      : "unknown";
  }

  /** Only a model call that started before the tool run can have asked for it. */
  private match(run: ToolRun): CallMatch | undefined {
    if (run.insideTool) return undefined;
    const earlier = this.calls.filter((call) => call.span < run.span);
    const open = earlier.filter((call) => !this.answered.has(call));

    if (run.id !== undefined) {
      const sameId = (call: ModelCall) => call.id === run.id;
      // A retry's call is already answered. Matched by name instead, it would
      // take the place of a parallel call to the same tool.
      const call = open.find(sameId) ?? earlier.filter(sameId).at(-1);
      if (call) return { call, how: "id" };
    }
    const named = open.filter((call) => run.names.includes(call.name));
    const args = run.args === undefined ? undefined : canonical(run.args);
    const sameArgs = named.find((call) => call.args === args);
    if (sameArgs) return { call: sameArgs, how: "name-and-args" };
    return named.length > 0 ? { call: named[0], how: "name" } : undefined;
  }
}
