import { describe, expect, it } from "vitest";
import { buildJevState } from "../jev-state.js";
import { buildTraceTranscript, formatChannelLine } from "../trace-transcript.js";

/** A full `spans` row as the backend's spans-jsonl route serializes it (`SELECT *`). */
function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    span_id: "span-1",
    trace_id: "trace-abc",
    parent_span_id: null,
    project_id: "proj-1",
    span_start_time: "2026-09-21T20:00:00.000000",
    span_end_time: "2026-09-21T20:00:01.500000",
    name: "agent.run",
    span_kind: "AGENT",
    status: "OK",
    status_message: null,
    model_name: null,
    cost: 0.0012,
    input_tokens: 120,
    output_tokens: 45,
    total_tokens: 165,
    input: '{"task":"Look up weather in Paris"}',
    output: '"It is sunny in Paris."',
    metadata: '{"user_id":"u-1"}',
    git_source_file: "agent.py",
    git_source_line: 42,
    git_source_function: "run",
    ch_create_time: "2026-09-21T20:00:02.000000",
    ch_update_time: "2026-09-21T20:00:02.000000",
    environment: "production",
    usage_details: { cache_read_tokens: 10 },
    source: "user",
    is_evaluation: 0,
    ...overrides,
  };
}

function jsonl(rows: Array<Record<string, unknown>>): string {
  return rows.map((r) => JSON.stringify(r)).join("\n");
}

type Trace = { trace_id: string | null; span_count: number; spans: Array<Record<string, unknown>> };
function traceOf(state: unknown): Trace {
  return (state as { trace: Trace }).trace;
}

describe("buildJevState projection", () => {
  it("wraps spans as { trace: { trace_id, span_count, spans } }", () => {
    const { state, stats } = buildJevState(jsonl([row(), row({ span_id: "span-2", name: "llm" })]));
    const trace = traceOf(state);
    expect(Object.keys(state as object)).toEqual(["trace"]);
    expect(trace.trace_id).toBe("trace-abc");
    expect(trace.span_count).toBe(2);
    expect(trace.spans.map((s) => s.name)).toEqual(["agent.run", "llm"]);
    expect(stats.span_count).toBe(2);
    expect(stats.kept_spans).toBe(2);
    expect(stats.omitted_spans).toBe(0);
  });

  it("drops ids, timestamps, cost and token columns and internal flags", () => {
    const [span] = traceOf(buildJevState(jsonl([row()])).state).spans;
    expect(Object.keys(span)).toEqual([
      "name",
      "span_kind",
      "status",
      "input",
      "output",
      "metadata",
      "environment",
      "git_source_file",
      "git_source_line",
      "git_source_function",
    ]);
  });

  it("parses JSON-string payloads and keeps non-JSON text as-is", () => {
    const spans = traceOf(
      buildJevState(
        jsonl([
          row(),
          row({ input: "plain prompt text", output: "{not json", metadata: "[1,2]" }),
          row({ input: "true", output: "123" }),
        ]),
      ).state,
    ).spans;
    expect(spans[0].input).toEqual({ task: "Look up weather in Paris" });
    expect(spans[0].output).toBe("It is sunny in Paris.");
    expect(spans[0].metadata).toEqual({ user_id: "u-1" });
    expect(spans[1].input).toBe("plain prompt text");
    expect(spans[1].output).toBe("{not json");
    expect(spans[1].metadata).toEqual([1, 2]);
    // Bare scalars stay text: only objects, arrays and quoted strings are parsed.
    expect(spans[2].input).toBe("true");
    expect(spans[2].output).toBe("123");
  });

  it("omits null and empty columns and keeps status_message and model_name when set", () => {
    const [span] = traceOf(
      buildJevState(
        jsonl([
          row({
            status: "ERROR",
            status_message: "HTTP 503",
            model_name: "gpt-4o",
            metadata: null,
            environment: "",
          }),
        ]),
      ).state,
    ).spans;
    expect(span.status).toBe("ERROR");
    expect(span.status_message).toBe("HTTP 503");
    expect(span.model_name).toBe("gpt-4o");
    expect(span).not.toHaveProperty("metadata");
    expect(span).not.toHaveProperty("environment");
  });

  it("skips blank and unparseable lines and counts the bad ones", () => {
    const text = `${JSON.stringify(row())}\n\nnot json\n[1,2]\n${JSON.stringify(row({ name: "b" }))}\n`;
    const { state, stats } = buildJevState(text);
    expect(traceOf(state).spans.map((s) => s.name)).toEqual(["agent.run", "b"]);
    expect(stats.skipped_lines).toBe(2);
  });

  it("handles a row without trace_id", () => {
    const trace = traceOf(buildJevState("{}").state);
    expect(trace).toEqual({ trace_id: null, span_count: 1, spans: [{}] });
  });
});

describe("buildJevState redact", () => {
  const secretRow = (input: string) =>
    row({ input, output: '{"token":"tok-1","ok":true}', metadata: '{"password":"pw"}' });

  it("is off by default, so the projection is unchanged", () => {
    const span = traceOf(buildJevState(jsonl([secretRow('{"apiKey":"k-1"}')])).state).spans[0];
    expect(span.input).toEqual({ apiKey: "k-1" });
  });

  it("blanks credential-shaped keys at any depth in every parsed column", () => {
    const { state } = buildJevState(
      jsonl([secretRow('{"config":{"apiKey":"k-1"},"city":"Paris"}')]),
      { redact: true },
    );
    const span = traceOf(state).spans[0];
    expect(span.input).toEqual({ config: { apiKey: "[REDACTED]" }, city: "Paris" });
    expect(span.output).toEqual({ token: "[REDACTED]", ok: true });
    expect(span.metadata).toEqual({ password: "[REDACTED]" });
  });

  it("redacts before reduction stringifies a large input", () => {
    const input = JSON.stringify({ apiKey: "k-1", notes: "x".repeat(5_000) });
    const { state, stats } = buildJevState(jsonl([secretRow(input)]), {
      budgetChars: 3_000,
      redact: true,
    });
    const span = traceOf(state).spans[0];
    expect(stats.truncated_inputs).toBe(1);
    expect(typeof span.input).toBe("string");
    expect(span.input).toContain("[REDACTED]");
    expect(span.input).not.toContain("k-1");
  });

  // A field holding JSON as a string: the key walk alone sees only text.
  const stringified = JSON.stringify({ toolResponse: JSON.stringify({ apiKey: "dummy-secret" }) });

  it("redacts a credential inside a field that holds JSON as a string", () => {
    const { state } = buildJevState(jsonl([secretRow(stringified)]), { redact: true });
    const span = traceOf(state).spans[0] as { input: { toolResponse: string } };
    expect(JSON.stringify(span)).not.toContain("dummy-secret");
    expect(JSON.parse(span.input.toolResponse)).toEqual({ apiKey: "[REDACTED]" });
  });

  it("redacts a stringified-JSON credential inside an input big enough to be truncated", () => {
    const input = JSON.stringify({
      toolResponse: JSON.stringify({ apiKey: "dummy-secret" }),
      notes: "x".repeat(5_000),
    });
    const { state, stats } = buildJevState(jsonl([secretRow(input)]), {
      budgetChars: 3_000,
      redact: true,
    });
    expect(stats.truncated_inputs).toBe(1);
    expect(JSON.stringify(traceOf(state))).not.toContain("dummy-secret");
  });

  it("runs the text patterns on plain string leaves", () => {
    const { state } = buildJevState(
      jsonl([row({ status_message: "401 with Authorization: Bearer abcdefgh12345678" })]),
      { redact: true },
    );
    const span = traceOf(state).spans[0];
    expect(span.status_message).not.toContain("abcdefgh12345678");
    expect(span.status_message).toContain("[REDACTED]");
  });

  it("leaves a stringified-JSON field as it was when redaction is off", () => {
    const span = traceOf(buildJevState(jsonl([secretRow(stringified)])).state).spans[0];
    expect(JSON.stringify(span)).toContain("dummy-secret");
  });
});

describe("buildJevState reduction", () => {
  it("truncates inputs first, at the loosest cap that fits", () => {
    const bigInput = "x".repeat(20_000);
    const rows = [row({ input: bigInput }), row({ name: "small", input: '"short"' })];
    const { state, stats } = buildJevState(jsonl(rows), { budgetChars: 12_000 });
    const spans = traceOf(state).spans;
    expect(stats.input_cap_chars).toBe(8_000);
    expect(stats.truncated_inputs).toBe(1);
    expect(stats.dropped_metadata).toBe(0);
    expect(stats.omitted_spans).toBe(0);
    expect(spans[0].input).toBe(`${"x".repeat(8_000)}…[truncated 12000 chars]`);
    expect(spans[1].input).toBe("short");
    // Outputs and metadata are untouched at this stage.
    expect(spans[0].output).toBe("It is sunny in Paris.");
    expect(spans[0].metadata).toEqual({ user_id: "u-1" });
    expect(stats.final_chars).toBeLessThanOrEqual(12_000);
  });

  it("truncates a huge status_message at the same cap as inputs", () => {
    const rows = [row({ status: "ERROR", status_message: "s".repeat(50_000) })];
    const { state, stats } = buildJevState(jsonl(rows), { budgetChars: 12_000 });
    const [span] = traceOf(state).spans;
    expect(stats.input_cap_chars).toBe(8_000);
    expect(stats.truncated_status_messages).toBe(1);
    expect(stats.truncated_inputs).toBe(0);
    expect(stats.dropped_metadata).toBe(0);
    expect(stats.omitted_spans).toBe(0);
    expect(span.status_message).toBe(`${"s".repeat(8_000)}\u2026[truncated 42000 chars]`);
    expect(stats.final_chars).toBeLessThanOrEqual(12_000);
  });

  it("drops metadata once the tightest input cap is not enough", () => {
    const bigMeta = JSON.stringify({ blob: "m".repeat(3_000) });
    const rows = [row({ metadata: bigMeta }), row({ span_id: "s2", metadata: bigMeta })];
    const { state, stats } = buildJevState(jsonl(rows), { budgetChars: 2_000 });
    const spans = traceOf(state).spans;
    expect(stats.dropped_metadata).toBe(1);
    expect(stats.omitted_spans).toBe(0);
    expect(stats.input_cap_chars).toBe(200);
    for (const span of spans) {
      for (const col of [
        "metadata",
        "environment",
        "git_source_file",
        "git_source_line",
        "git_source_function",
      ]) {
        expect(span).not.toHaveProperty(col);
      }
      expect(span.output).toBe("It is sunny in Paris.");
    }
    expect(stats.final_chars).toBeLessThanOrEqual(2_000);
  });

  it("drops middle spans behind an omitted_spans marker, keeping head and tail", () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      row({ span_id: `s${i}`, name: `span-${i}`, output: JSON.stringify("o".repeat(400)) }),
    );
    // The spans are uniform and cost 3,370 chars together once reduced, so this
    // budget leaves room for exactly nine of them.
    const { state, stats } = buildJevState(jsonl(rows), { budgetChars: 3_200 });
    const trace = traceOf(state);
    expect(trace.span_count).toBe(10);
    expect(stats.kept_spans).toBe(9);
    expect(stats.omitted_spans).toBe(1);
    expect(trace.spans.map((s) => ("omitted_spans" in s ? s : s.name))).toEqual([
      "span-0",
      "span-1",
      "span-2",
      "span-3",
      "span-4",
      { omitted_spans: 1 },
      "span-6",
      "span-7",
      "span-8",
      "span-9",
    ]);
    // The incremental size arithmetic matches the real serialization.
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    expect(stats.final_chars).toBeLessThanOrEqual(3_200);
    // Span dropping only runs after the earlier stages.
    expect(stats.dropped_metadata).toBe(1);
  });

  it("truncates a large first-span output head and tail before dropping spans", () => {
    const output = JSON.stringify(`${"h".repeat(3_000)}${"t".repeat(3_000)}`);
    const rows = [row({ output }), row({ span_id: "s2", output })];
    const { state, stats } = buildJevState(jsonl(rows), { budgetChars: 1_000 });
    const spans = traceOf(state).spans;
    const cap = 200;
    expect(stats.omitted_spans).toBe(0);
    expect(stats.dropped_metadata).toBe(1);
    expect(stats.output_cap_chars).toBe(cap);
    expect(stats.truncated_outputs).toBe(2);
    expect(spans[0].output).toBe(
      `${"h".repeat(cap / 2)}…[truncated ${6_000 - cap} chars]…${"t".repeat(cap / 2)}`,
    );
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    expect(stats.final_chars).toBeLessThanOrEqual(1_000);
  });

  it("throws a clear error when even the first span alone is over budget", () => {
    const rows = [
      row({ output: JSON.stringify("o".repeat(5_000)) }),
      row({ span_id: "s2", output: JSON.stringify("o".repeat(5_000)) }),
    ];
    expect(() => buildJevState(jsonl(rows), { budgetChars: 150 })).toThrow(
      /Jev state does not fit the 150-char budget.*2 spans/,
    );
  });
});

// A booking agent: a model call asks for a tool, the tool fails, and the
// second call replays the system prompt, the user turn, the call and its
// result before answering. The last line is not JSON.
const BOOKING_ROWS: Array<Record<string, unknown>> = [
  {
    span_id: "s1",
    trace_id: "trace-golden",
    parent_span_id: null,
    span_start_time: "2026-09-21T20:00:00.000000",
    span_end_time: "2026-09-21T20:00:03.000000",
    name: "agent.run",
    span_kind: "AGENT",
    status: "OK",
    status_message: null,
    model_name: null,
    cost: 0.002,
    total_tokens: 300,
    input: '{"task":"Book a table for two"}',
    output: '"Booked for 7pm."',
    metadata: '{"user_id":"u-1","api_key":"not-a-real-key"}',
    git_source_file: "agent.py",
    git_source_line: 12,
    git_source_function: "run",
    environment: "production",
  },
  {
    span_id: "s2",
    trace_id: "trace-golden",
    parent_span_id: "s1",
    span_start_time: "2026-09-21T20:00:00.100000",
    span_end_time: "2026-09-21T20:00:01.000000",
    name: "chat gpt-x",
    span_kind: "LLM",
    status: "OK",
    model_name: "gpt-x",
    input:
      '[{"role":"system","content":"You book tables."},{"role":"user","content":"Book a table for two"}]',
    output:
      '{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"reserve","arguments":"{\\"party\\":2}"}}]}',
    metadata: "{}",
  },
  {
    span_id: "s3",
    trace_id: "trace-golden",
    parent_span_id: "s1",
    span_start_time: "2026-09-21T20:00:01.100000",
    span_end_time: "2026-09-21T20:00:01.500000",
    name: "reserve",
    span_kind: "TOOL",
    status: "ERROR",
    status_message: "slot taken",
    input: '{"party":2}',
    output: "",
    metadata: '{"tool.name":"reserve"}',
  },
  {
    span_id: "s4",
    trace_id: "trace-golden",
    parent_span_id: "s1",
    span_start_time: "2026-09-21T20:00:01.600000",
    span_end_time: "2026-09-21T20:00:02.900000",
    name: "chat gpt-x",
    span_kind: "LLM",
    status: "OK",
    model_name: "gpt-x",
    input:
      '[{"role":"system","content":"You book tables."},{"role":"user","content":"Book a table for two"},{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"reserve","arguments":"{\\"party\\":2}"}}]},{"role":"tool","tool_call_id":"c1","content":"Error: slot taken"}]',
    output: '{"role":"assistant","content":"Booked for 7pm."}',
    metadata: "{}",
  },
];
const BOOKING = `${jsonl(BOOKING_ROWS)}\nnot json`;

// Captured from main's buildJevState on BOOKING, before transcript mode existed.
const GOLDEN_DEFAULT =
  '{"trace":{"trace_id":"trace-golden","span_count":4,"spans":[{"name":"agent.run","span_kind":"AGENT","status":"OK","input":{"task":"Book a table for two"},"output":"Booked for 7pm.","metadata":{"user_id":"u-1","api_key":"not-a-real-key"},"environment":"production","git_source_file":"agent.py","git_source_line":12,"git_source_function":"run"},{"name":"chat gpt-x","span_kind":"LLM","status":"OK","model_name":"gpt-x","input":[{"role":"system","content":"You book tables."},{"role":"user","content":"Book a table for two"}],"output":{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"reserve","arguments":"{\\"party\\":2}"}}]},"metadata":{}},{"name":"reserve","span_kind":"TOOL","status":"ERROR","status_message":"slot taken","input":{"party":2},"metadata":{"tool.name":"reserve"}},{"name":"chat gpt-x","span_kind":"LLM","status":"OK","model_name":"gpt-x","input":[{"role":"system","content":"You book tables."},{"role":"user","content":"Book a table for two"},{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"reserve","arguments":"{\\"party\\":2}"}}]},{"role":"tool","tool_call_id":"c1","content":"Error: slot taken"}],"output":{"role":"assistant","content":"Booked for 7pm."},"metadata":{}}]}}';
const GOLDEN_BUDGET_900 =
  '{"trace":{"trace_id":"trace-golden","span_count":4,"spans":[{"name":"agent.run","span_kind":"AGENT","status":"OK","input":{"task":"Book a table for two"},"output":"Booked for 7pm."},{"omitted_spans":2},{"name":"chat gpt-x","span_kind":"LLM","status":"OK","model_name":"gpt-x","input":"[{\\"role\\":\\"system\\",\\"content\\":\\"You book tables.\\"},{\\"role\\":\\"user\\",\\"content\\":\\"Book a table for two\\"},{\\"role\\":\\"assistant\\",\\"content\\":\\"\\",\\"tool_calls\\":[{\\"id\\":\\"c1\\",\\"type\\":\\"function\\",\\"function\\":{\\"name\\":\\"reserve\u2026[truncated 100 chars]","output":{"role":"assistant","content":"Booked for 7pm."}}]}}';
const GOLDEN_STATS_BUDGET_900 =
  '{"span_count":4,"kept_spans":2,"omitted_spans":2,"truncated_inputs":1,"truncated_status_messages":0,"input_cap_chars":200,"dropped_metadata":1,"truncated_outputs":0,"output_cap_chars":200,"skipped_lines":1,"original_chars":1282,"final_chars":609,"budget_chars":900}';
const GOLDEN_REDACTED =
  '{"trace":{"trace_id":"trace-golden","span_count":4,"spans":[{"name":"agent.run","span_kind":"AGENT","status":"OK","input":{"task":"Book a table for two"},"output":"Booked for 7pm.","metadata":{"user_id":"u-1","api_key":"[REDACTED]"},"environment":"production","git_source_file":"agent.py","git_source_line":12,"git_source_function":"run"},{"name":"chat gpt-x","span_kind":"LLM","status":"OK","model_name":"gpt-x","input":[{"role":"system","content":"You book tables."},{"role":"user","content":"Book a table for two"}],"output":{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"reserve","arguments":"{\\"party\\":2}"}}]},"metadata":{}},{"name":"reserve","span_kind":"TOOL","status":"ERROR","status_message":"slot taken","input":{"party":2},"metadata":{"tool.name":"reserve"}},{"name":"chat gpt-x","span_kind":"LLM","status":"OK","model_name":"gpt-x","input":[{"role":"system","content":"You book tables."},{"role":"user","content":"Book a table for two"},{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"reserve","arguments":"{\\"party\\":2}"}}]},{"role":"tool","tool_call_id":"c1","content":"Error: slot taken"}],"output":{"role":"assistant","content":"Booked for 7pm."},"metadata":{}}]}}';

describe("buildJevState without a transcript", () => {
  it("is byte-identical to main, with and without reduction and redaction", () => {
    for (const transcript of [undefined, null]) {
      expect(JSON.stringify(buildJevState(BOOKING, { transcript }).state)).toBe(GOLDEN_DEFAULT);
      const reduced = buildJevState(BOOKING, { budgetChars: 900, transcript });
      expect(JSON.stringify(reduced.state)).toBe(GOLDEN_BUDGET_900);
      expect(reduced.stats).toEqual({
        ...JSON.parse(GOLDEN_STATS_BUDGET_900),
        transcript_input: 0,
      });
      expect(JSON.stringify(buildJevState(BOOKING, { redact: true, transcript }).state)).toBe(
        GOLDEN_REDACTED,
      );
    }
  });
});

type TurnState = { role: string; span: number; text: string; label?: string; thread?: number };
type TranscriptTrace = {
  trace_id: string | null;
  span_count: number;
  turns: Array<TurnState | { omitted_turns: number }>;
  spans: Array<string | { omitted_spans: number }>;
};
function transcriptTraceOf(state: unknown): TranscriptTrace {
  return (state as { trace: TranscriptTrace }).trace;
}
const isTurn = (t: TurnState | { omitted_turns: number }): t is TurnState => "role" in t;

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

describe("buildJevState with a transcript", () => {
  it("emits turns, each replayed message once, and one header line per span", () => {
    const transcript = buildTraceTranscript(BOOKING)!;
    const { state, stats } = buildJevState(BOOKING, { transcript });
    const trace = transcriptTraceOf(state);

    expect(Object.keys(trace)).toEqual(["trace_id", "span_count", "turns", "spans"]);
    expect(trace.trace_id).toBe("trace-golden");
    expect(trace.span_count).toBe(4);
    const turns = trace.turns.filter(isTurn);
    expect(turns).toHaveLength(transcript.turns.length);
    const texts = turns.map((t) => `${t.role}: ${t.text}`);
    expect(texts.filter((t) => t === "system: You book tables.")).toHaveLength(1);
    expect(texts.filter((t) => t === "user: Book a table for two")).toHaveLength(1);
    for (const turn of turns) {
      for (const value of Object.values(turn)) expect(typeof value).not.toBe("object");
    }
    // One thread, so turns don't say which.
    expect(turns.some((t) => "thread" in t)).toBe(false);
    expect(trace.spans).toEqual(transcript.spans.map(formatChannelLine));
    expect(trace.spans[0]).toContain("source: agent.py:12 (run)");
    expect(trace.spans[2]).toContain("status message: slot taken");
    // The span's own attributes travel in the channel, as spans mode sends them;
    // the SDK's tool name copy too, since it is not an input or output copy.
    expect(trace.spans[0]).toContain("environment: production");
    expect(trace.spans[0]).toContain("metadata: user_id: u-1");
    expect(JSON.stringify(state)).toContain("not-a-real-key");
    const redacted = buildJevState(BOOKING, { transcript, redact: true }).state;
    expect(JSON.stringify(redacted)).toContain("user_id: u-1");
    expect(JSON.stringify(redacted)).not.toContain("not-a-real-key");

    expect(stats.transcript_input).toBe(1);
    expect(stats.replayed_messages_dropped).toBe(transcript.stats.replayed_messages_dropped);
    expect(stats.replayed_messages_dropped).toBeGreaterThan(0);
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    for (const value of Object.values(stats)) expect(typeof value).toBe("number");
  });

  it("is smaller than the spans state for a trace that replays its history", () => {
    const text = jsonl(chatRows(10, () => "x".repeat(200)));
    const spans = buildJevState(text, { budgetChars: 1_000_000 });
    const turns = buildJevState(text, {
      budgetChars: 1_000_000,
      transcript: buildTraceTranscript(text),
    });
    expect(turns.stats.final_chars).toBeLessThan(spans.stats.final_chars / 3);
  });

  it("redacts a credential key in tool-call arguments from its own redacted transcript", () => {
    const fake = "sk-test-0000-not-a-real-key";
    const rows = [
      {
        span_id: "s1",
        trace_id: "trace-secret",
        name: "chat",
        span_kind: "LLM",
        status: "OK",
        input: JSON.stringify([{ role: "user", content: "Deploy it" }]),
        output: JSON.stringify({
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "deploy", arguments: JSON.stringify({ api_key: fake }) },
            },
          ],
        }),
      },
    ];
    const text = jsonl(rows);
    // The shared transcript is unredacted: the request reads the real trace.
    const shared = buildTraceTranscript(text)!;
    expect(JSON.stringify(buildJevState(text, { transcript: shared }).state)).toContain(fake);

    const preview = buildJevState(text, { redact: true, transcript: shared });
    expect(transcriptTraceOf(preview.state).turns.length).toBeGreaterThan(0);
    expect(JSON.stringify(preview.state)).not.toContain(fake);
    expect(JSON.stringify(preview.state)).toContain("deploy");
    expect(preview.stats.transcript_input).toBe(1);
  });

  it("truncates other turns, then the model's own head and tail, before dropping turns", () => {
    const text = jsonl(chatRows(2, (i) => `${"h".repeat(3_000)}${i}${"t".repeat(3_000)}`));
    const transcript = buildTraceTranscript(text);
    const { state, stats } = buildJevState(text, { budgetChars: 3_000, transcript });
    const turns = transcriptTraceOf(state).turns.filter(isTurn);

    expect(stats.omitted_turns).toBe(0);
    expect(stats.truncated_turns).toBe(2);
    expect(stats.turn_cap_chars).toBe(200);
    expect(stats.dropped_extras).toBe(1);
    expect(stats.truncated_assistant_turns).toBe(2);
    const answer = turns.find((t) => t.role === "assistant")!;
    expect(answer.text.endsWith("t".repeat(50))).toBe(true);
    const question = turns.find((t) => t.role === "user")!;
    expect(question.text.endsWith("chars]")).toBe(true);
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    expect(stats.final_chars).toBeLessThanOrEqual(3_000);
  });

  it("drops the channel's metadata and environment with the git source, before status", () => {
    const rows = chatRows(2, (i) => `${"h".repeat(3_000)}${i}${"t".repeat(3_000)}`);
    rows[0] = {
      ...rows[0],
      status: "ERROR",
      status_message: "rate limited",
      environment: "production",
      metadata: JSON.stringify({ user_tier: "gold" }),
    };
    const text = jsonl(rows);
    const transcript = buildTraceTranscript(text)!;
    expect(transcriptTraceOf(buildJevState(text, { transcript }).state).spans[0]).toContain(
      "metadata: user_tier: gold",
    );
    const { state, stats } = buildJevState(text, { budgetChars: 3_000, transcript });
    const spans = transcriptTraceOf(state).spans;

    expect(stats.dropped_extras).toBe(1);
    expect(spans[0]).not.toContain("metadata:");
    expect(spans[0]).not.toContain("environment:");
    expect(spans[0]).toContain("status message: rate limited");
  });

  it("drops middle turns behind an omitted_turns marker, keeping the head and the tail", () => {
    const text = jsonl(chatRows(40, () => "y".repeat(300)));
    const transcript = buildTraceTranscript(text)!;
    const { state, stats } = buildJevState(text, { budgetChars: 4_000, transcript });
    const turns = transcriptTraceOf(state).turns;

    expect(stats.omitted_turns).toBeGreaterThan(0);
    expect(stats.kept_turns + stats.omitted_turns).toBe(transcript.turns.length);
    const marker = turns.find((t) => !isTurn(t)) as { omitted_turns: number };
    expect(marker).toEqual({ omitted_turns: stats.omitted_turns });
    expect((turns[0] as TurnState).text).toBe("You help.");
    expect((turns.at(-1) as TurnState).text).toMatch(/^answer 39/);
    expect(stats.final_chars).toBe(JSON.stringify(state).length);
    expect(stats.final_chars).toBeLessThanOrEqual(4_000);
  });

  it("holds a long metadata channel to half the budget once turns must go", () => {
    const rows: Array<Record<string, unknown>> = chatRows(4, () => "z".repeat(500));
    for (let i = 0; i < 400; i++) {
      rows.push({
        span_id: `step-${i}`,
        trace_id: "trace-chat",
        name: `step ${i}`,
        span_kind: "SPAN",
      });
    }
    const text = jsonl(rows);
    const { state, stats } = buildJevState(text, {
      budgetChars: 8_000,
      transcript: buildTraceTranscript(text),
    });
    const spans = transcriptTraceOf(state).spans;
    expect(stats.omitted_spans).toBeGreaterThan(0);
    expect(spans.find((s) => typeof s !== "string")).toEqual({
      omitted_spans: stats.omitted_spans,
    });
    expect(stats.kept_spans + stats.omitted_spans).toBe(404);
    expect(stats.final_chars).toBeLessThanOrEqual(8_000);
  });

  it("throws when even the first turn and the channel do not fit", () => {
    const text = jsonl(chatRows(2, () => "w".repeat(5_000)));
    expect(() =>
      buildJevState(text, { budgetChars: 150, transcript: buildTraceTranscript(text) }),
    ).toThrow(/Jev state does not fit the 150-char budget.*turns/);
  });
});
