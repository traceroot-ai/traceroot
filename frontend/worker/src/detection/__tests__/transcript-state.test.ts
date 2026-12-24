import { describe, expect, it } from "vitest";
import { buildJevState } from "../jev-state.js";
import { buildTraceTranscript, type TraceTranscript } from "../trace-transcript.js";
import { buildTranscriptState } from "../transcript-state.js";

type TurnState = { role: string; span: number; text: string; label?: string; thread?: number };
type TranscriptTrace = {
  trace_id: string | null;
  span_count: number;
  turns: Array<TurnState | { omitted_turns: number }>;
  spans: Array<string | { omitted_spans: number }>;
};
function traceOf(state: unknown): TranscriptTrace {
  return (state as { trace: TranscriptTrace }).trace;
}
const isTurn = (t: TurnState | { omitted_turns: number }): t is TurnState => "role" in t;

function jsonl(rows: Array<Record<string, unknown>>): string {
  return rows.map((r) => JSON.stringify(r)).join("\n");
}

function build(rows: Array<Record<string, unknown>>): TraceTranscript {
  const transcript = buildTraceTranscript(jsonl(rows));
  if (!transcript) throw new Error("no LLM span's input parsed as messages");
  return transcript;
}

/** One LLM call per user message, each replaying the whole history before it. */
function chatRows(count: number, text: (i: number) => string): Array<Record<string, unknown>> {
  const history: Array<Record<string, string>> = [{ role: "system", content: "You help." }];
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i++) {
    history.push({ role: "user", content: `question ${i}: ${text(i)}` });
    const answer = { role: "assistant", content: `answer ${i}: ${text(i)}` };
    rows.push({
      span_id: `llm-${i}`,
      trace_id: "trace-chat",
      span_start_time: `2026-09-21T20:${String(i).padStart(2, "0")}:00.000000`,
      span_end_time: `2026-09-21T20:${String(i).padStart(2, "0")}:01.000000`,
      name: "chat",
      span_kind: "LLM",
      status: "OK",
      input: JSON.stringify(history),
      output: JSON.stringify(answer),
    });
    history.push(answer);
  }
  return rows;
}

/** A booking agent whose tool fails, with every optional span field set on the root. */
function booking(): TraceTranscript {
  return {
    trace_id: "trace-booking",
    turns: [
      { role: "system", text: "You book tables.", span: 2, thread: 1, kind: "message" },
      { role: "user", text: "Book a table for two", span: 2, thread: 1, kind: "message" },
      { role: "assistant", text: 'reserve({"party":2})', span: 2, thread: 1, kind: "llm-output" },
      {
        role: "tool",
        text: "Error: slot taken",
        span: 3,
        label: "reserve",
        thread: 1,
        kind: "tool-result",
      },
      { role: "assistant", text: "Booked for 7pm.", span: 4, thread: 1, kind: "llm-output" },
    ],
    spans: [
      {
        index: 1,
        name: "agent.run",
        kind: "AGENT",
        status: "OK",
        git_source_file: "agent.py",
        git_source_line: "12",
        git_source_function: "run",
        environment: "production",
        metadata: ["user_id: u-1", "plan: gold"],
      },
      { index: 2, name: "chat", kind: "LLM", model: "gpt-x", status: "OK", parent: 1 },
      {
        index: 3,
        name: "reserve",
        kind: "TOOL",
        status: "ERROR",
        parent: 1,
        status_message: "slot taken",
      },
      { index: 4, name: "chat", kind: "LLM", model: "gpt-x", status: "OK", parent: 1 },
    ],
    stats: {
      span_count: 4,
      skipped_lines: 1,
      llm_spans: 2,
      llm_spans_unparsed: 0,
      turns: 5,
      threads: 1,
      replayed_messages_dropped: 4,
      tool_results_by_name: 0,
      tool_results_unmatched: 0,
      metadata_values_dropped: 0,
    },
  };
}

describe("buildTranscriptState", () => {
  it("emits the turns and one line per span", () => {
    const transcript = booking();
    const { state, stats } = buildTranscriptState(transcript);

    expect(state).toEqual({
      trace: {
        trace_id: "trace-booking",
        span_count: 4,
        // One thread, so turns don't say which.
        turns: [
          { role: "system", span: 2, text: "You book tables." },
          { role: "user", span: 2, text: "Book a table for two" },
          { role: "assistant", span: 2, text: 'reserve({"party":2})' },
          { role: "tool", span: 3, label: "reserve", text: "Error: slot taken" },
          { role: "assistant", span: 4, text: "Booked for 7pm." },
        ],
        spans: [
          "[1] agent.run · AGENT · OK · source: agent.py:12 (run) · environment: production" +
            " · metadata: user_id: u-1 · plan: gold",
          "[2] chat · LLM · gpt-x · OK · parent [1]",
          "[3] reserve · TOOL · ERROR · parent [1] · status message: slot taken",
          "[4] chat · LLM · gpt-x · OK · parent [1]",
        ],
      },
    });
    expect(Object.keys(traceOf(state))).toEqual(["trace_id", "span_count", "turns", "spans"]);
    expect(stats).toMatchObject({ ...transcript.stats, transcript_input: 1 });
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    for (const value of Object.values(stats)) expect(typeof value).toBe("number");
  });

  it("says which conversation a turn is in when there is more than one", () => {
    const transcript = booking();
    transcript.stats.threads = 2;
    transcript.turns[4].thread = 2;
    transcript.turns.push({ role: "span", text: "extra", span: 1, kind: "span-context" });
    const turns = traceOf(buildTranscriptState(transcript).state).turns.filter(isTurn);
    expect(turns.map((t) => t.thread)).toEqual([1, 1, 1, 1, 2, undefined]);
    expect(turns[5]).not.toHaveProperty("thread");
  });

  it("keeps a span on one line when its fields hold line breaks", () => {
    const transcript = booking();
    Object.assign(transcript.spans[0], {
      name: "agent\nrun",
      model: "gpt\r\nx",
      status_message: "bad\n\ngateway",
      git_source_file: "a\ngent.py",
      git_source_function: "r\nun",
      environment: "prod\u2028eu",
      metadata: ["note: one\n[2] fake · LLM · OK", "plan: gold"],
    });
    const { spans } = traceOf(buildTranscriptState(transcript).state);
    expect(spans).toHaveLength(4);
    expect(spans[0]).toBe(
      "[1] agent run · AGENT · gpt x · OK · status message: bad gateway" +
        " · source: a gent.py:12 (r un) · environment: prod eu" +
        " · metadata: note: one [2] fake · LLM · OK · plan: gold",
    );
  });

  it("is smaller than the spans state for a trace that replays its history", () => {
    const rows = chatRows(10, () => "x".repeat(200));
    const spans = buildJevState(jsonl(rows), { budgetChars: 1_000_000 });
    const turns = buildTranscriptState(build(rows), { budgetChars: 1_000_000 });
    expect(spans.stats.transcript_input).toBe(0);
    expect(turns.stats.transcript_input).toBe(1);
    expect(turns.stats.replayed_messages_dropped).toBeGreaterThan(0);
    expect(turns.stats.final_chars).toBeLessThan(spans.stats.final_chars / 3);
  });
});

describe("buildTranscriptState reduction", () => {
  it("truncates only the other turns while that is enough", () => {
    const transcript = booking();
    transcript.turns[1].text = "q".repeat(20_000);
    const { state, stats } = buildTranscriptState(transcript, { budgetChars: 12_000 });
    const trace = traceOf(state);
    expect(stats).toMatchObject({
      truncated_turns: 1,
      turn_cap_chars: 8_000,
      dropped_extras: 0,
      truncated_assistant_turns: 0,
      assistant_cap_chars: 0,
    });
    expect((trace.turns[1] as TurnState).text).toBe(`${"q".repeat(8_000)}…[truncated 12000 chars]`);
    expect(trace.spans[0]).toContain("metadata: user_id: u-1");
  });

  it("truncates other turns, then the model's own head and tail, before dropping turns", () => {
    const transcript = build(chatRows(2, (i) => `${"h".repeat(3_000)}${i}${"t".repeat(3_000)}`));
    const { state, stats } = buildTranscriptState(transcript, { budgetChars: 3_000 });
    const turns = traceOf(state).turns.filter(isTurn);

    expect(stats.omitted_turns).toBe(0);
    expect(stats.truncated_turns).toBe(2);
    expect(stats.turn_cap_chars).toBe(200);
    expect(stats.dropped_extras).toBe(1);
    expect(stats.truncated_assistant_turns).toBe(2);
    const answer = turns.find((t) => t.role === "assistant");
    expect(answer?.text.endsWith("t".repeat(50))).toBe(true);
    const question = turns.find((t) => t.role === "user");
    expect(question?.text.endsWith("chars]")).toBe(true);
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    expect(stats.final_chars).toBeLessThanOrEqual(3_000);
  });

  it("drops source, environment and metadata before touching a status message", () => {
    const transcript = booking();
    transcript.spans[0].metadata = [`note: ${"m".repeat(3_000)}`];
    transcript.spans[2].status_message = "e".repeat(300);
    const { state, stats } = buildTranscriptState(transcript, { budgetChars: 2_000 });
    const { spans } = traceOf(state);

    expect(stats.dropped_extras).toBe(1);
    expect(stats.truncated_status_messages).toBe(0);
    expect(spans[0]).toBe("[1] agent.run · AGENT · OK");
    expect(spans[2]).toContain(`status message: ${"e".repeat(300)}`);
  });

  it("truncates a long status message with the model's own turns", () => {
    const transcript = booking();
    transcript.spans[2].status_message = `${"h".repeat(5_000)}${"t".repeat(5_000)}`;
    const { state, stats } = buildTranscriptState(transcript, { budgetChars: 3_000 });
    expect(stats.truncated_status_messages).toBe(1);
    expect(stats.assistant_cap_chars).toBe(2_000);
    expect(traceOf(state).spans[2]).toContain(
      `status message: ${"h".repeat(1_000)}…[truncated 8000 chars]…${"t".repeat(1_000)}`,
    );
  });

  it("drops middle turns behind an omitted_turns marker, keeping the head and the tail", () => {
    const transcript = build(chatRows(40, () => "y".repeat(300)));
    const { state, stats } = buildTranscriptState(transcript, { budgetChars: 4_000 });
    const { turns } = traceOf(state);

    expect(stats.omitted_turns).toBeGreaterThan(0);
    expect(stats.kept_turns + stats.omitted_turns).toBe(transcript.turns.length);
    expect(turns.filter((t) => !isTurn(t))).toEqual([{ omitted_turns: stats.omitted_turns }]);
    expect((turns[0] as TurnState).text).toBe("You help.");
    expect((turns.at(-1) as TurnState).text).toMatch(/^answer 39/);
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    expect(stats.final_chars).toBeLessThanOrEqual(4_000);
  });

  it("holds the span lines to half the budget once turns must go", () => {
    const rows = chatRows(4, () => "z".repeat(500));
    for (let i = 0; i < 400; i++) {
      rows.push({
        span_id: `step-${i}`,
        trace_id: "trace-chat",
        name: `step ${i}`,
        span_kind: "SPAN",
      });
    }
    const { state, stats } = buildTranscriptState(build(rows), { budgetChars: 8_000 });
    const { spans } = traceOf(state);
    expect(stats.omitted_spans).toBeGreaterThan(0);
    expect(spans.find((s) => typeof s !== "string")).toEqual({
      omitted_spans: stats.omitted_spans,
    });
    expect(stats.kept_spans + stats.omitted_spans).toBe(404);
    expect(stats.final_chars).toBeLessThanOrEqual(8_000);
  });

  it("throws when even the first turn and the span lines do not fit", () => {
    const transcript = build(chatRows(2, () => "w".repeat(5_000)));
    expect(() => buildTranscriptState(transcript, { budgetChars: 150 })).toThrow(
      /Jev state does not fit the 150-char budget.*turns.*source, environment and metadata/,
    );
  });
});
