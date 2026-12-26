/**
 * Parsing shared by the detector inputs (judge-input, jev-state and the
 * trace transcript): JSON held in strings, chat messages and their content
 * parts, and the Vercel AI SDK metadata copies of a span's input and output.
 * A leaf module, so its importers never import each other for these.
 */

import type { JsonValue } from "./typesafe-client.js";

/** Vercel AI SDK attributes that hold copies of the span's input or output, and which one. */
export const SDK_COPY_KEYS = new Map<string, "input" | "output">([
  ["ai.prompt", "input"],
  ["ai.prompt.messages", "input"],
  ["ai.response.text", "output"],
  ["ai.response.object", "output"],
  ["ai.response.toolCalls", "output"],
  ["ai.toolCall.args", "input"],
  ["ai.toolCall.result", "output"],
]);
/** Which input copy stands in for an empty input column, most structured first. */
export const INPUT_COPY_PREFERENCE = ["ai.prompt.messages", "ai.toolCall.args", "ai.prompt"];
/** Keys of the Vercel AI SDK prompt object (ai.generateText's input), in reading order. */
export const PROMPT_KEYS = ["system", "prompt", "messages"];
/** A parent's text and its child's count as the same when the shorter is this share of the longer. */
export const SAME_TEXT_MIN_RATIO = 0.9;

/** Parse a string that holds a JSON object, array or string; otherwise keep the text. */
export function parseJsonString(text: string): JsonValue {
  const head = text.trimStart()[0];
  if (head !== "{" && head !== "[" && head !== '"') return text;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

/** Parse JSON held in a string, twice at most: some SDKs store JSON text as a JSON string. */
export function parseDeep(value: unknown): JsonValue {
  let parsed = value as JsonValue;
  for (let i = 0; i < 2 && typeof parsed === "string"; i++) {
    const next = parseJsonString(parsed);
    if (next === parsed) break;
    parsed = next;
  }
  return parsed;
}

export function isObject(value: unknown): value is Record<string, JsonValue> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isMessage(value: unknown): value is Record<string, JsonValue> {
  return isObject(value) && typeof value.role === "string";
}

export function compact(value: JsonValue): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function present(value: unknown): value is string | number {
  return (typeof value === "string" && value !== "") || typeof value === "number";
}

/** Text of one content part: OpenAI, Anthropic and Vercel AI SDK shapes. */
export function partText(part: JsonValue): string {
  if (!isObject(part)) return compact(part);
  if (typeof part.text === "string") return part.text;
  const tool = part.toolName ?? part.name;
  if (part.type === "tool-call" || part.type === "tool_use") {
    return `[tool call] ${compact(tool ?? "")}(${compact(part.args ?? part.input ?? "")})`;
  }
  if (part.type === "tool-result" || part.type === "tool_result") {
    return `[tool result${tool ? ` ${compact(tool)}` : ""}] ${compact(part.result ?? part.output ?? part.content ?? "")}`;
  }
  if (part.type === "image" || part.type === "image_url" || part.type === "file") {
    return `[${part.type}]`;
  }
  return JSON.stringify(part);
}

/** A message as JSON, without the bytes of an OpenTelemetry GenAI `blob` part (an inline file). */
export function messageJson(message: Record<string, JsonValue>): string {
  if (!Array.isArray(message.parts)) return JSON.stringify(message);
  const parts = message.parts.map((part) =>
    isObject(part) && part.type === "blob" && typeof part.content === "string"
      ? { ...part, content: "[blob]" }
      : part,
  );
  return JSON.stringify({ ...message, parts });
}

export function messageText(message: Record<string, JsonValue>): string {
  const { content } = message;
  const pieces: string[] = [];
  if (Array.isArray(content)) pieces.push(...content.map(partText));
  else if (content !== null && content !== undefined) pieces.push(compact(content));
  const calls = message.tool_calls;
  if (Array.isArray(calls)) {
    for (const call of calls) {
      const fn = isObject(call) && isObject(call.function) ? call.function : null;
      pieces.push(
        fn
          ? `[tool call] ${compact(fn.name ?? "")}(${compact(fn.arguments ?? "")})`
          : compact(call),
      );
    }
  }
  const text = pieces.join("\n");
  // No text under `content` or `tool_calls`: a record that happens to have a `role` field, or a
  // message whose body is elsewhere (`parts`, `function_call`). Shown whole, not as empty text.
  return text.trim() ? text : messageJson(message);
}

/** The text a value shows, without JSON shape, so a prompt object and a messages array compare. */
export function plainText(value: JsonValue): string {
  if (Array.isArray(value) && value.length > 0 && value.every(isMessage))
    return value.map(messageText).join("\n");
  if (isMessage(value)) return messageText(value);
  const keys = isObject(value) ? Object.keys(value) : [];
  if (isObject(value) && keys.length > 0 && keys.every((k) => PROMPT_KEYS.includes(k))) {
    return PROMPT_KEYS.filter((k) => value[k] !== undefined && value[k] !== null)
      .map((k) => plainText(value[k]))
      .join("\n");
  }
  return compact(value);
}

export function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function durationText(row: Record<string, unknown>): string | null {
  const ms = timeMs(row.span_end_time) - timeMs(row.span_start_time);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return ms < 1_000 ? `${Math.round(ms)}ms` : `${(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1)}s`;
}

/** A spans-row timestamp in epoch ms; a time without a zone is UTC. NaN when absent or unparsable. */
export function timeMs(value: unknown): number {
  if (typeof value !== "string" || !value) return NaN;
  const iso = value.replace(" ", "T");
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
}

/**
 * What of `text` is not in `other` when the two count as the same text (one
 * contains the other and the shorter is SAME_TEXT_MIN_RATIO of the longer);
 * null when they do not.
 */
export function leftover(text: string, other: string | undefined): string | null {
  if (!other) return null;
  const [short, long] = text.length <= other.length ? [text, other] : [other, text];
  if (short.length < SAME_TEXT_MIN_RATIO * long.length) return null;
  const at = long.indexOf(short);
  if (at < 0) return null;
  if (long === other) return "";
  return [text.slice(0, at), text.slice(at + short.length)]
    .map((piece) => piece.trim())
    .filter(Boolean)
    .join("\n");
}
