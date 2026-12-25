/**
 * Projects a trace's spans.jsonl (one ClickHouse `spans` row per line) into the
 * `state` sent to TypeSafe's System One (Jev), parsing JSON-string payloads so
 * Jev reads real structure instead of escaped text.
 *
 * Jev's limit is in tokens, so the state is held to a character budget by a
 * deterministic reduction: truncate inputs and status messages, drop metadata,
 * truncate outputs (head and tail), then drop middle spans behind an
 * `omitted_spans` marker. A state still over budget throws; the caller fails
 * the run.
 *
 * Given the trace's transcript (trace-transcript.ts), the state is the
 * conversation instead: `turns` (each message once) and `spans`, one header
 * line per span as the metadata channel. Its reduction truncates turn text
 * (other turns first, then the model's own with head and tail), drops the
 * channel's extras (git source, environment, metadata) before its status
 * messages, then drops middle turns
 * behind an `omitted_turns` marker.
 */

import { redactValue } from "@traceroot/core/capture-policy";
import { parseJsonString } from "./messages.js";
import {
  buildTraceTranscript,
  formatChannelLine,
  type SpanLine,
  type TraceTranscript,
  type Turn,
} from "./trace-transcript.js";
import type { JsonValue } from "./typesafe-client.js";

/** A 60k-char state measured ~14k input tokens against the live API. */
const JEV_STATE_BUDGET_CHARS = 60_000;

const CAPS = [8_000, 4_000, 2_000, 1_000, 500, 200] as const;
const TIGHTEST_CAP = CAPS[CAPS.length - 1];

/** Columns kept from each spans row, in output order. Anything else (ids,
 * timestamps, cost, token counts, internal flags, future columns) is dropped. */
const KEPT_COLUMNS = [
  "name",
  "span_kind",
  "status",
  "status_message",
  "model_name",
  "input",
  "output",
  "metadata",
  "environment",
  "git_source_file",
  "git_source_line",
  "git_source_function",
] as const;

const JSON_STRING_COLUMNS = new Set<string>(["input", "output", "metadata"]);

const METADATA_COLUMNS = [
  "metadata",
  "environment",
  "git_source_file",
  "git_source_line",
  "git_source_function",
] as const;

type SpanState = { [key: string]: JsonValue };

interface Step {
  inputCap: number;
  dropMetadata?: boolean;
  outputCap?: number;
}

const STEPS: Step[] = [
  ...CAPS.map((inputCap) => ({ inputCap })),
  { inputCap: TIGHTEST_CAP, dropMetadata: true },
  ...CAPS.map((outputCap) => ({ inputCap: TIGHTEST_CAP, dropMetadata: true, outputCap })),
];

interface Reduction {
  spans: SpanState[];
  step: Step | null;
  truncatedInputs: number;
  truncatedStatusMessages: number;
  truncatedOutputs: number;
}

export interface JevState {
  state: { trace: JsonValue };
  stats: Record<string, number>;
}

function projectSpan(row: Record<string, unknown>, redact: boolean): SpanState {
  const span: SpanState = {};
  for (const column of KEPT_COLUMNS) {
    const value = row[column];
    if (value === null || value === undefined || value === "") continue;
    const projected =
      typeof value === "string"
        ? JSON_STRING_COLUMNS.has(column)
          ? parseJsonString(value)
          : value
        : (value as JsonValue);
    // The shared capture policy: credential-shaped keys, string leaves that
    // are JSON documents, and the text patterns on every leaf.
    span[column] = redact ? (redactValue(projected) as JsonValue) : projected;
  }
  return span;
}

/** With `keepTail`, keeps the head and the tail, so an output's final result survives. */
function truncate(value: JsonValue, cap: number, keepTail: boolean): JsonValue {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= cap) return value;
  const marker = `…[truncated ${text.length - cap} chars]`;
  if (!keepTail) return `${text.slice(0, cap)}${marker}`;
  const tail = Math.floor(cap / 2);
  return `${text.slice(0, cap - tail)}${marker}…${text.slice(text.length - tail)}`;
}

function applyReductions(spans: SpanState[], step: Step): Reduction {
  let truncatedInputs = 0;
  let truncatedStatusMessages = 0;
  let truncatedOutputs = 0;
  const reduced = spans.map((span) => {
    const out: SpanState = { ...span };
    if (out.input !== undefined) {
      const before = out.input;
      out.input = truncate(before, step.inputCap, false);
      if (out.input !== before) truncatedInputs++;
    }
    if (out.status_message !== undefined) {
      const before = out.status_message;
      out.status_message = truncate(before, step.inputCap, false);
      if (out.status_message !== before) truncatedStatusMessages++;
    }
    if (step.dropMetadata) {
      for (const column of METADATA_COLUMNS) delete out[column];
    }
    if (step.outputCap !== undefined && out.output !== undefined) {
      const before = out.output;
      out.output = truncate(before, step.outputCap, true);
      if (out.output !== before) truncatedOutputs++;
    }
    return out;
  });
  return { spans: reduced, step, truncatedInputs, truncatedStatusMessages, truncatedOutputs };
}

function wrap(traceId: string | null, spanCount: number, spans: JsonValue[]): { trace: JsonValue } {
  return { trace: { trace_id: traceId, span_count: spanCount, spans } };
}

/**
 * Throws when the state cannot fit the budget. `redact` applies the shared
 * redaction while each span is still parsed, before reduction can stringify
 * a payload and hide its keys; for a recorded preview, not for a request.
 *
 * A `transcript` selects transcript mode. It must be built from the same
 * spansJsonl. With `redact`, the given transcript is not used: a redacted one
 * is built here from spansJsonl, because a transcript's text is already
 * flattened and redacting it afterwards would miss credential-shaped keys. A
 * caller can therefore pass the shared, unredacted transcript either way.
 * `redactedTranscript` saves that build. It must come from
 * buildTraceTranscript(spansJsonl, { redact: true }) on the same spansJsonl;
 * the text patterns still run over it here. It is ignored without `redact`,
 * and null means spans mode.
 */
export function buildJevState(
  spansJsonl: string,
  opts?: {
    budgetChars?: number;
    redact?: boolean;
    transcript?: TraceTranscript | null;
    redactedTranscript?: TraceTranscript | null;
  },
): JevState {
  const budget = opts?.budgetChars ?? JEV_STATE_BUDGET_CHARS;
  const redact = opts?.redact ?? false;
  if (opts?.transcript) {
    const transcript = redact
      ? opts.redactedTranscript !== undefined
        ? opts.redactedTranscript
        : buildTraceTranscript(spansJsonl, { redact: true })
      : opts.transcript;
    // Redaction does not change what parses, so this is the same mode; spans
    // mode stays the fallback rather than an unredacted transcript.
    if (transcript) return transcriptState(transcript, budget, redact);
  }

  let traceId: string | null = null;
  let skippedLines = 0;
  const spans: SpanState[] = [];
  for (const line of spansJsonl.split("\n")) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      skippedLines++;
      continue;
    }
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      skippedLines++;
      continue;
    }
    const record = row as Record<string, unknown>;
    if (traceId === null && typeof record.trace_id === "string") traceId = record.trace_id;
    spans.push(projectSpan(record, redact));
  }

  const spanCount = spans.length;
  const size = (s: JsonValue[]) => JSON.stringify(wrap(traceId, spanCount, s)).length;
  const originalChars = size(spans);

  const stats = (finalChars: number, r: Reduction, omittedSpans: number) => ({
    span_count: spanCount,
    kept_spans: spanCount - omittedSpans,
    omitted_spans: omittedSpans,
    truncated_inputs: r.truncatedInputs,
    truncated_status_messages: r.truncatedStatusMessages,
    input_cap_chars: r.step?.inputCap ?? 0,
    dropped_metadata: r.step?.dropMetadata ? 1 : 0,
    truncated_outputs: r.truncatedOutputs,
    output_cap_chars: r.step?.outputCap ?? 0,
    skipped_lines: skippedLines,
    original_chars: originalChars,
    final_chars: finalChars,
    budget_chars: budget,
    transcript_input: 0,
  });

  let last: Reduction = {
    spans,
    step: null,
    truncatedInputs: 0,
    truncatedStatusMessages: 0,
    truncatedOutputs: 0,
  };
  if (originalChars <= budget) {
    return { state: wrap(traceId, spanCount, spans), stats: stats(originalChars, last, 0) };
  }

  for (const step of STEPS) {
    last = applyReductions(spans, step);
    const chars = size(last.spans);
    if (chars <= budget) {
      return { state: wrap(traceId, spanCount, last.spans), stats: stats(chars, last, 0) };
    }
  }

  // Drop middle spans, keeping the head (root first) and the tail.
  // JSON.stringify([a,b,c]) is "[" + a + "," + b + "," + c + "]", so the size
  // for any kept set is computed from per-span lengths without re-serializing.
  const reduced = last.spans;
  const spanLengths = reduced.map((s) => JSON.stringify(s).length);
  const emptyChars = size([]);
  for (let keep = spanCount - 1; keep >= 1; keep--) {
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    const omitted = spanCount - keep;
    const marker = { omitted_spans: omitted };
    let chars = emptyChars + JSON.stringify(marker).length + keep; // keep commas for keep+1 items
    for (let i = 0; i < head; i++) chars += spanLengths[i];
    for (let i = spanCount - tail; i < spanCount; i++) chars += spanLengths[i];
    if (chars <= budget) {
      const kept: JsonValue[] = [
        ...reduced.slice(0, head),
        marker,
        ...reduced.slice(spanCount - tail),
      ];
      return { state: wrap(traceId, spanCount, kept), stats: stats(chars, last, omitted) };
    }
  }

  throw new Error(
    `Jev state does not fit the ${budget}-char budget: ` +
      `${originalChars} chars across ${spanCount} spans, still over budget after truncating ` +
      `inputs and status messages, dropping metadata, truncating outputs and keeping only the ` +
      `first span`,
  );
}

// Transcript mode.

interface TranscriptStep {
  /** Cap on every turn but the model's own. */
  turnCap: number;
  /** Drop the channel's extras: git source, environment and metadata. */
  dropExtras?: boolean;
  /** Cap on the model's own turns (head and tail), and on status messages. */
  assistantCap?: number;
}

const TRANSCRIPT_STEPS: TranscriptStep[] = [
  ...CAPS.map((turnCap) => ({ turnCap })),
  { turnCap: TIGHTEST_CAP, dropExtras: true },
  ...CAPS.map((assistantCap) => ({ turnCap: TIGHTEST_CAP, dropExtras: true, assistantCap })),
];

/** The share of the budget the metadata channel keeps once middle turns must go. */
const CHANNEL_SHARE = 0.5;

/** A turn as the state carries it: scalars only, so the Decisions value count stays low. */
type TurnState = { [key: string]: JsonValue };

/** What the model said: its outputs, and its messages an input replays without an output span. */
function isAssistant(turn: Turn): boolean {
  return turn.kind === "llm-output" || turn.role === "assistant";
}

function redactString(text: string): string {
  return String(redactValue(text));
}

interface TranscriptReduction {
  turns: TurnState[];
  spans: string[];
  step: TranscriptStep | null;
  truncatedTurns: number;
  truncatedAssistantTurns: number;
  truncatedStatusMessages: number;
}

/**
 * The transcript as Jev state. The transcript is already redacted when
 * `redact` is set; the text patterns run again here on every string the state
 * carries (turn text, labels, and the span fields that go into the channel),
 * before any truncation, so a cut can never split a match into a miss.
 */
function transcriptState(transcript: TraceTranscript, budget: number, redact: boolean): JevState {
  const text = (value: string) => (redact ? redactString(value) : value);
  const threaded = transcript.stats.threads > 1;
  const turns = transcript.turns.map((turn) => {
    const state: TurnState = { role: turn.role, span: turn.span };
    if (turn.label !== undefined) state.label = text(turn.label);
    // Only a trace with more than one conversation needs to say which.
    if (threaded && turn.thread !== undefined) state.thread = turn.thread;
    state.text = text(turn.text);
    return { turn, state };
  });
  const lines: SpanLine[] = transcript.spans.map((line) => {
    if (!redact) return line;
    const out: SpanLine = { ...line, name: text(line.name) };
    for (const key of [
      "model",
      "status_message",
      "git_source_file",
      "git_source_line",
      "git_source_function",
      "environment",
    ] as const) {
      const value = out[key];
      if (value !== undefined) out[key] = text(value);
    }
    if (out.metadata) out.metadata = out.metadata.map(text);
    return out;
  });

  const traceId = transcript.trace_id;
  const spanCount = transcript.stats.span_count;
  const wrapTranscript = (t: JsonValue[], s: JsonValue[]): { trace: JsonValue } => ({
    trace: { trace_id: traceId, span_count: spanCount, turns: t, spans: s },
  });
  const size = (t: JsonValue[], s: JsonValue[]) => JSON.stringify(wrapTranscript(t, s)).length;

  const reduce = (step: TranscriptStep | null): TranscriptReduction => {
    let truncatedTurns = 0;
    let truncatedAssistantTurns = 0;
    let truncatedStatusMessages = 0;
    const reducedTurns = turns.map(({ turn, state }) => {
      if (!step) return state;
      const assistant = isAssistant(turn);
      const cap = assistant ? step.assistantCap : step.turnCap;
      if (cap === undefined) return state;
      const before = state.text as string;
      const after = truncate(before, cap, assistant) as string;
      if (after === before) return state;
      if (assistant) truncatedAssistantTurns++;
      else truncatedTurns++;
      return { ...state, text: after };
    });
    const spans = lines.map((line) => {
      let out = line;
      if (step?.dropExtras) {
        out = {
          ...out,
          git_source_file: undefined,
          git_source_line: undefined,
          git_source_function: undefined,
          environment: undefined,
          metadata: undefined,
        };
      }
      if (step?.assistantCap !== undefined && out.status_message !== undefined) {
        const cut = truncate(out.status_message, step.assistantCap, true) as string;
        if (cut !== out.status_message) {
          truncatedStatusMessages++;
          out = { ...out, status_message: cut };
        }
      }
      return formatChannelLine(out);
    });
    return {
      turns: reducedTurns,
      spans,
      step,
      truncatedTurns,
      truncatedAssistantTurns,
      truncatedStatusMessages,
    };
  };

  let last = reduce(null);
  const originalChars = size(last.turns, last.spans);
  const turnCount = turns.length;

  const stats = (
    finalChars: number,
    r: TranscriptReduction,
    omittedTurns: number,
    omittedSpans: number,
  ) => ({
    ...transcript.stats,
    span_count: spanCount,
    kept_turns: turnCount - omittedTurns,
    omitted_turns: omittedTurns,
    kept_spans: spanCount - omittedSpans,
    omitted_spans: omittedSpans,
    truncated_turns: r.truncatedTurns,
    turn_cap_chars: r.step?.turnCap ?? 0,
    dropped_extras: r.step?.dropExtras ? 1 : 0,
    truncated_assistant_turns: r.truncatedAssistantTurns,
    assistant_cap_chars: r.step?.assistantCap ?? 0,
    truncated_status_messages: r.truncatedStatusMessages,
    original_chars: originalChars,
    final_chars: finalChars,
    budget_chars: budget,
    transcript_input: 1,
  });

  if (originalChars <= budget) {
    return {
      state: wrapTranscript(last.turns, last.spans),
      stats: stats(originalChars, last, 0, 0),
    };
  }
  for (const step of TRANSCRIPT_STEPS) {
    last = reduce(step);
    const chars = size(last.turns, last.spans);
    if (chars <= budget) {
      return { state: wrapTranscript(last.turns, last.spans), stats: stats(chars, last, 0, 0) };
    }
  }

  // Middle turns go next, keeping the head (the task) and the tail (where a
  // run fails). The channel is short per span, but a trace of many spans can
  // fill the budget with it alone, so before that it is held to a share of the
  // budget by dropping middle lines, which keeps the turns the room they need.
  const emptyChars = size([], []);
  let spans: JsonValue[] = last.spans;
  let omittedSpans = 0;
  if (size([], spans) > budget * CHANNEL_SHARE) {
    const kept = keepEnds(last.spans, budget * CHANNEL_SHARE - emptyChars, "omitted_spans");
    if (kept) {
      spans = kept.items;
      omittedSpans = kept.omitted;
    }
  }
  const room = budget - size([], spans);
  const kept = keepEnds(last.turns, room, "omitted_turns");
  if (kept && kept.items.length > 0) {
    const chars = size(kept.items, spans);
    return {
      state: wrapTranscript(kept.items, spans),
      stats: stats(chars, last, kept.omitted, omittedSpans),
    };
  }

  throw new Error(
    `Jev state does not fit the ${budget}-char budget: ` +
      `${originalChars} chars across ${turnCount} turns and ${spanCount} spans, still over ` +
      `budget after truncating turns and status messages, dropping the git source, dropping ` +
      `middle span lines and keeping only the first turn`,
  );
}

/**
 * The most items whose JSON array fits in `room` chars (the array's own
 * brackets excluded), keeping the head and the tail with a `{ [marker]: n }`
 * entry for the n dropped from the middle. At least one item is kept; null
 * when not even that fits. All of them when they fit already.
 */
function keepEnds<T extends JsonValue>(
  items: T[],
  room: number,
  marker: string,
): { items: JsonValue[]; omitted: number } | null {
  const lengths = items.map((item) => JSON.stringify(item).length);
  const total = lengths.reduce((n, len) => n + len, 0) + Math.max(items.length - 1, 0);
  if (total <= room) return { items, omitted: 0 };
  // Prefix sums, so each candidate's size is two lookups rather than a re-serialization.
  const prefix = [0];
  for (const len of lengths) prefix.push(prefix[prefix.length - 1] + len);
  const count = items.length;
  for (let keep = count - 1; keep >= 1; keep--) {
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    const omitted = count - keep;
    const entry = { [marker]: omitted };
    // keep items and the marker: keep commas between them.
    const chars =
      prefix[head] + (prefix[count] - prefix[count - tail]) + JSON.stringify(entry).length + keep;
    if (chars <= room) {
      return {
        items: [...items.slice(0, head), entry, ...items.slice(count - tail)],
        omitted,
      };
    }
  }
  return null;
}
