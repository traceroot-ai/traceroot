/**
 * How the trace transcript reads messages: a chat message, a content part, a
 * request body and a provider response, each normalised to the role, the text
 * a judge reads, and a key that identifies the message for deduplication
 * (role + whitespace-normalised body, with tool calls and results by name,
 * arguments and content rather than by their wrappers). Images and files key
 * on their content.
 *
 * Read only by trace-transcript.ts. The spans-mode renderer keeps its own
 * messageText (messages.ts), so its output does not change with these shapes.
 */

import {
  canonical,
  compact,
  isMessage,
  isObject,
  messageJson,
  parseDeep,
  PROMPT_KEYS,
} from "./messages.js";
import type { JsonValue } from "./typesafe-client.js";

/** Same depth at which the shared redaction withholds a value; deeper would overflow the stack. */
const MAX_NESTING = 256;
const TOO_DEEP = "(value nested too deep to show)";
const ROLE_PATTERN = /^[a-z_-]{1,20}$/;

/** A tool call an assistant message makes; `args` is the canonical arguments. */
export interface CallRef {
  id?: string;
  name: string;
  args: string;
}

/** A tool result a message carries back to the model. */
export interface ResultRef {
  id?: string;
  key: string;
}

/** A message as the transcript reads it. `key` is role + whitespace-normalised body. */
export interface Msg {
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

export function squash(text: string): string {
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
export function parsed(value: unknown): JsonValue {
  const result = parseDeep(value);
  return tooDeep(result) ? TOO_DEEP : result;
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

export function resultKey(value: JsonValue): string {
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

/**
 * The tools a request offered, one `name: description` line each. The
 * description is kept because it can be what grounds the model's answer (a
 * refund tool that "refunds to the original payment method").
 */
function toolLines(tools: JsonValue): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  const list = parsed(tools);
  if (!Array.isArray(list)) return lines;
  for (const raw of list) {
    const tool = parsed(raw);
    if (!isObject(tool)) continue;
    const spec = isObject(tool.function) ? tool.function : tool;
    const name = spec.name;
    if (typeof name !== "string" || !name || seen.has(name)) continue;
    seen.add(name);
    const description =
      typeof spec.description === "string" ? spec.description.replace(/\s+/g, " ").trim() : "";
    lines.push(description ? `${name}: ${description}` : name);
  }
  return lines;
}

/**
 * The messages an LLM span was sent: a messages array, a request body (its
 * system prompt and tools kept, model and parameters dropped), or the
 * AI SDK prompt object. Null when the input is none of these.
 */
export function inputMessages(value: JsonValue): { messages: Msg[]; tools: string[] } | null {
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
  return messages.length > 0 ? { messages, tools: toolLines(value.tools ?? null) } : null;
}

/**
 * What an LLM span returned, as assistant messages: a provider response
 * (`choices[].message`, a Responses API `output` list), a message or a list
 * of them, or plain text. Any other value is one assistant message showing it.
 */
export function outputMessages(value: JsonValue): Msg[] {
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
export function sdkOutput(metadata: Record<string, JsonValue>): Msg[] {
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
