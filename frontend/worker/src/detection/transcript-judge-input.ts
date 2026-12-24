/**
 * Renders a trace's transcript (trace-transcript.ts) as the plain text an LLM
 * detector judge reads: the span list, one line per span, then the
 * conversation, turn by turn.
 *
 * Passes fit the text into the budget, each tried only when the one before it
 * is not enough:
 * - "whole": render everything.
 * - "shorten_context": shorten long turns to their head and tail, but keep
 *   LLM outputs and span lines whole.
 * - "shorten_all": shorten LLM outputs and span lines too.
 * - "omit_turns": also drop turns from the middle of the conversation.
 * - "sample_lines": number the lines and keep an even sample of them.
 */

import {
  type JudgeInput,
  largestFitting,
  sampleLineList,
  shorten,
  SHORTEN_KEEP_CHARS,
  type TranscriptInputStats,
} from "./judge-input.js";
import { formatSpanLine, LINE_BREAK, oneLine, type SpanLine } from "./span-line.js";
import type { TraceTranscript, Turn } from "./trace-transcript.js";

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

/** A piece of the text that a pass may shorten: a span's lines, or a turn. */
type Field =
  | { kind: "span"; text: string }
  | { kind: "turn"; head: string; text: string; llmOutput: boolean };

interface Layout {
  preamble: string;
  spans: Field[];
  turns: Field[];
}

/** Names and metadata come from the agent, so each is kept on one line. */
function spanField(line: SpanLine): Field {
  const metadata = (line.metadata ?? []).map((entry) => `metadata ${oneLine(entry)}`);
  return { kind: "span", text: [oneLine(formatSpanLine(line)), ...metadata].join("\n") };
}

function turnField(turn: Turn, threads: number): Field {
  let head = `[${turn.span}] ${turn.role}`;
  if (threads > 1 && turn.thread !== undefined) head += ` · thread ${turn.thread}`;
  // A label holds span and tool names, which come from the agent too.
  if (turn.label) head += ` (${oneLine(turn.label).replace(/\s+/g, " ").trim()})`;
  return { kind: "turn", head, text: turn.text, llmOutput: turn.kind === "llm-output" };
}

/**
 * Every line after a field's first is indented, so a line of the agent's text
 * cannot pass for a turn or span line of its own.
 */
function renderField(field: Field, text: string): string {
  const [first, ...rest] = text.split(LINE_BREAK);
  const start = field.kind === "span" ? first : `${field.head}:${first && ` ${first}`}`;
  return [start, ...rest.map((line) => `  ${line}`)].join("\n");
}

/**
 * The text as pieces that join with "\n". `length` is the joined length, so a
 * pass can measure a candidate without building it. Turns past `shownTurns`
 * are dropped from the middle, around a marker that counts them.
 */
function render(
  { preamble, spans, turns }: Layout,
  shortenField: (field: Field) => boolean,
  keep: number,
  shownTurns: number,
): { pieces: string[]; length: number; shortened: number } {
  let shortened = 0;
  const piece = (field: Field) => {
    const text = shortenField(field) ? shorten(field.text, keep) : field.text;
    if (text !== field.text) shortened++;
    return renderField(field, text);
  };
  const omitted = turns.length - shownTurns;
  const headTurns = Math.ceil(shownTurns / 2);
  const pieces = [
    preamble,
    "",
    "SPANS:",
    ...spans.map(piece),
    "",
    "CONVERSATION:",
    ...turns.slice(0, headTurns).map(piece),
    ...(omitted > 0 ? [`... ${omitted} turns omitted ...`] : []),
    ...turns.slice(headTurns + omitted).map(piece),
  ];
  const length = pieces.reduce((sum, p) => sum + p.length + 1, -1);
  return { pieces, length, shortened };
}

/** `rawChars` is the size of the spans.jsonl the transcript was built from, for the stats. */
export function buildTranscriptJudgeInput(
  traceId: string,
  transcript: TraceTranscript,
  opts: { budgetChars: number; rawChars: number },
): JudgeInput<TranscriptInputStats> {
  const budget = opts.budgetChars;
  const { threads } = transcript.stats;
  const turnCount = transcript.turns.length;
  const layout: Layout = {
    preamble:
      `TRACE ${traceId} · ${transcript.spans.length} spans · ${turnCount} conversation turns` +
      (threads > 1 ? ` in ${threads} threads` : ""),
    spans: transcript.spans.map(spanField),
    turns: transcript.turns.map((turn) => turnField(turn, threads)),
  };

  const result = (
    pass: TranscriptInputStats["pass"],
    keep: number,
    text: string,
    shortened: number,
    omittedTurns = 0,
  ): JudgeInput<TranscriptInputStats> => ({
    text,
    formatNote: JUDGE_TRANSCRIPT_FORMAT_NOTE,
    stats: {
      input_mode: "transcript",
      span_count: transcript.spans.length,
      skipped_lines: transcript.stats.skipped_lines,
      pass,
      keep_chars: keep,
      dropped_metadata_values: transcript.stats.metadata_values_dropped,
      shortened_texts: shortened,
      raw_chars: opts.rawChars,
      final_chars: text.length,
      omitted_turns: omittedTurns,
      transcript: transcript.stats,
    },
  });

  const whole = render(layout, () => false, 0, turnCount);
  if (whole.length <= budget) return result("whole", 0, whole.pieces.join("\n"), 0);

  // The longest text bounds the search for the keep length.
  // A loop, not Math.max(...lengths): a spread of every field overflows the stack.
  let longest = 0;
  for (const field of [...layout.spans, ...layout.turns])
    longest = Math.max(longest, field.text.length);
  const tryShorten = (
    pass: TranscriptInputStats["pass"],
    shortenField: (field: Field) => boolean,
  ) => {
    const at = (keep: number) => render(layout, shortenField, keep, turnCount);
    const keep = largestFitting(
      SHORTEN_KEEP_CHARS,
      Math.ceil(longest / 2),
      (chars) => at(chars).length <= budget,
    );
    if (keep === null) return null;
    const best = at(keep);
    return result(pass, keep, best.pieces.join("\n"), best.shortened);
  };
  const shortenAll = () => true;
  const fitted =
    // Span lines wait for the next pass, so a status or error is not cut before content.
    tryShorten("shorten_context", (field) => field.kind === "turn" && !field.llmOutput) ??
    tryShorten("shorten_all", shortenAll);
  if (fitted) return fitted;

  const showing = (turns: number) => render(layout, shortenAll, SHORTEN_KEEP_CHARS, turns);
  const shown = largestFitting(0, turnCount, (turns) => showing(turns).length <= budget);
  if (shown !== null) {
    const best = showing(shown);
    const text = best.pieces.join("\n");
    return result("omit_turns", SHORTEN_KEEP_CHARS, text, best.shortened, turnCount - shown);
  }

  // The span list alone is over the budget.
  const all = showing(turnCount);
  const lines = all.pieces.flatMap((piece) => piece.split("\n"));
  const text = sampleLineList(lines, budget);
  return result("sample_lines", SHORTEN_KEEP_CHARS, text, all.shortened);
}
