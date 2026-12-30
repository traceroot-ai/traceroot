import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { publicErrorMessage } from "@traceroot/core/public-error";

/** What pi-ai throws when a provider ends a reply as failed and gives no message. */
const PI_AI_NO_REASON = "An unknown error occurred";

export const NO_REASON_ERROR =
  "The model provider ended this reply without giving a reason. It may have declined the request. " +
  "Try again, or rephrase your message.";

/** A failed reply with no error text, or with pi-ai's text for none. */
export function endedWithoutReason(message: { stopReason?: string; errorMessage?: unknown }) {
  return (
    message.stopReason === "error" &&
    (!message.errorMessage || message.errorMessage === PI_AI_NO_REASON)
  );
}

/**
 * A failed model call is an assistant message with stopReason "error" whose
 * errorMessage is the provider's raw text (multi-line, with request detail).
 * pi-agent-core carries that message on several events, not only message_end,
 * so the browser-bound copy of every event is cleaned here, in one place.
 *
 * Any assistant message that carries error text is cleaned, whatever its
 * stopReason: an aborted run's message gets the raw text of the error that
 * interrupted it too. A reply the provider ended without a reason gets
 * NO_REASON_ERROR, unless explainNoReason is off; any other failed message
 * with no text, or an empty one, gets the public fallback. Either way the
 * chat shows the same non-empty text a reload and the run's result carry. An
 * aborted or finished message with no text is left alone: it is not an error
 * and has nothing to show.
 */
function publicAssistantError<T>(value: T, explainNoReason: boolean): T {
  const message = value as { role?: string; stopReason?: string; errorMessage?: unknown } | null;
  if (message?.role !== "assistant") return value;
  if (explainNoReason && endedWithoutReason(message)) {
    return { ...message, errorMessage: NO_REASON_ERROR } as T;
  }
  const text = typeof message.errorMessage === "string" ? message.errorMessage : "";
  if (text || message.stopReason === "error") {
    return { ...message, errorMessage: publicErrorMessage(text) } as T;
  }
  return value;
}

/**
 * The event as the browser may see it: every assistant error message on it
 * carries the same public text (publicErrorMessage, or NO_REASON_ERROR) the
 * run's error frame and a reload show. Returns a copy where something changed
 * and the event itself otherwise; never mutates, because agent.state.messages
 * must keep the raw text for pi-agent-core and the server-side logs.
 *
 * The places pi-agent-core 0.74 puts a message: `message` (message_start,
 * message_update, message_end, turn_end), `messages` (agent_end), and, on
 * message_update, the streamed assistantMessageEvent (`partial` while
 * streaming, `message` on done, `error` on a failed stream).
 */
export function sanitizeEventErrors(
  event: AgentEvent,
  { explainNoReason = true }: { explainNoReason?: boolean } = {},
): AgentEvent {
  let out: Record<string, unknown> = event;
  const set = (key: string, value: unknown) => {
    if (out === event) out = { ...event };
    out[key] = value;
  };
  const clean = <T>(value: T) => publicAssistantError(value, explainNoReason);

  const e = event as { message?: unknown; messages?: unknown; assistantMessageEvent?: unknown };
  if (e.message !== undefined) {
    const message = clean(e.message);
    if (message !== e.message) set("message", message);
  }
  if (Array.isArray(e.messages)) {
    const original: unknown[] = e.messages;
    const messages = original.map(clean);
    if (messages.some((m, i) => m !== original[i])) set("messages", messages);
  }
  const streamed = e.assistantMessageEvent as Record<string, unknown> | undefined;
  if (streamed && typeof streamed === "object") {
    let next = streamed;
    for (const key of ["partial", "message", "error"] as const) {
      const cleaned = clean(streamed[key]);
      if (cleaned !== streamed[key]) next = { ...next, [key]: cleaned };
    }
    if (next !== streamed) set("assistantMessageEvent", next);
  }
  return out as AgentEvent;
}
