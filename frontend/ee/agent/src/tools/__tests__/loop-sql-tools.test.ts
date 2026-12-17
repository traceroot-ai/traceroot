import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNTRUSTED_TAG } from "../../untrusted.js";
import { formatSqlResult, formatTraceDetail } from "../loop/format.js";
import { build, textOf } from "./loop-tools.helpers.js";

beforeEach(() => {
  process.env.BACKEND_INTERNAL_URL = "http://fastapi.test";
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Loop SQL and span reads", () => {
  it("pins run_sql to the window's start and 100 rows, hidden from the model", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ columns: [{ name: "n", type: "UInt64" }], rows: [[3]], row_count: 1 }),
        ),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const { tool } = build();
    const sql = tool("run_sql");
    expect(sql.parameters.properties).not.toHaveProperty("start_after");
    expect(sql.parameters.properties).not.toHaveProperty("max_rows");
    expect(sql.description).toContain("from this run's window start (2026-11-16T12:00:00.000Z) on");
    expect(sql.description).toContain("may include traces that arrived after the run started");
    expect(sql.description).toContain("join traces to count only traces that started inside it");
    const result = await sql.execute("tc", {
      label: "x",
      query: "SELECT count() AS n FROM traces",
      start_after: "2020-01-01T00:00:00Z",
      max_rows: 5000,
    });
    const [input, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(input).pathname).toBe("/api/v1/internal/projects/p1/sql");
    expect(JSON.parse(String(init.body))).toEqual({
      query: "SELECT count() AS n FROM traces",
      start_after: "2026-11-16T12:00:00.000Z",
      max_rows: 100,
    });
    expect(textOf(result)).toMatch(new RegExp(`^<${UNTRUSTED_TAG} label="run_sql result">`));
  });

  it("charges SQL and span reads to the tool calls, and only trace reads to the trace reads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ trace_id: "t1", spans: [], tables: [] }))),
    );
    const { tool, state } = build();
    await tool("run_sql").execute("tc", { label: "x", query: "SELECT 1" });
    await tool("get_sql_schema").execute("tc", { label: "x" });
    await tool("loop_read_span").execute("tc", { trace_id: "t1", span_id: "s1" });
    expect(state).toMatchObject({ toolCalls: 3, tracesRead: 0 });
    await tool("get_trace").execute("tc", { label: "x", trace_id: "t1" });
    expect(state).toMatchObject({ toolCalls: 4, tracesRead: 1 });
  });

  it("loop_read_span reads only a trace this run opened, each text clipped", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith("/io")
        ? new Response(
            JSON.stringify({
              span_id: "s1",
              trace_id: "t1",
              input: "i".repeat(9000),
              output: "done",
              metadata: null,
            }),
          )
        : new Response(
            JSON.stringify({ trace_id: "t1", trace_start_time: "2026-11-18T00:00:00", spans: [] }),
          ),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const { tool } = build();
    const refused = textOf(
      await tool("loop_read_span").execute("tc", { trace_id: "t1", span_id: "s1" }),
    );
    expect(refused).toContain("was not opened inside this run's window");
    expect(fetchImpl).not.toHaveBeenCalled();
    await tool("get_trace").execute("tc", { label: "x", trace_id: "t1" });
    const read = textOf(
      await tool("loop_read_span").execute("tc", { trace_id: "t1", span_id: "s1" }),
    );
    const url = new URL(String((fetchImpl.mock.calls[1] as unknown[])[0]));
    expect(url.pathname).toBe("/api/v1/projects/p1/traces/t1/spans/s1/io");
    expect(read).toContain(`input:\n${"i".repeat(8000)}… (1000 more chars)`);
    expect(read).toContain("output:\ndone");
    expect(read).toContain("metadata: (none)");
    expect(read).toMatch(new RegExp(`^<${UNTRUSTED_TAG} label="loop_read_span result">`));
  });

  it("loop_read_span reads on from an offset, never starting inside a surrogate pair", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/io")
          ? new Response(
              JSON.stringify({
                span_id: "s1",
                trace_id: "t1",
                input: `${"i".repeat(7999)}😀the failing message`,
                output: "done",
                metadata: null,
              }),
            )
          : new Response(
              JSON.stringify({
                trace_id: "t1",
                trace_start_time: "2026-11-18T00:00:00",
                spans: [],
              }),
            ),
      ),
    );
    const { tool } = build();
    await tool("get_trace").execute("tc", { label: "x", trace_id: "t1" });
    const read = textOf(
      await tool("loop_read_span").execute("tc", { trace_id: "t1", span_id: "s1", offset: 8000 }),
    );
    expect(read).toContain("input (from character 7999):\n😀the failing message");
    expect(read).toContain("output: (none past character 8000; 4 in all)");
    expect(read).toContain("metadata: (none)");
  });

  it.each([undefined, "not a time"])(
    "does not make a trace citable or readable by span when its start is %s",
    async (trace_start_time) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ trace_id: "undated", trace_start_time, spans: [] })),
        ),
      );
      const { tool, state } = build();
      await tool("get_trace").execute("tc", { label: "x", trace_id: "undated" });
      expect(state.openedTraceIds.size).toBe(0);
    },
  );

  it("reads a trace outside the window without making it citable or readable by span", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              trace_id: "old-1",
              trace_start_time: "2026-11-01T00:00:00Z",
              spans: [],
            }),
          ),
      ),
    );
    const { tool, state } = build();
    const read = textOf(await tool("get_trace").execute("tc", { label: "x", trace_id: "old-1" }));
    expect(read).toContain("(outside this run's window: not citable)");
    expect(state.openedTraceIds.size).toBe(0);
    const refused = await tool("loop_record_finding").execute("tc", {
      key: "old-failures",
      title: "Old failures",
      covers: "Failures.",
      summary: "1 of 1 traces.",
      traceIds: ["old-1"],
    });
    expect(textOf(refused)).toContain("were not opened inside this run's window: old-1");
    const span = await tool("loop_read_span").execute("tc", { trace_id: "old-1", span_id: "s1" });
    expect(textOf(span)).toContain("was not opened inside this run's window");
  });
});

describe("formatSqlResult", () => {
  it("stringifies and clips each cell, keeps a row on one line and says when rows were cut", () => {
    const text = formatSqlResult({
      columns: [
        { name: "id", type: "String" },
        { name: "n", type: "UInt64" },
        { name: "attrs", type: "Map(String, String)" },
      ],
      rows: [
        ["a\nb", 3, { k: "v" }],
        ["x".repeat(1200), null, []],
      ],
      row_count: 2,
      truncated: true,
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "row_count 2 | truncated true (more rows matched: aggregate to count them)",
    );
    expect(lines[1]).toBe("id (String) | n (UInt64) | attrs (Map(String, String))");
    expect(lines[2]).toBe('a\\nb | 3 | {"k":"v"}');
    expect(lines[3]).toBe(`${"x".repeat(1000)}… (200 more chars) | null | []`);
  });

  it("notes excluded evaluation traces near the header when evaluation_trace_count > 0 and omits when 0", () => {
    const withOne = formatSqlResult({
      columns: [{ name: "n", type: "UInt64" }],
      rows: [[0]],
      row_count: 1,
      truncated: false,
      evaluation_trace_count: 1,
    });
    expect(withOne.split("\n")[1]).toBe(
      "note: 1 evaluation trace from the SQL start onward is excluded from SQL views (call list_traces with include_evaluations=true to inspect them).",
    );

    const withManyLong = formatSqlResult({
      columns: [{ name: "s", type: "String" }],
      rows: Array.from({ length: 60 }, () => ["x".repeat(900)]),
      row_count: 60,
      truncated: false,
      evaluation_trace_count: 4,
    });
    expect(withManyLong).toContain(
      "note: 4 evaluation traces from the SQL start onward are excluded from SQL views (call list_traces with include_evaluations=true to inspect them).",
    );
    expect(withManyLong).toContain("(result text truncated)");

    const withZero = formatSqlResult({
      columns: [{ name: "n", type: "UInt64" }],
      rows: [[0]],
      row_count: 1,
      truncated: false,
      evaluation_trace_count: 0,
    });
    expect(withZero).not.toContain("evaluation");
  });
});

describe("formatTraceDetail's span ids", () => {
  it("names each span's id on its line, for loop_read_span", () => {
    const text = formatTraceDetail({ trace_id: "t1", spans: [{ span_id: "abc", name: "llm" }] });
    expect(text).toContain("- llm [?] | ? | ? | span_id abc");
  });
});
