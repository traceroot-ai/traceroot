/**
 * Assembles a trace's spans.jsonl (one ClickHouse `spans` row per line) into
 * the conversation its agent had, for a detector judge to read in place of
 * one block per span.
 *
 * A chat agent resends its whole history on every model call, so a span log
 * shows turn 1 once per call. Here each LLM span's input is aligned, in order,
 * with its thread's previous conversation (that call's input and output): a
 * message found there is a replay and dropped, any other is new. So a second
 * "Thanks" is kept, an identical retry is not shown again, and a message
 * shown long ago that comes back (a system prompt switched back) is shown
 * again. A model call joins the thread whose last conversation holds the
 * longest run of its input from the input's start, at the conversation's head
 * or, when a sliding window has dropped the oldest messages, inside it; so a
 * sub-agent's messages are its own.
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
 * How a message, a request body or a response is read is in
 * transcript-messages.ts; this module orders and deduplicates them.
 */

import { redactValue } from "@traceroot/core/capture-policy";
import {
  canonical,
  compact,
  durationText,
  INPUT_COPY_PREFERENCE,
  isObject,
  leftover,
  parseJsonString,
  present,
  SAME_TEXT_MIN_RATIO,
  SDK_COPY_KEYS,
  timeMs,
} from "./messages.js";
import {
  type CallRef,
  inputMessages,
  type Msg,
  outputMessages,
  parsed,
  resultKey,
  sdkOutput,
  squash,
} from "./transcript-messages.js";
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
  environment?: string;
  /**
   * The span's metadata as `key: value` entries, each on one line: the values
   * spans mode shows, less the SDK's own bookkeeping (METADATA_SKIP).
   */
  metadata?: string[];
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
  /** Metadata values left out: copies of the input or output, and SDK bookkeeping. */
  metadata_values_dropped: number;
  /** Metadata entries left out because an earlier span shows the same key and value. */
  metadata_values_repeated: number;
}

export interface TraceTranscript {
  trace_id: string | null;
  turns: Turn[];
  spans: SpanLine[];
  stats: TranscriptStats;
}

/** The fewest characters a metadata value keeps at each end, as in spans mode. */
const METADATA_KEEP_CHARS = 500;

/**
 * Metadata the SDK records on every span: the span's path by name and by id
 * (which the parent numbers already give) and the SDK's name and version.
 */
function skipMetadata(key: string): boolean {
  return (
    key === "traceroot.span.path" ||
    key === "traceroot.span.ids_path" ||
    key.startsWith("traceroot.sdk.")
  );
}

/** One line of text, its head and tail kept when long, with the marker spans mode uses. */
function metadataValue(value: JsonValue): string {
  const text = compact(value).replace(/\s+/g, " ").trim();
  if (text.length <= 2 * METADATA_KEEP_CHARS) return text;
  const removed = text.length - 2 * METADATA_KEEP_CHARS;
  return `${text.slice(0, METADATA_KEEP_CHARS)} ... (${removed} chars truncated) ... ${text.slice(-METADATA_KEEP_CHARS)}`;
}

/**
 * The metadata entries a span shows: what spans mode shows, less the SDK's
 * bookkeeping. The input and output copies are what the turns already show,
 * and an entry an earlier span already shows (the tool schemas and parameters
 * every model call records) is shown there only, as replayed history is.
 */
function metadataEntries(
  metadata: Record<string, JsonValue>,
  input: JsonValue | undefined,
  output: JsonValue | undefined,
  shown: Set<string>,
): { entries: string[]; dropped: number; repeated: number } {
  const copies = new Set([input, output].filter((v) => v !== undefined).map((v) => canonical(v!)));
  const entries: string[] = [];
  let dropped = 0;
  let repeated = 0;
  for (const [key, raw] of Object.entries(metadata)) {
    if (raw === null || raw === "") continue;
    const value = parsed(raw);
    if (SDK_COPY_KEYS.has(key) || skipMetadata(key) || copies.has(canonical(value))) {
      dropped++;
      continue;
    }
    const entry = `${key.replace(/\s+/g, " ")}: ${metadataValue(value)}`;
    if (shown.has(entry)) {
      repeated++;
      continue;
    }
    shown.add(entry);
    entries.push(entry);
  }
  return { entries, dropped, repeated };
}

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
  if (line.environment !== undefined) parts.push(`environment: ${line.environment}`);
  return parts.join(" · ");
}

/** formatSpanLine plus the span's metadata entries: one string per span, for a decision state. */
export function formatChannelLine(line: SpanLine): string {
  const metadata = line.metadata?.length ? ` · metadata: ${line.metadata.join(" · ")}` : "";
  return formatSpanLine(line) + metadata;
}

function firstString(record: Record<string, JsonValue>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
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

/** Parses the JSONL: one SpanData per row, numbered in file (start) order. */
function readSpans(
  spansJsonl: string,
  redact: boolean,
): {
  spans: SpanData[];
  traceId: string | null;
  skippedLines: number;
  droppedMetadata: number;
  repeatedMetadata: number;
} {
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
  let droppedMetadata = 0;
  let repeatedMetadata = 0;
  const shownMetadata = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const line = spanLine(row, i + 1, indexById);
    if (redact && line.status_message !== undefined)
      line.status_message = String(redactValue(line.status_message));
    const rawMetadata =
      typeof row.metadata === "string" ? parseJsonString(row.metadata) : row.metadata;
    const metadata = isObject(rawMetadata) ? column(rawMetadata, redact) : undefined;
    const input = column(row.input, redact);
    const output = column(row.output, redact);
    if (present(row.environment)) {
      const environment = String(row.environment).replace(/\s+/g, " ").trim();
      line.environment = redact ? String(redactValue(environment)) : environment;
    }
    if (isObject(metadata)) {
      const { entries, dropped, repeated } = metadataEntries(
        metadata,
        input,
        output,
        shownMetadata,
      );
      if (entries.length) line.metadata = entries;
      droppedMetadata += dropped;
      repeatedMetadata += repeated;
    }
    spans.push({
      line,
      input,
      output,
      metadata: isObject(metadata) ? metadata : {},
      start: timeMs(row.span_start_time),
      end: timeMs(row.span_end_time),
    });
    rows[i] = {};
  }
  return {
    spans,
    traceId: typeof traceId === "string" ? traceId : null,
    skippedLines,
    droppedMetadata,
    repeatedMetadata,
  };
}

function emptyStats(spanCount: number, skippedLines: number): TranscriptStats {
  return {
    span_count: spanCount,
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
    metadata_values_dropped: 0,
    metadata_values_repeated: 0,
  };
}

/** An LLM span's messages, read once. */
interface LlmMessages {
  input: ReturnType<typeof inputMessages>;
  output: Msg[];
}

/** For an LLM span whose input or output is its LLM child's copy: the child to read it from. */
type ReadFrom = Map<number, { input?: number; output?: number }>;

/**
 * A parent LLM span (ai.generateText) whose input or output is its LLM child's
 * (doGenerate) is read from the child, so the child's turns come in order.
 */
function findCopies(spans: SpanData[], llm: Map<number, LlmMessages>, stats: TranscriptStats) {
  const sideText = (messages: Msg[] | undefined) =>
    squash((messages ?? []).map((m) => m.text).join("\n"));
  const readFrom: ReadFrom = new Map();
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
  return readFrom;
}

/** One conversation: the model calls that replay the same history. */
interface Thread {
  id: number;
  /** Keys of the thread's last input plus its output: what the next call replays. */
  seq: string[];
  /** Where each key is in `seq`; built when needed, dropped when `seq` changes. */
  at?: Map<string, number[]>;
  /** The thread's last system prompt, and the span that sent it. */
  system?: SystemPrompt;
  tools?: string;
}

interface SystemPrompt {
  text: string;
  span: number;
}

/** Chars at each end of a system prompt that index it for finding a similar one. */
const SIGNATURE_CHARS = 16;
/** Shorter prompts may share less than that at both ends; they are compared with the last few. */
const SHORT_PROMPT_CHARS = Math.ceil(SIGNATURE_CHARS / (SAME_TEXT_MIN_RATIO / 2));
const SHORT_PROMPTS_KEPT = 8;

/**
 * The last system prompts seen, by their first and last SIGNATURE_CHARS. Two prompts that
 * changedPart finds alike share at least SAME_TEXT_MIN_RATIO / 2 of the longer at one end, so a
 * prompt long enough shares one of the two signatures with any prompt like it.
 */
interface SystemIndex {
  byHead: Map<string, SystemPrompt>;
  byTail: Map<string, SystemPrompt>;
  short: SystemPrompt[];
}

/** A tool call a model made, open until a TOOL span answers it. */
interface OpenCall extends CallRef {
  span: number;
  thread: number;
  matched: boolean;
}

/** Everything the assembler has read so far, as it walks the spans' starts and ends. */
interface Assembler {
  spans: SpanData[];
  llm: Map<number, LlmMessages>;
  readFrom: ReadFrom;
  stats: TranscriptStats;
  /** The order turns are read in, with a place kept for a context input checked at its span's end. */
  slots: (Turn | null)[];
  /** The turns shown so far, which context is checked against, and their squashed text. */
  shown: Turn[];
  shownTexts: string[];
  /** Every squashed text shown, for an exact match in one lookup. */
  shownTextSet: Set<string>;
  /** Slot of each span input waiting for its span's end. */
  pendingInputs: Map<number, number>;
  shownKeys: Set<string>;
  contextSpans: Set<number>;
  threads: Thread[];
  /** The threads whose last conversation holds each key: the only ones a call can join. */
  threadsWith: Map<string, Set<Thread>>;
  threadOf: Map<number, Thread>;
  calls: OpenCall[];
  /** What each TOOL span returned, by the id of the call it answers (or its own id). */
  resultsByCall: Map<string, string>;
  /** What the TOOL spans that answered a thread's calls returned. */
  resultsByThread: Map<number, Set<string>>;
  parsedInputs: number;
  systems: SystemIndex;
}

function show(a: Assembler, turn: Turn) {
  const text = squash(turn.text);
  a.shown.push(turn);
  a.shownTexts.push(text);
  a.shownTextSet.add(text);
}

function addTurn(a: Assembler, turn: Turn) {
  a.slots.push(turn);
  show(a, turn);
}

function newThread(a: Assembler): Thread {
  const thread: Thread = { id: a.threads.length + 1, seq: [] };
  a.threads.push(thread);
  return thread;
}

/** Sets the thread's last conversation, keeping threadsWith in step. */
function setSeq(a: Assembler, thread: Thread, seq: string[]) {
  for (const key of thread.seq) a.threadsWith.get(key)?.delete(thread);
  thread.seq = [];
  for (const key of seq) pushSeq(a, thread, key);
  thread.at = undefined;
}

function pushSeq(a: Assembler, thread: Thread, key: string) {
  thread.seq.push(key);
  thread.at = undefined;
  const threads = a.threadsWith.get(key);
  if (threads) threads.add(thread);
  else a.threadsWith.set(key, new Set([thread]));
}

function positions(thread: Thread): Map<string, number[]> {
  if (thread.at) return thread.at;
  const at = new Map<string, number[]>();
  thread.seq.forEach((key, i) => {
    const list = at.get(key);
    if (list) list.push(i);
    else at.set(key, [i]);
  });
  thread.at = at;
  return at;
}

/** How many of `messages` from `from` on equal `seq` from `at` on, one by one. */
function run(seq: string[], at: number, messages: Msg[], from: number): number {
  let n = 0;
  while (
    from + n < messages.length &&
    at + n < seq.length &&
    messages[from + n].key === seq[at + n]
  )
    n++;
  return n;
}

/** A run that starts inside a conversation, not at its head, needs this many messages. */
const MIN_INSIDE_RUN = 2;
/** Places in a conversation tried as the start of a run. */
const MAX_RUN_STARTS = 32;

/**
 * The longest run of `messages` from `from` on that the thread's last conversation holds in one
 * place: at its head (position `from`), or anywhere inside it when the run is MIN_INSIDE_RUN
 * long, as when a sliding window has dropped the oldest messages. A single message found inside
 * a conversation is more likely a new one that happens to repeat it (a hand-off note).
 */
function alignedRun(thread: Thread, messages: Msg[], from: number): number {
  if (from >= messages.length) return 0;
  const starts = positions(thread).get(messages[from].key) ?? [];
  let best = 0;
  for (let i = 0; i < starts.length && i < MAX_RUN_STARTS; i++) {
    const n = run(thread.seq, starts[i], messages, from);
    if ((starts[i] === from || n >= MIN_INSIDE_RUN) && n > best) best = n;
    if (from + best === messages.length) break;
  }
  return best;
}

/**
 * The thread whose last conversation holds the longest run of `messages` from their start (see
 * alignedRun). A system prompt that only changed a little (a timestamp) still matches when the
 * messages after it are the thread's; a similar prompt alone does not make two calls one thread,
 * since agents built from one template are still separate conversations.
 */
function pickThread(a: Assembler, messages: Msg[]): Thread {
  let best: Thread | undefined;
  let bestLength = 0;
  const first = messages[0];
  // Only a thread holding the first message (or, past a changed system prompt, the second) can
  // hold a run; in thread order, so the first of equal runs wins.
  const candidates = new Set(a.threadsWith.get(first.key));
  if (first.role === "system" && messages.length > 1)
    for (const thread of a.threadsWith.get(messages[1].key) ?? []) candidates.add(thread);
  for (const thread of [...candidates].sort((x, y) => x.id - y.id)) {
    let n = alignedRun(thread, messages, 0);
    if (n === 0 && first.role === "system" && thread.system !== undefined) {
      const rest = alignedRun(thread, messages, 1);
      if (rest > 0 && changedPart(first.text, thread.system.text) !== null) n = rest + 1;
    }
    if (n > bestLength) [best, bestLength] = [thread, n];
  }
  return best ?? newThread(a);
}

/** A prompt seen before that `text` changed a little: the thread's own, else the last like it. */
function similarSystem(
  a: Assembler,
  text: string,
  own: SystemPrompt | undefined,
): { previous: SystemPrompt; change: { was: string; now: string } } | null {
  const { byHead, byTail, short } = a.systems;
  const candidates = [own];
  if (text.length >= SHORT_PROMPT_CHARS) {
    candidates.push(byHead.get(text.slice(0, SIGNATURE_CHARS)));
    candidates.push(byTail.get(text.slice(-SIGNATURE_CHARS)));
  } else {
    for (let i = short.length - 1; i >= 0; i--) candidates.push(short[i]);
  }
  for (const previous of candidates) {
    if (!previous || previous.text === text) continue;
    const change = changedPart(text, previous.text);
    if (change) return { previous, change };
  }
  return null;
}

function rememberSystem(a: Assembler, prompt: SystemPrompt) {
  const { byHead, byTail, short } = a.systems;
  byHead.set(prompt.text.slice(0, SIGNATURE_CHARS), prompt);
  byTail.set(prompt.text.slice(-SIGNATURE_CHARS), prompt);
  // A prompt is alike only to one no more than 1 / SAME_TEXT_MIN_RATIO times as long.
  if (prompt.text.length < SHORT_PROMPT_CHARS / SAME_TEXT_MIN_RATIO) {
    short.push(prompt);
    if (short.length > SHORT_PROMPTS_KEPT) short.shift();
  }
}

/** How many of the latest turns a span's text is checked against for containing, or being in, one. */
const CONTEXT_SCAN_TURNS = 500;

/**
 * Text of `value` that no turn shows yet, as a context turn; null when every turn of it is shown.
 * A text equal to any turn's is shown; one that holds a turn's text (or is held by it) is looked
 * for among the latest CONTEXT_SCAN_TURNS turns, so a trace of many spans stays linear.
 */
function contextTurn(a: Assembler, span: SpanData, value: JsonValue, label: string): Turn | null {
  let text: string;
  const asMessages = typeof value === "string" ? null : inputMessages(value);
  if (asMessages) {
    const unseen = asMessages.messages.filter((m) => !a.shownKeys.has(m.key));
    if (unseen.length === 0) return null;
    text = unseen.map((m) => `${m.role}: ${m.text}`).join("\n");
  } else {
    text = compact(value);
    const flat = squash(text);
    if (!flat || a.shownTextSet.has(flat)) return null;
    const stop = Math.max(0, a.shownTexts.length - CONTEXT_SCAN_TURNS);
    for (let i = a.shownTexts.length - 1; i >= stop; i--) {
      const rest = leftover(flat, a.shownTexts[i]);
      if (rest === null) continue;
      if (!rest) return null;
      text = rest;
      label = `${label}, beyond what [${a.shown[i].span}] shows`;
      break;
    }
  }
  a.contextSpans.add(span.line.index);
  return { role: "span", text, span: span.line.index, label, kind: "span-context" };
}

function addContext(a: Assembler, span: SpanData, value: JsonValue, label: string) {
  const turn = contextTurn(a, span, value, label);
  if (turn) addTurn(a, turn);
}

/**
 * A span of another kind. Its input keeps its place in the order, but is checked against the turns
 * once the span has ended: an agent's input is usually the user message its first model call shows
 * next.
 */
function readContext(a: Assembler, span: SpanData, end: boolean) {
  const { index, kind, name } = span.line;
  if (!end) {
    if (span.input !== undefined) a.pendingInputs.set(index, a.slots.push(null) - 1);
    return;
  }
  const slot = a.pendingInputs.get(index);
  if (slot !== undefined && span.input !== undefined) {
    const turn = contextTurn(a, span, span.input, `${name} · ${kind} input`);
    if (turn) {
      a.slots[slot] = turn;
      show(a, turn);
    }
  }
  if (span.output !== undefined) addContext(a, span, span.output, `${name} · ${kind} output`);
}

/**
 * A replayed tool result is shown once, at its TOOL span, unless the model was sent other text.
 * A result with a call id is the same only as what the TOOL span answering that call returned;
 * one without is checked against the results of the thread's own calls. "differs": a TOOL span
 * answered the call, with other text.
 */
function replayedResult(a: Assembler, msg: Msg, thread: Thread): "same" | "differs" | "unknown" {
  const same = msg.results.every((r) =>
    r.id !== undefined
      ? a.resultsByCall.get(r.id) === r.key
      : (a.resultsByThread.get(thread.id)?.has(r.key) ?? false),
  );
  if (same) return "same";
  if (msg.results.some((r) => r.id !== undefined && a.resultsByCall.has(r.id))) return "differs";
  return "unknown";
}

/**
 * Which of `messages` replay the thread's last conversation: each message
 * is looked for in order, after the last one found, so a k-th copy is a replay only when the
 * previous conversation has a k-th copy at or after that place.
 */
function replays(thread: Thread, messages: Msg[]): boolean[] {
  const at = positions(thread);
  // Per key, how far its positions have been used; the place found only moves forward.
  const used = new Map<string, number>();
  let next = 0;
  return messages.map((msg) => {
    if (msg.empty) return false;
    const list = at.get(msg.key);
    if (!list) return false;
    let k = used.get(msg.key) ?? 0;
    while (k < list.length && list[k] < next) k++;
    used.set(msg.key, k);
    if (k === list.length) return false;
    next = list[k] + 1;
    used.set(msg.key, k + 1);
    return true;
  });
}

/** An LLM span's input: the messages its thread's previous conversation does not hold. */
function readInput(a: Assembler, span: SpanData) {
  const { stats } = a;
  const index = span.line.index;
  if (a.readFrom.get(index)?.input !== undefined) return;
  const input = a.llm.get(index)?.input;
  if (!input) {
    const raw = llmInput(span);
    if (raw === undefined) return;
    stats.llm_spans_unparsed++;
    addContext(a, span, raw, `${span.line.name} · LLM input (not parsed as messages)`);
    return;
  }
  a.parsedInputs++;
  const keys = input.messages.map((m) => m.key);
  const thread = pickThread(a, input.messages);
  a.threadOf.set(index, thread);
  const tools = input.tools.join(", ");
  if (tools && tools !== thread.tools) {
    thread.tools = tools;
    addTurn(a, {
      role: "span",
      text: tools,
      span: index,
      label: "tools available",
      thread: thread.id,
      kind: "span-context",
    });
  }
  const replayed = replays(thread, input.messages);
  input.messages.forEach((msg, i) => {
    if (msg.empty) return;
    const previousSystem = thread.system;
    if (replayed[i]) {
      // The prompt keeps citing the span that showed it.
      if (msg.role === "system" && previousSystem?.text !== msg.text)
        thread.system = { text: msg.text, span: index };
      stats.replayed_messages_dropped++;
      return;
    }
    a.shownKeys.add(msg.key);
    const turn: Turn = {
      role: msg.role,
      text: msg.text,
      span: index,
      thread: thread.id,
      kind: "message",
    };
    // A prompt that differs from one seen before by a timestamp or an id shows only the change.
    const similar = msg.role === "system" ? similarSystem(a, msg.text, previousSystem) : null;
    if (msg.role === "system") {
      thread.system = { text: msg.text, span: index };
      rememberSystem(a, thread.system);
    }
    if (similar) {
      const { previous, change } = similar;
      stats.system_prompts_changed++;
      turn.text =
        `(system prompt changed from the one in [${previous.span}]; the rest is the same)\n` +
        `was: ${change.was}\nnow: ${change.now}`;
    }
    if (msg.resultsOnly) {
      const replay = replayedResult(a, msg, thread);
      if (replay === "same") {
        stats.tool_results_deduped_against_replay += msg.results.length;
        return;
      }
      if (replay === "differs") {
        turn.kind = "tool-replay";
        turn.label = "tool result as sent to model";
      }
    }
    addTurn(a, turn);
  });
  setSeq(a, thread, keys);
}

/** An LLM span's output: the model's turn, and the tool calls it makes. */
function readOutput(a: Assembler, span: SpanData) {
  const index = span.line.index;
  const from = a.readFrom.get(index);
  if (from?.output !== undefined) return;
  const output = a.llm.get(index)?.output ?? [];
  if (output.length === 0) return;
  const thread =
    a.threadOf.get(index) ??
    (from?.input !== undefined ? a.threadOf.get(from.input) : undefined) ??
    newThread(a);
  for (const msg of output) {
    if (msg.empty) continue;
    pushSeq(a, thread, msg.key);
    a.shownKeys.add(msg.key);
    addTurn(a, {
      role: msg.role,
      text: msg.text,
      span: index,
      thread: thread.id,
      kind: "llm-output",
    });
    for (const call of msg.calls)
      a.calls.push({ ...call, span: index, thread: thread.id, matched: false });
  }
}

/**
 * The open call a TOOL span answers: by call id, then name and arguments, then name, from model
 * calls that started before it. A tool that another tool runs answers that tool, so it never takes
 * a model's call.
 */
function matchCall(
  a: Assembler,
  span: SpanData,
  id: string | undefined,
  names: string[],
  args: string | undefined,
  insideTool: boolean,
): OpenCall | undefined {
  const { stats } = a;
  const index = span.line.index;
  const open = insideTool ? [] : a.calls.filter((c) => !c.matched && c.span < index);
  let call = id !== undefined ? open.find((c) => c.id === id) : undefined;
  if (insideTool) stats.tool_results_inside_tool++;
  else if (call) stats.tool_results_by_id++;
  else if ((call = open.find((c) => names.includes(c.name) && c.args === args)))
    stats.tool_results_by_name_and_args++;
  else if ((call = open.find((c) => names.includes(c.name)))) stats.tool_results_by_name++;
  else stats.tool_results_unmatched++;
  return call;
}

/** A TOOL span's result, after the call it answers. */
function readTool(a: Assembler, span: SpanData) {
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

  const parent = span.line.parent !== undefined ? a.spans[span.line.parent - 1].line : undefined;
  const insideTool = parent?.kind === "TOOL";
  const call = matchCall(a, span, id, names, args, insideTool);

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
    if (rawArgs !== undefined) turn.text = `input: ${compact(parsed(rawArgs))}\noutput: ${output}`;
    // Said plainly: the agent's own code ran it, which is not by itself a problem.
    turn.label =
      insideTool && parent
        ? `${names[0]} result, called inside [${parent.index}] ${parent.name}`
        : `${names[0]} result, not requested by a model call` +
          (parent ? `; called by [${parent.index}] ${parent.name}` : "");
  }
  const key = result === undefined ? "" : resultKey(result);
  const callId = call?.id ?? id;
  if (callId !== undefined && !a.resultsByCall.has(callId)) a.resultsByCall.set(callId, key);
  if (call) {
    const results = a.resultsByThread.get(call.thread);
    if (results) results.add(key);
    else a.resultsByThread.set(call.thread, new Set([key]));
  }
  addTurn(a, turn);
}

/** A span's start or end, in the order the assembler reads them. */
interface SpanEvent {
  end: boolean;
  span: SpanData;
}

/**
 * Inputs are read at a span's start and outputs at its end, so a parent's
 * answer follows its children's work. At the same instant, spans that end
 * come before spans that start, and a span's own start before its own end.
 * Without a start and end time on every span, the order is the span tree's
 * instead (see treeEvents).
 */
function spanEvents(spans: SpanData[]): SpanEvent[] {
  if (!spans.every((s) => Number.isFinite(s.start) && Number.isFinite(s.end)))
    return treeEvents(spans);
  const events: (SpanEvent & { at: number; phase: number; order: number })[] = [];
  for (const span of spans) {
    const i = span.line.index;
    events.push({ at: span.start, phase: 1, order: 2 * i, end: false, span });
    if (span.end > span.start) events.push({ at: span.end, phase: 0, order: -i, end: true, span });
    else events.push({ at: span.start, phase: 1, order: 2 * i + 1, end: true, span });
  }
  events.sort((x, y) => x.at - y.at || x.phase - y.phase || x.order - y.order);
  return events;
}

/**
 * Starts and ends in span-tree order: a span starts, then its children run in
 * start order, then it ends, so a parent's answer still follows its
 * children's work. A loop, not recursion, so deep nesting can't overflow the
 * stack. A span whose parent chain loops back is read from where the walk
 * first finds it.
 */
function treeEvents(spans: SpanData[]): SpanEvent[] {
  const children = new Map<number, SpanData[]>();
  const roots: SpanData[] = [];
  for (const span of spans) {
    const parent = span.line.parent;
    if (parent === undefined || parent === span.line.index) {
      roots.push(span);
      continue;
    }
    const list = children.get(parent);
    if (list) list.push(span);
    else children.set(parent, [span]);
  }
  const events: SpanEvent[] = [];
  const visited = new Set<number>();
  const walk = (root: SpanData) => {
    // Each entry is a span and how many of its children have been walked.
    const stack: [SpanData, number][] = [[root, 0]];
    visited.add(root.line.index);
    events.push({ end: false, span: root });
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const kids = children.get(top[0].line.index) ?? [];
      const next = kids[top[1]++];
      if (next === undefined) {
        stack.pop();
        events.push({ end: true, span: top[0] });
      } else if (!visited.has(next.line.index)) {
        visited.add(next.line.index);
        events.push({ end: false, span: next });
        stack.push([next, 0]);
      }
    }
  };
  for (const root of roots) walk(root);
  for (const span of spans) if (!visited.has(span.line.index)) walk(span);
  return events;
}

export function buildTraceTranscript(
  spansJsonl: string,
  opts?: { redact?: boolean },
): TraceTranscript | null {
  const { spans, traceId, skippedLines, droppedMetadata, repeatedMetadata } = readSpans(
    spansJsonl,
    opts?.redact ?? false,
  );
  const stats = emptyStats(spans.length, skippedLines);
  stats.metadata_values_dropped = droppedMetadata;
  stats.metadata_values_repeated = repeatedMetadata;

  const llm = new Map<number, LlmMessages>();
  for (const span of spans) {
    if (span.line.kind !== "LLM") continue;
    stats.llm_spans++;
    const input = llmInput(span);
    llm.set(span.line.index, {
      input: input === undefined ? null : inputMessages(input),
      output: span.output !== undefined ? outputMessages(span.output) : sdkOutput(span.metadata),
    });
  }

  const a: Assembler = {
    spans,
    llm,
    readFrom: findCopies(spans, llm, stats),
    stats,
    slots: [],
    shown: [],
    shownTexts: [],
    shownTextSet: new Set(),
    pendingInputs: new Map(),
    shownKeys: new Set(),
    contextSpans: new Set(),
    threads: [],
    threadsWith: new Map(),
    threadOf: new Map(),
    calls: [],
    resultsByCall: new Map(),
    resultsByThread: new Map(),
    parsedInputs: 0,
    systems: { byHead: new Map(), byTail: new Map(), short: [] },
  };

  for (const { end, span } of spanEvents(spans)) {
    const { kind } = span.line;
    if (kind === "LLM") {
      if (end) readOutput(a, span);
      else readInput(a, span);
    } else if (kind === "TOOL") {
      if (end) readTool(a, span);
    } else {
      readContext(a, span, end);
    }
  }

  if (a.parsedInputs === 0) return null;
  const turns = a.slots.filter((turn): turn is Turn => turn !== null);
  stats.turns = turns.length;
  stats.threads = a.threads.length;
  stats.spans_rendered_as_turns = a.contextSpans.size;
  return { trace_id: traceId, turns, spans: spans.map((s) => s.line), stats };
}
