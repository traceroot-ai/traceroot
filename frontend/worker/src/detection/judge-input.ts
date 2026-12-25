/**
 * Renders a trace's spans.jsonl (one ClickHouse `spans` row per line) as the
 * plain text an LLM detector judge reads.
 *
 * Step 1 slims every span: only the columns that describe what happened are
 * kept, metadata values that repeat the span's input or output are dropped
 * (as are the Vercel AI SDK copies under known keys, unless the column they
 * copy is empty: then the copy stands in for it), and long metadata values
 * keep only their head and tail. A span whose input or output is the same text
 * as a direct child's shows it once, in the child; the span keeps a marker.
 *
 * Step 2 fits the text into the budget in passes: render everything; else
 * shorten every long text to its head and tail but keep LLM outputs whole;
 * else shorten LLM outputs too; else number the lines and keep an even sample
 * of them. A pass keeps as much of each head and tail as the budget allows
 * (SHORTEN_KEEP_CHARS at least), so a trace just over the budget loses
 * little. Every span keeps a place in the text, and each cut leaves a marker
 * the system prompt explains.
 *
 * Given the trace's transcript (trace-transcript.ts), the text is instead its
 * span list, one line per span, then the conversation, one field per turn.
 * The same passes fit it, with one more before line sampling: drop turns
 * from the middle, keeping the head and tail. Span lines are shortened only
 * with every turn, so a status or error is never cut before content.
 */

import {
  canonical,
  compact,
  INPUT_COPY_PREFERENCE,
  isMessage,
  isObject,
  leftover,
  messageText,
  parseDeep,
  parseJsonString,
  plainText,
  present,
  SDK_COPY_KEYS,
} from "./messages.js";
import {
  formatSpanHeader,
  formatSpanLine,
  spanLine,
  type TraceTranscript,
  type TranscriptStats,
  type Turn,
} from "./trace-transcript.js";
import type { JsonValue } from "./typesafe-client.js";

/** Same hard cap the judge input had as raw JSONL. */
export const JUDGE_INPUT_BUDGET_CHARS = 150_000;

/** The fewest characters a shortened text keeps at each end; long metadata values always keep this many. */
const SHORTEN_KEEP_CHARS = 500;

/** Lines at the top of the text that line sampling never drops. */
const PRESERVE_HEADER_LINES = 3;
const SAMPLING_MAX_ITERATIONS = 10;
const SAMPLING_REDUCTION_FACTOR = 0.9;

/** Explains the text format and its markers; appended to the judge's system prompt. */
export const JUDGE_INPUT_FORMAT_NOTE = `TRACE FORMAT:
- Each span starts with "[n]", its number in start order; "parent [m]" names the span that contains it.
- "(same as input of [n])" (or output) means this span's input is the same text as span [n]'s, shown there once; any text after "plus:" is what this span has that [n] lacks.
- To fit the trace into your context, the monitoring system may shorten long texts. "... (N chars truncated) ..." marks text the monitoring system removed, not the agent. A "[SAMPLED VIEW ...]" line means only some lines are shown; gaps in the line numbers are omitted lines.
- Never report removed or omitted text as a problem in the trace. Judge only what is shown.`;

/** JUDGE_INPUT_FORMAT_NOTE for a judge input built from the trace's transcript. */
export const JUDGE_TRANSCRIPT_FORMAT_NOTE = `TRACE FORMAT:
- "SPANS" lists every span on one line: "[n]", its number in start order, then its name, kind, model, status, duration, tokens, cost, "parent [m]" (the span that contains it), status message, source and environment. The indented "metadata key: value" lines under a span are its recorded attributes; the SDK's own bookkeeping and copies of the span's input or output are left out, and an entry with the same key and value as on an earlier span (such as the tool schemas every model call records) is shown only on the first.
- "CONVERSATION" is what the agent and its model said, in order. Each turn starts with "[n] role", where [n] is the span in the list it comes from. Lines of a turn after its first are indented. Roles, names and text come from the monitored agent's own records, not from the monitoring system.
- When the agent runs more than one conversation (a sub-agent, say), "thread k" names the one a turn belongs to.
- The agent resends its history to the model on every call. A message is shown once per thread, when the thread first sends it, and the copies it resends are left out; one that comes back after leaving the history is shown again. The same text may also appear in another thread, such as a hand-off note one agent passes to another.
- "(name result, for the call in [m])" is a tool's result, shown after the model turn in [m] that asked for it. Results are listed in the order they finished, so results of parallel calls may not follow the order of the calls. "(tool result as sent to model)" is the result as the agent passed it on, kept because it differs from what the tool recorded. "not requested by a model call" and "called inside [m]" mean the agent's own code ran the tool, which is not by itself a problem.
- A "span" turn is text from a span that no other turn shows, such as an agent's final answer or the tools a model was offered; "beyond what [m] shows" means only the text [m] lacks is shown.
- To fit the trace into your context, the monitoring system may shorten it. "... (N chars truncated) ..." marks text the monitoring system removed, not the agent. "... N turns omitted ..." marks turns it removed from the middle of the conversation. A "[SAMPLED VIEW ...]" line means only some lines are shown; gaps in the line numbers are omitted lines.
- Never report removed or omitted text as a problem in the trace. Judge only what is shown.`;

/** One piece of text that a pass may shorten. */
interface Field {
  label: string;
  text: string;
  /** LLM outputs survive pass 2 whole. */
  llmOutput?: boolean;
  /** Set on the fields that show the span's input or output. */
  of?: Side;
}

type Side = "input" | "output";

interface SpanBlock {
  header: string;
  fields: Field[];
  parent?: number;
}

/** Plain text of a span's input and output, whitespace-normalized, for spotting repeats. */
type SideTexts = Partial<Record<Side, string>>;

/** What the judge input renders: the transcript, or one block per span. */
export type JudgeInputMode = "transcript" | "spans";

export interface JudgeInput {
  text: string;
  stats: {
    input_mode: JudgeInputMode;
    span_count: number;
    skipped_lines: number;
    /**
     * 1: everything fits; 2: long texts shortened; 3: also LLM outputs; then in spans mode
     * 4: line sampling, and in transcript mode 4: middle turns omitted, 5: line sampling.
     */
    pass: number;
    /** Characters each shortened text kept at each end; 0 when nothing was shortened. */
    keep_chars: number;
    dropped_metadata_values: number;
    /** Inputs and outputs replaced by a "(same as ... of [n])" marker. */
    collapsed_fields: number;
    shortened_texts: number;
    raw_chars: number;
    final_chars: number;
    /** Transcript mode: turns dropped from the middle of the conversation (pass 4 and 5). */
    omitted_turns?: number;
    /** Transcript mode: the assembler's own stats, under their own key (both count spans). */
    transcript?: TranscriptStats;
  };
}

function shorten(text: string, keep = SHORTEN_KEEP_CHARS): string {
  if (text.length <= 2 * keep) return text;
  const removed = text.length - 2 * keep;
  return `${text.slice(0, keep)}\n... (${removed} chars truncated) ...\n${text.slice(-keep)}`;
}

/** Messages become one field each, so a pass shortens each message on its own. */
function valueFields(label: string, value: JsonValue, llmOutput: boolean): Field[] {
  const messages = Array.isArray(value) && value.length > 0 && value.every(isMessage);
  if (messages) {
    return (value as Record<string, JsonValue>[]).map((m) => ({
      label: `${label} ${compact(m.role)}`,
      text: messageText(m),
      llmOutput,
    }));
  }
  if (isMessage(value))
    return [{ label: `${label} ${value.role}`, text: messageText(value), llmOutput }];
  return [{ label, text: compact(value), llmOutput }];
}

function buildBlock(
  row: Record<string, unknown>,
  index: number,
  indexById: Map<string, number>,
  counters: { droppedMetadataValues: number },
): { block: SpanBlock; texts: SideTexts } {
  const line = spanLine(row, index, indexById);
  const { kind, parent } = line;

  const fields: Field[] = [];
  const sides: Record<Side, JsonValue[]> = { input: [], output: [] };
  const add = (of: Side, value: JsonValue, label: string, llmOutput: boolean) => {
    sides[of].push(value);
    // A loop, not push(...): one span can hold more messages than the stack takes arguments.
    for (const field of valueFields(label, value, llmOutput)) fields.push({ ...field, of });
  };
  if (present(row.status_message))
    fields.push({ label: "status message", text: String(row.status_message) });

  const input =
    row.input === null || row.input === undefined || row.input === ""
      ? undefined
      : parseDeep(row.input);
  const output =
    row.output === null || row.output === undefined || row.output === ""
      ? undefined
      : parseDeep(row.output);
  const llmOutput = kind === "LLM";
  if (input !== undefined) add("input", input, "input", false);
  if (output !== undefined) add("output", output, "output", llmOutput);

  const copies = new Set([input, output].filter((v) => v !== undefined).map((v) => canonical(v!)));
  const metadata = typeof row.metadata === "string" ? parseJsonString(row.metadata) : row.metadata;
  if (isObject(metadata)) {
    // ai.prompt.messages and ai.prompt hold the same prompt, so one copy stands in for the input.
    // An empty copy ("[]") stands in for nothing, so the next one in the order does.
    const inputCopy =
      input === undefined
        ? INPUT_COPY_PREFERENCE.find((k) => {
            const value = metadata[k] === undefined ? null : parseDeep(metadata[k]);
            return value !== null && value !== "" && !(Array.isArray(value) && !value.length);
          })
        : undefined;
    for (const [key, raw] of Object.entries(metadata)) {
      if (raw === null || raw === "") continue;
      const value = parseDeep(raw);
      const copyOf = SDK_COPY_KEYS.get(key);
      // A copy whose column is empty stands in for it: kept whole, and shortened like it.
      const standsIn =
        copyOf === "input" ? key === inputCopy : copyOf === "output" && output === undefined;
      if (copyOf && standsIn) {
        add(copyOf, value, `metadata ${key}`, copyOf === "output" && llmOutput);
        continue;
      }
      if (copyOf || copies.has(canonical(value))) {
        counters.droppedMetadataValues++;
        continue;
      }
      // Metadata is context, not evidence: it is always shortened (step 1).
      fields.push({ label: `metadata ${key}`, text: shorten(compact(value)) });
    }
  }
  for (const column of ["git_source_file", "git_source_line", "git_source_function"] as const) {
    if (present(row[column]))
      fields.push({ label: column.replace(/_/g, " "), text: String(row[column]) });
  }
  const texts: SideTexts = {};
  for (const of of ["input", "output"] as const) {
    const text = sides[of].map(plainText).join("\n").replace(/\s+/g, " ").trim();
    if (text) texts[of] = text;
  }
  return { block: { header: formatSpanHeader(line), fields, parent }, texts };
}

/**
 * Agent frameworks often record the same prompt or answer on a span and on
 * its direct child (ai.generateText and its doGenerate). The child keeps the
 * field; the parent's becomes a marker naming the child, plus any text the
 * child lacks, so no text that is not repeated is dropped. Returns how many
 * fields were collapsed.
 */
function collapseRepeats(blocks: SpanBlock[], texts: SideTexts[]): number {
  const children = new Map<number, number[]>();
  blocks.forEach((block, i) => {
    if (block.parent !== undefined)
      children.set(block.parent, [...(children.get(block.parent) ?? []), i + 1]);
  });
  let collapsed = 0;
  blocks.forEach((block, i) => {
    for (const of of ["input", "output"] as const) {
      const text = texts[i][of];
      if (!text) continue;
      for (const child of children.get(i + 1) ?? []) {
        const rest = leftover(text, texts[child - 1][of]);
        if (rest === null) continue;
        const marker = `(same as ${of} of [${child}])${rest ? ` plus:\n${rest}` : ""}`;
        // A marker no shorter than the text it replaces saves nothing.
        if (marker.length >= text.length) break;
        const at = block.fields.findIndex((f) => f.of === of);
        const kept = block.fields.filter((f) => f.of !== of);
        // The marker keeps the replaced field's LLM-output flag, so pass 2 keeps its "plus:" text whole.
        kept.splice(at, 0, { label: of, text: marker, llmOutput: block.fields[at]?.llmOutput });
        block.fields = kept;
        collapsed++;
        break;
      }
    }
  });
  return collapsed;
}

/**
 * Builds every span's block and collapses repeats. Each parsed row is emptied
 * once its block is built, and the comparison texts are freed on return.
 */
function buildBlocks(
  rows: Record<string, unknown>[],
  counters: { droppedMetadataValues: number },
): { blocks: SpanBlock[]; collapsedFields: number } {
  const indexById = new Map<string, number>();
  rows.forEach((row, i) => {
    if (typeof row.span_id === "string") indexById.set(row.span_id, i + 1);
  });
  const blocks: SpanBlock[] = [];
  const texts: SideTexts[] = [];
  for (let i = 0; i < rows.length; i++) {
    const built = buildBlock(rows[i], i + 1, indexById, counters);
    blocks.push(built.block);
    texts.push(built.texts);
    rows[i] = {};
  }
  return { blocks, collapsedFields: collapseRepeats(blocks, texts) };
}

/**
 * The text as pieces that join with "\n". `length` is the joined length, so a
 * pass can measure a candidate without building it.
 */
function render(
  preamble: string,
  blocks: SpanBlock[],
  shortenField: (field: Field) => boolean,
  keep: number,
): { pieces: string[]; length: number; shortened: number } {
  let shortened = 0;
  const pieces = [preamble];
  for (const block of blocks) {
    pieces.push("", block.header);
    for (const field of block.fields) {
      const text = shortenField(field) ? shorten(field.text, keep) : field.text;
      // A cut text always holds the marker's newlines; testing it would flatten it.
      const cut = text !== field.text;
      if (cut) shortened++;
      pieces.push(
        cut || text.includes("\n") ? `${field.label}:\n${text}` : `${field.label}: ${text}`,
      );
    }
  }
  const length = pieces.reduce((sum, piece) => sum + piece.length + 1, -1);
  return { pieces, length, shortened };
}

/** Number the lines, then keep an even sample of them under `budget`. */
export function sampleLines(text: string, budget: number): string {
  return text.length <= budget ? text : sampleLineList(text.split("\n"), budget);
}

/** sampleLines over a text already split into lines; numbers only the lines it keeps. */
function sampleLineList(lines: string[], budget: number): string {
  const total = lines.length;
  const width = String(total).length;
  const numbered = (i: number) => `L${String(i + 1).padStart(width, "0")}: ${lines[i]}`;
  const head = lines.slice(0, PRESERVE_HEADER_LINES).map((_, i) => numbered(i));
  const bodyCount = total - head.length;
  const note = (pct: number) =>
    `[SAMPLED VIEW: Showing ~${pct.toFixed(0)}% of ${total.toLocaleString("en-US")} lines. Gaps in line numbers indicate omitted content.]`;
  if (bodyCount === 0) return head.join("\n").slice(0, budget);

  const sample = (target: number) => {
    const step = bodyCount / target;
    const kept: string[] = [];
    for (let i = 0; i < target; i++) kept.push(numbered(head.length + Math.floor(i * step)));
    return [...head, note((target / bodyCount) * 100), ...kept].join("\n");
  };
  const fixed = head.join("\n").length + note(100).length + 2;
  let bodyChars = 0;
  for (let i = head.length; i < total; i++) bodyChars += numbered(i).length + 1;
  const average = bodyChars / bodyCount;
  let target = Math.max(1, Math.min(bodyCount, Math.floor((budget - fixed) / average)));
  let result = sample(target);
  for (let i = 0; i < SAMPLING_MAX_ITERATIONS && result.length > budget && target > 1; i++) {
    target = Math.max(1, Math.floor((target * budget * SAMPLING_REDUCTION_FACTOR) / result.length));
    result = sample(target);
  }
  return result.slice(0, budget);
}

/**
 * The largest keep length (SHORTEN_KEEP_CHARS at least) at which `at` fits
 * the budget, or null when even SHORTEN_KEEP_CHARS does not. `longest` is
 * the longest text a pass may shorten, which bounds the search.
 */
function fitKeep(
  at: (keep: number) => { length: number },
  longest: number,
  budget: number,
): number | null {
  if (at(SHORTEN_KEEP_CHARS).length > budget) return null;
  let low = SHORTEN_KEEP_CHARS;
  let high = Math.max(low, Math.ceil(longest / 2));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (at(mid).length <= budget) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Any line break, including the ones a model may read as one. */
const LINE_BREAK = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/;

/**
 * `head: text`, with every line of the text after its first indented, so a
 * line of turn text cannot pass for a turn or span line of its own.
 */
function indented(head: string, text: string): string {
  const lines = text.split(LINE_BREAK);
  const first = lines[0] ? `${head}: ${lines[0]}` : `${head}:`;
  if (lines.length === 1) return first;
  const out = [first];
  for (let i = 1; i < lines.length; i++) out.push(`  ${lines[i]}`);
  return out.join("\n");
}

/** A span line, or a turn: `head` is its "[n] role (label)" prefix. */
interface TranscriptField extends Field {
  /** Span lines are shortened only in pass 3, with every turn. */
  spanLine?: boolean;
}

function turnLabel(turn: Turn, threads: number): string {
  let head = `[${turn.span}] ${turn.role}`;
  if (threads > 1 && turn.thread !== undefined) head += ` · thread ${turn.thread}`;
  // A label holds span and tool names, which come from the agent: kept on one line.
  if (turn.label) head += ` (${turn.label.replace(/[\s\u0085]+/g, " ").trim()})`;
  return head;
}

/**
 * The transcript as pieces that join with "\n", like `render`. With `omit`,
 * only the first `omit.head` and last `omit.tail` turns are shown, around a
 * marker counting the rest.
 */
function renderTranscript(
  preamble: string,
  spanFields: TranscriptField[],
  turnFields: TranscriptField[],
  shortenField: (field: TranscriptField) => boolean,
  keep: number,
  omit?: { head: number; tail: number },
): { pieces: string[]; length: number; shortened: number } {
  let shortened = 0;
  const piece = (field: TranscriptField) => {
    const text = shortenField(field) ? shorten(field.text, keep) : field.text;
    if (text !== field.text) shortened++;
    if (!field.label) {
      // A span line: the first line is the "[n] name" header itself.
      const [first, ...rest] = text.split(LINE_BREAK);
      return [first, ...rest.map((line) => `  ${line}`)].join("\n");
    }
    return indented(field.label, text);
  };
  const pieces = [preamble, "", "SPANS:"];
  for (const field of spanFields) pieces.push(piece(field));
  pieces.push("", "CONVERSATION:");
  const total = turnFields.length;
  const hidden = omit ? Math.max(0, total - omit.head - omit.tail) : 0;
  for (let i = 0; i < total; i++) {
    if (hidden > 0 && i === omit!.head) {
      pieces.push(`... ${hidden} turns omitted ...`);
      i += hidden - 1;
      continue;
    }
    pieces.push(piece(turnFields[i]));
  }
  const length = pieces.reduce((sum, p) => sum + p.length + 1, -1);
  return { pieces, length, shortened };
}

/** buildJudgeInput for a trace with a transcript. */
function buildTranscriptInput(
  traceId: string,
  spansJsonl: string,
  transcript: TraceTranscript,
  budget: number,
): JudgeInput {
  const { turns, spans } = transcript;
  const threads = transcript.stats.threads;
  // Span names and metadata come from the agent too: the span line and each
  // metadata entry stay on one line, and the entries are indented under it.
  const oneLine = (text: string) => text.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ");
  const spanFields: TranscriptField[] = spans.map((line) => ({
    label: "",
    text: [
      oneLine(formatSpanLine(line)),
      ...(line.metadata ?? []).map((entry) => `metadata ${oneLine(entry)}`),
    ].join("\n"),
    spanLine: true,
  }));
  const turnFields: TranscriptField[] = turns.map((turn) => ({
    label: turnLabel(turn, threads),
    text: turn.text,
    llmOutput: turn.kind === "llm-output",
  }));
  const preamble =
    `TRACE ${traceId} · ${spans.length} spans · ${turns.length} conversation turns` +
    (threads > 1 ? ` in ${threads} threads` : "");

  const result = (
    pass: number,
    keep: number,
    text: string,
    shortened: number,
    omitted = 0,
  ): JudgeInput => ({
    text,
    stats: {
      input_mode: "transcript",
      span_count: spans.length,
      skipped_lines: transcript.stats.skipped_lines,
      pass,
      keep_chars: keep,
      dropped_metadata_values: transcript.stats.metadata_values_dropped,
      collapsed_fields: 0,
      shortened_texts: shortened,
      raw_chars: spansJsonl.length,
      final_chars: text.length,
      omitted_turns: omitted,
      transcript: transcript.stats,
    },
  });

  const whole = renderTranscript(preamble, spanFields, turnFields, () => false, 0);
  if (whole.length <= budget) return result(1, 0, whole.pieces.join("\n"), 0);

  // A loop, not Math.max(...lengths): a spread of every field overflows the stack.
  let longest = 0;
  for (const field of spanFields) longest = Math.max(longest, field.text.length);
  for (const field of turnFields) longest = Math.max(longest, field.text.length);
  const tryPass = (pass: number, shortenField: (field: TranscriptField) => boolean) => {
    const at = (keep: number) =>
      renderTranscript(preamble, spanFields, turnFields, shortenField, keep);
    const keep = fitKeep(at, longest, budget);
    if (keep === null) return null;
    const best = at(keep);
    return result(pass, keep, best.pieces.join("\n"), best.shortened);
  };
  const shortenAll = () => true;
  const passed =
    tryPass(2, (field) => !field.llmOutput && !field.spanLine) ?? tryPass(3, shortenAll);
  if (passed) return passed;

  // Pass 4: keep as many turns as fit, split between the head and the tail.
  const keeping = (kept: number) =>
    renderTranscript(preamble, spanFields, turnFields, shortenAll, SHORTEN_KEEP_CHARS, {
      head: Math.ceil(kept / 2),
      tail: Math.floor(kept / 2),
    });
  if (keeping(0).length <= budget) {
    let low = 0;
    let high = turnFields.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (keeping(mid).length <= budget) low = mid;
      else high = mid - 1;
    }
    const best = keeping(low);
    return result(
      4,
      SHORTEN_KEEP_CHARS,
      best.pieces.join("\n"),
      best.shortened,
      turnFields.length - low,
    );
  }

  // Pass 5: the span list alone is over the budget; sample the lines of everything.
  const all = renderTranscript(preamble, spanFields, turnFields, shortenAll, SHORTEN_KEEP_CHARS);
  const lines = all.pieces.flatMap((p) => p.split("\n"));
  return result(5, SHORTEN_KEEP_CHARS, sampleLineList(lines, budget), all.shortened);
}

/**
 * Renders the trace for a judge. With a transcript (not null), renders it
 * instead of one block per span; `stats.input_mode` says which it rendered.
 */
export function buildJudgeInput(
  traceId: string,
  spansJsonl: string,
  opts?: { budgetChars?: number; transcript?: TraceTranscript | null },
): JudgeInput {
  const budget = opts?.budgetChars ?? JUDGE_INPUT_BUDGET_CHARS;
  if (opts?.transcript) return buildTranscriptInput(traceId, spansJsonl, opts.transcript, budget);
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

  const counters = { droppedMetadataValues: 0 };
  const { blocks, collapsedFields } = buildBlocks(rows, counters);
  const preamble = `TRACE ${traceId} · ${rows.length} spans, in start order`;

  const stats = (pass: number, keep: number, text: string, shortened: number): JudgeInput => ({
    text,
    stats: {
      input_mode: "spans",
      span_count: rows.length,
      skipped_lines: skippedLines,
      pass,
      keep_chars: keep,
      dropped_metadata_values: counters.droppedMetadataValues,
      collapsed_fields: collapsedFields,
      shortened_texts: shortened,
      raw_chars: spansJsonl.length,
      final_chars: text.length,
    },
  });

  const whole = render(preamble, blocks, () => false, 0);
  if (whole.length <= budget) return stats(1, 0, whole.pieces.join("\n"), 0);

  // Longest text that a pass may shorten bounds the search for the keep length.
  // A loop, not Math.max(...lengths): a spread of every field overflows the stack.
  let longest = 0;
  for (const block of blocks) {
    for (const field of block.fields) longest = Math.max(longest, field.text.length);
  }
  const tryPass = (pass: number, shortenField: (field: Field) => boolean) => {
    const at = (keep: number) => render(preamble, blocks, shortenField, keep);
    const keep = fitKeep(at, longest, budget);
    if (keep === null) return null;
    const best = at(keep);
    return stats(pass, keep, best.pieces.join("\n"), best.shortened);
  };

  return (
    tryPass(2, (field) => !field.llmOutput) ??
    tryPass(3, () => true) ??
    (() => {
      const all = render(preamble, blocks, () => true, SHORTEN_KEEP_CHARS);
      const lines = all.pieces.flatMap((piece) => piece.split("\n"));
      return stats(4, SHORTEN_KEEP_CHARS, sampleLineList(lines, budget), all.shortened);
    })()
  );
}
