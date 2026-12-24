/**
 * Projects a trace's transcript (trace-transcript.ts) into the `state` sent to
 * a decision judge: `turns`, the conversation with each message once, and
 * `spans`, one line per span.
 *
 * Held to the same budget as the spans state (jev-state.ts), by a reduction
 * that spares what the model said longest: truncate the other turns, drop the
 * span lines' source, environment and metadata, truncate the model's turns and
 * the status messages (head and tail), then drop middle span lines and turns
 * behind `omitted_spans` and `omitted_turns` markers. A state still over
 * budget throws.
 *
 * Nothing is redacted here: a state to be recorded needs a transcript that is
 * already redacted.
 */

import {
  CAPS,
  JEV_STATE_BUDGET_CHARS,
  type JevState,
  TIGHTEST_CAP,
  truncateText,
} from "./jev-state.js";
import { formatSpanLine, oneLine, type SpanLine } from "./span-line.js";
import type { TraceTranscript, Turn } from "./trace-transcript.js";
import type { JsonValue } from "./typesafe-client.js";

/** What to cut; an absent field cuts nothing. */
interface Step {
  /** Cap on every turn but the model's own. */
  turnCap?: number;
  /** Drop the span lines' source, environment and metadata. */
  dropExtras?: boolean;
  /** Cap on the model's own turns and on status messages. */
  assistantCap?: number;
}

const STEPS: Step[] = [
  ...CAPS.map((turnCap) => ({ turnCap })),
  { turnCap: TIGHTEST_CAP, dropExtras: true },
  ...CAPS.map((assistantCap) => ({ turnCap: TIGHTEST_CAP, dropExtras: true, assistantCap })),
];

/** The share of the budget the span lines keep once middle turns must go. */
const SPAN_LINES_SHARE = 0.5;

/** Scalars only, so the Decisions API's value count stays low. */
type TurnState = { role: string; span: number; label?: string; thread?: number; text: string };

interface Reduction {
  step: Step;
  turns: TurnState[];
  spans: string[];
  truncatedTurns: number;
  truncatedAssistantTurns: number;
  truncatedStatusMessages: number;
}

/** What the model said: its outputs, and its messages an input replays without an output span. */
function isAssistant(turn: Turn): boolean {
  return turn.kind === "llm-output" || turn.role === "assistant";
}

/** formatSpanLine plus the metadata entries, on one line whatever the fields hold. */
function formatChannelLine(line: SpanLine): string {
  const metadata = line.metadata?.length ? ` · metadata: ${line.metadata.join(" · ")}` : "";
  return oneLine(formatSpanLine(line) + metadata);
}

function reduce(transcript: TraceTranscript, step: Step): Reduction {
  // Only a trace with more than one conversation needs to say which.
  const threaded = transcript.stats.threads > 1;
  let truncatedTurns = 0;
  let truncatedAssistantTurns = 0;
  let truncatedStatusMessages = 0;

  const turns = transcript.turns.map((turn): TurnState => {
    const assistant = isAssistant(turn);
    const cap = assistant ? step.assistantCap : step.turnCap;
    const text = cap === undefined ? turn.text : truncateText(turn.text, cap, assistant);
    if (text !== turn.text) {
      if (assistant) truncatedAssistantTurns++;
      else truncatedTurns++;
    }
    return {
      role: turn.role,
      span: turn.span,
      ...(turn.label !== undefined && { label: turn.label }),
      ...(threaded && turn.thread !== undefined && { thread: turn.thread }),
      text,
    };
  });

  const spans = transcript.spans.map((line) => {
    const out = { ...line };
    if (step.dropExtras) {
      delete out.git_source_file;
      delete out.git_source_line;
      delete out.git_source_function;
      delete out.environment;
      delete out.metadata;
    }
    if (step.assistantCap !== undefined && line.status_message !== undefined) {
      out.status_message = truncateText(line.status_message, step.assistantCap, true);
      if (out.status_message !== line.status_message) truncatedStatusMessages++;
    }
    return formatChannelLine(out);
  });

  return { step, turns, spans, truncatedTurns, truncatedAssistantTurns, truncatedStatusMessages };
}

/**
 * The most items whose JSON array fits in `room` chars (the array's own
 * brackets excluded), keeping the head and the tail with a `{ [marker]: n }`
 * entry for the n dropped from the middle. Null when not even one item fits.
 */
function keepEnds(
  items: JsonValue[],
  room: number,
  marker: string,
): { items: JsonValue[]; omitted: number } | null {
  const count = items.length;
  // Prefix sums, so each candidate's size is two lookups rather than a re-serialization.
  const prefix = [0];
  for (const item of items) prefix.push(prefix[prefix.length - 1] + JSON.stringify(item).length);
  if (prefix[count] + Math.max(count - 1, 0) <= room) return { items, omitted: 0 };
  for (let keep = count - 1; keep >= 1; keep--) {
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    const omitted = count - keep;
    const entry = { [marker]: omitted };
    // The kept items and the marker have `keep` commas between them.
    const chars =
      prefix[head] + (prefix[count] - prefix[count - tail]) + JSON.stringify(entry).length + keep;
    if (chars <= room) {
      return { items: [...items.slice(0, head), entry, ...items.slice(count - tail)], omitted };
    }
  }
  return null;
}

/** Throws when the state cannot fit the budget. */
export function buildTranscriptState(
  transcript: TraceTranscript,
  opts?: { budgetChars?: number },
): JevState {
  const budget = opts?.budgetChars ?? JEV_STATE_BUDGET_CHARS;
  const spanCount = transcript.stats.span_count;
  const turnCount = transcript.turns.length;

  const wrap = (turns: JsonValue[], spans: JsonValue[]) => ({
    trace: { trace_id: transcript.trace_id, span_count: spanCount, turns, spans },
  });
  const size = (turns: JsonValue[], spans: JsonValue[]) =>
    JSON.stringify(wrap(turns, spans)).length;

  let last = reduce(transcript, {});
  const originalChars = size(last.turns, last.spans);

  const result = (
    turns: JsonValue[],
    spans: JsonValue[],
    finalChars: number,
    omittedTurns: number,
    omittedSpans: number,
  ): JevState => ({
    state: wrap(turns, spans),
    stats: {
      ...transcript.stats,
      kept_turns: turnCount - omittedTurns,
      omitted_turns: omittedTurns,
      kept_spans: spanCount - omittedSpans,
      omitted_spans: omittedSpans,
      truncated_turns: last.truncatedTurns,
      turn_cap_chars: last.step.turnCap ?? 0,
      dropped_extras: last.step.dropExtras ? 1 : 0,
      truncated_assistant_turns: last.truncatedAssistantTurns,
      assistant_cap_chars: last.step.assistantCap ?? 0,
      truncated_status_messages: last.truncatedStatusMessages,
      original_chars: originalChars,
      final_chars: finalChars,
      budget_chars: budget,
      transcript_input: 1,
    },
  });

  if (originalChars <= budget) return result(last.turns, last.spans, originalChars, 0, 0);
  for (const step of STEPS) {
    last = reduce(transcript, step);
    const chars = size(last.turns, last.spans);
    if (chars <= budget) return result(last.turns, last.spans, chars, 0, 0);
  }

  // Middle turns go next, keeping the head (the task) and the tail (where a
  // run fails). A trace of many spans can fill the budget with span lines
  // alone, so those are first held to a share of it.
  let spans: JsonValue[] = last.spans;
  let omittedSpans = 0;
  const spansRoom = budget * SPAN_LINES_SHARE - size([], []);
  const keptSpans = keepEnds(last.spans, spansRoom, "omitted_spans");
  if (keptSpans) {
    spans = keptSpans.items;
    omittedSpans = keptSpans.omitted;
  }
  const keptTurns = keepEnds(last.turns, budget - size([], spans), "omitted_turns");
  if (keptTurns && keptTurns.items.length > 0) {
    const { items, omitted } = keptTurns;
    return result(items, spans, size(items, spans), omitted, omittedSpans);
  }

  throw new Error(
    `Jev state does not fit the ${budget}-char budget: ` +
      `${originalChars} chars across ${turnCount} turns and ${spanCount} spans, still over ` +
      `budget after truncating turns and status messages, dropping source, environment and ` +
      `metadata, dropping middle span lines and keeping only the first turn`,
  );
}
