/**
 * Assembles a trace's spans.jsonl (one ClickHouse `spans` row per line) into
 * the conversation its agent had, for a detector judge to read in place of
 * one block per span. Each message is shown once, however often a model call
 * resends it (threads.ts), and every span keeps a line in `spans`, so a judge
 * can cite it by number.
 */

import { redactValue } from "@traceroot/core/capture-policy";
import { compact, INPUT_COPY_PREFERENCE, isObject, leftover } from "./messages.js";
import { ShownText } from "./shown-text.js";
import { spanEvents, type TimedSpan } from "./span-events.js";
import { forEachSpanRow, type SpanLine, spanLine, timeMs } from "./span-line.js";
import { metadataEntries, shortenEntry } from "./span-metadata.js";
import { type ThreadInput, Threads } from "./threads.js";
import { type CallMatch, readToolRun, ToolLedger, type ToolRun } from "./tool-ledger.js";
import {
  inputMessages,
  type Msg,
  otherFields,
  outputMessages,
  parsed,
  sdkOutput,
  squash,
} from "./transcript-messages.js";
import type { JsonValue } from "./typesafe-client.js";

/**
 * - "message": a message from an LLM span's input, the first time its thread shows it.
 * - "llm-output": what an LLM span returned.
 * - "tool-result": a TOOL span's output.
 * - "tool-replay": a tool result as sent to the model, when it is not the TOOL span's output.
 * - "span-context": text no message shows, such as the tools a model was offered.
 */
export type TurnKind = "message" | "llm-output" | "tool-result" | "tool-replay" | "span-context";

export interface Turn {
  role: string;
  text: string;
  /** Number of the span the turn comes from, from 1. */
  span: number;
  label?: string;
  /** Conversation number from 1; unset on context turns, except the tools a thread was offered. */
  thread?: number;
  kind: TurnKind;
}

export interface TranscriptStats {
  span_count: number;
  skipped_lines: number;
  llm_spans: number;
  /** LLM spans with an input that does not parse as messages. */
  llm_spans_unparsed: number;
  turns: number;
  threads: number;
  replayed_messages_dropped: number;
  /** Tool results matched to a call by name alone: the weakest match. */
  tool_results_by_name: number;
  /** TOOL spans the agent's code ran, with no model call asking for them. */
  tool_results_unmatched: number;
  /** Copies of the input or output, and SDK bookkeeping. */
  metadata_values_dropped: number;
}

export interface TraceTranscript {
  trace_id: string | null;
  turns: Turn[];
  spans: SpanLine[];
  stats: TranscriptStats;
}

/** An LLM span's messages. */
interface LlmCall {
  input: { messages: Msg[]; tools: string[] } | null;
  output: Msg[];
  /** The child LLM span that holds the same input or output, which is read there instead. */
  inputFrom?: number;
  outputFrom?: number;
}

/** What a span holds, parsed once. */
interface SpanData extends TimedSpan {
  input?: JsonValue;
  output?: JsonValue;
  metadata: Record<string, JsonValue>;
  /** Set on LLM spans. */
  llm?: LlmCall;
}

function column(value: unknown): JsonValue | undefined {
  return value === null || value === undefined || value === "" ? undefined : parsed(value);
}

/** An LLM span's input, or the AI SDK copy that stands in for an empty input column. */
function llmInput(span: SpanData): JsonValue | undefined {
  if (span.input !== undefined) return span.input;
  for (const key of INPUT_COPY_PREFERENCE) {
    const value = column(span.metadata[key]);
    if (value === undefined || value === null || value === "") continue;
    if (!Array.isArray(value) || value.length > 0) return value;
  }
  return undefined;
}

function readLlmCall(span: SpanData): LlmCall {
  const raw = llmInput(span);
  const input = raw === undefined ? null : inputMessages(raw);
  return {
    // A list of nothing but hidden reasoning items parses to no messages.
    input: input && input.messages.length > 0 ? input : null,
    output: span.output !== undefined ? outputMessages(span.output) : sdkOutput(span.metadata),
  };
}

/**
 * A span's metadata, each value parsed, so redaction sees the keys inside it.
 * The AI SDK's response text stays as the model wrote it.
 */
function readMetadata(value: unknown): Record<string, JsonValue> {
  const metadata = column(value);
  if (!isObject(metadata)) return {};
  return Object.fromEntries(
    Object.entries(metadata).map(([key, raw]) => [
      key,
      key === "ai.response.text" ? raw : parsed(raw),
    ]),
  );
}

/**
 * One SpanData per row, numbered in file (start) order. `redact` works on the
 * parsed columns: once a value is text, a key no longer marks it as a secret.
 */
function readSpans(
  spansJsonl: string,
  redact: boolean,
): {
  spans: SpanData[];
  traceId: string | null;
  skippedLines: number;
} {
  const rows: Record<string, unknown>[] = [];
  const skippedLines = forEachSpanRow(spansJsonl, (row) => rows.push(row));
  const traceId = rows.map((row) => row.trace_id).find((id) => typeof id === "string") ?? null;
  const indexById = new Map<string, number>();
  rows.forEach((row, i) => {
    if (typeof row.span_id === "string") indexById.set(row.span_id, i + 1);
  });

  const clean = <T>(value: T): T => (redact ? (redactValue(value) as T) : value);
  const spans: SpanData[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const span: SpanData = {
      line: spanLine(row, i + 1, indexById),
      input: clean(column(row.input)),
      output: clean(column(row.output)),
      metadata: clean(readMetadata(row.metadata)),
      start: timeMs(row.span_start_time),
      end: timeMs(row.span_end_time),
    };
    if (span.line.kind === "LLM") span.llm = readLlmCall(span);
    spans.push(span);
    // Frees the raw columns: a trace can be large.
    rows[i] = {};
  }
  return { spans, traceId, skippedLines };
}

function sideText(messages: Msg[]): string {
  return squash(messages.map((msg) => msg.text).join("\n"));
}

/** Whether `child` shows all the text of `own`. */
function isCopy(own: Msg[], child: Msg[]): boolean {
  const text = sideText(own);
  return text !== "" && leftover(text, sideText(child)) === "";
}

/**
 * Marks each parent LLM span (ai.generateText) whose input or output is its
 * LLM child's (doGenerate), so the child's turns come in order and once.
 */
function findCopies(spans: SpanData[]) {
  for (const { line, llm: child } of spans) {
    const own = line.parent === undefined ? undefined : spans[line.parent - 1].llm;
    if (!own || !child) continue;
    if (
      own.inputFrom === undefined &&
      own.input &&
      child.input &&
      isCopy(own.input.messages, child.input.messages)
    )
      own.inputFrom = line.index;
    if (own.outputFrom === undefined && isCopy(own.output, child.output))
      own.outputFrom = line.index;
  }
}

/**
 * The span whose thread the output of span `index` joins: itself, else the
 * child its input is read from, else the parent whose output is read here.
 * Copies can be nested, and a malformed trace's parents can loop.
 */
function threadSpan(spans: SpanData[], threads: Threads, index: number): number {
  const seen = new Set<number>();
  const next = [index];
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    if (threads.threadOf(at) !== undefined) return at;
    if (seen.has(at)) continue;
    seen.add(at);
    const { line, llm } = spans[at - 1];
    if (line.parent !== undefined && spans[line.parent - 1].llm?.outputFrom === at)
      next.push(line.parent);
    // Pushed last, so it is tried before the parent.
    if (llm?.inputFrom !== undefined) next.push(llm.inputFrom);
  }
  return index;
}

function inputTurns(span: number, input: ThreadInput, tools: ToolLedger): Turn[] {
  const { thread } = input;
  const turns: Turn[] = [];
  if (input.newTools !== undefined)
    turns.push({
      role: "span",
      text: input.newTools,
      span,
      label: "tools available",
      thread,
      kind: "span-context",
    });
  for (const { msg, systemChange } of input.newMessages) {
    const replay = msg.resultsOnly ? tools.compareReplay(msg.results, thread) : "unknown";
    // Its TOOL span's turn shows it.
    if (replay === "same") continue;
    if (replay === "differs") {
      turns.push({
        role: msg.role,
        text: msg.text,
        span,
        label: "tool result as sent to model",
        thread,
        kind: "tool-replay",
      });
      continue;
    }
    const text = systemChange
      ? `(system prompt changed from the one in [${systemChange.previousSpan}]; the rest is the same)\n` +
        `was: ${systemChange.was}\nnow: ${systemChange.now}`
      : msg.text;
    turns.push({ role: msg.role, text, span, thread, kind: "message" });
  }
  return turns;
}

function outputTurns(span: number, thread: number, output: Msg[]): Turn[] {
  return output
    .filter((msg) => !msg.empty)
    .map((msg) => ({ role: msg.role, text: msg.text, span, thread, kind: "llm-output" }));
}

/** A TOOL span's result. One no model call asked for also shows its input, which no call shows. */
function toolTurn(
  line: SpanLine,
  run: ToolRun,
  match: CallMatch | undefined,
  parent: SpanLine | undefined,
): Turn {
  const error = line.status_message ? ` error: ${line.status_message}` : "";
  const output = run.result === undefined ? `(no output)${error}` : compact(run.result);
  const turn: Turn = { role: "tool", text: output, span: line.index, kind: "tool-result" };
  if (match) {
    const { call } = match;
    turn.thread = call.thread;
    turn.label = `${call.name} result, for the call in [${call.span}]`;
    return turn;
  }
  if (run.args !== undefined) turn.text = `input: ${compact(run.args)}\noutput: ${output}`;
  const caller = parent ? `[${parent.index}] ${parent.name}` : "";
  if (run.insideTool) turn.label = `${run.names[0]} result, called inside ${caller}`;
  else
    turn.label =
      `${run.names[0]} result, not requested by a model call` + (caller && `; called by ${caller}`);
  return turn;
}

/** The input a span shows as context, if any: a TOOL span's goes with its result. */
function contextInput(span: SpanData): { value: JsonValue; label: string } | undefined {
  const { name, kind } = span.line;
  if (kind === "TOOL" || span.llm?.input) return undefined;
  const value = span.llm ? llmInput(span) : span.input;
  if (value === undefined) return undefined;
  const label = span.llm ? "LLM input (not parsed as messages)" : `${kind} input`;
  return { value, label: `${name} · ${label}` };
}

/**
 * What of `value` no turn shows yet, for the caller to show; null when turns
 * show all of it.
 */
function contextTurn(
  shown: ShownText,
  span: number,
  { value, label }: { value: JsonValue; label: string },
): Turn | null {
  const read = typeof value === "string" ? null : inputMessages(value);
  if (read) {
    const messages = shown.unshownMessages(read.messages);
    const fields = shown.unshownFields(otherFields(value, read.messages));
    for (const msg of messages) shown.addMessage(msg);
    shown.addFields(fields);
    const lines = messages.map((msg) => `${msg.role}: ${msg.text}`);
    if (Object.keys(fields).length > 0) lines.push(JSON.stringify(fields));
    if (lines.length === 0) return null;
    return { role: "span", text: lines.join("\n"), span, label, kind: "span-context" };
  }
  const unshown = shown.unshown(compact(value));
  if (!unshown) return null;
  const { text, beyond } = unshown;
  return {
    role: "span",
    text,
    span,
    label: beyond === undefined ? label : `${label}, beyond what [${beyond}] shows`,
    kind: "span-context",
  };
}

/** Null when no LLM span's input parses as messages. */
export function buildTraceTranscript(
  spansJsonl: string,
  opts?: { redact?: boolean },
): TraceTranscript | null {
  const redact = opts?.redact ?? false;
  const { spans, traceId, skippedLines } = readSpans(spansJsonl, redact);
  findCopies(spans);

  const stats: TranscriptStats = {
    span_count: spans.length,
    skipped_lines: skippedLines,
    llm_spans: 0,
    llm_spans_unparsed: 0,
    turns: 0,
    threads: 0,
    replayed_messages_dropped: 0,
    tool_results_by_name: 0,
    tool_results_unmatched: 0,
    metadata_values_dropped: 0,
  };
  const threads = new Threads();
  const tools = new ToolLedger(threads.calls);
  const shown = new ShownText();
  /** The turns in reading order; null is a place held for a context input. */
  const places: (Turn | null)[] = [];
  let inputsRead = 0;
  const show = (turn: Turn, place = places.length) => {
    places[place] = turn;
    shown.addTurn(turn);
  };

  const startLlm = (span: SpanData, { input, inputFrom }: LlmCall) => {
    stats.llm_spans++;
    if (inputFrom !== undefined) return;
    if (!input) {
      if (llmInput(span) !== undefined) stats.llm_spans_unparsed++;
      return;
    }
    inputsRead++;
    const { index } = span.line;
    const recorded = threads.recordInput(index, input.messages, input.tools);
    stats.replayed_messages_dropped += recorded.replayed;
    for (const { msg } of recorded.newMessages) shown.addMessage(msg);
    for (const turn of inputTurns(index, recorded, tools)) show(turn);
  };

  const endLlm = (span: SpanData, { output, outputFrom }: LlmCall) => {
    if (outputFrom !== undefined || output.length === 0) return;
    const { index } = span.line;
    const thread = threads.recordOutput(index, output, threadSpan(spans, threads, index));
    for (const msg of output) if (!msg.empty) shown.addMessage(msg);
    for (const turn of outputTurns(index, thread, output)) show(turn);
  };

  const endTool = (span: SpanData) => {
    const { line } = span;
    const parent = line.parent === undefined ? undefined : spans[line.parent - 1].line;
    const run = readToolRun(span, parent?.kind === "TOOL");
    const match = tools.answer(run);
    if (match?.how === "name") stats.tool_results_by_name++;
    if (!match && !run.insideTool) stats.tool_results_unmatched++;
    show(toolTurn(line, run, match, parent));
  };

  // Inputs are read at a span's start and outputs at its end. A context input
  // keeps its place from the start but is checked at the end: an agent's input
  // is usually the message its first model call shows next.
  const heldPlaces = new Map<number, number>();
  for (const { end, span } of spanEvents(spans)) {
    const { index, name, kind } = span.line;
    const input = contextInput(span);
    if (!end) {
      if (span.llm) startLlm(span, span.llm);
      if (input) heldPlaces.set(index, places.push(null) - 1);
      continue;
    }
    const inputTurn = input && contextTurn(shown, index, input);
    if (inputTurn) show(inputTurn, heldPlaces.get(index));
    if (span.llm) {
      endLlm(span, span.llm);
    } else if (kind === "TOOL") {
      endTool(span);
    } else if (span.output !== undefined) {
      const label = `${name} · ${kind} output`;
      const outputTurn = contextTurn(shown, index, { value: span.output, label });
      if (outputTurn) show(outputTurn);
    }
  }

  if (inputsRead === 0) return null;
  const shownEntries = new Set<string>();
  for (const span of spans) {
    const { entries, dropped } = metadataEntries(span, shownEntries);
    if (entries.length > 0) span.line.metadata = entries;
    stats.metadata_values_dropped += dropped;
  }
  const turns = places.filter((turn) => turn !== null);
  stats.turns = turns.length;
  stats.threads = threads.count;
  const whole = { trace_id: traceId, turns, spans: spans.map((span) => span.line), stats };
  // Again over every string: the patterns also find secrets in columns not
  // redacted above, and ones that only show once a key and value are joined.
  const transcript = redact ? (redactValue(whole) as TraceTranscript) : whole;
  // Shortened last: a pattern would miss the tail of a secret already cut in two.
  for (const line of transcript.spans) line.metadata = line.metadata?.map(shortenEntry);
  return transcript;
}
