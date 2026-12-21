/**
 * Assembles a trace's spans.jsonl (one ClickHouse `spans` row per line) into
 * the conversation its agent had, for a detector judge to read in place of
 * one block per span.
 *
 * A chat agent resends its whole history on every model call, so a span log
 * shows turn 1 once per call. Here the LLM spans' input messages are
 * deduplicated by occurrence count: the k-th copy of a message in one input is
 * new only when its thread has shown fewer than k copies. A replayed history
 * is dropped, a second "Thanks" is kept. A model call joins the thread whose
 * last conversation shares the longest prefix with its input, so a sub-agent
 * counts its own messages.
 *
 * A TOOL span's result follows the call it answers (by call id, then name and
 * arguments, then name, from model calls that started before it), and the
 * copy of that result the agent replays to the model is dropped when it is
 * the same text. A span of any other kind adds a context turn only for text
 * no turn shows, such as a root agent's final answer.
 *
 * Every span keeps a line in the metadata channel (`spans`), so a judge can
 * still cite it by number. Pure, and parses the JSONL once. Returns null when
 * no LLM span's input parses as messages; the caller then renders spans.
 */

import { redactValue } from "@traceroot/core/capture-policy";
import {
  canonical,
  compact,
  durationText,
  INPUT_COPY_PREFERENCE,
  isMessage,
  isObject,
  leftover,
  messageJson,
  parseDeep,
  parseJsonString,
  PROMPT_KEYS,
  present,
  SAME_TEXT_MIN_RATIO,
  timeMs,
} from "./messages.js";
import type { JsonValue } from "./typesafe-client.js";

/**
 * What a turn shows:
 * - "message": a message from an LLM span's input, the first time its thread shows it.
 * - "llm-output": what an LLM span returned.
 * - "tool-result": a TOOL span's output, after the call it answers.
 * - "tool-replay": a tool result as the agent sent it to the model, kept because it is not the
 *   TOOL span's output (an error text the tool span did not record, say).
 * - "span-context": text no other turn shows: a span of another kind, an LLM input that does not
 *   parse as messages, or the tools a model was offered.
 */
export type TurnKind = "message" | "llm-output" | "tool-result" | "tool-replay" | "span-context";

export interface Turn {
  /** The message's role, sanitised; "tool" for a TOOL span's result, "span" for context. */
  role: string;
  text: string;
  /** Number of the span the turn comes from, in start order (from 1), for the judge to cite. */
  span: number;
  label?: string;
  /** The conversation the turn belongs to, numbered from 1; unset on context turns. */
  thread?: number;
  kind: TurnKind;
}

/** One span in the metadata channel: what its block header shows in spans mode. */
export interface SpanLine {
  index: number;
  name: string;
  kind: string;
  model?: string;
  status: string;
  status_message?: string;
  duration?: string;
  tokens?: number;
  cost?: number;
  /** Number of the parent span. */
  parent?: number;
  git_source_file?: string;
  git_source_line?: string;
  git_source_function?: string;
}

export interface TranscriptStats {
  span_count: number;
  skipped_lines: number;
  llm_spans: number;
  /** LLM spans with an input that does not parse as messages; shown as context. */
  llm_spans_unparsed: number;
  turns: number;
  threads: number;
  replayed_messages_dropped: number;
  /** Inputs and outputs of an LLM span read from its LLM child instead. */
  parent_child_copies_collapsed: number;
  /** System prompts shown as a change against the thread's previous one. */
  system_prompts_changed: number;
  tool_results_by_id: number;
  tool_results_by_name_and_args: number;
  tool_results_by_name: number;
  /** TOOL spans run by the agent's code, with no model call asking for them. */
  tool_results_unmatched: number;
  /** TOOL spans run inside another TOOL span: the outer tool's work, not a model's call. */
  tool_results_inside_tool: number;
  tool_results_deduped_against_replay: number;
  /** Spans of other kinds (and unparsed LLM inputs) with text no other turn shows. */
  spans_rendered_as_turns: number;
}

export interface TraceTranscript {
  trace_id: string | null;
  turns: Turn[];
  spans: SpanLine[];
  stats: TranscriptStats;
}

/** Same depth at which the shared redaction withholds a value; deeper would overflow the stack. */
const MAX_NESTING = 256;
const TOO_DEEP = "(value nested too deep to show)";
const ROLE_PATTERN = /^[a-z_-]{1,20}$/;
const TOOL_ID_KEYS = ["ai.toolCall.id", "tool_call_id", "toolCallId", "tool_use_id", "call_id"];
const TOOL_NAME_KEYS = ["ai.toolCall.name", "tool.name"];

/** Builds a span's metadata-channel line from its spans row. */
export function spanLine(
  row: Record<string, unknown>,
  index: number,
  indexById: Map<string, number>,
): SpanLine {
  const line: SpanLine = {
    index,
    name: present(row.name) ? String(row.name) : "(unnamed)",
    kind: present(row.span_kind) ? String(row.span_kind) : "SPAN",
    status: present(row.status) ? String(row.status) : "OK",
  };
  if (present(row.model_name)) line.model = String(row.model_name);
  if (present(row.status_message)) line.status_message = String(row.status_message);
  const duration = durationText(row);
  if (duration) line.duration = duration;
  if (present(row.total_tokens) && Number(row.total_tokens) > 0)
    line.tokens = Number(row.total_tokens);
  if (present(row.cost) && Number(row.cost) > 0) line.cost = Number(row.cost);
  const parent =
    typeof row.parent_span_id === "string" ? indexById.get(row.parent_span_id) : undefined;
  if (parent !== undefined) line.parent = parent;
  for (const column of ["git_source_file", "git_source_line", "git_source_function"] as const) {
    if (present(row[column])) line[column] = String(row[column]);
  }
  return line;
}

/** `[n] name · KIND · model · STATUS · duration · tokens · $cost · parent [m]`, as in spans mode. */
export function formatSpanHeader(line: SpanLine): string {
  const parts = [`[${line.index}] ${line.name}`, line.kind];
  if (line.model !== undefined) parts.push(line.model);
  parts.push(line.status);
  if (line.duration !== undefined) parts.push(line.duration);
  if (line.tokens !== undefined) parts.push(`${line.tokens} tokens`);
  if (line.cost !== undefined) parts.push(`$${line.cost}`);
  if (line.parent !== undefined) parts.push(`parent [${line.parent}]`);
  return parts.join(" · ");
}

/** The header plus the status message and the git source, on one line. */
export function formatSpanLine(line: SpanLine): string {
  const parts = [formatSpanHeader(line)];
  if (line.status_message !== undefined)
    parts.push(`status message: ${line.status_message.replace(/\s+/g, " ").trim()}`);
  const source = [line.git_source_file, line.git_source_line].filter(Boolean).join(":");
  const fn = line.git_source_function;
  if (source || fn) parts.push(`source: ${[source, fn && `(${fn})`].filter(Boolean).join(" ")}`);
  return parts.join(" · ");
}

/** A tool call an assistant message makes; `args` is the canonical arguments. */
interface CallRef {
  id?: string;
  name: string;
  args: string;
}

/** A tool result a message carries back to the model. */
interface ResultRef {
  id?: string;
  key: string;
}

/** A message as the transcript reads it. `key` is role + whitespace-normalised body. */
interface Msg {
  role: string;
  text: string;
  key: string;
  calls: CallRef[];
  results: ResultRef[];
  /** Nothing but tool results: a replay that can be checked against the TOOL spans. */
  resultsOnly: boolean;
  /** No body at all (an empty assistant message): nothing to show. */
  empty: boolean;
}

/** One piece of a message body: what is shown, and what identifies it for deduplication. */
interface Piece {
  show: string;
  key: string;
  call?: CallRef;
  result?: ResultRef;
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sanitizeRole(role: unknown): string {
  const lower = typeof role === "string" ? role.toLowerCase() : "";
  return ROLE_PATTERN.test(lower) ? lower : "unknown";
}

/** True when the value nests deeper than MAX_NESTING; a loop, so the check can't overflow either. */
function tooDeep(value: JsonValue): boolean {
  const stack: [JsonValue, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [next, depth] = stack.pop()!;
    if (depth > MAX_NESTING) return true;
    if (next === null || typeof next !== "object") continue;
    for (const child of Object.values(next)) {
      if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return false;
}

/** parseDeep, with a value too deep to walk replaced by a marker: canonical and JSON.stringify recurse. */
function parsed(value: unknown): JsonValue {
  const result = parseDeep(value);
  return tooDeep(result) ? TOO_DEEP : result;
}

function firstString(record: Record<string, JsonValue>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

/** A result's value without its wrappers, so a TOOL span's output and its replay compare. */
function resultValue(value: JsonValue): JsonValue {
  let result = parsed(value);
  // The AI SDK wraps a replayed result as { type: "json" | "text", value }.
  if (isObject(result) && (result.type === "json" || result.type === "text") && "value" in result)
    result = parsed(result.value);
  // Anthropic and MCP results are lists of text parts.
  if (
    Array.isArray(result) &&
    result.length > 0 &&
    result.every((part) => isObject(part) && typeof part.text === "string")
  )
    result = parsed(result.map((part) => (part as Record<string, JsonValue>).text).join("\n"));
  return result;
}

function resultKey(value: JsonValue): string {
  const result = resultValue(value);
  return typeof result === "string" ? squash(result) : canonical(result);
}

function callPiece(name: JsonValue, rawArgs: JsonValue, id: JsonValue): Piece {
  const callName = compact(name ?? "");
  const args = parsed(rawArgs ?? "");
  const call: CallRef = { name: callName, args: canonical(args) };
  if (typeof id === "string" && id) call.id = id;
  return {
    show: `[tool call] ${callName}(${compact(rawArgs ?? "")})`,
    key: `[tool call] ${callName}(${call.args})`,
    call,
  };
}

function resultPiece(name: JsonValue, value: JsonValue, id: JsonValue): Piece {
  const tool = typeof name === "string" && name ? ` ${name}` : "";
  const result: ResultRef = { key: resultKey(value ?? "") };
  if (typeof id === "string" && id) result.id = id;
  return {
    show: `[tool result${tool}] ${compact(value ?? "")}`,
    key: `[tool result] ${result.key}`,
    result,
  };
}

/**
 * One content part: OpenAI, Anthropic, Vercel AI SDK and OpenTelemetry GenAI
 * shapes. Images and files are keyed on their content, so two different
 * images are two messages.
 */
function partPiece(part: JsonValue): Piece {
  if (!isObject(part)) return { show: compact(part), key: compact(part) };
  const { type } = part;
  if (
    type === "tool-call" ||
    type === "tool_use" ||
    type === "tool_call" ||
    type === "function_call"
  )
    return callPiece(
      part.toolName ?? part.name,
      part.args ?? part.input ?? part.arguments,
      part.toolCallId ?? part.id ?? part.call_id,
    );
  if (
    type === "tool-result" ||
    type === "tool_result" ||
    type === "tool_call_response" ||
    type === "function_call_output"
  )
    return resultPiece(
      part.toolName ?? part.name,
      part.result ?? part.output ?? part.content ?? part.response,
      part.toolCallId ?? part.tool_use_id ?? part.id ?? part.call_id,
    );
  if (typeof part.text === "string") return { show: part.text, key: part.text };
  if (type === "text" && typeof part.content === "string")
    return { show: part.content, key: part.content };
  if (typeof type === "string" && /image|file|blob|audio/.test(type))
    return { show: `[${type}]`, key: canonical(part) };
  return { show: JSON.stringify(part), key: canonical(part) };
}

function toMsg(role: string, pieces: Piece[], fallback: Record<string, JsonValue>): Msg {
  const calls: CallRef[] = [];
  const results: ResultRef[] = [];
  for (const piece of pieces) {
    if (piece.call) calls.push(piece.call);
    if (piece.result) results.push(piece.result);
  }
  const text = pieces.map((piece) => piece.show).join("\n");
  const body = text.trim() ? pieces.map((piece) => piece.key).join("\n") : "";
  return {
    role,
    // A message whose body is somewhere no shape here reads is shown whole, not as empty text.
    text: text.trim() ? text : messageJson(fallback),
    key: `${role}\u0000${body ? squash(body) : canonical(fallback)}`,
    calls,
    results,
    resultsOnly: results.length > 0 && pieces.every((piece) => piece.result),
    empty: false,
  };
}

/** Keys that say nothing about what a message holds. */
const ENVELOPE_KEYS = new Set(["role", "name", "index", "finish_reason"]);

function blank(value: JsonValue): boolean {
  return value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** A chat message, or a role-less Responses API item (a function call or its output). */
function readMessage(item: JsonValue): Msg | null {
  if (!isObject(item)) return null;
  if (typeof item.role !== "string") {
    if (item.type === "function_call" || item.type === "function_call_output")
      return readMessage({
        role: item.type === "function_call" ? "assistant" : "tool",
        content: [item],
      });
    return null;
  }
  const role = sanitizeRole(item.role);
  const pieces: Piece[] = [];
  const { content } = item;
  if (Array.isArray(content)) {
    for (const part of content) pieces.push(partPiece(part));
  } else if (typeof content === "string") {
    if (content) pieces.push({ show: content, key: content });
  } else if (content !== null && content !== undefined) {
    pieces.push({ show: compact(content), key: canonical(content) });
  }
  if (Array.isArray(item.parts)) {
    for (const part of item.parts) pieces.push(partPiece(part));
  }
  if (Array.isArray(item.tool_calls)) {
    for (const call of item.tool_calls) {
      const fn = isObject(call) && isObject(call.function) ? call.function : null;
      pieces.push(
        fn && isObject(call)
          ? callPiece(fn.name, fn.arguments, call.id)
          : { show: compact(call), key: canonical(call) },
      );
    }
  }
  if (isObject(item.function_call))
    pieces.push(callPiece(item.function_call.name, item.function_call.arguments, null));
  const msg = toMsg(role, pieces, item);
  msg.empty =
    !pieces.some((piece) => piece.show.trim()) &&
    Object.entries(item).every(([key, value]) => ENVELOPE_KEYS.has(key) || blank(value));
  // An OpenAI tool message: the whole content is the result.
  const id = item.tool_call_id ?? item.toolCallId;
  if (role === "tool" && msg.results.length === 0 && content !== undefined && content !== null) {
    msg.results.push(
      typeof id === "string" && id ? { id, key: resultKey(content) } : { key: resultKey(content) },
    );
    msg.resultsOnly = msg.calls.length === 0;
  }
  return msg;
}

function readMessages(items: JsonValue[]): Msg[] | null {
  const messages: Msg[] = [];
  for (const item of items) {
    // A Responses API reasoning item is the model's hidden state, not a message it was sent.
    if (isObject(item) && item.type === "reasoning" && typeof item.role !== "string") continue;
    const msg = readMessage(item);
    if (!msg) return null;
    messages.push(msg);
  }
  return messages;
}

function textMsg(role: string, text: string): Msg {
  return toMsg(role, [{ show: text, key: text }], { role });
}

function toolNames(tools: JsonValue): string[] {
  const names: string[] = [];
  const list = parsed(tools);
  if (!Array.isArray(list)) return names;
  for (const raw of list) {
    const tool = parsed(raw);
    if (!isObject(tool)) continue;
    const name = isObject(tool.function) ? tool.function.name : tool.name;
    if (typeof name === "string" && name && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * The messages an LLM span was sent: a messages array, a request body (its
 * system prompt and tool names kept, model and parameters dropped), or the
 * AI SDK prompt object. Null when the input is none of these.
 */
function inputMessages(value: JsonValue): { messages: Msg[]; tools: string[] } | null {
  if (typeof value === "string")
    return value ? { messages: [textMsg("user", value)], tools: [] } : null;
  if (Array.isArray(value)) {
    const messages = value.length > 0 ? readMessages(value) : null;
    return messages && { messages, tools: [] };
  }
  if (!isObject(value)) return null;
  if (typeof value.role === "string") {
    const msg = readMessage(value);
    return msg && { messages: [msg], tools: [] };
  }
  const list = Array.isArray(value.messages)
    ? value.messages
    : Array.isArray(value.input)
      ? value.input
      : typeof value.input === "string"
        ? [{ role: "user", content: value.input }]
        : null;
  const keys = Object.keys(value);
  const promptObject = keys.length > 0 && keys.every((k) => PROMPT_KEYS.includes(k));
  if (!list && !promptObject) return null;
  const messages: Msg[] = [];
  const system = value.system ?? value.instructions;
  if (system !== undefined && system !== null && system !== "") {
    const msg = readMessage({ role: "system", content: system });
    if (msg) messages.push(msg);
  }
  if (promptObject && typeof value.prompt === "string" && value.prompt)
    messages.push(textMsg("user", value.prompt));
  if (list) {
    const read = readMessages(list);
    if (!read) return null;
    for (const msg of read) messages.push(msg);
  }
  return messages.length > 0 ? { messages, tools: toolNames(value.tools ?? null) } : null;
}

/**
 * What an LLM span returned, as assistant messages: a provider response
 * (`choices[].message`, a Responses API `output` list), a message or a list
 * of them, or plain text. Any other value is one assistant message showing it.
 */
function outputMessages(value: JsonValue): Msg[] {
  if (typeof value === "string") return value.trim() ? [textMsg("assistant", value)] : [];
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const messages = readMessages(value);
    if (messages) return messages;
  } else if (isObject(value)) {
    if (Array.isArray(value.choices)) {
      const messages: Msg[] = [];
      for (const choice of value.choices) {
        if (!isObject(choice)) continue;
        const message = isObject(choice.message) ? choice.message : null;
        const msg = message
          ? readMessage({ role: "assistant", ...message })
          : typeof choice.text === "string"
            ? textMsg("assistant", choice.text)
            : null;
        if (msg) messages.push(msg);
      }
      if (messages.length > 0) return messages;
    }
    if (Array.isArray(value.output)) {
      const messages: Msg[] = [];
      for (const item of value.output) {
        const msg = readMessage(item);
        if (msg) messages.push(msg);
      }
      if (messages.length > 0) return messages;
    }
    if (isMessage(value)) {
      const msg = readMessage(value);
      if (msg) return [msg];
    }
  }
  return [toMsg("assistant", [{ show: compact(value), key: canonical(value) }], {})];
}

/** The AI SDK splits a response across ai.response.text and ai.response.toolCalls; one message here. */
function sdkOutput(metadata: Record<string, JsonValue>): Msg[] {
  const parts: JsonValue[] = [];
  const text = metadata["ai.response.text"];
  const object = metadata["ai.response.object"];
  if (typeof text === "string" && text) parts.push({ type: "text", text });
  else if (object !== undefined && object !== null && object !== "")
    parts.push({ type: "text", text: compact(parsed(object)) });
  const calls = parsed(metadata["ai.response.toolCalls"] ?? null);
  if (Array.isArray(calls)) {
    for (const call of calls) if (isObject(call)) parts.push({ ...call, type: "tool-call" });
  }
  if (parts.length === 0) return [];
  const msg = readMessage({ role: "assistant", content: parts });
  return msg ? [msg] : [];
}

/** What a span holds, parsed once. */
interface SpanData {
  line: SpanLine;
  input?: JsonValue;
  output?: JsonValue;
  metadata: Record<string, JsonValue>;
  start: number;
  end: number;
}

function column(value: unknown, redact: boolean): JsonValue | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const result = parsed(value);
  // Redacted while still structured, so a credential-shaped key blanks its value.
  return redact ? (redactValue(result) as JsonValue) : result;
}

/** An LLM span's input, or the AI SDK copy that stands in for an empty input column. */
function llmInput(span: SpanData): JsonValue | undefined {
  if (span.input !== undefined) return span.input;
  for (const key of INPUT_COPY_PREFERENCE) {
    const raw = span.metadata[key];
    const value = raw === undefined || raw === null ? null : parsed(raw);
    if (value !== null && value !== "" && !(Array.isArray(value) && !value.length)) return value;
  }
  return undefined;
}

/** Shared head and tail of two system prompts; null when they share less than SAME_TEXT_MIN_RATIO. */
function changedPart(text: string, previous: string): { was: string; now: string } | null {
  const max = Math.min(text.length, previous.length);
  let head = 0;
  while (head < max && text[head] === previous[head]) head++;
  let tail = 0;
  while (tail < max - head && text[text.length - 1 - tail] === previous[previous.length - 1 - tail])
    tail++;
  if (head + tail < SAME_TEXT_MIN_RATIO * Math.max(text.length, previous.length)) return null;
  // Out to whole words, so "10:01" → "10:02" reads as that, not "1" → "2".
  while (head > 0 && !/\s/.test(text[head - 1])) head--;
  while (tail > 0 && !/\s/.test(text[text.length - tail])) tail--;
  return {
    was: previous.slice(head, previous.length - tail).trim(),
    now: text.slice(head, text.length - tail).trim(),
  };
}

interface Thread {
  id: number;
  /** Keys of the thread's last input plus its output: what the next call replays. */
  seq: string[];
  /** Copies of each message the thread has shown. */
  counts: Map<string, number>;
  system?: string;
  tools?: string;
}

interface OpenCall extends CallRef {
  span: number;
  thread: number;
  matched: boolean;
}

export function buildTraceTranscript(
  spansJsonl: string,
  opts?: { redact?: boolean },
): TraceTranscript | null {
  const redact = opts?.redact ?? false;
  const rows: Record<string, unknown>[] = [];
  let skippedLines = 0;
  for (const line of spansJsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row: unknown = JSON.parse(line);
      if (isObject(row)) rows.push(row);
      else skippedLines++;
    } catch {
      skippedLines++;
    }
  }
  const traceId = rows.find((row) => typeof row.trace_id === "string")?.trace_id;

  const indexById = new Map<string, number>();
  rows.forEach((row, i) => {
    if (typeof row.span_id === "string") indexById.set(row.span_id, i + 1);
  });
  const spans: SpanData[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const line = spanLine(row, i + 1, indexById);
    if (redact && line.status_message !== undefined)
      line.status_message = String(redactValue(line.status_message));
    const rawMetadata =
      typeof row.metadata === "string" ? parseJsonString(row.metadata) : row.metadata;
    const metadata = isObject(rawMetadata) ? column(rawMetadata, redact) : undefined;
    spans.push({
      line,
      input: column(row.input, redact),
      output: column(row.output, redact),
      metadata: isObject(metadata) ? metadata : {},
      start: timeMs(row.span_start_time),
      end: timeMs(row.span_end_time),
    });
    rows[i] = {};
  }

  const stats: TranscriptStats = {
    span_count: spans.length,
    skipped_lines: skippedLines,
    llm_spans: 0,
    llm_spans_unparsed: 0,
    turns: 0,
    threads: 0,
    replayed_messages_dropped: 0,
    parent_child_copies_collapsed: 0,
    system_prompts_changed: 0,
    tool_results_by_id: 0,
    tool_results_by_name_and_args: 0,
    tool_results_by_name: 0,
    tool_results_unmatched: 0,
    tool_results_inside_tool: 0,
    tool_results_deduped_against_replay: 0,
    spans_rendered_as_turns: 0,
  };

  // LLM spans' messages, read once.
  const llm = new Map<number, { input: ReturnType<typeof inputMessages>; output: Msg[] }>();
  for (const span of spans) {
    if (span.line.kind !== "LLM") continue;
    stats.llm_spans++;
    const input = llmInput(span);
    llm.set(span.line.index, {
      input: input === undefined ? null : inputMessages(input),
      output: span.output !== undefined ? outputMessages(span.output) : sdkOutput(span.metadata),
    });
  }

  // A parent LLM span (ai.generateText) whose input or output is its LLM child's
  // (doGenerate) is read from the child, so the child's turns come in order.
  const sideText = (messages: Msg[] | undefined) =>
    squash((messages ?? []).map((m) => m.text).join("\n"));
  const readFrom = new Map<number, { input?: number; output?: number }>();
  for (const span of spans) {
    const parent = span.line.parent;
    const child = llm.get(span.line.index);
    const own = parent !== undefined ? llm.get(parent) : undefined;
    if (!child || !own || parent === undefined) continue;
    const from = readFrom.get(parent) ?? {};
    if (from.input === undefined && own.input && child.input) {
      const text = sideText(own.input.messages);
      if (text && leftover(text, sideText(child.input.messages)) === "") {
        from.input = span.line.index;
        stats.parent_child_copies_collapsed++;
      }
    }
    if (from.output === undefined && own.output.length > 0) {
      const text = sideText(own.output);
      if (text && leftover(text, sideText(child.output)) === "") {
        from.output = span.line.index;
        stats.parent_child_copies_collapsed++;
      }
    }
    readFrom.set(parent, from);
  }

  // `shown` is what context is checked against; `slots` is the order turns are read in, with a
  // place kept for a context input that is only checked once its span has ended.
  const slots: (Turn | null)[] = [];
  const shown: Turn[] = [];
  const shownTexts: string[] = [];
  const pendingInputs = new Map<number, number>();
  const shownKeys = new Set<string>();
  const contextSpans = new Set<number>();
  const threads: Thread[] = [];
  const threadOf = new Map<number, Thread>();
  const calls: OpenCall[] = [];
  const toolResults: { callId?: string; key: string }[] = [];
  let parsedInputs = 0;

  const show = (turn: Turn) => {
    shown.push(turn);
    shownTexts.push(squash(turn.text));
  };
  const addTurn = (turn: Turn) => {
    slots.push(turn);
    show(turn);
  };
  const newThread = (): Thread => {
    const thread: Thread = { id: threads.length + 1, seq: [], counts: new Map() };
    threads.push(thread);
    return thread;
  };
  /**
   * The thread whose last conversation shares the longest prefix with `messages` (one message at
   * least). A system prompt that only changed a little still matches, so the change is shown
   * against the thread's previous prompt.
   */
  const pickThread = (messages: Msg[]): Thread => {
    let best: Thread | undefined;
    let bestLength = 0;
    for (const thread of threads) {
      let n = 0;
      while (n < messages.length && n < thread.seq.length) {
        const msg = messages[n];
        const same =
          msg.key === thread.seq[n] ||
          (msg.role === "system" &&
            thread.seq[n].startsWith("system\u0000") &&
            thread.system !== undefined &&
            changedPart(msg.text, thread.system) !== null);
        if (!same) break;
        n++;
      }
      if (n > bestLength) [best, bestLength] = [thread, n];
    }
    return best ?? newThread();
  };

  /** Text of `value` that no turn shows yet, as a context turn; null when every turn of it is shown. */
  const contextTurn = (span: SpanData, value: JsonValue, label: string): Turn | null => {
    let text: string;
    const asMessages = typeof value === "string" ? null : inputMessages(value);
    if (asMessages) {
      const unseen = asMessages.messages.filter((m) => !shownKeys.has(m.key));
      if (unseen.length === 0) return null;
      text = unseen.map((m) => `${m.role}: ${m.text}`).join("\n");
    } else {
      text = compact(value);
      const flat = squash(text);
      if (!flat) return null;
      for (let i = shownTexts.length - 1; i >= 0; i--) {
        const rest = leftover(flat, shownTexts[i]);
        if (rest === null) continue;
        if (!rest) return null;
        text = rest;
        label = `${label}, beyond what [${shown[i].span}] shows`;
        break;
      }
    }
    contextSpans.add(span.line.index);
    return { role: "span", text, span: span.line.index, label, kind: "span-context" };
  };
  const addContext = (span: SpanData, value: JsonValue, label: string) => {
    const turn = contextTurn(span, value, label);
    if (turn) addTurn(turn);
  };
  /**
   * A span's input keeps its place in the order, but is checked against the turns once the span
   * has ended: an agent's input is usually the user message its first model call shows next.
   */
  const readContext = (span: SpanData, end: boolean) => {
    const { index, kind, name } = span.line;
    if (!end) {
      if (span.input !== undefined) pendingInputs.set(index, slots.push(null) - 1);
      return;
    }
    const slot = pendingInputs.get(index);
    if (slot !== undefined && span.input !== undefined) {
      const turn = contextTurn(span, span.input, `${name} · ${kind} input`);
      if (turn) {
        slots[slot] = turn;
        show(turn);
      }
    }
    if (span.output !== undefined) addContext(span, span.output, `${name} · ${kind} output`);
  };

  const readInput = (span: SpanData) => {
    const index = span.line.index;
    if (readFrom.get(index)?.input !== undefined) return;
    const input = llm.get(index)?.input;
    if (!input) {
      const raw = llmInput(span);
      if (raw === undefined) return;
      stats.llm_spans_unparsed++;
      addContext(span, raw, `${span.line.name} · LLM input (not parsed as messages)`);
      return;
    }
    parsedInputs++;
    const keys = input.messages.map((m) => m.key);
    const thread = pickThread(input.messages);
    threadOf.set(index, thread);
    const tools = input.tools.join(", ");
    if (tools && tools !== thread.tools) {
      thread.tools = tools;
      addTurn({
        role: "span",
        text: tools,
        span: index,
        label: "tools available",
        thread: thread.id,
        kind: "span-context",
      });
    }
    const local = new Map<string, number>();
    for (const msg of input.messages) {
      if (msg.empty) continue;
      const copy = (local.get(msg.key) ?? 0) + 1;
      local.set(msg.key, copy);
      const previousSystem = msg.role === "system" ? thread.system : undefined;
      if (msg.role === "system") thread.system = msg.text;
      if (copy <= (thread.counts.get(msg.key) ?? 0)) {
        stats.replayed_messages_dropped++;
        continue;
      }
      thread.counts.set(msg.key, copy);
      shownKeys.add(msg.key);
      const turn: Turn = {
        role: msg.role,
        text: msg.text,
        span: index,
        thread: thread.id,
        kind: "message",
      };
      // A prompt that differs from the last one by a timestamp or an id shows only the change.
      const change = previousSystem !== undefined ? changedPart(msg.text, previousSystem) : null;
      if (change) {
        stats.system_prompts_changed++;
        turn.text = `(system prompt changed; the rest is as before)\nwas: ${change.was}\nnow: ${change.now}`;
      }
      if (msg.resultsOnly) {
        // A replayed tool result is shown once, at its TOOL span, unless the model was sent other text.
        const same = msg.results.every((r) =>
          toolResults.some((t) => t.key === r.key && (!r.id || !t.callId || t.callId === r.id)),
        );
        if (same) {
          stats.tool_results_deduped_against_replay += msg.results.length;
          continue;
        }
        if (
          msg.results.some((r) => toolResults.some((t) => r.id !== undefined && t.callId === r.id))
        ) {
          turn.kind = "tool-replay";
          turn.label = "tool result as sent to model";
        }
      }
      addTurn(turn);
    }
    thread.seq = keys;
  };

  const readOutput = (span: SpanData) => {
    const index = span.line.index;
    const from = readFrom.get(index);
    if (from?.output !== undefined) return;
    const output = llm.get(index)?.output ?? [];
    if (output.length === 0) return;
    const thread =
      threadOf.get(index) ??
      (from?.input !== undefined ? threadOf.get(from.input) : undefined) ??
      newThread();
    for (const msg of output) {
      if (msg.empty) continue;
      thread.counts.set(msg.key, (thread.counts.get(msg.key) ?? 0) + 1);
      thread.seq.push(msg.key);
      shownKeys.add(msg.key);
      addTurn({
        role: msg.role,
        text: msg.text,
        span: index,
        thread: thread.id,
        kind: "llm-output",
      });
      for (const call of msg.calls)
        calls.push({ ...call, span: index, thread: thread.id, matched: false });
    }
  };

  const readTool = (span: SpanData) => {
    const index = span.line.index;
    const { metadata } = span;
    const inputRecord = isObject(span.input) ? span.input : {};
    const id = firstString(metadata, TOOL_ID_KEYS) ?? firstString(inputRecord, TOOL_ID_KEYS);
    const metaName = firstString(metadata, TOOL_NAME_KEYS);
    const names = metaName ? [metaName] : [span.line.name, span.line.name.split(/[\s:]+/).pop()!];
    const rawArgs = span.input ?? metadata["ai.toolCall.args"];
    const args = rawArgs === undefined ? undefined : canonical(parsed(rawArgs));
    const rawResult = span.output ?? metadata["ai.toolCall.result"];
    const result = rawResult === undefined || rawResult === null ? undefined : parsed(rawResult);

    const parent = span.line.parent !== undefined ? spans[span.line.parent - 1].line : undefined;
    // A tool that another tool runs answers that tool, so it never takes a model's call.
    const insideTool = parent?.kind === "TOOL";
    // Only a call from a model call that started before this span can be the one it answers.
    const open = insideTool ? [] : calls.filter((c) => !c.matched && c.span < index);
    let call = id !== undefined ? open.find((c) => c.id === id) : undefined;
    if (insideTool) stats.tool_results_inside_tool++;
    else if (call) stats.tool_results_by_id++;
    else if ((call = open.find((c) => names.includes(c.name) && c.args === args)))
      stats.tool_results_by_name_and_args++;
    else if ((call = open.find((c) => names.includes(c.name)))) stats.tool_results_by_name++;
    else stats.tool_results_unmatched++;

    const output =
      result !== undefined
        ? compact(result)
        : `(no output)${span.line.status_message ? ` error: ${span.line.status_message}` : ""}`;
    const turn: Turn = { role: "tool", text: output, span: index, kind: "tool-result" };
    if (call) {
      call.matched = true;
      turn.thread = call.thread;
      turn.label = `${call.name} result, for the call in [${call.span}]`;
    } else {
      // No call shows what it was asked, so the result carries its own input.
      if (rawArgs !== undefined)
        turn.text = `input: ${compact(parsed(rawArgs))}\noutput: ${output}`;
      // Said plainly: the agent's own code ran it, which is not by itself a problem.
      turn.label =
        insideTool && parent
          ? `${names[0]} result, called inside [${parent.index}] ${parent.name}`
          : `${names[0]} result, not requested by a model call` +
            (parent ? `; called by [${parent.index}] ${parent.name}` : "");
    }
    toolResults.push({
      callId: call?.id ?? id,
      key: result === undefined ? "" : resultKey(result),
    });
    addTurn(turn);
  };

  // Inputs are read at a span's start and outputs at its end, so a parent's
  // answer follows its children's work. At the same instant, spans that end
  // come before spans that start, and a span's own start before its own end.
  const timed = spans.every((s) => Number.isFinite(s.start) && Number.isFinite(s.end));
  const events: { at: number; phase: number; order: number; end: boolean; span: SpanData }[] = [];
  for (const span of spans) {
    const i = span.line.index;
    const start = timed ? span.start : i;
    const end = timed ? span.end : i;
    events.push({ at: start, phase: 1, order: 2 * i, end: false, span });
    if (end > start) events.push({ at: end, phase: 0, order: -i, end: true, span });
    else events.push({ at: start, phase: 1, order: 2 * i + 1, end: true, span });
  }
  events.sort((a, b) => a.at - b.at || a.phase - b.phase || a.order - b.order);

  for (const { end, span } of events) {
    const { kind } = span.line;
    if (kind === "LLM") {
      if (end) readOutput(span);
      else readInput(span);
    } else if (kind === "TOOL") {
      if (end) readTool(span);
    } else {
      readContext(span, end);
    }
  }

  if (parsedInputs === 0) return null;
  const turns = slots.filter((turn): turn is Turn => turn !== null);
  stats.turns = turns.length;
  stats.threads = threads.length;
  stats.spans_rendered_as_turns = contextSpans.size;
  return {
    trace_id: typeof traceId === "string" ? traceId : null,
    turns,
    spans: spans.map((s) => s.line),
    stats,
  };
}
